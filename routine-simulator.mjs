import {readFileSync} from 'node:fs';
import {fieldMatches,validCron} from './lib.mjs';
import {describeRoutine,routineSchedule,validateRoutineSchedule} from './dist/schedule.mjs';
import {detectedTimezone,legacyTimezone,validTimezone} from './dist/timezone.mjs';

const MINUTE_MS=60_000;
const DAY_MS=86_400_000;
const MAX_WINDOW_DAYS=366;
const WEEKDAYS=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

function parseTimestamp(value,label){
 if(value instanceof Date){
  const ms=value.getTime();
  if(!Number.isFinite(ms))throw Error(`${label} inválido.`);
  return ms;
 }
 if(typeof value==='number'&&Number.isFinite(value))return value;
 if(typeof value==='string'&&value.trim()){
  const ms=Date.parse(value);
  if(Number.isFinite(ms))return ms;
 }
 throw Error(`${label} inválido.`);
}

function getFormatter(cache,timezone){
 let fmt=cache.get(timezone);
 if(!fmt){
  fmt=new Intl.DateTimeFormat('en-CA',{
   timeZone:timezone,
   year:'numeric',
   month:'2-digit',
   day:'2-digit',
   hour:'2-digit',
   minute:'2-digit',
   weekday:'short',
   hourCycle:'h23'
  });
  cache.set(timezone,fmt);
 }
 return fmt;
}

function zonedParts(ms,timezone,formatterCache){
 const parts=getFormatter(formatterCache,timezone).formatToParts(new Date(ms));
 let year='',month='',day='',hour='',minute='',weekday='';
 for(const p of parts){
  if(p.type==='year')year=p.value;
  else if(p.type==='month')month=p.value;
  else if(p.type==='day')day=p.value;
  else if(p.type==='hour')hour=p.value;
  else if(p.type==='minute')minute=p.value;
  else if(p.type==='weekday')weekday=p.value;
 }
 return {
  year:+year,
  month:+month,
  day:+day,
  hour:+hour,
  minute:+minute,
  weekday:WEEKDAYS.indexOf(weekday),
  slot:`${year}-${month}-${day}T${hour}:${minute}`
 };
}

function matchCronParts(fields,parts){
 const checks=[
  fieldMatches(fields[0],parts.minute,0,59),
  fieldMatches(fields[1],parts.hour,0,23),
  fieldMatches(fields[2],parts.day,1,31),
  fieldMatches(fields[3],parts.month,1,12),
  fieldMatches(fields[4],parts.weekday,0,6)
 ];
 const dayMatch=fields[2]!=='*'&&fields[4]!=='*'?(checks[2]||checks[4]):(checks[2]&&checks[4]);
 return checks[0]&&checks[1]&&checks[3]&&dayMatch;
}

function isImpossibleCalendarCron(cron){
 const fields=cron.trim().split(/\s+/);
 if(fields.length!==5)return true;
 const domField=fields[2];
 const monthField=fields[3];
 const dowField=fields[4];
 // When both DOM and DOW are restricted, cron uses OR semantics, so DOW can still match.
 if(domField==='*'||dowField!=='*')return false;
 const daysInMonth=[0,31,29,31,30,31,30,31,31,30,31,30,31];
 for(let m=1;m<=12;m++){
  if(!fieldMatches(monthField,m,1,12))continue;
  for(let d=1;d<=daysInMonth[m];d++){
   if(fieldMatches(domField,d,1,31))return false;
  }
 }
 return true;
}

/**
 * Normalize an exported routines payload (either an array of routines or a state-like object).
 */
export function parseExportPayload(input,{defaultTimezone}={}){
 let raw=input;
 if(typeof input==='string'){
  try{raw=JSON.parse(input);}
  catch(e){throw Error(`JSON inválido: ${e.message}`);}
 }
 if(Array.isArray(raw)){
  const tz=validTimezone(defaultTimezone||detectedTimezone());
  return {defaultTimezone:tz,routines:raw,scheduleSlots:{},activeRoutineIds:[]};
 }
 if(raw&&typeof raw==='object'&&Array.isArray(raw.routines)){
  const rawTz=defaultTimezone||raw.timezone||raw.defaultTimezone||detectedTimezone();
  const tz=validTimezone(rawTz);
  const scheduleSlots=raw.scheduleSlots&&typeof raw.scheduleSlots==='object'&&!Array.isArray(raw.scheduleSlots)?{...raw.scheduleSlots}:{};
  const activeRoutineIds=Array.isArray(raw.jobs)
   ?[...new Set(raw.jobs.filter(j=>j&&j.routineId&&['queued','running','waiting'].includes(j.status)).map(j=>j.routineId))]
   :(Array.isArray(raw.activeRoutineIds)?[...new Set(raw.activeRoutineIds.filter(id=>typeof id==='string'&&id.trim()))]:[]);
  return {defaultTimezone:tz,routines:raw.routines,scheduleSlots,activeRoutineIds};
 }
 throw Error('Formato de exportação inválido: esperado um array de rotinas ou um objeto com a propriedade "routines".');
}

