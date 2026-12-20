import test from 'node:test';
import assert from 'node:assert/strict';
import {createMuseAdapter} from '../src/adapter.js';

const config={baseUrl:'http://127.0.0.1:1',apiKey:'offline',nodeId:'local'};
const frame=(event,data)=>'event: '+event+'\ndata: '+JSON.stringify(data)+'\n\n';
const completion=frame('final_text',{text:'RECOVERED'})+frame('done',{status:'completed'});
const action=frame('invoke',{turn_id:'owned',request_id:'r',command:'read',params:{}});
const fail=()=>new TypeError('terminated private-test-sentinel');
async function run(adapter, result=false){
  const messages=result?[{role:'tool',toolCallId:'r',content:'test'}]:[{role:'user',content:'fixture'}];
  const output=[];
  for await (const e of adapter.stream({sessionId:'same',messages,tools:[{name:'read',parameters:{type:'object',properties:{}}}]}))output.push(e);
  return output;
}
for(const phase of ['connect','stream','eof','result','confirmed']){
  test('bridge loss during '+phase+' explains recovery and does not replay',async t=>{
    let turns=0,uploads=0,cancels=0;
    t.mock.method(globalThis,'fetch',async (url,init)=>{
      if(url.endsWith('/cancel')){
        cancels++;
        if(phase==='confirmed')return Response.json({cancelled:true,status:'interrupted',released:true});
        throw fail();
      }
      if(url.endsWith('/invoke_result')){uploads++; throw fail();}
      if(++turns>1)return new Response(completion);
      if(phase==='connect')throw fail();
      const headers={'x-muse-turn-id':'owned'};
      if(phase==='eof')return new Response(frame('text',{delta:'partial'}),{headers});
      return new Response(new ReadableStream({start(c){
        if(phase==='result'){
          c.enqueue(new TextEncoder().encode(action));
          init.signal.addEventListener('abort',()=>c.close());
        }else c.error(fail());
      }}),{headers});
    });
    const adapter=createMuseAdapter(config);
    if(phase==='result')assert.equal((await run(adapter)).at(-1).reason.kind,'tool-calls');
    await assert.rejects(run(adapter,phase==='result'),e=>{
      assert.equal(e.code,'MUSE_BRIDGE_DISCONNECTED');
      assert.match(e.message,/设置 → Muse Connect.*启动桥.*不会自动重发/);
      assert.doesNotMatch(e.message,/private-test-sentinel|terminated/);
      assert.equal(e.message.includes('无法确认远端'),phase!=='confirmed');
      assert.equal(e.message.includes('工具可能已执行'),phase==='result');
      return true;
    });
    assert.equal(turns,1);
    assert.equal(cancels,1);
    assert.equal((await run(adapter)).find(e=>e.type==='text-delta').text,'RECOVERED');
    assert.equal(turns,2);
    assert.equal(uploads,Number(phase==='result'));
  });
}
test('an HTTP rejection does not claim a dropped connection',async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response('offline',{status:403}));
  await assert.rejects(run(createMuseAdapter(config)),/HTTP 403/);
});
