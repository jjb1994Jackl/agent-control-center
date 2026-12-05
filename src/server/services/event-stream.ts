import type { IncomingMessage, ServerResponse } from 'node:http';

const HEARTBEAT_MS = 15_000;
// A default journal can replay 2 MiB synchronously, before Node gets a chance to
// drain a healthy socket. Leave room for framing and the ready event.
const MAX_ADDITIONAL_BYTES = 3 * 1024 * 1024;

/** One SSE response owns its heartbeat, subscriptions and backpressure deadline. */
export class EventStream {
  private closed = false;
  private heartbeat?: NodeJS.Timeout;
  private drainDeadline?: NodeJS.Timeout;
  private firstBlockedBytes = 0;
  private cleanups: Array<() => void> = [];

  constructor(req: IncomingMessage, private res: ServerResponse) {
    const socket = req.socket;
    // Register before headers and before subscriptions. Replaying an initial snapshot can
    // synchronously end the stream, or a write can fail after the request handler returns.
    req.once('aborted', this.abort);
    req.on('error', this.abort);
    res.on('error', this.abort);
    req.once('close', () => req.off('error', this.abort));
    res.once('close', () => res.off('error', this.abort));
    res.once('close', this.release);
    res.once('finish', this.release);
    socket.once('close', this.release);
    socket.on('error', this.abort);
    this.onClose(() => {
      req.off('aborted', this.abort);
      res.off('close', this.release);
      res.off('finish', this.release);
      res.off('drain', this.drained);
      socket.off('close', this.release);
      socket.off('error', this.abort);
      // req/res can receive a deferred write error after their socket is gone. Their local
      // error handlers become inert at release and leave no listener on a reusable socket.
    });
    if (req.aborted || res.destroyed || socket.destroyed) { this.release(); return; }
    try {
      req.setTimeout(0);
      res.setTimeout(0);
      socket.setTimeout(0);
      socket.setNoDelay(true);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      if (!this.write('retry: 2000\n\n')) return;
      this.heartbeat = setInterval(() => this.write(': heartbeat\n\n'), HEARTBEAT_MS);
      this.heartbeat.unref();
    } catch { this.abort(); }
  }

  get open(): boolean { return !this.closed; }
  /** Also releases a late subscription immediately if the response ended during setup. */
  onClose(cleanup: () => void): void {
    if (this.closed) cleanup(); else this.cleanups.push(cleanup);
  }
  private drained = (): void => {
    clearTimeout(this.drainDeadline);
    this.drainDeadline = undefined;
    this.firstBlockedBytes = 0;
  };
  private release = (): void => {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.drained();
    for (const cleanup of this.cleanups.splice(0)) {
      try { cleanup(); } catch (err) { console.error('SSE cleanup failed', err); }
    }
  };
  private abort = (): void => {
    if (this.closed) return;
    this.release();
    this.res.destroy();
  };
  private write(frame: string): boolean {
    if (this.closed) return false;
    if (this.res.destroyed || this.res.writableEnded || !this.res.socket || this.res.socket.destroyed) {
      this.release(); return false;
    }
    // A single large snapshot can be legitimate. Once a write is blocked, bound both
    // bytes queued behind it and the time we wait for the recipient to resume reading.
    if (this.drainDeadline && this.res.writableLength + Buffer.byteLength(frame) - this.firstBlockedBytes > MAX_ADDITIONAL_BYTES) {
      this.abort(); return false;
    }
    try {
      const flushed = this.res.write(frame, error => { if (error) this.abort(); });
      if (!this.closed && !flushed && !this.drainDeadline) {
        this.firstBlockedBytes = this.res.writableLength;
        this.drainDeadline = setTimeout(this.abort, HEARTBEAT_MS);
        this.drainDeadline.unref();
        this.res.once('drain', this.drained);
      }
    } catch { this.abort(); }
    return !this.closed;
  }
  send(event: string, data: unknown, id?: string): void {
    if (this.closed) return;
    try { this.write(`${id ? 'id: ' + id + '\n' : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
    catch { this.abort(); }
  }
  end(): void {
    if (this.closed) return;
    if (this.drainDeadline) {
      // Ending an already backpressured response still has to flush its final bytes.
      // Keep it bounded even though we release all subscriptions immediately.
      const deadline = setTimeout(() => this.res.destroy(), HEARTBEAT_MS);
      deadline.unref();
      const finished = () => {
        clearTimeout(deadline);
        this.res.off('finish', finished);
        this.res.off('close', finished);
      };
      this.res.once('finish', finished);
      this.res.once('close', finished);
    }
    this.release();
    try { if (!this.res.destroyed && !this.res.writableEnded) this.res.end(); }
    catch { this.res.destroy(); }
  }
}
