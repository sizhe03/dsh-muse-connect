import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import {createMuseAdapter} from '../src/adapter.js';
import {MuseTurn} from '../src/turn.js';

const cfg={baseUrl:'http://127.0.0.1:1',apiKey:'offline',nodeId:'node',requestTimeoutMs:10000,toolTimeoutMs:8000};
const opts={sessionId:'one',model:'auto/auto',tools:[{name:'read',parameters:{type:'object',properties:{path:{type:'string'}}}}],messages:[{role:'user',content:'fixture'}]};
const frame=(type,data)=>'event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n';
const completed=()=>new Response(frame('final_text',{text:'recovered'})+frame('done',{status:'completed'}));
const result=()=>Response.json({cancelled:true,status:'interrupted',cancel_unconfirmed:false,released:true});
async function consume(generator){const events=[];for await(const e of generator)events.push(e);return events;}

test('aborting before dispatch sends no prompt',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>completed());
  const adapter=createMuseAdapter(cfg);
  await assert.rejects(consume(adapter.stream({...opts,signal:AbortSignal.abort()})),/abort/i);
  assert.equal(fetch.mock.callCount(),0);
});

test('cancel between DSH tool steps removes the old state and targets only the matching turn',async t=>{
  const ac=new AbortController(), posts=[], cancels=[];
  const first=frame('invoke',{turn_id:'turn-1',request_id:'call-1',command:'read',params:{path:'a.txt'}});
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/cancel')){cancels.push(JSON.parse(init.body));return result();}
    assert.ok(url.endsWith('/turn'));
    posts.push(JSON.parse(init.body));
    if(posts.length>1)return completed();
    return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(first));init.signal.addEventListener('abort',()=>c.close());}}),{headers:{'x-muse-turn-id':'turn-1'}});
  });
  const adapter=createMuseAdapter(cfg);
  const firstEvents=await consume(adapter.stream({...opts,signal:ac.signal}));
  assert.equal(firstEvents.at(-1).reason.kind,'tool-calls');
  ac.abort();
  const next=await consume(adapter.stream({...opts,signal:new AbortController().signal}));
  assert.equal(next.find(x=>x.type==='text-delta').text,'recovered');
  assert.equal(posts.length,2);
  assert.notEqual(posts[1].client_id,posts[0].client_id);
  assert.deepEqual(cancels,[{turn_id:'turn-1',client_id:posts[0].client_id}]);
});

test('stop after response headers but before a Muse session is idempotent and awaits release confirmation',async t=>{
  const bodies=[];
  let arrived;
  const start=new Promise(resolve=>{arrived=resolve;});
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/cancel')){
      bodies.push(JSON.parse(init.body));
      return Response.json({cancelled:true,status:'cancelled',released:false});
    }
    return new Response(new ReadableStream({start(c){init.signal.addEventListener('abort',()=>c.close());setImmediate(arrived);}}),{headers:{'x-muse-turn-id':'turn-opening'}});
  });
  const turn=new MuseTurn(cfg,{prompt:'fixture'});
  turn.start();await start;
  assert.deepEqual(await Promise.all([turn.cancel(),turn.cancel()]),[false,false]);
  assert.deepEqual(bodies,[{turn_id:'turn-opening',client_id:turn.clientId}]);
});

test('aborted account_busy delay does not retry or cancel somebody else',async t=>{
  let signalBusy;
  const busy=new Promise(resolve=>{signalBusy=resolve;});
  const fetch=t.mock.method(globalThis,'fetch',async()=>Response.json({error:'account_busy',retry_after_s:5},{status:503}));
  const turn=new MuseTurn(cfg,{prompt:'offline',debug:e=>{if(e==='account_busy_wait')signalBusy();}});
  turn.start();await busy;await turn.cancel();await pause(10);
  assert.equal(fetch.mock.callCount(),1);
  assert.equal(turn.closed,true);
});

test('late abort from a completed turn does not cancel its successor',async t=>{
  const fetch=t.mock.method(globalThis,'fetch',async()=>completed());
  const adapter=createMuseAdapter(cfg),first=new AbortController();
  await consume(adapter.stream({...opts,signal:first.signal}));
  const next=consume(adapter.stream({...opts,signal:new AbortController().signal}));
  first.abort();
  assert.equal((await next).at(-1).reason.kind,'stop');
  assert.equal(fetch.mock.callCount(),2);
});
