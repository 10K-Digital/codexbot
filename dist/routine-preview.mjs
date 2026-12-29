import {describeRoutine,readNumberInput,routineSchedule,validateRoutinePrompt,validateRoutineSchedule} from './schedule.mjs';
import {detectedTimezone,localToInstant,validTimezone} from './timezone.mjs';

export const DEFAULT_PREVIEW_TIMEZONE='America/Sao_Paulo';

export function createApiPreviewClient(apiFn){
 return {
  previewSchedule:opts=>apiFn('routines/preview',opts),
  previewChange:(candidate,opts)=>apiFn('routines/preview/change',{candidate,...opts}),
  previewOutage:opts=>apiFn('routines/preview/outage',opts)
 };
}

function defaultHttpClient(fetchImpl=globalThis.fetch){
 async function post(path,payload){
  if(typeof fetchImpl!=='function'){
   const err=Error('Cliente HTTP indisponível.');
   err.code='NO_FETCH';
   throw err;
  }
  const res=await fetchImpl(path,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify(payload)
  });
  let data=null;
  try{data=await res.json();}catch{}
  if(!res.ok){
   const err=Error(data?.error||`HTTP ${res.status}`);
   err.status=res.status;
   throw err;
  }
  return data;
 }
 return {
  previewSchedule:opts=>post('/api/routines/preview',opts),
  previewChange:(candidate,opts)=>post('/api/routines/preview/change',{candidate,...opts}),
  previewOutage:opts=>post('/api/routines/preview/outage',opts)
 };
}

function localDiagnosticFallback(candidate,timezone,t){
 const errors=[];
 const warnings=[];
 try{validTimezone(timezone||DEFAULT_PREVIEW_TIMEZONE);}
 catch(e){
  errors.push({
   code:'INVALID_TIMEZONE',
   title:t('Fuso horário inválido'),
   explanation:t('O fuso horário informado não é reconhecido pelo padrão IANA.'),
   suggestion:t('Use um fuso válido como America/Sao_Paulo.'),
   rawMessage:e.message
  });
 }
 if(candidate?.schedule){
  try{
   validateRoutineSchedule(candidate.schedule,{futureOnce:false});
  }catch(e){
   errors.push({
    code:candidate.schedule.kind==='once'?'INVALID_ONCE_DATE':'INVALID_SCHEDULE',
    title:t('Agendamento inválido'),
    explanation:t(e.message),
    suggestion:t('Revise os dias, horários ou data configurados.'),
    rawMessage:e.message
   });
  }
 }
 try{
  validateRoutinePrompt(candidate?.prompt);
 }catch(e){
  errors.push({
   code:'EMPTY_PROMPT',
   title:t('Instruções vazias'),
   explanation:t(e.message),
   suggestion:t('Descreva o que o agente deve fazer.'),
   rawMessage:e.message
  });
 }
 return {
  readOnly:true,
  offlineFallback:true,
  displayTimezone:timezone||DEFAULT_PREVIEW_TIMEZONE,
  summaryText:errors.length?t('Corrija os erros abaixo antes de salvar.'):describeRoutine(candidate,t),
  validation:{
   valid:errors.length===0,
   errorCount:errors.length,
   warningCount:warnings.length,
   errors,
   warnings
  },
  upcomingRuns:[],
  candidateConflicts:[],
  diff:{beforeCount:0,afterCount:0,unchangedCount:0,added:[],removed:[],shifted:[],newConflictCount:0,resolvedConflictCount:0,newConflicts:[],resolvedConflicts:[]}
 };
}

function renderValidationCards(container,validation,{el,t}){
 if(!validation)return;
 const errors=validation.errors||[];
 const warnings=validation.warnings||[];
 if(!errors.length&&!warnings.length)return;
 const list=el('div',{class:'preview-issues'});
 for(const item of errors){
  const card=el('div',{class:'preview-issue preview-issue-error',role:'alert'});
  card.append(
   el('strong',{},item.title||t('Erro de configuração')),
   el('p',{},item.explanation||item.rawMessage||''),
   item.suggestion?el('p',{class:'muted'},t('Como corrigir: ')+item.suggestion):''
  );
  list.append(card);
 }
 for(const item of warnings){
  const card=el('div',{class:'preview-issue preview-issue-warning'});
  card.append(
   el('strong',{},item.title||t('Aviso')),
   el('p',{},item.explanation||item.rawMessage||''),
   item.suggestion?el('p',{class:'muted'},t('Sugestão: ')+item.suggestion):''
  );
  list.append(card);
 }
 container.append(list);
}

