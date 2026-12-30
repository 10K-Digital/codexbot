export const UNFILED_FOLDER_ID='__unfiled__';
const VIEW_STORAGE_KEY='codexbot-conversation-org-view';

export function normalizeClientOrganization(raw){
 const folders=Array.isArray(raw?.folders)?raw.folders.filter(f=>f&&typeof f.id==='string'&&typeof f.name==='string').map(f=>({id:f.id,name:f.name,createdAt:f.createdAt||'',updatedAt:f.updatedAt||''})):[];
 const folderIds=new Set(folders.map(f=>f.id));
 const conversations={};
 if(raw?.conversations&&typeof raw.conversations==='object'&&!Array.isArray(raw.conversations)){
  for(const [id,entry]of Object.entries(raw.conversations)){
   if(!id||!entry||typeof entry!=='object')continue;
   conversations[id]={
    folderId:typeof entry.folderId==='string'&&folderIds.has(entry.folderId)?entry.folderId:null,
    pinned:Boolean(entry.pinned),
    pinnedAt:entry.pinned&&typeof entry.pinnedAt==='string'?entry.pinnedAt:null,
    archived:Boolean(entry.archived),
    archivedAt:entry.archived&&typeof entry.archivedAt==='string'?entry.archivedAt:null,
    updatedAt:typeof entry.updatedAt==='string'?entry.updatedAt:''
   };
  }
 }
 return {version:1,folders,conversations};
}

export function buildConversationItems(state,organization){
 const org=normalizeClientOrganization(organization);
 const items=[];
 const agents=Array.isArray(state?.agents)?state.agents:[];
 const byAgent=new Map(agents.map(a=>[a.id,a]));
 for(const [index,a]of agents.entries()){
  const meta=org.conversations[a.id]||{};
  items.push({
   id:a.id,
   kind:'agent',
   name:a.name||a.id,
   ownerName:'',
   agentIndex:index,
   folderId:meta.folderId||null,
   pinned:Boolean(meta.pinned),
   pinnedAt:meta.pinnedAt||null,
   archived:Boolean(meta.archived),
   archivedAt:meta.archivedAt||null,
   raw:a
  });
 }
 for(const c of state?.channels||[]){
  const id='channel:'+c.id;
  const meta=org.conversations[id]||{};
  items.push({
   id,
   kind:'channel',
   name:'# '+(c.name||c.id),
   ownerName:'',
   agentIndex:-1,
   folderId:meta.folderId||null,
   pinned:Boolean(meta.pinned),
   pinnedAt:meta.pinnedAt||null,
   archived:Boolean(meta.archived),
   archivedAt:meta.archivedAt||null,
   raw:c
  });
 }
 for(const thread of state?.messageThreads||[]){
  const meta=org.conversations[thread.id]||{};
  const owner=byAgent.get(thread.agentId)?.name||'';
  items.push({
   id:thread.id,
   kind:'thread',
   name:thread.title||'Thread',
   ownerName:owner,
   agentIndex:-1,
   folderId:meta.folderId||null,
   pinned:Boolean(meta.pinned),
   pinnedAt:meta.pinnedAt||null,
   archived:Boolean(meta.archived),
   archivedAt:meta.archivedAt||null,
   raw:thread
  });
 }
 return items;
}

export function summarizeOrganization(items,organization){
 const org=normalizeClientOrganization(organization);
 const folderCounts=Object.fromEntries(org.folders.map(f=>[f.id,0]));
 let totalActive=0,pinnedCount=0,archivedCount=0,unfiledCount=0;
 for(const item of items){
  if(item.archived){archivedCount++;continue;}
  totalActive++;
  if(item.pinned)pinnedCount++;
  if(item.folderId&&Object.prototype.hasOwnProperty.call(folderCounts,item.folderId))folderCounts[item.folderId]++;
  else unfiledCount++;
 }
 return {totalActive,pinnedCount,archivedCount,unfiledCount,folderCounts};
}

