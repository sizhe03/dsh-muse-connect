import test from 'node:test';
import assert from 'node:assert/strict';
import {createMuseAdapter} from '../src/adapter.js';

test('node recovery is diagnostic only and cannot extend the idle budget',async t=>{
  const frames=[],cfg={baseUrl:'http://127.0.0.1:1',apiKey:'test',nodeId:'test',idleTimeoutMs:140};
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(url.endsWith('/cancel'))return Response.json({cancelled:true,status:'interrupted',released:true});
    return new Response(new ReadableStream({start(c){
      let n=0;
      const tick=setInterval(()=>{
        c.enqueue(new TextEncoder().encode('event: node_recovered\ndata: {"failures":1}\n\n'));
        if(++n>=25){clearInterval(tick);c.close();}
      },25);
      init.signal.addEventListener('abort',()=>{clearInterval(tick);c.close();},{once:true});
    }}),{headers:{'x-muse-turn-id':'test'}});
  });
  const adapter=createMuseAdapter(cfg,{debug:(name,data)=>frames.push({name,data})});
  await assert.rejects(async()=>{
    for await(const event of adapter.stream({sessionId:'s',messages:[{role:'user',content:'fixture'}]}))assert.fail(event.type);
  },/idle timeout/);
  assert.ok(frames.some(f=>f.name==='node_recovered'&&f.data.failures===1));
  assert.equal(frames.filter(f=>f.name==='turn_start').length,1);
});
