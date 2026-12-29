import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {createRoutines} from '../routines.mjs';
import {
 formatIcs,
 formatTextReport,
 parseExportPayload,
 simulateOutageRecovery,
 simulateSchedule,
 validateRoutines
} from '../routine-simulator.mjs';
import {runCli} from '../scripts/simulate-routines.mjs';

test('validateRoutines validates exported state, catches errors and warnings',()=>{
 const payload={
  timezone:'America/Sao_Paulo',
  routines:[
   {id:'r-ok',name:'Resumo diário',agentId:'gm',enabled:true,cron:'0 9 * * 1-5',timezone:'America/Sao_Paulo'},
   {id:'r-ok',name:'Duplicada',agentId:'gm',enabled:true,cron:'0 10 * * *'},
   {id:'r-bad-cron',name:'Cron ruim',agentId:'gm',enabled:true,cron:'99 * * * *'},
   {id:'r-bad-tz',name:'Fuso ruim',agentId:'gm',enabled:true,cron:'0 9 * * *',timezone:'Mars/Olympus'},
   {id:'r-friendly',name:'Intervalo amigável',agentId:'ops',enabled:true,schedule:{kind:'interval',days:[1,3,5],start:8,end:18,every:2,minute:30}},
   {id:'r-once-bad',name:'Once sem offset',agentId:'gm',enabled:true,schedule:{kind:'once',at:'2026-07-01T09:00:00'}},
   {id:'r-once-dispatched',name:'Once já disparada',agentId:'gm',enabled:false,schedule:{kind:'once',at:'2026-06-01T09:00:00-03:00'},dispatchedAt:'2026-06-01T12:00:05.000Z'},
   {id:'r-impossible',name:'31 de fevereiro',agentId:'gm',enabled:true,cron:'0 9 31 2 *'}
  ]
 };

 const res=validateRoutines(payload,{now:Date.parse('2026-06-15T12:00:00Z')});
 assert.equal(res.ok,false);
 assert.equal(res.total,8);
 assert.equal(res.valid.length,4);

 const errorCodes=res.errors.map(e=>e.code).sort();
 assert.deepEqual(errorCodes,['DUPLICATE_ID','INVALID_CRON','INVALID_ONCE_DATE','INVALID_TIMEZONE']);

 const warningCodes=[...new Set(res.warnings.map(w=>w.code))].sort();
 assert.deepEqual(warningCodes,['ALREADY_DISPATCHED','IMPOSSIBLE_CALENDAR_DATE','MISSING_TIMEZONE']);

 const friendly=res.valid.find(r=>r.id==='r-friendly');
 assert.equal(friendly.cron,'30 8-18/2 * * 1,3,5');
});

test('simulateSchedule handles DST spring-forward skip and fall-back deduplication',()=>{
 // America/New_York 2026:
 // Spring forward: 2026-03-08 02:00 -> 03:00 (02:30 does not exist)
 // Fall back: 2026-11-01 02:00 -> 01:00 (01:30 occurs twice)
 const spring=simulateSchedule([
  {id:'ny-spring',name:'NY 02:30',agentId:'gm',enabled:true,cron:'30 2 * * *',timezone:'America/New_York'}
 ],{
  from:'2026-03-07T00:00:00Z',
  to:'2026-03-10T00:00:00Z',
  defaultTimezone:'UTC'
 });
 assert.deepEqual(spring.events.map(e=>e.local),['2026-03-07T02:30','2026-03-09T02:30']);

 const fall=simulateSchedule([
  {id:'ny-fall',name:'NY 01:30',agentId:'gm',enabled:true,cron:'30 1 * * *',timezone:'America/New_York'}
 ],{
  from:'2026-11-01T00:00:00Z',
  to:'2026-11-02T00:00:00Z',
  defaultTimezone:'UTC'
 });
 // Must fire only once on 2026-11-01T01:30 (first occurrence at 05:30Z, skipping repeated 06:30Z)
 assert.equal(fall.events.length,1);
 assert.equal(fall.events[0].utc,'2026-11-01T05:30:00.000Z');
 assert.equal(fall.events[0].local,'2026-11-01T01:30');
 assert.equal(fall.analysis.dstDeduplicated.length,1);
 assert.equal(fall.analysis.dstDeduplicated[0].skippedRepeatedSlots,1);
});

