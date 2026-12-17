import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';import {fileURLToPath} from 'node:url';
import {createVoice} from '../voice.mjs';import {createA2A} from '../a2a.mjs';import {createFailureMemory} from '../routing.mjs';import {createRoutines} from '../routines.mjs';
const repo=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp=t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-robust-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;};

test('voice releases its lock when the scratch directory cannot be created',async t=>{
 const root=tmp(t);fs.mkdirSync(path.join(root,'.private/voice-env/bin'),{recursive:true});fs.mkdirSync(path.join(root,'.private/voice-model'),{recursive:true});fs.writeFileSync(path.join(root,'.private/voice-env/bin/python'),'');fs.writeFileSync(path.join(root,'.private/voice-model/model.bin'),'');
 fs.writeFileSync(path.join(root,'.runtime'),'not a directory');
 let calls=0;const voice=createVoice({root,execute:(b,a,o,cb)=>{calls++;cb(null,'{"text":"ok","language":"pt"}');}});
 await assert.rejects(voice.transcribe([Buffer.from('a')],'pt'));
 fs.rmSync(path.join(root,'.runtime'));
 // A failed attempt must not leave the transcriber permanently "in progress".
 assert.deepEqual(await voice.transcribe([Buffer.from('a')],'pt'),{text:'ok',language:'pt'});assert.equal(calls,1);
});

test('A2A errors never expose filesystem paths or system error codes to external clients',async t=>{
 const secretPath='/srv/private/uploads/secret-file';
 const attachments={upload:async()=>{throw Object.assign(Error("ENOSPC: no space left on device, write '"+secretPath+"'"),{code:'ENOSPC'});}};
 const a2a=createA2A({catalog:{agents:[{id:'gm',name:'GM',description:'d'}]},state:{jobs:[],messages:[]},enqueue(){throw Error('unexpected');},persist(){},cancel(){},answerInput(){},pendingFor:()=>[],attachments,baseUrl:'http://127.0.0.1:1'});
 let status,body;const res={destroyed:false,headersSent:false,writeHead(code){status=code;this.headersSent=true;},end(text){body=text;}};
 const request={jsonrpc:'2.0',id:'1',method:'SendMessage',params:{message:{messageId:'m1',role:'ROLE_USER',parts:[{raw:Buffer.from('abc').toString('base64'),filename:'a.txt'}]}}};
 await a2a.handle({method:'POST',headers:{}},res,{agentId:'gm',legacy:false},{id:'client',agentIds:['gm']},async()=>request);
 assert.equal(status,200);const answer=JSON.parse(body);assert(answer.error,body);assert.equal(typeof answer.error.code,'number');assert(!body.includes(secretPath),body);assert(!body.includes('ENOSPC'),body);
});

test('failure memory recovers from a corrupted file and keeps a bounded history',t=>{
 const root=tmp(t);fs.mkdirSync(path.join(root,'.runtime'),{recursive:true});const file=path.join(root,'.runtime/task-failures.json');fs.writeFileSync(file,'{"version":1,"entries":[');
 const memory=createFailureMemory(root);assert.deepEqual(memory.entries(),[]);
 // The unreadable file is preserved for inspection rather than silently overwritten.
 assert(fs.readdirSync(path.join(root,'.runtime')).some(n=>n.startsWith('task-failures.json.corrupt')));
 for(let i=0;i<1100;i++)memory.record({id:'job-'+i,agentId:'a',text:'x',error:'boom',attempts:[{number:1}]});
 assert(memory.entries().length<=1000,String(memory.entries().length));assert.equal(memory.entries().at(-1).jobId,'job-1099');
 assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).entries.length,memory.entries().length);
});

