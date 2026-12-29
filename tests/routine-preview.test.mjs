import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
 DEFAULT_PREVIEW_TIMEZONE,
 createRoutinePreviewHandler,
 createRoutinePreviewService,
 explainIssue
} from '../routine-preview-service.mjs';
import {
 attachRoutineEditorPreview,
 createRoutinePreviewPanel
} from '../dist/routine-preview.mjs';

const BASE_TIME=Date.parse('2026-06-15T11:00:00Z'); // Mon 08:00 America/Sao_Paulo

function sampleState(){
 return {
  timezone:'America/Sao_Paulo',
  routines:[
   {
    id:'r-morning-a',
    name:'Resumo Matinal',
    agentId:'general-manager',
    enabled:true,
    timezone:'America/Sao_Paulo',
    schedule:{kind:'weekly',days:[1,2,3,4,5],hours:[9],minute:0},
    prompt:'Gerar resumo matinal'
   },
   {
    id:'r-morning-b',
    name:'Checklist Financeiro',
    agentId:'general-manager',
    enabled:true,
    timezone:'America/Sao_Paulo',
    schedule:{kind:'weekly',days:[1,2,3,4,5],hours:[9],minute:0},
    prompt:'Revisar caixa'
   },
   {
    id:'r-utc-sync',
    name:'Sync UTC',
    agentId:'ops',
    enabled:true,
    timezone:'UTC',
    schedule:{kind:'weekly',days:[1,2,3,4,5],hours:[12],minute:0}, // 09:00 America/Sao_Paulo
    prompt:'Sincronizar métricas'
   },
   {
    id:'r-once-follow',
    name:'Follow-up Único',
    agentId:'sales',
    enabled:true,
    timezone:'America/Sao_Paulo',
    schedule:{kind:'once',at:'2026-06-15T13:30:00.000Z'}, // 10:30 America/Sao_Paulo
    prompt:'Enviar lembrete único'
   }
  ],
  jobs:[]
 };
}

test('previewSchedule formats upcoming runs in America/Sao_Paulo and detects multi-routine overlaps',()=>{
 const state=sampleState();
 const snapshotBefore=JSON.stringify(state);
 const service=createRoutinePreviewService({getState:()=>state});

 const report=service.previewSchedule({from:BASE_TIME,hours:48});
 assert.equal(report.readOnly,true);
 assert.equal(report.displayTimezone,DEFAULT_PREVIEW_TIMEZONE);
 assert.ok(report.upcomingRuns.length>=4);
 // 12:00 UTC is 09:00 in America/Sao_Paulo
 const firstRun=report.upcomingRuns[0];
 assert.match(firstRun.displayFormatted,/15\/06\/2026 09:00/);
 assert.equal(report.overlaps.hasConflicts,true);
 assert.ok(report.overlaps.exactCollisionCount>=1);
 assert.equal(report.overlaps.exactCollisions[0].count,3);
 assert.equal(report.overlaps.exactCollisions[0].sameAgent,true);
 assert.equal(report.overlaps.concurrencyPeak.count,3);
 // Strict read-only: state must not be mutated
 assert.equal(JSON.stringify(state),snapshotBefore);
});

test('previewChange computes before/after diff, shifted runs, and resolved/new conflicts without mutating state',()=>{
 const state=sampleState();
 const snapshotBefore=JSON.stringify(state);
 const service=createRoutinePreviewService({getState:()=>state});

 // Move r-morning-b from 09:00 to 10:00 America/Sao_Paulo
 const candidate={
  ...state.routines[1],
  schedule:{kind:'weekly',days:[1,2,3,4,5],hours:[10],minute:0}
 };
 const result=service.previewChange(candidate,{from:BASE_TIME,hours:48});
 assert.equal(result.readOnly,true);
 assert.equal(result.isNewRoutine,false);
 assert.equal(result.validation.valid,true);
 assert.ok(result.diff.added.length>=2);
 assert.ok(result.diff.removed.length>=2);
 assert.ok(result.diff.shifted.length>=2);
 assert.equal(result.diff.shifted[0].deltaMinutes,60);
 assert.equal(result.candidateConflicts.length,0);
 // Original state untouched
 assert.equal(JSON.stringify(state),snapshotBefore);
});

