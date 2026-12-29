import test from 'node:test';
import assert from 'node:assert/strict';
import {createMessageQueue,isConversationBusy,renderMessageQueuePanel} from '../dist/message-queue.mjs';

function memoryStorage(){
 const map=new Map();
 return {
  getItem:k=>map.has(k)?map.get(k):null,
  setItem:(k,v)=>map.set(k,String(v)),
  removeItem:k=>map.delete(k)
 };
}

function makeIds(){
 let n=0;
 return ()=>'q-'+(++n);
}

test('enqueues, edits, reorders and removes pending messages per conversation',()=>{
 const queue=createMessageQueue({idGenerator:makeIds()});
 const a1=queue.enqueue('agent-a',{text:'  First message  '});
 const a2=queue.enqueue('agent-a',{text:'Second message'});
 const a3=queue.enqueue('agent-a',{text:'Third message',attachments:[{id:'f1',name:'doc.pdf',mime:'application/pdf',size:100}]});
 const b1=queue.enqueue('agent-b',{text:'Other conversation'});

 assert.equal(queue.get('agent-a').items.length,3);
 assert.equal(queue.get('agent-b').items.length,1);
 assert.equal(a1.text,'First message');

 // Edit pending message
 assert.equal(queue.edit('agent-a',a2.id,{text:'Second edited'}),true);
 assert.equal(queue.edit('agent-a',a2.id,{text:'   '}),false); // rejects empty when no attachments
 assert.equal(queue.get('agent-a').items[1].text,'Second edited');

 // Reorder up and down
 assert.equal(queue.move('agent-a',a3.id,'up'),true);
 assert.deepEqual(queue.get('agent-a').items.map(i=>i.id),[a1.id,a3.id,a2.id]);
 assert.equal(queue.move('agent-a',a1.id,'up'),false);
 assert.equal(queue.move('agent-a',a2.id,'down'),false);
 assert.equal(queue.move('agent-a',a1.id,'down'),true);
 assert.deepEqual(queue.get('agent-a').items.map(i=>i.id),[a3.id,a1.id,a2.id]);

 // Remove does not affect other conversation
 assert.equal(queue.remove('agent-a',a1.id),true);
 assert.deepEqual(queue.get('agent-a').items.map(i=>i.id),[a3.id,a2.id]);
 assert.deepEqual(queue.get('agent-b').items.map(i=>i.id),[b1.id]);
});

test('prevents duplicate dispatches while in-flight and blocks mutating the sending item',async()=>{
 const queue=createMessageQueue({idGenerator:makeIds()});
 const first=queue.enqueue('agent-a',{text:'One'});
 const second=queue.enqueue('agent-a',{text:'Two'});

 let resolveSend;
 const sent=[];
 const sendFn=(convId,text)=>new Promise(resolve=>{
  sent.push({convId,text});
  resolveSend=resolve;
 });

 const p1=queue.dispatchNext('agent-a',sendFn,{jobs:[],connected:true,ready:true});
 const p2=queue.dispatchNext('agent-a',sendFn,{jobs:[],connected:true,ready:true});

 assert.equal((await p2).dispatched,false);
 assert.equal(sent.length,1);

 // Cannot edit, move or remove the in-flight item, nor move another item ahead of it
 assert.equal(queue.edit('agent-a',first.id,{text:'Changed'}),false);
 assert.equal(queue.remove('agent-a',first.id),false);
 assert.equal(queue.move('agent-a',second.id,'up'),false);

 resolveSend({jobId:'j1'});
 const r1=await p1;
 assert.equal(r1.dispatched,true);
 assert.deepEqual(queue.get('agent-a').items.map(i=>i.id),[second.id]);
});

test('preserves message and pauses queue on send failure, then resumes manually',async()=>{
 const queue=createMessageQueue({idGenerator:makeIds()});
 const item=queue.enqueue('agent-a',{text:'Keep me safe'});

 const failOutcome=await queue.dispatchNext('agent-a',async()=>{
  throw Error('Network timeout');
 },{jobs:[],connected:true,ready:true});

 assert.equal(failOutcome.dispatched,false);
 assert.equal(failOutcome.failed,true);

 const pausedState=queue.get('agent-a');
 assert.equal(pausedState.paused,true);
 assert.equal(pausedState.pauseReason,'error');
 assert.equal(pausedState.items.length,1);
 assert.equal(pausedState.items[0].id,item.id);
 assert.equal(pausedState.items[0].status,'pending');
 assert.equal(pausedState.items[0].lastError,'Network timeout');

 // Will not dispatch while paused
 const blocked=await queue.dispatchNext('agent-a',async()=>({ok:true}),{jobs:[],connected:true,ready:true});
 assert.equal(blocked.dispatched,false);

 // Manual resume allows dispatch
 queue.resume('agent-a');
 const sent=[];
 const okOutcome=await queue.dispatchNext('agent-a',async(id,text)=>{sent.push({id,text});return {ok:true};},{jobs:[],connected:true,ready:true});
 assert.equal(okOutcome.dispatched,true);
 assert.deepEqual(sent,[{id:'agent-a',text:'Keep me safe'}]);
 assert.equal(queue.get('agent-a').items.length,0);
});

