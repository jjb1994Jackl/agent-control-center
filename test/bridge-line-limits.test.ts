import assert from 'node:assert/strict';
import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { AntigravityBridge } from '../src/server/antigravity-bridge.js';
import { CodexBridge } from '../src/server/codex-bridge.js';
import { BoundedLines, MAX_LOG_LINE_BYTES, MAX_RPC_LINE_BYTES, SKIPPED_LINE } from '../src/server/services/bounded-lines.js';
import { CodexLifecycle } from '../src/server/services/codex-lifecycle.js';
import { tailJsonl } from '../src/server/services/jsonl-tail.js';

function fixture(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-bridge-lines-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'transcript.jsonl');
}

test('line ceiling counts UTF-8 bytes across tiny chunks, skips through the separator and preserves readline EOF', () => {
  const lines = new BoundedLines(6, true), result: Array<string | symbol> = [];
  for (const byte of Buffer.from('中文\r\n中文a\rX\n\n末尾')) result.push(...lines.write(Buffer.from([byte])));
  assert.deepEqual(result, ['中文', SKIPPED_LINE, 'X', '']);
  assert.equal(lines.finish(), '末尾');
  const hugeChunk = Buffer.from('x'.repeat(32_000) + '\nA\nBBB\n');
  assert.deepEqual([...lines.write(hugeChunk)], [SKIPPED_LINE, 'A', 'BBB']);
  assert.deepEqual([...lines.write(Buffer.from('1234567'))], [SKIPPED_LINE]);
  assert.equal(lines.finish(), undefined);
});

function childDouble() {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const stdio: ChildProcessWithoutNullStreams['stdio'] = [stdin, stdout, stderr, undefined, undefined];
  return Object.assign(new ChildProcess(), { stdin, stdout, stderr, stdio, killed: false, kill() { this.killed = true; return true; } });
}

test('Codex drops the whole oversize reply, keeps independent requests and ignores an old child after reconnect', async () => {
  const bridge = new CodexBridge({ codexBin: null }), first = childDouble(), next = childDouble();
  bridge.attachAppServer(first);
  const a = bridge.send('first'), b = bridge.send('second'), c = bridge.send('third');
  const firstFailure = assert.rejects(a, { message: 'pipe failed', transport: true });
  const thirdFailure = assert.rejects(c, { message: 'pipe failed', transport: true });
  // Whitespace plus JSON is valid JSON: a prematurely reset decoder could resolve request 1.
  const padding = Buffer.alloc(64 * 1024, 32);
  for (let written = 0; written <= MAX_RPC_LINE_BYTES; written += padding.length) first.stdout.write(padding);
  first.stdout.write('{"id":1,"result":"discard"}\n{"id":2,"result":"ok"}\r\n');
  assert.deepEqual(await b, { id: 2, result: 'ok' });
  assert.deepEqual([...bridge.pending.keys()], [1, 3]);
  first.stderr.emit('error', new Error('pipe failed'));
  await Promise.all([firstFailure, thirdFailure]);
  assert.equal(first.killed, true);
  assert.equal(bridge.proc, null);
  bridge.attachAppServer(next);
  const d = bridge.send('next');
  first.stdout.write('{"id":4,"result":"stale"}\n');
  first.emit('close', 0);
  assert.equal(bridge.proc, next);
  next.stdout.end('{"id":4,"result":"final"}');
  assert.deepEqual(await d, { id: 4, result: 'final' });
  assert.equal(bridge.pending.size, 0);
});

test('Antigravity history skips a complete oversized record and reads the following final line without LF', async t => {
  const file = fixture(t), input = JSON.stringify({ type: 'USER_INPUT', step_index: 1, content: '本地任务' });
  const response = (content: string) => JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, content });
  const tools = JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, tool_calls: [{ id: 'a', name: 'one' }, { id: 'b', name: 'two' }] });
  const unnamed = JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'ambiguous' });
  const named = JSON.stringify({ type: 'GENERIC', tool_call_id: 'b', status: 'DONE', content: 'known' });
  fs.writeFileSync(file, [input, tools, ' '.repeat(MAX_LOG_LINE_BYTES + 1) + response('discard'), unnamed, named, response('可读')].join('\r\n'));
  const bridge = new AntigravityBridge({ agyHome: path.dirname(file) }, {});
  const { turns } = await bridge.parseTranscript(file);
  assert.deepEqual(turns.flatMap(turn => turn.messages.map(message => message.text)), ['可读']);
  assert.equal(turns[0]?.steps.find(step => step.id === 'b')?.output, 'known');
  assert.ok(!turns[0]?.steps.find(step => step.id === 'a')?.output);
});

test('JSONL tail discards an oversized line across polls, survives truncation, and waits for split UTF-8 and LF', t => {
  const file = fixture(t), seen: unknown[] = [], errors: unknown[] = [];
  fs.writeFileSync(file, Buffer.alloc(MAX_LOG_LINE_BYTES + 1, 32));
  const tail = tailJsonl(file, 0, record => seen.push(record), { onError: err => errors.push(err) });
  t.after(() => tail.close());
  tail.read();
  fs.appendFileSync(file, '{"skip":true}\n{"next":1}\n'); tail.read();
  fs.appendFileSync(file, Buffer.alloc(MAX_LOG_LINE_BYTES + 1, 32)); tail.read();
  const unicode = Buffer.from('{"text":"中文"}\n'), split = unicode.indexOf(Buffer.from('中')) + 1;
  fs.writeFileSync(file, unicode.subarray(0, split)); tail.read();
  fs.appendFileSync(file, unicode.subarray(split, -1)); tail.read();
  assert.deepEqual(seen, [{ next: 1 }]);
  fs.appendFileSync(file, '\n'); tail.read();
  assert.deepEqual(seen, [{ next: 1 }, { text: '中文' }]); assert.deepEqual(errors, []);
});

test('lifecycle index holds file offsets for partial lines, resumes UTF-8 and reindexes after truncation', async t => {
  const file = fixture(t), reader = new CodexLifecycle();
  const record = (id: string) => JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: id } });
  // Split a code point exactly across two 64 KiB reads and deliver the final byte in another poll.
  const unicode = Buffer.from(record('中'));
  fs.writeFileSync(file, Buffer.alloc(65535 - unicode.indexOf(Buffer.from('中')), 32));
  fs.appendFileSync(file, unicode.subarray(0, unicode.indexOf(Buffer.from('中')) + 1));
  assert.equal((await reader.read(file)).turns.size, 0);
  fs.appendFileSync(file, unicode.subarray(unicode.indexOf(Buffer.from('中')) + 1)); fs.appendFileSync(file, '\n');
  fs.appendFileSync(file, Buffer.alloc(MAX_LOG_LINE_BYTES + 1, 32));
  assert.deepEqual([...(await reader.read(file)).turns.keys()], ['中']);
  const unnamedEnd = JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } });
  fs.appendFileSync(file, [record('drop'), unnamedEnd, record('next'), ''].join('\n'));
  const resumed = await reader.read(file);
  assert.deepEqual([...resumed.turns.keys()], ['中', 'next']);
  assert.equal(resumed.turns.get('中')?.status, 'running');
  fs.writeFileSync(file, record('new') + '\n');
  assert.deepEqual([...(await reader.read(file)).turns.keys()], ['new']);
});