export function loadRoutinesFromFile(filePath,options={}){
 const text=readFileSync(filePath,'utf8');
 return parseExportPayload(text,options);
}

/**
 * Validate exported routines against CodexBot's real scheduling rules without mutating input.
 * Matches routines.mjs:9: routines without an explicit `timezone` fall back to `legacyTimezone`
 * (`America/Sao_Paulo`), unless `timezoneOverride` is explicitly provided.
 */
export function validateRoutines(input,{defaultTimezone,timezoneOverride,now=Date.now()}={}){
 const parsed=parseExportPayload(input,{defaultTimezone:timezoneOverride||defaultTimezone});
 const errors=[];
 const warnings=[];
 const valid=[];
 const seenIds=new Set();

 for(let index=0;index<parsed.routines.length;index++){
  const r=parsed.routines[index];
  if(!r||typeof r!=='object'||Array.isArray(r)){
   errors.push({index,routineId:null,code:'INVALID_ENTRY',message:'Entrada de rotina inválida (esperado objeto).'});
   continue;
  }
  const id=typeof r.id==='string'&&r.id.trim()?r.id.trim():null;
  if(!id){
   errors.push({index,routineId:null,code:'MISSING_ID',message:'Rotina sem identificador "id" válido.'});
   continue;
  }
  if(seenIds.has(id)){
   errors.push({index,routineId:id,code:'DUPLICATE_ID',message:`Identificador de rotina duplicado: "${id}".`});
   continue;
  }
  seenIds.add(id);

  if(r.enabled!==undefined&&typeof r.enabled!=='boolean'){
   errors.push({index,routineId:id,code:'INVALID_ENABLED',message:'Campo "enabled" deve ser booleano.'});
   continue;
  }
  if(r.enabled===undefined){
   warnings.push({index,routineId:id,code:'MISSING_ENABLED',message:'Campo "enabled" ausente; tratado como desativado (compatível com routines.mjs).'});
  }
  const enabled=r.enabled===true;

  let timezone;
  const fallbackTz=timezoneOverride||legacyTimezone;
  if(!r.timezone){
   warnings.push({index,routineId:id,code:'MISSING_TIMEZONE',message:`Rotina sem fuso horário explícito; usando "${fallbackTz}".`});
  }
  try{
   timezone=validTimezone(r.timezone||fallbackTz);
  }catch{
   errors.push({index,routineId:id,code:'INVALID_TIMEZONE',message:`Fuso horário inválido: "${r.timezone}".`});
   continue;
  }

  if(!r.name||typeof r.name!=='string'||!r.name.trim()){
   warnings.push({index,routineId:id,code:'MISSING_NAME',message:'Rotina sem nome descritivo.'});
  }

  const isOnce=r.schedule?.kind==='once';
  if(isOnce){
   let normalizedAt;
   try{
    normalizedAt=validateRoutineSchedule(r.schedule,{futureOnce:false,now}).at;
   }catch(e){
    errors.push({index,routineId:id,code:'INVALID_ONCE_DATE',message:e.message});
    continue;
   }
   const atMs=Date.parse(normalizedAt);
   if(r.dispatchedAt){
    warnings.push({index,routineId:id,code:'ALREADY_DISPATCHED',message:`Rotina única já disparada em ${r.dispatchedAt}.`});
   }else if(enabled&&atMs<now){
    warnings.push({index,routineId:id,code:'PAST_ONCE_SCHEDULE',message:'Rotina única com data no passado; será disparada imediatamente no próximo tick (catch-up).'});
   }
   const normalized={
    ...r,
    id,
    name:typeof r.name==='string'&&r.name.trim()?r.name.trim():id,
    agentId:typeof r.agentId==='string'&&r.agentId.trim()?r.agentId.trim():'unassigned',
    enabled,
    timezone,
    cron:null,
    schedule:{kind:'once',at:normalizedAt},
    rawOnceAt:r.schedule.at,
    kind:'once'
   };
   normalized.frequency=describeRoutine(normalized);
   valid.push(normalized);
   continue;
  }

  let cron=typeof r.cron==='string'?r.cron.trim():null;
  if(!cron&&r.schedule&&typeof r.schedule==='object'){
   try{
    cron=validateRoutineSchedule(r.schedule,{futureOnce:false,now}).cron;
   }catch(e){
    errors.push({index,routineId:id,code:'INVALID_SCHEDULE',message:e.message});
    continue;
   }
  }
  if(!cron||!validCron(cron)){
   errors.push({index,routineId:id,code:'INVALID_CRON',message:`Expressão cron inválida: "${r.cron ?? ''}".`});
   continue;
  }
  if(isImpossibleCalendarCron(cron)){
   warnings.push({index,routineId:id,code:'IMPOSSIBLE_CALENDAR_DATE',message:`Expressão cron "${cron}" aponta para uma data inexistente no calendário.`});
  }

  const normalized={
   ...r,
   id,
   name:typeof r.name==='string'&&r.name.trim()?r.name.trim():id,
   agentId:typeof r.agentId==='string'&&r.agentId.trim()?r.agentId.trim():'unassigned',
   enabled,
   timezone,
   cron,
   schedule:routineSchedule({...r,cron}),
   kind:'recurring'
  };
  normalized.frequency=describeRoutine(normalized);
  valid.push(normalized);
 }

 return {
  ok:errors.length===0,
  defaultTimezone:parsed.defaultTimezone,
  scheduleSlots:parsed.scheduleSlots,
  activeRoutineIds:parsed.activeRoutineIds,
  total:parsed.routines.length,
  valid,
  errors,
  warnings
 };
}

