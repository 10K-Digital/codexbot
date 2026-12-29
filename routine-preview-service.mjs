import {
 analyzeSchedule,
 parseExportPayload,
 simulateOutageRecovery,
 simulateSchedule,
 validateRoutines
} from './routine-simulator.mjs';
import {validTimezone} from './dist/timezone.mjs';
import {validateRoutinePrompt} from './dist/schedule.mjs';

export const DEFAULT_PREVIEW_TIMEZONE='America/Sao_Paulo';
const DEFAULT_HOURS=72;
const MAX_PREVIEW_HOURS=24*31;
const DEFAULT_MAX_EVENTS=250;
const MAX_ALLOWED_EVENTS=5000;
const DEFAULT_MAX_BODY_BYTES=256*1024;
const HOUR_MS=3_600_000;
const MINUTE_MS=60_000;

const ISSUE_EXPLANATIONS={
 INVALID_ENTRY:{
  title:'Estrutura de rotina inválida',
  explanation:'O registro da rotina não é um objeto válido.',
  suggestion:'Verifique se o item contém id, name e uma configuração de agendamento.'
 },
 INVALID_ROUTINE:{
  title:'Estrutura de rotina inválida',
  explanation:'O registro da rotina não é um objeto válido.',
  suggestion:'Verifique se o item contém id, name e uma configuração de agendamento.'
 },
 MISSING_ID:{
  title:'Rotina sem identificador',
  explanation:'Cada rotina precisa de um identificador único para rastrear execuções e conflitos.',
  suggestion:'Defina um campo "id" não vazio.'
 },
 DUPLICATE_ID:{
  title:'Identificador duplicado',
  explanation:'Duas ou mais rotinas compartilham o mesmo id, o que pode causar sobrescrita de estado.',
  suggestion:'Use um id exclusivo para cada rotina.'
 },
 INVALID_TIMEZONE:{
  title:'Fuso horário inválido',
  explanation:'O fuso horário informado não é reconhecido pelo padrão IANA.',
  suggestion:'Use um identificador IANA válido, como America/Sao_Paulo ou UTC.'
 },
 MISSING_TIMEZONE:{
  title:'Fuso horário implícito (legado)',
  explanation:'A rotina não define fuso horário próprio e usará America/Sao_Paulo por compatibilidade.',
  suggestion:'Defina explicitamente o fuso horário ao editar a rotina.'
 },
 INVALID_SCHEDULE:{
  title:'Agendamento inválido',
  explanation:'Os parâmetros do agendamento não formam uma regra válida.',
  suggestion:'Revise dias da semana, horários, minuto ou dia do mês selecionados.'
 },
 INVALID_ONCE_DATE:{
  title:'Data única inválida',
  explanation:'A data e horário configurados para o disparo único não puderam ser interpretados.',
  suggestion:'Informe uma data e horário completos no formato válido.'
 },
 PAST_ONCE_SCHEDULE:{
  title:'Data única no passado',
  explanation:'Um agendamento único no passado disparará imediatamente na próxima oportunidade ou não terá efeito se já foi executado.',
  suggestion:'Escolha uma data futura para agendar o próximo disparo.'
 },
 PAST_ONCE_DATE:{
  title:'Data única no passado',
  explanation:'Um agendamento único no passado disparará imediatamente na próxima oportunidade ou não terá efeito se já foi executado.',
  suggestion:'Escolha uma data futura para agendar o próximo disparo.'
 },
 INVALID_CRON:{
  title:'Expressão cron inválida',
  explanation:'A expressão cron não possui 5 campos válidos (minuto, hora, dia do mês, mês, dia da semana).',
  suggestion:'Use 5 campos separados por espaço, por exemplo: "0 9 * * 1-5".'
 },
 IMPOSSIBLE_CALENDAR_DATE:{
  title:'Data impossível no calendário',
  explanation:'A combinação de dia do mês e mês configurada nunca existe no calendário (por exemplo, 30 de fevereiro).',
  suggestion:'Ajuste o dia do mês para um valor existente nos meses escolhidos.'
 },
 IMPOSSIBLE_CALENDAR_CRON:{
  title:'Data impossível no calendário',
  explanation:'A combinação de dia do mês e mês configurada nunca existe no calendário (por exemplo, 30 de fevereiro).',
  suggestion:'Ajuste o dia do mês para um valor existente nos meses escolhidos.'
 },
 MISSING_SCHEDULE:{
  title:'Rotina sem agendamento',
  explanation:'A rotina não possui nem objeto "schedule" nem expressão "cron".',
  suggestion:'Selecione uma frequência (única, semanal, intervalo ou mensal).'
 },
 EMPTY_PROMPT:{
  title:'Instruções vazias',
  explanation:'A rotina está sem instruções (prompt) para o agente executar.',
  suggestion:'Escreva o objetivo e o resultado esperado da rotina antes de ativá-la.'
 },
 EXCESSIVE_FREQUENCY:{
  title:'Frequência muito alta',
  explanation:'A rotina dispara com muita frequência na janela analisada, podendo sobrecarregar a fila do agente.',
  suggestion:'Aumente o intervalo entre execuções ou restrinja os horários ativos.'
 },
 ALREADY_DISPATCHED:{
  title:'Agendamento único já disparado',
  explanation:'Esta rotina única já foi executada anteriormente e não voltará a disparar sem reagendamento.',
  suggestion:'Reagende para uma nova data futura se desejar executá-la novamente.'
 },
 NEVER_FIRES:{
  title:'Nenhuma execução na janela',
  explanation:'A rotina não dispara nenhuma vez dentro do período simulado.',
  suggestion:'Aumente a janela de prévia ou confira os dias e horários configurados.'
 }
};

