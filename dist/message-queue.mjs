const STORAGE_KEY='equipe-message-queue';
const ACTIVE_JOB_STATUSES=new Set(['queued','running','waiting']);
const CLAIM_TTL_MS=30000;
const EDIT_TTL_MS=60000;
const DISPATCH_SETTLE_MS=5000;

function conversationOf(job){
 return job?.conversationId||job?.agentId||'';
}

function jobTimestamp(job){
 const ts=Date.parse(job?.finishedAt||job?.createdAt||'');
 return Number.isFinite(ts)?ts:0;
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

function emptyQueue(nowMs=Date.now()){
 return {
  items:[],
  createdAt:nowMs,
  paused:false,
  pauseReason:null,
  pauseDetail:null,
  inFlightId:null,
  editingItemId:null,
  editingOwner:null,
  editingUntil:0,
  lastDispatchedJobId:null,
  lastDispatchedAt:0,
  handledTerminalJobIds:[],
  handledThroughAt:0
 };
}

function sanitizeStoredQueue(raw,{isInitialLoad=false,nowMs=Date.now(),tabId=''}={}){
 const next=emptyQueue(Number(raw?.createdAt)||nowMs);
 if(!raw||typeof raw!=='object')return next;
 const items=Array.isArray(raw.items)?raw.items:[];
 let hadStaleInFlight=false;
 for(const item of items){
  if(!item||typeof item!=='object')continue;
  const text=typeof item.text==='string'?item.text.trim():'';
  const attachments=normalizeAttachments(item.attachments);
  if(!text&&!attachments.length)continue;
  const isSending=item.status==='sending';
  const claimOwner=typeof item.claimOwner==='string'&&item.claimOwner?item.claimOwner:null;
  const claimUntil=Number(item.claimUntil)||0;
  const activeClaim=isSending&&claimOwner&&claimUntil>nowMs;
  if(isSending&&!activeClaim)hadStaleInFlight=true;
  const status=activeClaim?'sending':'pending';
  if(activeClaim)next.inFlightId=item.id;
  next.items.push({
   id:typeof item.id==='string'&&item.id?item.id:crypto.randomUUID(),
   text,
   attachments,
   createdAt:Number(item.createdAt)||nowMs,
   updatedAt:item.updatedAt?Number(item.updatedAt):null,
   status,
   claimOwner:activeClaim?claimOwner:null,
   claimUntil:activeClaim?claimUntil:0,
   lastError:typeof item.lastError==='string'&&item.lastError?item.lastError:null
  });
 }
 if(next.items.length){
  if(hadStaleInFlight){
   next.paused=true;
   next.pauseReason='error';
   next.pauseDetail='Envio anterior não confirmado após recarregar. Revise antes de retomar.';
  }else if(raw.paused){
   next.paused=true;
   next.pauseReason=['error','cancelled','manual'].includes(raw.pauseReason)?raw.pauseReason:'manual';
   next.pauseDetail=typeof raw.pauseDetail==='string'&&raw.pauseDetail?raw.pauseDetail:null;
  }
  const editingUntil=Number(raw.editingUntil)||0;
  if(typeof raw.editingItemId==='string'&&raw.editingItemId&&editingUntil>nowMs&&next.items.some(i=>i.id===raw.editingItemId)){
   next.editingItemId=raw.editingItemId;
   next.editingOwner=typeof raw.editingOwner==='string'?raw.editingOwner:null;
   next.editingUntil=editingUntil;
  }
  if(typeof raw.lastDispatchedJobId==='string'&&raw.lastDispatchedJobId){
   next.lastDispatchedJobId=raw.lastDispatchedJobId;
   next.lastDispatchedAt=Number(raw.lastDispatchedAt)||0;
  }
  const ids=Array.isArray(raw.handledTerminalJobIds)
   ?raw.handledTerminalJobIds.filter(id=>typeof id==='string'&&id)
   :(typeof raw.handledTerminalJobId==='string'&&raw.handledTerminalJobId?[raw.handledTerminalJobId]:[]);
  next.handledTerminalJobIds=[...new Set(ids)];
  next.handledThroughAt=Number(raw.handledThroughAt)||0;
 }
 return next;
}

export function createMessageQueue({storage=null,idGenerator=()=>crypto.randomUUID(),now=()=>Date.now()}={}){
 const queues=new Map();
 const tabId=idGenerator();
 let lastSerialized=null;

 function serialize(){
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
     claimOwner:item.claimOwner||null,
     claimUntil:item.claimUntil||0,
     lastError:item.lastError
    })),
    createdAt:q.createdAt,
    paused:q.paused,
    pauseReason:q.pauseReason,
    pauseDetail:q.pauseDetail,
    editingItemId:q.editingItemId||null,
    editingOwner:q.editingOwner||null,
    editingUntil:q.editingUntil||0,
    lastDispatchedJobId:q.lastDispatchedJobId||null,
    lastDispatchedAt:q.lastDispatchedAt||0,
    handledTerminalJobIds:q.handledTerminalJobIds,
    handledThroughAt:q.handledThroughAt||0
   };
  }
  return Object.keys(data).length?JSON.stringify(data):'';
 }

 function expireStaleLeases(){
  const nowMs=now();
  let changed=false;
  for(const q of queues.values()){
   if(q.editingItemId&&q.editingUntil<=nowMs){
    q.editingItemId=null;
    q.editingOwner=null;
    q.editingUntil=0;
    changed=true;
   }
   for(const item of q.items){
    if(item.status==='sending'&&item.claimUntil>0&&item.claimUntil<=nowMs){
     item.status='pending';
     item.claimOwner=null;
     item.claimUntil=0;
     if(q.inFlightId===item.id)q.inFlightId=null;
     q.paused=true;
     q.pauseReason='error';
     q.pauseDetail='Envio anterior expirou sem confirmação. Revise antes de retomar.';
     changed=true;
    }
   }
  }
  return changed;
 }

 function loadFromStorage(isInitialLoad=false){
  if(!storage){
   expireStaleLeases();
   return;
  }
  let raw=null;
  try{
   raw=storage.getItem(STORAGE_KEY);
  }catch{
   expireStaleLeases();
   return;
  }
  if(!isInitialLoad&&raw===lastSerialized){
   expireStaleLeases();
   return;
  }
  lastSerialized=raw;
  queues.clear();
  if(!raw)return;
  try{
   const parsed=JSON.parse(raw);
   if(!parsed||typeof parsed!=='object')return;
   const nowMs=now();
   for(const [conversationId,entry]of Object.entries(parsed)){
    if(!conversationId)continue;
    const sanitized=sanitizeStoredQueue(entry,{isInitialLoad,nowMs,tabId});
    if(sanitized.items.length)queues.set(conversationId,sanitized);
   }
  }catch{}
 }

 function persist(){
  if(!storage)return;
  const serialized=serialize();
  if(serialized)storage.setItem(STORAGE_KEY,serialized);
  else storage.removeItem(STORAGE_KEY);
  lastSerialized=serialized||null;
 }

 function cloneQueues(){
  const copy=new Map();
  for(const [k,q]of queues.entries()){
   copy.set(k,{
    ...q,
    items:q.items.map(i=>({...i,attachments:i.attachments.map(a=>({...a}))})),
    handledTerminalJobIds:[...q.handledTerminalJobIds]
   });
  }
  return copy;
 }

 function restoreQueues(backup){
  queues.clear();
  for(const [k,v]of backup.entries())queues.set(k,v);
 }

 function runMutation(fn){
  loadFromStorage(false);
  const backup=cloneQueues();
  const result=fn();
  try{
   persist();
  }catch(error){
   restoreQueues(backup);
   throw error;
  }
  return result;
 }

 function ensure(conversationId){
  let q=queues.get(conversationId);
  if(!q){
   q=emptyQueue(now());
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
  loadFromStorage(false);
  const q=queues.get(conversationId);
  if(!q)return emptyQueue(now());
  return {
   items:q.items.map(item=>({...item,attachments:item.attachments.map(a=>({...a}))})),
   createdAt:q.createdAt,
   paused:q.paused,
   pauseReason:q.pauseReason,
   pauseDetail:q.pauseDetail,
   inFlightId:q.inFlightId,
   editingItemId:q.editingItemId,
   lastDispatchedJobId:q.lastDispatchedJobId,
   handledTerminalJobIds:[...q.handledTerminalJobIds]
  };
 }

 function conversationIds(){
  loadFromStorage(false);
  return [...queues.keys()];
 }

 function enqueue(conversationId,{text='',attachments=[]}={}){
  if(!conversationId)return null;
  const trimmed=String(text||'').trim();
  const normalized=normalizeAttachments(attachments);
  if(!trimmed&&!normalized.length)return null;
  return runMutation(()=>{
   const q=ensure(conversationId);
   const item={
    id:idGenerator(),
    text:trimmed,
    attachments:normalized,
    createdAt:now(),
    updatedAt:null,
    status:'pending',
    claimOwner:null,
    claimUntil:0,
    lastError:null
   };
   q.items.push(item);
   return {...item,attachments:item.attachments.map(a=>({...a}))};
  });
 }

 function edit(conversationId,itemId,{text,attachments}={}){
  return runMutation(()=>{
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
   if(q.editingItemId===itemId){
    q.editingItemId=null;
    q.editingOwner=null;
    q.editingUntil=0;
   }
   return true;
  });
 }

 function setEditing(conversationId,itemId){
  return runMutation(()=>{
   const q=queues.get(conversationId);
   if(!q)return false;
   if(!itemId){
    if(q.editingOwner&&q.editingOwner!==tabId)return false;
    q.editingItemId=null;
    q.editingOwner=null;
    q.editingUntil=0;
    return true;
   }
   const item=q.items.find(x=>x.id===itemId);
   if(!item||item.status==='sending')return false;
   q.editingItemId=itemId;
   q.editingOwner=tabId;
   q.editingUntil=now()+EDIT_TTL_MS;
   return true;
  });
 }

 function renewEditing(conversationId,itemId){
  if(!conversationId||!itemId)return false;
  loadFromStorage(false);
  const q=queues.get(conversationId);
  if(!q)return false;
  const item=q.items.find(x=>x.id===itemId);
  if(!item||item.status==='sending')return false;
  const nowMs=now();
  if(q.editingOwner&&q.editingOwner!==tabId&&q.editingUntil>nowMs){
   return false;
  }
  if(q.editingItemId===itemId&&q.editingOwner===tabId&&q.editingUntil-nowMs>EDIT_TTL_MS/2){
   return true;
  }
  return setEditing(conversationId,itemId);
 }

 function move(conversationId,itemId,direction){
  return runMutation(()=>{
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
   return true;
  });
 }

 function remove(conversationId,itemId){
  return runMutation(()=>{
   const q=queues.get(conversationId);
   if(!q)return false;
   const index=q.items.findIndex(x=>x.id===itemId);
   if(index<0)return false;
   if(q.items[index].status==='sending')return false;
   q.items.splice(index,1);
   if(q.editingItemId===itemId){
    q.editingItemId=null;
    q.editingOwner=null;
    q.editingUntil=0;
   }
   if(!q.items.length){
    q.paused=false;
    q.pauseReason=null;
    q.pauseDetail=null;
    q.handledTerminalJobIds=[];
    q.handledThroughAt=0;
   }
   cleanupIfEmpty(conversationId);
   return true;
  });
 }

 function pause(conversationId,reason='manual',detail=null){
  return runMutation(()=>{
   const q=queues.get(conversationId);
   if(!q||!q.items.length)return false;
   q.paused=true;
   q.pauseReason=reason;
   q.pauseDetail=detail||null;
   return true;
  });
 }

 function resume(conversationId){
  return runMutation(()=>{
   const q=queues.get(conversationId);
   if(!q)return false;
   q.paused=false;
   q.pauseReason=null;
   q.pauseDetail=null;
   for(const item of q.items){
    if(item.status==='pending')item.lastError=null;
   }
   return true;
  });
 }

 function clear(conversationId){
  return runMutation(()=>{
   const q=queues.get(conversationId);
   if(!q)return 0;
   const before=q.items.length;
   q.items=q.items.filter(x=>x.status==='sending');
   if(!q.items.length){
    q.paused=false;
    q.pauseReason=null;
    q.pauseDetail=null;
    q.editingItemId=null;
    q.editingOwner=null;
    q.editingUntil=0;
    q.handledTerminalJobIds=[];
    q.handledThroughAt=0;
   }
   cleanupIfEmpty(conversationId);
   return before-(queues.get(conversationId)?.items.length||0);
  });
 }

 function reconcileWithJobs(conversationId,jobs=[]){
  loadFromStorage(false);
  const q=queues.get(conversationId);
  if(!q||!q.items.length)return {pausedNow:false,reason:null};
  if(!Array.isArray(jobs))return {pausedNow:false,reason:null};
  const own=jobs.filter(j=>conversationOf(j)===conversationId);
  if(!own.length)return {pausedNow:false,reason:null};

  if(q.lastDispatchedJobId){
   const dispatchedJob=own.find(j=>j.id===q.lastDispatchedJobId);
   if(dispatchedJob&&!ACTIVE_JOB_STATUSES.has(dispatchedJob.status)){
    q.lastDispatchedJobId=null;
    q.lastDispatchedAt=0;
    try{persist();}catch{}
   }
  }

  const handled=new Set(q.handledTerminalJobIds);
  const unhandledFailures=[];
  for(const job of own){
   if(!job?.id||handled.has(job.id))continue;
   if(job.status!=='failed'&&job.status!=='interrupted')continue;
   const ts=jobTimestamp(job);
   // Ignore historical failures from before this queue was created or already superseded by handledThroughAt
   if(ts>0&&(ts<q.createdAt||ts<=q.handledThroughAt))continue;
   unhandledFailures.push(job);
  }
  if(!unhandledFailures.length)return {pausedNow:false,reason:null};
  for(const job of unhandledFailures){
   q.handledTerminalJobIds.push(job.id);
   const ts=jobTimestamp(job);
   if(ts>q.handledThroughAt)q.handledThroughAt=ts;
  }
  const errorJob=unhandledFailures.findLast(j=>j.status==='failed'||(j.status==='interrupted'&&j.error&&!j.cancelRequested));
  const reason=errorJob?'error':'cancelled';
  const detail=errorJob?.error||unhandledFailures.at(-1)?.error||null;
  q.paused=true;
  q.pauseReason=reason;
  q.pauseDetail=detail;
  try{persist();}catch{}
  return {pausedNow:true,reason,detail};
 }

 function canDispatchNext(conversationId,{jobs=[],connected=true,ready=true,editingItemId=null}={}){
  loadFromStorage(false);
  if(!connected||!ready)return false;
  const q=queues.get(conversationId);
  if(!q||q.paused||q.inFlightId||!q.items.length)return false;
  const activeEditId=editingItemId||(q.editingUntil>now()?q.editingItemId:null);
  if(activeEditId&&q.items.some(item=>item.id===activeEditId))return false;
  if(isConversationBusy(jobs,conversationId))return false;
  // Wait for recently dispatched job from another tab to appear and settle in jobs snapshot
  if(q.lastDispatchedJobId){
   const seen=Array.isArray(jobs)&&jobs.some(j=>j.id===q.lastDispatchedJobId);
   if(!seen&&now()-q.lastDispatchedAt<DISPATCH_SETTLE_MS)return false;
  }
  return q.items[0].status==='pending';
 }

 async function dispatchNext(conversationId,sendFn,{jobs=[],connected=true,ready=true,editingItemId=null}={}){
  if(!canDispatchNext(conversationId,{jobs,connected,ready,editingItemId})){
   return {dispatched:false};
  }
  const q=queues.get(conversationId);
  const item=q.items[0];
  item.status='sending';
  item.claimOwner=tabId;
  item.claimUntil=now()+CLAIM_TTL_MS;
  item.lastError=null;
  q.inFlightId=item.id;
  try{persist();}catch{}
  try{
   const result=await sendFn(conversationId,item.text,item.attachments.map(a=>({...a})),item.id);
   loadFromStorage(false);
   const latestQ=queues.get(conversationId);
   if(latestQ){
    const currentIndex=latestQ.items.findIndex(x=>x.id===item.id);
    if(currentIndex>=0)latestQ.items.splice(currentIndex,1);
    if(latestQ.inFlightId===item.id)latestQ.inFlightId=null;
    if(latestQ.items.length&&result?.jobId){
     latestQ.lastDispatchedJobId=result.jobId;
     latestQ.lastDispatchedAt=now();
    }else if(!latestQ.items.length){
     latestQ.paused=false;
     latestQ.pauseReason=null;
     latestQ.pauseDetail=null;
     latestQ.lastDispatchedJobId=null;
     latestQ.lastDispatchedAt=0;
     latestQ.handledTerminalJobIds=[];
     latestQ.handledThroughAt=0;
    }
    cleanupIfEmpty(conversationId);
   }
   try{persist();}catch{}
   return {dispatched:true,item:{...item},result};
  }catch(error){
   loadFromStorage(false);
   const latestQ=queues.get(conversationId)||q;
   const targetItem=latestQ.items.find(x=>x.id===item.id)||item;
   if(!latestQ.items.includes(targetItem))latestQ.items.unshift(targetItem);
   targetItem.status='pending';
   targetItem.claimOwner=null;
   targetItem.claimUntil=0;
   targetItem.lastError=error?.message||'Erro ao enviar mensagem.';
   if(latestQ.inFlightId===item.id)latestQ.inFlightId=null;
   latestQ.paused=true;
   latestQ.pauseReason='error';
   latestQ.pauseDetail=targetItem.lastError;
   queues.set(conversationId,latestQ);
   try{persist();}catch{}
   return {dispatched:false,failed:true,error,item:{...targetItem}};
  }
 }

 loadFromStorage(true);

 return {
  get:snapshot,
  sync:()=>loadFromStorage(false),
  conversationIds,
  enqueue,
  edit,
  setEditing,
  renewEditing,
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
 const items=queueState?.items||[];
 if(!items.length){
  container.replaceChildren();
  container.hidden=true;
  if(container.dataset)delete container.dataset.editingId;
  return;
 }
 container.hidden=false;

 // Preserve active inline editor and focus across periodic refreshes
 const existingEditor=editingId&&container.dataset?.editingId===editingId&&typeof container.querySelector==='function'
  ?container.querySelector('.queue-item-editor')
  :null;
 if(existingEditor&&items.some(i=>i.id===editingId&&i.status!=='sending')){
  return;
 }

 container.replaceChildren();
 if(container.dataset){
  if(editingId)container.dataset.editingId=editingId;
  else delete container.dataset.editingId;
 }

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