/**
 * Simulate upcoming routine executions in the half-open window [from, to)
 * (or the single instant [from] when from === to), matching routines.mjs tick() semantics.
 */
export function simulateSchedule(input,{
 from=Date.now(),
 to=null,
 windowHours=168,
 defaultTimezone,
 timezoneOverride,
 includeDisabled=false,
 maxEvents=10_000,
 estimatedDurationMinutes=5,
 concurrencyLimit=2,
 maxRunsPerDay=24,
 minIntervalMinutes=15,
 scheduleSlots,
 focusRoutineId=null
}={}){
 const fromMs=parseTimestamp(from,'Início da janela (from)');
 let toMs;
 if(to!==null&&to!==undefined){
  toMs=parseTimestamp(to,'Fim da janela (to)');
 }else{
  const hours=Number(windowHours);
  if(!Number.isFinite(hours)||hours<=0)throw Error('Duração da janela (windowHours) deve ser maior que zero.');
  toMs=fromMs+hours*3_600_000;
 }
 if(toMs<fromMs)throw Error('Fim da janela (to) deve ser maior ou igual ao início (from).');
 if(toMs-fromMs>MAX_WINDOW_DAYS*DAY_MS){
  throw Error(`Janela de simulação excede o limite máximo de ${MAX_WINDOW_DAYS} dias.`);
 }

 const validation=validateRoutines(input,{defaultTimezone,timezoneOverride,now:fromMs});
 const effectiveSlots={...validation.scheduleSlots,...(scheduleSlots||{})};
 const candidates=validation.valid.filter(r=>includeDisabled||r.enabled);
 const recurring=candidates.filter(r=>r.kind==='recurring').map(r=>({
  routine:r,
  fields:r.cron.trim().split(/\s+/),
  lastSlot:effectiveSlots[r.id]||null,
  count:0,
  lastFireMs:null,
  minGapMinutes:Infinity,
  dedupSkips:0
 }));
 const onceRoutines=candidates.filter(r=>r.kind==='once');

 const events=[];
 let truncated=false;
 const formatterCache=new Map();

 const singleInstant=toMs===fromMs;

 // Handle one-time routines: in routines.mjs tick(), a once routine fires if !dispatchedAt and at <= now.
 const onceEvents=[];
 for(const r of onceRoutines){
  if(r.dispatchedAt)continue;
  const atMs=Date.parse(r.schedule.at);
  if(!Number.isFinite(atMs))continue;
  if(singleInstant?atMs>toMs:atMs>=toMs)continue;
  const fireMs=atMs<fromMs?fromMs:atMs;
  const parts=zonedParts(fireMs,r.timezone,formatterCache);
  onceEvents.push({
   routineId:r.id,
   name:r.name,
   agentId:r.agentId,
   kind:'once',
   timezone:r.timezone,
   slot:`once:${r.rawOnceAt??r.schedule.at}`,
   scheduledAt:r.schedule.at,
   utc:new Date(fireMs).toISOString(),
   timestampMs:fireMs,
   local:parts.slot,
   catchUp:atMs<fromMs
  });
 }

 // Walk minute-by-minute across half-open [fromMs, toMs) (or single instant when fromMs === toMs).
 const startMinute=Math.floor(fromMs/MINUTE_MS)*MINUTE_MS;
 const endLimit=singleInstant?fromMs:toMs-1;
 const endMinute=Math.floor(endLimit/MINUTE_MS)*MINUTE_MS;
 const uniqueTimezones=[...new Set(recurring.map(x=>x.routine.timezone))];

 for(let t=startMinute;t<=endMinute;t+=MINUTE_MS){
  const effectiveMs=t<fromMs?fromMs:t;
  if(!singleInstant&&effectiveMs>=toMs)break;
  const partsByTz=new Map();
  for(const tz of uniqueTimezones){
   partsByTz.set(tz,zonedParts(effectiveMs,tz,formatterCache));
  }
  for(const item of recurring){
   const parts=partsByTz.get(item.routine.timezone);
   if(!matchCronParts(item.fields,parts))continue;
   // Matches routines.mjs: state.scheduleSlots[r.id] === slot deduplicates same-minute ticks and adjacent DST fall-back repeats.
   if(item.lastSlot===parts.slot){
    item.dedupSkips++;
    continue;
   }
   item.lastSlot=parts.slot;
   if(item.lastFireMs!==null){
    const gap=(effectiveMs-item.lastFireMs)/MINUTE_MS;
    if(gap<item.minGapMinutes)item.minGapMinutes=gap;
   }
   item.lastFireMs=effectiveMs;
   item.count++;
   if(events.length<maxEvents){
    events.push({
     routineId:item.routine.id,
     name:item.routine.name,
     agentId:item.routine.agentId,
     kind:'recurring',
     timezone:item.routine.timezone,
     slot:parts.slot,
     utc:new Date(effectiveMs).toISOString(),
     timestampMs:effectiveMs,
     local:parts.slot,
     catchUp:false
    });
   }else{
    truncated=true;
   }
  }
 }

 const allEvents=[...events,...onceEvents].sort((a,b)=>a.timestampMs-b.timestampMs||a.routineId.localeCompare(b.routineId));
 const finalEvents=allEvents.slice(0,maxEvents);
 if(allEvents.length>maxEvents)truncated=true;

 const analysis=analyzeSchedule(validation.valid,finalEvents,{
  fromMs,
  toMs,
  estimatedDurationMinutes,
  concurrencyLimit,
  maxRunsPerDay,
  minIntervalMinutes,
  includeDisabled,
  truncated,
  recurringStats:recurring,
  onceEvents,
  focusRoutineId
 });

 return {
  window:{
   from:new Date(fromMs).toISOString(),
   to:new Date(toMs).toISOString(),
   durationHours:Number(((toMs-fromMs)/3_600_000).toFixed(2))
  },
  defaultTimezone:validation.defaultTimezone,
  validation:{
   ok:validation.ok,
   total:validation.total,
   validCount:validation.valid.length,
   errors:validation.errors,
   warnings:validation.warnings
  },
  events:finalEvents,
  truncated,
  analysis
 };
}

