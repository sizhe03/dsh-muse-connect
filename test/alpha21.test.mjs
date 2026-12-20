import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { redact } from '../src/redact.js';
import { createMuseAdapter } from '../src/adapter.js';

const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const opts = {sessionId: 's', messages: [{role:'user', content:'test'}],
  tools: [{name:'read', parameters:{type:'object', properties:{}}}]};
async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function fixture(t, {partial = false, onCancel} = {}) {
  const turns = [], cancels = [];
  const adapter = createMuseAdapter({baseUrl:'http://127.0.0.1:1', apiKey:'fixture', nodeId:'test',
    idleTimeoutMs:60, requestTimeoutMs:1500});
  t.after(() => adapter.close());
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/cancel')) {
      cancels.push(JSON.parse(init.body));
      await onCancel?.();
      return Response.json({cancelled:true, released:true, status:'interrupted'});
    }
    assert.ok(url.endsWith('/turn'));
    turns.push(JSON.parse(init.body).client_id);
    const id = 'turn-' + turns.length;
    if (turns.length > 2) return new Response(frame('text',{delta:'fresh'}) + frame('done',{status:'completed'}));
    return new Response(new ReadableStream({start(controller) {
      const content = turns.length === 1
        ? frame('warning',{message:'node.heartbeat failed: temporary'}) + (partial ? frame('text',{delta:'partial'}) : '')
        : frame('invoke',{turn_id:id, request_id:'call', command:'read', params:{}});
      controller.enqueue(new TextEncoder().encode(content));
      init.signal.addEventListener('abort', () => controller.close(), {once:true});
    }}), {headers:{'x-muse-turn-id':id}});
  });
  return {adapter,turns,cancels};
}

test('stop between recovered tool steps cancels the new owner and forgets the session', async t => {
  const ac = new AbortController();
  const {adapter,turns,cancels} = fixture(t);
  const events = await collect(adapter.stream({...opts, signal:ac.signal}));
  assert.equal(events.at(-1).reason.kind, 'tool-calls');
  ac.abort();
  assert.deepEqual(cancels, turns.map((client_id,i) => ({client_id, turn_id:'turn-'+(i+1)})));
  assert.equal((await collect(adapter.stream(opts))).find(e=>e.type==='text-delta').text,'fresh');
});

test('stop during the original cancellation confirmation prevents a recovery POST', async t => {
  const ac = new AbortController();
  const {adapter,turns} = fixture(t,{onCancel:async()=>{await new Promise(r=>setTimeout(r,10)); ac.abort();}});
  await assert.rejects(collect(adapter.stream({...opts, signal:ac.signal})),{name:'AbortError'});
  assert.equal(turns.length,1);
});

test('already streamed text cannot be replayed by idle recovery', async t => {
  const {adapter,turns} = fixture(t,{partial:true});
  await assert.rejects(collect(adapter.stream(opts)), /idle timeout/);
  assert.equal(turns.length,1);
});

test('a pending deadline works even without an open socket', () => {
  const moduleUrl = new URL('../src/turn.js',import.meta.url).href;
  const result = spawnSync(process.execPath,['--input-type=module','-e',`
    import {MuseTurn} from '${moduleUrl}';
    const turn = new MuseTurn({}, {prompt:'test'});
    turn._arm('idle',20);
    await turn.next();
    console.log(turn.error.code);
  `],{encoding:'utf8', timeout:5000,windowsHide:true});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout.trim(),'MUSE_IDLE_TIMEOUT');
});

test('credentials are redacted before logging or surfacing SSE errors', async t => {
  for (const sample of ['hatch_gw=secret', '__Host-hatch_one_tap=secret',
    'https://name:secret@example.org', '{"cookies":{"name":"secret"}}', 'Bearer secret']) {
    assert.doesNotMatch(redact(sample), /secret/);
  }
  const debug = [];
  const adapter = createMuseAdapter({baseUrl:'http://127.0.0.1:1', apiKey:'private-key', nodeId:'t'},
    {debug: (...args) => debug.push(args)});
  t.mock.method(globalThis, 'fetch', async () => new Response(
    frame('warning', {message:'private-key Cookie: secret'}) +
    frame('error', {code:'auth',message:'private-key hatch_sess=secret'})));
  await assert.rejects(collect(adapter.stream(opts)), e => {
    assert.doesNotMatch(e.message, /private-key|secret/);
    return true;
  });
  assert.doesNotMatch(JSON.stringify(debug), /private-key|secret/);
  await adapter.close();
});