test('simulateSchedule detects collisions, concurrency peaks, never-firing and excessive frequency',()=>{
 const routines=[
  {id:'a1',name:'A1',agentId:'agent-a',enabled:true,cron:'0 9 * * *',timezone:'UTC'},
  {id:'a2',name:'A2',agentId:'agent-a',enabled:true,cron:'0 9 * * *',timezone:'UTC'},
  {id:'b1',name:'B1',agentId:'agent-b',enabled:true,cron:'2 9 * * *',timezone:'UTC'},
  {id:'spam',name:'Every 5m',agentId:'agent-c',enabled:true,cron:'*/5 * * * *',timezone:'UTC'},
  {id:'never-feb31',name:'Feb 31',agentId:'agent-d',enabled:true,cron:'0 9 31 2 *',timezone:'UTC'},
  {id:'paused',name:'Paused',agentId:'agent-d',enabled:false,cron:'0 10 * * *',timezone:'UTC'}
 ];

 const report=simulateSchedule(routines,{
  from:'2026-06-01T08:50:00Z',
  to:'2026-06-01T09:20:00Z',
  defaultTimezone:'UTC',
  estimatedDurationMinutes:5,
  concurrencyLimit:2,
  maxRunsPerDay:24,
  minIntervalMinutes:15
 });

 // Exact-minute collision at 09:00 UTC (a1, a2, spam) and same-agent collision for agent-a
 const atNine=report.analysis.collisions.find(c=>c.utc==='2026-06-01T09:00:00.000Z');
 assert.ok(atNine);
 assert.equal(atNine.count,3);
 assert.equal(report.analysis.agentCollisions.length,1);
 assert.equal(report.analysis.agentCollisions[0].agentId,'agent-a');

 // Peak concurrency: at 09:02, a1 (09:00-09:05), a2 (09:00-09:05), spam (09:00-09:05), b1 (09:02-09:07) -> 4 concurrent
 assert.equal(report.analysis.concurrency.peak,4);
 assert.ok(report.analysis.concurrency.overLimitCount>0);

 // Single every-minute routine with 5m duration does NOT self-overlap (busy-skip)
 const selfOverlap=simulateSchedule([
  {id:'m',name:'Every min',agentId:'agent-a',enabled:true,cron:'* * * * *',timezone:'UTC'}
 ],{from:'2026-06-01T00:00:00Z',to:'2026-06-01T00:10:00Z',estimatedDurationMinutes:5,concurrencyLimit:2});
 assert.equal(selfOverlap.analysis.concurrency.peak,1);
 assert.equal(selfOverlap.analysis.concurrency.overLimitCount,0);
 assert.ok(selfOverlap.analysis.concurrency.skippedWhileBusy>0);

 // Never-firing
 const neverMap=Object.fromEntries(report.analysis.neverFires.map(x=>[x.routineId,x.reason]));
 assert.equal(neverMap['never-feb31'],'impossible_schedule');
 assert.equal(neverMap['paused'],'disabled');

 // Excessive frequency
 assert.equal(report.analysis.excessiveFrequency.length,1);
 assert.equal(report.analysis.excessiveFrequency[0].routineId,'spam');
 assert.equal(report.analysis.excessiveFrequency[0].minGapMinutes,5);
});