export function analyzeSchedule(routines,events,{
 fromMs,
 toMs,
 estimatedDurationMinutes=5,
 concurrencyLimit=2,
 maxRunsPerDay=24,
 minIntervalMinutes=15,
 includeDisabled=false,
 truncated=false,
 recurringStats=[],
 onceEvents=null,
 focusRoutineId=null
}={}){
 // 1. Exact-minute collisions (overall and per agent)
 const byMinute=new Map();
 for(const ev of events){
  const bucket=Math.floor(ev.timestampMs/MINUTE_MS)*MINUTE_MS;
  let list=byMinute.get(bucket);
  if(!list){list=[];byMinute.set(bucket,list);}
  list.push(ev);
 }
 const collisions=[];
 const agentCollisions=[];
 for(const [bucketMs,list] of byMinute){
  if(list.length>=2){
   collisions.push({
    utc:new Date(bucketMs).toISOString(),
    count:list.length,
    routineIds:list.map(e=>e.routineId),
    agentIds:[...new Set(list.map(e=>e.agentId))]
   });
  }
  const byAgent=new Map();
  for(const ev of list){
   let aList=byAgent.get(ev.agentId);
   if(!aList){aList=[];byAgent.set(ev.agentId,aList);}
   aList.push(ev);
  }
  for(const [agentId,aList] of byAgent){
   if(aList.length>=2){
    agentCollisions.push({
     utc:new Date(bucketMs).toISOString(),
     agentId,
     count:aList.length,
     routineIds:aList.map(e=>e.routineId)
    });
   }
  }
 }

 // 2. Concurrency peaks (sweep-line with estimated duration & real busy-skip per routineId)
 const durationMs=Math.max(1,Number(estimatedDurationMinutes)||1)*MINUTE_MS;
 const busyUntil=new Map();
 const points=[];
 let skippedWhileBusy=0;
 for(const ev of events){
  const until=busyUntil.get(ev.routineId)||0;
  // Matches routines.mjs:39: a routine with an active job is skipped on subsequent ticks until it finishes.
  if(ev.timestampMs<until){
   skippedWhileBusy++;
   continue;
  }
  busyUntil.set(ev.routineId,ev.timestampMs+durationMs);
  points.push({t:ev.timestampMs,delta:1,ev});
  points.push({t:ev.timestampMs+durationMs,delta:-1,ev});
 }
 // End events (-1) before start events (+1) at the exact same timestamp
 points.sort((a,b)=>a.t-b.t||a.delta-b.delta);

 let active=0;
 let peakConcurrency=0;
 let peakAt=null;
 let peakRoutineIds=[];
 const activeSet=new Set();
 const overLimitWindows=[];
 const agentActive=new Map();
 const peakByAgentMap=new Map();

 for(const pt of points){
  if(pt.delta===1){
   active++;
   activeSet.add(pt.ev.routineId);
   const aCount=(agentActive.get(pt.ev.agentId)||0)+1;
   agentActive.set(pt.ev.agentId,aCount);
   if(aCount>(peakByAgentMap.get(pt.ev.agentId)||0))peakByAgentMap.set(pt.ev.agentId,aCount);

   if(active>peakConcurrency){
    peakConcurrency=active;
    peakAt=new Date(pt.t).toISOString();
    peakRoutineIds=[...activeSet];
   }
   if(active>concurrencyLimit){
    const iso=new Date(pt.t).toISOString();
    const last=overLimitWindows[overLimitWindows.length-1];
    if(last&&last.utc===iso){
     last.concurrent=Math.max(last.concurrent,active);
     last.routineIds=[...activeSet];
    }else{
     overLimitWindows.push({
      utc:iso,
      concurrent:active,
      limit:concurrencyLimit,
      routineIds:[...activeSet]
     });
    }
   }
  }else{
   active--;
   activeSet.delete(pt.ev.routineId);
   const aCount=(agentActive.get(pt.ev.agentId)||1)-1;
   agentActive.set(pt.ev.agentId,Math.max(0,aCount));
  }
 }
 const peakByAgent=Object.assign(Object.create(null),Object.fromEntries(peakByAgentMap));

 // 3. Never-firing routines & excessive frequency (computed from uncapped stats when available)
 const statsById=new Map(recurringStats.map(s=>[s.routine.id,s]));
 const onceFiredSet=new Set((onceEvents||events.filter(e=>e.kind==='once')).map(e=>e.routineId));
 const eventsByRoutine=new Map();
 for(const ev of events){
  let list=eventsByRoutine.get(ev.routineId);
  if(!list){list=[];eventsByRoutine.set(ev.routineId,list);}
  list.push(ev);
 }

 const neverFires=[];
 const excessiveFrequency=[];
 const windowDays=Math.max(1/24,(toMs-fromMs)/DAY_MS);

 for(const r of routines){
  if(!r.enabled&&!includeDisabled){
   neverFires.push({routineId:r.id,name:r.name,reason:'disabled'});
   continue;
  }
  if(r.kind==='once'){
   if(r.dispatchedAt){
    neverFires.push({routineId:r.id,name:r.name,reason:'already_dispatched'});
   }else if(!onceFiredSet.has(r.id)){
    neverFires.push({routineId:r.id,name:r.name,reason:'outside_window'});
   }
   continue;
  }
  if(isImpossibleCalendarCron(r.cron)){
   neverFires.push({routineId:r.id,name:r.name,reason:'impossible_schedule',cron:r.cron});
   continue;
  }
  const stat=statsById.get(r.id);
  const count=stat?stat.count:(eventsByRoutine.get(r.id)||[]).length;
  if(count===0){
   neverFires.push({routineId:r.id,name:r.name,reason:'outside_window',cron:r.cron});
   continue;
  }

  let minGapMinutes=stat?stat.minGapMinutes:Infinity;
  if(!stat){
   const list=eventsByRoutine.get(r.id)||[];
   for(let i=1;i<list.length;i++){
    const gap=(list[i].timestampMs-list[i-1].timestampMs)/MINUTE_MS;
    if(gap<minGapMinutes)minGapMinutes=gap;
   }
  }
  const runsPerDay=count/windowDays;
  if(runsPerDay>maxRunsPerDay||(count>=2&&minGapMinutes<minIntervalMinutes)){
   excessiveFrequency.push({
    routineId:r.id,
    name:r.name,
    cron:r.cron,
    runsInWindow:count,
    runsPerDay:Number(runsPerDay.toFixed(2)),
    minGapMinutes:Number.isFinite(minGapMinutes)?Number(minGapMinutes.toFixed(2)):null
   });
  }
 }

 const dstDeduplicated=recurringStats
  .filter(x=>x.dedupSkips>0)
  .map(x=>({routineId:x.routine.id,name:x.routine.name,timezone:x.routine.timezone,skippedRepeatedSlots:x.dedupSkips}));

 const focusOverLimitAll=focusRoutineId
  ?overLimitWindows.filter(w=>w.routineIds.includes(focusRoutineId))
  :null;

 return {
  totalEvents:events.length,
  truncated,
  collisions,
  agentCollisions,
  concurrency:{
   estimatedDurationMinutes,
   limit:concurrencyLimit,
   peak:peakConcurrency,
   peakAt,
   peakRoutineIds,
   peakByAgent,
   skippedWhileBusy,
   overLimitCount:overLimitWindows.length,
   overLimitWindows:overLimitWindows.slice(0,50),
   ...(focusRoutineId?{
    focusOverLimitCount:focusOverLimitAll.length,
    focusOverLimitWindows:focusOverLimitAll.slice(0,50)
   }:{})
  },
  neverFires,
  excessiveFrequency,
  dstDeduplicated
 };
}