test('one invalid routine cannot stop the scheduler or crash the process timer',()=>{
 const sent=[];const state={timezone:'America/Sao_Paulo',jobs:[],routines:[
  {id:'bad',agentId:'a',name:'Bad',cron:'* * * * *',prompt:'p',enabled:true,timezone:'Not/AZone'},
  {id:'null-cron',agentId:'a',name:'Null',cron:null,prompt:'p',enabled:true,timezone:'America/Sao_Paulo'},
  {id:'good',agentId:'a',name:'Good',cron:'* * * * *',prompt:'p',enabled:true,timezone:'America/Sao_Paulo'}]};
 const errors=[];const api=createRoutines({state,persist(){},enqueue:(agentId,text,options)=>sent.push(options.routineId),onError:(r,e)=>errors.push(r.id)});
 assert.doesNotThrow(()=>api.tick());assert.deepEqual(sent,['good']);
 // Each broken routine is reported once, not on every 15-second tick.
 assert.deepEqual(errors.sort(),['bad','null-cron']);api.tick();api.tick();assert.equal(errors.length,2);
 state.routines.push(null);assert.doesNotThrow(()=>api.tick());
 // A rejected edit keeps the suppression; a persisted fix re-enables reporting.
 assert.throws(()=>api.update({id:'bad',cron:'not a cron'}));api.tick();assert.equal(errors.length,2);
 api.update({id:'bad',cron:'* * * * *',timezone:'America/Sao_Paulo'});api.tick();assert.equal(errors.length,2);
 state.routines.find(r=>r.id==='bad').timezone='Broken/Again';api.tick();assert.equal(errors.length,3);
});

test('a2a-clients CLI validates its arguments and never leaves partial credentials',t=>{
 const root=tmp(t);fs.mkdirSync(path.join(root,'.runtime'),{recursive:true});fs.mkdirSync(path.join(root,'.private'),{recursive:true});fs.writeFileSync(path.join(root,'.private/catalog.json'),JSON.stringify({agents:[{id:'gm'}],skills:[],routines:[]}));
 const run=(...args)=>spawnSync(process.execPath,[path.join(repo,'a2a-clients.mjs'),...args],{env:{...process.env,EQUIPE_HOME:root},encoding:'utf8'});
 for(const args of [['create','x','--agents'],['create','x','--agents','gm','--output'],['create','x','--agents','--output',path.join(root,'never')],['revoke']]){const r=run(...args);assert.notEqual(r.status,0,args.join(' '));assert(!/TypeError|\n\s+at /.test(r.stderr),'raw stack for '+args.join(' ')+': '+r.stderr);}
 assert.equal(fs.existsSync(path.join(root,'.runtime/a2a-clients.json')),false);
 const out=path.join(root,'token');const ok=run('create','x','--agents','gm','--output',out);assert.equal(ok.status,0,ok.stderr);assert.equal(fs.statSync(out).mode&0o777,0o600);
 const stored=JSON.parse(fs.readFileSync(path.join(root,'.runtime/a2a-clients.json'),'utf8'));assert.equal(stored.clients.length,1);assert(!JSON.stringify(stored).includes(fs.readFileSync(out,'utf8').trim()));
 assert.deepEqual(fs.readdirSync(path.join(root,'.runtime')).filter(n=>n.endsWith('.tmp')),[]);
});

test('A2A accepts large base64 attachments and still rejects malformed base64',async t=>{
 const uploaded=[];const enqueued=[];
 const attachments={upload:async(chunks,name)=>{uploaded.push({size:chunks[0].length,name});return {id:'att-'+uploaded.length};}};
 const a2a=createA2A({catalog:{agents:[{id:'gm',name:'GM',description:'d'}]},state:{jobs:[],messages:[]},enqueue:(agentId,text,options)=>{const job={id:'job',status:'queued',agentId,a2a:options.a2a};enqueued.push(job);return job;},persist(){},cancel(){},answerInput(){},pendingFor:()=>[],attachments,baseUrl:'http://127.0.0.1:1'});
 const call=async(raw,messageId)=>{let body;const res={destroyed:false,headersSent:false,writeHead(){this.headersSent=true;},end(text){body=text;}};
  await a2a.handle({method:'POST',headers:{}},res,{agentId:'gm',legacy:false},{id:'client',agentIds:['gm']},async()=>({jsonrpc:'2.0',id:'1',method:'SendMessage',params:{configuration:{returnImmediately:true},message:{messageId,role:'ROLE_USER',parts:[{raw,filename:'big.bin'}]}}}));return JSON.parse(body);};
 const big=Buffer.alloc(24*1024*1024,7);const ok=await call(big.toString('base64'),'big');
 assert(!ok.error,JSON.stringify(ok.error));assert.equal(uploaded[0].size,big.length);
 for(const bad of ['QUJD=QUJD','QUJDR===','QUJ','QU JD','QUJD\n']){const r=await call(bad,'bad-'+bad.length+bad.charCodeAt(0));assert(r.error,'accepted '+JSON.stringify(bad));}
 assert.equal(uploaded.length,1);
});

