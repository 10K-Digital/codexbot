const active=job=>['queued','running','waiting'].includes(job.status);
const pause=ms=>new Promise(resolve=>{const timer=setTimeout(resolve,ms);timer.unref?.();});

export function createRecovery({state,agents,persist,interrupt,restart,timeoutMs=5000,restartTimeoutMs=30000,onError=null}){
 let busy=false,inFlightRestart=null;
 const waitTimeoutMs=Number.isFinite(timeoutMs)&&timeoutMs>0?timeoutMs:5000;
 const reconnectTimeoutMs=Number.isFinite(restartTimeoutMs)&&restartTimeoutMs>0?restartTimeoutMs:30000;
 const reportError=(stage,error,jobId=null)=>{if(typeof onError!=='function')return;try{onError({stage,jobId,message:String(error?.message||'Erro desconhecido.')});}catch{}};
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
  if(input?.scope==='all'&&inFlightRestart)throw Error('Uma reinicialização anterior ainda está em andamento. Aguarde.');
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
    let restartTimer;
    const pending=Promise.resolve().then(()=>restart());
    inFlightRestart=pending;
    pending.finally(()=>{if(inFlightRestart===pending)inFlightRestart=null;}).catch(()=>{});
    try{
     await Promise.race([
      pending,
      new Promise((_,reject)=>{restartTimer=setTimeout(()=>reject(Error('Tempo esgotado ao reconectar o executor.')),reconnectTimeoutMs);restartTimer.unref?.();})
     ]);
    }catch(cause){
     reportError('restart',cause);
     error='Não foi possível reconectar o executor. Verifique a conexão e tente novamente.';
    }finally{clearTimeout(restartTimer);}
   }else{
    const deadline=Date.now()+waitTimeoutMs;
    const activeJobs=jobs.filter(active);
    let failedInterrupts=0;
    const stop=Promise.allSettled(activeJobs.map(job=>Promise.resolve().then(()=>interrupt(job)).catch(cause=>{failedInterrupts++;reportError('interrupt',cause,job.id);})));
    let timer;await Promise.race([stop,new Promise(resolve=>{timer=setTimeout(resolve,waitTimeoutMs);timer.unref?.();})]);clearTimeout(timer);
    while(jobs.some(active)&&Date.now()<deadline)await pause(Math.min(100,deadline-Date.now()));
    if(failedInterrupts>0&&jobs.some(active))error='Não foi possível interromper todas as tarefas. Use a recuperação global para reiniciar o executor.';
   }
   persist();return {stopped:jobs.filter(job=>!active(job)).length,remaining:jobs.filter(active).length,reconnected:input.scope==='all'&&!error,error};
  }finally{busy=false;}
 }
 return {preview,recover,get busy(){return busy;}};
}
