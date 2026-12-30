import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {writeJsonAtomic,openBoundedLog,redactSecrets} from '../lib.mjs';
import {createAttachmentStore} from '../attachments.mjs';
import {previewMessageFile} from '../file-preview.mjs';
import {createFailureMemory} from '../routing.mjs';
import {createPush} from '../push.mjs';

function makeSub(suffix='1'){
 return {
  endpoint:`https://fcm.googleapis.com/fcm/send/mock-device-${suffix}`,
  keys:{p256dh:'A'.repeat(87),auth:'B'.repeat(22)}
 };
}

test('integrated flow: workspace attachments, preview boundaries, owner isolation, and no-overwrite reuse',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-int-files-'));
 try{
  const uploadsDir=path.join(tmp,'uploads');
  const workspace=path.join(tmp,'workspace');
  fs.mkdirSync(workspace,{recursive:true});
  const records={};
  const store=createAttachmentStore({directory:uploadsDir,records,persist:()=>{}});

  // Upload for owner A and owner B
  const fileA=await store.upload([Buffer.from('relatorio seguro\n')],'relatorio.txt','owner-a');
  const fileB=await store.upload([Buffer.from('segredo de outro usuario\n')],'privado.txt','owner-b');

  // Owner isolation: owner-a cannot materialize owner-b's attachment
  assert.throws(()=>store.materialize([fileB.id],'owner-a',workspace),/Anexo não encontrado/);

  // Materialize owner-a attachment into workspace/anexos
  const [mat]=store.materialize([fileA.id],'owner-a',workspace);
  assert.equal(fs.statSync(mat.path).mode&0o777,0o600);
  const relPath=path.relative(workspace,mat.path);

  // Preview of materialized attachment succeeds when linked in message
  const preview=await previewMessageFile({
   message:{text:`Confira [relatorio](${relPath})`},
   target:relPath,
   workspace
  });
  assert.equal(preview.mime,'text/plain');
  assert.equal(preview.text,'relatorio seguro\n');

  // Reuse of already-materialized attachment does not overwrite existing content
  fs.writeFileSync(mat.path,'sentinel-nao-sobrescrito\n',{mode:0o600});
  const [matAgain]=store.materialize([fileA.id],'owner-a',workspace);
  assert.equal(matAgain.path,mat.path);
  assert.equal(fs.readFileSync(mat.path,'utf8'),'sentinel-nao-sobrescrito\n');

  // Sensitive files (including push.json and .runtime) are blocked in preview even if linked
  fs.writeFileSync(path.join(workspace,'push.json'),JSON.stringify({vapid:{privateKey:'secret'}}),{mode:0o600});
  fs.mkdirSync(path.join(workspace,'.runtime'),{recursive:true});
  fs.writeFileSync(path.join(workspace,'.runtime','codex.log'),'log data',{mode:0o600});
  await assert.rejects(
   ()=>previewMessageFile({message:{text:'[p](push.json)'},target:'push.json',workspace}),
   /não pode ser aberto/
  );
  await assert.rejects(
   ()=>previewMessageFile({message:{text:'[l](.runtime/codex.log)'},target:'.runtime/codex.log',workspace}),
   /não pode ser aberto/
  );
 }finally{
  fs.rmSync(tmp,{recursive:true,force:true});
 }
});