test('A2A hides engine error messages and rejects non-object message parts',async t=>{
 let failure=null;
 const a2a=createA2A({catalog:{agents:[{id:'gm',name:'GM',description:'d'}]},state:{jobs:[],messages:[]},enqueue(){throw failure??Error('unexpected');},persist(){},cancel(){},answerInput(){},pendingFor:()=>[],attachments:{upload:async()=>({id:'x'})},baseUrl:'http://127.0.0.1:1'});
 const call=async params=>{let body;const res={destroyed:false,headersSent:false,writeHead(){this.headersSent=true;},end(text){body=text;}};await a2a.handle({method:'POST',headers:{}},res,{agentId:'gm',legacy:false},{id:'client',agentIds:['gm']},async()=>({jsonrpc:'2.0',id:'1',method:'SendMessage',params}));return JSON.parse(body);};
 for(const params of [{message:{messageId:'a',role:'ROLE_USER',parts:[null]}},{message:{messageId:'b',role:'ROLE_USER',parts:[{text:'x'}]},configuration:{acceptedOutputModes:{length:1}}}]){const r=await call(params);assert(r.error,JSON.stringify(r));assert(!/Cannot read|undefined|null/.test(r.error.message),r.error.message);}
 // Engine errors raised below validation must be masked as internal errors.
 failure=new TypeError("Cannot read properties of undefined (reading 'x')");
 const internal=await call({message:{messageId:'c',role:'ROLE_USER',parts:[{text:'hello'}]},configuration:{returnImmediately:true}});
 assert.equal(internal.error.code,-32603);assert(!/Cannot read/.test(internal.error.message),internal.error.message);
 // A reply to an existing task validates its parts as well.
 const reply=await call({message:{messageId:'d',role:'ROLE_USER',taskId:'t1',parts:[null]}});assert.equal(reply.error.code,-32602);assert(!/Cannot read/.test(reply.error.message));
});

test('a2a-clients CLI reports unreadable stores cleanly and ignores a stale installation descriptor when EQUIPE_HOME is set',t=>{
 const root=tmp(t),copy=tmp(t);fs.mkdirSync(path.join(root,'.runtime'),{recursive:true});fs.mkdirSync(path.join(copy,'.private'),{recursive:true});
 fs.copyFileSync(path.join(repo,'a2a-clients.mjs'),path.join(copy,'a2a-clients.mjs'));fs.writeFileSync(path.join(copy,'.private/install.json'),'{broken');
 const run=(...args)=>spawnSync(process.execPath,[path.join(copy,'a2a-clients.mjs'),...args],{env:{...process.env,EQUIPE_HOME:root},encoding:'utf8'});
 // A corrupted descriptor next to the script is irrelevant when the installation is chosen explicitly.
 const ok=run('list');assert.equal(ok.status,0,ok.stderr);assert.equal(ok.stdout.trim(),'[]');
 fs.writeFileSync(path.join(root,'.runtime/a2a-clients.json'),'null');
 const bad=run('list');assert.notEqual(bad.status,0);assert(!/TypeError|\n\s+at /.test(bad.stderr),bad.stderr);
});

test('voice releases its lock even when scratch cleanup fails',async t=>{
 const root=tmp(t);fs.mkdirSync(path.join(root,'.private/voice-env/bin'),{recursive:true});fs.mkdirSync(path.join(root,'.private/voice-model'),{recursive:true});fs.writeFileSync(path.join(root,'.private/voice-env/bin/python'),'');fs.writeFileSync(path.join(root,'.private/voice-model/model.bin'),'');
 const directory=path.join(root,'.runtime/voice');let calls=0;
 const voice=createVoice({root,execute:(b,a,o,cb)=>{calls++;if(calls===1)fs.chmodSync(directory,0o500);cb(null,'{"text":"ok","language":"pt"}');}});
 try{await voice.transcribe([Buffer.from('a')],'pt').catch(()=>{});}finally{try{fs.chmodSync(directory,0o700);}catch{}}
 // The same instance must accept the next request: a cleanup error cannot leave it "in progress".
 assert.deepEqual(await voice.transcribe([Buffer.from('b')],'pt'),{text:'ok',language:'pt'});
});
