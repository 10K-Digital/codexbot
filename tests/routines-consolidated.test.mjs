import test from 'node:test';
import assert from 'node:assert/strict';
import {
 readNumberInput,
 validateRoutinePrompt,
 validateRoutineSchedule
} from '../dist/schedule.mjs';
import {routineEditor} from '../dist/routine-editor.mjs';
import {
 attachRoutineEditorPreview,
 createRoutinePreviewPanel,
 readDraftFromEditor
} from '../dist/routine-preview.mjs';
import {formatTextReport,parseExportPayload,simulateOutageRecovery,validateRoutines} from '../routine-simulator.mjs';
import {createRoutinePreviewService} from '../routine-preview-service.mjs';

function makeDom(){
 const makeEl=(tag,attrs={},...children)=>{
  const listeners=new Map();
  const node={
   tagName:tag.toUpperCase(),
   attrs:{...attrs},
   children:[],
   parent:null,
   value:attrs.value!==undefined?String(attrs.value):'',
   checked:Boolean(attrs.checked),
   disabled:Boolean(attrs.disabled),
   textContent:'',
   get valueAsNumber(){
    if(this.attrs.type!=='number')return NaN;
    return this.value===''?NaN:Number(this.value);
   },
   setAttribute(k,v){this.attrs[k]=String(v);},
   getAttribute(k){return this.attrs[k]??null;},
   removeAttribute(k){delete this.attrs[k];},
   addEventListener(type,fn){
    if(!listeners.has(type))listeners.set(type,[]);
    listeners.get(type).push(fn);
   },
   dispatchEvent(ev){
    const event={target:this,...ev};
    let cur=this;
    while(cur){
     const handler=cur['on'+event.type];
     if(typeof handler==='function')handler(event);
     for(const fn of listeners.get(event.type)||[])fn(event);
     cur=cur.parent;
    }
   },
   append(...items){
    for(const item of items){
     if(item===null||item===undefined||item==='')continue;
     if(typeof item==='string'){
      this.children.push({tagName:'#TEXT',textContent:item,children:[]});
     }else{
      item.parent=this;
      this.children.push(item);
     }
    }
   },
   prepend(...items){
    for(const item of items.reverse()){
     if(item===null||item===undefined||item==='')continue;
     if(typeof item==='string'){
      this.children.unshift({tagName:'#TEXT',textContent:item,children:[]});
     }else{
      item.parent=this;
      this.children.unshift(item);
     }
    }
   },
   replaceChildren(...items){
    this.children=[];
    this.textContent='';
    this.append(...items);
   },
   querySelectorAll(sel){
    const out=[];
    const match=n=>{
     if(n.tagName==='#TEXT')return false;
     if(sel.startsWith('.'))return String(n.attrs.class||'').split(/\s+/).includes(sel.slice(1));
     const attrMatch=sel.match(/^([a-z]+)\[type="([^"]+)"\]$/i);
     if(attrMatch)return n.tagName===attrMatch[1].toUpperCase()&&n.attrs.type===attrMatch[2];
     return n.tagName===sel.toUpperCase();
    };
    const walk=n=>{
     for(const c of n.children||[]){
      if(match(c))out.push(c);
      walk(c);
     }
    };
    walk(this);
    return out;
   },
   querySelector(sel){return this.querySelectorAll(sel)[0]||null;}
  };
  if(children.length===1&&typeof children[0]==='string'){
   node.textContent=children[0];
   if(tag==='textarea')node.value=children[0];
  }else{
   node.append(...children);
  }
  return node;
 };
 const button=(label,onClick,cls)=>{
  const b=makeEl('button',{class:cls||''},label);
  b.onclick=onClick;
  return b;
 };
 const textOf=n=>{
  if(!n)return '';
  if(n.tagName==='#TEXT')return n.textContent||'';
  return (n.textContent||'')+(n.children||[]).map(textOf).join(' ');
 };
 return {el:makeEl,button,textOf};
}

