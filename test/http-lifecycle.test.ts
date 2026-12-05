import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/server/config.js';
import { EventHub } from '../src/server/core/event-hub.js';
import { PluginHost } from '../src/server/core/plugin-host.js';
import type { RunService } from '../src/server/core/run-service.js';
import type { DictationStream, History, UnifiedSession } from '../src/shared/contract.js';
import { SessionObserver } from '../src/server/services/session-observer.js';
import { DictationService } from '../src/server/services/dictation.js';
import { EventStream } from '../src/server/services/event-stream.js';
import { manageHttpServers } from '../src/server/services/http-shutdown.js';
import { createApp } from '../src/server/server.js';
import { fake, hostOf, required } from './support.js';

// Deterministically model kernel backpressure and delayed write callbacks. The separate
// HTTP tests below exercise Node's real sockets, middleware and all three event routes.
function harness() {
  const frames: string[] = [], timeouts: number[] = [], noDelay: boolean[] = [];
  const socket = Object.assign(new EventEmitter(), { destroyed: false, setTimeout: (n: number) => timeouts.push(n),
    setNoDelay: (on: boolean) => noDelay.push(on) });
  const req = Object.assign(new EventEmitter(), { socket, setTimeout: (n: number) => timeouts.push(n) });
  let blocked = false;
  const callbacks: Array<(error?: Error) => void> = [];
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    socket, writableLength: 0, writableEnded: false, destroyed: false,
    setTimeout: (n: number) => timeouts.push(n), setHeader() {}, flushHeaders() {},
    write(frame: string, callback: (error?: Error) => void) {
      frames.push(frame); callbacks.push(callback);
      if (blocked) this.writableLength += Buffer.byteLength(frame);
      return !blocked;
    },
    end() { this.writableEnded = true; emitter.emit('finish'); emitter.emit('close'); },
    destroy() { this.destroyed = true; emitter.emit('close'); },
  });
  const stream = new EventStream(req as unknown as IncomingMessage, res as unknown as ServerResponse);
  return { stream, req, res, socket, frames, timeouts, noDelay, callbacks, block() { blocked = true; } };
}

test('SSE opens with retry, disables all idle timeouts and closes once on a deferred write error', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const h = harness();
  assert.deepEqual(h.timeouts, [0, 0, 0]); assert.deepEqual(h.noDelay, [true]);
  assert.deepEqual(h.frames, ['retry: 2000\n\n']);
  t.mock.timers.tick(15000);
  assert.equal(h.frames.at(-1), ': heartbeat\n\n');
  let releases = 0;
  h.stream.onClose(() => releases++);
  await Promise.resolve().then(() => h.callbacks.at(-1)!(new Error('peer reset')));
  assert.equal(h.res.destroyed, true);
  h.stream.onClose(() => releases++); // Replay/async setup handed back its cleanup after close.
  h.stream.end(); h.stream.send('bridge', {});
  t.mock.timers.tick(60000);
  assert.equal(releases, 2); assert.equal(h.frames.length, 2);
  assert.equal(h.socket.listenerCount('error'), 0);
});

test('an unread SSE client is detached on either sustained backpressure or excess additional bytes', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const fast = harness(); fast.block();
  fast.stream.send('bridge', 'x'.repeat(1300000)); fast.stream.send('ready', {});
  assert.equal(fast.stream.open, true);
  fast.res.emit('drain'); fast.stream.end();
  const stalled = harness(); stalled.block(); stalled.stream.send('bridge', 'small');
  t.mock.timers.tick(15000); assert.equal(stalled.res.destroyed, true);
  const flooded = harness(); flooded.block(); flooded.stream.send('bridge', 'small');
  flooded.stream.send('bridge', 'x'.repeat(3 * 1024 * 1024));
  assert.equal(flooded.res.destroyed, true); assert.equal(flooded.frames.length, 2);
});

async function until(predicate: () => boolean) {
  for (let n = 0; n < 800 && !predicate(); n++) await delay(5);
  assert.ok(predicate());
}