test('pauses automatically after assistant job error or cancellation and does not re-pause after manual resume',()=>{
 const queue=createMessageQueue({idGenerator:makeIds()});
 queue.enqueue('agent-a',{text:'Queued follow-up'});

 // Busy while running
 const runningJobs=[{id:'j1',agentId:'agent-a',status:'running'}];
 assert.equal(isConversationBusy(runningJobs,'agent-a'),true);
 assert.equal(queue.canDispatchNext('agent-a',{jobs:runningJobs,connected:true,ready:true}),false);

 // Job cancelled -> pauses queue
 const cancelledJobs=[{id:'j1',agentId:'agent-a',status:'interrupted',cancelRequested:true}];
 const r1=queue.reconcileWithJobs('agent-a',cancelledJobs);
 assert.equal(r1.pausedNow,true);
 assert.equal(r1.reason,'cancelled');
 assert.equal(queue.get('agent-a').paused,true);

 // Manual resume -> reconciling same job again must NOT re-pause
 queue.resume('agent-a');
 const r2=queue.reconcileWithJobs('agent-a',cancelledJobs);
 assert.equal(r2.pausedNow,false);
 assert.equal(queue.get('agent-a').paused,false);
 assert.equal(queue.canDispatchNext('agent-a',{jobs:cancelledJobs,connected:true,ready:true}),true);

 // A new failed job pauses again
 const failedJobs=[...cancelledJobs,{id:'j2',agentId:'agent-a',status:'failed',error:'Executor crashed'}];
 const r3=queue.reconcileWithJobs('agent-a',failedJobs);
 assert.equal(r3.pausedNow,true);
 assert.equal(r3.reason,'error');
 assert.equal(queue.get('agent-a').pauseDetail,'Executor crashed');
});

test('persists queue to storage and pauses any previously in-flight item on reload to prevent duplicates',()=>{
 const storage=memoryStorage();
 const q1=createMessageQueue({storage,idGenerator:makeIds()});
 q1.enqueue('thread:1',{text:'After reload'});

 // Simulate an item left in sending state before reload
 const raw=JSON.parse(storage.getItem('equipe-message-queue'));
 raw['thread:1'].items[0].status='sending';
 storage.setItem('equipe-message-queue',JSON.stringify(raw));

 const q2=createMessageQueue({storage,idGenerator:makeIds()});
 const restored=q2.get('thread:1');
 assert.equal(restored.items.length,1);
 assert.equal(restored.items[0].status,'pending');
 assert.equal(restored.paused,true);
 assert.equal(restored.pauseReason,'error');
});

test('renders integrated composer queue panel with controls and inline editing',()=>{
 const makeNode=(tag,attrs={},text)=>{
  const node={tag,attrs:{...attrs},textContent:text??'',children:[],dataset:{},hidden:false,disabled:false,value:'',
   append(...items){this.children.push(...items);},
   replaceChildren(...items){this.children=[...items];},
   setAttribute(k,v){this.attrs[k]=v;},
   addEventListener(type,fn){this.listeners??={};this.listeners[type]=fn;}
  };
  return node;
 };
 const el=(tag,attrs={},text)=>makeNode(tag,attrs,text);
 const button=(text,onclick,cls='secondary')=>({...makeNode('button',{class:cls},text),onclick});
 const icon=name=>makeNode('svg',{'data-icon':name});
 const t=(s,vars={})=>s.replace(/\{(\w+)\}/g,(_,k)=>vars[k]??'');

 const container=makeNode('div');
 let resumed=false;
 let savedEdit=null;

 const queueState={
  items:[
   {id:'q1',text:'First queued',attachments:[],status:'pending',lastError:null},
   {id:'q2',text:'Second queued',attachments:[{id:'a1'}],status:'pending',lastError:null}
  ],
  paused:true,
  pauseReason:'cancelled',
  pauseDetail:null,
  inFlightId:null
 };

 renderMessageQueuePanel(container,queueState,{
  busy:false,
  editingId:'q1',
  el,button,icon,t,
  onEditStart:()=>{},
  onEditSave:(id,txt)=>{savedEdit={id,txt};},
  onEditCancel:()=>{},
  onMove:()=>{},
  onRemove:()=>{},
  onPause:()=>{},
  onResume:()=>{resumed=true;},
  onClear:()=>{}
 });

 assert.equal(container.hidden,false);
 const header=container.children[0];
 const controls=header.children[1];
 const resumeBtn=controls.children[0];
 assert.equal(resumeBtn.textContent,'Retomar fila');
 resumeBtn.onclick();
 assert.equal(resumed,true);

 // Check inline editor on first item
 const list=container.children[1];
 const firstLi=list.children[0];
 const editor=firstLi.children[1].children[0];
 assert.equal(editor.tag,'textarea');
 editor.value='Updated first queued';
 const saveBtn=firstLi.children[1].children[1].children[0];
 saveBtn.onclick();
 assert.deepEqual(savedEdit,{id:'q1',txt:'Updated first queued'});
});

