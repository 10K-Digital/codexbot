const STORAGE_KEY='equipe-message-queue';
const ACTIVE_JOB_STATUSES=new Set(['queued','running','waiting']);

function conversationOf(job){
 return job?.conversationId||job?.agentId||'';
}

export function isConversationBusy(jobs,conversationId){
 if(!conversationId||!Array.isArray(jobs))return false;
 return jobs.some(job=>conversationOf(job)===conversationId&&ACTIVE_JOB_STATUSES.has(job.status));
}

function normalizeAttachments(files){
 if(!Array.isArray(files))return [];
 return files
  .filter(f=>f&&typeof f.id==='string'&&f.id.trim())
  .map(f=>({id:f.id,name:f.name||'',mime:f.mime||'',size:Number(f.size)||0}));
}

function emptyQueue(){
 return {
  items:[],
  paused:false,
  pauseReason:null,
  pauseDetail:null,
  inFlightId:null,
  handledTerminalJobId:null
 };
}

function sanitizeStoredQueue(raw){
 const next=emptyQueue();
 if(!raw||typeof raw!=='object')return next;
 const items=Array.isArray(raw.items)?raw.items:[];
 let hadInFlight=false;
 for(const item of items){
  if(!item||typeof item!=='object')continue;
  const text=typeof item.text==='string'?item.text.trim():'';
  const attachments=normalizeAttachments(item.attachments);
  if(!text&&!attachments.length)continue;
  if(item.status==='sending')hadInFlight=true;
  next.items.push({
   id:typeof item.id==='string'&&item.id?item.id:crypto.randomUUID(),
   text,
   attachments,
   createdAt:Number(item.createdAt)||Date.now(),
   updatedAt:item.updatedAt?Number(item.updatedAt):null,
   status:'pending',
   lastError:typeof item.lastError==='string'&&item.lastError?item.lastError:null
  });
 }
 if(next.items.length){
  if(hadInFlight){
   next.paused=true;
   next.pauseReason='error';
   next.pauseDetail='Envio anterior não confirmado após recarregar. Revise antes de retomar.';
  }else if(raw.paused){
   next.paused=true;
   next.pauseReason=['error','cancelled','manual'].includes(raw.pauseReason)?raw.pauseReason:'manual';
   next.pauseDetail=typeof raw.pauseDetail==='string'&&raw.pauseDetail?raw.pauseDetail:null;
  }
  if(typeof raw.handledTerminalJobId==='string'&&raw.handledTerminalJobId){
   next.handledTerminalJobId=raw.handledTerminalJobId;
  }
 }
 return next;
}