test('previewOutage simulates missed recurring, one-shot catch-up, and busy-skipped routines',()=>{
 const state=sampleState();
 state.jobs=[{id:'j-1',routineId:'r-once-follow',status:'running'}];
 const service=createRoutinePreviewService({getState:()=>state});

 // Outage from 08:30 to 11:00 America/Sao_Paulo (11:30Z to 14:00Z)
 const busyResult=service.previewOutage({
  outageStart:'2026-06-15T11:30:00Z',
  outageEnd:'2026-06-15T14:00:00Z'
 });
 assert.equal(busyResult.readOnly,true);
 assert.equal(busyResult.summary.missedRecurringCount,3);
 assert.equal(busyResult.summary.skippedBusyCount,1);
 assert.equal(busyResult.summary.recoveryDispatchCount,0);

 // Without busy job, one-shot is recovered at outage end
 const freeResult=service.previewOutage({
  outageStart:'2026-06-15T11:30:00Z',
  outageEnd:'2026-06-15T14:00:00Z',
  activeRoutineIds:[]
 });
 assert.equal(freeResult.summary.recoveryDispatchCount,1);
 assert.equal(freeResult.recoveryDispatches[0].routineId,'r-once-follow');
 assert.match(freeResult.outage.formattedStart,/15\/06\/2026 08:30/);
});

test('explainIssue and validation provide friendly explanations for configuration errors',()=>{
 const service=createRoutinePreviewService({
  getState:()=>({
   routines:[
    {id:'bad-cron',name:'Cron Quebrado',enabled:true,cron:'99 * *',prompt:'x'},
    {id:'feb-30',name:'30 de Fevereiro',enabled:true,cron:'0 9 30 2 *',prompt:'x'},
    {id:'bad-tz',name:'Fuso Inválido',enabled:true,timezone:'Mars/Olympus',cron:'0 9 * * *',prompt:''}
   ]
  })
 });
 const report=service.previewSchedule({from:BASE_TIME,hours:24});
 assert.equal(report.validation.valid,false);
 const codes=new Set(report.validation.errors.map(e=>e.code));
 assert.ok(codes.has('INVALID_CRON'));
 assert.ok(codes.has('IMPOSSIBLE_CALENDAR_DATE'));
 assert.ok(codes.has('INVALID_TIMEZONE'));
 for(const err of report.validation.errors){
  assert.ok(err.title.length>0);
  assert.ok(err.explanation.length>0);
  assert.ok(err.suggestion.length>0);
 }
 const unknown=explainIssue({code:'CUSTOM_UNKNOWN',message:'detalhe'});
 assert.equal(unknown.explanation,'detalhe');
});

test('HTTP handler integration: serves read-only preview endpoints and enforces POST/JSON/size guards',async()=>{
 const state=sampleState();
 const service=createRoutinePreviewService({getState:()=>state});
 const handler=createRoutinePreviewHandler(service,{maxBodyBytes:4096});

 const server=http.createServer(async(req,res)=>{
  const handled=await handler(req,res);
  if(!handled){
   res.statusCode=404;
   res.end('not found');
  }
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const {port}=server.address();
 const base=`http://127.0.0.1:${port}`;

 try{
  // GET rejected with 405
  const getRes=await fetch(`${base}/api/routines/preview`);
  assert.equal(getRes.status,405);

  // Unrelated route passes through
  const otherRes=await fetch(`${base}/api/other`);
  assert.equal(otherRes.status,404);

  // POST /api/routines/preview
  const prevRes=await fetch(`${base}/api/routines/preview`,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify({from:BASE_TIME,hours:24})
  });
  assert.equal(prevRes.status,200);
  const prevData=await prevRes.json();
  assert.equal(prevData.readOnly,true);
  assert.equal(prevData.displayTimezone,'America/Sao_Paulo');
  assert.ok(prevData.overlaps.exactCollisionCount>=1);

  // POST /api/routines/preview/change
  const changeRes=await fetch(`${base}/api/routines/preview/change`,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify({
    candidate:{...state.routines[1],schedule:{kind:'weekly',days:[1,2,3,4,5],hours:[11],minute:0}},
    from:BASE_TIME,
    hours:24
   })
  });
  assert.equal(changeRes.status,200);
  const changeData=await changeRes.json();
  assert.equal(changeData.diff.shifted[0].deltaMinutes,120);

  // POST /api/routines/preview/outage
  const outageRes=await fetch(`${base}/api/routines/preview/outage`,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify({
    outageStart:'2026-06-15T11:30:00Z',
    outageEnd:'2026-06-15T14:00:00Z'
   })
  });
  assert.equal(outageRes.status,200);
  const outageData=await outageRes.json();
  assert.equal(outageData.summary.missedRecurringCount,3);

  // Invalid JSON -> 400
  const badJsonRes=await fetch(`${base}/api/routines/preview`,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:'{not-json'
  });
  assert.equal(badJsonRes.status,400);

  // Oversized payload -> 413
  const bigRes=await fetch(`${base}/api/routines/preview`,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify({pad:'x'.repeat(5000)})
  });
  assert.equal(bigRes.status,413);
 }finally{
  await new Promise(resolve=>server.close(resolve));
 }
});

