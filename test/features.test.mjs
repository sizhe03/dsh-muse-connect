import test from 'node:test';
import assert from 'node:assert/strict';
import { createMuseAdapter } from '../src/adapter.js';
import { safeAccount } from '../setup.js';

const cfg = { baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture', nodeId: 'test' };
const frame = (event, obj) => 'event: ' + event + '\ndata: ' + JSON.stringify(obj) + '\n\n';
const done = frame('done', {status: 'completed'});
const user = content => ({role: 'user', content});
const image = id => ({type:'image', attachment:{id, bytes:10, width:2, height:2}});
async function collect(a, messages, extra = {}) {
  let result = '';
  for await (const ev of a.stream({messages, ...extra})) if (ev.type === 'text-delta') result += ev.text;
  return result;
}
test('only current user attachments are read, image-only prompt, auxiliary stays text-only', async t => {
  const reads = [], calls = [];
  const a = createMuseAdapter(cfg,{resolveAttachments:()=>({readImageRequest: async (ref,target) => {
    reads.push(ref.id);
    assert.equal(target.maxImageBytes,10);
    return {mediaType:'image/png',data:Buffer.from('89504e470d0a1a0a','hex')};
  }})});
  t.mock.method(globalThis,'fetch',async (url,req)=>{
    calls.push({url,body:JSON.parse(req.body)});
    return new Response(frame('final_text',{text:'yes'})+done);
  });
  const msgs = [user([image('old')]),user('previous'),{...user([image('new')]),source:{kind:'user'}},
    {...user('context'),source:{kind:'runtime-context'}},{...user('time'),source:{kind:'time-context'}}];
  assert.equal(await collect(a,msgs),'yes');
  assert.equal(await collect(a,msgs,{purpose:'title'}),'yes');
  assert.deepEqual(reads,['new']);
  assert.ok(calls[0].url.endsWith('/turn/images'));
  assert.match(calls[0].body.prompt,/Describe the attached/);
  assert.deepEqual(calls[0].body.images,['data:image/png;base64,iVBORw0KGgo=']);
  assert.equal(calls[1].body.images,undefined);
});
test('attachments fail closed without bytes, on limits or against old bridges',async t=>{
  let posts=0;
  t.mock.method(globalThis,'fetch', async () => {posts++;return new Response('',{status:404});});
  const messages=[user([image('new')])];
  await assert.rejects(collect(createMuseAdapter(cfg),messages),/附件服务/);
  const a=createMuseAdapter(cfg,{resolveAttachments:()=>({readImageRequest:async()=>({mediaType:'image/jpeg',data:Buffer.from('ok')})})});
  await assert.rejects(collect(a,[user(Array(5).fill(image('a')))]),/4 张/);
  assert.equal(posts,0);
  await assert.rejects(collect(a,messages),/bridge upgrade/);
  assert.equal(posts,1);
});
test('byte-split UTF-8, LF/CR/CRLF, snapshot overlap and an unterminated final frame',async t=>{
  const wire=frame('text',{text:'猫'}).replaceAll('\n','\r')+
    frame('text',{text:'猫😺'}).replaceAll('\n','\r\n')+frame('text',{text:'猫'})+
    frame('text',{delta:'！'})+frame('text_done',{text:'猫😺！尾'})+done.trimEnd();
  t.mock.method(globalThis,'fetch', async () => new Response(new ReadableStream({start(c){
    for (const byte of Buffer.from(wire)) c.enqueue(Uint8Array.of(byte));
    c.close();
  }})));
  assert.equal(await collect(createMuseAdapter(cfg),[user('go')]),'猫😺！尾');
});
test('turn counters are bounded and never expose payloads or invent charges',()=>{
  const turns=Array.from({length:23},(_,at)=>({at,input_chars:10,output_bytes:5,status:'completed',prompt:'secret',credits_used:at===22?0:null}));
  Object.assign(turns.at(-1), {tool_requests:2,tool_acks:1,tool_errors:0,tool_params:'secret'});
  Object.assign(turns.at(-2), {tool_requests:-1,tool_acks:1.1,tool_errors:'secret'});
  const a=safeAccount({recent_turns:turns,quota:{weekly_used_pct:20,weekly_delta:3}});
  for (const [key,count] of Object.entries({tool_requests:2,tool_acks:1,tool_errors:0})) {
    assert.equal(a.recentTurns[0][key],count);
    assert.equal(a.recentTurns[1][key],undefined);
  }
  assert.equal(a.recentTurns.length,20);
  assert.equal(a.recentTurns[0].credits_used,0);
  assert.equal(a.recentTurns[1].credits_used,undefined);
  assert.equal(a.quota.weeklyDelta,3);
  assert.ok(!JSON.stringify(a).includes('secret'));
});

test('closing an adapter interrupts attachment preparation and prevents a late POST', async t => {
  let resolve;
  const pending=new Promise(r=>{resolve=r});
  const a=createMuseAdapter(cfg,{resolveAttachments:()=>({readImageRequest:()=>pending})});
  const fetch=t.mock.method(globalThis,'fetch',async()=>{throw Error('unexpected POST')});
  const first=collect(a,[user([image('slow')])]);
  await assert.rejects(collect(a,[user('second')]),/已有请求/);
  await a.close();
  resolve({mediaType:'image/png',data:Buffer.from('bytes')});
  await assert.rejects(first,{name:'AbortError'});
  assert.equal(fetch.mock.callCount(),0);
});

test('DSH reminders cannot replace user requests or reattach an older image', async t => {
  const a=createMuseAdapter(cfg,{resolveAttachments:()=>{throw Error('old attachment accessed')}});
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url,req)=>{
    requests.push(JSON.parse(req.body));
    return new Response(frame('text',{delta:'ok'})+done);
  });
  await collect(a,[user([image('old')]),{role:'assistant',content:'answer'},user('new'),
    {...user('injected'),source:{kind:'runtime-context'}}]);
  assert.equal(requests[0].images,undefined);
  assert.ok(requests[0].prompt.endsWith('--- Current user request ---\nnew'));
});

test('parallel turns advertise exactly their own device and command fields', async t => {
  const a = createMuseAdapter(cfg);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, req) => {
    requests.push(JSON.parse(req.body));
    return new Response(frame('text', {delta: 'ok'}) + done);
  });
  const tools = [{name: 'read', parameters: {type: 'object', properties: {file_path: {type: 'string'}}, required: ['file_path']}}];
  await Promise.all(['left','right'].map(sessionId => collect(a,[user('test')],{tools,sessionId})));
  for (const {node,prompt} of requests) {
    assert.ok(prompt.includes(node.display_name));
    assert.ok(prompt.includes('node_id ' + node.node_id));
    assert.match(prompt, /required: file_path/);
    assert.ok(node.node_id.endsWith(node.display_name.split(' ').at(-1)));
  }
  assert.notEqual(requests[0].node.node_id,requests[1].node.node_id);
  assert.notEqual(requests[0].node.display_name,requests[1].node.display_name);
});