export function createMessageQueue({storage=null,idGenerator=()=>crypto.randomUUID(),now=()=>Date.now()}={}){
 const queues=new Map();

 function load(){
  if(!storage)return;
  try{
   const raw=storage.getItem(STORAGE_KEY);
   if(!raw)return;
   const parsed=JSON.parse(raw);
   if(!parsed||typeof parsed!=='object')return;
   for(const [conversationId,entry]of Object.entries(parsed)){
    if(!conversationId)continue;
    const sanitized=sanitizeStoredQueue(entry);
    if(sanitized.items.length)queues.set(conversationId,sanitized);
   }
  }catch{}
 }

 function persist(){
  if(!storage)return;
  try{
   const data={};
   for(const [conversationId,q]of queues.entries()){
    if(!q.items.length)continue;
    data[conversationId]={
     items:q.items.map(item=>({
      id:item.id,
      text:item.text,
      attachments:item.attachments,
      createdAt:item.createdAt,
      updatedAt:item.updatedAt,
      status:item.status,
      lastError:item.lastError
     })),
     paused:q.paused,
     pauseReason:q.pauseReason,
     pauseDetail:q.pauseDetail,
     handledTerminalJobId:q.handledTerminalJobId
    };
   }
   if(Object.keys(data).length)storage.setItem(STORAGE_KEY,JSON.stringify(data));
   else storage.removeItem(STORAGE_KEY);
  }catch{}
 }

 function ensure(conversationId){
  let q=queues.get(conversationId);
  if(!q){
   q=emptyQueue();
   queues.set(conversationId,q);
  }
  return q;
 }

 function cleanupIfEmpty(conversationId){
  const q=queues.get(conversationId);
  if(q&&!q.items.length&&!q.inFlightId){
   queues.delete(conversationId);
  }
 }

 function snapshot(conversationId){
  const q=queues.get(conversationId);
  if(!q)return emptyQueue();
  return {
   items:q.items.map(item=>({...item,attachments:item.attachments.map(a=>({...a}))})),
   paused:q.paused,
   pauseReason:q.pauseReason,
   pauseDetail:q.pauseDetail,
   inFlightId:q.inFlightId,
   handledTerminalJobId:q.handledTerminalJobId
  };
 }

 function conversationIds(){
  return [...queues.keys()];
 }

 function enqueue(conversationId,{text='',attachments=[]}={}){
  if(!conversationId)return null;
  const trimmed=String(text||'').trim();
  const normalized=normalizeAttachments(attachments);
  if(!trimmed&&!normalized.length)return null;
  const q=ensure(conversationId);
  const item={
   id:idGenerator(),
   text:trimmed,
   attachments:normalized,
   createdAt:now(),
   updatedAt:null,
   status:'pending',
   lastError:null
  };
  q.items.push(item);
  persist();
  return {...item,attachments:item.attachments.map(a=>({...a}))};
 }

 function edit(conversationId,itemId,{text,attachments}={}){
  const q=queues.get(conversationId);
  if(!q)return false;
  const item=q.items.find(x=>x.id===itemId);
  if(!item||item.status==='sending')return false;
  const nextText=text===undefined?item.text:String(text||'').trim();
  const nextAttachments=attachments===undefined?item.attachments:normalizeAttachments(attachments);
  if(!nextText&&!nextAttachments.length)return false;
  item.text=nextText;
  item.attachments=nextAttachments;
  item.updatedAt=now();
  item.lastError=null;
  persist();
  return true;
 }

 function move(conversationId,itemId,direction){
  const q=queues.get(conversationId);
  if(!q)return false;
  const index=q.items.findIndex(x=>x.id===itemId);
  if(index<0)return false;
  const item=q.items[index];
  if(item.status==='sending')return false;
  const delta=direction==='up'||direction===-1?-1:direction==='down'||direction===1?1:0;
  if(!delta)return false;
  const target=index+delta;
  if(target<0||target>=q.items.length)return false;
  if(q.items[target].status==='sending')return false;
  q.items.splice(index,1);
  q.items.splice(target,0,item);
  persist();
  return true;
 }

 function remove(conversationId,itemId){
  const q=queues.get(conversationId);
  if(!q)return false;
  const index=q.items.findIndex(x=>x.id===itemId);
  if(index<0)return false;
  if(q.items[index].status==='sending')return false;
  q.items.splice(index,1);
  if(!q.items.length){
   q.paused=false;
   q.pauseReason=null;
   q.pauseDetail=null;
   q.handledTerminalJobId=null;
  }
  cleanupIfEmpty(conversationId);
  persist();
  return true;
 }

 function pause(conversationId,reason='manual',detail=null){
  const q=queues.get(conversationId);
  if(!q||!q.items.length)return false;
  q.paused=true;
  q.pauseReason=reason;
  q.pauseDetail=detail||null;
  persist();
  return true;
 }

 function resume(conversationId){
  const q=queues.get(conversationId);
  if(!q)return false;
  q.paused=false;
  q.pauseReason=null;
  q.pauseDetail=null;
  for(const item of q.items){
   if(item.status==='pending')item.lastError=null;
  }
  persist();
  return true;
 }

 function clear(conversationId){
  const q=queues.get(conversationId);
  if(!q)return 0;
  const before=q.items.length;
  q.items=q.items.filter(x=>x.status==='sending');
  if(!q.items.length){
   q.paused=false;
   q.pauseReason=null;
   q.pauseDetail=null;
   q.handledTerminalJobId=null;
  }
  cleanupIfEmpty(conversationId);
  persist();
  return before-(queues.get(conversationId)?.items.length||0);
 }

 function reconcileWithJobs(conversationId,jobs=[]){
  const q=queues.get(conversationId);
  if(!q||!q.items.length)return {pausedNow:false,reason:null};
  if(!Array.isArray(jobs))return {pausedNow:false,reason:null};
  const own=jobs.filter(j=>conversationOf(j)===conversationId);
  if(!own.length)return {pausedNow:false,reason:null};
  if(own.some(j=>ACTIVE_JOB_STATUSES.has(j.status)))return {pausedNow:false,reason:null};
  const latest=own.at(-1);
  if(!latest||!latest.id)return {pausedNow:false,reason:null};
  if(latest.id===q.handledTerminalJobId)return {pausedNow:false,reason:null};
  if(latest.status==='failed'){
   q.handledTerminalJobId=latest.id;
   q.paused=true;
   q.pauseReason='error';
   q.pauseDetail=latest.error||null;
   persist();
   return {pausedNow:true,reason:'error',detail:q.pauseDetail};
  }
  if(latest.status==='interrupted'){
   q.handledTerminalJobId=latest.id;
   const reason=latest.error&&!latest.cancelRequested?'error':'cancelled';
   q.paused=true;
   q.pauseReason=reason;
   q.pauseDetail=latest.error||null;
   persist();
   return {pausedNow:true,reason,detail:q.pauseDetail};
  }
  return {pausedNow:false,reason:null};
 }

 function canDispatchNext(conversationId,{jobs=[],connected=true,ready=true}={}){
  if(!connected||!ready)return false;
  const q=queues.get(conversationId);
  if(!q||q.paused||q.inFlightId||!q.items.length)return false;
  if(isConversationBusy(jobs,conversationId))return false;
  return q.items[0].status==='pending';
 }

 async function dispatchNext(conversationId,sendFn,{jobs=[],connected=true,ready=true}={}){
  if(!canDispatchNext(conversationId,{jobs,connected,ready})){
   return {dispatched:false};
  }
  const q=queues.get(conversationId);
  const item=q.items[0];
  item.status='sending';
  item.lastError=null;
  q.inFlightId=item.id;
  persist();
  try{
   const result=await sendFn(conversationId,item.text,item.attachments.map(a=>({...a})));
   const currentIndex=q.items.findIndex(x=>x.id===item.id);
   if(currentIndex>=0)q.items.splice(currentIndex,1);
   q.inFlightId=null;
   if(!q.items.length){
    q.paused=false;
    q.pauseReason=null;
    q.pauseDetail=null;
    q.handledTerminalJobId=null;
   }
   cleanupIfEmpty(conversationId);
   persist();
   return {dispatched:true,item:{...item},result};
  }catch(error){
   item.status='pending';
   item.lastError=error?.message||'Erro ao enviar mensagem.';
   q.inFlightId=null;
   q.paused=true;
   q.pauseReason='error';
   q.pauseDetail=item.lastError;
   persist();
   return {dispatched:false,failed:true,error,item:{...item}};
  }
 }

 load();

 return {
  get:snapshot,
  conversationIds,
  enqueue,
  edit,
  move,
  remove,
  pause,
  resume,
  clear,
  reconcileWithJobs,
  canDispatchNext,
  dispatchNext
 };
}