export function explainIssue(issue){
 if(!issue||typeof issue!=='object'){
  return {
   code:'UNKNOWN',
   severity:'warning',
   title:'Aviso de configuração',
   explanation:'Foi detectado um problema não especificado na configuração.',
   suggestion:'Revise os campos da rotina.',
   rawMessage:''
  };
 }
 const catalog=ISSUE_EXPLANATIONS[issue.code];
 const rawMessage=typeof issue.message==='string'?issue.message:'';
 return {
  code:issue.code||'UNKNOWN',
  severity:issue.severity||(issue.level==='error'?'error':'warning'),
  routineId:issue.routineId||null,
  routineName:issue.routineName||null,
  title:catalog?catalog.title:'Problema de configuração',
  explanation:catalog?catalog.explanation:(rawMessage||'Configuração inválida detectada.'),
  suggestion:catalog?catalog.suggestion:'Revise os parâmetros de agendamento desta rotina.',
  rawMessage
 };
}

export function explainValidation(validation){
 const errors=(validation?.errors||[]).map(e=>explainIssue({...e,severity:'error'}));
 const warnings=(validation?.warnings||[]).map(w=>explainIssue({...w,severity:'warning'}));
 return {
  valid:errors.length===0,
  errorCount:errors.length,
  warningCount:warnings.length,
  errors,
  warnings
 };
}

function formatInTimezone(isoOrMs,timezone){
 const date=new Date(isoOrMs);
 if(!Number.isFinite(date.getTime()))return '';
 const parts=new Intl.DateTimeFormat('pt-BR',{
  timeZone:timezone,
  weekday:'short',
  day:'2-digit',
  month:'2-digit',
  year:'numeric',
  hour:'2-digit',
  minute:'2-digit',
  hourCycle:'h23'
 }).formatToParts(date);
 const map={};
 for(const p of parts)map[p.type]=p.value;
 const wd=(map.weekday||'').replace(/\.$/,'');
 return `${wd}, ${map.day}/${map.month}/${map.year} ${map.hour}:${map.minute}`;
}

