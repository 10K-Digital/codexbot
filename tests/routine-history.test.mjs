import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';
import {
 collectRoutineRuns,
 filterRoutineRuns,
 summarizeRoutineRuns,
 displayDurationMs,
 formatDuration,
 sanitizeErrorText,
 renderRoutineSummaryStrip,
 renderRoutineHistoryPanel
} from '../dist/routine-history.mjs';

// Matches dist/app.js el(tag, attrs, text): only a single text 3rd argument, never child nodes.
function makeDom(){
 const el=(tag,attrs={},text)=>{
  if(text!==undefined&&text!==null&&typeof text==='object')throw TypeError('el() only accepts text as 3rd argument; use append() for child nodes');
  const node={tag,attrs:{...attrs},children:[],textContent:text===undefined||text===null?'':String(text),value:attrs.value||'',selected:false,onchange:null,onclick:null,
   append(...items){for(const item of items)if(item!==undefined&&item!==null&&item!==false)this.children.push(item);},
   text(){return [this.textContent,...this.children.map(c=>typeof c==='string'?c:c.text())].filter(Boolean).join(' ');}
  };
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

test('collectRoutineRuns extracts routine and native feedback runs, bounds per-routine retention, preserves first attempt start, and redacts secrets',()=>{
 const now=Date.parse('2026-12-29T18:00:00Z');
 const jobs=[
  {id:'chat-1',agentId:'gm',text:'Oi',status:'completed',createdAt:'2026-12-29T17:00:00Z'},
  {id:'run-1',agentId:'gm',routineId:'r1',conversationId:'gm',text:'SECRET PROMPT',threadId:'t-1',status:'completed',createdAt:'2026-12-29T15:00:00Z',startedAt:'2026-12-29T15:00:02Z',finishedAt:'2026-12-29T15:00:47Z',attempts:[{number:1,startedAt:'2026-12-29T15:00:02Z',status:'completed'}]},
  {id:'run-2',agentId:'gm',routineId:'r1',conversationId:'thread:abc',status:'failed',createdAt:'2026-12-29T16:00:00Z',startedAt:'2026-12-29T16:01:00Z',finishedAt:'2026-12-29T16:02:05Z',error:'Auth failed https://user:pass@api.example.com?api_key=mysecret123 Bearer eyJhbGciOiJIUzI1NiJ9.secret sk-1234567890abcdef',attempts:[{number:1,startedAt:'2026-12-29T16:00:00Z',status:'failed'},{number:2,startedAt:'2026-12-29T16:01:00Z',status:'failed'}]},
  {id:'run-3',agentId:'general-manager',feedbackReview:'batch-1',conversationId:'general-manager',status:'running',createdAt:'2026-12-29T17:59:00Z',startedAt:'2026-12-29T17:59:30Z'},
  {id:'run-4',agentId:'gm',routineId:'r1',conversationId:'gm',status:'completed',createdAt:'2026-12-29T14:00:00Z',startedAt:'2026-12-29T14:00:00Z',finishedAt:'2026-12-29T14:00:10Z'},
  {id:'run-5',agentId:'gm',routineId:'r2',conversationId:'gm',status:'completed',createdAt:'2026-12-29T13:00:00Z',startedAt:'2026-12-29T13:00:00Z',finishedAt:'2026-12-29T13:00:15Z'}
 ];
 const runs=collectRoutineRuns({
  jobs,
  routines:[{id:'r1',name:'Resumo diário'},{id:'r2',name:'Relatório semanal'}],
  messages:[{id:'m1',jobId:'run-1'},{id:'m2',jobId:'run-2'},{id:'m5',jobId:'run-5'}],
  agents:[{id:'gm',name:'GM'},{id:'general-manager',name:'General Manager'}],
  messageThreads:[{id:'thread:abc'}],
  maxPerRoutine:2,
  maxRuns:10
 });
 // r1 capped to 2 most recent (run-2, run-1), while r2 (run-5) and feedback (run-3) are preserved
 assert.deepEqual(runs.map(r=>r.id),['run-3','run-2','run-1','run-5']);
 assert.equal(runs[0].routineId,'codexbot-feedback-review');
 // Active run keeps stable durationMs: null in snapshot, computed on display
 assert.equal(runs[0].durationMs,null);
 assert.equal(displayDurationMs(runs[0],now),30000);
 assert.equal(runs[0].hasConversation,false);
 // Retry run uses first attempt startedAt (16:00:00 -> 16:02:05 = 125000ms)
 assert.equal(runs[1].durationMs,125000);
 assert.equal(runs[1].hasConversation,true);
 assert.equal(runs[1].conversationId,'thread:abc');
 assert.equal(runs[1].messageId,'m2');
 assert.equal(runs[1].attemptsCount,2);
 assert.ok(runs[1].error.includes('https://[redacted]@api.example.com'));
 assert.ok(runs[1].error.includes('api_key=[redacted]'));
 assert.ok(runs[1].error.includes('Bearer [redacted]'));
 assert.ok(!runs[1].error.includes('sk-1234567890abcdef'));
 assert.equal('text' in runs[2],false);
 assert.equal('threadId' in runs[2],false);
});

test('filterRoutineRuns rejects future timestamps and summarizeRoutineRuns computes consecutive failures per routine',()=>{
 const now=Date.parse('2026-12-29T18:00:00Z');
 const runs=[
  {id:'future',routineId:'r1',agentId:'gm',status:'completed',createdAt:'2026-12-30T10:00:00Z',durationMs:5000},
  {id:'5',routineId:'r1',agentId:'gm',status:'running',createdAt:'2026-12-29T17:55:00Z',startedAt:'2026-12-29T17:55:00Z',durationMs:null},
  {id:'4',routineId:'r1',agentId:'gm',status:'failed',createdAt:'2026-12-29T17:00:00Z',durationMs:20000,error:'Timeout'},
  {id:'3',routineId:'r2',agentId:'gm',status:'failed',createdAt:'2026-12-29T16:30:00Z',durationMs:10000,error:'Other routine'},
  {id:'2',routineId:'r1',agentId:'gm',status:'completed',createdAt:'2026-12-29T12:00:00Z',durationMs:40000},
  {id:'1',routineId:'r1',agentId:'gm',status:'failed',createdAt:'2026-12-25T10:00:00Z',durationMs:60000}
 ];
 // Period filter excludes future timestamp
 assert.equal(filterRoutineRuns(runs,{routineId:'r1',period:'24h',now}).length,3);
 assert.equal(filterRoutineRuns(runs,{status:'active',now}).length,1);

 // Multi-routine summary computes consecutive failures per routine (max(1, 1) = 1, NOT 2)
 const overview=summarizeRoutineRuns(filterRoutineRuns(runs,{period:'7d',now}));
 assert.equal(overview.consecutiveFailures,1);
 assert.equal(overview.successRate,25);
 assert.equal(formatDuration(125000),'2m 5s');
 assert.equal(formatDuration(null),'—');
 assert.equal(sanitizeErrorText('   '),null);
 const redactedJson=sanitizeErrorText('Failed: {"password":"example-value","token":"abc def"} auth=\'top secret\'');
 assert.ok(!redactedJson.includes('example-value'));
 assert.ok(!redactedJson.includes('abc def'));
 assert.ok(!redactedJson.includes('top secret'));
});

test('renderRoutineSummaryStrip and renderRoutineHistoryPanel work with real el() contract and keep KPIs accurate under status filter',()=>{
 const {el,button}=makeDom();
 const now=Date.parse('2026-12-29T18:00:00Z');
 const runs=[
  {id:'r-fail-2',routineId:'r1',routineName:'Resumo',agentId:'gm',conversationId:'gm',messageId:'m-fail-2',hasConversation:true,status:'failed',createdAt:'2026-12-29T17:00:00Z',durationMs:12000,error:'Erro de rede',attemptsCount:2},
  {id:'r-ok',routineId:'r1',routineName:'Resumo',agentId:'gm',conversationId:null,messageId:null,hasConversation:false,status:'completed',createdAt:'2026-12-29T16:00:00Z',durationMs:8000,error:null,attemptsCount:1},
  {id:'r-fail-1',routineId:'r1',routineName:'Resumo',agentId:'gm',conversationId:'gm',messageId:'m-fail-1',hasConversation:true,status:'failed',createdAt:'2026-12-29T15:00:00Z',durationMs:10000,error:'Erro antigo',attemptsCount:1}
 ];
 const strip=renderRoutineSummaryStrip(runs,{el,now});
 assert.ok(strip.text().includes('Falhou'));
 assert.ok(strip.text().includes('33%'));
 assert.ok(strip.text().includes('1 falhas consecutivas'));

 let changedFilter=null;
 let opened=null;
 // Filtering list by status='failed' must NOT turn interleaved failures into 2 consecutive failures
 const panel=renderRoutineHistoryPanel({
  runs,
  agents:[{id:'gm',name:'GM'}],
  filters:{scope:'agent',status:'failed',period:'all'},
  routineId:'all',
  agentId:'gm',
  showScopeFilter:true,
  onFilterChange:next=>{changedFilter=next;},
  onOpenConversation:(id,run)=>{opened={id,messageId:run.messageId};},
  el,
  button,
  now
 });
 assert.ok(panel.text().includes('Taxa de sucesso 33%'));
 assert.ok(panel.text().includes('Falhas consecutivas 1'));
 assert.ok(panel.text().includes('Erro de rede'));
 const openButtons=findAll(panel,n=>n.tag==='button'&&n.text().includes('Abrir conversa'));
 assert.equal(openButtons.length,2);
 openButtons[0].attrs.onclick();
 assert.deepEqual(opened,{id:'gm',messageId:'m-fail-2'});

 const selects=findAll(panel,n=>n.tag==='select');
 assert.equal(selects.length,3);
 selects[2].value='24h';
 selects[2].onchange();
 assert.deepEqual(changedFilter,{scope:'agent',status:'failed',period:'24h'});
});

test('server.mjs serves routine-history.mjs and exposes routineRuns in snapshot',()=>{
 const source=fs.readFileSync(new URL('../server.mjs',import.meta.url),'utf8');
 assert.ok(source.includes("'/routine-history.mjs':'routine-history.mjs'"));
 assert.ok(source.includes('routineRuns:collectRoutineRuns('));
});

test('sanitizeErrorText redacts sensitive quoted values with escaped quotes, escaped backslashes, and truncation',()=>{
 const escapedDouble=sanitizeErrorText('Payload: {"secret":"part1\\"part2\\"part3","ok":"visible"}');
 assert.ok(!escapedDouble.includes('part1'));
 assert.ok(!escapedDouble.includes('part2'));
 assert.ok(!escapedDouble.includes('part3'));
 assert.ok(escapedDouble.includes('"ok":"visible"'));

 const escapedBackslash=sanitizeErrorText('Payload: {"token":"value-ends-slash\\\\","status":"ok"}');
 assert.ok(!escapedBackslash.includes('value-ends-slash'));
 assert.ok(escapedBackslash.includes('"status":"ok"'));

 const escapedBackslashQuote=sanitizeErrorText('Payload: {"password":"alpha\\\\\\"beta","next":"kept"}');
 assert.ok(!escapedBackslashQuote.includes('alpha'));
 assert.ok(!escapedBackslashQuote.includes('beta'));
 assert.ok(escapedBackslashQuote.includes('"next":"kept"'));

 const escapedSingle=sanitizeErrorText("Error: auth='first\\'second\\'third' tail=ok");
 assert.ok(!escapedSingle.includes('first'));
 assert.ok(!escapedSingle.includes('second'));
 assert.ok(!escapedSingle.includes('third'));
 assert.ok(escapedSingle.includes('tail=ok'));

 const truncated=sanitizeErrorText('Upstream cut: {"api_key":"dummy\\"unterminated-secret');
 assert.ok(!truncated.includes('dummy'));
 assert.ok(!truncated.includes('unterminated-secret'));

 const truncatedTrailingSlash=sanitizeErrorText('Upstream cut: {"token":"dummy-trailing-slash\\');
 assert.ok(!truncatedTrailingSlash.includes('dummy-trailing-slash'));
});

test('renderRoutineHistoryPanel truncation note reflects retention limits and translations cover EN/ES',async()=>{
 const {el,button}=makeDom();
 const runs=Array.from({length:55},(_,i)=>({
  id:`run-${i}`,
  routineId:`r-${i%2}`,
  routineName:'Rotina',
  agentId:'gm',
  conversationId:null,
  messageId:null,
  hasConversation:false,
  status:'completed',
  createdAt:new Date(Date.parse('2026-12-29T18:00:00Z')-i*60000).toISOString(),
  durationMs:1000,
  error:null,
  attemptsCount:1
 }));
 const panel=renderRoutineHistoryPanel({
  runs,
  agents:[{id:'gm',name:'GM'}],
  filters:{scope:'all',status:'all',period:'all'},
  routineId:'all',
  agentId:'gm',
  el,
  button
 });
 assert.ok(panel.text().includes('Exibindo as 50 execuções mais recentes entre 55 retidas (até 40 por rotina / 400 no total).'));

 const {messages}=await import('../dist/translations.mjs');
 const requiredKeys=[
  'Sem execuções registradas','Última duração: {duration}','Sucesso: {rate}%',
  '{count} falhas consecutivas','Execuções','Taxa de sucesso','Falhas consecutivas',
  'Duração média','Escopo do histórico','Este agente','Todas as rotinas','Escopo',
  'Filtrar por status','Todos os status','Em andamento','Status','Filtrar por período',
  'Todo o período','Últimas 24h','Últimos 7 dias','Últimos 30 dias','Período',
  'Nenhuma execução encontrada para os filtros selecionados.','Duração: {duration}',
  '{count} tentativas','Ver detalhe do erro','Abrir conversa','Histórico · {name}',
  'Histórico','Revisão semanal de feedbacks','Histórico de execuções',
  'Exibindo as 50 execuções mais recentes entre {total} retidas (até 40 por rotina / 400 no total).',
  'Conversa aberta, mas a mensagem desta execução não foi localizada no histórico recente.'
 ];
 for(const key of requiredKeys){
  assert.ok(messages[key]?.en,`Missing EN translation for: ${key}`);
  assert.ok(messages[key]?.es,`Missing ES translation for: ${key}`);
 }

 const appSource=fs.readFileSync(new URL('../dist/app.js',import.meta.url),'utf8');
 assert.ok(appSource.includes("toast('Conversa aberta, mas a mensagem desta execução não foi localizada no histórico recente.')"));
});