export function renderMessageQueuePanel(container,queueState,{busy=false,editingId=null,el,button,icon,t,onEditStart,onEditSave,onEditCancel,onMove,onRemove,onPause,onResume,onClear}){
 container.replaceChildren();
 const items=queueState?.items||[];
 if(!items.length){
  container.hidden=true;
  return;
 }
 container.hidden=false;

 const header=el('div',{class:'message-queue-head'});
 const titleWrap=el('div',{class:'message-queue-title'});
 titleWrap.append(el('strong',{},t('Fila de mensagens ({count})',{count:items.length})));

 const statusText=queueState.inFlightId
  ?t('Enviando próxima…')
  :queueState.paused
   ?(queueState.pauseReason==='cancelled'?t('Pausada após cancelamento'):queueState.pauseReason==='error'?t('Pausada após erro'):t('Fila pausada'))
   :(busy?t('Aguardando resposta'):t('Pronta para enviar'));
 titleWrap.append(el('span',{class:'message-queue-badge'+(queueState.paused?' paused':'')},statusText));
 header.append(titleWrap);

 const controls=el('div',{class:'message-queue-controls'});
 if(queueState.paused){
  controls.append(button(t('Retomar fila'),onResume,'primary queue-action'));
 }else{
  controls.append(button(t('Pausar'),onPause,'secondary queue-action'));
 }
 controls.append(button(t('Limpar'),onClear,'secondary queue-action'));
 header.append(controls);
 container.append(header);

 if(queueState.paused&&queueState.pauseDetail){
  container.append(el('p',{class:'message-queue-note',role:'status'},t(queueState.pauseDetail)));
 }

 const list=el('ol',{class:'message-queue-list'});
 items.forEach((item,index)=>{
  const sending=item.status==='sending';
  const li=el('li',{class:'message-queue-item'+(sending?' sending':'')+(item.lastError?' failed':'')});
  li.dataset.queueItemId=item.id;
  li.append(el('span',{class:'queue-item-index'},String(index+1)));

  const body=el('div',{class:'queue-item-body'});
  if(editingId===item.id&&!sending){
   const editor=el('textarea',{class:'queue-item-editor',rows:'2','aria-label':t('Editar mensagem na fila')});
   editor.value=item.text;
   const editActions=el('div',{class:'queue-item-edit-actions'});
   const save=()=>{
    const nextText=editor.value.trim();
    if(!nextText&&!item.attachments?.length)return;
    onEditSave(item.id,nextText);
   };
   editor.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.preventDefault();onEditCancel();}
    else if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();save();}
   });
   editActions.append(
    button(t('Salvar'),save,'primary queue-action'),
    button(t('Cancelar'),onEditCancel,'secondary queue-action')
   );
   body.append(editor,editActions);
  }else{
   const textPreview=item.text||t('(Somente anexos)');
   body.append(el('p',{class:'queue-item-text'},textPreview));
   const meta=[];
   if(item.attachments?.length){
    meta.push(t(item.attachments.length===1?'1 anexo':'{count} anexos',{count:item.attachments.length}));
   }
   if(sending)meta.push(t('Enviando…'));
   if(item.lastError)meta.push(t(item.lastError));
   if(meta.length){
    body.append(el('small',{class:'queue-item-meta'},meta.join(' · ')));
   }
  }
  li.append(body);

  if(editingId!==item.id){
   const actions=el('div',{class:'queue-item-actions'});
   const upBtn=button('',()=>onMove(item.id,'up'),'icon-button queue-icon-btn');
   upBtn.append(icon('up'));
   upBtn.title=t('Mover para cima');
   upBtn.setAttribute('aria-label',t('Mover para cima'));
   upBtn.disabled=sending||index===0||(index===1&&items[0]?.status==='sending');

   const downBtn=button('',()=>onMove(item.id,'down'),'icon-button queue-icon-btn');
   downBtn.append(icon('down'));
   downBtn.title=t('Mover para baixo');
   downBtn.setAttribute('aria-label',t('Mover para baixo'));
   downBtn.disabled=sending||index===items.length-1;

   const editBtn=button('',()=>onEditStart(item.id),'icon-button queue-icon-btn');
   editBtn.append(icon('edit'));
   editBtn.title=t('Editar');
   editBtn.setAttribute('aria-label',t('Editar'));
   editBtn.disabled=sending;

   const removeBtn=button('',()=>onRemove(item.id),'icon-button queue-icon-btn');
   removeBtn.append(icon('trash'));
   removeBtn.title=t('Remover');
   removeBtn.setAttribute('aria-label',t('Remover'));
   removeBtn.disabled=sending;

   actions.append(upBtn,downBtn,editBtn,removeBtn);
   li.append(actions);
  }
  list.append(li);
 });
 container.append(list);
}