function cloneRoutinesInput(input){
 if(typeof input==='string')return input;
 return structuredClone(input);
}

function clampHours(hours,fallback=DEFAULT_HOURS){
 const n=Number(hours);
 if(!Number.isFinite(n)||n<=0)return fallback;
 return Math.min(n,MAX_PREVIEW_HOURS);
}

function clampMaxEvents(maxEvents,fallback=DEFAULT_MAX_EVENTS){
 const n=Number(maxEvents);
 if(!Number.isFinite(n)||n<=0)return fallback;
 return Math.min(Math.floor(n),MAX_ALLOWED_EVENTS);
}

function normalizeCandidateRoutine(existing,candidate){
 const merged=existing?{...existing,...candidate}:{...candidate};
 if(candidate.schedule&&typeof candidate.schedule==='object'){
  // schedule takes precedence over legacy persisted cron when editing
  delete merged.cron;
  // rescheduling clears previous dispatchedAt only when schedule actually changed
  const scheduleChanged=!existing||JSON.stringify(candidate.schedule)!==JSON.stringify(existing.schedule);
  if(scheduleChanged&&existing?.dispatchedAt){
   delete merged.dispatchedAt;
  }
 }
 if(candidate.enabled===undefined){
  merged.enabled=existing?Boolean(existing.enabled):true;
 }
 return merged;
}

function resolveDisplayTimezone(timezone,fallback=DEFAULT_PREVIEW_TIMEZONE){
 if(!timezone)return validTimezone(fallback);
 return validTimezone(timezone);
}

function mapBurstWindows(rawWindows,routinesById,displayTimezone,estMinutes){
 return (rawWindows||[]).map(b=>{
  const startIso=b.utc||b.start;
  const startMs=Date.parse(startIso);
  const endIso=Number.isFinite(startMs)?new Date(startMs+estMinutes*MINUTE_MS).toISOString():startIso;
  const routineList=(b.routineIds||[]).map(id=>{
   const r=routinesById.get(id);
   return {
    routineId:id,
    routineName:r?.name||id,
    agentId:r?.agentId||null
   };
  });
  return {
   type:'burst_window',
   start:startIso,
   end:endIso,
   formattedStart:formatInTimezone(startIso,displayTimezone),
   formattedEnd:formatInTimezone(endIso,displayTimezone),
   displayTimezone,
   count:b.concurrent??b.count??routineList.length,
   windowMinutes:estMinutes,
   routines:routineList
  };
 });
}

function buildOverlapView(analysis,routinesById,displayTimezone){
 const agentCollisionSlots=new Set((analysis?.agentCollisions||[]).map(c=>c.utc));
 const exactCollisions=(analysis?.collisions||[]).map(c=>{
  const at=c.utc;
  const routineList=(c.routineIds||[]).map(id=>{
   const r=routinesById.get(id);
   return {
    routineId:id,
    routineName:r?.name||id,
    agentId:r?.agentId||null
   };
  });
  return {
   type:'exact_slot',
   at,
   formattedAt:formatInTimezone(at,displayTimezone),
   displayTimezone,
   count:c.count,
   routines:routineList,
   sameAgent:agentCollisionSlots.has(at)||hasSameAgent(routineList)
  };
 });

 const estMinutes=analysis?.concurrency?.estimatedDurationMinutes||5;
 const burstWindows=mapBurstWindows(analysis?.concurrency?.overLimitWindows,routinesById,displayTimezone,estMinutes);

 const burstWindowCount=analysis?.concurrency?.overLimitCount??burstWindows.length;
 return {
  hasConflicts:exactCollisions.length>0||burstWindowCount>0,
  exactCollisionCount:exactCollisions.length,
  burstWindowCount,
  concurrencyPeak:{
   count:analysis?.concurrency?.peak||0,
   at:analysis?.concurrency?.peakAt||null,
   routines:(analysis?.concurrency?.peakRoutineIds||[]).map(id=>{
    const r=routinesById.get(id);
    return {routineId:id,routineName:r?.name||id,agentId:r?.agentId||null};
   })
  },
  exactCollisions,
  burstWindows
 };
}

