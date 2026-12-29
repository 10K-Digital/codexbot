import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {
 collectRoutineRuns,
 filterRoutineRuns,
 summarizeRoutineRuns,
 formatDuration,
 sanitizeErrorText,
 renderRoutineSummaryStrip,
 renderRoutineHistoryPanel
} from '../dist/routine-history.mjs';

function makeDom(){
 const el=(tag,attrs={},...children)=>{
  const node={tag,attrs:{...attrs},children:[],value:attrs.value||'',selected:false,onchange:null,onclick:null,
   append(...items){for(const item of items)if(item!==undefined&&item!==null&&item!==false)this.children.push(item);},
   text(){return this.children.map(c=>typeof c==='string'?c:c.text()).join(' ');}
  };
  node.append(...children);
  return node;
 };
 const button=(label,onclick,cls='')=>el('button',{class:cls,onclick},label);
 return {el,button};
}

function findAll(node,predicate,out=[]){
 if(!node||typeof node!=='object')return out;
 if(predicate(node))out.push(node);
 for(const c of node.children||[])findAll(c,predicate,out);
 return out;
}

test('routine history is concise while executor and retries retain the complete instructions',()=>{
 const source=fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8'),messages=[];
 const ctx={recovery:{busy:false},state:{jobs:[],routines:[{id:'r',name:'Check de delegações GM'}]},byAgent:new Map([['a',{}]]),attachments:{get(){},publicFile(){}},safeText:x=>x,randomUUID:()=>String(messages.length),timestamp:()=>new Date().toISOString(),message:(agentId,role,text,extra)=>messages.push({agentId,role,text,...extra}),persist(){},pump(){}};
 vm.createContext(ctx);vm.runInContext(source.slice(source.indexOf('function enqueue('),source.indexOf('const failureMemory=')),ctx);
 const prompt='Instruções completas e detalhadas\nPasso 1\nPasso 2';
 const job=ctx.enqueue('a',prompt,{routineId:'r',from:'Rotina: Check de delegações GM'});
 assert.equal(job.text,prompt);assert.equal(messages[0].text,'Executando rotina Check de delegações GM…');assert.equal(messages[0].role,'system');assert.equal(messages[0].jobId,job.id);
 ctx.enqueue('a','Mensagem comum');assert.equal(messages[1].text,'Mensagem comum');assert.equal(messages[1].role,'user');
 ctx.enqueue('a',prompt,{routineId:'r',suppressUser:true});assert.equal(messages.length,2);
});

test('collectRoutineRuns extracts routine and native feedback runs, bounds retention, and redacts secrets',()=>{
 const now=Date.parse('2026-12-29T18:00:00Z');
 const jobs=[
  {id:'chat-1',agentId:'gm',text:'Oi',status:'completed',createdAt:'2026-12-29T17:00:00Z'},
  {id:'run-1',agentId:'gm',routineId:'r1',conversationId:'gm',text:'SECRET PROMPT',threadId:'t-1',status:'completed',createdAt:'2026-12-29T15:00:00Z',startedAt:'2026-12-29T15:00:02Z',finishedAt:'2026-12-29T15:00:47Z',attempts:[{number:1,status:'completed'}]},
  {id:'run-2',agentId:'gm',routineId:'r1',conversationId:'thread:abc',status:'failed',createdAt:'2026-12-29T16:00:00Z',startedAt:'2026-12-29T16:00:00Z',finishedAt:'2026-12-29T16:02:05Z',error:'Auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret and sk-1234567890abcdef',attempts:[{number:1,status:'failed'},{number:2,status:'failed'}]},
  {id:'run-3',agentId:'general-manager',feedbackReview:'batch-1',conversationId:'general-manager',status:'running',createdAt:'2026-12-29T17:59:00Z',startedAt:'2026-12-29T17:59:30Z'},
  {id:'run-4',agentId:'deleted-agent',routineId:'r2',conversationId:'deleted-agent',status:'interrupted',createdAt:'2026-12-29T14:00:00Z'}
 ];
 const runs=collectRoutineRuns({
  jobs,
  routines:[{id:'r1',name:'Resumo diário'}],
  messages:[{id:'m1',jobId:'run-1'},{id:'m2',jobId:'run-2'},{id:'m3',jobId:'run-4'}],
  agents:[{id:'gm',name:'GM'},{id:'general-manager',name:'General Manager'}],
  messageThreads:[{id:'thread:abc'}],
  maxRuns:3,
  now
 });
 assert.equal(runs.length,3);
 assert.deepEqual(runs.map(r=>r.id),['run-3','run-2','run-1']);
 assert.equal(runs[0].routineId,'codexbot-feedback-review');
 assert.equal(runs[0].durationMs,30000);
 assert.equal(runs[0].hasConversation,false);
 assert.equal(runs[1].durationMs,125000);
 assert.equal(runs[1].hasConversation,true);
 assert.equal(runs[1].conversationId,'thread:abc');
 assert.equal(runs[1].attemptsCount,2);
 assert.ok(runs[1].error.includes('Bearer [redacted]'));
 assert.ok(!runs[1].error.includes('sk-1234567890abcdef'));
 assert.equal(runs[2].durationMs,45000);
 assert.equal(runs[2].hasConversation,true);
 assert.equal('text' in runs[2],false);
 assert.equal('threadId' in runs[2],false);
});

