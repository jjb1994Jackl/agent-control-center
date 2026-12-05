/** Owns one logical subscription across browser reconnections and terminal EventSource failures. */
export interface StreamConnection {
  close(): void;
  wake(): void;
}
export type Frames = Record<string, (message: MessageEvent<string>) => void>;
export interface StreamStatus {
  opened?(reconnected: boolean): void;
  interrupted?(): void;
}

export function followEvents(url: () => string, frames: Frames, status: StreamStatus = {}): StreamConnection {
  let source: EventSource | null = null;
  let closed = false, healthy = false, wasOpen = false;
  let grace: ReturnType<typeof setTimeout> | undefined, retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  // The server advertises retry: 2000; give that first native reconnect time to finish.
  const noticeGraceMs = 2500;

  function retire() {
    const previous = source;
    source = null; // Even an already queued frame or close error from the old source is now stale.
    previous?.close();
    clearTimeout(retry); retry = undefined;
  }
  function up() {
    clearTimeout(grace); grace = undefined;
    clearTimeout(retry); retry = undefined;
    if (healthy) return;
    healthy = true; delay = 1000;
    const reconnected = wasOpen; wasOpen = true;
    status.opened?.(reconnected);
  }
  function start() {
    retire();
    healthy = false;
    if (closed) return;
    const next = new EventSource(url());
    source = next;
    next.onopen = () => { if (source === next) up(); };
    next.onerror = () => {
      if (source !== next) return;
      healthy = false;
      if (grace === undefined) grace = setTimeout(() => { if (!closed && !healthy) status.interrupted?.(); }, noticeGraceMs);
      // CONNECTING retains the browser's native retry and Last-Event-ID. CLOSED never retries itself.
      if (next.readyState === EventSource.CLOSED && retry === undefined) {
        retry = setTimeout(start, delay);
        delay = Math.min(delay * 2, 30000);
      }
    };
    for (const [name, receive] of Object.entries(frames)) {
      next.addEventListener(name, (message: MessageEvent<string>) => {
        if (source !== next) return;
        up(); // A ready frame or snapshot also confirms recovery in a restored browser tab.
        if (source === next) receive(message);
      });
    }
  }
  start();
  return {
    close() { closed = true; clearTimeout(grace); grace = undefined; retire(); },
    wake() { if (!closed && source?.readyState !== EventSource.OPEN) start(); },
  };
}
