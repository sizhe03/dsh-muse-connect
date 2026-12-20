import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupService } from '../setup.js';
import { createMuseAdapter } from '../src/adapter.js';
import { loadConfig } from '../src/config.js';
import { MuseTurn } from '../src/turn.js';

const cfg = () => ({home:'C:\\fixture', baseUrl:'http://127.0.0.1:1',apiKey:'fixture',requestTimeoutMs:5000});
const status = async()=>({running:true,healthy:true,httpStatus:200,accounts:1});
const action={action:'test-account',id:'fixture'};
const wait = ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('plaintext, override and malformed unused DPAPI records never claim key protection', () => {
  const home=mkdtempSync(join(tmpdir(),'muse-key-test-'));
  try {
    const file=join(home,'provider.json');
    writeFileSync(file,JSON.stringify({apiKeyProtected:{plain:'dummy'}}));
    const env={MUSE_CONNECT_HOME:home};
    assert.equal(loadConfig(env).protected,false);
    writeFileSync(file,JSON.stringify({apiKeyProtected:{schema:'bad'}}));
    const c=loadConfig({...env,MUSE_CONNECT_BRIDGE_KEY:'override'});
    assert.equal(c.apiKey,'override'); assert.equal(c.protected,false);
    assert.throws(()=>loadConfig(env),/cannot unprotect/);
  } finally {rmSync(home,{recursive:true,force:true});}
});

test('coalesces settings and adapter loads, invalidates replacement account with same count', async t=>{
  const c=cfg(), svc=new SetupService(c,{status}), adapter=createMuseAdapter(c);
  let calls=0, id='account-one';
  t.mock.method(globalThis,'fetch',async url=>{
    if (url.endsWith('/admin/accounts')) return Response.json({accounts:[{id}]});
    assert.ok(url.endsWith('/pi/v1/models'));
    calls++; await wait(30);
    return Response.json({available_models:[{id}]});
  });
  const views=await Promise.all([svc.inspect(), svc.inspect(), svc.inspect(), adapter.listModels('muse')]);
  assert.equal(calls,1); assert.deepEqual(views[0].models,[id]); assert.equal(views[3][0].id,id);
  id='account-two'; assert.deepEqual((await svc.inspect()).models,[id]); assert.equal(calls,2);
  assert.equal((await adapter.listModels('muse'))[0].id,id);
});

test('malformed directory is an explicit error and recovers after short backoff', async t=>{
  const c=cfg(),svc=new SetupService(c,{status});
  let now=1000, calls=0;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async url=>url.endsWith('/admin/accounts')
    ? Response.json({accounts:[{id:'fixture'}]})
    : Response.json(++calls===1?null:{available_models:[{id:'valid'}]}));
  assert.match((await svc.inspect()).catalogError,/Invalid/);
  assert.match((await svc.inspect()).catalogError,/Invalid/);
  now+=2100;
  assert.deepEqual((await svc.inspect()).models,['valid']); assert.equal(calls,2);
});

test('legacy 409 retries once then reports fresh quota, never returns raw quota',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>++calls===1?Response.json({},{status:409}):
    Response.json({ok:true,quota:{found:true,checked_at:123,raw:'private fixture'}}));
  const svc=new SetupService(cfg(),{status});
  await svc.change(action);
  assert.equal(calls,2); assert.equal(svc.lastTest.quotaUpdated,true);
  assert.doesNotMatch(JSON.stringify(svc.lastTest),/private fixture/);
});

test('server-side wait exhaustion returns busy_account without repeating the wait',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({},{status:409,headers:{'X-Muse-Waited':'1'}});});
  const svc=new SetupService(cfg(),{status});
  await assert.rejects(svc.change(action),/busy_account/);
  assert.equal(calls,1); assert.equal(svc.lastTest,null);
});

test('duplicate checks are rejected and successful session with stale quota is marked',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;await wait(15);return Response.json({ok:true,quota_error:'private',quota:null});});
  const svc=new SetupService(cfg(),{status});
  const first=svc.change(action);
  await assert.rejects(svc.change(action),/busy_account/);
  await first;
  assert.equal(calls,1);assert.equal(svc.lastTest.ok,true);assert.equal(svc.lastTest.quotaUpdated,false);
  assert.doesNotMatch(JSON.stringify(svc.lastTest),/private/);
});

test('cancellation requires an affirmative terminal reply',async t=>{
  let response;
  t.mock.method(globalThis,'fetch',async()=>response);
  for (const [code,reply,expected] of [[500,{},false],[200,{cancelled:false,cancel_unconfirmed:true},false],
    [200,{cancelled:true,status:'running'},false],[200,{cancelled:true,status:'interrupted',cancel_unconfirmed:false},true]]) {
    response=Response.json(reply,{status:code});
    const events=[];
    const turn=new MuseTurn(cfg(),{prompt:'fixture',debug:event=>events.push(event)});
    turn.sessionId='fixture';
    assert.equal(await turn.cancel(),expected);
    assert.equal(events.at(-1),expected?'cancel_confirmed':'cancel_unconfirmed');
  }
});

test('negative tool receipt wins over a following done event, with no turn replay',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return new Response(
    'event: invoke_ack\ndata: {"request_id":"fixture","response":{"resolved":false,"submission_status":"stale_request"}}\n\n'+
    'event: done\ndata: {"status":"completed"}\n\n');});
  const adapter=createMuseAdapter(cfg());
  await assert.rejects(adapter.stream({sessionId:'fixture',tools:[],messages:[]}).next(),/rejected the tool result/);
  assert.equal(calls,1);
});

test('lost bridge clears stale green test state across restart',async()=>{
  let online=true;
  const svc=new SetupService(cfg(),{status:async()=>({healthy:online,running:online,accounts:0}),
    testAccount:async()=>({ok:true,quotaUpdated:true})});
  await svc.change(action);
  assert.equal(svc.lastTest.ok,true);
  online=false;
  assert.equal((await svc.inspect()).lastTest,null);
  online=true;
  assert.equal((await svc.inspect()).lastTest,null);
});
