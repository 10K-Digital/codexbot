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