function hasSameAgent(routines){
 const seen=new Set();
 for(const r of routines){
  if(!r.agentId)continue;
  if(seen.has(r.agentId))return true;
  seen.add(r.agentId);
 }
 return false;
}

function enrichEvents(events,displayTimezone){
 return (events||[]).map(ev=>({
  routineId:ev.routineId,
  routineName:ev.name||ev.routineName||ev.routineId,
  agentId:ev.agentId||null,
  kind:ev.kind,
  at:ev.utc||ev.at,
  timestampMs:ev.timestampMs,
  routineTimezone:ev.timezone,
  routineLocalSlot:ev.local||ev.slot||ev.localSlot||null,
  displayTimezone,
  displayFormatted:formatInTimezone(ev.timestampMs,displayTimezone)
 }));
}

function indexRoutines(routines){
 const map=new Map();
 for(const r of routines||[]){
  if(r&&r.id)map.set(r.id,r);
 }
 return map;
}

function diffRoutineEvents(beforeEvents,afterEvents,routineId,displayTimezone){
 const beforeForRoutine=beforeEvents.filter(e=>e.routineId===routineId);
 const afterForRoutine=afterEvents.filter(e=>e.routineId===routineId);

 const beforeSet=new Set(beforeForRoutine.map(e=>e.timestampMs));
 const afterSet=new Set(afterForRoutine.map(e=>e.timestampMs));

 const removed=beforeForRoutine.filter(e=>!afterSet.has(e.timestampMs));
 const added=afterForRoutine.filter(e=>!beforeSet.has(e.timestampMs));
 const unchangedCount=afterForRoutine.length-added.length;

 // Pair shifted runs when count of removed and added entries can be matched chronologically
 const shifted=[];
 const pairCount=Math.min(removed.length,added.length);
 for(let i=0;i<pairCount;i++){
  const deltaMinutes=Math.round((added[i].timestampMs-removed[i].timestampMs)/60_000);
  shifted.push({
   fromAt:removed[i].utc||removed[i].at,
   fromFormatted:formatInTimezone(removed[i].timestampMs,displayTimezone),
   toAt:added[i].utc||added[i].at,
   toFormatted:formatInTimezone(added[i].timestampMs,displayTimezone),
   deltaMinutes
  });
 }

 return {
  beforeCount:beforeForRoutine.length,
  afterCount:afterForRoutine.length,
  unchangedCount,
  added:enrichEvents(added,displayTimezone),
  removed:enrichEvents(removed,displayTimezone),
  shifted
 };
}

function collisionKey(c){
 const ids=[...new Set(c.routines.map(r=>r.routineId))].sort().join(',');
 return `${c.at}|${ids}`;
}

