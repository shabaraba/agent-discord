import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHmac} from 'node:crypto';
import {once} from 'node:events';
import {Store} from '../src/store.mjs';
import {Events,EVENT,occurrence} from '../src/events.mjs';
import {createMcpServer,rpcHandler} from '../src/mcp.mjs';
import {callbackUrl,publicIP,pinnedDestination,secretKey,signedRequest} from '../src/webhook.mjs';

const channel='1387248700417638494', bot='1586585845345947742', author='1586585845345947743', guild='1586585845345947744', msg='1586585845345947745';
const policy={channels:new Set([channel]),authors:new Set([author])};
const secret='whsec_'+Buffer.alloc(32,42).toString('base64');
const url='https://example.com/hook';
const params={name:EVENT,arguments:{channel_id:channel},delivery:{mode:'webhook',url,secret},cursor:null};
const msgData={channel_id:channel,guild_id:guild,id:msg,author_id:author,author_is_bot:true,mentions:[bot],text:'hello',timestamp:'2026-12-27T00:00:00.000Z'};
const verifyOK=(_s,b)=>Promise.resolve({status:200,body:JSON.stringify({challenge:b.challenge})});

test('filters explicit author, own bot, channel, DM and mention',()=>{
  assert.ok(occurrence(msgData,bot,policy));
  for(const change of [{guild_id:null},{channel_id:guild},{author_id:bot},{author_id:guild}])assert.equal(occurrence({...msgData,...change},bot,policy),null);
  assert.equal(occurrence({...msgData,mentions:[]},bot,policy).data.mentioned_bot,false);
});

