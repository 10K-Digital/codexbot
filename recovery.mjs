const active=job=>['queued','running','waiting'].includes(job.status);
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const MAX_EXECUTED_ACTIONS=20;

export function recordExecutedAction(job,action={},now=new Date().toISOString()){
 if(!job||typeof job!=='object')return;
 const rawName=String(action.name||action.type||'action').replace(/[^a-zA-Z0-9_:-]/g,'').slice(0,80);
 const entry={
  type:String(action.type||'tool').replace(/[^a-zA-Z0-9_:-]/g,'').slice(0,40)||'tool',
  name:rawName||'action',
  at:now,
  sideEffect:Boolean(action.sideEffect)
 };
 if(entry.sideEffect)job.possibleSideEffects=true;
 job.executedActions??=[];
 job.executedActionsTotal=(job.executedActionsTotal||job.executedActions.length)+1;
 job.executedActions.push(entry);
 if(job.executedActions.length>MAX_EXECUTED_ACTIONS){
  const dropIdx=job.executedActions.findIndex(a=>!a.sideEffect);
  job.executedActions.splice(dropIdx>=0?dropIdx:0,1);
 }
}

export function markJobInterrupted(job,{reason='server_restart',error,now=new Date().toISOString()}={}){
 if(!job||typeof job!=='object')return job;
 const previousStatus=job.status;
 const lastActivity=job.activity||null;
 const message=error||(reason==='server_restart'
  ?'O servidor reiniciou durante a execução; confira as ações já realizadas antes de retomar.'
  :'Codex desconectou durante a execução; confira as ações já realizadas antes de retomar.');
 job.status='interrupted';
 job.finishedAt=now;
 job.retryStop='interrupted';
 job.error=message;
 const attempt=Array.isArray(job.attempts)?job.attempts.at(-1):null;
 if(attempt&&attempt.status==='running'){
  attempt.status='interrupted';
  attempt.finishedAt=now;
  attempt.error=message;
 }
 const actions=Array.isArray(job.executedActions)?job.executedActions:[];
 const possibleSideEffects=Boolean(job.possibleSideEffects||job.turnStartUncertain||job.turnId||actions.some(a=>a.sideEffect));
 delete job.resumeQueued;
 delete job.activity;
 delete job.recovering;
 job.turnStartUncertain=false;
 if(possibleSideEffects)job.possibleSideEffects=true;
 job.interruption={
  reason,
  previousStatus,
  interruptedAt:now,
  possibleSideEffects,
  executedActionsCount:Math.max(Number(job.executedActionsTotal)||0,actions.length),
  lastActivity,
  resumable:!job.cancelRequested&&!job.voice&&!job.feedbackReview&&!job.a2a&&!job.parentJob&&!job.replyTo
 };
 return job;
}

export function markInterruptedOnBoot(state,now=new Date().toISOString()){
 const interruptedIds=[];
 for(const job of state?.jobs||[]){
  if(['running','waiting'].includes(job.status)){
   markJobInterrupted(job,{reason:'server_restart',now});
   interruptedIds.push(job.id);
  }
 }
 for(const message of state?.messages||[]){
  if(message.streaming)message.streaming=false;
 }
 return interruptedIds;
}

export function buildResumePrompt(job){
 const actions=Array.isArray(job?.executedActions)?job.executedActions:[];
 const total=Math.max(Number(job?.executedActionsTotal)||0,actions.length);
 const omitted=total>actions.length?` (+${total-actions.length} ações anteriores omitidas)`:'';
 const actionSummary=actions.length
  ?actions.map(a=>`${a.name}${a.sideEffect?' (com efeito colateral)':''}`).join(', ')+omitted
  :'';
 const lines=['[Retomada manual de execução interrompida]'];
 if(actionSummary){
  lines.push(`Ações já iniciadas ou executadas antes da interrupção: ${actionSummary}.`);
  lines.push('NÃO repita automaticamente ações já executadas. Verifique primeiro o estado atual e continue apenas o que falta.');
 }else if(job?.possibleSideEffects||job?.interruption?.possibleSideEffects){
  lines.push('A execução anterior pode ter realizado ações externas antes de ser interrompida.');
  lines.push('NÃO repita automaticamente ações já executadas. Verifique primeiro o estado atual e continue apenas o que falta.');
 }else{
  lines.push('A execução anterior foi interrompida antes de concluir. Verifique o estado atual e continue de onde parou sem duplicar trabalho.');
 }
 lines.push('',String(job?.originalText||job?.text||''));
 return lines.join('\n');
}