test('prevents cross-tab duplicate dispatch and does not restore removed items',async()=>{
 const storage=memoryStorage();
 const ids=makeIds();
 const tab1=createMessageQueue({storage,idGenerator:ids});
 const tab2=createMessageQueue({storage,idGenerator:ids});

 const item=tab1.enqueue('agent-a',{text:'Cross-tab message'});
 assert.equal(tab2.get('agent-a').items.length,1);

 let resolveSend;
 const sent=[];
 const p1=tab1.dispatchNext('agent-a',(convId,text,_files,clientMessageId)=>new Promise(resolve=>{
  sent.push({convId,text,clientMessageId});
  resolveSend=resolve;
 }),{jobs:[],connected:true,ready:true});

 // Tab 2 sees the active claim from tab 1 and does not dispatch a duplicate
 const r2=await tab2.dispatchNext('agent-a',async()=>{
  sent.push({duplicate:true});
 },{jobs:[],connected:true,ready:true});
 assert.equal(r2.dispatched,false);
 assert.equal(sent.length,1);
 assert.equal(sent[0].clientMessageId,item.id);

 resolveSend({jobId:'j1'});
 assert.equal((await p1).dispatched,true);
 // Tab 2 syncs and sees empty queue (does not restore removed item)
 assert.equal(tab2.get('agent-a').items.length,0);
});

test('rolls back enqueue when storage persistence fails',()=>{
 const brokenStorage={
  getItem:()=>null,
  setItem:()=>{throw Error('QuotaExceededError');},
  removeItem:()=>{}
 };
 const queue=createMessageQueue({storage:brokenStorage,idGenerator:makeIds()});
 assert.throws(()=>queue.enqueue('agent-a',{text:'Must not be lost'}),/QuotaExceededError/);
 assert.equal(queue.get('agent-a').items.length,0);
});

test('blocks dispatch while editing and preserves active inline editor across refreshes',async()=>{
 const queue=createMessageQueue({idGenerator:makeIds()});
 const item=queue.enqueue('agent-a',{text:'Original text'});

 // Dispatch blocked while editing
 assert.equal(queue.canDispatchNext('agent-a',{jobs:[],connected:true,ready:true,editingItemId:item.id}),false);
 const blocked=await queue.dispatchNext('agent-a',async()=>({ok:true}),{jobs:[],connected:true,ready:true,editingItemId:item.id});
 assert.equal(blocked.dispatched,false);

 // Panel preserves existing editor node across periodic refreshes
 const makeNode=(tag,attrs={},text)=>{
  const node={tag,attrs:{...attrs},textContent:text??'',children:[],dataset:{},hidden:false,disabled:false,value:'',
   append(...items){this.children.push(...items);},
   replaceChildren(...items){this.children=[...items];},
   setAttribute(k,v){this.attrs[k]=v;},
   addEventListener(type,fn){this.listeners??={};this.listeners[type]=fn;},
   querySelector(sel){
    if(sel==='.queue-item-editor'){
     const walk=n=>{if(n.attrs?.class==='queue-item-editor')return n;for(const c of n.children||[]){const found=walk(c);if(found)return found;}return null;};
     return walk(this);
    }
    return null;
   }
  };
  return node;
 };
 const container=makeNode('div');
 const opts={
  busy:false,editingId:item.id,
  el:(tag,attrs={},text)=>makeNode(tag,attrs,text),
  button:(text,onclick,cls='secondary')=>({...makeNode('button',{class:cls},text),onclick}),
  icon:name=>makeNode('svg',{'data-icon':name}),
  t:(s,vars={})=>s.replace(/\{(\w+)\}/g,(_,k)=>vars[k]??''),
  onEditStart:()=>{},onEditSave:()=>{},onEditCancel:()=>{},onMove:()=>{},onRemove:()=>{},onPause:()=>{},onResume:()=>{},onClear:()=>{}
 };

 renderMessageQueuePanel(container,queue.get('agent-a'),opts);
 const editor1=container.querySelector('.queue-item-editor');
 assert(editor1);
 editor1.value='User typing in progress';

 // Second render (simulating 2s refresh) keeps the exact same editor instance and unsaved text
 renderMessageQueuePanel(container,queue.get('agent-a'),opts);
 const editor2=container.querySelector('.queue-item-editor');
 assert.equal(editor2,editor1);
 assert.equal(editor2.value,'User typing in progress');
});

