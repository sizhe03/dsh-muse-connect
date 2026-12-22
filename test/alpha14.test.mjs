import test from 'node:test';
import assert from 'node:assert/strict';
import { createMuseAdapter } from '../src/adapter.js';
import { buildMusePrompt, excerpt } from '../src/prompt.js';

const user={role:'user',content:'FIX_FIRST'};
const assistant={role:'assistant',content:[{type:'text',text:'PROGRESS_NOTE'},{type:'reasoning',text:'HIDDEN'},
  {type:'tool-call',id:'r1',name:'read',arguments:'PRIVATE_ARGUMENTS'}]};
const tool={role:'tool',toolCallId:'r1',content:'FAILURE_396',isError:true};
const history=[user,assistant,tool];
const render=(messages,opts={})=>buildMusePrompt({messages,...opts},{maxHistoryChars:1024,maxSystemChars:160});
test('rebuild includes current progress and labeled tool results across user boundaries',()=>{
  for (const messages of [history,[...history,{role:'user',content:'new request'}]]){
    const prompt=render(messages);
    assert.match(prompt,/PROGRESS_NOTE/);
    assert.match(prompt,/Tool result read #r1 ERROR: FAILURE_396/);
    assert.doesNotMatch(prompt,/HIDDEN|PRIVATE_ARGUMENTS/);
    assert.equal(prompt.match(/FIX_FIRST/g).length,1);
    assert.equal(prompt.match(/FAILURE_396/g).length,1);
  }
  assert.doesNotMatch(render(history,{purpose:'title'}),/FAILURE_396/);
});
test('bounded history keeps current request, latest failure and both ends of system rules',()=>{
  const prompt=render([...history,{...tool,content:'TOP'+'x'.repeat(50000)+'BOTTOM'}],{system:'HEAD'+'z'.repeat(10000)+'TAIL'});
  assert.match(prompt,/HEADz+\n\[... truncated ...\]\nz+TAIL/);
  assert.match(prompt,/Tool result read #r1 ERROR: TOPx+[\s\S]+BOTTOM/);
  assert.match(prompt,/FIX_FIRST$/);
  assert.ok(prompt.length<1700);
  assert.ok(excerpt('🙂'.repeat(200),91).isWellFormed());
  assert.equal(excerpt('foo',3),'foo');
});

const frame=(name,obj)=>'event: '+name+'\ndata: '+JSON.stringify(obj)+'\n\n';
const done=frame('text',{delta:'final'})+frame('done',{status:'completed'});
const ack=(id,reply={resolved:true,submission_status:'completed'})=>frame('invoke_ack',{request_id:id,response:reply});
const invoke=frame('invoke',{turn_id:'turn-1',request_id:'r1',command:'read',params:{path:'fixture'}});
const normal={sessionId:'same',tools:[{name:'read',parameters:{type:'object',properties:{path:{type:'string'}}}}]};
async function collect(adapter,messages) {
  const out=[];for await(const e of adapter.stream({...normal,messages}))out.push(e);
  return out;
}
function mock(t,after,options={}) {
  let source;const posts=[],turns=[],cancels=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const body=JSON.parse(init.body);
    if(url.endsWith('/cancel')){
      cancels.push(body);
      return Response.json({cancelled:true,released:true,status:'interrupted'});
    }
    if(url.endsWith('/turn')){
      turns.push(body);
      if(turns.length>1)return new Response(done);
      return new Response(new ReadableStream({start(c){
        source=c;
        c.enqueue(new TextEncoder().encode(invoke+invoke));
        init.signal.addEventListener('abort',()=>{try{c.close();}catch{}});
      }}),{headers:{'x-muse-turn-id':'turn-1'}});
    }
    assert.match(url,/invoke_result$/);
    posts.push(body);
    if(after!==null){
      source.enqueue(new TextEncoder().encode(after));
      source.close();
    }
    return Response.json({ok:true});
  });
  return {adapter:createMuseAdapter({nodeId:'fixture',baseUrl:'http://127.0.0.1:1',apiKey:'offline',...options}),posts,turns,cancels,
    disconnect: () => source.close()};
}
test('a later native invoke timeout warns about prior effects and never replays the first call',async t=>{
  const after=ack('r1')+frame('final_text',{text:'node_invoke_timeout: Invoke timed out after 120000ms'})+done;
  const {adapter,posts,turns}=mock(t,after,{toolTransport:'native'});
  assert.equal((await collect(adapter,[user])).at(-1).reason.kind,'tool-calls');
  await assert.rejects(collect(adapter,history),/此前的工具可能已经执行/);
  assert.equal(posts.length,1);
  assert.equal(turns.length,1);
  assert.equal((await collect(adapter,[user])).at(-1).reason.kind,'stop');
  assert.equal(posts.length,1);
});
test('a disconnected native turn awaiting a tool cannot block a fresh user request',async t=>{
  const {adapter,turns,posts,disconnect}=mock(t,null,{toolTransport:'native'});
  assert.equal((await collect(adapter,[user])).at(-1).reason.kind,'tool-calls');
  await assert.rejects(collect(adapter,[user]),/同一会话已有请求/);
  disconnect();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await collect(adapter,[user])).at(-1).reason.kind,'stop');
  assert.equal(turns.length,2);
  assert.equal(posts.length,0);
});
for(const [name,after,reason] of [
  ['warning',frame('warning',{message:'nodes.invoke_result failed: offline'})+done,/delivery failed/],
  ['wrong ID',ack('other')+done,/missing tool receipts/],
  ['missing',done,/missing tool receipts/],
  ['malformed',ack('r1',{})+done,/did not confirm/],
  ['stale',ack('r1',{resolved:false,submission_status:'stale_request'})+done,/rejected/],
  ['timeout',null,/receipt timeout/],
]) test('unconfirmed delivery: '+name+' fails closed and is not replayed',async t=>{
  const {adapter,posts,turns,cancels}=mock(t,after,{receiptTimeoutMs:80});
  assert.equal((await collect(adapter,[user])).at(-1).reason.kind,'tool-calls');
  const guard=setTimeout(()=>{},1500);
  try{await assert.rejects(collect(adapter,history),reason);}finally{clearTimeout(guard);}
  assert.equal(posts.length,1);
  assert.equal(cancels.length,1);
  assert.equal(turns.length,1);
  const recovered=await collect(adapter,[...history,{role:'user',content:'continue'}]);
  assert.equal(recovered.at(-1).reason.kind,'stop');
  assert.match(turns[1].prompt,/FAILURE_396/);
  assert.equal(posts.length,1);
});
for (const isError of [true,false])test('early positive receipt, duplicate invoke and bounded result isError='+isError,async t=>{
  const {adapter,posts,turns}=mock(t,ack('r1')+done,{maxToolResultChars:90});
  await collect(adapter,[user]);
  const out=await collect(adapter,[{...tool,isError,content:'HEAD'+'x'.repeat(120000)+'EXIT=2'}]);
  assert.equal(posts.length,1);
  const sent=isError?posts[0].error:posts[0].payload.result;
  assert.equal(sent.length,90);
  assert.match(sent,/^HEAD.*\n.*truncated.*\n.*EXIT=2$/);
  assert.equal(out.at(-1).reason.kind,'stop');
  assert.equal(turns.length,1);
});