export function createRoutinePreviewService({
 getState,
 defaultTimezone=DEFAULT_PREVIEW_TIMEZONE
}={}){
 const baseDefaultTz=validTimezone(defaultTimezone);

 function resolveState(overrideState){
  const raw=overrideState!==undefined?overrideState:(typeof getState==='function'?getState():{routines:[]});
  const cloned=cloneRoutinesInput(raw);
  return parseExportPayload(cloned,{defaultTimezone:baseDefaultTz});
 }

 function previewSchedule({
  state,
  from=Date.now(),
  hours=DEFAULT_HOURS,
  timezone=baseDefaultTz,
  timezoneOverride,
  agentId=null,
  includeDisabled=false,
  maxEvents=DEFAULT_MAX_EVENTS,
  burstWindowMinutes=5,
  burstThreshold=3
 }={}){
  const displayTz=resolveDisplayTimezone(timezone,baseDefaultTz);
  const parsed=resolveState(state);
  const filteredRoutines=agentId
   ?parsed.routines.filter(r=>r&&r.agentId===agentId)
   :parsed.routines;
  const scopedInput={...parsed,routines:filteredRoutines};
  const safeHours=clampHours(hours,DEFAULT_HOURS);
  const safeMaxEvents=clampMaxEvents(maxEvents,DEFAULT_MAX_EVENTS);
  const simMaxEvents=Math.max(safeMaxEvents,MAX_ALLOWED_EVENTS);
  const estDuration=Math.max(1,Number(burstWindowMinutes)||5);
  const concLimit=Math.max(1,(Number(burstThreshold)||3)-1);

  const report=simulateSchedule(scopedInput,{
   from,
   windowHours:safeHours,
   defaultTimezone:baseDefaultTz,
   timezoneOverride:timezoneOverride?validTimezone(timezoneOverride):undefined,
   includeDisabled,
   maxEvents:simMaxEvents,
   estimatedDurationMinutes:estDuration,
   concurrencyLimit:concLimit
  });

  const validation=explainValidation(report.validation);
  const extraWarnings=[
   ...(report.analysis?.excessiveFrequency||[]).map(item=>explainIssue({
    code:'EXCESSIVE_FREQUENCY',
    routineId:item.routineId,
    routineName:item.name,
    message:`${item.runsPerDay} execuções/dia`,
    severity:'warning'
   })),
   ...(report.analysis?.neverFires||[]).map(item=>explainIssue({
    code:item.reason==='impossible_schedule'
     ?'IMPOSSIBLE_CALENDAR_DATE'
     :item.reason==='already_dispatched'
      ?'ALREADY_DISPATCHED'
      :'NEVER_FIRES',
    routineId:item.routineId,
    routineName:item.name,
    message:item.reason,
    severity:item.reason==='impossible_schedule'?'error':'warning'
   }))
  ];
  const extraErrors=extraWarnings.filter(w=>w.severity==='error');
  const onlyWarnings=extraWarnings.filter(w=>w.severity!=='error');
  const routinesById=indexRoutines(filteredRoutines);
  const overlaps=buildOverlapView(report.analysis,routinesById,displayTz);
  const enabledCount=filteredRoutines.filter(r=>r&&r.enabled).length;

  return {
   readOnly:true,
   displayTimezone:displayTz,
   window:report.window,
   summary:{
    totalRoutines:filteredRoutines.length,
    enabledRoutines:enabledCount,
    totalRuns:report.analysis?.totalEvents??report.events.length,
    truncated:Boolean(report.truncated),
    exactCollisionCount:overlaps.exactCollisionCount,
    burstWindowCount:overlaps.burstWindowCount,
    errorCount:validation.errorCount+extraErrors.length,
    warningCount:validation.warningCount+onlyWarnings.length
   },
   upcomingRuns:enrichEvents(report.events.slice(0,safeMaxEvents),displayTz),
   overlaps,
   validation:{
    valid:validation.errorCount+extraErrors.length===0,
    errorCount:validation.errorCount+extraErrors.length,
    warningCount:validation.warningCount+onlyWarnings.length,
    errors:[...validation.errors,...extraErrors],
    warnings:[...validation.warnings,...onlyWarnings]
   }
  };
 }

 function previewChange(candidateRoutine,{
  state,
  from=Date.now(),
  hours=DEFAULT_HOURS,
  timezone=baseDefaultTz,
  maxEvents=DEFAULT_MAX_EVENTS,
  burstWindowMinutes=5,
  burstThreshold=3
 }={}){
  if(!candidateRoutine||typeof candidateRoutine!=='object'){
   throw Error('Rotina candidata inválida para prévia.');
  }
  const displayTz=resolveDisplayTimezone(timezone,baseDefaultTz);
  const parsed=resolveState(state);
  const safeHours=clampHours(hours,DEFAULT_HOURS);
  const safeMaxEvents=clampMaxEvents(maxEvents,DEFAULT_MAX_EVENTS);
  const simMaxEvents=Math.max(safeMaxEvents,MAX_ALLOWED_EVENTS);
  const estDuration=Math.max(1,Number(burstWindowMinutes)||5);
  const concLimit=Math.max(1,(Number(burstThreshold)||3)-1);
  const rawCandidate=structuredClone(candidateRoutine);
  if(!rawCandidate.id)rawCandidate.id='__preview_candidate__';

  const existsIndex=parsed.routines.findIndex(r=>r&&r.id===rawCandidate.id);
  const existing=existsIndex>=0?parsed.routines[existsIndex]:null;
  const candidate=normalizeCandidateRoutine(existing,rawCandidate);
  const afterRoutines=existsIndex>=0
   ?parsed.routines.map((r,i)=>i===existsIndex?candidate:r)
   :[...parsed.routines,candidate];

  const simOptions={
   from,
   windowHours:safeHours,
   defaultTimezone:baseDefaultTz,
   maxEvents:simMaxEvents,
   estimatedDurationMinutes:estDuration,
   concurrencyLimit:concLimit
  };

  const beforeReport=simulateSchedule(parsed,simOptions);
  const afterReport=simulateSchedule({...parsed,routines:afterRoutines},{...simOptions,focusRoutineId:candidate.id});
  const truncated=Boolean(beforeReport.truncated||afterReport.truncated);

  const candidateValidationRaw=validateRoutines({routines:[candidate]},{
   defaultTimezone:baseDefaultTz,
   now:from
  });
  const candidateValidation=explainValidation(candidateValidationRaw);
  if(Object.prototype.hasOwnProperty.call(candidate,'prompt')){
   try{
    validateRoutinePrompt(candidate.prompt);
   }catch(e){
    candidateValidation.errors.push({
     routineId:candidate.id,
     code:'EMPTY_PROMPT',
     title:'Instruções vazias',
     explanation:e.message,
     suggestion:'Descreva o que o agente deve fazer.',
     rawMessage:e.message
    });
    candidateValidation.errorCount=candidateValidation.errors.length;
    candidateValidation.valid=false;
   }
  }

  const diff=diffRoutineEvents(beforeReport.events,afterReport.events,candidate.id,displayTz);
  const afterRoutinesById=indexRoutines(afterRoutines);
  const beforeOverlaps=buildOverlapView(beforeReport.analysis,indexRoutines(parsed.routines),displayTz);
  const afterOverlaps=buildOverlapView(afterReport.analysis,afterRoutinesById,displayTz);

  const beforeKeys=new Set(beforeOverlaps.exactCollisions.map(collisionKey));
  const afterKeys=new Set(afterOverlaps.exactCollisions.map(collisionKey));

  const newConflicts=afterOverlaps.exactCollisions.filter(c=>!beforeKeys.has(collisionKey(c)));
  const resolvedConflicts=beforeOverlaps.exactCollisions.filter(c=>!afterKeys.has(collisionKey(c)));
  const candidateConflicts=afterOverlaps.exactCollisions.filter(c=>c.routines.some(r=>r.routineId===candidate.id));
  const candidateBurstWindows=mapBurstWindows(
   afterReport.analysis?.concurrency?.focusOverLimitWindows,
   afterRoutinesById,
   displayTz,
   afterReport.analysis?.concurrency?.estimatedDurationMinutes||estDuration
  );
  const candidateBurstWindowCount=afterReport.analysis?.concurrency?.focusOverLimitCount??candidateBurstWindows.length;
  const candidateEvents=afterReport.events.filter(e=>e.routineId===candidate.id);

  return {
   readOnly:true,
   displayTimezone:displayTz,
   window:afterReport.window,
   truncated,
   routineId:candidate.id,
   isNewRoutine:existsIndex<0,
   validation:candidateValidation,
   diff:{
    ...diff,
    newConflictCount:newConflicts.length,
    resolvedConflictCount:resolvedConflicts.length,
    newConflicts,
    resolvedConflicts
   },
   totalUpcomingRuns:candidateEvents.length,
   upcomingRuns:enrichEvents(
    candidateEvents.slice(0,safeMaxEvents),
    displayTz
   ),
   candidateConflicts,
   candidateBurstWindows,
   candidateBurstWindowCount,
   overlaps:afterOverlaps
  };
 }

 function previewOutage({
  state,
  outageStart,
  outageEnd,
  durationHours=6,
  timezone=baseDefaultTz,
  timezoneOverride,
  agentId=null,
  activeRoutineIds
 }={}){
  const displayTz=resolveDisplayTimezone(timezone,baseDefaultTz);
  const parsed=resolveState(state);
  const filteredRoutines=agentId
   ?parsed.routines.filter(r=>r&&r.agentId===agentId)
   :parsed.routines;
  const scopedInput={...parsed,routines:filteredRoutines};

  const startMs=outageStart!==undefined?new Date(outageStart).getTime():Date.now();
  if(!Number.isFinite(startMs))throw Error('Início da indisponibilidade inválido.');
  const safeDuration=clampHours(durationHours,6);
  const endMs=outageEnd!==undefined?new Date(outageEnd).getTime():startMs+safeDuration*HOUR_MS;
  if(!Number.isFinite(endMs)||endMs<=startMs)throw Error('Fim da indisponibilidade deve ser posterior ao início.');
  if(endMs-startMs>MAX_PREVIEW_HOURS*HOUR_MS){
   throw Error(`A janela de indisponibilidade não pode exceder ${MAX_PREVIEW_HOURS/24} dias.`);
  }

  const result=simulateOutageRecovery(scopedInput,{
   outageStart:startMs,
   outageEnd:endMs,
   defaultTimezone:baseDefaultTz,
   timezoneOverride:timezoneOverride?validTimezone(timezoneOverride):undefined,
   activeRoutineIds:activeRoutineIds!==undefined?activeRoutineIds:parsed.activeRoutineIds
  });

  return {
   readOnly:true,
   displayTimezone:displayTz,
   truncated:Boolean(result.truncated),
   outage:{
    start:result.outageStart,
    end:result.outageEnd,
    durationMinutes:result.durationMinutes,
    formattedStart:formatInTimezone(result.outageStart,displayTz),
    formattedEnd:formatInTimezone(result.outageEnd,displayTz)
   },
   policy:result.policy,
   summary:{
    missedRecurringCount:(result.missedRecurring||[]).length,
    recoveryDispatchCount:(result.catchUpOnce||[]).length+(result.immediateAtRecovery||[]).length,
    catchUpOnceCount:(result.catchUpOnce||[]).length,
    immediateAtRecoveryCount:(result.immediateAtRecovery||[]).length,
    skippedBusyCount:(result.deferredBusy||[]).length,
    truncated:Boolean(result.truncated)
   },
   missedRecurring:(result.missedRecurring||[]).map(item=>({
    ...item,
    routineName:item.name||item.routineName||item.routineId,
    at:item.utc||item.at,
    formattedAt:formatInTimezone(item.utc||item.at,displayTz)
   })),
   recoveryDispatches:[
    ...(result.catchUpOnce||[]).map(item=>({
     ...item,
     routineName:item.name||item.routineName||item.routineId,
     scheduledAt:item.scheduledUtc||item.scheduledAt,
     dispatchedAt:item.recoveryUtc||item.dispatchedAt,
     formattedScheduledAt:formatInTimezone(item.scheduledUtc||item.scheduledAt,displayTz),
     formattedDispatchedAt:formatInTimezone(item.recoveryUtc||item.dispatchedAt,displayTz)
    })),
    ...(result.immediateAtRecovery||[]).map(item=>({
     ...item,
     routineName:item.name||item.routineName||item.routineId,
     scheduledAt:item.recoveryUtc,
     dispatchedAt:item.recoveryUtc,
     formattedScheduledAt:formatInTimezone(item.recoveryUtc,displayTz),
     formattedDispatchedAt:formatInTimezone(item.recoveryUtc,displayTz)
    }))
   ],
   skippedBusy:(result.deferredBusy||[]).map(item=>({
    ...item,
    routineName:item.name||item.routineName||item.routineId,
    at:item.scheduledUtc||item.recoveryUtc||item.utc||item.at,
    formattedAt:formatInTimezone(item.scheduledUtc||item.recoveryUtc||item.utc||item.at,displayTz)
   }))
  };
 }

 return Object.freeze({
  defaultTimezone:baseDefaultTz,
  previewSchedule,
  previewChange,
  previewOutage,
  explainIssue,
  explainValidation
 });
}