test('detects failed job even when a later job in the same conversation completed',()=>{
 const queue=createMessageQueue({idGenerator:makeIds()});
 queue.enqueue('agent-a',{text:'Pending message'});

 const mixedJobs=[
  {id:'j1',agentId:'agent-a',status:'failed',error:'Tool failed'},
  {id:'j2',agentId:'agent-a',status:'completed'}
 ];
 const r1=queue.reconcileWithJobs('agent-a',mixedJobs);
 assert.equal(r1.pausedNow,true);
 assert.equal(r1.reason,'error');
 assert.equal(queue.get('agent-a').paused,true);

 // After manual resume, the already-handled j1 does not re-pause
 queue.resume('agent-a');
 const r2=queue.reconcileWithJobs('agent-a',mixedJobs);
 assert.equal(r2.pausedNow,false);
 assert.equal(queue.get('agent-a').paused,false);
});

test('expires stale sending lease even when storage content has not changed',async()=>{
 let clock=1000;
 const storage=memoryStorage();
 const ids=makeIds();
 const tab1=createMessageQueue({storage,idGenerator:ids,now:()=>clock});
 const tab2=createMessageQueue({storage,idGenerator:ids,now:()=>clock});

 tab1.enqueue('agent-a',{text:'Stuck in closed tab'});
 // Tab 1 starts dispatch and never resolves (simulating closed tab)
 void tab1.dispatchNext('agent-a',()=>new Promise(()=>{}),{jobs:[],connected:true,ready:true});

 // Tab 2 sees active lease at t=1000
 assert.equal(tab2.get('agent-a').items[0].status,'sending');
 assert.equal(tab2.canDispatchNext('agent-a',{jobs:[],connected:true,ready:true}),false);

 // Advance clock past 30s lease without any storage change
 clock+=31000;
 const recovered=tab2.get('agent-a');
 assert.equal(recovered.items[0].status,'pending');
 assert.equal(recovered.paused,true);
 assert.equal(recovered.pauseReason,'error');
});

test('blocks cross-tab dispatch while another tab is editing and waits for recently dispatched job',async()=>{
 let clock=5000;
 const storage=memoryStorage();
 const ids=makeIds();
 const tab1=createMessageQueue({storage,idGenerator:ids,now:()=>clock});
 const tab2=createMessageQueue({storage,idGenerator:ids,now:()=>clock});

 const first=tab1.enqueue('agent-a',{text:'First'});
 const second=tab1.enqueue('agent-a',{text:'Second'});

 // Tab 1 starts editing first item -> Tab 2 must not dispatch it
 tab1.setEditing('agent-a',first.id);
 assert.equal(tab2.canDispatchNext('agent-a',{jobs:[],connected:true,ready:true}),false);

 // Tab 1 finishes editing -> Tab 1 dispatches first item returning jobId 'j-new'
 tab1.edit('agent-a',first.id,{text:'First edited'});
 const res=await tab1.dispatchNext('agent-a',async()=>({jobId:'j-new'}),{jobs:[],connected:true,ready:true});
 assert.equal(res.dispatched,true);

 // Tab 2 still has stale empty jobs snapshot -> must wait for 'j-new' instead of dispatching second immediately
 assert.equal(tab2.canDispatchNext('agent-a',{jobs:[],connected:true,ready:true}),false);

 // Once 'j-new' appears as completed and reconciled, Tab 2 can dispatch second
 tab2.reconcileWithJobs('agent-a',[{id:'j-new',agentId:'agent-a',status:'completed'}]);
 assert.equal(tab2.canDispatchNext('agent-a',{jobs:[{id:'j-new',agentId:'agent-a',status:'completed'}],connected:true,ready:true}),true);
 assert.equal(tab2.get('agent-a').items[0].id,second.id);
});