test('sign exact bytes; reject malformed secrets and private/transition ranges; pin DNS',async()=>{
  const {bytes,headers}=signedRequest({id:'sub',secret},{text:'日本語'},'evt',123);
  const expected=createHmac('sha256',secretKey(secret)).update('evt.123.').update(bytes).digest('base64');
  assert.equal(headers['webhook-signature'],'v1,'+expected);
  for(const s of ['foo','whsec_AA==','whsec_%%%%'])assert.throws(()=>secretKey(s));
  for(const ip of ['127.0.0.1','10.0.0.1','169.254.169.254','100.64.0.1','192.0.2.1','::1','::ffff:127.0.0.1','2001:db8::1','2002::1','fc00::1','240.0.0.1'])assert.equal(publicIP(ip),false,ip);
  assert.equal(publicIP('8.8.8.8'),true);
  assert.equal(publicIP('2606:4700:4700::1111'),true);
  for(const u of ['http://example.com','https://foo:bar@example.com','https://example.com/#abc','https://example.com:8080'])assert.throws(()=>callbackUrl(u));
  await assert.rejects(pinnedDestination(url,async()=>[{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]));
  const target=await pinnedDestination(url,async()=>[{address:'8.8.8.8',family:4}]);
  assert.equal(target.address,'8.8.8.8');
  assert.equal(target.host,'example.com');
});

test('subscribe verifies callback, normalizes identity, persists queue, retries, dedups and unsubscribes',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'dot-mcp-'));
  try{
    const db=join(dir,'state.sqlite');let store=new Store(db), now=Date.now(), sends=[];
    const send=async(s,b,id)=>{
      if(b.type==='verification')return verifyOK(s,b);
      sends.push({id,body:b});
      return {status:sends.length===1?503:200,body:''};
    };
    let events=new Events(store,policy,{send,now:()=>now});
    const first=await events.subscribe(params);
    const refreshed=await events.subscribe({...params,arguments:{mention_only:true,channel_id:channel}});
    assert.equal(first.id,refreshed.id);
    assert.equal(store.active(now).length,1);
    assert.equal(events.ingest({...msgData,mentions:[]},bot),0);
    events.ingest(msgData,bot);events.ingest(msgData,bot);
    assert.equal(store.due(now).length,1);
    store.close();
    store=new Store(db);events=new Events(store,policy,{send,now:()=>now});
    await events.tick();assert.equal(sends.length,1);assert.equal(store.due(now).length,0);
    now+=5000;await events.tick();assert.equal(sends.length,2);assert.deepEqual(sends[0],sends[1]);assert.equal(store.due(now).length,0);
    events.ingest(msgData,bot);assert.equal(store.due(now).length,0);
    events.unsubscribe(params);assert.equal(store.active(now).length,0);
    store.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('bad challenge or unauthorized filters cannot activate a subscription',async()=>{
  const store=new Store(':memory:');
  const events=new Events(store,policy,{send:async()=>({status:200,body:'{"challenge":"wrong"}'})});
  await assert.rejects(events.subscribe(params),{code:-32015});
  await assert.rejects(events.subscribe({...params,arguments:{channel_id:guild}}),{code:-32001});
  await assert.rejects(events.subscribe({...params,arguments:{channel_id:channel,author_id:bot}}),{code:-32001});
  assert.equal(store.active().length,0);
  store.close();
});

test('HTTP entry point: authenticated discovery, event delivery and tools',async()=>{
  const store=new Store(':memory:'),calls=[];
  const events=new Events(store,policy,{send:async(s,b,id)=>{
    if(b.type==='verification')return verifyOK(s,b);
    calls.push({type:'webhook',body:b,id});
    return {status:200,body:''};
  }});
  const discord={history:async p=>{calls.push({type:'history',p});return [msgData];},post:async p=>{calls.push({type:'post',p});return {message_id:msg};}};
  const token='test_token_'.repeat(4);
  const server=createMcpServer({token,handler:rpcHandler(events,discord,policy)});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const endpoint='http://127.0.0.1:'+server.address().port+'/mcp';
  async function request(method,params={},headers={},auth=true){
    const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    return {status:response.status,body:await response.json()};
  }
  try {
    assert.equal((await request('tools/list',{}, {},false)).status,401);
    assert.equal((await request('tools/list',{}, {Origin:'https://evil.example'})).status,403);
    assert.ok((await request('initialize',{protocolVersion:'2025-03-26'})).body.result.capabilities.events);
    const modern={'Mcp-Protocol-Version':'2026-07-28'};
    const cap=(await request('server/discover',{},modern)).body.result.capabilities;
    assert.ok(cap.events);assert.ok(cap.extensions['io.modelcontextprotocol/events']);
    assert.equal((await request('events/list')).body.result.events[0].name,EVENT);
    assert.equal((await request('tools/list')).body.result.tools.length,2);
    const sub=(await request('events/subscribe',params)).body.result;assert.ok(sub.id);
    events.ingest(msgData,bot);await events.tick();
    assert.equal(calls[0].body.data.author_is_bot,true);
    assert.equal(calls[0].body.data.mentioned_bot,true);
    assert.equal((await request('tools/call',{name:'discord_history',arguments:{channel_id:guild}})).body.error.code,-32001);
    assert.ok((await request('tools/call',{name:'discord_history',arguments:{channel_id:channel}})).body.result);
    assert.ok((await request('tools/call',{name:'discord_post',arguments:{channel_id:channel,text:'hello',reply_to:msg,idempotency_key:'one-message'}})).body.result);
    assert.equal(calls.at(-1).p.reply_to,msg);
    assert.ok((await request('events/unsubscribe',params)).body.result);
    assert.equal(store.active().length,0);
  }finally{server.close();await once(server,'close');store.close();}
});

test('revoked authorization and permanent callback failure stop further deliveries',async()=>{
  const store=new Store(':memory:');let now=Date.now();let count=0;
  const scoped={channels:new Set([channel]),authors:new Set([author])};
  const events=new Events(store,scoped,{now:()=>now,send:async(s,b)=>b.type==='verification'?verifyOK(s,b):(++count,{status:410,body:''})});
  await events.subscribe(params);
  events.ingest(msgData,bot);
  scoped.authors.clear();await events.tick();assert.equal(count,0);
  scoped.authors.add(author);events.ingest({...msgData,id:guild},bot);await events.tick();
  assert.equal(count,1);assert.equal(store.active(now).length,0);
  store.close();
});
