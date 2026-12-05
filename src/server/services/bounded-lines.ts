// App-server history can be a much larger single record than an incremental log event.
export const MAX_RPC_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_LOG_LINE_BYTES = 4 * 1024 * 1024;
export const SKIPPED_LINE = Symbol('oversize line');
const EMPTY = Buffer.alloc(0);

/** Split bytes before decoding UTF-8. An oversized line is ignored through its delimiter. */
export class BoundedLines {
  private partial: Buffer = EMPTY;
  private used = 0;
  private skipping = false;
  private afterCR = false;

  constructor(private readonly limit: number, private readonly bareCR = false) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid line byte limit');
  }

  private clear(): void {
    this.used = 0;
    this.partial = EMPTY;
  }

  *write(chunk: Buffer): Generator<string | typeof SKIPPED_LINE> {
    // Each delimiter search only moves forward, including on a chunk with many tiny lines.
    let lf = chunk.indexOf(10), cr = this.bareCR ? chunk.indexOf(13) : -1;
    for (let from = 0; from < chunk.length;) {
      const delimiter = cr < 0 || (lf >= 0 && lf < cr) ? lf : cr;
      const end = delimiter < 0 ? chunk.length : delimiter;
      const count = end - from;
      const crlf = this.afterCR && !count && delimiter === lf && lf >= 0;
      this.afterCR = delimiter >= 0 && delimiter === cr;
      const length = this.used + count;
      if (length > this.limit && !this.skipping) {
        this.clear();
        this.skipping = true;
        yield SKIPPED_LINE;
      }
      let line: string | undefined;
      if (!this.skipping && !crlf) {
        if (delimiter >= 0 && this.used === 0) {
          line = chunk.toString('utf8', from, end);
        } else {
          if (length > this.partial.length) {
            const capacity = Math.min(this.limit, Math.max(length, 256, this.partial.length * 2));
            const next = Buffer.allocUnsafeSlow(capacity);
            this.partial.copy(next, 0, 0, this.used);
            this.partial = next;
          }
          chunk.copy(this.partial, this.used, from, end);
          this.used = length;
          if (delimiter >= 0) line = this.partial.toString('utf8', 0, this.used);
        }
      }
      if (delimiter < 0) return;
      this.clear();
      this.skipping = false;
      from = delimiter + 1;
      if (delimiter === lf) lf = chunk.indexOf(10, from);
      if (delimiter === cr) cr = chunk.indexOf(13, from);
      if (line !== undefined) yield line;
    }
  }

  // readline-style EOF for finite streams only. A file tail keeps waiting for its LF.
  finish(): string | undefined {
    const line = !this.skipping && this.used ? this.partial.toString('utf8', 0, this.used) : undefined;
    this.clear();
    this.skipping = false;
    this.afterCR = false;
    return line;
  }
}