export function createRecovery({state,agents,persist,interrupt,restart,enqueue,timeoutMs=5000}){
 let busy=false;
 function targets(input){
  if(!input||typeof input!=='object')throw Error('Escolha um agente válido ou todos os agentes.');
  const {scope,agentId}=input;
  if(!['agent','all'].includes(scope)||scope==='agent'&&!agents.has(agentId))throw Error('Escolha um agente válido ou todos os agentes.');
  return state.jobs.filter(job=>active(job)&&(scope==='all'||job.agentId===agentId));
 }
 function preview(input){
  const jobs=targets(input);
  return {jobIds:jobs.map(job=>job.id),queued:jobs.filter(job=>job.status==='queued').length,running:jobs.filter(job=>job.status==='running').length,waiting:jobs.filter(job=>job.status==='waiting').length};
 }
 async function recover(input){
  if(busy)throw Error('Uma recuperação já está em andamento. Aguarde.');
  if(!input||typeof input!=='object')throw Error('Escolha um agente válido ou todos os agentes.');
  if(input.confirmed!==true)throw Error('Confirme o cancelamento das tarefas antes de continuar.');
  const jobs=targets(input),ids=input.jobIds;
  if(!Array.isArray(ids)||ids.length!==jobs.length||new Set(ids).size!==ids.length||jobs.some(job=>!ids.includes(job.id)))throw Error('A fila mudou. Revise as tarefas novamente antes de confirmar.');
  busy=true;
  try{
   // Mark the whole confirmed batch before awaiting: cancelling a predecessor
   // must never dispatch another task from that same batch.
   for(const job of jobs){job.cancelRequested=true;if(job.status==='queued'){job.status='interrupted';job.finishedAt=new Date().toISOString();}}
   persist();let error=null;
   if(input.scope==='all'){
    try{await restart();}catch{error='Não foi possível reconectar o executor. Verifique a conexão e tente novamente.';}
   }else{
    const deadline=Date.now()+timeoutMs;
    const stop=Promise.allSettled(jobs.filter(active).map(job=>interrupt(job)));
    let timer;await Promise.race([stop,new Promise(resolve=>{timer=setTimeout(resolve,timeoutMs);})]);clearTimeout(timer);
    while(jobs.some(active)&&Date.now()<deadline)await pause(Math.min(100,deadline-Date.now()));
   }
   persist();return {stopped:jobs.filter(job=>!active(job)).length,remaining:jobs.filter(active).length,reconnected:input.scope==='all'&&!error,error};
  }finally{busy=false;}
 }
 function resume(input){
  if(busy)throw Error('Uma recuperação já está em andamento. Aguarde.');
  if(!input||typeof input!=='object'||typeof input.jobId!=='string'||!input.jobId.trim())throw Error('Informe uma execução interrompida válida para retomar.');
  if(typeof enqueue!=='function')throw Error('Retomada indisponível neste ambiente.');
  const job=state.jobs.find(j=>j.id===input.jobId);
  if(!job)throw Error('Execução interrompida não encontrada.');
  if(job.status!=='interrupted')throw Error('Apenas execuções interrompidas podem ser retomadas.');
  if(job.cancelRequested||!job.interruption?.resumable)throw Error('Esta execução não pode ser retomada.');
  if(job.resumedByJobId)throw Error('Esta execução interrompida já foi retomada.');
  if(!agents.has(job.agentId))throw Error('Agente desconhecido.');
  const hasSideEffects=Boolean(job.possibleSideEffects||job.interruption?.possibleSideEffects);
  if(hasSideEffects&&input.confirmed!==true)throw Error('Confirme que revisou as ações já realizadas antes de retomar.');
  const nextJob=enqueue(job.agentId,buildResumePrompt(job),{
   from:job.from||'user',
   conversationId:job.conversationId||job.agentId,
   attachments:Array.isArray(job.attachmentIds)?job.attachmentIds:[],
   attachmentOwner:job.attachmentOwner||'owner',
   routineId:job.routineId||null,
   resumedFromJobId:job.id,
   originalText:job.originalText||job.text
  });
  job.resumedByJobId=nextJob.id;
  job.resumedAt=new Date().toISOString();
  persist();
  return {jobId:nextJob.id,resumedFromJobId:job.id,status:nextJob.status};
 }
 return {preview,recover,resume,get busy(){return busy;}};
}