export function filterAndSortConversations(items,{query='',view='all',folderId=null,locale='pt-BR'}={}){
 const q=String(query||'').trim().toLocaleLowerCase(locale);
 const filtered=items.filter(item=>{
  if(view==='archived'){
   if(!item.archived)return false;
  }else{
   if(item.archived)return false;
   if(view==='pinned'&&!item.pinned)return false;
   if(view==='folder'){
    if(folderId===UNFILED_FOLDER_ID){if(item.folderId!==null)return false;}
    else if(folderId&&item.folderId!==folderId)return false;
   }
  }
  if(!q)return true;
  const hay=(item.name+' '+(item.ownerName||'')).toLocaleLowerCase(locale);
  return hay.includes(q);
 });
 const order=new Map(filtered.map((item,i)=>[item.id,i]));
 return filtered.sort((a,b)=>{
  if(a.pinned!==b.pinned)return a.pinned?-1:1;
  if(a.pinned&&b.pinned&&(a.pinnedAt||b.pinnedAt)){
   const cmp=String(b.pinnedAt||'').localeCompare(String(a.pinnedAt||''));
   if(cmp!==0)return cmp;
  }
  return (order.get(a.id)||0)-(order.get(b.id)||0);
 });
}

export function nextKeyboardIndex(currentIndex,key,total){
 if(total<=0)return -1;
 if(key==='Home')return 0;
 if(key==='End')return total-1;
 if(key==='ArrowDown'||key==='ArrowRight')return currentIndex<0?0:(currentIndex+1)%total;
 if(key==='ArrowUp'||key==='ArrowLeft')return currentIndex<0?total-1:(currentIndex-1+total)%total;
 return currentIndex;
}

export function syncBatchSelection(selectedSet,validIds){
 const valid=new Set(validIds);
 for(const id of [...selectedSet]){
  if(!valid.has(id))selectedSet.delete(id);
 }
 return selectedSet;
}

function loadSavedView(storage){
 try{
  const raw=storage?.getItem?.(VIEW_STORAGE_KEY);
  if(!raw)return {view:'all',folderId:null};
  const parsed=JSON.parse(raw);
  const view=['all','pinned','archived','folder'].includes(parsed?.view)?parsed.view:'all';
  const folderId=view==='folder'&&typeof parsed?.folderId==='string'?parsed.folderId:null;
  return {view:view==='folder'&&!folderId?'all':view,folderId};
 }catch{return {view:'all',folderId:null};}
}

