import test from 'node:test';
import assert from 'node:assert/strict';
import {createRecovery,markInterruptedOnBoot,markJobInterrupted,recordExecutedAction,buildResumePrompt} from '../recovery.mjs';
function fixture(interrupt=async job=>{job.status='interrupted';},restart=async()=>{}){
 const state={jobs:[{id:'a1',agentId:'a',status:'waiting'},{id:'a2',agentId:'a',status:'queued'},{id:'b1',agentId:'b',status:'running'},{id:'done',agentId:'a',status:'completed'}],messages:[{text:'Keep history'}]};
 const recovery=createRecovery({state,agents:new Map([['a',{}],['b',{}]]),persist(){},interrupt,restart,timeoutMs:5});
 return {state,recovery,request:scope=>({scope,agentId:'a',confirmed:true,...recovery.preview({scope,agentId:'a'})})};
}
test('recovery targets an entire agent, preserves history and requires an exact confirmed preview',async()=>{
 const f=fixture(),before=structuredClone(f.state);
 assert.deepEqual(f.recovery.preview({scope:'agent',agentId:'a'}),{jobIds:['a1','a2'],queued:1,running:0,waiting:1});
 for(const input of [{scope:'bad'},{scope:'agent',agentId:'missing'}])assert.throws(()=>f.recovery.preview(input));
 await assert.rejects(f.recovery.recover({...f.request('agent'),confirmed:false}));
 await assert.rejects(f.recovery.recover({...f.request('agent'),jobIds:['a1','b1']}));
 assert.deepEqual(f.state,before);
 const result=await f.recovery.recover(f.request('agent'));
 assert.equal(result.stopped,2);assert.equal(result.remaining,0);assert.equal(f.state.jobs[2].status,'running');
 assert.deepEqual(f.state.messages,before.messages);assert.equal(f.state.jobs[3].status,'completed');
});
test('the complete batch is cancelled before any interrupt can release queue capacity',async()=>{
 let f;f=fixture(async()=>{assert.equal(f.state.jobs[1].status,'interrupted');assert(f.state.jobs[0].cancelRequested);f.state.jobs[0].status='interrupted';});
 await f.recovery.recover(f.request('agent'));
});
test('unconfirmed interruption stays active and recommends global recovery',async()=>{
 const f=fixture(()=>new Promise(()=>{}));const result=await f.recovery.recover(f.request('agent'));
 assert.equal(result.remaining,1);assert.equal(f.state.jobs[0].status,'waiting');assert.equal(f.recovery.busy,false);
});
test('concurrent recoveries are rejected and global failure is explicit',async()=>{
 let resolve;const f=fixture(async()=>{},()=>new Promise(r=>resolve=r));const pending=f.recovery.recover(f.request('all'));
 assert(f.recovery.busy);await assert.rejects(f.recovery.recover(f.request('all')),/andamento/);resolve();await pending;
 const failed=fixture(async()=>{},async()=>{throw Error('private diagnostic');});const result=await failed.recovery.recover(failed.request('all'));
 assert.equal(result.reconnected,false);assert(result.error);assert(!result.error.includes('private diagnostic'));assert.equal(result.remaining,2);
});

test('markInterruptedOnBoot persists restart metadata, finalizes attempts and clears streaming',()=>{
 const state={
  jobs:[
   {id:'j1',agentId:'a',status:'running',text:'Sync report',activity:'commandExecution',attempts:[{number:1,status:'running'}]},
   {id:'j2',agentId:'a',status:'waiting',text:'Voice call',voice:true},
   {id:'j3',agentId:'a',status:'queued',text:'Queued task'},
   {id:'j4',agentId:'a',status:'completed',text:'Done'}
  ],
  messages:[{id:'m1',jobId:'j1',role:'assistant',text:'Partial',streaming:true}]
 };
 recordExecutedAction(state.jobs[0],{type:'tool',name:'team_browser:navigate',sideEffect:true},'2026-12-29T10:00:00Z');
 const ids=markInterruptedOnBoot(state,'2026-12-29T10:01:00Z');
 assert.deepEqual(ids,['j1','j2']);
 assert.equal(state.jobs[0].status,'interrupted');
 assert.equal(state.jobs[0].retryStop,'interrupted');
 assert.equal(state.jobs[0].attempts[0].status,'interrupted');
 assert.equal(state.jobs[0].interruption.reason,'server_restart');
 assert.equal(state.jobs[0].interruption.previousStatus,'running');
 assert.equal(state.jobs[0].interruption.possibleSideEffects,true);
 assert.equal(state.jobs[0].interruption.executedActionsCount,1);
 assert.equal(state.jobs[0].interruption.resumable,true);
 assert.equal(state.jobs[1].interruption.resumable,false);
 assert.equal(state.jobs[2].status,'queued');
 assert.equal(state.jobs[3].status,'completed');
 assert.equal(state.messages[0].streaming,false);
});