test('simulateOutageRecovery matches routines.mjs real policy (no recurring backfill, once catch-up, busy defer)',()=>{
 const routines=[
  {id:'rec-missed',name:'Hourly',agentId:'gm',enabled:true,cron:'0 * * * *',timezone:'UTC'},
  {id:'rec-at-recovery',name:'At 12:30',agentId:'gm',enabled:true,cron:'30 12 * * *',timezone:'UTC'},
  {id:'once-due',name:'One-time due',agentId:'ops',enabled:true,schedule:{kind:'once',at:'2026-06-01T11:15:00Z'},timezone:'UTC'},
  {id:'once-busy',name:'One-time busy',agentId:'ops',enabled:true,schedule:{kind:'once',at:'2026-06-01T11:20:00Z'},timezone:'UTC'},
  {id:'once-future',name:'One-time future',agentId:'ops',enabled:true,schedule:{kind:'once',at:'2026-06-01T15:00:00Z'},timezone:'UTC'}
 ];

 const outage=simulateOutageRecovery(routines,{
  outageStart:'2026-06-01T10:00:00Z',
  outageEnd:'2026-06-01T12:30:00Z',
  defaultTimezone:'UTC',
  activeRoutineIds:['once-busy']
 });

 // 10:00, 11:00, 12:00 missed without backfill
 assert.deepEqual(outage.missedRecurring.map(x=>x.utc),[
  '2026-06-01T10:00:00.000Z',
  '2026-06-01T11:00:00.000Z',
  '2026-06-01T12:00:00.000Z'
 ]);
 // once-due catches up once at 12:30
 assert.deepEqual(outage.catchUpOnce.map(x=>x.routineId),['once-due']);
 // rec-at-recovery matches exact recovery tick
 assert.deepEqual(outage.immediateAtRecovery.map(x=>x.routineId),['rec-at-recovery']);
 // once-busy is deferred because it has an active job
 assert.deepEqual(outage.deferredBusy.map(x=>x.routineId),['once-busy']);
});

test('regression: simulator matches real createRoutines().tick() 1:1 across timezones, DST and once',()=>{
 const baseRoutines=[
  {id:'sp-daily',name:'SP 09:00',agentId:'gm',prompt:'p1',enabled:true,cron:'0 9 * * *',timezone:'America/Sao_Paulo'},
  {id:'ny-fallback',name:'NY 01:30',agentId:'gm',prompt:'p2',enabled:true,cron:'30 1 * * *',timezone:'America/New_York'},
  {id:'utc-interval',name:'UTC 3h',agentId:'ops',prompt:'p3',enabled:true,cron:'15 0-23/3 * * *',timezone:'UTC'},
  {id:'once-mid',name:'Once',agentId:'ops',prompt:'p4',enabled:true,schedule:{kind:'once',at:'2026-11-01T14:20:00Z'},timezone:'UTC'}
 ];

 const fromMs=Date.parse('2026-11-01T00:00:00Z');
 const toMs=Date.parse('2026-11-02T00:00:00Z');

 // Run real routines.mjs scheduler minute by minute across half-open [fromMs, toMs)
 const state={
  timezone:'UTC',
  routines:structuredClone(baseRoutines),
  jobs:[],
  scheduleSlots:{}
 };
 const realFired=[];
 let clock=fromMs;
 const real=createRoutines({
  state,
  persist:()=>{},
  enqueue:(_agentId,_prompt,{routineId})=>{
   realFired.push({
    routineId,
    slot:state.scheduleSlots[routineId],
    utc:new Date(clock).toISOString()
   });
  },
  now:()=>clock
 });
 for(let t=fromMs;t<toMs;t+=60_000){
  clock=t;
  real.tick();
 }

 // Run offline simulator
 const sim=simulateSchedule({timezone:'UTC',routines:baseRoutines},{from:fromMs,to:toMs,defaultTimezone:'UTC'});
 const simFired=sim.events.map(e=>({routineId:e.routineId,slot:e.slot,utc:e.utc}));

 assert.deepEqual(simFired,realFired);
});

