import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {writeJsonAtomic,openBoundedLog} from '../lib.mjs';
import {createFailureMemory} from '../routing.mjs';
import {previewMessageFile} from '../file-preview.mjs';

test('writeJsonAtomic enforces restrictive permissions and cleans up temp files on failure',async t=>{
 const root=await fsp.mkdtemp(path.join(os.tmpdir(),'codexbot-atomic-'));
 t.after(()=>fsp.rm(root,{recursive:true,force:true}));
 const target=path.join(root,'nested','state.json');

 writeJsonAtomic(target,{ok:true});
 assert.deepEqual(JSON.parse(fs.readFileSync(target,'utf8')),{ok:true});
 assert.equal(fs.statSync(path.dirname(target)).mode&0o777,0o700);
 assert.equal(fs.statSync(target).mode&0o777,0o600);
 assert.deepEqual(fs.readdirSync(path.dirname(target)),['state.json']);

 // Even if an existing file had looser permissions, replacement is 0o600.
 fs.chmodSync(target,0o644);
 writeJsonAtomic(target,{ok:true,rev:2});
 assert.equal(fs.statSync(target).mode&0o777,0o600);

 // When rename fails (e.g., target is a directory), no .tmp file is left behind.
 const dirTarget=path.join(root,'nested','blocked-dir');
 fs.mkdirSync(dirTarget);
 assert.throws(()=>writeJsonAtomic(dirTarget,{fail:true}));
 const leftovers=fs.readdirSync(path.dirname(dirTarget)).filter(name=>name.endsWith('.tmp'));
 assert.deepEqual(leftovers,[]);
});

test('openBoundedLog enforces 0o600 permissions, rotates oversized logs, and handles stream errors',async t=>{
 const root=await fsp.mkdtemp(path.join(os.tmpdir(),'codexbot-log-'));
 t.after(()=>fsp.rm(root,{recursive:true,force:true}));
 const logFile=path.join(root,'logs','codex.log');

 // Create a pre-existing log with loose permissions below the limit.
 fs.mkdirSync(path.dirname(logFile),{recursive:true});
 fs.writeFileSync(logFile,'initial\n',{mode:0o644});
 fs.chmodSync(logFile,0o644);

 const stream1=openBoundedLog(logFile,{maxBytes:1024});
 await new Promise(resolve=>stream1.end('second\n',resolve));
 assert.equal(fs.statSync(logFile).mode&0o777,0o600);
 assert.equal(fs.readFileSync(logFile,'utf8'),'initial\nsecond\n');

 // Exceed maxBytes to trigger rotation to .1 with restrictive permissions.
 fs.writeFileSync(logFile,'x'.repeat(2048),{mode:0o644});
 const stream2=openBoundedLog(logFile,{maxBytes:1024});
 await new Promise(resolve=>stream2.end('fresh\n',resolve));
 assert.equal(fs.readFileSync(logFile,'utf8'),'fresh\n');
 assert.equal(fs.statSync(logFile).mode&0o777,0o600);
 assert.equal(fs.existsSync(logFile+'.1'),true);
 assert.equal(fs.statSync(logFile+'.1').mode&0o777,0o600);
 assert.equal(fs.readFileSync(logFile+'.1','utf8').length,2048);

 // Non-fatal error listener is attached so stream errors do not throw uncaught.
 assert.ok(stream2.listenerCount('error')>=1);

 // Refuses to open symlink log targets.
 const outside=path.join(root,'outside.log');
 fs.writeFileSync(outside,'untouched\n');
 const symLog=path.join(root,'logs','symlink.log');
 fs.symlinkSync(outside,symLog);
 assert.throws(()=>openBoundedLog(symLog),/symlink/i);
 assert.equal(fs.readFileSync(outside,'utf8'),'untouched\n');
});

test('createFailureMemory bounds diagnostic retention and writes atomically with 0o600',async t=>{
 const root=await fsp.mkdtemp(path.join(os.tmpdir(),'codexbot-failures-'));
 t.after(()=>fsp.rm(root,{recursive:true,force:true}));
 const memory=createFailureMemory(root,{maxEntries:5});

 for(let i=1;i<=8;i++){
  memory.record({id:`job-${i}`,agentId:'gm',conversationId:'gm',text:`task ${i}`,error:'boom',attempts:[{number:1,model:'gpt-5.6-luna',effort:'low'}]},{terminal:true});
 }
 assert.equal(memory.entries().length,5);
 assert.deepEqual(memory.entries().map(e=>e.jobId),['job-4','job-5','job-6','job-7','job-8']);

 const file=path.join(root,'.runtime/task-failures.json');
 assert.equal(fs.statSync(file).mode&0o777,0o600);
 const leftovers=fs.readdirSync(path.dirname(file)).filter(name=>name.endsWith('.tmp'));
 assert.deepEqual(leftovers,[]);
});

test('previewMessageFile blocks .runtime, case-variant sensitive dirs, and local secret/key files',async t=>{
 const root=await fsp.mkdtemp(path.join(os.tmpdir(),'codexbot-preview-'));
 t.after(()=>fsp.rm(root,{recursive:true,force:true}));
 const workspace=path.join(root,'workspace');
 await fsp.mkdir(workspace,{recursive:true});
 const load=target=>previewMessageFile({workspace,target,message:{text:`[file](<${target}>)`}});

 const blockedTargets=[
  '.runtime/state.json',
  '.Private/secret.txt',
  '.Git/config',
  '.ENV',
  '.env.local',
  'buzz-token',
  'public-tunnel-token',
  'a2a-clients.json',
  '.npmrc',
  '.netrc',
  'certs/server.key',
  'certs/client.pem',
  'certs/bundle.p12',
  'certs/bundle.pfx'
 ];

 for(const rel of blockedTargets){
  const full=path.join(workspace,rel);
  await fsp.mkdir(path.dirname(full),{recursive:true});
  await fsp.writeFile(full,'sensitive-data');
  await assert.rejects(load(rel),/não pode/,`Expected ${rel} to be blocked`);
 }

 // Normal workspace files remain previewable.
 await fsp.writeFile(path.join(workspace,'notes.md'),'# OK');
 const result=await load('notes.md');
 assert.equal(result.mime,'text/plain');
 assert.equal(result.text,'# OK');
});
