import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createMuseAdapter } from '../src/adapter.js';
import { turnBudgets } from '../src/config.js';

const cfg = { baseUrl:'http://127.0.0.1:1', apiKey:'offline', nodeId:'offline' };
const frame = (type, data) => 'event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n';
const finish = frame('final_text',{text:'ok'})+frame('done',{status:'completed'});
const run = async adapter => {
  let last;
  for await (const event of adapter.stream({sessionId:'one',messages:[{role:'user',content:'offline'}]})) last=event;
  return last.reason.kind;
};
function setup(t, options, schedule, confirmed=true) {
  const turns=[], cancels=[];
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const body=JSON.parse(init.body);
    if(url.endsWith('/cancel')){
      cancels.push(body);
      await delay(15);
      return Response.json({cancelled:confirmed,released:confirmed,status:confirmed?'interrupted':'running'});
    }
    turns.push(body);
    if(turns.length>1)return new Response(finish);
    return new Response(new ReadableStream({start(c){
      let closed=false;
      const send = str=>{if(!closed)c.enqueue(new TextEncoder().encode(str));};
      const close = ()=>{if(!closed){closed=true;c.close();}};
      init.signal.addEventListener('abort',close,{once:true});
      schedule(send,close,init.signal);
    }}),{headers:{'x-muse-turn-id':'owned'}});
  });
  return {turns,cancels,adapter:createMuseAdapter({...cfg,...options})};
}

test('independent default budgets, explicit legacy hard cap, no JS timer overflow',()=>{
  assert.deepEqual(turnBudgets(),{cancelTimeoutMs:50000,receiptTimeoutMs:45000,queueTimeoutMs:300000,idleTimeoutMs:180000,requestTimeoutMs:1800000});
  assert.equal(turnBudgets({requestTimeoutMs:300000}).requestTimeoutMs,300000);
  assert.equal(turnBudgets({cancelTimeoutMs:1000}).cancelTimeoutMs,1000);
  assert.throws(()=>turnBudgets({cancelTimeoutMs:0}),RangeError);
  for(const n of [-1,0,Infinity,2147483648]) assert.throws(()=>turnBudgets({idleTimeoutMs:n}),RangeError);
});
test('progress continues past multiple idle windows and forwards the correct bridge limits',async t=>{
  const {turns,cancels,adapter}=setup(t,{idleTimeoutMs:150},async(send,close)=>{
    for(let i=0;i<8;i++){send(frame('activity',{id:String(i)}));await delay(48);}
    send(finish);close();
  });
  assert.equal(await run(adapter),'stop');
  assert.equal(turns[0].timeout,1800);
  assert.equal(turns[0].idle_timeout,1);
  assert.equal(turns[0].first_token_timeout,1);
  assert.equal(cancels.length,0);
});
for (const phase of ['idle','turn']) test(phase+' timeout cancels once and the next call recovers',async t=>{
  const {turns,cancels,adapter}=setup(t,{idleTimeoutMs:150,requestTimeoutMs:phase==='turn'?260:900},(send,close,signal)=>{
    const timer=setInterval(()=>send(phase==='idle'?': keep-alive\n\n'+frame('warning',{message:'retrying'})+frame('activity',{id:'same'}):frame('text',{delta:'x'})),25);
    signal.addEventListener('abort',()=>clearInterval(timer));
  });
  await assert.rejects(run(adapter),new RegExp('Muse '+phase+' timeout'));
  assert.deepEqual(cancels,[{turn_id:'owned',client_id:turns[0].client_id}]);
  assert.equal(await run(adapter),'stop');
  assert.equal(turns.length,2);
});
test('held bridge timeout preserves reason and surfaces unconfirmed cleanup',async t=>{
  const {adapter,cancels}=setup(t,{},(send)=>send(frame('error',{code:'first_byte_timeout',held:true})),false);
  await assert.rejects(run(adapter),/first_byte_timeout.*unconfirmed/);
  assert.equal(cancels.length,1);
});
test('busy wait never cancels another owner or consumes the active budget',async t=>{
  let attempts=0;
  t.mock.method(globalThis,'fetch',async url=>{
    assert.match(url,/\/turn$/);
    return ++attempts===1?Response.json({error:'account_busy',retry_after_s:.01},{status:503}):new Response(finish);
  });
  assert.equal(await run(createMuseAdapter({...cfg,queueTimeoutMs:1000,requestTimeoutMs:120})),'stop');
  assert.equal(attempts,2);
  attempts=0;
  await assert.rejects(run(createMuseAdapter({...cfg,queueTimeoutMs:100})),/queue budget/);
  assert.equal(attempts,1);
});
