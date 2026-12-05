import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { connect, followSession } from '../src/client/js/api.js';
import { followEvents } from '../src/client/js/event-stream.js';
import { at } from './support.js';

// Deliver queued frames even after close, as can happen with an already queued browser event.
function browser(t: TestContext) {
  const sources: Source[] = [];
  class Source extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState: number = Source.CONNECTING;
    onopen?: () => void;
    onerror?: () => void;
    constructor(readonly url: string) { super(); sources.push(this); }
    open() { this.readyState = Source.OPEN; this.onopen?.(); }
    fail(state: number) { this.readyState = state; this.onerror?.(); }
    frame(type: string, data: object) { this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) })); }
    close() { this.readyState = Source.CLOSED; }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource');
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Source });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'EventSource', original); else Reflect.deleteProperty(globalThis, 'EventSource'); });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { Source, sources, latest: () => at(sources, -1), tick: (ms: number) => t.mock.timers.tick(ms) };
}

test('native retry at two seconds stays silent; prolonged disconnect is announced once and clears on a frame', t => {
  const { Source, sources, latest, tick } = browser(t);
  const status: string[] = [];
  const stream = followEvents(() => '/overview', { activity: () => status.push('snapshot') }, {
    opened: again => status.push(again ? 'recovered' : 'open'), interrupted: () => status.push('warning'),
  });
  latest().open();
  latest().fail(Source.CONNECTING);
  tick(2000);
  assert.deepEqual(status, ['open']);
  assert.equal(sources.length, 1);
  latest().open();
  tick(500);
  assert.deepEqual(status, ['open', 'recovered']);
  latest().fail(Source.CONNECTING);
  tick(1800);
  latest().fail(Source.CONNECTING);
  tick(699);
  assert.equal(status.includes('warning'), false);
  tick(1);
  latest().fail(Source.CONNECTING);
  tick(8000);
  assert.equal(sources.length, 1);
  assert.equal(status.filter(s => s === 'warning').length, 1);
  latest().frame('activity', {});
  assert.deepEqual(status.slice(-2), ['recovered', 'snapshot']);
  stream.close();
});

test('terminal errors recreate one source with capped exponential backoff; opening resets the delay', t => {
  const { Source, sources, latest, tick } = browser(t);
  const stream = followEvents(() => '/activity', {});
  for (const wait of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    const previous = latest(), before = sources.length;
    previous.fail(Source.CLOSED);
    previous.fail(Source.CLOSED);
    tick(wait - 1);
    assert.equal(sources.length, before);
    tick(1);
    assert.equal(sources.length, before + 1);
  }
  latest().open();
  const before = sources.length;
  latest().fail(Source.CLOSED);
  tick(1000);
  assert.equal(sources.length, before + 1);
  stream.close();
});

test('waking disconnected streams retires old callbacks and timers; closing prevents all future work', t => {
  const { Source, sources, latest, tick } = browser(t);
  const log: string[] = [];
  const stream = followEvents(() => '/events', { activity: () => log.push('frame') }, {
    opened: () => log.push('open'), interrupted: () => log.push('warning'),
  });
  const first = latest();
  first.open();
  stream.wake();
  assert.equal(sources.length, 1);
  first.fail(Source.CLOSED);
  stream.wake();
  const second = latest();
  first.open(); first.frame('activity', {}); first.fail(Source.CLOSED);
  second.open(); second.frame('activity', {});
  tick(30000);
  assert.equal(sources.length, 2);
  assert.deepEqual(log, ['open', 'open', 'frame']);
  second.fail(Source.CONNECTING);
  stream.wake();
  const third = latest();
  third.fail(Source.CLOSED);
  stream.close();
  third.open(); third.frame('activity', {}); third.fail(Source.CLOSED);
  stream.wake(); tick(90000);
  assert.equal(sources.length, 3);
  assert.deepEqual(log, ['open', 'open', 'frame']);
});

test('fresh session sources resume at the latest applied frame or ready cursor; retired reset is ignored', t => {
  const { Source, latest, tick } = browser(t);
  let cursor: string | null = 'epoch:1';
  let resets = 0;
  const stream = followSession('engine space', 'a/b', () => cursor, {
    event(data) { cursor = data.id; }, ready(data) { cursor = data.cursor; }, reset() { resets++; },
  }, {});
  const first = latest();
  assert.equal(first.url, '/api/sessions/engine%20space/a%2Fb/events?after=epoch%3A1');
  first.frame('ready', { cursor: 'epoch:4', activeTurn: null });
  first.frame('bridge', { type: 'queue.updated', id: 'epoch:5', data: { paused: true, items: [] } });
  first.fail(Source.CLOSED);
  tick(1000);
  assert.equal(latest().url, '/api/sessions/engine%20space/a%2Fb/events?after=epoch%3A5');
  first.frame('ready', { cursor: 'old', activeTurn: null });
  first.frame('bridge', { id: 'old' });
  first.frame('reset', {});
  assert.equal(cursor, 'epoch:5');
  assert.equal(resets, 0);
  latest().frame('ready', { cursor: 'new:3', activeTurn: null });
  latest().fail(Source.CONNECTING); stream.wake();
  assert.match(latest().url, /after=new%3A3$/);
  latest().frame('reset', {});
  assert.equal(resets, 1);
  stream.close();
});

test('the low-level connect API still provides caller-owned raw events and immediate errors', t => {
  const { Source, latest, sources, tick } = browser(t);
  const log: string[] = [];
  const source = connect('one', 'two', null, { event: e => log.push(e.id), ready: e => log.push(e.cursor || ''), reset: () => log.push('reset'), error: () => log.push('error') });
  assert.equal(source, latest());
  assert.equal(source.url, '/api/sessions/one/two/events');
  latest().frame('bridge', { id: 'b' }); latest().frame('ready', { cursor: 'r' });
  latest().frame('reset', {}); latest().fail(Source.CLOSED); tick(30000);
  assert.deepEqual(log, ['b', 'r', 'reset', 'error']);
  assert.equal(sources.length, 1);
  source.close();
});
