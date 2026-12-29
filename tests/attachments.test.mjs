import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