test('unified validation helpers share identical rules across editor, preview, and simulator',()=>{
 assert.equal(readNumberInput({valueAsNumber:15,value:'15'}),15);
 assert.equal(readNumberInput({valueAsNumber:NaN,value:'20'}),20);
 assert.ok(Number.isNaN(readNumberInput({valueAsNumber:NaN,value:''})));
 assert.ok(Number.isNaN(readNumberInput(null)));

 assert.equal(validateRoutinePrompt('  Gerar relatório  '),'  Gerar relatório  ');
 assert.throws(()=>validateRoutinePrompt('   '),/Informe as instruções da rotina/);

 const weekly=validateRoutineSchedule({kind:'weekly',days:[1,3,5],hours:[9],minute:30});
 assert.equal(weekly.cron,'30 9 * * 1,3,5');
 assert.throws(()=>validateRoutineSchedule({kind:'weekly',days:[],hours:[9],minute:0}),/Selecione os dias da semana/);

 const simBad=validateRoutines([{id:'bad-1',name:'Bad',enabled:true,timezone:'America/Sao_Paulo',schedule:{kind:'weekly',days:[],hours:[9],minute:0}}]);
 assert.equal(simBad.ok,false);
 assert.equal(simBad.errors[0].code,'INVALID_SCHEDULE');
 assert.match(simBad.errors[0].message,/Selecione os dias da semana/);
});

test('PR #18 M1: candidate burst windows are preserved even after >50 global burst windows',async()=>{
 const from=Date.parse('2026-12-29T00:00:00Z');
 // 3 routines firing every hour for 72h -> 72 global burst windows (>50 cap)
 const state={
  timezone:'America/Sao_Paulo',
  routines:[
   {id:'g1',name:'Global 1',agentId:'a1',enabled:true,timezone:'UTC',cron:'0 * * * *'},
   {id:'g2',name:'Global 2',agentId:'a2',enabled:true,timezone:'UTC',cron:'0 * * * *'},
   {id:'g3',name:'Global 3',agentId:'a3',enabled:true,timezone:'UTC',cron:'0 * * * *'},
   {id:'cand',name:'Candidata',agentId:'a4',enabled:true,timezone:'UTC',cron:'30 23 * * *'}
  ]
 };
 const service=createRoutinePreviewService({getState:()=>state,defaultTimezone:'America/Sao_Paulo'});
 // Move candidate to day 3 at 05:00 UTC (after >50 hourly global bursts)
 const res=service.previewChange(
  {id:'cand',name:'Candidata',agentId:'a4',enabled:true,timezone:'UTC',cron:'0 5 * * *'},
  {from,hours:72,burstWindowMinutes:5,burstThreshold:3}
 );
 assert.ok(res.overlaps.burstWindowCount>50);
 assert.equal(res.overlaps.burstWindows.length,50);
 assert.ok(res.candidateBurstWindowCount>=3,'candidate burst count must be tracked beyond global 50-window cap');
 assert.ok(res.candidateBurstWindows.length>=3);
 assert.ok(res.candidateBurstWindows.every(b=>b.routines.some(r=>r.routineId==='cand')));
});

test('PR #18 L1: UI additional runs count uses total simulated count instead of 250-event slice',async()=>{
 const {el,button,textOf}=makeDom();
 const fakeRuns=Array.from({length:250},(_,i)=>({
  at:`2026-12-29T00:${String(i%60).padStart(2,'0')}:00Z`,
  displayFormatted:`29/12 00:${String(i%60).padStart(2,'0')}`,
  routineId:'r1',
  routineName:'R1',
  routineTimezone:'America/Sao_Paulo'
 }));
 const client={
  async previewSchedule(){
   return {
    readOnly:true,
    displayTimezone:'America/Sao_Paulo',
    summary:{totalRuns:600,truncated:false},
    validation:{valid:true,errors:[],warnings:[]},
    upcomingRuns:fakeRuns,
    overlaps:{hasConflicts:false,exactCollisionCount:0,burstWindowCount:0,exactCollisions:[],burstWindows:[]}
   };
  },
  async previewOutage(){return {outage:{},summary:{},missedRecurring:[],recoveryDispatches:[],skippedBusy:[]};}
 };
 const t=(s,p)=>p?Object.entries(p).reduce((acc,[k,v])=>acc.replaceAll(`{${k}}`,String(v)),s):s;
 const panel=createRoutinePreviewPanel({el,button,t,client,agentId:'a1'});
 await panel._ready;
 const txt=textOf(panel);
 assert.match(txt,/\+588 execuções adicionais na janela\./);
});