// Minimal DOM harness for UI integration tests
function makeFakeDom(){
 class FakeElement{
  constructor(tag,attrs={}){
   this.tag=tag;
   this.attrs={...attrs};
   this.children=[];
   this.listeners=new Map();
   this.value=attrs.value??'';
   this.checked=false;
   this.valueAsNumber=Number(attrs.value??0);
   this._text='';
  }
  get textContent(){
   if(this.children.length===0)return this._text;
   return this._text+this.children.map(c=>typeof c==='string'?c:c.textContent).join('');
  }
  set textContent(v){this._text=String(v??'');this.children=[];}
  append(...items){
   for(const item of items){
    if(item===null||item===undefined||item==='')continue;
    this.children.push(item);
   }
  }
  replaceChildren(...items){this.children=[];this._text='';this.append(...items);}
  addEventListener(type,fn){
   if(!this.listeners.has(type))this.listeners.set(type,[]);
   this.listeners.get(type).push(fn);
  }
  dispatch(type){
   for(const fn of this.listeners.get(type)||[])fn();
  }
  querySelector(sel){return this.querySelectorAll(sel)[0]||null;}
  querySelectorAll(sel){
   const out=[];
   const walk=node=>{
    for(const c of node.children){
     if(typeof c==='string')continue;
     if(matches(c,sel))out.push(c);
     walk(c);
    }
   };
   walk(this);
   return out;
  }
 }
 function matches(node,sel){
  if(sel.startsWith('input[type="')){
   const type=sel.slice(12,-2);
   return node.tag==='input'&&node.attrs.type===type;
  }
  return node.tag===sel;
 }
 const el=(tag,attrs={},...children)=>{
  const node=new FakeElement(tag,attrs);
  node.append(...children);
  return node;
 };
 const button=(label,onclick)=>{
  const b=el('button',{type:'button'},label);
  b.onclick=onclick;
  return b;
 };
 const t=(s,vars={})=>String(s).replace(/\{(\w+)\}/g,(_,k)=>vars[k]??'');
 return {el,button,t};
}

test('previewSchedule respects exact windowHours, populates localSlot, and maps burst windows accurately',()=>{
 const state=sampleState();
 const service=createRoutinePreviewService({getState:()=>state});
 const report=service.previewSchedule({from:BASE_TIME,hours:24,burstWindowMinutes:5,burstThreshold:3});
 assert.equal(report.window.durationHours,24);
 assert.ok(report.upcomingRuns[0].routineLocalSlot);
 assert.ok(report.overlaps.burstWindowCount>=1);
 assert.ok(report.overlaps.burstWindows[0].count>=3);
 assert.notEqual(report.overlaps.burstWindows[0].start,report.overlaps.burstWindows[0].end);
});

