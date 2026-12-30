import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {Writable} from 'node:stream';
import {byteRange,createAttachmentStore} from '../attachments.mjs';
import {management} from '../management.mjs';

function makeTempDir(t,prefix){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),prefix));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 return dir;
}

test('attachments: upload validates iterable and enforces storage quota during streaming and concurrency',async t=>{
 const dir=makeTempDir(t,'codexbot-att-quota-');
 const records={};
 const store=createAttachmentStore({directory:dir,records,persist(){},maxStorage:100});

 await assert.rejects(()=>store.upload(null,'a.txt'),/Fluxo de arquivo inválido/);
 assert.equal(fs.readdirSync(dir).length,0);

 // Single upload exceeding maxStorage mid-stream fails and cleans up temp file + inFlightBytes
 await assert.rejects(
  ()=>store.upload([Buffer.alloc(60,97),Buffer.alloc(50,98)],'big.txt'),
  /armazenamento de anexos atingiu 2 GB/
 );
 assert.equal(fs.readdirSync(dir).length,0);
 assert.equal(Object.keys(records).length,0);

 // Subsequent upload within quota succeeds (proves inFlightBytes was released)
 const ok=await store.upload([Buffer.alloc(60,97)],'ok.txt');
 assert.equal(ok.size,60);

 // Concurrent uploads that together exceed remaining 40 bytes: at most one succeeds
 const slowChunk=async function*(bytes){
  yield Buffer.alloc(bytes,99);
  await new Promise(r=>setTimeout(r,10));
  yield Buffer.alloc(bytes,100);
 };
 const results=await Promise.allSettled([
  store.upload(slowChunk(15),'c1.txt'),
  store.upload(slowChunk(15),'c2.txt')
 ]);
 const fulfilled=results.filter(r=>r.status==='fulfilled');
 const rejected=results.filter(r=>r.status==='rejected');
 assert.equal(fulfilled.length,1);
 assert.equal(rejected.length,1);
 const total=Object.values(records).reduce((n,f)=>n+f.size,0);
 assert.ok(total<=100);
});

test('attachments: materialize validates inputs, writes atomically with 0600, and rejects symlinks',async t=>{
 const dir=makeTempDir(t,'codexbot-att-mat-');
 const uploadDir=path.join(dir,'uploads');
 const cwd=path.join(dir,'workspace');
 const records={};
 const store=createAttachmentStore({directory:uploadDir,records,persist(){}});

 assert.throws(()=>store.materialize('not-an-array','owner',cwd),/Lista de anexos inválida/);
 assert.throws(()=>store.materialize([],'owner',''),/Workspace inválido/);

 const file=await store.upload([Buffer.from('hello workspace')],'report.txt','owner');
 // Set source to 0644 to verify materialize actively enforces 0600 on destination
 fs.chmodSync(path.join(uploadDir,file.id),0o644);
 const materialized=store.materialize([file.id],'owner',cwd);
 assert.equal(materialized.length,1);
 assert.equal(fs.readFileSync(materialized[0].path,'utf8'),'hello workspace');
 assert.equal(fs.statSync(materialized[0].path).mode&0o777,0o600);

 // Reusing an already materialized regular file succeeds without overwriting
 const reused=store.materialize([file.id],'owner',cwd);
 assert.equal(reused[0].path,materialized[0].path);

 // Symlinked anexos directory must be rejected, never followed
 const badCwd=path.join(dir,'workspace-symlink');
 const outsideDir=path.join(dir,'outside-dir');
 fs.mkdirSync(badCwd,{recursive:true});
 fs.mkdirSync(outsideDir,{recursive:true});
 fs.symlinkSync(outsideDir,path.join(badCwd,'anexos'));
 assert.throws(()=>store.materialize([file.id],'owner',badCwd),/Diretório de anexos inválido/);
 assert.equal(fs.readdirSync(outsideDir).length,0);

 // Dangling symlink at destination must be rejected, never followed
 const file2=await store.upload([Buffer.from('secret data')],'notes.txt','owner');
 const outsideTarget=path.join(dir,'outside.txt');
 const destPath=path.join(cwd,'anexos',`${file2.id}-notes.txt`);
 fs.symlinkSync(outsideTarget,destPath);
 assert.throws(()=>store.materialize([file2.id],'owner',cwd),/Destino de anexo inválido/);
 assert.equal(fs.existsSync(outsideTarget),false);

 // Unsafe record id with path traversal is rejected by get()
 records['../escape']={id:'../escape',name:'x.txt',size:1,mime:'text/plain',owner:'owner'};
 assert.throws(()=>store.get('../escape','owner'),/Anexo não encontrado/);
});