test('ignores historical failures from before queue creation and rolls back pause/clear on storage error',()=>{
 const baseTime=Date.parse('2026-12-29T12:00:00Z');
 let failWrites=false;
 const store=memoryStorage();
 const flakyStorage={
  getItem:k=>store.getItem(k),
  setItem:(k,v)=>{if(failWrites)throw Error('DiskFull');store.setItem(k,v);},
  removeItem:k=>{if(failWrites)throw Error('DiskFull');store.removeItem(k);}
 };
 const queue=createMessageQueue({storage:flakyStorage,idGenerator:makeIds(),now:()=>baseTime});
 queue.enqueue('agent-a',{text:'Fresh queue item'});

 // Historical failure from 1 hour earlier must not pause the new queue
 const oldFailure=[{id:'old-1',agentId:'agent-a',status:'failed',error:'Old error',finishedAt:'2026-12-29T11:00:00Z'}];
 assert.equal(queue.reconcileWithJobs('agent-a',oldFailure).pausedNow,false);
 assert.equal(queue.get('agent-a').paused,false);

 // Storage failure on pause/clear throws and rolls back in-memory state
 failWrites=true;
 assert.throws(()=>queue.pause('agent-a','manual'),/DiskFull/);
 assert.equal(queue.get('agent-a').paused,false);
 assert.throws(()=>queue.clear('agent-a'),/DiskFull/);
 assert.equal(queue.get('agent-a').items.length,1);
});

test('newly opened tab respects active sending and editing leases on initial load and renews editing lease',()=>{
 let clock=10000;
 const storage=memoryStorage();
 const ids=makeIds();
 const tab1=createMessageQueue({storage,idGenerator:ids,now:()=>clock});

 const item1=tab1.enqueue('agent-a',{text:'Active send'});
 const item2=tab1.enqueue('agent-b',{text:'Active edit'});

 // Tab 1 starts sending item1 and editing item2
 void tab1.dispatchNext('agent-a',()=>new Promise(()=>{}),{jobs:[],connected:true,ready:true});
 tab1.setEditing('agent-b',item2.id);

 // Tab 2 opens while both leases are still valid
 clock+=5000;
 const tab2=createMessageQueue({storage,idGenerator:ids,now:()=>clock});

 const qA=tab2.get('agent-a');
 assert.equal(qA.paused,false);
 assert.equal(qA.items[0].id,item1.id);
 assert.equal(qA.items[0].status,'sending');
 assert.equal(tab2.canDispatchNext('agent-a',{jobs:[],connected:true,ready:true}),false);

 const qB=tab2.get('agent-b');
 assert.equal(qB.editingItemId,item2.id);
 assert.equal(tab2.canDispatchNext('agent-b',{jobs:[],connected:true,ready:true}),false);

 // Tab 2 clearing editing must not clobber Tab 1's active editing lease
 assert.equal(tab2.setEditing('agent-b',null),false);
 assert.equal(tab2.get('agent-b').editingItemId,item2.id);

 // Advance 40s (past half of 60s TTL) and renew from Tab 1 -> lease stays valid past original 60s
 clock+=40000;
 assert.equal(tab1.renewEditing('agent-b',item2.id),true);
 clock+=30000; // total 75s since initial setEditing, 30s since renewal
 assert.equal(tab2.canDispatchNext('agent-b',{jobs:[],connected:true,ready:true}),false);
});

test('renewEditing does not steal another tab active editing lease or ping-pong storage writes',()=>{
 let clock=20000;
 let writes=0;
 const base=memoryStorage();
 const countingStorage={
  getItem:k=>base.getItem(k),
  setItem:(k,v)=>{writes++;base.setItem(k,v);},
  removeItem:k=>base.removeItem(k)
 };
 const ids=makeIds();
 const tab1=createMessageQueue({storage:countingStorage,idGenerator:ids,now:()=>clock});
 const tab2=createMessageQueue({storage:countingStorage,idGenerator:ids,now:()=>clock});

 const item=tab1.enqueue('agent-a',{text:'Concurrent edit'});
 tab1.setEditing('agent-a',item.id);
 const writesAfterStart=writes;

 // Tab 2 attempting to renew while Tab 1 holds an active lease must return false without writing
 assert.equal(tab2.renewEditing('agent-a',item.id),false);
 assert.equal(writes,writesAfterStart);

 // Even after Tab 1 renews past half TTL, Tab 2 still does not steal or write
 clock+=35000;
 assert.equal(tab1.renewEditing('agent-a',item.id),true);
 assert.equal(writes,writesAfterStart+1);
 assert.equal(tab2.renewEditing('agent-a',item.id),false);
 assert.equal(writes,writesAfterStart+1);
});