test('PR #18 L2: changing scope clears previous outage result and ignores stale in-flight outage',async()=>{
 const {el,button,textOf}=makeDom();
 let resolveFirstOutage;
 let outageCalls=0;
 const client={
  async previewSchedule(){
   return {
    readOnly:true,
    displayTimezone:'America/Sao_Paulo',
    summary:{totalRuns:0,truncated:false},
    validation:{valid:true,errors:[],warnings:[]},
    upcomingRuns:[],
    overlaps:{hasConflicts:false,exactCollisionCount:0,burstWindowCount:0,exactCollisions:[],burstWindows:[]}
   };
  },
  previewOutage(){
   outageCalls++;
   if(outageCalls===1){
    return new Promise(r=>{resolveFirstOutage=r;});
   }
   return Promise.resolve({
    outage:{formattedStart:'29/12 10:00',formattedEnd:'29/12 12:00'},
    summary:{missedRecurringCount:2,catchUpOnceCount:0,immediateAtRecoveryCount:0,skippedBusyCount:0},
    missedRecurring:[],
    recoveryDispatches:[],
    skippedBusy:[]
   });
  }
 };
 const t=(s,p)=>p?Object.entries(p).reduce((acc,[k,v])=>acc.replaceAll(`{${k}}`,String(v)),s):s;
 const panel=createRoutinePreviewPanel({el,button,t,client,agentId:'a1'});
 await panel._ready;
 const firstRun=panel._runOutage(2);
 const scopeSelect=panel.querySelector('select');
 scopeSelect.value='agent';
 scopeSelect.onchange();
 // Resolve stale outage from previous scope
 resolveFirstOutage({
  outage:{formattedStart:'OLD_START',formattedEnd:'OLD_END'},
  summary:{missedRecurringCount:99,catchUpOnceCount:0,immediateAtRecoveryCount:0,skippedBusyCount:0},
  missedRecurring:[],
  recoveryDispatches:[],
  skippedBusy:[]
 });
 await firstRun;
 const outageOutput=panel.querySelector('.preview-outage-output');
 assert.equal(textOf(outageOutput).trim(),'','stale outage result must not render after scope change');
});

test('PR #17 L1 & L2: simulateOutageRecovery exposes truncated flag and uses outage-specific window cap message',()=>{
 const state={
  timezone:'UTC',
  routines:[{id:'every-min',name:'Every Min',agentId:'a1',enabled:true,timezone:'UTC',cron:'* * * * *'}]
 };
 const res=simulateOutageRecovery(state,{
  outageStart:'2026-12-29T00:00:00Z',
  outageEnd:'2026-12-29T02:00:00Z',
  maxEvents:10
 });
 assert.equal(res.truncated,true);
 assert.equal(res.missedRecurring.length,10);

 const resFull=simulateOutageRecovery(state,{
  outageStart:'2026-12-29T00:00:00Z',
  outageEnd:'2026-12-29T00:05:00Z',
  maxEvents:10
 });
 assert.equal(resFull.truncated,false);

 assert.throws(
  ()=>simulateOutageRecovery(state,{
   outageStart:'2026-01-01T00:00:00Z',
   outageEnd:'2027-06-01T00:00:00Z'
  }),
  /Janela de indisponibilidade excede o limite máximo de 366 dias\./
 );
});

