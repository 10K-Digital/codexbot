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