function sendJson(res,statusCode,payload){
 res.statusCode=statusCode;
 res.setHeader('Content-Type','application/json; charset=utf-8');
 res.setHeader('Cache-Control','no-store');
 res.end(JSON.stringify(payload));
}

function readJsonBody(req,maxBytes){
 return new Promise((resolve,reject)=>{
  let total=0;
  let tooLarge=false;
  const chunks=[];
  req.on('data',chunk=>{
   if(tooLarge)return;
   total+=chunk.length;
   if(total>maxBytes){
    tooLarge=true;
    chunks.length=0;
    return;
   }
   chunks.push(chunk);
  });
  req.on('end',()=>{
   if(tooLarge){
    const err=Error('Payload excede o limite permitido.');
    err.statusCode=413;
    reject(err);
    return;
   }
   const raw=Buffer.concat(chunks).toString('utf8').trim();
   if(!raw){resolve({});return;}
   try{resolve(JSON.parse(raw));}
   catch{
    const err=Error('JSON inválido no corpo da requisição.');
    err.statusCode=400;
    reject(err);
   }
  });
  req.on('error',reject);
 });
}

/**
 * Framework-agnostic, strictly read-only HTTP handler for routine preview endpoints:
 * - POST /api/routines/preview
 * - POST /api/routines/preview/change
 * - POST /api/routines/preview/outage
 * Returns true if the route was handled, false otherwise.
 */