test('regression: outage recovery matches real createRoutines().tick() after downtime',()=>{
 const baseRoutines=[
  {id:'hourly',name:'Hourly',agentId:'gm',prompt:'p1',enabled:true,cron:'0 * * * *',timezone:'UTC'},
  {id:'at-recovery',name:'At recovery',agentId:'gm',prompt:'p2',enabled:true,cron:'30 12 * * *',timezone:'UTC'},
  {id:'once-missed',name:'Once missed',agentId:'ops',prompt:'p3',enabled:true,schedule:{kind:'once',at:'2026-06-01T11:00:00Z'},timezone:'UTC'}
 ];
 const outageStart=Date.parse('2026-06-01T10:00:00Z');
 const outageEnd=Date.parse('2026-06-01T12:30:00Z');

 // Real scheduler: no ticks during [outageStart, outageEnd), first tick at outageEnd
 const state={timezone:'UTC',routines:structuredClone(baseRoutines),jobs:[],scheduleSlots:{}};
 const realAtRecovery=[];
 const real=createRoutines({
  state,
  persist:()=>{},
  enqueue:(_agentId,_prompt,{routineId})=>{realAtRecovery.push(routineId);},
  now:()=>outageEnd
 });
 real.tick();

 const simOutage=simulateOutageRecovery({timezone:'UTC',routines:baseRoutines},{
  outageStart,
  outageEnd,
  defaultTimezone:'UTC'
 });
 const simAtRecovery=[
  ...simOutage.immediateAtRecovery.map(x=>x.routineId),
  ...simOutage.catchUpOnce.map(x=>x.routineId)
 ].sort();

 assert.deepEqual(simAtRecovery,realAtRecovery.sort());
 assert.equal(simOutage.missedRecurring.length,3);
});

test('formatIcs and formatTextReport produce valid outputs',()=>{
 const report=simulateSchedule([
  {id:'r1',name:'Daily; Check, Team',agentId:'gm',enabled:true,cron:'0 9 * * *',timezone:'UTC'}
 ],{from:'2026-06-01T00:00:00Z',to:'2026-06-02T00:00:00Z',defaultTimezone:'UTC'});

 const ics=formatIcs(report,{durationMinutes:10});
 assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
 assert.ok(ics.includes('BEGIN:VEVENT\r\n'));
 assert.ok(ics.includes('DTSTART:20260601T090000Z\r\n'));
 assert.ok(ics.includes('DTEND:20260601T091000Z\r\n'));
 assert.ok(ics.includes('SUMMARY:[CodexBot] Daily\\; Check\\, Team\r\n'));
 assert.ok(ics.endsWith('END:VCALENDAR\r\n'));

 const text=formatTextReport(report);
 assert.ok(text.includes('CodexBot Routine Schedule Simulation'));
 assert.ok(text.includes('r1 [gm] recurring'));
});

test('CLI integration: text, json, ics, outage, stdin and strict mode',()=>{
 const dir=mkdtempSync(join(tmpdir(),'codexbot-sim-'));
 try{
  const file=join(dir,'export.json');
  writeFileSync(file,JSON.stringify({
   timezone:'UTC',
   routines:[
    {id:'r1',name:'Morning',agentId:'gm',enabled:true,cron:'0 9 * * *',timezone:'UTC'},
    {id:'r2',name:'Collision',agentId:'gm',enabled:true,cron:'0 9 * * *',timezone:'UTC'}
   ]
  }));

  // Subprocess CLI check (JSON + outage)
  const jsonOut=execFileSync(process.execPath,[
   'scripts/simulate-routines.mjs',
   '--input',file,
   '--from','2026-06-01T00:00:00Z',
   '--to','2026-06-02T00:00:00Z',
   '--outage-start','2026-06-01T08:00:00Z',
   '--outage-end','2026-06-01T10:00:00Z',
   '--format','json'
  ],{encoding:'utf8'});
  const parsed=JSON.parse(jsonOut);
  assert.equal(parsed.events.length,2);
  assert.equal(parsed.analysis.agentCollisions.length,1);
  assert.equal(parsed.outage.missedRecurring.length,2);

  // In-process CLI check: ICS via stdin
  const icsRes=runCli(['--input','-','--from','2026-06-01T00:00:00Z','--hours','24','--format','ics'],{
   stdinText:JSON.stringify([{id:'r1',name:'Morning',agentId:'gm',enabled:true,cron:'0 9 * * *',timezone:'UTC'}])
  });
  assert.equal(icsRes.exitCode,0);
  assert.ok(icsRes.stdout.includes('BEGIN:VCALENDAR'));

  // Strict mode exits with 2 on same-agent collision
  const strictRes=runCli(['--input',file,'--from','2026-06-01T00:00:00Z','--hours','24','--strict']);
  assert.equal(strictRes.exitCode,2);
 }finally{
  rmSync(dir,{recursive:true,force:true});
 }
});