test('integration: routineEditor + attachRoutineEditorPreview + service stay read-only and share validation',async()=>{
 const {el,button,textOf}=makeDom();
 const baseState={
  timezone:'America/Sao_Paulo',
  routines:[
   {id:'r1',name:'Rotina 1',agentId:'a1',enabled:true,timezone:'America/Sao_Paulo',cron:'0 9 * * 1,2,3,4,5',prompt:'Enviar resumo'},
   {id:'r2',name:'Rotina 2',agentId:'a1',enabled:true,timezone:'America/Sao_Paulo',cron:'0 10 * * 1,2,3,4,5',prompt:'Revisar fila'}
  ]
 };
 const stateSnapshot=JSON.stringify(baseState);
 const service=createRoutinePreviewService({getState:()=>baseState,defaultTimezone:'America/Sao_Paulo'});
 const client={
  previewSchedule:opts=>Promise.resolve(service.previewSchedule(opts)),
  previewChange:(candidate,opts)=>Promise.resolve(service.previewChange(candidate,{...opts,from:Date.parse('2026-12-29T08:00:00-03:00')})),
  previewOutage:opts=>Promise.resolve(service.previewOutage(opts))
 };

 let saveCalls=0;
 const editor=routineEditor(baseState.routines[0],{
  el,
  button,
  t:s=>s,
  timezone:'America/Sao_Paulo',
  save:async()=>{saveCalls++;}
 });
 const preview=attachRoutineEditorPreview(editor,{
  routine:baseState.routines[0],
  timezone:'America/Sao_Paulo',
  el,
  t:s=>s,
  client,
  debounceMs:0
 });
 await preview._ready;
 assert.equal(saveCalls,0);
 assert.equal(JSON.stringify(baseState),stateSnapshot,'preview must never mutate state');

 // Clear prompt -> editor blocks save with unified message
 const textarea=editor.querySelector('textarea');
 textarea.value='   ';
 const submitBtn=editor.querySelector('button');
 await submitBtn.onclick();
 assert.equal(saveCalls,0);
 assert.match(textOf(editor),/Informe as instruções da rotina\./);

 // Invalid empty minute input -> readDraftFromEditor preserves NaN just like routineEditor
 const numbers=editor.querySelectorAll('input[type="number"]');
 numbers[numbers.length-1].value='';
 const draft=readDraftFromEditor(editor,baseState.routines[0],'America/Sao_Paulo',{scheduleChanged:true});
 assert.ok(Number.isNaN(draft.schedule.minute));
 assert.equal(JSON.stringify(baseState),stateSnapshot,'read-only guarantee preserved after edits');
});

test('review M1: simultaneous burst includes candidate even when ordered last at the same timestamp',()=>{
 const from=Date.parse('2026-12-29T00:00:00Z');
 const state={
  timezone:'UTC',
  routines:[
   {id:'a',name:'A',agentId:'a1',enabled:true,timezone:'UTC',cron:'0 9 * * *',prompt:'a'},
   {id:'b',name:'B',agentId:'a2',enabled:true,timezone:'UTC',cron:'0 9 * * *',prompt:'b'},
   {id:'c',name:'C',agentId:'a3',enabled:true,timezone:'UTC',cron:'0 9 * * *',prompt:'c'},
   {id:'z',name:'Z',agentId:'a4',enabled:true,timezone:'UTC',cron:'0 10 * * *',prompt:'z'}
  ]
 };
 const service=createRoutinePreviewService({getState:()=>state,defaultTimezone:'UTC'});
 const res=service.previewChange(
  {id:'z',name:'Z',agentId:'a4',enabled:true,timezone:'UTC',cron:'0 9 * * *',prompt:'z'},
  {from,hours:24,burstWindowMinutes:5,burstThreshold:3}
 );
 assert.equal(res.candidateBurstWindowCount,1);
 assert.equal(res.candidateBurstWindows.length,1);
 assert.equal(res.candidateBurstWindows[0].count,4);
 assert.ok(res.candidateBurstWindows[0].routines.some(r=>r.routineId==='z'));
});

