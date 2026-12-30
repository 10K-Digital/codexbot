import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createPush,validSubscription} from '../push.mjs';

const validSub={
 endpoint:'https://fcm.googleapis.com/fcm/send/device-hardening-1',
 keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}
};

test('validSubscription rejects non-string coerced endpoint and key values',()=>{
 assert.equal(validSubscription({...validSub,endpoint:[validSub.endpoint]}),false);
 assert.equal(validSubscription({...validSub,keys:{p256dh:['A'.repeat(87)],auth:'B'.repeat(22)}}),false);
 assert.equal(validSubscription({...validSub,keys:{p256dh:'A'.repeat(87),auth:['B'.repeat(22)]}}),false);
});

test('push subscribe strips extra untrusted properties and enforces 0600 file mode',()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-push-hardening-'));
 try{
  const p=createPush({directory,subject:'https://example.com',state:{jobs:[],messages:[]},send:async()=>{}});
  p.subscribe({...validSub,language:'en',extra:'untrusted-payload',nested:{secret:'nope'}});
  const file=path.join(directory,'push.json');
  const saved=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(saved.subscriptions.length,1);
  assert.deepEqual(saved.subscriptions[0].subscription,validSub);
  assert.equal(saved.subscriptions[0].language,'en');
  assert.equal(fs.statSync(file).mode&0o777,0o600);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('push read rejects empty, prototype-polluting, and non-string date inputs',()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-push-read-'));
 try{
  const p=createPush({directory,subject:'https://example.com',state:{jobs:[],messages:[]},now:()=>20000,send:async()=>{}});
  const iso=new Date(15000).toISOString();
  for(const badId of ['','__proto__','constructor','prototype',null,123]){
   assert.throws(()=>p.read(badId,iso));
  }
  for(const badDate of [[iso],15000,null,undefined,'not-a-date']){
   assert.throws(()=>p.read('gm',badDate));
  }
  p.remove(null);
  p.remove('');
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('push tick handles null/non-object send rejections and ignores prototype keys in reads',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-push-tick-'));
 try{
  let now=10000;
  let attempts=0;
  const state={
   jobs:[{id:'j1',status:'completed',finishedAt:new Date(12000).toISOString()}],
   messages:[{id:'m1',jobId:'j1',agentId:'toString',role:'assistant',text:'Done',createdAt:new Date(11000).toISOString()}]
  };
  const p=createPush({
   directory,
   subject:'https://example.com',
   state,
   now:()=>now,
   send:async()=>{attempts++;throw null;}
  });
  p.subscribe(validSub);
  now=20000;
  await assert.doesNotReject(()=>p.tick([],[{id:'toString',name:'Agent'}]));
  assert.equal(attempts,1);
  assert.equal(p.status().devices,1);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('push tick enforces sendTimeoutMs on hung sends and releases busy lock',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-push-timeout-'));
 try{
  let now=10000;
  let calls=0;
  const errors=[];
  const state={
   jobs:[{id:'j1',status:'completed',finishedAt:new Date(12000).toISOString()}],
   messages:[{id:'m1',jobId:'j1',agentId:'gm',role:'assistant',text:'Done',createdAt:new Date(11000).toISOString()}]
  };
  const p=createPush({
   directory,
   subject:'https://example.com',
   state,
   now:()=>now,
   sendTimeoutMs:60,
   onError:(info)=>errors.push(info),
   send:async()=>{
    calls++;
    if(calls===1)return new Promise(()=>{});
   }
  });
  p.subscribe(validSub);
  now=20000;
  const started=Date.now();
  await p.tick([],[{id:'gm',name:'GM'}]);
  const elapsed=Date.now()-started;
  assert.equal(calls,1);
  assert.equal(errors.length,1);
  assert.equal(errors[0].timedOut,true);
  assert.equal(errors[0].code,'PUSH_TIMEOUT');
  assert.equal(errors[0].failures,1);
  assert(elapsed<1000,`expected timeout quickly, took ${elapsed}ms`);

  // After retryAt passes, tick is not deadlocked and succeeds
  now=errors[0].retryAt+1;
  await p.tick([],[{id:'gm',name:'GM'}]);
  assert.equal(calls,2);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('push tick deduplicates event ids within a tick, skips empty ids, and stops on mid-tick unsubscribe',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-push-dedup-'));
 try{
  let now=20000;
  const sent=[];
  const state={jobs:[],messages:[]};
  let push;
  push=createPush({
   directory,
   subject:'https://example.com',
   state,
   now:()=>now,
   send:async(s,body)=>{
    sent.push(JSON.parse(body));
    if(sent.length===1)push.remove(validSub.endpoint);
   }
  });
  push.subscribe(validSub);
  const approvals=[
   {id:'dup-1',agentId:'gm',createdAt:new Date(now).toISOString()},
   {id:'dup-1',agentId:'gm',createdAt:new Date(now).toISOString()},
   {id:'',agentId:'gm',createdAt:new Date(now).toISOString()},
   {id:'next-2',agentId:'gm',createdAt:new Date(now).toISOString()}
  ];
  await push.tick(approvals,[{id:'gm',name:'GM'}]);
  assert.equal(sent.length,1);
  assert.equal(push.status().devices,0);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('push tick respects bounded Retry-After header on 429 and redacts sensitive data from onError',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-push-retry-after-'));
 try{
  let now=20000;
  const errors=[];
  const secretToken='super-secret-endpoint-token-xyz';
  const subWithSecret={
   endpoint:`https://fcm.googleapis.com/fcm/send/${secretToken}`,
   keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}
  };
  const p=createPush({
   directory,
   subject:'https://example.com',
   state:{jobs:[],messages:[]},
   now:()=>now,
   onError:(info)=>errors.push(info),
   send:async()=>{
    const err=new Error(`Failed for ${subWithSecret.endpoint} key=${subWithSecret.keys.auth}`);
    err.statusCode=429;
    err.headers={'retry-after':'120'};
    throw err;
   }
  });
  p.subscribe(subWithSecret);
  await p.tick([{id:'a1',agentId:'gm',createdAt:new Date(now).toISOString()}],[]);
  assert.equal(errors.length,1);
  assert.equal(errors[0].statusCode,429);
  assert.equal(errors[0].retryAt,now+120000);
  const serialized=JSON.stringify(errors[0]);
  assert(!serialized.includes(secretToken));
  assert(!serialized.includes(subWithSecret.keys.p256dh));
  assert(!serialized.includes(subWithSecret.keys.auth));
  assert(!serialized.includes('fcm.googleapis.com'));
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});

test('push tick sanitizes control chars and bounds agent name and conversation in payload',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-push-sanitize-'));
 try{
  let now=20000;
  const sent=[];
  const p=createPush({
   directory,
   subject:'https://example.com',
   state:{jobs:[],messages:[]},
   now:()=>now,
   send:async(_,body)=>sent.push(JSON.parse(body))
  });
  p.subscribe(validSub);
  const longName='Agent\n\r\t'+'X'.repeat(200);
  const longConv='conv\x00\x1f'+'Y'.repeat(300);
  await p.tick([{id:'a1',agentId:'gm',conversationId:longConv,createdAt:new Date(now).toISOString()}],[{id:'gm',name:longName}]);
  assert.equal(sent.length,1);
  assert(!/[\u0000-\u001f\u007f]/.test(sent[0].body));
  assert(!/[\u0000-\u001f\u007f]/.test(sent[0].conversation));
  assert(sent[0].conversation.length<=160);
  assert(sent[0].body.length<=160);
 }finally{fs.rmSync(directory,{recursive:true,force:true});}
});