test('attachments: serve rejects symlinks, uses disk size, and cleans up stream on response error',async t=>{
 const dir=makeTempDir(t,'codexbot-att-serve-');
 const records={};
 const store=createAttachmentStore({directory:dir,records,persist(){}});

 assert.throws(()=>byteRange(['bytes=0-1'],10),/Range inválido/);
 assert.throws(()=>byteRange('bytes=0-1',0),/Range inválido/);

 // Symlink in upload directory returns 404
 const outside=path.join(dir,'outside.txt');
 fs.writeFileSync(outside,'outside');
 const linkId='link-id-1';
 fs.symlinkSync(outside,path.join(dir,linkId));
 records[linkId]={id:linkId,name:'outside.txt',size:7,mime:'text/plain',owner:'owner'};

 const headers={};
 let statusCode=0,ended=false;
 const res=Object.assign(new EventEmitter(),{
  setHeader(k,v){headers[k]=v;},
  removeHeader(k){delete headers[k];},
  writeHead(code,h){statusCode=code;if(h)Object.assign(headers,h);},
  end(){ended=true;},
  write(){return true;},
  destroy(){}
 });
 store.serve({headers:{},url:'/api/files/'+linkId,method:'GET'},res,linkId);
 assert.equal(statusCode,404);
 assert.equal(ended,true);

 // Stale metadata size uses actual disk size on HEAD
 const uploaded=await store.upload([Buffer.from('1234567890')],'data.txt','owner');
 records[uploaded.id].size=99999;
 const headHeaders={};
 let headStatus=0;
 const headRes=Object.assign(new EventEmitter(),{
  setHeader(k,v){headHeaders[k]=v;},
  removeHeader(k){delete headHeaders[k];},
  writeHead(code,h){headStatus=code;if(h)Object.assign(headHeaders,h);},
  end(){},
  destroy(){}
 });
 store.serve({headers:{},url:'/api/files/'+uploaded.id,method:'HEAD'},headRes,uploaded.id);
 assert.equal(headStatus,200);
 assert.equal(headHeaders['Content-Length'],10);

 // GET with Range (206) serves exact slice using disk size
 const chunks=[];
 const rangeHeaders={};
 let rangeStatus=0;
 await new Promise((resolve,reject)=>{
  const rangeRes=Object.assign(new Writable({write(chunk,_enc,cb){chunks.push(chunk);cb();}}),{
   setHeader(k,v){rangeHeaders[k]=v;},
   removeHeader(k){delete rangeHeaders[k];},
   writeHead(code,h){rangeStatus=code;if(h)Object.assign(rangeHeaders,h);}
  });
  rangeRes.on('finish',resolve);
  rangeRes.on('error',reject);
  store.serve({headers:{range:'bytes=2-5'},url:'/api/files/'+uploaded.id,method:'GET'},rangeRes,uploaded.id);
 });
 assert.equal(rangeStatus,206);
 assert.equal(rangeHeaders['Content-Range'],'bytes 2-5/10');
 assert.equal(Buffer.concat(chunks).toString('utf8'),'3456');

 // Response error destroys the underlying file read stream
 const errRes=Object.assign(new Writable({write(_chunk,_enc,cb){cb();}}),{
  setHeader(){},removeHeader(){},writeHead(){}
 });
 let attachedStream=null;
 errRes.on('pipe',src=>{attachedStream=src;});
 store.serve({headers:{},url:'/api/files/'+uploaded.id,method:'GET'},errRes,uploaded.id);
 assert.ok(attachedStream);
 errRes.on('error',()=>{});
 errRes.emit('error',new Error('client reset'));
 assert.equal(attachedStream.destroyed,true);
});

test('management: skill writes atomically with 0600 backups and readSkill rejects symlinks and oversized files',t=>{
 const root=makeTempDir(t,'codexbot-skill-def-');
 fs.mkdirSync(path.join(root,'.private'),{recursive:true});
 const catalog={agents:[],skills:[],routines:[]};
 const state={channels:[],routines:[],messageThreads:[],jobs:[],scheduleSlots:{}};
 const manage=management({catalog,state,root,persist(){},byAgent:new Map(),resetAgent(){}});

 const created=manage.skill({name:'Audit Skill',description:'Test',instructions:'v1 instructions'});
 const entry=catalog.skills.find(s=>s.id===created.id);
 assert.equal(fs.statSync(entry.path).mode&0o777,0o600);

 // Two rapid updates produce two distinct 0600 backups (even if source had 0644)
 fs.chmodSync(entry.path,0o644);
 manage.skill({id:created.id,name:'Audit Skill',description:'Test',instructions:'v2 instructions'});
 fs.chmodSync(entry.path,0o644);
 manage.skill({id:created.id,name:'Audit Skill',description:'Test',instructions:'v3 instructions'});
 const backupDir=path.join(root,'.runtime/skill-history');
 const backups=fs.readdirSync(backupDir);
 assert.equal(backups.length,2);
 for(const b of backups)assert.equal(fs.statSync(path.join(backupDir,b)).mode&0o777,0o600);

 // Oversized skill file on disk is rejected by readSkill
 fs.writeFileSync(entry.path,'x'.repeat(600*1024),{mode:0o600});
 assert.throws(()=>manage.readSkill(created.id),/não estão disponíveis/);

 // Symlinked skill file is rejected by readSkill and skill(), and deleteSkill archives instructions: null
 const outside=path.join(root,'outside.md');
 fs.writeFileSync(outside,'secret');
 fs.rmSync(entry.path);
 fs.symlinkSync(outside,entry.path);
 assert.throws(()=>manage.readSkill(created.id),/não estão disponíveis/);
 assert.throws(()=>manage.skill({id:created.id,name:'Audit Skill',description:'Test',instructions:'v4'}),/Arquivo de skill inválido/);
 manage.deleteSkill({id:created.id});
 const deletedDir=path.join(root,'.runtime/deleted-skills');
 const archived=JSON.parse(fs.readFileSync(path.join(deletedDir,fs.readdirSync(deletedDir)[0]),'utf8'));
 assert.equal(archived.instructions,null);
});
