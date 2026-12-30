import test from 'node:test';import assert from 'node:assert/strict';import {createLiveVoice,MAX_TRANSCRIPT} from '../live-voice.mjs';
function fixture({stopWait}={}){let time=0,live;const calls=[],ended=[],messages=[];live=createLiveVoice({rpc:async(method,params)=>{calls.push({method,params});if(method==='thread/realtime/stop'&&stopWait)await stopWait;if(method==='thread/realtime/start')queueMicrotask(()=>live.event({method:'thread/realtime/sdp',params:{threadId:'thread',sdp:'v=0 answer'}}));},begin:async()=>({id:'job',threadId:'thread',voiceInstructions:'Você é Misc, agente do workspace privado Codexbot do usuário. Organiza tarefas.',voiceContext:'user: Quem é você?'}),finish:async(job,reason)=>ended.push(reason),transcript:(job,role,text)=>messages.push({role,text}),now:()=>time});return {live,calls,ended,messages,advance:ms=>time+=ms};}
test('live voice uses ChatGPT-compatible WebRTC v3 and isolates session control',async()=>{const f=fixture();const s=await f.live.start({agentId:'gm',sdp:'v=0 offer'});assert.equal(s.sdp,'v=0 answer');assert.equal(f.calls[0].params.version,'v3');assert.equal(f.calls[0].params.transport.type,'webrtc');assert.throws(()=>f.live.heartbeat('someone-else'),/encerrada/);await assert.rejects(f.live.start({agentId:'other',sdp:'v=0 offer'}),/andamento/);await f.live.stop(s.sessionId);assert.deepEqual(f.ended,['requested']);});
test('live transcripts preserve repeated speech and ignore unrelated threads',async()=>{const f=fixture(),s=await f.live.start({agentId:'gm',sdp:'v=0 offer'});const event={method:'thread/realtime/transcript/done',params:{threadId:'thread',role:'user',text:'hello'}};f.live.event(event);f.live.event(event);f.live.event({...event,params:{...event.params,threadId:'other'}});assert.deepEqual(f.messages,[{role:'user',text:'hello'},{role:'user',text:'hello'}]);await f.live.stop(s.sessionId);});
test('abandoned calls expire and release their job',async()=>{const f=fixture();await f.live.start({agentId:'gm',sdp:'v=0 offer'});f.advance(46000);f.live.tick();await new Promise(r=>setImmediate(r));assert.deepEqual(f.ended,['timeout']);});
test('bad offers never start a thread',async()=>{const f=fixture();await assert.rejects(f.live.start({agentId:'gm',sdp:'not SDP'}),/inválido/);assert.equal(f.calls.length,0);});

test('voice receives the selected agent identity and instructions before conversation data',async()=>{const f=fixture(),s=await f.live.start({agentId:'misc',sdp:'v=0 offer'});const prompt=f.calls[0].params.prompt;assert.ok(prompt.startsWith('Você é Misc,'));assert.ok(prompt.includes('Organiza tarefas.'));assert.ok(prompt.indexOf('Identidade na conversa de voz')<prompt.indexOf('user: Quem é você?'));assert.match(prompt,/desde a primeira resposta/);await f.live.stop(s.sessionId);});

test('executor reset joins a voice shutdown already in progress',async()=>{
 let release;const f=fixture({stopWait:new Promise(resolve=>release=resolve)});const session=await f.live.start({agentId:'gm',sdp:'v=0 offer'});
 const stopping=f.live.stop(session.sessionId);let resetDone=false;const resetting=f.live.reset().then(()=>resetDone=true);
 await new Promise(resolve=>setImmediate(resolve));assert.equal(resetDone,false);release();await Promise.all([stopping,resetting]);assert.deepEqual(f.ended,['requested']);
});

test('live voice bounds transcript length and ignores events while closing',async()=>{
 let release;const f=fixture({stopWait:new Promise(resolve=>release=resolve)});
 const s=await f.live.start({agentId:'gm',sdp:'v=0 offer'});
 f.live.event({method:'thread/realtime/transcript/done',params:{threadId:'thread',role:'assistant',text:'a'.repeat(MAX_TRANSCRIPT+500)}});
 assert.equal(f.messages.length,1);assert.equal(f.messages[0].text.length,MAX_TRANSCRIPT);
 const stopping=f.live.stop(s.sessionId);
 f.live.event({method:'thread/realtime/transcript/done',params:{threadId:'thread',role:'user',text:'late'}});
 assert.equal(f.messages.length,1);
 release();await stopping;
});

