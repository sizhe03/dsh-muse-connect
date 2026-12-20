import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createMuseAdapter } from '../src/adapter.js';

const key = 'test-key';

async function withServer(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

test('pre-send account_busy waits retry_after_s and retries only the POST', async () => {
  let posts = 0;
  const { server, baseUrl } = await withServer((req, res) => {
    if (req.url === '/pi/v1/turn') {
      posts++;
      if (posts === 1) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'account_busy', retry_after_s: 0.05 })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, 'node', { registered: true });
      sse(res, 'session', { type: 'session', session_id: 'busy-test-session' });
      sse(res, 'text', { delta: 'READY-AFTER-WAIT' });
      sse(res, 'final_text', { text: 'READY-AFTER-WAIT' });
      sse(res, 'done', { status: 'completed' });
      res.end(); return;
    }
    res.writeHead(404); res.end();
  });
  try {
    const adapter = createMuseAdapter({ baseUrl, apiKey: key, provider: 'muse', displayName: 'Muse Test', nodeId: 'node', nodeDisplayName: 'Node', requestTimeoutMs: 10000, toolTimeoutMs: 5000, maxHistoryChars: 1000, maxSystemChars: 1000 });
    const events = [];
    for await (const ev of adapter.stream({ sessionId: 'busy', model: 'auto/auto', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) events.push(ev);
    assert.equal(posts, 2);
    assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), 'READY-AFTER-WAIT');
    assert.equal(events.at(-1).type, 'finish');
    assert.equal(events.at(-1).reason.kind, 'stop');
  } finally { server.close(); await once(server, 'close'); }
});

test('a concurrent session keeps retrying pre-send account_busy while the account is running another turn', async () => {
  let posts = 0;
  const { server, baseUrl } = await withServer((req, res) => {
    if (req.url === '/pi/v1/turn') {
      posts++;
      if (posts <= 4) { res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'account_busy', retry_after_s: 0.02, held_state: 'running' })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, 'text', { delta: 'SECOND-SESSION-OK' });
      sse(res, 'final_text', { text: 'SECOND-SESSION-OK' });
      sse(res, 'done', { status: 'completed' }); res.end(); return;
    }
    res.writeHead(404); res.end();
  });
  try {
    const adapter = createMuseAdapter({ baseUrl, apiKey: key, provider: 'muse', displayName: 'Muse Test', nodeId: 'node', nodeDisplayName: 'Node', requestTimeoutMs: 10000, toolTimeoutMs: 5000, maxHistoryChars: 1000, maxSystemChars: 1000 });
    const events = [];
    for await (const ev of adapter.stream({ sessionId: 'busy-queue', model: 'auto/auto', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'wait for account' }] }] })) events.push(ev);
    assert.equal(posts, 5);
    assert.equal(events.filter(e => e.type === 'text-delta').map(e => e.text).join(''), 'SECOND-SESSION-OK');
  } finally { server.close(); await once(server, 'close'); }
});

