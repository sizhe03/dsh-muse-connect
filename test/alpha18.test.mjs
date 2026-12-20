import test from 'node:test';
import assert from 'node:assert/strict';

import { createMuseAdapter } from '../src/adapter.js';

const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const tools = [{ name: 'read', parameters: { type: 'object', properties: {} } }];
const options = messages => ({ sessionId: 'recovery', tools, messages });
const user = [{ role: 'user', content: 'continue the current task' }];

function mockBridge(t, { warning = true, cancelReply = { cancelled: true, released: true, status: 'interrupted' }, hardTimeout = false } = {}) {
  let turns = 0;
  let cancels = 0;
  const debug = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/thread/cancel')) {
      cancels += 1;
      return Response.json(cancelReply);
    }
    if (!url.endsWith('/pi/v1/turn')) throw new Error('unexpected request');
    turns += 1;
    if (turns > 1) {
      return new Response(frame('text', { delta: 'RECOVERED-18' }) + frame('done', { status: 'completed' }), { headers: { 'x-muse-turn-id': `turn-${turns}` } });
    }
    return new Response(new ReadableStream({ start(controller) {
      if (warning) controller.enqueue(new TextEncoder().encode(frame('warning', { message: 'node.heartbeat failed: gateway_error' })));
      init.signal.addEventListener('abort', () => controller.close(), { once: true });
    } }), { headers: { 'x-muse-turn-id': 'turn-first' } });
  });
  const adapter = createMuseAdapter({
    baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture', nodeId: 'fixture',
    idleTimeoutMs: hardTimeout ? 1000 : 35, requestTimeoutMs: hardTimeout ? 35 : 1000,
  }, { debug: (name, data) => debug.push({ name, data }) });
  return { adapter, debug, counts: () => ({ turns, cancels }) };
}

async function collect(stream) {
  const output = [];
  for await (const event of stream) output.push(event);
  return output;
}

test('a warned idle timeout cancels once and recovers one bounded turn', async t => {
  const { adapter, debug, counts } = mockBridge(t);
  const events = await collect(adapter.stream(options(user)));
  assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), 'RECOVERED-18');
  assert.equal(counts().turns, 2);
  assert.equal(counts().cancels, 1);
  assert.equal(debug.filter(e => e.name === 'idle_recovery_start').length, 1);
  assert.equal(debug.filter(e => e.name === 'idle_recovery_ready').length, 1);
  await adapter.close();
});

test('an idle timeout without a node warning stays a failure', async t => {
  const { adapter, counts } = mockBridge(t, { warning: false });
  await assert.rejects(collect(adapter.stream(options(user))), /idle timeout/);
  assert.deepEqual(counts(), { turns: 1, cancels: 1 });
  await adapter.close();
});

test('an unconfirmed cancellation never starts the recovery turn', async t => {
  const { adapter, counts } = mockBridge(t, { cancelReply: { cancelled: false, released: false, status: 'running' } });
  await assert.rejects(collect(adapter.stream(options(user))), /remote cancellation unconfirmed/);
  assert.deepEqual(counts(), { turns: 1, cancels: 1 });
  await adapter.close();
});

test('the explicit hard timeout never uses idle recovery', async t => {
  const { adapter, counts } = mockBridge(t, { hardTimeout: true });
  await assert.rejects(collect(adapter.stream(options(user))), /turn timeout/);
  assert.deepEqual(counts(), { turns: 1, cancels: 1 });
  await adapter.close();
});

test('exposes DSH image capability hooks for text-only model switching', () => {
  const adapter = createMuseAdapter({ baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture', nodeId: 'fixture' });
  assert.equal(typeof adapter.imageRequestPricing, 'function');
  assert.equal(adapter.imageRequestPricing('muse', 'auto/auto'), undefined);
  assert.deepEqual(adapter.imageRequestTarget('muse', 'auto/auto', { width: 3, height: 4, bytes: 12 }), {
    width: 3, height: 4, maxImageBytes: 12, imageTargetBytes: 12,
  });
  return adapter.close();
});
