import test from 'node:test';
import assert from 'node:assert/strict';
import { createMuseAdapter } from '../src/adapter.js';
import { toolsToCommands } from '../src/tool-schema.js';
import { parsePlan, planInstructions, preventReplay } from '../src/structured.js';
import { loadConfig } from '../src/config.js';
import { SetupService } from '../setup.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const tools = [{name:'probe',parameters:{type:'object',properties:{
  nonce:{type:'string'},tags:{type:'array',items:{type:'integer'}},
},required:['nonce']}}];
const {entries} = toolsToCommands(tools);
const cfg = {toolTransport:'structured',baseUrl:'http://127.0.0.1:1',apiKey:'fixture',nodeId:'fixture'};
const sse = (name,data) => 'event: '+name+'\ndata: '+JSON.stringify(data)+'\n\n';
const call = (id, args = {nonce:'123'}) => JSON.stringify(['call',id,'probe',args]);
const finish = (raw,status='completed') => new Response(sse('final_text',{text:raw})+sse('done',{status}));
const idOf = body => JSON.parse(body).prompt.match(/\["call","([0-9a-f-]+)"/)[1];
const user = {role:'user',content:'probe 123'};
test('structured transport is the default, honors explicit overrides and is visible in settings',async t=>{
  const home=mkdtempSync(join(tmpdir(),'muse-transport-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env={MUSE_CONNECT_HOME:home,MUSE_CONNECT_BRIDGE_KEY:'test'};
  assert.equal(loadConfig(env).toolTransport,'structured');
  writeFileSync(join(home,'provider.json'),JSON.stringify({toolTransport:'structured'}));
  const service=new SetupService(loadConfig(env),{status:async()=>({running:false,healthy:false})});
  assert.equal((await service.inspect()).toolTransport,'structured');
  assert.equal(loadConfig({...env,MUSE_CONNECT_TOOL_TRANSPORT:'native'}).toolTransport,'native');
  assert.throws(()=>loadConfig({...env,MUSE_CONNECT_TOOL_TRANSPORT:'invalid'}),/Invalid toolTransport/);
});
async function step(a, messages, extra={}) {
  return Array.fromAsync(a.stream({sessionId:'fixture',tools,messages,...extra}));
}

test('only one complete, current, allowlisted action with valid fields may reach DSH', () => {
  const ok=call('id');
  assert.deepEqual(parsePlan(ok,'id',entries),{name:'probe',arguments:'{"nonce":"123"}'});
  assert.deepEqual(parsePlan('```json\n'+ok+'\n```','id',entries),{name:'probe',arguments:'{"nonce":"123"}'});
  const answer = JSON.stringify(['answer','id','示例：\n```js\nconsole.log(1)\n```']);
  assert.deepEqual(parsePlan('```json\n'+answer+'\n```','id',entries),{text:'示例：\n```js\nconsole.log(1)\n```'});
  for(const raw of [ok+ok,'please '+ok,'说明\n```json\n'+ok+'\n```','```json\n```json\n'+ok+'\n```\n```',call('old'),call('id',{}),
    call('id',{nonce:123}),call('id',{nonce:'123',tags:['1']}),call('id',{nonce:'123',extra:true}),
    '["call","id","probe",{"nonce":"123","__proto__":{}}]', '["call","id","shell",{}]',
    '["answer","id",""]', '["call","id","probe",null]', 'null', '']) {
    assert.throws(()=>parsePlan(raw,'id',entries),/未提交/);
  }
});

test('plan instructions include bounded field descriptions and nested array schema', () => {
  const text = planInstructions('id', [{ name: 'probe', description: 'Probe tool', parameters: { type: 'object', properties: {
    tags: { type: 'array', description: 'Integer tags', items: { type: 'integer', enum: [1, 2] } },
  } } }]);
  assert.match(text, /Integer tags/);
  assert.match(text, /"items":\{"type":"integer","enum":\[1,2\]\}/);
});

test('structured mode accepts only completed history, carries an actual result, and never creates a native node', async t=>{
  const a=createMuseAdapter(cfg);
  const ids=[];
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    const payload = JSON.parse(body);
    assert.equal(payload.node,undefined);
    assert.equal(payload.grace_timeout,0);
    const id=idOf(body);
    ids.push(id);
    if(ids.length===1) return finish(call(id));
    assert.match(JSON.parse(body).prompt,/Tool result probe .*OK: random-receipt/);
    return finish(JSON.stringify(['answer',id,'random-receipt']));
  });
  const first=await step(a,[user]);
  const block=first.find(e=>e.type==='block-end').block;
  assert.equal(block.name,'probe');
  assert.equal(first.some(e=>e.type==='text-delta'),false);
  const next=await step(a,[user,{role:'assistant',content:[block]},{role:'tool',toolCallId:block.id,content:'random-receipt'}]);
  assert.equal(next.find(e=>e.type==='text-delta').text,'random-receipt');
  assert.equal(new Set(ids).size,2);
});

test('same action without a fresh user request or matching result fails closed',()=>{
  const plan = parsePlan(call('id'),'id',entries);
  const block = {type:'tool-call',id:'dsh-1',...plan};
  const messages = [user,{role:'assistant',content:[block]}];
  assert.throws(()=>preventReplay(plan,messages),/未匹配/);
  messages.push({role:'tool',toolCallId:block.id,isError:true,content:'denied'});
  assert.throws(()=>preventReplay(plan,messages),/重复执行/);
  assert.doesNotThrow(()=>preventReplay(plan,[...messages,user]));
});

test('partial, cancelled or mixed-channel plans cannot dispatch',async t=>{
  for(const mode of ['stream','cancelled','device','ambiguous']) {
    const a=createMuseAdapter(cfg);
    const mock=t.mock.method(globalThis,'fetch',async(url,{body})=>{
      if(url.endsWith('cancel'))return Response.json({cancelled:true,released:true,status:'cancelled'});
      const raw=call(idOf(body));
      if(mode==='stream')return new Response(sse('text',{delta:raw})+sse('done',{status:'completed'}));
      if(mode==='ambiguous')return new Response(sse('final_text',{text:raw}).repeat(2)+sse('done',{status:'completed'}));
      if(mode==='device')return new Response(sse('invoke',{request_id:'other',command:'probe'})+sse('done',{status:'completed'}));
      return finish(raw,'interrupted');
    });
    await assert.rejects(step(a,[user]));
    await a.close();
    mock.mock.restore();
  }
});

test('a completed native session containing a gateway invoke timeout cannot claim success',async t=>{
  t.mock.method(globalThis,'fetch',async()=>finish('starting\n\nnode_invoke_timeout: Invoke timed out after 120000ms\n'));
  await assert.rejects(step(createMuseAdapter({...cfg,toolTransport:'native'}),[user]),/未收到 DSH 工具请求/);
});
