const NATIVE_FEEDBACK_ROUTINE_ID='codexbot-feedback-review';
const NATIVE_FEEDBACK_ROUTINE_NAME='Revisão semanal de feedbacks';
const ACTIVE_STATUSES=new Set(['queued','running','waiting']);
const TERMINAL_STATUSES=new Set(['completed','failed','interrupted']);
const PERIOD_MS={'24h':24*60*60*1000,'7d':7*24*60*60*1000,'30d':30*24*60*60*1000};
const DEFAULT_MAX_PER_ROUTINE=40;
const DEFAULT_MAX_RUNS=400;
const MAX_ERROR_LENGTH=300;
const defaultT=(text,vars)=>vars?String(text).replace(/\{(\w+)\}/g,(_,k)=>vars[k]??''):String(text);

export function sanitizeErrorText(value){
 if(typeof value!=='string')return null;
 const trimmed=value.trim();
 if(!trimmed)return null;
 const redacted=trimmed
  .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,'[redacted]')
  .replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,'$1[redacted]@')
  .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,'$1[redacted]')
  .replace(/(["']?(?:api[_-]?key|token|secret|password|passwd|authorization|auth)["']?\s*[:=]\s*)(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[^\s&,;}\]]+)/gi,'$1[redacted]')
  .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g,'[redacted]');
 return redacted.length>MAX_ERROR_LENGTH?redacted.slice(0,MAX_ERROR_LENGTH-1)+'…':redacted;
}

export function resolveRoutineId(job){
 if(!job||typeof job!=='object')return null;
 if(typeof job.routineId==='string'&&job.routineId.trim())return job.routineId.trim();
 if(job.feedbackReview)return NATIVE_FEEDBACK_ROUTINE_ID;
 return null;
}

export function computeDurationMs(job){
 if(!job||typeof job!=='object')return null;
 const firstStart=Array.isArray(job.attempts)&&job.attempts[0]?.startedAt?job.attempts[0].startedAt:job.startedAt;
 const start=Date.parse(firstStart||'');
 if(!Number.isFinite(start))return null;
 const finish=Date.parse(job.finishedAt||'');
 if(Number.isFinite(finish))return finish>=start?finish-start:null;
 return null;
}

export function displayDurationMs(run,now=Date.now()){
 if(!run||typeof run!=='object')return null;
 if(typeof run.durationMs==='number'&&Number.isFinite(run.durationMs)&&run.durationMs>=0)return run.durationMs;
 if(ACTIVE_STATUSES.has(run.status)&&run.startedAt){
  const start=Date.parse(run.startedAt);
  if(Number.isFinite(start))return Math.max(0,now-start);
 }
 return null;
}

export function collectRoutineRuns({jobs=[],routines=[],messages=[],agents=[],messageThreads=[],maxPerRoutine=DEFAULT_MAX_PER_ROUTINE,maxRuns=DEFAULT_MAX_RUNS}={}){
 if(!Array.isArray(jobs))return [];
 const routineNames=new Map([[NATIVE_FEEDBACK_ROUTINE_ID,NATIVE_FEEDBACK_ROUTINE_NAME]]);
 if(Array.isArray(routines)){
  for(const r of routines)if(r&&typeof r.id==='string'&&r.name)routineNames.set(r.id,String(r.name));
 }
 const validConversations=new Set();
 if(Array.isArray(agents))for(const a of agents)if(a&&typeof a.id==='string')validConversations.add(a.id);
 if(Array.isArray(messageThreads))for(const th of messageThreads)if(th&&typeof th.id==='string')validConversations.add(th.id);
 const jobFirstMessage=new Map();
 if(Array.isArray(messages)){
  for(const m of messages)if(m&&typeof m.jobId==='string'&&m.id&&!m.superseded&&!jobFirstMessage.has(m.jobId))jobFirstMessage.set(m.jobId,String(m.id));
 }
 const perRoutineLimit=Number.isInteger(maxPerRoutine)&&maxPerRoutine>0?maxPerRoutine:DEFAULT_MAX_PER_ROUTINE;
 const totalLimit=Number.isInteger(maxRuns)&&maxRuns>0?maxRuns:DEFAULT_MAX_RUNS;
 const seen=new Set();
 const runs=[];
 for(const job of jobs){
  const routineId=resolveRoutineId(job);
  if(!routineId||!job.id||seen.has(job.id))continue;
  seen.add(job.id);
  const fromName=typeof job.from==='string'?job.from.replace(/^Rotina:\s*/i,'').trim():'';
  const routineName=routineNames.get(routineId)||fromName||routineId;
  const conversationId=typeof job.conversationId==='string'&&job.conversationId.trim()?job.conversationId.trim():(typeof job.agentId==='string'?job.agentId:'');
  const hasTarget=validConversations.size?validConversations.has(conversationId):Boolean(conversationId);
  const messageId=jobFirstMessage.get(job.id)||null;
  const hasConversation=Boolean(conversationId&&hasTarget&&messageId);
  const status=typeof job.status==='string'?job.status:'unknown';
  const firstStart=Array.isArray(job.attempts)&&job.attempts[0]?.startedAt?job.attempts[0].startedAt:job.startedAt;
  runs.push({
   id:String(job.id),
   routineId,
   routineName,
   agentId:typeof job.agentId==='string'?job.agentId:'',
   conversationId:hasConversation?conversationId:null,
   messageId:hasConversation?messageId:null,
   hasConversation,
   status,
   createdAt:typeof job.createdAt==='string'?job.createdAt:null,
   startedAt:typeof firstStart==='string'?firstStart:null,
   finishedAt:typeof job.finishedAt==='string'?job.finishedAt:null,
   durationMs:computeDurationMs(job),
   error:sanitizeErrorText(job.error),
   retryStop:typeof job.retryStop==='string'&&job.retryStop.trim()?job.retryStop.trim():null,
   attemptsCount:Array.isArray(job.attempts)?job.attempts.length:0
  });
 }
 runs.sort((a,b)=>{
  const ta=Date.parse(a.createdAt||'');
  const tb=Date.parse(b.createdAt||'');
  const va=Number.isFinite(ta)?ta:0;
  const vb=Number.isFinite(tb)?tb:0;
  if(vb!==va)return vb-va;
  return b.id.localeCompare(a.id);
 });
 const counts=new Map();
 const bounded=[];
 for(const run of runs){
  const n=counts.get(run.routineId)||0;
  if(n>=perRoutineLimit)continue;
  counts.set(run.routineId,n+1);
  bounded.push(run);
  if(bounded.length>=totalLimit)break;
 }
 return bounded;
}

export function filterRoutineRuns(runs=[],{routineId='all',agentId='all',status='all',period='all',now=Date.now()}={}){
 if(!Array.isArray(runs))return [];
 const windowMs=PERIOD_MS[period]||null;
 return runs.filter(run=>{
  if(!run||typeof run!=='object')return false;
  if(routineId&&routineId!=='all'&&run.routineId!==routineId)return false;
  if(agentId&&agentId!=='all'&&run.agentId!==agentId)return false;
  if(status&&status!=='all'){
   if(status==='active'){if(!ACTIVE_STATUSES.has(run.status))return false;}
   else if(run.status!==status)return false;
  }
  if(windowMs){
   const ts=Date.parse(run.createdAt||run.startedAt||'');
   if(!Number.isFinite(ts)||ts>now||now-ts>windowMs)return false;
  }
  return true;
 });
}

export function summarizeRoutineRuns(runs=[]){
 if(!Array.isArray(runs)||!runs.length){
  return {total:0,completed:0,failed:0,interrupted:0,active:0,terminal:0,successRate:null,consecutiveFailures:0,avgDurationMs:null,lastRun:null};
 }
 const sorted=runs.slice().sort((a,b)=>{
  const ta=Date.parse(a?.createdAt||'');
  const tb=Date.parse(b?.createdAt||'');
  return (Number.isFinite(tb)?tb:0)-(Number.isFinite(ta)?ta:0);
 });
 let completed=0,failed=0,interrupted=0,active=0,durationSum=0,durationCount=0;
 const byRoutine=new Map();
 for(const run of sorted){
  if(run.status==='completed')completed++;
  else if(run.status==='failed')failed++;
  else if(run.status==='interrupted')interrupted++;
  else if(ACTIVE_STATUSES.has(run.status))active++;
  if(TERMINAL_STATUSES.has(run.status)&&typeof run.durationMs==='number'&&Number.isFinite(run.durationMs)&&run.durationMs>=0){
   durationSum+=run.durationMs;
   durationCount++;
  }
  const key=run.routineId||'default';
  if(!byRoutine.has(key))byRoutine.set(key,[]);
  byRoutine.get(key).push(run);
 }
 let consecutiveFailures=0;
 for(const group of byRoutine.values()){
  let streak=0;
  for(const run of group){
   if(ACTIVE_STATUSES.has(run.status))continue;
   if(run.status==='failed')streak++;
   else break;
  }
  if(streak>consecutiveFailures)consecutiveFailures=streak;
 }
 const terminal=completed+failed+interrupted;
 return {
  total:sorted.length,
  completed,
  failed,
  interrupted,
  active,
  terminal,
  successRate:terminal>0?Math.round((completed/terminal)*100):null,
  consecutiveFailures,
  avgDurationMs:durationCount>0?Math.round(durationSum/durationCount):null,
  lastRun:sorted[0]||null
 };
}

export function formatDuration(ms){
 if(typeof ms!=='number'||!Number.isFinite(ms)||ms<0)return '—';
 if(ms<1000)return '< 1s';
 const totalSeconds=Math.round(ms/1000);
 if(totalSeconds<60)return totalSeconds+'s';
 const totalMinutes=Math.floor(totalSeconds/60);
 const seconds=totalSeconds%60;
 if(totalMinutes<60)return seconds?`${totalMinutes}m ${seconds}s`:`${totalMinutes}m`;
 const hours=Math.floor(totalMinutes/60);
 const minutes=totalMinutes%60;
 return minutes?`${hours}h ${minutes}m`:`${hours}h`;
}

export function statusLabel(status,t=defaultT){
 return ({
  queued:t('Na fila'),
  running:t('Em execução'),
  waiting:t('Aguardando revisão'),
  completed:t('Concluída'),
  failed:t('Falhou'),
  interrupted:t('Interrompida')
 })[status]||status;
}

export function statusTone(status){
 if(status==='completed')return 'ok';
 if(status==='failed')return 'danger';
 if(status==='interrupted')return 'warn';
 if(ACTIVE_STATUSES.has(status))return 'active';
 return '';
}

function formatRunDate(iso,locale){
 if(!iso)return '—';
 const d=new Date(iso);
 return Number.isFinite(d.getTime())?d.toLocaleString(locale||'pt-BR'):'—';
}

export function renderRoutineSummaryStrip(runs,{el,t=defaultT,now=Date.now()}={}){
 const summary=summarizeRoutineRuns(runs);
 const strip=el('div',{class:'routine-history-strip'});
 if(!summary.total){
  strip.append(el('span',{class:'muted'},t('Sem execuções registradas')));
  return strip;
 }
 const last=summary.lastRun;
 if(last){
  strip.append(el('span',{class:'badge routine-status '+statusTone(last.status)},statusLabel(last.status,t)));
  const lastMs=displayDurationMs(last,now);
  if(lastMs!==null)strip.append(el('span',{class:'routine-metric'},t('Última duração: {duration}',{duration:formatDuration(lastMs)})));
 }
 if(summary.successRate!==null)strip.append(el('span',{class:'routine-metric'},t('Sucesso: {rate}%',{rate:summary.successRate})));
 if(summary.consecutiveFailures>0){
  strip.append(el('span',{class:'badge routine-status danger'},t('{count} falhas consecutivas',{count:summary.consecutiveFailures})));
 }
 return strip;
}

export function renderRoutineHistoryPanel({
 runs=[],
 agents=[],
 filters={scope:'agent',status:'all',period:'all'},
 routineId='all',
 agentId='all',
 showScopeFilter=true,
 onFilterChange=()=>{},
 onOpenConversation=()=>{},
 el,
 button,
 t=defaultT,
 locale='pt-BR',
 now=Date.now()
}={}){
 const agentNames=new Map((agents||[]).map(a=>[a.id,a.name]));
 const effectiveAgentId=routineId!=='all'?'all':(filters.scope==='all'?'all':agentId);
 const scoped=filterRoutineRuns(runs,{routineId,agentId:effectiveAgentId,status:'all',period:filters.period||'all',now});
 const summary=summarizeRoutineRuns(scoped);
 const filtered=filterRoutineRuns(scoped,{status:filters.status||'all',now});

 const wrap=el('div',{class:'routine-history-panel'});
 const kpis=el('div',{class:'routine-history-kpis'});
 const makeKpi=(label,value,cls='')=>{
  const card=el('div',{class:'routine-kpi'+(cls?' '+cls:'')});
  card.append(el('span',{class:'muted'},label),el('strong',{},value));
  return card;
 };
 kpis.append(
  makeKpi(t('Execuções'),String(summary.total)),
  makeKpi(t('Taxa de sucesso'),summary.successRate===null?'—':summary.successRate+'%'),
  makeKpi(t('Falhas consecutivas'),String(summary.consecutiveFailures),summary.consecutiveFailures>0?'alert':''),
  makeKpi(t('Duração média'),formatDuration(summary.avgDurationMs))
 );
 wrap.append(kpis);

 const controls=el('div',{class:'routine-history-filters'});
 const makeFilter=(label,select)=>{
  const field=el('label',{class:'routine-filter-field'});
  field.append(el('span',{class:'muted'},label),select);
  return field;
 };
 if(showScopeFilter&&routineId==='all'){
  const scopeSelect=el('select',{'aria-label':t('Escopo do histórico')});
  for(const [val,label] of [['agent',t('Este agente')],['all',t('Todas as rotinas')]]){
   const opt=el('option',{value:val},label);
   if((filters.scope||'agent')===val)opt.selected=true;
   scopeSelect.append(opt);
  }
  scopeSelect.onchange=()=>onFilterChange({...filters,scope:scopeSelect.value});
  controls.append(makeFilter(t('Escopo'),scopeSelect));
 }

 const statusSelect=el('select',{'aria-label':t('Filtrar por status')});
 for(const [val,label] of [['all',t('Todos os status')],['completed',t('Concluída')],['failed',t('Falhou')],['interrupted',t('Interrompida')],['active',t('Em andamento')]]){
  const opt=el('option',{value:val},label);
  if((filters.status||'all')===val)opt.selected=true;
  statusSelect.append(opt);
 }
 statusSelect.onchange=()=>onFilterChange({...filters,status:statusSelect.value});
 controls.append(makeFilter(t('Status'),statusSelect));

 const periodSelect=el('select',{'aria-label':t('Filtrar por período')});
 for(const [val,label] of [['all',t('Todo o período')],['24h',t('Últimas 24h')],['7d',t('Últimos 7 dias')],['30d',t('Últimos 30 dias')]]){
  const opt=el('option',{value:val},label);
  if((filters.period||'all')===val)opt.selected=true;
  periodSelect.append(opt);
 }
 periodSelect.onchange=()=>onFilterChange({...filters,period:periodSelect.value});
 controls.append(makeFilter(t('Período'),periodSelect));

 wrap.append(controls);

 if(!filtered.length){
  wrap.append(el('p',{class:'empty'},t('Nenhuma execução encontrada para os filtros selecionados.')));
  return wrap;
 }

 const list=el('div',{class:'routine-history-list'});
 for(const run of filtered.slice(0,50)){
  const item=el('div',{class:'routine-run-row'});
  const top=el('div',{class:'routine-run-top'});
  top.append(el('strong',{},run.routineName),el('span',{class:'badge routine-status '+statusTone(run.status)},statusLabel(run.status,t)));
  item.append(top);

  const metaParts=[formatRunDate(run.createdAt,locale),t('Duração: {duration}',{duration:formatDuration(displayDurationMs(run,now))})];
  if(routineId==='all'&&filters.scope==='all'&&run.agentId)metaParts.unshift(agentNames.get(run.agentId)||run.agentId);
  if(run.attemptsCount>1)metaParts.push(t('{count} tentativas',{count:run.attemptsCount}));
  item.append(el('div',{class:'routine-run-meta muted'},metaParts.join(' · ')));

  if(run.error){
   const details=el('details',{class:'routine-run-error'});
   details.append(el('summary',{},t('Ver detalhe do erro')),el('pre',{},run.error));
   item.append(details);
  }

  if(run.hasConversation&&run.conversationId){
   const actions=el('div',{class:'routine-run-actions'});
   actions.append(button(t('Abrir conversa'),()=>onOpenConversation(run.conversationId,run)));
   item.append(actions);
  }
  list.append(item);
 }
 wrap.append(list);
 if(filtered.length>50)wrap.append(el('p',{class:'muted'},t('Exibindo as 50 execuções mais recentes entre {total} retidas (até 40 por rotina / 400 no total).',{total:filtered.length})));
 return wrap;
}