test('filterRoutineRuns and summarizeRoutineRuns compute filters, success rate, and consecutive failures',()=>{
 const now=Date.parse('2026-12-29T18:00:00Z');
 const runs=[
  {id:'5',routineId:'r1',agentId:'gm',status:'running',createdAt:'2026-12-29T17:55:00Z',durationMs:5000},
  {id:'4',routineId:'r1',agentId:'gm',status:'failed',createdAt:'2026-12-29T17:00:00Z',durationMs:20000,error:'Timeout'},
  {id:'3',routineId:'r1',agentId:'gm',status:'failed',createdAt:'2026-12-29T12:00:00Z',durationMs:40000,error:'Network'},
  {id:'2',routineId:'r1',agentId:'gm',status:'completed',createdAt:'2026-12-25T10:00:00Z',durationMs:60000},
  {id:'1',routineId:'r2',agentId:'ops',status:'completed',createdAt:'2026-11-01T10:00:00Z',durationMs:10000}
 ];
 assert.equal(filterRoutineRuns(runs,{routineId:'r1',period:'24h',now}).length,3);
 assert.equal(filterRoutineRuns(runs,{status:'failed',period:'7d',now}).length,2);
 assert.equal(filterRoutineRuns(runs,{status:'active',now}).length,1);
 assert.equal(filterRoutineRuns(runs,{agentId:'ops',period:'30d',now}).length,0);

 const summary=summarizeRoutineRuns(filterRoutineRuns(runs,{routineId:'r1',now}));
 assert.equal(summary.total,4);
 assert.equal(summary.terminal,3);
 assert.equal(summary.completed,1);
 assert.equal(summary.failed,2);
 assert.equal(summary.active,1);
 assert.equal(summary.successRate,33);
 assert.equal(summary.consecutiveFailures,2);
 assert.equal(summary.avgDurationMs,40000);
 assert.equal(formatDuration(summary.avgDurationMs),'40s');
 assert.equal(formatDuration(125000),'2m 5s');
 assert.equal(formatDuration(null),'—');
 assert.equal(sanitizeErrorText('   '),null);
});

test('renderRoutineSummaryStrip and renderRoutineHistoryPanel render metrics, errors, filters, and conversation link',()=>{
 const {el,button}=makeDom();
 const runs=[
  {id:'r-fail',routineId:'r1',routineName:'Resumo',agentId:'gm',conversationId:'gm',hasConversation:true,status:'failed',createdAt:'2026-12-29T17:00:00Z',durationMs:12000,error:'Erro de rede',attemptsCount:2},
  {id:'r-ok',routineId:'r1',routineName:'Resumo',agentId:'gm',conversationId:null,hasConversation:false,status:'completed',createdAt:'2026-12-29T16:00:00Z',durationMs:8000,error:null,attemptsCount:1}
 ];
 const strip=renderRoutineSummaryStrip(runs,{el});
 assert.ok(strip.text().includes('Falhou'));
 assert.ok(strip.text().includes('50%'));
 assert.ok(strip.text().includes('1 falhas consecutivas'));

 let changedFilter=null;
 let openedConversation=null;
 const panel=renderRoutineHistoryPanel({
  runs,
  agents:[{id:'gm',name:'GM'}],
  filters:{scope:'agent',status:'all',period:'all'},
  routineId:'all',
  agentId:'gm',
  showScopeFilter:true,
  onFilterChange:next=>{changedFilter=next;},
  onOpenConversation:id=>{openedConversation=id;},
  el,
  button,
  now:Date.parse('2026-12-29T18:00:00Z')
 });
 assert.ok(panel.text().includes('Erro de rede'));
 const openButtons=findAll(panel,n=>n.tag==='button'&&n.text().includes('Abrir conversa'));
 assert.equal(openButtons.length,1);
 openButtons[0].attrs.onclick();
 assert.equal(openedConversation,'gm');

 const selects=findAll(panel,n=>n.tag==='select');
 assert.equal(selects.length,3);
 selects[1].value='failed';
 selects[1].onchange();
 assert.deepEqual(changedFilter,{scope:'agent',status:'failed',period:'all'});
});

test('server.mjs serves routine-history.mjs and exposes routineRuns in snapshot',()=>{
 const source=fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
 assert.ok(source.includes("'/routine-history.mjs':'routine-history.mjs'"));
 assert.ok(source.includes('routineRuns:collectRoutineRuns('));
});
