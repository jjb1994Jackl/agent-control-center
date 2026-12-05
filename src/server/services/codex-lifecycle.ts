import fs from 'node:fs/promises';
import { MAX_LOG_LINE_BYTES } from './bounded-lines.js';
import { createHash } from 'node:crypto';
import { bag, get, list, parseJson } from '../../shared/guards.js';
import type { TimeValue } from '../../shared/contract.js';
const terminal = new Set<unknown>(['completed', 'failed', 'interrupted']);

/** A turn as the task lifecycle records it: started, then completed or aborted (with the record's time). */
export interface LifecycleTurn { id: string; status: string; statusEvidence: string; startedAt?: TimeValue | null; completedAt: TimeValue | null }
/** Something the assistant said, from the log: public text only. */
export interface LifecycleMessage { id: string; turnId: string | null; preview: string; phase: string; at: number }
export interface LifecycleEntry {
  offset: number; lineStart: number; turns: Map<string, LifecycleTurn>; messages: LifecycleMessage[];
  currentTurnId: string | null; latest: LifecycleTurn | null; cwd: string; pendingRead?: Promise<void> | null;
}

// thread/read synthesizes "interrupted" for an unloaded, still-running desktop
// turn. The append-only task lifecycle is the authority for those conversations.
class CodexLifecycle {
  files: Map<string, LifecycleEntry>; maxFiles: number;
  private activeReads = 0;
  private waitingReads: Array<() => void> = [];
  constructor({ maxFiles = 64 }: { maxFiles?: number } = {}) { this.files = new Map(); this.maxFiles = maxFiles; }
  async read(file: string | null | undefined): Promise<Pick<LifecycleEntry, 'turns' | 'messages'> & Partial<LifecycleEntry>> {
    if (!file) return { turns: new Map(), messages: [] };
    const entry = this.files.get(file) || this.fresh();
    this.files.delete(file); this.files.set(file, entry);
    while (this.files.size > this.maxFiles) { const oldest = this.files.keys().next().value; if (oldest === undefined) break; this.files.delete(oldest); }
    if (!entry.pendingRead) entry.pendingRead = this.update(file, entry).finally(() => { entry.pendingRead = null; });
    await entry.pendingRead;
    return entry;
  }
  fresh(): LifecycleEntry { return { offset: 0, lineStart: 0, turns: new Map(), messages: [], currentTurnId: null, latest: null, cwd: '' }; }
  async update(file: string, entry: LifecycleEntry): Promise<void> {
    // listThreads may ask for every indexed log at once. Keep active file buffers bounded too.
    if (this.activeReads < 4) this.activeReads++;
    else await new Promise<void>(resume => this.waitingReads.push(resume));
    let handle: fs.FileHandle | undefined;
    try {
      const size = (await fs.stat(file)).size;
      if (size < entry.offset) Object.assign(entry, this.fresh());
      if (size === entry.offset) return;
      handle = await fs.open(file, 'r');
      const bytes = Buffer.alloc(Math.min(65536, size - entry.offset));
      while (entry.offset < size) {
        const start = entry.offset;
        const { bytesRead } = await handle.read(bytes, 0, Math.min(bytes.length, size - start), start);
        if (!bytesRead) break;
        const chunk = bytes.subarray(0, bytesRead);
        for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, at + 1)) {
          // Unfinished lines stay in the desktop file, even across polls. Read a spanning line
          // only when its terminator and exact bounded byte length are known.
          const length = start + at - entry.lineStart;
          if (length <= MAX_LOG_LINE_BYTES) {
            const line = entry.lineStart >= start ? chunk.toString('utf8', entry.lineStart - start, at)
              : await this.readLine(handle, entry.lineStart, length);
            if (line) {
              let record: unknown;
              try { record = parseJson(line); } catch { /* Ignore malformed records. */ }
              if (record !== undefined) this.record(entry, record);
            }
          } else {
            // The missing record may have changed turns. Only explicit ids are reliable now.
            entry.currentTurnId = null;
          }
          entry.lineStart = start + at + 1;
          entry.offset = entry.lineStart;
        }
        entry.offset = start + bytesRead;
      }
    } catch { /* Missing/inaccessible logs are unknown, never a fabricated terminal state. */ }
    finally {
      try { await handle?.close(); }
      finally {
        const next = this.waitingReads.shift();
        if (next) next();
        else this.activeReads--;
      }
    }
  }
  private async readLine(handle: fs.FileHandle, start: number, length: number): Promise<string> {
    const line = Buffer.allocUnsafe(length);
    for (let used = 0; used < length;) {
      const { bytesRead } = await handle.read(line, used, length - used, start + used);
      if (!bytesRead) return '';
      used += bytesRead;
    }
    return line.toString('utf8');
  }
  // One log record (JSON of unknown shape): only the lifecycle events and public assistant text are read.
  record(entry: LifecycleEntry, record: unknown): void {
    // A record's time is ISO text (or a number); anything else is no time.
    const type = get(record, 'type'), stamped = get(record, 'timestamp'), timestamp = timeOf(stamped);
    const payload = bag(get(record, 'payload')) || {};
    // A conversation moved to another project keeps its first folder in thread/list;
    // each turn records the folder it really ran in.
    if (type === 'turn_context' && typeof payload.cwd === 'string') entry.cwd = payload.cwd;
    if (type === 'event_msg') {
      const id = payload.turn_id ? String(payload.turn_id) : entry.currentTurnId;
      if (payload.type === 'task_started' && id) {
        entry.currentTurnId = id;
        const turn: LifecycleTurn = { id, status: 'running', statusEvidence: 'task_started', startedAt: timestamp, completedAt: null };
        entry.turns.set(id, turn); entry.latest = turn;
      } else if (id && (payload.type === 'task_complete' || payload.type === 'turn_aborted')) {
        const turn: LifecycleTurn = { ...entry.turns.get(id), id, status: payload.type === 'task_complete' ? 'completed' : 'interrupted', statusEvidence: payload.type, completedAt: timestamp };
        entry.turns.set(id, turn); if (!entry.currentTurnId || entry.currentTurnId === id) entry.latest = turn;
      }
      while (entry.turns.size > 256) { const oldest = entry.turns.keys().next().value; if (oldest === undefined) break; entry.turns.delete(oldest); }
    } else if (type === 'response_item' && payload.type === 'message' && payload.role === 'assistant' && payload.channel !== 'analysis' && payload.phase !== 'analysis') {
      const text = list(payload.content || []).filter(item => get(item, 'type') === 'output_text' || get(item, 'type') === 'text').map(item => get(item, 'text') || '').join('\n').trim();
      if (!text) return;
      const preview = text.replace(/\s+/g, ' ').slice(0, 200);
      const id = payload.id ? String(payload.id) : createHash('sha256').update(`${entry.currentTurnId}:${stamped}:${preview}`).digest('hex').slice(0, 24);
      const message: LifecycleMessage = { id, turnId: entry.currentTurnId, preview, phase: String(payload.phase || 'assistant'), at: Date.parse(String(stamped)) || 0 };
      if (!entry.messages.some(item => item.id === id)) entry.messages.push(message);
      if (entry.messages.length > 24) entry.messages.shift();
    }
  }
}
/** The status a Codex turn shows: the lifecycle log wins over thread/read's synthesized status. */
const timeOf = (value: unknown): TimeValue | null => typeof value === 'number' || typeof value === 'string' ? value : null;
export interface ResolvedTurn { status: string; statusEvidence: string; completedAt: TimeValue | null }
function resolveCodexTurn(raw: { status?: unknown; completedAt?: unknown }, lifecycle?: LifecycleTurn | null): ResolvedTurn {
  const end = typeof raw.completedAt === 'number' ? raw.completedAt : Date.parse(String(raw.completedAt)) || 0;
  if (lifecycle?.status === 'running' && end > 0 && terminal.has(raw.status)) return { status: String(raw.status), statusEvidence: 'completed_at', completedAt: timeOf(raw.completedAt) };
  if (lifecycle) return { status: lifecycle.status, statusEvidence: lifecycle.statusEvidence, completedAt: timeOf(lifecycle.completedAt) || null };
  if (end > 0 && terminal.has(raw.status)) return { status: String(raw.status), statusEvidence: 'completed_at', completedAt: timeOf(raw.completedAt) };
  if (raw.status === 'inProgress' || raw.status === 'running' || raw.status === 'in_progress') return { status: 'running', statusEvidence: 'native_running', completedAt: null };
  return { status: 'unknown', statusEvidence: 'unconfirmed', completedAt: null };
}
export { CodexLifecycle, resolveCodexTurn };