test('live voice rejects start and stops session when error arrives immediately after sdp resolution',async()=>{
 let live;const ended=[];
 live=createLiveVoice({
  rpc:async(method)=>{if(method==='thread/realtime/start')queueMicrotask(()=>{live.event({method:'thread/realtime/sdp',params:{threadId:'thread',sdp:'v=0 answer'}});live.event({method:'thread/realtime/error',params:{threadId:'thread'}});});},
  begin:async()=>({id:'job',threadId:'thread'}),
  finish:async(job,reason)=>ended.push(reason),
  transcript:()=>{}
 });
 await assert.rejects(live.start({agentId:'gm',sdp:'v=0 offer'}),/interrompida/);
 assert.deepEqual(ended,['error']);
});

test('live voice releases active slot even when finish throws',async()=>{
 let failFinish=true;
 const live=createLiveVoice({
  rpc:async(method)=>{if(method==='thread/realtime/start')queueMicrotask(()=>live.event({method:'thread/realtime/sdp',params:{threadId:'thread',sdp:'v=0 answer'}}));},
  begin:async()=>({id:'job',threadId:'thread'}),
  finish:async()=>{if(failFinish){failFinish=false;throw Error('persist failure');}},
  transcript:()=>{}
 });
 const s1=await live.start({agentId:'gm',sdp:'v=0 offer'});
 await assert.rejects(live.stop(s1.sessionId),/persist failure/);
 const s2=await live.start({agentId:'gm',sdp:'v=0 offer'});
 await live.stop(s2.sessionId);
});

test('live voice cancels pending start immediately on abort signal and preserves closed reason before sdp',async()=>{
 const ended=[];
 const live=createLiveVoice({
  rpc:async()=>{},
  begin:async()=>({id:'job',threadId:'thread'}),
  finish:async(job,reason)=>ended.push(reason),
  transcript:()=>{}
 });
 const ac=new AbortController();
 const pending=live.start({agentId:'gm',sdp:'v=0 offer',signal:ac.signal});
 await new Promise(r=>setImmediate(r));
 ac.abort();
 await assert.rejects(pending,/encerrada/);
 assert.deepEqual(ended,['disconnected']);
 const pending2=live.start({agentId:'gm',sdp:'v=0 offer'});
 await new Promise(r=>setImmediate(r));
 live.event({method:'thread/realtime/closed',params:{threadId:'thread'}});
 await assert.rejects(pending2,/encerrada/);
 assert.deepEqual(ended,['disconnected','closed']);
});

test('live voice finishes job when abort fires while begin is still pending',async()=>{
 let releaseBegin;
 const finished=[];
 const live=createLiveVoice({
  rpc:async()=>{},
  begin:()=>new Promise(resolve=>{releaseBegin=resolve;}),
  finish:async(job,reason)=>finished.push({job,reason}),
  transcript:()=>{}
 });
 const ac=new AbortController();
 const pending=live.start({agentId:'gm',sdp:'v=0 offer',signal:ac.signal});
 ac.abort();
 await new Promise(r=>setImmediate(r));
 assert.deepEqual(finished,[]);
 const job={id:'job-late',threadId:'thread-late'};
 releaseBegin(job);
 await assert.rejects(pending,/encerrada/);
 assert.equal(finished.length,1);
 assert.equal(finished[0].job,job);
 assert.equal(finished[0].reason,'disconnected');
 assert.ok(job.error);
});

test('live voice preserves closed reason when abort fires right after realtime closed before catch',async()=>{
 const finished=[];
 const live=createLiveVoice({
  rpc:async()=>{},
  begin:async()=>({id:'job-closed',threadId:'thread-closed'}),
  finish:async(job,reason)=>finished.push({jobId:job?.id,reason}),
  transcript:()=>{}
 });
 const ac=new AbortController();
 const pending=live.start({agentId:'gm',sdp:'v=0 offer',signal:ac.signal});
 await new Promise(r=>setImmediate(r));
 live.event({method:'thread/realtime/closed',params:{threadId:'thread-closed'}});
 ac.abort();
 await assert.rejects(pending,/encerrada/);
 assert.deepEqual(finished,[{jobId:'job-closed',reason:'closed'}]);
});