/**
 * Simulate outage recovery following routines.mjs's real policy:
 * - Recurring routines: missed slots during [outageStart, outageEnd) are NOT backfilled;
 *   only a slot matching outageEnd itself fires at recovery (unless already in scheduleSlots or busy).
 * - One-time (once) routines: if enabled, !dispatchedAt, and schedule.at <= outageEnd,
 *   they catch up once at outageEnd (unless busy, in which case they are deferred without consuming).
 */
export function simulateOutageRecovery(input,{
 outageStart,
 outageEnd,
 defaultTimezone,
 timezoneOverride,
 scheduleSlots,
 activeRoutineIds,
 maxEvents=10_000
}={}){
 const startMs=parseTimestamp(outageStart,'Início da indisponibilidade (outageStart)');
 const endMs=parseTimestamp(outageEnd,'Fim da indisponibilidade (outageEnd)');
 if(endMs<startMs)throw Error('Fim da indisponibilidade (outageEnd) deve ser maior ou igual ao início.');
 if(endMs-startMs>MAX_WINDOW_DAYS*DAY_MS){
  throw Error(`Janela de indisponibilidade excede o limite máximo de ${MAX_WINDOW_DAYS} dias.`);
 }

 const validation=validateRoutines(input,{defaultTimezone,timezoneOverride,now:endMs});
 const effectiveSlots={...validation.scheduleSlots,...(scheduleSlots||{})};
 const busySet=new Set(activeRoutineIds??validation.activeRoutineIds??[]);
 const formatterCache=new Map();

 const missedRecurring=[];
 const catchUpOnce=[];
 const immediateAtRecovery=[];
 const deferredBusy=[];
 let truncated=false;

 // 1. Evaluate what recurring slots were missed strictly inside [startMs, endMs)
 const endMinute=Math.floor(endMs/MINUTE_MS)*MINUTE_MS;
 if(endMinute>startMs){
  const missedSim=simulateSchedule(
   {defaultTimezone:validation.defaultTimezone,routines:validation.valid.filter(r=>r.kind==='recurring'&&r.enabled),scheduleSlots:effectiveSlots},
   {from:startMs,to:endMinute,defaultTimezone:validation.defaultTimezone,timezoneOverride,maxEvents}
  );
  truncated=Boolean(missedSim.truncated);
  for(const ev of missedSim.events){
   missedRecurring.push({
    routineId:ev.routineId,
    name:ev.name,
    agentId:ev.agentId,
    timezone:ev.timezone,
    slot:ev.slot,
    utc:ev.utc,
    policy:'skipped_no_backfill'
   });
  }
 }

 // 2. Evaluate the recovery tick at exact endMs
 for(const r of validation.valid){
  if(!r.enabled)continue;
  if(r.kind==='once'){
   if(r.dispatchedAt)continue;
   const atMs=Date.parse(r.schedule.at);
   if(!Number.isFinite(atMs)||atMs>endMs)continue;
   const entry={
    routineId:r.id,
    name:r.name,
    agentId:r.agentId,
    timezone:r.timezone,
    scheduledAt:r.schedule.at,
    recoveryUtc:new Date(endMs).toISOString(),
    delayMinutes:Number(((endMs-atMs)/MINUTE_MS).toFixed(2))
   };
   if(busySet.has(r.id)){
    deferredBusy.push({...entry,kind:'once',reason:'active_job_in_flight'});
   }else{
    catchUpOnce.push({...entry,policy:'catch_up_once'});
   }
   continue;
  }

  const fields=r.cron.trim().split(/\s+/);
  const parts=zonedParts(endMs,r.timezone,formatterCache);
  if(!matchCronParts(fields,parts))continue;
  if(effectiveSlots[r.id]===parts.slot)continue;
  const entry={
   routineId:r.id,
   name:r.name,
   agentId:r.agentId,
   timezone:r.timezone,
   slot:parts.slot,
   recoveryUtc:new Date(endMs).toISOString()
  };
  if(busySet.has(r.id)){
   deferredBusy.push({...entry,kind:'recurring',reason:'active_job_in_flight'});
  }else{
   immediateAtRecovery.push({...entry,policy:'matches_recovery_tick'});
  }
 }

 return {
  outageStart:new Date(startMs).toISOString(),
  outageEnd:new Date(endMs).toISOString(),
  durationMinutes:Number(((endMs-startMs)/MINUTE_MS).toFixed(2)),
  truncated,
  policy:{
   recurring:'no_backfill',
   once:'catch_up_once',
   busyRoutine:'defer_without_consuming'
  },
  missedRecurring,
  catchUpOnce,
  immediateAtRecovery,
  deferredBusy
 };
}

