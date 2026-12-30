import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {createVoice,MAX_AUDIO} from '../voice.mjs';
function fixture(execute){const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-voice-'));fs.mkdirSync(path.join(root,'.private/voice-env/bin'),{recursive:true});fs.mkdirSync(path.join(root,'.private/voice-model'),{recursive:true});fs.writeFileSync(path.join(root,'.private/voice-env/bin/python'),'');fs.writeFileSync(path.join(root,'.private/voice-model/model.bin'),'');return {root,voice:createVoice({root,execute}),clean:()=>fs.rmSync(root,{recursive:true,force:true})};}
test('voice passes a fixed executable and deletes temporary audio after success',async()=>{let observed;const f=fixture((bin,args,options,cb)=>{observed={bin,args,options,bytes:fs.readFileSync(args[1]).toString()};cb(null,'{"text":"Olá","language":"pt"}');});try{assert.deepEqual(await f.voice.transcribe([Buffer.from('sample')],'pt'),{text:'Olá',language:'pt'});assert.equal(observed.bytes,'sample');assert.equal(observed.args[2],'pt');assert.equal(observed.options.env.HF_HUB_OFFLINE,'1');assert.equal(fs.existsSync(observed.args[1]),false);}finally{f.clean();}});
test('voice rejects oversized uploads and releases lock after failure',async()=>{const f=fixture((bin,args,options,cb)=>cb(Error('decoder failure')));try{await assert.rejects(f.voice.transcribe([Buffer.alloc(MAX_AUDIO+1)],'pt'),/grande/);assert.deepEqual(fs.readdirSync(path.join(f.root,'.runtime/voice')),[]);await assert.rejects(f.voice.transcribe([Buffer.from('invalid')],'../../x'),/transcrever/);assert.deepEqual(fs.readdirSync(path.join(f.root,'.runtime/voice')),[]);}finally{f.clean();}});
test('voice serializes inference and never returns decoder diagnostic secrets',async()=>{let finish;const f=fixture((bin,args,options,cb)=>finish=cb);try{const first=f.voice.transcribe([Buffer.from('a')],'en');while(!finish)await new Promise(r=>setTimeout(r,1));await assert.rejects(f.voice.transcribe([Buffer.from('b')],'en'),/andamento/);finish(Error('secret path'));await assert.rejects(first,e=>!e.message.includes('secret'));}finally{f.clean();}});
test('voice handles malformed or null decoder stdout without leaking raw parser errors',async()=>{const bad=fixture((bin,args,options,cb)=>cb(null,'SECRET_TRACEBACK not json'));const nil=fixture((bin,args,options,cb)=>cb(null,'null'));try{await assert.rejects(bad.voice.transcribe([Buffer.from('a')],'pt'),e=>/transcrever/.test(e.message)&&!e.message.includes('SECRET_TRACEBACK')&&!(e instanceof SyntaxError));await assert.rejects(nil.voice.transcribe([Buffer.from('a')],'pt'),e=>/fala/.test(e.message)&&!(e instanceof TypeError));}finally{bad.clean();nil.clean();}});
test('voice aborts in-flight decoder process, waits for exit, escalates to SIGKILL, and releases lock',async()=>{
 const signals=[];let calls=0,finishFirst;
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-voice-'));
 fs.mkdirSync(path.join(root,'.private/voice-env/bin'),{recursive:true});
 fs.mkdirSync(path.join(root,'.private/voice-model'),{recursive:true});
 fs.writeFileSync(path.join(root,'.private/voice-env/bin/python'),'');
 fs.writeFileSync(path.join(root,'.private/voice-model/model.bin'),'');
 const voice=createVoice({root,killTimeoutMs:15,execute:(bin,args,options,cb)=>{
  calls++;
  if(calls===1){finishFirst=cb;return {kill(sig){signals.push(sig);if(sig==='SIGKILL')cb(Error('killed'));}};}
  cb(null,'{"text":"Depois","language":"pt"}');
 }});
 try{
  const ac=new AbortController();
  const pending=voice.transcribe([Buffer.from('audio-1')],'pt',{signal:ac.signal});
  while(calls<1)await new Promise(r=>setTimeout(r,1));
  ac.abort();
  await assert.rejects(voice.transcribe([Buffer.from('audio-2')],'pt'),/andamento/);
  await assert.rejects(pending,/cancelada/);
  assert.deepEqual(signals,['SIGTERM','SIGKILL']);
  assert.deepEqual(fs.readdirSync(path.join(root,'.runtime/voice')),[]);
  assert.deepEqual(await voice.transcribe([Buffer.from('audio-3')],'pt'),{text:'Depois',language:'pt'});
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('voice aborts during streaming without invoking decoder',async()=>{
 let executed=0;
 const f=fixture((bin,args,options,cb)=>{executed++;cb(null,'{"text":"ok","language":"pt"}');});
 try{
  const ac=new AbortController();
  async function* slowStream(){yield Buffer.from('chunk-1');ac.abort();yield Buffer.from('chunk-2');}
  await assert.rejects(f.voice.transcribe(slowStream(),'pt',{signal:ac.signal}),/cancelada/);
  assert.equal(executed,0);
  assert.deepEqual(fs.readdirSync(path.join(f.root,'.runtime/voice')),[]);
 }finally{f.clean();}
});
