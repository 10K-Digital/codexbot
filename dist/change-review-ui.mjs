import {
 createReviewStore,
 filterReviewFiles,
 flattenHunkTargets,
 formatReviewForComposer,
 composeWithDraft
} from './change-review.mjs';

const STATUS_LABELS={
 modified:'M',
 added:'A',
 deleted:'D',
 renamed:'R',
 untracked:'U',
 workspace:'W'
};

const STATUS_TITLES={
 modified:'Modificado',
 added:'Adicionado',
 deleted:'Removido',
 renamed:'Renomeado',
 untracked:'Novo arquivo',
 workspace:'Arquivo do workspace'
};

export function createChangeReviewController({
 container,
 countBadge,
 api,
 el,
 button,
 t,
 toast,
 storage=localStorage,
 getDraft,
 setDraftAndOpenChat
}){
 let currentConversation=null;
 let requestVersion=0;
 let loading=false;
 let errorMessage='';
 let payload=null;
 let activeFilePath=null;
 let activeHunkId=null;
 let activeFilter='all';
 let openCommentKey=null;
 let editingCommentId=null;
 let draftCommentText='';
 let store=null;

 function getStore(conversationId){
  if(!store||currentConversation!==conversationId){
   store=createReviewStore(storage,conversationId);
  }
  return store;
 }

 function updateBadge(){
  if(!countBadge)return;
  const count=payload?.summary?.totalFiles||0;
  countBadge.textContent=count?String(count):'';
 }

 function syncConversation(conversationId){
  if(!conversationId||currentConversation===conversationId)return;
  currentConversation=conversationId;
  store=createReviewStore(storage,conversationId);
  activeFilePath=null;
  activeHunkId=null;
  activeFilter='all';
  openCommentKey=null;
  editingCommentId=null;
  draftCommentText='';
  payload=null;
  errorMessage='';
  loading=false;
  requestVersion++;
  updateBadge();
 }

 async function load(conversationId,{force=false}={}){
  if(!conversationId)return;
  const changed=currentConversation!==conversationId;
  if(changed)syncConversation(conversationId);
  if(!force&&!changed&&(payload||loading||errorMessage)){
   return;
  }
  const version=++requestVersion;
  loading=true;
  errorMessage='';
  render();
  try{
   const result=await api('changes?conversationId='+encodeURIComponent(conversationId));
   if(version!==requestVersion)return;
   payload=result;
   loading=false;
   if(result.files?.length&&!result.files.some(f=>f.path===activeFilePath)){
    activeFilePath=result.files[0].path;
    activeHunkId=result.files[0].hunks?.[0]?.id||null;
   }
   updateBadge();
   render();
  }catch(err){
   if(version!==requestVersion)return;
   loading=false;
   errorMessage=err?.message||t('Não foi possível carregar as alterações do workspace.');
   render();
  }
 }

 function focusHunk(filePath,hunkId){
  activeFilePath=filePath;
  activeHunkId=hunkId;
  render();
  const node=container.querySelector(`[data-hunk-id="${CSS.escape(hunkId)}"]`);
  if(node){
   node.scrollIntoView({block:'nearest',behavior:'smooth'});
   node.focus?.({preventScroll:true});
  }
 }

 function stepHunk(delta){
  if(!payload?.files?.length||!store)return;
  const visibleFiles=filterReviewFiles(payload.files,store,activeFilter);
  const targets=flattenHunkTargets(visibleFiles);
  if(!targets.length)return;
  let idx=targets.findIndex(item=>item.filePath===activeFilePath&&item.hunkId===activeHunkId);
  if(idx<0)idx=delta>0?-1:0;
  const nextIdx=(idx+delta+targets.length)%targets.length;
  const target=targets[nextIdx];
  focusHunk(target.filePath,target.hunkId);
 }

 function sendToComposer(){
  if(!store||!payload)return;
  const comments=store.getAllComments();
  if(!comments.length){
   toast(t('Adicione pelo menos um comentário local antes de levar ao compositor.'));
   return;
  }
  const formatted=formatReviewForComposer({comments,files:payload.files||[]});
  if(!formatted)return;
  const combined=composeWithDraft(getDraft(),formatted);
  setDraftAndOpenChat(combined);
  toast(t('Comentários inseridos no compositor. Revise e decida se deseja enviar.'));
 }

 function render(focusTarget=null){
  const activeEl=document.activeElement;
  const restoreKey=focusTarget||(activeEl&&container.contains(activeEl)?activeEl.dataset?.crFocus||null:null);
  container.replaceChildren();
  const reviewStore=getStore(currentConversation);

  const header=el('div',{class:'cr-header'});
  const titleGroup=el('div',{class:'cr-title-group'});
  titleGroup.append(
   el('h2',{},t('Revisão de alterações')),
   el('p',{class:'intro'},t('Inspecione arquivos do workspace desta conversa, marque trechos revisados e consolide comentários no compositor.'))
  );
  const headerActions=el('div',{class:'cr-header-actions'});
  const refreshBtn=button(t('Atualizar'),()=>void load(currentConversation,{force:true}),'cr-btn');
  refreshBtn.disabled=loading||!currentConversation;
  headerActions.append(refreshBtn);
  header.append(titleGroup,headerActions);
  container.append(header);

  if(loading){
   const status=el('div',{class:'cr-state cr-loading',role:'status','aria-live':'polite'});
   status.append(el('p',{},t('Carregando alterações do workspace…')));
   container.append(status);
   return;
  }

  if(errorMessage){
   const errBox=el('div',{class:'cr-state cr-error',role:'alert'});
   errBox.append(
    el('p',{},errorMessage),
    button(t('Tentar novamente'),()=>void load(currentConversation,{force:true}),'primary')
   );
   container.append(errBox);
   return;
  }

  if(!payload){
   container.append(el('p',{class:'empty'},t('Conecte o Mac para revisar as alterações do workspace.')));
   return;
  }

  if(payload.supported===false){
   const box=el('div',{class:'cr-state cr-empty'});
   box.append(el('p',{},t('A revisão de arquivos está disponível em conversas individuais com agentes e em threads.')));
   container.append(box);
   return;
  }

  const allFiles=payload.files||[];
  if(!allFiles.length){
   const box=el('div',{class:'cr-state cr-empty'});
   box.append(el('p',{},payload.mode==='git'
    ? t('Nenhuma alteração pendente no repositório deste workspace.')
    : t('Nenhum arquivo encontrado no workspace desta conversa ainda.')));
   container.append(box);
   return;
  }

  const progress=reviewStore.getProgress(allFiles);
  const toolbar=el('div',{class:'cr-toolbar'});

  const stats=el('div',{class:'cr-stats','aria-live':'polite'});
  const modeLabel=payload.mode==='git'?'Git':'Workspace';
  stats.append(
   el('span',{class:'cr-pill cr-mode'},modeLabel),
   el('span',{class:'cr-stat'},t('{count} arquivos',{count:allFiles.length})),
   el('span',{class:'cr-stat cr-add'},`+${payload.summary?.additions||0}`),
   el('span',{class:'cr-stat cr-del'},`-${payload.summary?.deletions||0}`),
   el('span',{class:'cr-stat'},t('{done}/{total} trechos revisados',{done:progress.reviewedHunks,total:progress.totalHunks}))
  );
  if(payload.truncated){
   stats.append(el('span',{class:'cr-pill cr-warn'},t('Lista parcial')));
  }

  const navControls=el('div',{class:'cr-nav-controls'});
  const prevBtn=button(t('Trecho anterior'),()=>stepHunk(-1),'cr-btn');
  prevBtn.setAttribute('aria-label',t('Ir para o trecho anterior (tecla K)'));
  const nextBtn=button(t('Próximo trecho'),()=>stepHunk(1),'cr-btn');
  nextBtn.setAttribute('aria-label',t('Ir para o próximo trecho (tecla J)'));
  const composeBtn=button(
   progress.commentCount
    ? t('Levar comentários ao compositor ({count})',{count:progress.commentCount})
    : t('Levar comentários ao compositor'),
   sendToComposer,
   'primary cr-compose-btn'
  );
  composeBtn.dataset.crFocus='compose';
  composeBtn.disabled=progress.commentCount===0;
  navControls.append(prevBtn,nextBtn);
  if(progress.commentCount>0){
   const clearBtn=button(t('Limpar comentários'),()=>{
    reviewStore.clearComments();
    draftCommentText='';
    openCommentKey=null;
    editingCommentId=null;
    render('compose');
   },'cr-btn');
   clearBtn.dataset.crFocus='clear-comments';
   navControls.append(clearBtn);
  }
  navControls.append(composeBtn);
  toolbar.append(stats,navControls);
  container.append(toolbar);

  const orphaned=reviewStore.getOrphanedComments(allFiles);
  if(orphaned.length){
   const orphanBox=el('div',{class:'cr-comments cr-orphaned'});
   orphanBox.append(el('p',{class:'cr-notice'},t('Comentários de versões anteriores ({count}) — os trechos originais mudaram:',{count:orphaned.length})));
   for(const c of orphaned){
    const item=el('div',{class:'cr-comment-item'});
    item.append(el('code',{class:'cr-hunk-header'},`${c.filePath} ${c.hunkHeader||''}`.trim()));
    item.append(el('p',{class:'cr-comment-text'},c.text));
    const itemActions=el('div',{class:'cr-comment-actions'});
    itemActions.append(
     button(t('Remover'),()=>{reviewStore.deleteComment(c.id);render();},'text-link')
    );
    item.append(itemActions);
    orphanBox.append(item);
   }
   container.append(orphanBox);
  }

  const filterBar=el('div',{class:'cr-filters',role:'group','aria-label':t('Filtrar arquivos')});
  const filterDefs=[
   ['all',t('Todos ({count})',{count:allFiles.length})],
   ['unreviewed',t('Não revisados')],
   ['commented',t('Com comentários ({count})',{count:progress.commentCount})],
   ['referenced',t('Na conversa ({count})',{count:payload.summary?.referencedFiles||0})]
  ];
  for(const [id,label] of filterDefs){
   const fbtn=button(label,()=>{activeFilter=id;render(`filter:${id}`);},'cr-filter'+(activeFilter===id?' active':''));
   fbtn.dataset.crFocus=`filter:${id}`;
   fbtn.setAttribute('aria-pressed',String(activeFilter===id));
   filterBar.append(fbtn);
  }
  container.append(filterBar);

  const visibleFiles=filterReviewFiles(allFiles,reviewStore,activeFilter);
  if(!visibleFiles.length){
   const box=el('div',{class:'cr-state cr-empty'});
   box.append(
    el('p',{},t('Nenhum arquivo corresponde ao filtro selecionado.')),
    button(t('Mostrar todos'),()=>{activeFilter='all';render();},'cr-btn')
   );
   container.append(box);
   return;
  }

  if(!visibleFiles.some(f=>f.path===activeFilePath)){
   activeFilePath=visibleFiles[0].path;
   activeHunkId=visibleFiles[0].hunks?.[0]?.id||null;
  }

  const layout=el('div',{class:'cr-layout'});
  const fileList=el('aside',{class:'cr-file-list','aria-label':t('Arquivos alterados')});

  for(const file of visibleFiles){
   const hunks=file.hunks||[];
   const fileReviewed=hunks.length>0&&hunks.every(h=>reviewStore.isReviewed(file.path,h.id));
   const fileComments=reviewStore.getFileComments(file.path).length;
   const item=button('',()=>{
    activeFilePath=file.path;
    activeHunkId=hunks[0]?.id||null;
    render(`file:${file.path}`);
   },'cr-file-item'+(file.path===activeFilePath?' active':'')+(fileReviewed?' reviewed':''));
   item.dataset.crFocus=`file:${file.path}`;
   item.setAttribute('aria-current',file.path===activeFilePath?'true':'false');

   const topRow=el('div',{class:'cr-file-row'});
   const badge=el('span',{class:`cr-status cr-status-${file.status}`,title:t(STATUS_TITLES[file.status]||file.status)},STATUS_LABELS[file.status]||'M');
   const name=el('span',{class:'cr-file-path'},file.path);
   topRow.append(badge,name);

   const metaRow=el('div',{class:'cr-file-meta'});
   metaRow.append(
    el('span',{class:'cr-add'},`+${file.additions||0}`),
    el('span',{class:'cr-del'},`-${file.deletions||0}`)
   );
   if(file.referencedInConversation){
    metaRow.append(el('span',{class:'cr-tag cr-tag-ref'},t('Na conversa')));
   }
   if(fileReviewed){
    metaRow.append(el('span',{class:'cr-tag cr-tag-done'},t('Revisado')));
   }
   if(fileComments){
    metaRow.append(el('span',{class:'cr-tag cr-tag-comment'},String(fileComments)));
   }
   item.append(topRow,metaRow);
   fileList.append(item);
  }

  const activeFile=visibleFiles.find(f=>f.path===activeFilePath)||visibleFiles[0];
  const diffPane=el('div',{class:'cr-diff-pane'});

  const fileHeader=el('div',{class:'cr-file-header'});
  const fileHeading=el('div',{class:'cr-file-heading'});
  fileHeading.append(
   el('span',{class:`cr-status cr-status-${activeFile.status}`},STATUS_LABELS[activeFile.status]||'M'),
   el('h3',{class:'cr-active-path'},activeFile.path)
  );
  if(activeFile.referencedInConversation){
   fileHeading.append(el('span',{class:'cr-tag cr-tag-ref'},t('Mencionado na conversa')));
  }
  const fileActions=el('div',{class:'cr-file-actions'});
  const activeHunkIds=(activeFile.hunks||[]).map(h=>h.id);
  const allFileReviewed=activeHunkIds.length>0&&activeHunkIds.every(id=>reviewStore.isReviewed(activeFile.path,id));
  if(activeHunkIds.length){
   const markAllBtn=button(
    allFileReviewed?t('Desmarcar arquivo'):t('Marcar arquivo revisado'),
    ()=>{
     reviewStore.markFileReviewed(activeFile.path,activeHunkIds,!allFileReviewed);
     render();
    },
    'cr-btn'+(allFileReviewed?' active':'')
   );
   markAllBtn.setAttribute('aria-pressed',String(allFileReviewed));
   fileActions.append(markAllBtn);
  }
  fileHeader.append(fileHeading,fileActions);
  diffPane.append(fileHeader);

  if(activeFile.binary){
   const binBox=el('div',{class:'cr-state cr-empty'});
   binBox.append(el('p',{},t('Arquivo binário — visualização de diff indisponível.')));
   diffPane.append(binBox);
  }else if(!activeFile.hunks?.length){
   const emptyBox=el('div',{class:'cr-state cr-empty'});
   emptyBox.append(el('p',{},t('Sem trechos de texto alterados para exibir neste arquivo.')));
   diffPane.append(emptyBox);
  }else{
   if(activeFile.truncated){
    diffPane.append(el('p',{class:'cr-notice'},t('Arquivo grande: exibindo os primeiros trechos disponíveis.')));
   }
   for(const hunk of activeFile.hunks){
    const reviewed=reviewStore.isReviewed(activeFile.path,hunk.id);
    const comments=reviewStore.getComments(activeFile.path,hunk.id);
    const commentKey=`${activeFile.path}::${hunk.id}`;
    const card=el('article',{
     class:'cr-hunk'+(reviewed?' reviewed':'')+(activeHunkId===hunk.id?' focused':''),
     'data-hunk-id':hunk.id,
     tabindex:'-1'
    });

    const hunkHead=el('div',{class:'cr-hunk-head'});
    hunkHead.append(el('code',{class:'cr-hunk-header'},hunk.header));
    const hunkActions=el('div',{class:'cr-hunk-actions'});
    const revBtn=button(reviewed?t('Revisado'):t('Marcar revisado'),()=>{
     reviewStore.toggleReviewed(activeFile.path,hunk.id);
     activeHunkId=hunk.id;
     render(`rev:${hunk.id}`);
    },'cr-btn cr-rev-btn'+(reviewed?' active':''));
    revBtn.dataset.crFocus=`rev:${hunk.id}`;
    revBtn.setAttribute('aria-pressed',String(reviewed));

    const cmtBtn=button(t('Comentar'),()=>{
     openCommentKey=openCommentKey===commentKey?null:commentKey;
     editingCommentId=null;
     draftCommentText='';
     activeHunkId=hunk.id;
     render();
     const input=container.querySelector('.cr-comment-input');
     input?.focus();
    },'cr-btn');
    cmtBtn.dataset.crFocus=`cmt:${hunk.id}`;
    hunkActions.append(revBtn,cmtBtn);
    hunkHead.append(hunkActions);
    card.append(hunkHead);

    const codeWrap=el('div',{class:'cr-diff-lines',role:'region','aria-label':hunk.header});
    for(const line of hunk.lines){
     const row=el('div',{class:`cr-line cr-line-${line.type}`});
     const oldNum=el('span',{class:'cr-ln'},line.oldLine==null?'':String(line.oldLine));
     const newNum=el('span',{class:'cr-ln'},line.newLine==null?'':String(line.newLine));
     const prefix=el('span',{class:'cr-prefix'},line.type==='add'?'+':line.type==='del'?'-':' ');
     const text=el('span',{class:'cr-code'},line.text);
     row.append(oldNum,newNum,prefix,text);
     codeWrap.append(row);
    }
    card.append(codeWrap);

    if(comments.length||openCommentKey===commentKey){
     const commentBox=el('div',{class:'cr-comments'});
     for(const c of comments){
      const item=el('div',{class:'cr-comment-item'});
      if(editingCommentId===c.id){
       const editArea=el('textarea',{class:'cr-comment-input',rows:'2','aria-label':t('Editar comentário')});
       editArea.value=c.text;
       const editActions=el('div',{class:'cr-comment-actions'});
       editActions.append(
        button(t('Salvar'),()=>{
         if(reviewStore.updateComment(c.id,editArea.value)){
          editingCommentId=null;
          render();
         }
        },'primary'),
        button(t('Cancelar'),()=>{editingCommentId=null;render();},'cr-btn')
       );
       item.append(editArea,editActions);
      }else{
       item.append(el('p',{class:'cr-comment-text'},c.text));
       const itemActions=el('div',{class:'cr-comment-actions'});
       itemActions.append(
        button(t('Editar'),()=>{editingCommentId=c.id;openCommentKey=null;render();},'text-link'),
        button(t('Remover'),()=>{reviewStore.deleteComment(c.id);render();},'text-link')
       );
       item.append(itemActions);
      }
      commentBox.append(item);
     }

     if(openCommentKey===commentKey){
      const form=el('form',{class:'cr-comment-form'});
      const area=el('textarea',{
       class:'cr-comment-input',
       rows:'2',
       placeholder:t('Escreva um comentário local sobre este trecho…'),
       'aria-label':t('Comentário sobre o trecho')
      });
      area.value=draftCommentText;
      area.oninput=()=>{draftCommentText=area.value;};
      const formActions=el('div',{class:'cr-comment-actions'});
      const saveBtn=el('button',{type:'submit',class:'primary'},t('Salvar comentário'));
      const cancelBtn=button(t('Cancelar'),()=>{openCommentKey=null;draftCommentText='';render(`cmt:${hunk.id}`);},'cr-btn');
      formActions.append(saveBtn,cancelBtn);
      form.append(area,formActions);
      form.onsubmit=e=>{
       e.preventDefault();
       if(reviewStore.addComment({
        filePath:activeFile.path,
        hunkId:hunk.id,
        hunkHeader:hunk.header,
        text:area.value
       })){
        openCommentKey=null;
        draftCommentText='';
        render(`cmt:${hunk.id}`);
       }
      };
      commentBox.append(form);
     }
     card.append(commentBox);
    }

    diffPane.append(card);
   }
  }

  layout.append(fileList,diffPane);
  container.append(layout);
  if(restoreKey){
   const nextFocus=container.querySelector(`[data-cr-focus="${CSS.escape(restoreKey)}"]`);
   nextFocus?.focus?.({preventScroll:true});
  }
 }

 function handleKeydown(e){
  if(container.hidden)return;
  if(document.querySelector('dialog[open],.sidebar.open'))return;
  const tag=document.activeElement?.tagName;
  if(tag==='INPUT'||tag==='TEXTAREA'||tag==='SELECT'||document.activeElement?.isContentEditable)return;
  if(e.metaKey||e.ctrlKey||e.altKey)return;
  if(e.key==='j'){e.preventDefault();stepHunk(1);}
  else if(e.key==='k'){e.preventDefault();stepHunk(-1);}
 }

 return {
  syncConversation,
  load,
  render,
  stepHunk,
  handleKeydown
 };
}