function renderUpcomingRuns(container,runs,displayTimezone,{el,t,limit=12,totalCount=null}){
 const sec=el('div',{class:'preview-section'});
 sec.append(el('h4',{},t('Próximas execuções ({zone})',{zone:displayTimezone})));
 if(!runs||!runs.length){
  sec.append(el('p',{class:'muted'},t('Nenhuma execução prevista nesta janela.')));
  container.append(sec);
  return;
 }
 const ul=el('ul',{class:'preview-runs'});
 for(const run of runs.slice(0,limit)){
  const li=el('li',{class:'preview-run-item'});
  const timeText=run.displayFormatted||run.at;
  const tzNote=run.routineTimezone&&run.routineTimezone!==displayTimezone
   ?` (${run.routineTimezone})`
   :'';
  li.append(
   el('span',{class:'preview-run-time'},timeText),
   el('span',{class:'preview-run-name'},`${run.routineName||run.routineId}${tzNote}`)
  );
  ul.append(li);
 }
 const effectiveTotal=Number.isFinite(totalCount)&&totalCount>runs.length?totalCount:runs.length;
 if(effectiveTotal>limit){
  sec.append(ul,el('p',{class:'muted'},t('+{count} execuções adicionais na janela.',{count:effectiveTotal-limit})));
 }else{
  sec.append(ul);
 }
 container.append(sec);
}

function renderOverlaps(container,overlaps,{el,t}){
 const sec=el('div',{class:'preview-section'});
 sec.append(el('h4',{},t('Sobreposições e conflitos entre rotinas')));
 if(!overlaps||!overlaps.hasConflicts){
  sec.append(el('p',{class:'muted'},t('Nenhum conflito de horário detectado na janela.')));
  container.append(sec);
  return;
 }
 const meta=el('p',{class:'preview-meta'});
 meta.textContent=t('Colisões exatas: {exact} · Rajadas: {bursts} · Pico simultâneo: {peak}',{
  exact:overlaps.exactCollisionCount||0,
  bursts:overlaps.burstWindowCount||0,
  peak:overlaps.concurrencyPeak?.count||0
 });
 sec.append(meta);

 const list=el('div',{class:'preview-conflicts'});
 for(const col of (overlaps.exactCollisions||[]).slice(0,8)){
  const card=el('div',{class:'preview-conflict-card'+(col.sameAgent?' same-agent':'')});
  const names=(col.routines||[]).map(r=>r.routineName||r.routineId).join(', ');
  card.append(
   el('strong',{},`${col.formattedAt||col.at} · ${col.count} rotinas`),
   el('p',{},names),
   col.sameAgent?el('span',{class:'badge'},t('Mesmo agente')):''
  );
  list.append(card);
 }
 for(const burst of (overlaps.burstWindows||[]).slice(0,5)){
  const card=el('div',{class:'preview-conflict-card preview-burst-card'});
  const names=(burst.routines||[]).map(r=>r.routineName||r.routineId).join(', ');
  card.append(
   el('strong',{},t('Rajada ({count} execuções em {mins} min)',{count:burst.count,mins:burst.windowMinutes})),
   el('p',{class:'muted'},`${burst.formattedStart||burst.start} → ${burst.formattedEnd||burst.end}`),
   el('p',{},names)
  );
  list.append(card);
 }
 sec.append(list);
 container.append(sec);
}

function renderDiff(container,diff,{el,t}){
 if(!diff)return;
 const sec=el('div',{class:'preview-section'});
 sec.append(el('h4',{},t('Mudanças de horário (antes vs. depois)')));
 const summary=el('p',{class:'preview-diff-summary'});
 summary.textContent=t('Antes: {before} · Depois: {after} · Adicionadas: {added} · Removidas: {removed} · Novos conflitos: {newC} · Resolvidos: {resC}',{
  before:diff.beforeCount||0,
  after:diff.afterCount||0,
  added:(diff.added||[]).length,
  removed:(diff.removed||[]).length,
  newC:diff.newConflictCount||0,
  resC:diff.resolvedConflictCount||0
 });
 sec.append(summary);

 if(diff.shifted&&diff.shifted.length){
  const ul=el('ul',{class:'preview-diff-list'});
  for(const s of diff.shifted.slice(0,6)){
   const sign=s.deltaMinutes>0?'+':'';
   ul.append(el('li',{},`${s.fromFormatted} → ${s.toFormatted} (${sign}${s.deltaMinutes} min)`));
  }
  sec.append(ul);
 }
 container.append(sec);
}

