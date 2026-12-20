import test from 'node:test';
import assert from 'node:assert/strict';
import {createMuseAdapter} from '../src/adapter.js';
const frame=(type,data)=>'event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n';
const text=delta=>frame('text',{delta});
const finish=body=>frame('final_text',{text:body})+frame('done',{status:'completed'});
const options={sessionId:'one',tools:[{name:'read',parameters:{type:'object'}}],messages:[{role:'user',content:'test'}]};
const adapter=()=>createMuseAdapter({baseUrl:'http://127.0.0.1:1',apiKey:'test',nodeId:'fixture'});
const collect=async gen=>{const events=[];for await(const event of gen)events.push(event);return events;};
const body=events=>events.filter(e=>e.type==='text-delta').map(e=>e.text).join('');
function mock(t){
  let c,turns=0,posts=0,cancels=0;
  const send=value=>c.enqueue(new TextEncoder().encode(value));
  t.mock.method(globalThis,'fetch',async (url,req)=>{
    if(url.endsWith('/cancel')){
      cancels++;return Response.json({cancelled:true,status:'interrupted',released:true});
    }
    if(url.endsWith('/invoke_result')){
      posts++;send(frame('invoke_ack',{request_id:'r',response:{resolved:true,submission_status:'completed'}}));
      send(text('后')+finish('前后！'));c.close();return Response.json({});
    }
    if(++turns===2)return new Response(finish('next'));
    return new Response(new ReadableStream({start(ctrl){
      c=ctrl;
      req.signal.addEventListener('abort',()=>c.close(),{once:true});
      send(text('前'));
    }}),{headers:{'x-muse-turn-id':'owned'}});
  });
  return {send,close:()=>c.close(),counts:()=>[turns,posts,cancels]};
}
test('primary user sees the first delta while upstream is still open', {timeout:2000},async t=>{
  const m=mock(t),gen=adapter().stream(options);
  assert.equal((await gen.next()).value.type,'block-start');
  assert.equal((await gen.next()).value.text,'前');
  m.send(text('后')+finish('前后'));m.close();
  const end=await collect(gen);
  assert.equal(body(end),'后');
  assert.equal(end.at(-2).block.text,'前后');
  assert.equal(end.at(-1).reason.kind,'stop');
});
test('text closes before a tool and stays out of the resumed step',async t=>{
  const m=mock(t),a=adapter(),gen=a.stream(options);
  const first=await gen.next();
  m.send(frame('invoke',{turn_id:'owned',request_id:'r',command:'read',params:{}}));
  const events=[first.value,...await collect(gen)];
  assert.deepEqual(events.filter(e=>e.type==='block-end').map(e=>[e.index,e.block.type]),[[0,'text'],[1,'tool-call']]);
  assert.equal(body(events),'前');
  const last=await collect(a.stream({...options,messages:[{role:'tool',toolCallId:'r',content:'ok'}]}));
  assert.equal(body(last),'后！');
  assert.equal(last.at(-2).block.text,'后！');
  assert.equal(last.at(-2).index,0);
  assert.deepEqual(m.counts(),[1,1,0]);
});
for(const [label,deltas,history,expected] of [
  ['history fallback','','全部','全部'],['append only suffix','a','abc','abc'],
  ['divergent snapshot','ABC','xyz','ABC'],['short snapshot','xx','x','xx']
])test(label,async t=>{
  t.mock.method(globalThis,'fetch',async()=>new Response(text(deltas)+finish(history)));
  const events=await collect(adapter().stream(options));
  assert.equal(body(events),expected);
  assert.equal(events.at(-2).block.text,expected);
  assert.equal(events.filter(e=>e.type==='block-start').length,1);
});
test('return mid-text cancels once and forgets the held session',async t=>{
  const m=mock(t),a=adapter(),gen=a.stream(options);
  await gen.next();await gen.next();await gen.return();
  assert.equal(body(await collect(a.stream(options))),'next');
  assert.deepEqual(m.counts(),[2,0,1]);
});
test('abort after partial text cannot produce a successful finish',async t=>{
  const m=mock(t),ac=new AbortController(),gen=adapter().stream({...options,signal:ac.signal});
  await gen.next();await gen.next();ac.abort(new Error('user stop'));
  await assert.rejects(gen.next(),/user stop/);
  assert.deepEqual(m.counts(),[1,0,1]);
});
test('failure after a delta does not turn partial output into success',async t=>{
  const m=mock(t),g=adapter().stream(options);
  await g.next();await g.next();
  m.send(frame('done',{status:'failed'}));m.close();
  await assert.rejects(g.next(),/failed/);
});

test('coalesced SSE frames and split UTF-8 keep order and emit the final suffix once', async t => {
  const wire = new TextEncoder().encode((text('雪') + text('山') + finish('雪山。')).replaceAll('\n', '\r\n'));
  const cut = wire.indexOf(0xe9) + 1;
  assert.ok(cut > 0);
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({ start(c) {
    c.enqueue(wire.slice(0, cut));
    c.enqueue(wire.slice(cut));
    c.close();
  }})));
  const events = await collect(adapter().stream(options));
  assert.deepEqual(events.filter(e => e.type === 'text-delta').map(e => e.text), ['雪', '山', '。']);
  assert.equal(events.at(-1).reason.kind, 'stop');
});

test('an unconfirmed tool in the same network chunk as done is never dispatched', async t => {
  const wire = frame('invoke', {turn_id:'owned', request_id:'r', command:'read', params:{}}) + finish('invalid');
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/cancel')
    ? Response.json({cancelled:true, status:'interrupted', released:true})
    : new Response(wire, {headers:{'x-muse-turn-id':'owned'}}));
  const events = [];
  await assert.rejects(async () => {
    for await (const ev of adapter().stream(options)) events.push(ev);
  }, /missing tool receipts/);
  assert.equal(events.some(e => e.type === 'tool-call-delta' || e.type === 'finish'), false);
});