test('parseExportPayload rejects invalid JSON and malformed root structures',()=>{
 assert.throws(()=>parseExportPayload('{bad json'),/JSON inválido/);
 assert.throws(()=>parseExportPayload({notRoutines:[]}),/Formato de exportação inválido/);
});

test('regression: missing timezone falls back to legacyTimezone (America/Sao_Paulo) like routines.mjs',()=>{
 const baseRoutines=[{id:'legacy-tz',name:'Legacy',agentId:'gm',prompt:'p',enabled:true,cron:'0 9 * * *'}];
 const fromMs=Date.parse('2026-06-01T00:00:00Z');
 const toMs=Date.parse('2026-06-02T00:00:00Z');

 const state={timezone:'UTC',routines:structuredClone(baseRoutines),jobs:[],scheduleSlots:{}};
 const realFired=[];
 let clock=fromMs;
 const real=createRoutines({
  state,
  persist:()=>{},
  enqueue:(_a,_p,{routineId})=>{realFired.push({routineId,utc:new Date(clock).toISOString()});},
  now:()=>clock
 });
 for(let t=fromMs;t<toMs;t+=60_000){clock=t;real.tick();}

 const sim=simulateSchedule({timezone:'UTC',routines:baseRoutines},{from:fromMs,to:toMs});
 assert.deepEqual(sim.events.map(e=>({routineId:e.routineId,utc:e.utc})),realFired);
 assert.equal(sim.events[0].utc,'2026-06-01T12:00:00.000Z');
});

test('half-open 168h window yields 168 hourly runs (not falsely excessive) and truncation preserves stats',()=>{
 const hourly=simulateSchedule([
  {id:'h',name:'Hourly',agentId:'gm',enabled:true,cron:'0 * * * *',timezone:'UTC'}
 ],{from:'2026-06-01T00:00:00Z',windowHours:168});
 assert.equal(hourly.events.length,168);
 assert.equal(hourly.analysis.excessiveFrequency.length,0);

 // Truncation: maxEvents=50 should not misreport a late-day routine as outside_window
 const trunc=simulateSchedule([
  {id:'every-min',name:'Min',agentId:'gm',enabled:true,cron:'* * * * *',timezone:'UTC'},
  {id:'late',name:'Late',agentId:'ops',enabled:true,cron:'30 23 * * *',timezone:'UTC'}
 ],{from:'2026-06-01T00:00:00Z',to:'2026-06-02T00:00:00Z',maxEvents:50});
 assert.equal(trunc.truncated,true);
 assert.equal(trunc.analysis.truncated,true);
 assert.equal(trunc.analysis.neverFires.some(x=>x.routineId==='late'),false);
});

test('window cap rejects excessive durations and piped CLI output >64KB is not truncated',()=>{
 assert.throws(()=>simulateSchedule([],{from:'2026-06-01T00:00:00Z',windowHours:1e9}),/limite máximo/);

 const dir=mkdtempSync(join(tmpdir(),'codexbot-pipe-'));
 try{
  const file=join(dir,'many.json');
  writeFileSync(file,JSON.stringify([
   {id:'m',name:'Every min',agentId:'gm',enabled:true,cron:'* * * * *',timezone:'UTC'}
  ]));
  const out=execFileSync(process.execPath,[
   'scripts/simulate-routines.mjs',
   '--input',file,
   '--from','2026-06-01T00:00:00Z',
   '--hours','24',
   '--format','json'
  ],{encoding:'utf8',maxBuffer:10*1024*1024});
  assert.ok(out.length>131072,'expected >128KB JSON output');
  const parsed=JSON.parse(out);
  assert.equal(parsed.events.length,1440);
 }finally{
  rmSync(dir,{recursive:true,force:true});
 }
});