function renderOutageResult(container,outage,{el,t}){
 container.replaceChildren();
 if(!outage)return;
 if(outage.truncated||outage.summary?.truncated){
  container.append(el('p',{class:'muted'},t('Simulação de indisponibilidade truncada pelo limite máximo de eventos; slots perdidos posteriores podem não aparecer.')));
 }
 const summary=el('p',{class:'preview-meta'});
 summary.textContent=t('Janela: {start} → {end} · Recorrentes perdidas: {missed} · Únicas recuperadas: {catchUp} · Recorrentes no retorno: {immediate} · Adiadas por fila ocupada: {busy}',{
  start:outage.outage?.formattedStart||outage.outage?.start||'',
  end:outage.outage?.formattedEnd||outage.outage?.end||'',
  missed:outage.summary?.missedRecurringCount||0,
  catchUp:outage.summary?.catchUpOnceCount??outage.summary?.recoveryDispatchCount??0,
  immediate:outage.summary?.immediateAtRecoveryCount||0,
  busy:outage.summary?.skippedBusyCount||0
 });
 container.append(summary);

 if(outage.missedRecurring?.length){
  const ul=el('ul',{class:'preview-runs'});
  for(const m of outage.missedRecurring.slice(0,8)){
   ul.append(el('li',{class:'preview-run-item'},`${m.formattedAt||m.at} · ${m.routineName||m.routineId} (${t('não recuperada')})`));
  }
  container.append(el('strong',{},t('Execuções recorrentes perdidas')),ul);
 }
 const onceRecoveries=(outage.recoveryDispatches||[]).filter(r=>r.policy!=='matches_recovery_tick');
 const immediateRecoveries=(outage.recoveryDispatches||[]).filter(r=>r.policy==='matches_recovery_tick');
 if(onceRecoveries.length){
  const ul=el('ul',{class:'preview-runs'});
  for(const r of onceRecoveries.slice(0,8)){
   ul.append(el('li',{class:'preview-run-item'},`${r.formattedScheduledAt||r.scheduledAt} → ${r.formattedDispatchedAt||r.dispatchedAt} · ${r.routineName||r.routineId}`));
  }
  container.append(el('strong',{},t('Agendamentos únicos disparados na volta')),ul);
 }
 if(immediateRecoveries.length){
  const ul=el('ul',{class:'preview-runs'});
  for(const r of immediateRecoveries.slice(0,8)){
   ul.append(el('li',{class:'preview-run-item'},`${r.formattedDispatchedAt||r.dispatchedAt} · ${r.routineName||r.routineId}`));
  }
  container.append(el('strong',{},t('Recorrentes coincidentes com o retorno')),ul);
 }
 if(outage.skippedBusy?.length){
  const ul=el('ul',{class:'preview-runs'});
  for(const b of outage.skippedBusy.slice(0,8)){
   ul.append(el('li',{class:'preview-run-item'},`${b.formattedAt||b.at} · ${b.routineName||b.routineId} (${t('agente ocupado')})`));
  }
  container.append(el('strong',{},t('Adiadas por rotina já em andamento')),ul);
 }
}

/**
 * Full read-only Routine Schedule & Conflicts Preview panel (for the Routines tab dialog).
 */