test('integrated redaction: diagnostic failure memory and push notifications consistently redact secrets',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-int-redact-'));
 try{
  // Diagnostic failure memory redacts tokens, URL credentials, and key=value secrets
  const mem=createFailureMemory(tmp,{maxEntries:3});
  const secretToken='sk-proj-1234567890abcdef1234567890';
  const entry=mem.record({
   id:'job-1',
   agentId:'agent-1',
   conversationId:'conv-1',
   text:`Usar Bearer ${secretToken} e https://alice:s3cr3tPass@example.com/api`,
   error:`Falha auth=superSecretVal123 token=${secretToken} api_key=abc123xyz`
  },{terminal:true});
  assert.ok(!entry.request.includes(secretToken));
  assert.ok(!entry.request.includes('s3cr3tPass'));
  assert.ok(!entry.error.includes(secretToken));
  assert.ok(!entry.error.includes('superSecretVal123'));
  assert.ok(!entry.error.includes('abc123xyz'));
  assert.match(entry.request,/\[REDACTED\]/);
  assert.match(entry.error,/\[REDACTED\]/);

  // Verify persisted file has 0600 permissions and no leftover .tmp files
  const runtimeFiles=fs.readdirSync(path.join(tmp,'.runtime'));
  assert.ok(runtimeFiles.includes('task-failures.json'));
  assert.ok(!runtimeFiles.some(f=>f.endsWith('.tmp')));
  assert.equal(fs.statSync(path.join(tmp,'.runtime','task-failures.json')).mode&0o777,0o600);

  // Push notification redacts secrets in agent name and onError code, while preserving routing conversation IDs
  let nowMs=100000;
  const sentPayloads=[];
  const errorEvents=[];
  const state={
   messages:[{id:'m1',role:'assistant',agentId:'a1',conversationId:'sk-logistics-support',text:'Pronto',createdAt:new Date(nowMs-10000).toISOString()}],
   jobs:[]
  };
  const pushDir=path.join(tmp,'push');
  const push=createPush({
   directory:pushDir,
   subject:'https://localhost',
   state,
   now:()=>nowMs,
   send:async(_sub,payload)=>{sentPayloads.push(JSON.parse(payload));},
   onError:(ev)=>errorEvents.push(ev)
  });
  push.subscribe(makeSub('redact'));
  nowMs+=20000;
  state.messages.push({id:'m2',role:'assistant',agentId:'a1',conversationId:'sk-logistics-support\n',text:'Ok',createdAt:new Date(nowMs-10000).toISOString()});
  await push.tick([],[{id:'a1',name:`Agente api_key=${secretToken}\n\r`}]);

  assert.equal(sentPayloads.length,1);
  assert.ok(!JSON.stringify(sentPayloads[0]).includes(secretToken));
  assert.ok(sentPayloads[0].title.includes('[REDACTED]'));
  assert.equal(sentPayloads[0].conversation,'sk-logistics-support');

  // Push persistence uses writeJsonAtomic (0600, no stray .tmp files)
  const pushFiles=fs.readdirSync(pushDir);
  assert.ok(pushFiles.includes('push.json'));
  assert.ok(!pushFiles.some(f=>f.endsWith('.tmp')));
  assert.equal(fs.statSync(path.join(pushDir,'push.json')).mode&0o777,0o600);

  // Error code redaction
  const errState={messages:[],jobs:[]};
  const pushErr=createPush({
   directory:path.join(tmp,'push-err'),
   subject:'https://localhost',
   state:errState,
   now:()=>nowMs,
   send:async()=>{const err=new Error('fail');err.statusCode=503;err.code=`ERR_${secretToken}`;throw err;},
   onError:(ev)=>errorEvents.push(ev)
  });
  pushErr.subscribe(makeSub('err'));
  nowMs+=20000;
  errState.messages.push({id:'m3',role:'assistant',agentId:'a1',conversationId:'c1',text:'Oi',createdAt:new Date(nowMs-10000).toISOString()});
  await pushErr.tick([],[{id:'a1',name:'Ana'}]);
  assert.equal(errorEvents.length,1);
  assert.equal(errorEvents[0].statusCode,503);
  assert.ok(!String(errorEvents[0].code||'').includes(secretToken));
 }finally{
  fs.rmSync(tmp,{recursive:true,force:true});
 }
});

test('push mid-tick remove and re-subscribe preserves new subscription identity on 410',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-int-resub-'));
 try{
  let nowMs=200000;
  const sub=makeSub('resub');
  const state={
   messages:[{id:'m1',role:'assistant',agentId:'a1',conversationId:'c1',text:'Resposta',createdAt:new Date(nowMs-10000).toISOString()}],
   jobs:[]
  };
  let push;
  let calls=0;
  push=createPush({
   directory:tmp,
   subject:'https://localhost',
   state,
   now:()=>nowMs,
   send:async()=>{
    calls++;
    if(calls===1){
     // Simulate unsubscribe + re-subscribe of the same endpoint while send is in flight
     push.remove(sub.endpoint);
     push.subscribe(sub);
     const err=new Error('Gone');
     err.statusCode=410;
     throw err;
    }
   }
  });
  push.subscribe(sub);
  nowMs+=20000;
  state.messages.push({id:'m2',role:'assistant',agentId:'a1',conversationId:'c1',text:'Nova',createdAt:new Date(nowMs-10000).toISOString()});
  await push.tick([],[{id:'a1',name:'Ana'}]);

  // The newly re-subscribed device must NOT have been removed by the stale entry's 410
  assert.equal(push.status().devices,1);
 }finally{
  fs.rmSync(tmp,{recursive:true,force:true});
 }
});

