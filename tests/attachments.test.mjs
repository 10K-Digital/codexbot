import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {safeName,byteRange,validateAttachmentMeta,createAttachmentStore} from '../attachments.mjs';

test('safeName rejects dot-only path segments and strips control characters',()=>{
 assert.equal(safeName('.'),'arquivo');
 assert.equal(safeName('..'),'arquivo');
 assert.equal(safeName('../../..'),'arquivo');
 assert.equal(safeName('dir/sub/report\x00.pdf'),'report.pdf');
});

test('validateAttachmentMeta rejects empty, negative, and oversized files with clear messages',()=>{
 assert.deepEqual(validateAttachmentMeta({name:'relatorio.pdf',size:1024}),{name:'relatorio.pdf'});
 assert.throws(()=>validateAttachmentMeta({name:'vazio.txt',size:0}),/vazio/);
 assert.throws(()=>validateAttachmentMeta({name:'bad.txt',size:-5}),/inválido/);
 assert.throws(()=>validateAttachmentMeta({name:'grande.bin',size:101*1024*1024}),/limite de 100 MB/);
});

test('attachment store get ignores Object.prototype keys',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-att-'));
 try{
  const store=createAttachmentStore({directory:dir,records:{},persist(){}});
  assert.throws(()=>store.get('toString'),/Anexo não encontrado/);
  assert.throws(()=>store.get('constructor'),/Anexo não encontrado/);
  assert.throws(()=>store.get('__proto__'),/Anexo não encontrado/);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('byteRange validates bounds and rejects invalid headers',()=>{
 assert.deepEqual(byteRange('bytes=0-9',100),{start:0,end:9});
 assert.deepEqual(byteRange('bytes=-10',100),{start:90,end:99});
 assert.throws(()=>byteRange('bytes=-0',100),/Range inválido/);
 assert.throws(()=>byteRange('bytes=10-5',100),/Range inválido/);
});

test('upload fails fast on oversized expectedSize without creating files',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-att-fast-'));
 try{
  const records={};
  const store=createAttachmentStore({directory:dir,records,persist(){}});
  let iterated=false;
  async function* source(){iterated=true;yield Buffer.from('abc');}
  await assert.rejects(store.upload(source(),'big.bin','owner',{expectedSize:200,maxFileSize:100}),/limite por arquivo/);
  assert.equal(iterated,false);
  assert.equal(fs.readdirSync(dir).length,0);
  assert.equal(Object.keys(records).length,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('upload aborts mid-stream on AbortSignal and removes partial file',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-att-abort-'));
 try{
  const records={};
  const store=createAttachmentStore({directory:dir,records,persist(){}});
  const ac=new AbortController();
  async function* source(){
   yield Buffer.from('chunk-1');
   ac.abort();
   yield Buffer.from('chunk-2');
  }
  await assert.rejects(store.upload(source(),'notes.txt','owner',{signal:ac.signal}),err=>err.name==='AbortError');
  assert.equal(fs.readdirSync(dir).length,0);
  assert.equal(Object.keys(records).length,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('remove deletes record and file, and rolls back record if persist fails',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-att-rm-'));
 try{
  const records={};
  let failPersist=false;
  const store=createAttachmentStore({directory:dir,records,persist(){if(failPersist)throw Error('disk full');}});
  const saved=await store.upload([Buffer.from('hello world')],'hello.txt','owner');
  assert.equal(fs.existsSync(path.join(dir,saved.id)),true);
  assert.throws(()=>store.remove(saved.id,'other-owner'),/não encontrado/);

  failPersist=true;
  assert.throws(()=>store.remove(saved.id,'owner'),/disk full/);
  assert.equal(Object.hasOwn(records,saved.id),true);
  assert.equal(fs.existsSync(path.join(dir,saved.id)),true);

  failPersist=false;
  const removed=store.remove(saved.id,'owner');
  assert.equal(removed.id,saved.id);
  assert.equal(Object.hasOwn(records,saved.id),false);
  assert.equal(fs.existsSync(path.join(dir,saved.id)),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('HTTP DELETE /api/uploads/:id enforces auth, removes unreferenced uploads, and returns 409 for referenced uploads',async t=>{
 const source=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-att-http-'));
 let child;
 t.after(async()=>{
  if(child&&child.exitCode===null&&child.signalCode===null){
   const done=new Promise(r=>child.once('exit',r));
   child.kill();
   await done;
  }
  fs.rmSync(root,{recursive:true,force:true});
 });
 for(const name of fs.readdirSync(source).filter(n=>n.endsWith('.mjs')))fs.copyFileSync(path.join(source,name),path.join(root,name));
 for(const name of ['dist','builtin-skills'])fs.cpSync(path.join(source,name),path.join(root,name),{recursive:true});
 fs.symlinkSync(path.join(source,'node_modules'),path.join(root,'node_modules'),'dir');
 const fake=path.join(root,'fake-codex.cjs');
 fs.writeFileSync(fake,`#!${process.execPath}
 const rl=require('readline').createInterface({input:process.stdin});let n=0;
 const out=x=>process.stdout.write(JSON.stringify(x)+'\\n');
 rl.on('line',line=>{const x=JSON.parse(line);if(!x.id)return;
  let result={};
  if(x.method==='account/read')result={account:{type:'chatgpt',planType:'test'}};
  if(x.method==='model/list')result={data:[{model:'gpt-6-astra',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]};
  if(x.method==='thread/start')result={thread:{id:'t'+(++n)}};
  if(x.method==='turn/start'){result={turn:{id:'turn'+n}};setImmediate(()=>{out({method:'item/completed',params:{threadId:x.params.threadId,item:{type:'agentMessage',id:'m'+n,text:'ok'}}});out({method:'turn/completed',params:{threadId:x.params.threadId,turn:{id:'turn'+n,status:'completed'}}});});}
  out({id:x.id,result});
 });`,{mode:0o700});
 const listener=net.createServer();
 await new Promise(r=>listener.listen(0,'127.0.0.1',r));
 const port=listener.address().port;
 await new Promise(r=>listener.close(r));
 child=spawn(process.execPath,[path.join(root,'server.mjs')],{env:{...process.env,EQUIPE_CODEX:fake,CODEXBOT_PORT:String(port)},stdio:'ignore'});
 let token;
 const until=async check=>{const deadline=Date.now()+10000;while(Date.now()<deadline){const v=await check();if(v)return v;await delay(25);}throw Error('Server startup timed out');};
 await until(async()=>{try{token=fs.readFileSync(path.join(root,'.runtime/device-token'),'utf8');return (await fetch(`http://127.0.0.1:${port}/health`)).ok;}catch{return false;}});
 const base=`http://127.0.0.1:${port}`;
 const auth={Authorization:'Bearer '+token};

 // Upload two files
 const up1Res=await fetch(`${base}/api/uploads?name=orphan.txt`,{method:'POST',headers:{...auth,'Content-Type':'text/plain'},body:'orphan'});
 assert.equal(up1Res.status,201);
 const orphan=await up1Res.json();

 const up2Res=await fetch(`${base}/api/uploads?name=linked.txt`,{method:'POST',headers:{...auth,'Content-Type':'text/plain'},body:'linked'});
 assert.equal(up2Res.status,201);
 const linked=await up2Res.json();

 // Unauthenticated DELETE is rejected with 401
 const unauthRes=await fetch(`${base}/api/uploads/${orphan.id}`,{method:'DELETE'});
 assert.equal(unauthRes.status,401);

 // Authenticated DELETE removes unreferenced upload (200), second DELETE returns 404
 const delOrphan=await fetch(`${base}/api/uploads/${orphan.id}`,{method:'DELETE',headers:auth});
 assert.equal(delOrphan.status,200);
 const delOrphanAgain=await fetch(`${base}/api/uploads/${orphan.id}`,{method:'DELETE',headers:auth});
 assert.equal(delOrphanAgain.status,404);

 // Send a message referencing linked.txt
 const sendRes=await fetch(`${base}/api/send`,{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify({agentId:'general-manager',text:'check file',attachments:[linked.id]})});
 assert.equal(sendRes.status,202);

 // DELETE on referenced upload returns 409 Conflict and preserves the file
 const delLinked=await fetch(`${base}/api/uploads/${linked.id}`,{method:'DELETE',headers:auth});
 assert.equal(delLinked.status,409);
 const delLinkedBody=await delLinked.json();
 assert.match(delLinkedBody.error,/vinculado/);

 const fileRes=await fetch(`${base}/api/files/${linked.id}`,{headers:auth});
 assert.equal(fileRes.status,200);
 assert.equal(await fileRes.text(),'linked');
});