export function createRoutinePreviewPanel({
 routines=[],
 jobs=[],
 timezone=DEFAULT_PREVIEW_TIMEZONE,
 agentId=null,
 el,
 button,
 t=s=>s,
 client=defaultHttpClient()
}){
 const displayTz=timezone||DEFAULT_PREVIEW_TIMEZONE;
 const root=el('div',{class:'routine-preview'});
 root.append(
  el('p',{class:'preview-readonly-badge'},t('Somente leitura · não inicia rotinas, não salva alterações, não envia mensagens nem usa APIs pagas.'))
 );

 const controls=el('div',{class:'preview-controls'});
 const scopeSelect=el('select',{'aria-label':t('Escopo')});
 scopeSelect.append(
  el('option',{value:'all'},t('Todas as rotinas')),
  ...(agentId?[el('option',{value:'agent'},t('Somente este agente'))]:[])
 );
 const hoursSelect=el('select',{'aria-label':t('Janela de prévia')});
 for(const [val,label] of [['24','24 horas'],['72','3 dias (72h)'],['168','7 dias (168h)']]){
  hoursSelect.append(el('option',{value:val},t(label)));
 }
 hoursSelect.value='72';
 controls.append(scopeSelect,hoursSelect);
 root.append(controls);

 const body=el('div',{class:'preview-body'});
 const outageBox=el('div',{class:'preview-section preview-outage'});
 outageBox.append(el('h4',{},t('Simulação de recuperação após indisponibilidade')));
 const outageActions=el('div',{class:'actions'});
 const outageOutput=el('div',{class:'preview-outage-output'});

 let outageSeq=0;
 async function runOutage(durationHours){
  const token=++outageSeq;
  outageOutput.replaceChildren(el('p',{class:'muted'},t('Simulando indisponibilidade...')));
  try{
   const result=await client.previewOutage({
    durationHours,
    timezone:displayTz,
    agentId:scopeSelect.value==='agent'?agentId:null
   });
   if(token!==outageSeq)return;
   renderOutageResult(outageOutput,result,{el,t});
  }catch(e){
   if(token!==outageSeq)return;
   outageOutput.replaceChildren(el('p',{class:'form-error',role:'alert'},t('Prévia de indisponibilidade indisponível: {msg}',{msg:e.message})));
  }
 }

 for(const h of [2,6,24]){
  outageActions.append(button(t('Simular {h}h offline',{h}),()=>runOutage(h)));
 }
 outageBox.append(outageActions,outageOutput);

 async function refresh(){
  body.replaceChildren(el('p',{class:'muted'},t('Calculando prévia...')));
  try{
   const report=await client.previewSchedule({
    hours:Number(hoursSelect.value)||72,
    timezone:displayTz,
    agentId:scopeSelect.value==='agent'?agentId:null
   });
   body.replaceChildren();
   if(report.summary?.truncated){
    body.append(el('p',{class:'muted'},t('Prévia truncada pelo limite máximo de eventos; conflitos posteriores podem não aparecer.')));
   }
   renderValidationCards(body,report.validation,{el,t});
   renderUpcomingRuns(body,report.upcomingRuns,report.displayTimezone||displayTz,{el,t,totalCount:report.summary?.totalRuns});
   renderOverlaps(body,report.overlaps,{el,t});
  }catch(e){
   body.replaceChildren(el('p',{class:'form-error',role:'alert'},t('Não foi possível calcular a prévia completa: {msg}',{msg:e.message})));
  }
 }

 scopeSelect.onchange=()=>{
  outageSeq++;
  outageOutput.replaceChildren();
  refresh();
 };
 hoursSelect.onchange=()=>refresh();
 root.append(body,outageBox);
 const ready=refresh();
 root._ready=ready;
 root._refresh=refresh;
 root._runOutage=runOutage;
 return root;
}

/**
 * Read candidate schedule draft from the existing routineEditor DOM without modifying routine-editor.mjs.
 */
export function readDraftFromEditor(editorEl,baseRoutine,timezone,{scheduleChanged=true}={}){
 const effectiveTz=scheduleChanged
  ?(timezone||baseRoutine?.timezone||detectedTimezone()||DEFAULT_PREVIEW_TIMEZONE)
  :(baseRoutine?.timezone||timezone||detectedTimezone()||DEFAULT_PREVIEW_TIMEZONE);
 const promptEl=editorEl.querySelector('textarea');
 const selectEl=editorEl.querySelector('select');
 const kind=selectEl?.value||routineSchedule(baseRoutine)?.kind||'weekly';
 const candidate={
  ...baseRoutine,
  prompt:promptEl?promptEl.value:baseRoutine?.prompt,
  timezone:effectiveTz,
  enabled:baseRoutine?.enabled!==undefined?Boolean(baseRoutine.enabled):true
 };
 if(!scheduleChanged)return candidate;
 delete candidate.cron;
 try{
  if(kind==='once'){
   const dtInput=editorEl.querySelector('input[type="datetime-local"]');
   candidate.schedule={kind:'once',at:localToInstant(dtInput?.value||'',effectiveTz)};
  }else{
   const numbers=[...editorEl.querySelectorAll('input[type="number"]')];
   const fieldsets=[...editorEl.querySelectorAll('fieldset')];
   const minuteInput=numbers[numbers.length-1];
   const minute=minuteInput?readNumberInput(minuteInput):0;
   if(kind==='monthly'){
    const dayInput=numbers[0];
    const hourChecks=fieldsets[0]?[...fieldsets[0].querySelectorAll('input[type="checkbox"]')]:[];
    candidate.schedule={
     kind:'monthly',
     day:dayInput?readNumberInput(dayInput):1,
     hours:hourChecks.flatMap((x,i)=>x.checked?[i]:[]),
     minute
    };
   }else if(kind==='interval'){
    const dayChecks=fieldsets[0]?[...fieldsets[0].querySelectorAll('input[type="checkbox"]')]:[];
    candidate.schedule={
     kind:'interval',
     days:dayChecks.flatMap((x,i)=>x.checked?[i]:[]),
     every:numbers[0]?readNumberInput(numbers[0]):2,
     start:numbers[1]?readNumberInput(numbers[1]):8,
     end:numbers[2]?readNumberInput(numbers[2]):20,
     minute
    };
   }else{
    const dayChecks=fieldsets[0]?[...fieldsets[0].querySelectorAll('input[type="checkbox"]')]:[];
    const hourChecks=fieldsets[1]?[...fieldsets[1].querySelectorAll('input[type="checkbox"]')]:[];
    candidate.schedule={
     kind:'weekly',
     days:dayChecks.flatMap((x,i)=>x.checked?[i]:[]),
     hours:hourChecks.flatMap((x,i)=>x.checked?[i]:[]),
     minute
    };
   }
  }
 }catch(e){
  candidate._draftError=e.message;
 }
 return candidate;
}