test('two device invokes queued before the first tool result are both delivered and correlated', async () => {
  const posted = [];
  let turnRes = null;
  const { server, baseUrl } = await withServer((req, res, raw) => {
    if (req.url === '/pi/v1/turn') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }); turnRes = res;
      sse(res, 'node', { registered: true });
      sse(res, 'session', { session_id: 'parallel-session' });
      sse(res, 'invoke', { turn_id: 'turn-p', request_id: 'call-1', command: 'read', params: { path: 'a.txt' }, timeout_ms: 120000 });
      sse(res, 'invoke', { turn_id: 'turn-p', request_id: 'call-2', command: 'read', params: { path: 'b.txt' }, timeout_ms: 120000 });
      return;
    }
    if (req.url === '/pi/v1/invoke_result') {
      const body = JSON.parse(raw); posted.push(body);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
      sse(turnRes, 'invoke_ack', { request_id: body.request_id, response: { resolved: true, submission_status: 'completed' } });
      if (posted.length === 2) {
        sse(turnRes, 'text', { delta: 'BOTH-READS-DONE' }); sse(turnRes, 'final_text', { text: 'BOTH-READS-DONE' }); sse(turnRes, 'done', { status: 'completed' }); turnRes.end();
      }
      return;
    }
    res.writeHead(404); res.end();
  });
  try {
    const adapter = createMuseAdapter({ baseUrl, apiKey: key, provider: 'muse', displayName: 'Muse Test', nodeId: 'node', nodeDisplayName: 'Node', requestTimeoutMs: 10000, toolTimeoutMs: 5000, maxHistoryChars: 1000, maxSystemChars: 1000 });
    const tools = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }];
    const call = async messages => { const out = []; for await (const ev of adapter.stream({ sessionId: 'parallel', model: 'auto/auto', tools, messages })) out.push(ev); return out; };
    const first = await call([{ role: 'user', content: [{ type: 'text', text: 'read both' }] }]);
    assert.equal(first.find(e => e.type === 'tool-call-delta').id, 'call-1');
    assert.equal(first.at(-1).reason.kind, 'tool-calls');
    assert.equal(posted.length, 0);
    const second = await call([{ role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'A-DATA' }] }]);
    assert.equal(posted.length, 1, 'result for the first call is posted before the second queued invoke is yielded');
    assert.equal(posted[0].request_id, 'call-1');
    assert.equal(second.find(e => e.type === 'tool-call-delta').id, 'call-2');
    assert.equal(second.at(-1).reason.kind, 'tool-calls');
    const third = await call([{ role: 'tool', toolCallId: 'call-2', content: [{ type: 'text', text: 'B-DATA' }] }]);
    assert.equal(posted.length, 2);
    assert.equal(posted[1].request_id, 'call-2');
    assert.equal(third.filter(e => e.type === 'text-delta').map(e => e.text).join(''), 'BOTH-READS-DONE');
    assert.equal(third.at(-1).reason.kind, 'stop');
  } finally { try { turnRes?.end(); } catch {} server.close(); await once(server, 'close'); }
});

test('aborting a waiting DSH model call posts /pi/v1/thread/cancel with the Muse session id', async () => {
  const cancelBodies = [];
  let turnRes = null;
  const { server, baseUrl } = await withServer((req, res, raw) => {
    if (req.url === '/pi/v1/turn') {
      turnRes = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      sse(res, 'node', { registered: true });
      sse(res, 'session', { type: 'session', session_id: 'cancel-session-123' });
      return;
    }
    if (req.url === '/pi/v1/thread/cancel') {
      cancelBodies.push(JSON.parse(raw)); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ cancelled: true, status: 'interrupted' })); try { turnRes?.end(); } catch {} return;
    }
    res.writeHead(404); res.end();
  });
  try {
    const adapter = createMuseAdapter({ baseUrl, apiKey: key, provider: 'muse', displayName: 'Muse Test', nodeId: 'node', nodeDisplayName: 'Node', requestTimeoutMs: 10000, toolTimeoutMs: 5000, maxHistoryChars: 1000, maxSystemChars: 1000 });
    const controller = new AbortController();
    const gen = adapter.stream({ sessionId: 'cancel', model: 'auto/auto', tools: [], signal: controller.signal, messages: [{ role: 'user', content: [{ type: 'text', text: 'wait forever' }] }] });
    const pending = gen.next();
    for (let i = 0; i < 100 && !turnRes; i++) await new Promise(r => setTimeout(r, 20));
    assert.ok(turnRes, 'turn request reached mock bridge');
    await new Promise(r => setTimeout(r, 30));
    controller.abort(new Error('test cancel'));
    await assert.rejects(pending, /cancel|abort/i);
    for (let i = 0; i < 100 && cancelBodies.length === 0; i++) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(cancelBodies, [{ session_id: 'cancel-session-123' }]);
  } finally { try { turnRes?.end(); } catch {} server.close(); await once(server, 'close'); }
});