test('closing the last SSE observer discards a native read that finishes after release', async () => {
  let finish!: (history: History) => void;
  const host = new PluginHost();
  host.register({ ...required, id:'fixture', label:'Fixture', capabilities:{},
    read: () => new Promise<History>(resolve => { finish = resolve; }) });
  const hub = new EventHub();
  const runs = fake<RunService>({ get: () => fake<NonNullable<ReturnType<RunService['get']>>>({}) });
  const observer = new SessionObserver(host, hub, runs);
  const off = observer.acquire('fixture','chat');
  off();
  finish({ session: fake<UnifiedSession>({ metadata: { desktopQueue: [{ prompt:'late' }] } }), turns:[] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(observer.observers.size, 0);
  assert.equal(hub.journals.size, 0);
});

test('disposal ends dictation subscribers and cancels a late native stream without starting its timers', async () => {
  let readyStream!: (stream: DictationStream) => void, entered = false, cancelled = 0;
  const host = hostOf({ id:'fixture', label:'Fixture',
    dictate: () => new Promise<DictationStream>(resolve => { entered = true; readyStream = resolve; }) });
  const service = new DictationService(host);
  const started = service.start('fixture', {language:'en'});
  await until(() => entered);
  const [session] = service.sessions.values(); assert.ok(session);
  const snapshots: boolean[] = [];
  service.subscribe(session.id, snap => snapshots.push(snap.final));
  service.dispose(); service.dispose();
  readyStream({ send() {}, finish() {}, cancel() { cancelled++; } });
  await assert.rejects(started, { status:404 });
  assert.equal(service.sessions.size, 0); assert.equal(cancelled, 1);
  assert.equal(session.timer, undefined); assert.deepEqual(snapshots,[false,true]);
});

test('actual SSE routes preserve replay, cursor precedence, reset, dictation final and disconnect cleanup', { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-sse-'));
  const host = new PluginHost(), hub = new EventHub();
  let finishRead: () => void = () => {};
  const reading = new Promise<void>(resolve => { finishRead = resolve; });
  host.register({ ...required, id: 'fixture', label: 'Fixture', capabilities: {}, list: async () => [],
    read: async () => { await reading; return { session: null, turns: [] }; },
    dictate: ({ onText, onEnd }) => { onText('sample'); onEnd(); return { send() {}, finish() {}, cancel() {} }; } });
  const context = await createApp({ host, hub, config: { ...loadConfig(), port: 0, uploadsDir: dir,
    exportsDir: dir, settingsFile: path.join(dir,'settings.json') } });
  const server = createServer(context.app), close = manageHttpServers([server], context.dispose, 100);
  server.listen(0,'127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  t.after(async () => { finishRead(); await close(); fs.rmSync(dir, { recursive: true, force: true }); });
  async function readUntil(endpoint: string, marker: string, headers?: Record<string, string>) {
    const controller = new AbortController();
    const response = await fetch(url + endpoint, { signal: controller.signal, headers });
    assert.equal(response.status, 200); assert.match(response.headers.get('content-type') || '', /^text\/event-stream/);
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes(marker)) {
        const part = await reader.read();
        assert.equal(part.done, false, 'stream ended before ' + marker);
        text += decoder.decode(part.value, { stream: true });
      }
      assert.ok(text.startsWith('retry: 2000\n\n'));
      return text;
    } finally { controller.abort(); }
  }
  await readUntil('/api/activity/events', 'event: activity');
  await until(() => context.activity.clients === 0);
  assert.equal(context.activity.timer, null);
  const engine = 'fixture', id = 'hello', key = hub.key(engine, id);
  const before = hub.cursor(engine, id);
  // The first buffered event is >1 MiB. Other journal entries and ready are written in
  // the same synchronous subscribe() call, before a reader can drain the stream.
  for (const length of [1350000, 370000, 220000])
    hub.publish(engine, id, null, 'run.warning', {message:'x'.repeat(length), retrying:false, awaitingEnd:false});
  const replay = await readUntil('/api/sessions/fixture/hello/events?after=stale','event: ready',{'Last-Event-ID':before});
  assert.equal(replay.match(/event: bridge/g)?.length, 3); assert.ok(!replay.includes('event: reset'));
  assert.ok(replay.indexOf('event: ready') > replay.lastIndexOf('event: bridge'));
  await until(() => hub.bus.listenerCount(key) === 0);
  const reset = await readUntil('/api/sessions/fixture/hello/events?after=stale', 'event: ready');
  assert.match(reset, /event: reset/);
  await until(() => hub.bus.listenerCount(key) === 0);
  finishRead();
  const start = await fetch(url + '/api/dictation/fixture', {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
  assert.equal(start.status, 200);
  const { id: voice } = await start.json() as { id: string };
  const spoken = await fetch(url + '/api/dictation/fixture/' + voice + '/events');
  assert.match(await spoken.text(), /^retry: 2000\n\nevent: transcript\ndata: .*"final":true/);
  assert.equal(await fetch(url + '/api/health').then(r => r.status), 200);
});

test('concurrent shutdown releases multiple listeners, hanging clients and upgraded sockets, then allows rebinding', async t => {
  const servers = [createServer(() => {}), createServer(() => {})];
  servers[1]!.on('upgrade', () => {});
  let disposed = 0;
  const close = manageHttpServers(servers, async () => { disposed++; }, 50);
  for (const server of servers) { server.listen(0, '127.0.0.1'); await once(server,'listening'); }
  const ports = servers.map(server => { const address = server.address(); assert.ok(address && typeof address !== 'string'); return address.port; });
  const clients = ports.map(port => net.connect(port, '127.0.0.1'));
  t.after(async () => { for (const client of clients) client.destroy(); await close(); });
  await Promise.all(clients.map(client => once(client,'connect')));
  clients[0]!.write('GET /hang HTTP/1.1\r\nHost: localhost\r\n\r\n');
  const upgraded = once(servers[1]!, 'upgrade');
  clients[1]!.write('GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n');
  await upgraded;
  const closed = clients.map(client => once(client,'close'));
  const first = close(); assert.equal(first, close());
  await Promise.all([first, ...closed]); assert.equal(disposed, 1);
  assert.ok(servers.every(server => !server.listening));
  for (const port of ports) {
    const replacement = net.createServer(); replacement.listen(port,'127.0.0.1'); await once(replacement,'listening');
    await new Promise<void>(resolve => replacement.close(() => resolve()));
  }
});

test('CLI handles repeated signals and exits within its deadline even when plugin disposal hangs', {timeout: 15000}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-stop-cli-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
  const plugin = path.join(dir, 'stuck.plugin.js');
  fs.writeFileSync(plugin, 'export function setup() { return () => new Promise(() => {}); }');
  const child = spawn(process.execPath, ['--import','tsx','src/server/server.ts'], {
    env: {...process.env, PORT:'0', ACC_MANAGED:'', BRIDGE_PLUGIN_DIR:dir, BRIDGE_UPLOADS_DIR:dir, BRIDGE_EXPORTS_DIR:dir,
      BRIDGE_SETTINGS_FILE:path.join(dir,'settings.json'), ACC_TASK_FILE:':memory:'}, stdio:['ignore','pipe','pipe'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let out = '', err = '';
  child.stdout.on('data', chunk => { out += chunk; }); child.stderr.on('data', chunk => { err += chunk; });
  const exited = once(child,'exit');
  await until(() => out.includes('/tasks.html'));
  const match = /127\.0\.0\.1:(\d+)\//.exec(out); assert.ok(match && +match[1]! !== 4100);
  child.kill('SIGTERM'); await delay(20); child.kill('SIGINT');
  assert.deepEqual(await exited, [1,null]); assert.match(err, /shutdown timed out/);
});