export function setupConversationOrganization({api,el,button,icon,t,toast,openDialog,closeDialog,refresh,getState,onStateChange,onExportSelected,storage=globalThis.localStorage}){
 const saved=loadSavedView(storage);
 let view=saved.view;
 let folderId=saved.folderId;
 let batchMode=false;
 let batchMoveFolderId='';
 let lastControlsKey='';
 const selectedIds=new Set();

 function persistView(){
  try{storage?.setItem?.(VIEW_STORAGE_KEY,JSON.stringify({view,folderId}));}catch{}
 }

 function notify(){
  persistView();
  onStateChange?.();
 }

 function getOrganization(){
  return normalizeClientOrganization(getState()?.conversationOrganization);
 }

 function reconcileView(organization){
  if(!getState()?.conversationOrganization)return;
  if(view==='folder'&&folderId&&folderId!==UNFILED_FOLDER_ID){
   if(!organization.folders.some(f=>f.id===folderId)){
    view='all';
    folderId=null;
    persistView();
   }
  }
 }

 function setView(nextView,nextFolderId=null){
  view=nextView;
  folderId=nextView==='folder'?nextFolderId:null;
  selectedIds.clear();
  notify();
 }

 function toggleBatchMode(force){
  batchMode=typeof force==='boolean'?force:!batchMode;
  if(!batchMode)selectedIds.clear();
  notify();
 }

 function toggleBatchSelection(conversationId){
  if(selectedIds.has(conversationId))selectedIds.delete(conversationId);
  else selectedIds.add(conversationId);
  notify();
 }

 function clearBatchSelection(){
  selectedIds.clear();
  notify();
 }

 async function runAction(payload,successMessage){
  const res=await api('conversation-organization',payload);
  await refresh();
  if(successMessage)toast(successMessage);
  return res;
 }

 function openCreateFolderDialog(){
  const form=el('form',{class:'org-dialog-form'});
  const input=el('input',{type:'text',maxlength:'60',required:'',placeholder:t('Ex.: Projetos, Prioridades'),'aria-label':t('Nome da pasta')});
  form.append(el('label',{},t('Nome da pasta')),input);
  const actions=el('div',{class:'org-dialog-actions'});
  actions.append(button(t('Cancelar'),closeDialog,'secondary'),el('button',{type:'submit',class:'primary'},t('Criar pasta')));
  form.append(actions);
  form.onsubmit=async e=>{
   e.preventDefault();
   try{
    const res=await runAction({action:'create-folder',name:input.value},t('Pasta criada.'));
    closeDialog();
    if(res?.folder?.id)setView('folder',res.folder.id);
   }catch(err){toast(err.message);}
  };
  openDialog(t('Nova pasta'),form);
  input.focus();
 }

 function openRenameFolderDialog(folder){
  const form=el('form',{class:'org-dialog-form'});
  const input=el('input',{type:'text',maxlength:'60',required:'','aria-label':t('Novo nome da pasta')});
  input.value=folder.name;
  form.append(el('label',{},t('Novo nome da pasta')),input);
  const actions=el('div',{class:'org-dialog-actions'});
  actions.append(button(t('Cancelar'),closeDialog,'secondary'),el('button',{type:'submit',class:'primary'},t('Salvar nome')));
  form.append(actions);
  form.onsubmit=async e=>{
   e.preventDefault();
   try{
    await runAction({action:'rename-folder',folderId:folder.id,name:input.value},t('Pasta renomeada.'));
    closeDialog();
   }catch(err){toast(err.message);}
  };
  openDialog(t('Renomear pasta'),form);
  input.focus();
  input.select();
 }

 function openDeleteFolderDialog(folder){
  const box=el('div',{class:'org-dialog-form'});
  box.append(
   el('p',{},t('Excluir a pasta "{name}"?',{name:folder.name})),
   el('p',{class:'muted'},t('As conversas desta pasta voltam para a lista geral. Nenhuma conversa ou mensagem será apagada.'))
  );
  const actions=el('div',{class:'org-dialog-actions'});
  actions.append(
   button(t('Cancelar'),closeDialog,'secondary'),
   button(t('Excluir pasta'),async()=>{
    await runAction({action:'delete-folder',folderId:folder.id},t('Pasta excluída. Conversas movidas para a lista geral.'));
    if(view==='folder'&&folderId===folder.id)setView('all');
    closeDialog();
   },'danger')
  );
  box.append(actions);
  openDialog(t('Excluir pasta'),box);
 }

 function openMoveConversationDialog(conversationId,currentFolderId){
  const org=getOrganization();
  const form=el('form',{class:'org-dialog-form'});
  const select=el('select',{'aria-label':t('Escolher pasta')});
  select.append(el('option',{value:''},t('Sem pasta (lista geral)')));
  for(const folder of org.folders){
   select.append(el('option',{value:folder.id},folder.name));
  }
  select.value=currentFolderId||'';
  form.append(el('label',{},t('Mover conversa para')),select);
  const actions=el('div',{class:'org-dialog-actions'});
  actions.append(button(t('Cancelar'),closeDialog,'secondary'),el('button',{type:'submit',class:'primary'},t('Mover')));
  form.append(actions);
  form.onsubmit=async e=>{
   e.preventDefault();
   try{
    await runAction({action:'move',conversationIds:[conversationId],folderId:select.value||null},t('Conversa movida.'));
    closeDialog();
   }catch(err){toast(err.message);}
  };
  openDialog(t('Mover conversa'),form);
  select.focus();
 }

 async function togglePin(conversationId,currentlyPinned){
  await runAction({action:'pin',conversationIds:[conversationId],pinned:!currentlyPinned},currentlyPinned?t('Conversa desafixada.'):t('Conversa fixada.'));
 }

 async function toggleArchive(conversationId,currentlyArchived){
  await runAction({action:'archive',conversationIds:[conversationId],archived:!currentlyArchived},currentlyArchived?t('Conversa restaurada.'):t('Conversa arquivada.'));
 }

 function wireHorizontalKeys(container){
  container.onkeydown=e=>{
   if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
   const focusable=[...container.querySelectorAll('button:not([disabled])')];
   if(!focusable.length)return;
   const idx=focusable.indexOf(document.activeElement);
   const next=nextKeyboardIndex(idx,e.key,focusable.length);
   if(next>=0){e.preventDefault();focusable[next].focus();}
  };
 }

 function renderControls(container,items,organization,visibleIds=items.map(i=>i.id)){
  reconcileView(organization);
  syncBatchSelection(selectedIds,visibleIds);
  const summary=summarizeOrganization(items,organization);
  const controlsKey=JSON.stringify([view,folderId,batchMode,[...selectedIds].sort(),summary,organization.folders.map(f=>[f.id,f.name])]);
  if(controlsKey===lastControlsKey&&container.childElementCount>0)return;
  lastControlsKey=controlsKey;

  const activeEl=document.activeElement;
  const activeFocusKey=activeEl&&container.contains(activeEl)?activeEl.dataset?.orgFocus||'':'';

  const wrap=el('div',{class:'org-controls'});

  const tabs=el('div',{class:'org-tabs',role:'tablist','aria-label':t('Filtros de conversas')});
  const tabDefs=[
   {id:'all',label:t('Todas'),count:summary.totalActive},
   {id:'pinned',label:t('Fixadas'),count:summary.pinnedCount},
   {id:'archived',label:t('Arquivadas'),count:summary.archivedCount}
  ];
  for(const def of tabDefs){
   const active=view===def.id;
   const tabBtn=button('',()=>setView(def.id),'org-tab'+(active?' active':''));
   tabBtn.dataset.orgFocus='tab-'+def.id;
   tabBtn.setAttribute('role','tab');
   tabBtn.setAttribute('aria-selected',String(active));
   tabBtn.append(el('span',{},def.label));
   if(def.count>0)tabBtn.append(el('span',{class:'org-count'},String(def.count)));
   tabs.append(tabBtn);
  }
  const batchBtn=button(batchMode?t('Concluir'):t('Organizar'),()=>toggleBatchMode(),'org-batch-toggle'+(batchMode?' active':''));
  batchBtn.dataset.orgFocus='batch-toggle';
  batchBtn.setAttribute('aria-pressed',String(batchMode));
  tabs.append(batchBtn);
  wireHorizontalKeys(tabs);
  wrap.append(tabs);

  if(view!=='archived'){
   const foldersBar=el('div',{class:'org-folders',role:'toolbar','aria-label':t('Pastas de conversas')});
   const allFoldersBtn=button(t('Geral'),()=>setView('all'),'org-folder-chip'+(view==='all'?' active':''));
   allFoldersBtn.dataset.orgFocus='folder-all';
   allFoldersBtn.setAttribute('aria-pressed',String(view==='all'));
   foldersBar.append(allFoldersBtn);

   if(organization.folders.length>0){
    const unfiledActive=view==='folder'&&folderId===UNFILED_FOLDER_ID;
    const unfiledBtn=button('',()=>setView('folder',UNFILED_FOLDER_ID),'org-folder-chip'+(unfiledActive?' active':''));
    unfiledBtn.dataset.orgFocus='folder-unfiled';
    unfiledBtn.setAttribute('aria-pressed',String(unfiledActive));
    unfiledBtn.append(el('span',{},t('Sem pasta')),el('span',{class:'org-count'},String(summary.unfiledCount)));
    foldersBar.append(unfiledBtn);
   }

   for(const folder of organization.folders){
    const active=view==='folder'&&folderId===folder.id;
    const chipWrap=el('div',{class:'org-folder-item'+(active?' active':'')});
    const chipBtn=button('',()=>setView('folder',folder.id),'org-folder-chip'+(active?' active':''));
    chipBtn.dataset.orgFocus='folder-'+folder.id;
    chipBtn.setAttribute('aria-pressed',String(active));
    chipBtn.append(el('span',{class:'org-folder-name'},folder.name),el('span',{class:'org-count'},String(summary.folderCounts[folder.id]||0)));
    const renameBtn=button('',()=>openRenameFolderDialog(folder),'org-folder-action');
    renameBtn.dataset.orgFocus='folder-rename-'+folder.id;
    renameBtn.append(icon('edit'));
    renameBtn.title=t('Renomear pasta');
    renameBtn.setAttribute('aria-label',t('Renomear pasta {name}',{name:folder.name}));
    const deleteBtn=button('',()=>openDeleteFolderDialog(folder),'org-folder-action');
    deleteBtn.dataset.orgFocus='folder-delete-'+folder.id;
    deleteBtn.append(icon('trash'));
    deleteBtn.title=t('Excluir pasta');
    deleteBtn.setAttribute('aria-label',t('Excluir pasta {name}',{name:folder.name}));
    chipWrap.append(chipBtn,renameBtn,deleteBtn);
    foldersBar.append(chipWrap);
   }

   const addFolderBtn=button('',openCreateFolderDialog,'org-folder-add');
   addFolderBtn.dataset.orgFocus='folder-add';
   addFolderBtn.append(icon('plus'),el('span',{},t('Pasta')));
   addFolderBtn.setAttribute('aria-label',t('Criar nova pasta'));
   foldersBar.append(addFolderBtn);
   wireHorizontalKeys(foldersBar);
   wrap.append(foldersBar);
  }

  if(batchMode){
   const batchBar=el('div',{class:'org-batch-bar',role:'region','aria-label':t('Ações em lote')});
   const countLabel=el('span',{class:'org-batch-count'},selectedIds.size?t('{count} selecionadas',{count:selectedIds.size}):t('Selecione conversas'));
   const moveSelect=el('select',{'aria-label':t('Pasta de destino para mover em lote')});
   moveSelect.dataset.orgFocus='batch-select';
   moveSelect.append(el('option',{value:''},t('Sem pasta (geral)')));
   for(const folder of organization.folders)moveSelect.append(el('option',{value:folder.id},folder.name));
   if(batchMoveFolderId&&!organization.folders.some(f=>f.id===batchMoveFolderId))batchMoveFolderId='';
   moveSelect.value=batchMoveFolderId;
   moveSelect.onchange=()=>{batchMoveFolderId=moveSelect.value;};
   const moveBtn=button(t('Mover'),async()=>{
    if(!selectedIds.size)return toast(t('Selecione ao menos uma conversa.'));
    await runAction({action:'move',conversationIds:[...selectedIds],folderId:moveSelect.value||null},t('Conversas movidas.'));
    clearBatchSelection();
   },'org-batch-action');
   moveBtn.dataset.orgFocus='batch-move';
   moveBtn.disabled=!selectedIds.size;

   const pinBtn=button(view==='pinned'?t('Desafixar'):t('Fixar'),async()=>{
    if(!selectedIds.size)return toast(t('Selecione ao menos uma conversa.'));
    await runAction({action:'pin',conversationIds:[...selectedIds],pinned:view!=='pinned'},view==='pinned'?t('Conversas desafixadas.'):t('Conversas fixadas.'));
    clearBatchSelection();
   },'org-batch-action');
   pinBtn.dataset.orgFocus='batch-pin';
   pinBtn.disabled=!selectedIds.size;

   const archiveBtn=button(view==='archived'?t('Restaurar'):t('Arquivar'),async()=>{
    if(!selectedIds.size)return toast(t('Selecione ao menos uma conversa.'));
    await runAction({action:'archive',conversationIds:[...selectedIds],archived:view!=='archived'},view==='archived'?t('Conversas restauradas.'):t('Conversas arquivadas.'));
    clearBatchSelection();
   },'org-batch-action');
   archiveBtn.dataset.orgFocus='batch-archive';
   archiveBtn.disabled=!selectedIds.size;

   batchBar.append(countLabel,moveSelect,moveBtn,pinBtn,archiveBtn);
   if(typeof onExportSelected==='function'){
    const exportBtn=button(t('Exportar'),()=>{
     if(!selectedIds.size)return toast(t('Selecione ao menos uma conversa.'));
     onExportSelected([...selectedIds]);
    },'org-batch-action');
    exportBtn.dataset.orgFocus='batch-export';
    exportBtn.disabled=!selectedIds.size;
    batchBar.append(exportBtn);
   }
   wrap.append(batchBar);
  }

  container.replaceChildren(wrap);
  if(activeFocusKey){
   const nextTarget=container.querySelector(`[data-org-focus="${CSS.escape(activeFocusKey)}"]`);
   if(nextTarget&&!nextTarget.disabled)nextTarget.focus();
   else if(activeFocusKey.startsWith('batch-'))container.querySelector('[data-org-focus="batch-toggle"]')?.focus();
  }
 }

 function handleNavKeydown(e,navElement){
  if(e.key==='Escape'&&batchMode){
   e.preventDefault();
   toggleBatchMode(false);
   return;
  }
  if(!['ArrowDown','ArrowUp','Home','End'].includes(e.key))return;
  const rows=[...navElement.querySelectorAll('.conv-row')];
  if(!rows.length)return;
  const activeEl=document.activeElement;
  const current=rows.findIndex(r=>r===activeEl||r.contains(activeEl));
  const next=nextKeyboardIndex(current,e.key,rows.length);
  if(next>=0){
   e.preventDefault();
   const preferCheck=batchMode&&activeEl?.classList?.contains('conv-batch-check');
   const target=preferCheck?rows[next].querySelector('.conv-batch-check'):rows[next].querySelector('.agent-button');
   target?.focus();
  }
 }

 return {
  getViewState:()=>({view,folderId,batchMode,selectedIds:new Set(selectedIds)}),
  setView,
  toggleBatchMode,
  toggleBatchSelection,
  clearBatchSelection,
  openCreateFolderDialog,
  openRenameFolderDialog,
  openDeleteFolderDialog,
  openMoveConversationDialog,
  togglePin,
  toggleArchive,
  renderControls,
  handleNavKeydown
 };
}