/**
 * Attach a live, strictly read-only preview section to an existing routineEditor DOM node.
 */
export function attachRoutineEditorPreview(editorEl,{
 routine,
 timezone=DEFAULT_PREVIEW_TIMEZONE,
 el,
 t=s=>s,
 client=defaultHttpClient(),
 debounceMs=180
}){
 const displayTz=timezone||DEFAULT_PREVIEW_TIMEZONE;
 const panel=el('div',{class:'routine-preview routine-editor-preview'});
 panel.append(
  el('h3',{},t('Prévia de agendamentos e conflitos')),
  el('p',{class:'preview-readonly-badge'},t('Somente leitura · nenhuma alteração é salva ou executada nesta prévia.'))
 );
 const output=el('div',{class:'preview-body'});
 panel.append(output);

 let seq=0;
 let timer=null;
 let scheduleChanged=false;
 async function update(forceScheduleChanged){
  const token=++seq;
  const changed=forceScheduleChanged!==undefined?forceScheduleChanged:scheduleChanged;
  const candidate=readDraftFromEditor(editorEl,routine,displayTz,{scheduleChanged:changed});
  if(candidate._draftError){
   output.replaceChildren();
   renderValidationCards(output,{
    errors:[{
     code:'INVALID_SCHEDULE',
     title:t('Erro na configuração do horário'),
     explanation:t(candidate._draftError),
     suggestion:t('Ajuste os campos acima para visualizar as próximas execuções.')
    }],
    warnings:[]
   },{el,t});
   return;
  }
  let report;
  try{
   report=await client.previewChange(candidate,{
    hours:72,
    timezone:displayTz
   });
  }catch{
   report=localDiagnosticFallback(candidate,displayTz,t);
  }
  if(token!==seq)return;
  output.replaceChildren();
  if(report.offlineFallback&&report.summaryText){
   output.append(el('p',{class:'muted'},report.summaryText));
  }
  if(report.truncated){
   output.append(el('p',{class:'muted'},t('Prévia truncada pelo limite máximo de eventos; conflitos posteriores podem não aparecer.')));
  }
  renderValidationCards(output,report.validation,{el,t});
  if(!report.offlineFallback){
   renderDiff(output,report.diff,{el,t});
   renderUpcomingRuns(output,report.upcomingRuns,report.displayTimezone||displayTz,{
    el,
    t,
    limit:6,
    totalCount:report.totalUpcomingRuns??report.diff?.afterCount
   });
   const candidateBursts=Array.isArray(report.candidateBurstWindows)
    ?report.candidateBurstWindows
    :(report.overlaps?.burstWindows||[]).filter(b=>(b.routines||[]).some(r=>r.routineId===report.routineId));
   const candidateBurstCount=Number.isFinite(report.candidateBurstWindowCount)
    ?report.candidateBurstWindowCount
    :candidateBursts.length;
   renderOverlaps(output,{
    hasConflicts:(report.candidateConflicts||[]).length>0||candidateBurstCount>0,
    exactCollisionCount:(report.candidateConflicts||[]).length,
    burstWindowCount:candidateBurstCount,
    concurrencyPeak:report.overlaps?.concurrencyPeak||{count:0},
    exactCollisions:report.candidateConflicts||[],
    burstWindows:candidateBursts
   },{el,t});
  }
 }

 const onChange=ev=>{
  const target=ev?.target;
  if(!target||target.tagName!=='TEXTAREA'){
   scheduleChanged=true;
  }
  if(timer)clearTimeout(timer);
  if(debounceMs>0){
   timer=setTimeout(()=>{timer=null;void update();},debounceMs);
  }else{
   void update();
  }
 };
 if(typeof editorEl.addEventListener==='function'){
  editorEl.addEventListener('input',onChange);
  editorEl.addEventListener('change',onChange);
 }
 editorEl.append(panel);
 const ready=update(false);
 panel._ready=ready;
 panel._update=update;
 return panel;
}