test('review M2: parseExportPayload preserves activeRoutineIds across re-normalization (CLI outage)',()=>{
 const rawState={
  timezone:'UTC',
  routines:[
   {id:'once-busy',name:'Once Busy',agentId:'a1',enabled:true,timezone:'UTC',schedule:{kind:'once',at:'2026-12-29T01:00:00Z'}}
  ],
  jobs:[
   {id:'j1',routineId:'once-busy',status:'running'}
  ]
 };
 const parsedOnce=parseExportPayload(rawState);
 const parsedTwice=parseExportPayload(parsedOnce);
 assert.deepEqual(parsedTwice.activeRoutineIds,['once-busy']);

 const outage=simulateOutageRecovery(parsedOnce,{
  outageStart:'2026-12-29T00:00:00Z',
  outageEnd:'2026-12-29T02:00:00Z'
 });
 assert.equal(outage.deferredBusy.length,1);
 assert.equal(outage.deferredBusy[0].routineId,'once-busy');
});

test('review L1 & L2: empty prompt invalidates online preview and outage truncation notice renders in UI and text report',async()=>{
 const state={
  timezone:'UTC',
  routines:[{id:'r1',name:'R1',agentId:'a1',enabled:true,timezone:'UTC',cron:'0 9 * * *',prompt:'ok'}]
 };
 const service=createRoutinePreviewService({getState:()=>state,defaultTimezone:'UTC'});
 const res=service.previewChange(
  {id:'r1',name:'R1',agentId:'a1',enabled:true,timezone:'UTC',cron:'0 9 * * *',prompt:'   '},
  {from:Date.parse('2026-12-29T00:00:00Z'),hours:24}
 );
 assert.equal(res.validation.valid,false);
 assert.ok(res.validation.errors.some(e=>e.code==='EMPTY_PROMPT'));

 const textReport=formatTextReport(
  {window:{from:'2026-12-29T00:00:00Z',to:'2026-12-29T02:00:00Z',durationHours:2},defaultTimezone:'UTC',validation:{ok:true,validCount:1,errors:[],warnings:[]},events:[],truncated:false,analysis:{totalEvents:0,truncated:false,collisions:[],agentCollisions:[],concurrency:{estimatedDurationMinutes:5,limit:2,peak:0,peakAt:null,peakRoutineIds:[],peakByAgent:{},skippedWhileBusy:[],overLimitCount:0,overLimitWindows:[]},neverFires:[],excessiveFrequency:[],dstDeduplicated:[]}},
  {outageStart:'2026-12-29T00:00:00Z',outageEnd:'2026-12-29T02:00:00Z',durationMinutes:120,truncated:true,missedRecurring:[],catchUpOnce:[],immediateAtRecovery:[],deferredBusy:[]}
 );
 assert.match(textReport,/truncated at the event cap/i);

 const {el,button,textOf}=makeDom();
 const client={
  async previewSchedule(){return {readOnly:true,displayTimezone:'UTC',summary:{totalRuns:0,truncated:false},validation:{valid:true,errors:[],warnings:[]},upcomingRuns:[],overlaps:{hasConflicts:false,exactCollisionCount:0,burstWindowCount:0,exactCollisions:[],burstWindows:[]}};},
  async previewOutage(){return {readOnly:true,truncated:true,outage:{formattedStart:'s',formattedEnd:'e'},summary:{missedRecurringCount:10,catchUpOnceCount:0,immediateAtRecoveryCount:0,skippedBusyCount:0,truncated:true},missedRecurring:[],recoveryDispatches:[],skippedBusy:[]};}
 };
 const panel=createRoutinePreviewPanel({el,button,client,agentId:'a1'});
 await panel._ready;
 await panel._runOutage(2);
 assert.match(textOf(panel),/truncada pelo limite máximo de eventos/i);
});