export function createRoutinePreviewHandler(service,{
 maxBodyBytes=DEFAULT_MAX_BODY_BYTES,
 allowStateOverride=false
}={}){
 if(!service||typeof service.previewSchedule!=='function'){
  throw Error('Serviço de prévia de rotinas inválido.');
 }
 return async function handleRoutinePreview(req,res){
  const url=new URL(req.url||'/','http://localhost');
  const path=url.pathname;
  if(
   path!=='/api/routines/preview'&&
   path!=='/api/routines/preview/change'&&
   path!=='/api/routines/preview/outage'
  ){
   return false;
  }
  if(req.method!=='POST'){
   res.setHeader('Allow','POST');
   sendJson(res,405,{error:'Método não permitido. Use POST (somente leitura).'});
   return true;
  }
  try{
   const body=await readJsonBody(req,maxBodyBytes);
   if(!body||typeof body!=='object'||Array.isArray(body)){
    sendJson(res,400,{error:'Corpo da requisição deve ser um objeto JSON.'});
    return true;
   }
   const safeBody={...body};
   if(!allowStateOverride)delete safeBody.state;
   if(path==='/api/routines/preview'){
    sendJson(res,200,service.previewSchedule(safeBody));
    return true;
   }
   if(path==='/api/routines/preview/change'){
    const {candidate,...options}=safeBody;
    sendJson(res,200,service.previewChange(candidate,options));
    return true;
   }
   if(path==='/api/routines/preview/outage'){
    sendJson(res,200,service.previewOutage(safeBody));
    return true;
   }
  }catch(err){
   const status=Number.isInteger(err?.statusCode)?err.statusCode:400;
   sendJson(res,status,{error:err?.message||'Erro ao gerar prévia de rotinas.'});
   return true;
  }
  return false;
 };
}