function escapeIcsText(value){
 return String(value??'')
  .replace(/\\/g,'\\\\')
  .replace(/\r\n|\r|\n/g,'\\n')
  .replace(/;/g,'\\;')
  .replace(/,/g,'\\,');
}

function formatIcsUtc(ms){
 const d=new Date(ms);
 const pad=n=>String(n).padStart(2,'0');
 return `${d.getUTCFullYear()}${pad(d.getUTCMonth()+1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

export function formatIcs(report,{durationMinutes=5,prodId='-//CodexBot//Routine Simulator//EN'}={}){
 const durMs=Math.max(1,Number(durationMinutes)||5)*MINUTE_MS;
 const stamp=formatIcsUtc(Date.parse(report.window.from));
 const lines=[
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  `PRODID:${escapeIcsText(prodId)}`,
  'CALSCALE:GREGORIAN',
  'METHOD:PUBLISH'
 ];
 for(let i=0;i<report.events.length;i++){
  const ev=report.events[i];
  const uid=`${ev.routineId}-${ev.timestampMs}-${i}@codexbot.local`.replace(/[^A-Za-z0-9@._-]/g,'_');
  const desc=`Routine ID: ${ev.routineId}\nAgent: ${ev.agentId}\nKind: ${ev.kind}\nTimezone: ${ev.timezone}\nLocal slot: ${ev.local}${ev.catchUp?'\nCatch-up: true':''}`;
  lines.push(
   'BEGIN:VEVENT',
   `UID:${uid}`,
   `DTSTAMP:${stamp}`,
   `DTSTART:${formatIcsUtc(ev.timestampMs)}`,
   `DTEND:${formatIcsUtc(ev.timestampMs+durMs)}`,
   `SUMMARY:${escapeIcsText(`[CodexBot] ${ev.name}`)}`,
   `DESCRIPTION:${escapeIcsText(desc)}`,
   'END:VEVENT'
  );
 }
 lines.push('END:VCALENDAR');
 return lines.join('\r\n')+'\r\n';
}

export function formatTextReport(report,outage=null){
 const lines=[];
 lines.push('CodexBot Routine Schedule Simulation');
 lines.push(`Window: ${report.window.from} -> ${report.window.to} (${report.window.durationHours}h)`);
 lines.push(`Default timezone: ${report.defaultTimezone}`);
 lines.push(`Routines: ${report.validation.validCount}/${report.validation.total} valid | Errors: ${report.validation.errors.length} | Warnings: ${report.validation.warnings.length}`);

 if(report.validation.errors.length){
  lines.push('', 'Validation errors:');
  for(const e of report.validation.errors){
   lines.push(`  - [${e.code}] ${e.routineId ?? `#${e.index}`}: ${e.message}`);
  }
 }
 if(report.validation.warnings.length){
  lines.push('', 'Validation warnings:');
  for(const w of report.validation.warnings){
   lines.push(`  - [${w.code}] ${w.routineId ?? `#${w.index}`}: ${w.message}`);
  }
 }

 lines.push('', `Upcoming executions (${report.events.length}${report.truncated?' truncated':''}):`);
 if(!report.events.length){
  lines.push('  (none)');
 }else{
  const preview=report.events.slice(0,50);
  for(const ev of preview){
   lines.push(`  - ${ev.utc} | ${ev.local} (${ev.timezone}) | ${ev.routineId} [${ev.agentId}] ${ev.kind}${ev.catchUp?' (catch-up)':''}`);
  }
  if(report.events.length>preview.length){
   lines.push(`  ... and ${report.events.length-preview.length} more`);
  }
 }

 const a=report.analysis;
 lines.push('', 'Analysis:');
 lines.push(`  - Exact-minute collisions: ${a.collisions.length} (same-agent: ${a.agentCollisions.length})`);
 lines.push(`  - Peak concurrency: ${a.concurrency.peak} (limit ${a.concurrency.limit}, est. ${a.concurrency.estimatedDurationMinutes}m/run)${a.concurrency.peakAt?` at ${a.concurrency.peakAt}`:''}`);
 if(a.concurrency.skippedWhileBusy){
  lines.push(`  - Ticks skipped while routine busy: ${a.concurrency.skippedWhileBusy}`);
 }
 if(a.concurrency.overLimitCount){
  lines.push(`  - Over-limit concurrency windows: ${a.concurrency.overLimitCount}`);
 }
 if(a.neverFires.length){
  lines.push(`  - Never-firing routines (${a.neverFires.length}):`);
  for(const nf of a.neverFires){
   lines.push(`      * ${nf.routineId} (${nf.reason})`);
  }
 }
 if(a.excessiveFrequency.length){
  lines.push(`  - Excessive frequency (${a.excessiveFrequency.length}):`);
  for(const ef of a.excessiveFrequency){
   lines.push(`      * ${ef.routineId}: ${ef.runsPerDay}/day (min gap ${ef.minGapMinutes ?? 'n/a'}m)`);
  }
 }
 if(a.dstDeduplicated.length){
  lines.push(`  - Slot deduplications (DST/scheduleSlots): ${a.dstDeduplicated.map(d=>`${d.routineId} (${d.skippedRepeatedSlots})`).join(', ')}`);
 }

 if(outage){
  lines.push('', `Outage recovery (${outage.outageStart} -> ${outage.outageEnd}, ${outage.durationMinutes}m):`);
  lines.push(`  - Missed recurring (no backfill): ${outage.missedRecurring.length}`);
  lines.push(`  - One-time catch-up at recovery: ${outage.catchUpOnce.length}`);
  lines.push(`  - Immediate recurring at recovery tick: ${outage.immediateAtRecovery.length}`);
  lines.push(`  - Deferred (active job in flight): ${outage.deferredBusy.length}`);
  if(outage.truncated){
   lines.push('  - Note: missed recurring slots were truncated at the event cap.');
  }
 }

 return lines.join('\n')+'\n';
}
