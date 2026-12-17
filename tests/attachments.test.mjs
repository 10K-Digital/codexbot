import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {safeName,byteRange,createAttachmentStore} from '../attachments.mjs';

test('safeName rejects dot-only path segments and strips control characters',()=>{
 assert.equal(safeName('.'),'arquivo');
 assert.equal(safeName('..'),'arquivo');
 assert.equal(safeName('../../..'),'arquivo');
 assert.equal(safeName('dir/sub/report\x00.pdf'),'report.pdf');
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