test('resume enforces side-effect confirmation, prevents duplicate resume and avoids repeating actions',()=>{
 const enqueued=[];
 const state={jobs:[
  {id:'r1',agentId:'a',conversationId:'a',status:'running',text:'Generate summary'},
  {id:'r2',agentId:'a',conversationId:'thread:1',status:'running',text:'Publish update'}
 ]};
 markJobInterrupted(state.jobs[0],{reason:'server_restart',now:'2026-12-29T10:00:00Z'});
 recordExecutedAction(state.jobs[1],{type:'item',name:'fileChange',sideEffect:true},'2026-12-29T10:00:00Z');
 markJobInterrupted(state.jobs[1],{reason:'executor_disconnect',now:'2026-12-29T10:01:00Z'});
 const recovery=createRecovery({
  state,
  agents:new Map([['a',{}]]),
  persist(){},
  interrupt:async()=>{},
  restart:async()=>{},
  enqueue:(agentId,text,opts)=>{const next={id:'next-'+(enqueued.length+1),agentId,text,...opts,status:'queued'};enqueued.push(next);state.jobs.push(next);return next;}
 });
 const res1=recovery.resume({jobId:'r1'});
 assert.equal(res1.jobId,'next-1');assert.equal(res1.resumedFromJobId,'r1');
 assert.equal(state.jobs[0].resumedByJobId,'next-1');
 assert.throws(()=>recovery.resume({jobId:'r1'}),/já foi retomada/);
 assert.throws(()=>recovery.resume({jobId:'r2'}),/Confirme/);
 const res2=recovery.resume({jobId:'r2',confirmed:true});
 assert.equal(res2.jobId,'next-2');
 assert.equal(enqueued[1].conversationId,'thread:1');
 assert(enqueued[1].text.includes('fileChange'));
 assert(enqueued[1].text.includes('NÃO repita automaticamente'));
 assert(buildResumePrompt(state.jobs[1]).includes('Publish update'));
});

test('review hardening: preserves side effects over cap, blocks delegated resume, avoids chained prefix and treats uncertain turn as side effect',()=>{
 const job={id:'cap',agentId:'a',status:'running',text:'Original request',turnStartUncertain:true};
 recordExecutedAction(job,{type:'tool',name:'team_browser:click;evil',sideEffect:true},'2026-12-29T10:00:00Z');
 for(let i=0;i<22;i++)recordExecutedAction(job,{type:'item',name:'reasoning',sideEffect:false},'2026-12-29T10:00:01Z');
 markJobInterrupted(job,{reason:'server_restart',now:'2026-12-29T10:01:00Z'});
 assert.equal(job.executedActions[0].name,'team_browser:clickevil');
 assert.equal(job.interruption.executedActionsCount,23);
 assert.equal(job.interruption.possibleSideEffects,true);
 const prompt1=buildResumePrompt(job);
 assert(prompt1.includes('team_browser:clickevil'));
 assert(prompt1.includes('+3 ações anteriores omitidas'));
 const delegated={id:'del',agentId:'a',status:'running',parentJob:'p1',replyTo:'b',text:'Delegated'};
 markJobInterrupted(delegated,{reason:'server_restart',now:'2026-12-29T10:01:00Z'});
 assert.equal(delegated.interruption.resumable,false);
 const chained={id:'ch2',agentId:'a',status:'interrupted',text:prompt1,originalText:'Original request'};
 const prompt2=buildResumePrompt(chained);
 assert.equal(prompt2.split('[Retomada manual de execução interrompida]').length-1,1);
 assert(prompt2.endsWith('Original request'));
});