test('previewChange normalizes persisted cron and dispatchedAt on reschedule and populates fromAt/toAt',()=>{
 const state={
  timezone:'America/Sao_Paulo',
  routines:[
   {
    id:'r-persisted',
    name:'Com Cron Persistido',
    agentId:'general-manager',
    enabled:true,
    timezone:'America/Sao_Paulo',
    cron:'0 9 * * 1-5',
    schedule:{kind:'weekly',days:[1,2,3,4,5],hours:[9],minute:0},
    prompt:'ok'
   },
   {
    id:'r-dispatched-once',
    name:'Única Já Disparada',
    agentId:'general-manager',
    enabled:true,
    timezone:'America/Sao_Paulo',
    dispatchedAt:'2026-06-14T12:00:00.000Z',
    schedule:{kind:'once',at:'2026-06-14T12:00:00.000Z'},
    prompt:'ok'
   }
  ],
  jobs:[]
 };
 const service=createRoutinePreviewService({getState:()=>state});
 const res=service.previewChange({
  ...state.routines[0],
  schedule:{kind:'weekly',days:[1,2,3,4,5],hours:[11],minute:0}
 },{from:BASE_TIME,hours:48});
 assert.ok(res.diff.shifted.length>=2);
 assert.equal(res.diff.shifted[0].deltaMinutes,120);
 assert.ok(res.diff.shifted[0].fromAt);
 assert.ok(res.diff.shifted[0].toAt);
 assert.equal(res.truncated,false);

 // Unchanged dispatched once routine preserves dispatchedAt (no spurious upcoming run)
 const unchangedOnce=service.previewChange({
  ...state.routines[1]
 },{from:BASE_TIME,hours:48});
 assert.equal(unchangedOnce.upcomingRuns.length,0);

 // Rescheduling a previously dispatched once routine should preview the new run
 const onceRes=service.previewChange({
  ...state.routines[1],
  schedule:{kind:'once',at:'2026-06-15T15:00:00.000Z'}
 },{from:BASE_TIME,hours:48});
 assert.equal(onceRes.upcomingRuns.length,1);

 // Outage exceeding 31 days is rejected even with explicit outageEnd
 assert.throws(()=>service.previewOutage({
  outageStart:'2026-06-01T00:00:00Z',
  outageEnd:'2026-08-15T00:00:00Z'
 }),/31 dias/);
});

test('UI integration: createRoutinePreviewPanel and attachRoutineEditorPreview render runs, conflicts, outage, and diffs',async()=>{
 const state=sampleState();
 const service=createRoutinePreviewService({getState:()=>state});
 const {el,button,t}=makeFakeDom();

 const client={
  previewSchedule:opts=>Promise.resolve(service.previewSchedule({...opts,from:BASE_TIME})),
  previewChange:(cand,opts)=>Promise.resolve(service.previewChange(cand,{...opts,from:BASE_TIME})),
  previewOutage:opts=>Promise.resolve(service.previewOutage({
   ...opts,
   outageStart:'2026-06-15T11:30:00Z',
   outageEnd:'2026-06-15T14:00:00Z'
  }))
 };

 // 1. Full preview panel
 const panel=createRoutinePreviewPanel({
  routines:state.routines,
  jobs:state.jobs,
  timezone:'America/Sao_Paulo',
  agentId:'general-manager',
  el,
  button,
  t,
  client
 });
 await panel._ready;
 const panelText=panel.textContent;
 assert.match(panelText,/Somente leitura/);
 assert.match(panelText,/Próximas execuções \(America\/Sao_Paulo\)/);
 assert.match(panelText,/Resumo Matinal/);
 assert.match(panelText,/Colisões exatas:/);

 // Trigger outage simulation
 await panel._runOutage(2);
 assert.match(panel.textContent,/Recorrentes perdidas: 3/);

 // 2. Live editor preview
 const fakeEditor=el('div',{class:'routine-editor'});
 const textarea=el('textarea',{},'Revisar caixa');
 const select=el('select',{value:'weekly'});
 const dayFs=el('fieldset');
 for(let i=0;i<7;i++){
  const cb=el('input',{type:'checkbox'});
  cb.checked=i>=1&&i<=5;
  dayFs.append(cb);
 }
 const hourFs=el('fieldset');
 for(let i=0;i<24;i++){
  const cb=el('input',{type:'checkbox'});
  cb.checked=i===10; // Changed from 09h to 10h
  hourFs.append(cb);
 }
 const minuteInput=el('input',{type:'number',value:0});
 fakeEditor.append(textarea,select,dayFs,hourFs,minuteInput);

 const editorPreview=attachRoutineEditorPreview(fakeEditor,{
  routine:state.routines[1],
  timezone:'America/Sao_Paulo',
  el,
  t,
  client,
  debounceMs:0
 });
 await editorPreview._ready;
 await editorPreview._update(true);
 const editorText=editorPreview.textContent;
 assert.match(editorText,/Mudanças de horário \(antes vs\. depois\)/);
 assert.match(editorText,/\+60 min/);
});