test('empty states, legacy data, bounded log, and atomic write cleanup work together',()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-int-edge-'));
 try{
  // redactSecrets handles empty/non-string safely and redacts JSON, prefixed, quoted, header, URL, and truncated PEM secrets
  assert.equal(redactSecrets(''),'');
  assert.equal(redactSecrets(null),'');
  assert.equal(redactSecrets(undefined),'');
  const samples=[
   ['{"password":"hunter2abc","access_token": "tok999"}','hunter2abc'],
   ['client_secret=cs123 OPENAI_API_KEY=key456 DB_PASSWORD=pw789','pw789'],
   ['password="correct horse battery"','correct horse battery'],
   ['Authorization: token mysecret123','mysecret123'],
   ['Cookie: session=abc987xyz','abc987xyz'],
   ['https://tokenonlyvalue123@example.com/path','tokenonlyvalue123'],
   ['{"Authorization":"token mysecret123","cookie":"session=abc987"}','mysecret123'],
   ['AWS_SECRET_ACCESS_KEY=awssec999 SECRET_KEY=sk999 PASSWORD_HASH=ph999','awssec999'],
   ['{"password":"ab\\"cdef secretpart"}','secretpart'],
   ['password="unterminated secret here','secret here'],
   ['Authorization: Digest username="a", response="digest999"','digest999'],
   ['https://user:p@ss@example.com/path','p@ss'],
   ['-----BEGIN '+'PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0','MIIEvQIBADANBgkqhkiG9w0']
  ];
  for(const [input,secret] of samples){
   const out=redactSecrets(input);
   assert.ok(!out.includes(secret),`Expected secret redacted in: ${input} -> ${out}`);
  }
  // URL query emails are preserved (not mistaken for userinfo)
  assert.equal(redactSecrets('https://a.com?email=x@y.com'),'https://a.com?email=x@y.com');
  // Linear time on long word-character runs (no quadratic backtracking)
  const t0=Date.now();
  redactSecrets('a'.repeat(60000));
  assert.ok(Date.now()-t0<200,'redactSecrets should not backtrack quadratically');

  // Legacy unredacted task-failures.json entries are redacted on load
  const legacyFailRoot=path.join(tmp,'legacy-failures');
  writeJsonAtomic(path.join(legacyFailRoot,'.runtime','task-failures.json'),{
   version:1,
   entries:[{id:'old:1:failure',jobId:'old',request:'OPENAI_API_KEY=legacySecret123',error:'Cookie: session=oldCookie99'}]
  });
  const legacyMem=createFailureMemory(legacyFailRoot);
  assert.ok(!legacyMem.entries()[0].request.includes('legacySecret123'));
  assert.ok(!legacyMem.entries()[0].error.includes('oldCookie99'));

  // Legacy push.json without failures/retryAt loads cleanly
  const legacyDir=path.join(tmp,'legacy-push');
  fs.mkdirSync(legacyDir,{recursive:true});
  writeJsonAtomic(path.join(legacyDir,'push.json'),{
   vapid:{publicKey:'pub',privateKey:'priv'},
   subscriptions:[{id:'old',subscription:makeSub('legacy'),since:0,sent:[]}],
   reads:{}
  });
  const push=createPush({directory:legacyDir,subject:'https://localhost',state:{messages:[],jobs:[]}});
  assert.equal(push.status().devices,1);

  // Bounded log rejects symlinks cleanly
  const logFile=path.join(tmp,'codex.log');
  const target=path.join(tmp,'outside.txt');
  fs.writeFileSync(target,'keep');
  fs.symlinkSync(target,logFile);
  assert.throws(()=>openBoundedLog(logFile),/symlink/i);
 }finally{
  fs.rmSync(tmp,{recursive:true,force:true});
 }
});
