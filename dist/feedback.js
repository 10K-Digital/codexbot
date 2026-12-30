import {t,locale} from './i18n.mjs';

const STATUS_LABELS={open:'Aberto',in_review:'Em revisão',resolved:'Resolvido',archived:'Arquivado'};
const PRIORITY_LABELS={low:'Baixa',medium:'Média',high:'Alta',critical:'Crítica'};
const CATEGORY_LABELS={quality:'Qualidade',bug:'Bug',ux:'UX',instruction:'Instrução',other:'Outro'};

export function setupFeedback({api,el,button,iconButton,openDialog,toast,refresh,getState,getSelected=()=>'',onNavigate}){
 const close=()=>document.querySelector('#dialog')?.close();
 const filters={query:'',status:'all',priority:'all',groupId:'all'};
 let selectedIds=new Set();
 let activeTab='items';

 function agentName(id){
  return getState().agents?.find(a=>a.id===id)?.name||id||t('Geral');
 }

 function conversationLabel(conversationId,agentId){
  if(!conversationId)return agentName(agentId);
  const thread=(getState().messageThreads||[]).find(x=>x.id===conversationId);
  if(thread)return t('Thread')+' · '+(thread.title||agentName(thread.agentId));
  if(conversationId.startsWith('channel:')){
   const ch=(getState().channels||[]).find(c=>'channel:'+c.id===conversationId);
   if(ch)return '# '+ch.name;
  }
  return agentName(conversationId);
 }

 function makeSelect(options,value,ariaLabel,onChange){
  const sel=el('select',{'aria-label':t(ariaLabel)});
  for(const [val,label]of options)sel.append(el('option',{value:val},t(label)));
  sel.value=value;
  if(onChange)sel.addEventListener('change',()=>onChange(sel.value,sel));
  return sel;
 }

 function openComposer({messageId=null,conversationId=null,initialRating=0}={}){
  const state=getState();
  const targetConv=conversationId||getSelected();
  const savedRating=messageId?state.feedback?.ratings?.[messageId]:null;
  const groups=state.feedback?.groups||[];

  const box=el('div',{class:'feedback-form'});
  const errorBox=el('p',{class:'feedback-error',role:'alert',hidden:''});
  const setError=msg=>{errorBox.textContent=msg||'';errorBox.hidden=!msg;};

  let rating=initialRating||(savedRating?.rating??(messageId?-1:0));
  const ratingWrap=el('div',{class:'feedback-rating-row',role:'group','aria-label':t('Tipo de avaliação')});
  const ratingButtons=[];
  const ratingChoices=messageId?[[1,'Gostei'],[-1,'Não gostei']]:[[1,'Positivo'],[-1,'Negativo'],[0,'Observação']];
  for(const [val,lbl]of ratingChoices){
   const b=button(t(lbl),()=>{
    rating=val;
    for(const [v,btn]of ratingButtons)btn.setAttribute('aria-pressed',String(v===rating));
   },'feedback-chip');
   b.setAttribute('aria-pressed',String(val===rating));
   ratingButtons.push([val,b]);
   ratingWrap.append(b);
  }

  const dirty=new Set();
  const titleInput=el('input',{type:'text',maxlength:'160',placeholder:t('Resumo curto (opcional)'),'aria-label':t('Título do feedback')});
  titleInput.value='';
  titleInput.addEventListener('input',()=>dirty.add('title'));

  const commentInput=el('textarea',{rows:'4',maxlength:'4000','aria-label':t('Comentário do feedback'),placeholder:t('Descreva o que aconteceu, o que manter ou o que melhorar...')});
  commentInput.value=savedRating?.comment||'';
  commentInput.addEventListener('input',()=>dirty.add('comment'));

  const metaGrid=el('div',{class:'feedback-meta-grid'});
  const prioritySel=makeSelect(Object.entries(PRIORITY_LABELS),rating===-1?'medium':'low','Prioridade',()=>dirty.add('priority'));
  const categorySel=makeSelect(Object.entries(CATEGORY_LABELS),'quality','Categoria',()=>dirty.add('category'));
  const groupOptions=[['','Sem grupo'],...groups.map(g=>[g.id,g.name])];
  const groupSel=makeSelect(groupOptions,'','Grupo',()=>dirty.add('groupId'));
  const wrapField=(lbl,ctrl)=>{const l=el('label',{class:'feedback-field'});l.append(el('span',{},t(lbl)),ctrl);return l;};
  metaGrid.append(wrapField('Prioridade',prioritySel),wrapField('Categoria',categorySel),wrapField('Grupo',groupSel));

  const includeContext=el('input',{type:'checkbox'});
  includeContext.checked=true;
  const includeRow=el('label',{class:'feedback-toggle'});
  includeRow.append(includeContext,el('span',{},t('Incluir contexto sanitizado da conversa')));

  const previewSection=el('section',{class:'feedback-preview-box','aria-live':'polite'});
  const previewHeader=el('div',{class:'feedback-preview-head'});
  const previewBadge=el('span',{class:'feedback-badge'},t('Carregando prévia...'));
  previewHeader.append(el('strong',{},t('Prévia do contexto coletado')),previewBadge);
  const previewBody=el('pre',{class:'feedback-preview-text'},t('Carregando contexto...'));
  previewSection.append(previewHeader,previewBody);

  includeContext.addEventListener('change',()=>{dirty.add('includeContext');previewSection.hidden=!includeContext.checked;});

  const actionsRow=el('div',{class:'feedback-actions-row'});
  const saveBtn=button(t('Salvar feedback'),async()=>{
   setError('');
   if(!messageId&&!commentInput.value.trim()){setError(t('Escreva um comentário para registrar o feedback da conversa.'));commentInput.focus();return;}
   saveBtn.disabled=true;
   try{
    const payload={
     ...(messageId?{messageId}:{conversationId:targetConv}),
     rating,
     title:titleInput.value.trim(),
     comment:commentInput.value.trim(),
     priority:prioritySel.value,
     category:categorySel.value,
     groupId:groupSel.value||null,
     includeContext:includeContext.checked,
    };
    await api('feedback/create',payload);
    close();
    await refresh();
    toast('Feedback salvo localmente.');
   }catch(e){
    setError(e.message||t('Não foi possível salvar o feedback.'));
   }finally{
    saveBtn.disabled=false;
   }
  },'primary');
  const cancelBtn=button(t('Cancelar'),()=>close());
  actionsRow.append(saveBtn,cancelBtn);

  box.append(
   el('p',{class:'muted'},messageId?t('Este feedback fica vinculado à resposta selecionada e salvo apenas localmente.'):t('Registre um feedback sobre a conversa atual ({name}). Nenhuma telemetria externa é enviada.',{name:conversationLabel(targetConv)})),
   errorBox,
   ratingWrap,
   wrapField('Título (opcional)',titleInput),
   wrapField(messageId?'Comentário':'Comentário (obrigatório)',commentInput),
   metaGrid,
   includeRow,
   previewSection,
   actionsRow
  );

  openDialog(messageId?t('Feedback da resposta'):t('Registrar feedback da conversa'),box);
  commentInput.focus();

  if(savedRating)saveBtn.disabled=true;
  void api('feedback/preview',messageId?{messageId}:{conversationId:targetConv})
   .then(res=>{
    if(res.existing){
     if(!dirty.has('title')&&res.existing.title)titleInput.value=res.existing.title;
     if(!dirty.has('comment')&&res.existing.comment)commentInput.value=res.existing.comment;
     if(!dirty.has('priority')&&res.existing.priority)prioritySel.value=res.existing.priority;
     if(!dirty.has('category')&&res.existing.category)categorySel.value=res.existing.category;
     if(!dirty.has('groupId')&&res.existing.groupId)groupSel.value=res.existing.groupId;
     if(!dirty.has('includeContext')){
      includeContext.checked=res.existing.includeContext!==false;
      previewSection.hidden=!includeContext.checked;
     }
    }
    const count=res.redactionCount||0;
    previewBadge.textContent=count>0?t('{count} dado(s) sensível(is) removido(s)',{count}):t('Nenhum dado sensível detectado');
    previewBody.textContent=res.preview||t('Sem mensagens anteriores para incluir no contexto.');
   })
   .catch(e=>{
    previewBadge.textContent=t('Prévia indisponível');
    previewBody.textContent=e.message||t('Não foi possível carregar a prévia do contexto.');
   })
   .finally(()=>{saveBtn.disabled=false;});
 }

 function actions(m){
  return [1,-1].map(rating=>{
   const saved=getState().feedback?.ratings?.[m.id];
   const b=iconButton(rating===1?'Gostei da resposta':'Não gostei da resposta',rating===1?'thumbsup':'thumbsdown',()=>{
    openComposer({messageId:m.id,initialRating:rating});
   });
   b.setAttribute('aria-pressed',String(saved?.rating===rating));
   return b;
  });
 }

 function filteredItems(items){
  const q=filters.query.trim().toLowerCase();
  return items.filter(item=>{
   if(filters.status!=='all'&&item.status!==filters.status)return false;
   if(filters.priority!=='all'&&item.priority!==filters.priority)return false;
   if(filters.groupId==='__ungrouped__'&&item.groupId)return false;
   else if(filters.groupId!=='all'&&filters.groupId!=='__ungrouped__'&&item.groupId!==filters.groupId)return false;
   if(q&&!(item.title+' '+item.comment+' '+item.contextPreview+' '+agentName(item.agentId)).toLowerCase().includes(q))return false;
   return true;
  });
 }

 async function center(tabName){
  if(tabName)activeTab=tabName;
  const loadingBox=el('div',{class:'feedback-center'});
  loadingBox.append(el('p',{class:'muted',role:'status'},t('Carregando central de feedbacks...')));
  openDialog(t('Central de feedbacks'),loadingBox);

  let data;
  try{
   data=await api('feedback');
  }catch(e){
   const errBox=el('div',{class:'feedback-center'});
   errBox.append(el('p',{class:'feedback-error',role:'alert'},e.message||t('Não foi possível carregar os feedbacks.')),button(t('Tentar novamente'),()=>center(activeTab),'primary'));
   openDialog(t('Central de feedbacks'),errBox);
   return;
  }

  const items=data.items||[];
  const groups=data.groups||[];
  const groupById=new Map(groups.map(g=>[g.id,g]));
  const box=el('div',{class:'feedback-center'});
  const statusBanner=el('p',{class:'feedback-error',role:'alert',hidden:''});
  const setBanner=msg=>{statusBanner.textContent=msg||'';statusBanner.hidden=!msg;};

  const tabBar=el('div',{class:'feedback-tabs',role:'tablist','aria-label':t('Seções da central de feedbacks')});
  const tabs=[
   ['items',t('Registros ({count})',{count:items.length})],
   ['groups',t('Grupos ({count})',{count:groups.length})],
   ['export',t('Exportar resumo')],
   ['review',t('Revisão IA ({count})',{count:(data.suggestions||[]).filter(s=>s.status==='pending').length})],
  ];
  for(const [id,label]of tabs){
   const b=button(label,()=>{activeTab=id;void center(id);},'feedback-tab');
   b.setAttribute('role','tab');
   b.setAttribute('aria-selected',String(activeTab===id));
   tabBar.append(b);
  }
  box.append(tabBar,statusBanner);

  if(activeTab==='items'){
   const counts=data.counts||{total:items.length,byStatus:{},byPriority:{}};
   const summary=el('div',{class:'feedback-summary-row'});
   for(const [lbl,val]of [
    [t('Abertos'),counts.byStatus?.open||0],
    [t('Em revisão'),counts.byStatus?.in_review||0],
    [t('Resolvidos'),counts.byStatus?.resolved||0],
    [t('Alta/Crítica'),(counts.byPriority?.high||0)+(counts.byPriority?.critical||0)],
   ]){
    const chip=el('div',{class:'feedback-stat'});
    chip.append(el('span',{},lbl),el('strong',{},String(val)));
    summary.append(chip);
   }
   box.append(summary);

   const toolbar=el('div',{class:'feedback-toolbar'});
   const searchInput=el('input',{type:'search',placeholder:t('Buscar comentários ou contexto...'),'aria-label':t('Buscar feedbacks')});
   searchInput.value=filters.query;
   searchInput.addEventListener('input',()=>{filters.query=searchInput.value;renderList();});

   const statusFilter=makeSelect([['all','Todos os estados'],...Object.entries(STATUS_LABELS)],filters.status,'Filtrar por estado',val=>{filters.status=val;renderList();});
   const priorityFilter=makeSelect([['all','Todas as prioridades'],...Object.entries(PRIORITY_LABELS)],filters.priority,'Filtrar por prioridade',val=>{filters.priority=val;renderList();});
   const groupFilter=makeSelect([['all','Todos os grupos'],['__ungrouped__','Sem grupo'],...groups.map(g=>[g.id,g.name])],filters.groupId,'Filtrar por grupo',val=>{filters.groupId=val;renderList();});

   const newBtn=button(t('+ Novo feedback'),()=>openComposer({conversationId:getSelected()}),'primary');
   toolbar.append(searchInput,statusFilter,priorityFilter,groupFilter,newBtn);
   box.append(toolbar);

   const batchBar=el('div',{class:'feedback-batch-bar',hidden:''});
   const batchCount=el('span',{});
   const batchGroupSel=makeSelect([['','Remover do grupo'],...groups.map(g=>[g.id,g.name])],'','Grupo de destino');
   const applyBatchBtn=button(t('Aplicar grupo'),async()=>{
    setBanner('');
    try{
     await api('feedback/group',{action:'assign',feedbackIds:[...selectedIds],groupId:batchGroupSel.value||null});
     selectedIds.clear();
     await refresh();
     await center('items');
     toast('Grupo atualizado.');
    }catch(e){setBanner(e.message);}
   },'primary');
   const clearSelBtn=button(t('Limpar seleção'),()=>{selectedIds.clear();renderList();});
   batchBar.append(batchCount,batchGroupSel,applyBatchBtn,clearSelBtn);
   box.append(batchBar);

   const listWrap=el('div',{class:'feedback-list'});
   box.append(listWrap);

   const renderList=()=>{
    listWrap.replaceChildren();
    const visible=filteredItems(items);
    const validSelected=[...selectedIds].filter(id=>items.some(i=>i.id===id));
    selectedIds=new Set(validSelected);
    batchBar.hidden=selectedIds.size===0;
    batchCount.textContent=t('{count} selecionado(s)',{count:selectedIds.size});

    if(!items.length){
     const empty=el('div',{class:'feedback-empty'});
     empty.append(el('p',{},t('Nenhum feedback registrado ainda.')),el('p',{class:'muted'},t('Use os botões nas respostas ou clique em "+ Novo feedback" para registrar observações com contexto sanitizado.')));
     listWrap.append(empty);
     return;
    }
    if(!visible.length){
     const empty=el('div',{class:'feedback-empty'});
     empty.append(el('p',{},t('Nenhum feedback corresponde aos filtros atuais.')),button(t('Limpar filtros'),()=>{filters.query='';filters.status='all';filters.priority='all';filters.groupId='all';searchInput.value='';statusFilter.value='all';priorityFilter.value='all';groupFilter.value='all';renderList();}));
     listWrap.append(empty);
     return;
    }

    for(const item of visible){
     const card=el('article',{class:'card feedback-item'});
     const top=el('div',{class:'feedback-item-head'});
     const check=el('input',{type:'checkbox','aria-label':t('Selecionar feedback')});
     check.checked=selectedIds.has(item.id);
     check.addEventListener('change',()=>{
      if(check.checked)selectedIds.add(item.id);else selectedIds.delete(item.id);
      batchBar.hidden=selectedIds.size===0;
      batchCount.textContent=t('{count} selecionado(s)',{count:selectedIds.size});
     });

     const heading=el('div',{class:'feedback-item-title'});
     const ratingTag=item.rating===1?'👍':item.rating===-1?'👎':'📝';
     heading.append(
      el('strong',{},ratingTag+' '+(item.title||item.comment.slice(0,80)||t('Feedback sem título'))),
      el('span',{class:'muted'},conversationLabel(item.conversationId,item.agentId)+' · '+new Date(item.createdAt).toLocaleString(locale()))
     );
     top.append(check,heading);
     card.append(top);

     if(item.comment)card.append(el('p',{class:'feedback-item-comment'},item.comment));

     const controls=el('div',{class:'feedback-item-controls'});
     const statusSel=makeSelect(Object.entries(STATUS_LABELS),item.status,'Estado do feedback',async val=>{
      setBanner('');
      try{await api('feedback/update',{id:item.id,status:val});await refresh();await center('items');}catch(e){setBanner(e.message);}
     });
     const prioSel=makeSelect(Object.entries(PRIORITY_LABELS),item.priority,'Prioridade do feedback',async val=>{
      setBanner('');
      try{await api('feedback/update',{id:item.id,priority:val});await refresh();await center('items');}catch(e){setBanner(e.message);}
     });
     const grpSel=makeSelect([['','Sem grupo'],...groups.map(g=>[g.id,g.name])],item.groupId||'','Grupo do feedback',async val=>{
      setBanner('');
      try{await api('feedback/update',{id:item.id,groupId:val||null});await refresh();await center('items');}catch(e){setBanner(e.message);}
     });
     controls.append(statusSel,prioSel,grpSel);

     if(item.conversationId&&onNavigate){
      controls.append(button(t('Ir para conversa'),()=>{
       close();
       onNavigate(item.conversationId,item.messageId);
      },'text-link'));
     }
     card.append(controls);

     if(item.contextPreview){
      const det=el('details',{class:'feedback-context-details'});
      const redInfo=item.redactionCount>0?' · '+t('{count} dado(s) removido(s)',{count:item.redactionCount}):'';
      det.append(el('summary',{},t('Contexto sanitizado')+redInfo),el('pre',{class:'feedback-preview-text'},item.contextPreview));
      card.append(det);
     }
     listWrap.append(card);
    }
   };
   renderList();
  }else if(activeTab==='groups'){
   const createForm=el('div',{class:'card feedback-group-form'});
   const nameInput=el('input',{type:'text',maxlength:'100',placeholder:t('Nome do grupo (ex.: Tom das respostas)'),'aria-label':t('Nome do grupo')});
   const descInput=el('input',{type:'text',maxlength:'500',placeholder:t('Descrição opcional'),'aria-label':t('Descrição do grupo')});
   const createBtn=button(t('Criar grupo'),async()=>{
    setBanner('');
    if(!nameInput.value.trim()){setBanner(t('Informe um nome para o grupo.'));nameInput.focus();return;}
    try{
     await api('feedback/group',{action:'create',name:nameInput.value.trim(),description:descInput.value.trim()});
     await refresh();
     await center('groups');
     toast('Grupo criado.');
    }catch(e){setBanner(e.message);}
   },'primary');
   createForm.append(el('h3',{},t('Novo grupo manual')),nameInput,descInput,createBtn);
   box.append(createForm);

   if(!groups.length){
    box.append(el('p',{class:'muted'},t('Nenhum grupo criado ainda. Agrupe feedbacks semelhantes para facilitar a triagem e a exportação.')));
   }else{
    for(const g of groups){
     const card=el('section',{class:'card feedback-group-card'});
     card.append(el('h4',{},g.name+' ('+(g.count||0)+')'));
     if(g.description)card.append(el('p',{class:'muted'},g.description));
     const row=el('div',{class:'feedback-actions-row'});
     row.append(
      button(t('Ver registros'),()=>{filters.groupId=g.id;activeTab='items';void center('items');}),
      button(t('Excluir grupo'),async()=>{
       setBanner('');
       try{await api('feedback/group',{action:'delete',id:g.id});if(filters.groupId===g.id)filters.groupId='all';await refresh();await center('groups');toast('Grupo removido.');}catch(e){setBanner(e.message);}
      },'danger')
     );
     card.append(row);
     box.append(card);
    }
   }
  }else if(activeTab==='export'){
   let format='markdown';
   let useFilters=true;
   const controls=el('div',{class:'feedback-toolbar'});
   const fmtSel=makeSelect([['markdown','Markdown (.md)'],['json','JSON (.json)']],format,'Formato de exportação',val=>{format=val;void loadExport();});
   const scopeSel=makeSelect([['filtered','Respeitar filtros atuais'],['all','Todos os registros']],'filtered','Escopo da exportação',val=>{useFilters=val==='filtered';void loadExport();});
   controls.append(fmtSel,scopeSel);

   const info=el('p',{class:'muted'},t('Exportação 100% local com dados sensíveis removidos. Nenhuma telemetria ou mensagem externa é enviada.'));
   const preview=el('pre',{class:'feedback-preview-text feedback-export-preview'},t('Gerando resumo...'));
   let lastExport=null;

   const actionsRow=el('div',{class:'feedback-actions-row'});
   const copyBtn=button(t('Copiar resumo'),async()=>{
    if(!lastExport)return;
    await navigator.clipboard.writeText(lastExport.content);
    toast('Resumo copiado para a área de transferência.');
   },'primary');
   const downloadBtn=button(t('Baixar arquivo'),()=>{
    if(!lastExport)return;
    const blob=new Blob([lastExport.content],{type:lastExport.format==='json'?'application/json;charset=utf-8':'text/markdown;charset=utf-8'});
    const url=URL.createObjectURL(blob);
    const a=el('a',{href:url,download:lastExport.filename});
    document.body.append(a);a.click();a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
    toast('Resumo baixado localmente.');
   });
   actionsRow.append(copyBtn,downloadBtn);
   box.append(info,controls,actionsRow,preview);

   const loadExport=async()=>{
    setBanner('');
    preview.textContent=t('Gerando resumo...');
    try{
     const payload={format};
     if(useFilters){
      if(filters.status!=='all')payload.status=filters.status;
      if(filters.priority!=='all')payload.priority=filters.priority;
      if(filters.groupId!=='all')payload.groupId=filters.groupId;
      if(filters.query.trim())payload.query=filters.query.trim();
     }
     lastExport=await api('feedback/export',payload);
     preview.textContent=lastExport.content;
    }catch(e){
     setBanner(e.message||t('Não foi possível gerar o resumo.'));
     preview.textContent='';
    }
   };
   void loadExport();
  }else{
   box.append(
    el('p',{},t('Inclui avaliações de respostas e falhas de execução.')),
    el('p',{},t('Segundas-feiras às 9h · {zone}. A IA só é acionada se houver feedback novo.',{zone:data.timezone})),
    el('p',{class:'muted'},t('Próxima revisão: {date}',{date:new Date(data.nextReviewAt).toLocaleString(locale())})),
    el('p',{},t('Feedbacks não processados: {count}',{count:data.pendingCount}))
   );
   const enabled=el('input',{type:'checkbox'}),auto=el('input',{type:'checkbox'});
   enabled.checked=data.settings.enabled;auto.checked=data.settings.autoApply;
   for(const [input,label]of [[enabled,'Revisão semanal ativa'],[auto,'Incorporar automaticamente sugestões pendentes e futuras']]){
    const row=el('label',{class:'feedback-toggle'});row.append(input,el('span',{},t(label)));box.append(row);
   }
   box.append(
    el('p',{class:'muted'},t('Por padrão, você aprova cada alteração. O modo automático adiciona instruções; conflitos exigem revisão manual.')),
    button(t('Salvar preferências'),async()=>{await api('feedback/settings',{enabled:enabled.checked,autoApply:auto.checked});await refresh();await center('review');toast('Preferências salvas.');}),
    button(t('Revisar agora'),async()=>{const r=await api('feedback/review',{});await refresh();await center('review');toast(r.started?'Revisão iniciada.':r.reason==='running'?'Revisão em andamento.':'Nenhum feedback novo. Nenhuma IA foi acionada.');})
   );
   if(data.batch)box.append(el('p',{role:'status'},t('Revisão em andamento.')));
   box.append(el('h3',{},t('Sugestões de melhoria')));
   if(!data.suggestions.length)box.append(el('p',{class:'muted'},t('As sugestões aparecerão aqui após a revisão.')));
   for(const s of [...data.suggestions].reverse()){
    const card=el('section',{class:'card feedback-suggestion'});
    card.append(el('h4',{},s.title),el('p',{class:'muted'},agentName(s.agentId)+' · '+t({pending:'Pendente',approved:'Aguardando aplicação',applied:'Incorporada',rejected:'Rejeitada'}[s.status])),el('p',{},s.rationale),el('pre',{},s.instruction));
    if(s.error)card.append(el('p',{role:'status'},t(s.error)));
    if(['pending','approved'].includes(s.status)){
     card.append(
      button(t('Revisar e aprovar'),async()=>{
       const detail=await api('feedback/suggestion?id='+encodeURIComponent(s.id)),body=el('div');
       body.append(el('h3',{},t('Instruções atuais')),el('pre',{},detail.current),el('h3',{},t('Adicionar às instruções')),el('pre',{},detail.instruction),button(t('Aprovar alteração'),async()=>{await api('feedback/decision',{id:s.id,action:'approve',currentHash:detail.currentHash});await refresh();await center('review');},'primary'));
       openDialog(t('Revisar e aprovar'),body);
      }),
      button(t('Rejeitar'),async()=>{await api('feedback/decision',{id:s.id,action:'reject'});await refresh();await center('review');})
     );
    }
    box.append(card);
   }
   if(data.reviews.length){
    const history=el('details');
    history.append(el('summary',{},t('Histórico de revisões')));
    for(const r of [...data.reviews].reverse()){
     history.append(el('p',{},new Date(r.at).toLocaleString(locale())+' · '+t(r.status==='completed'?'Concluída':'Revisão incompleta')));
     for(const d of r.dismissals||[])history.append(el('p',{class:'muted'},d.reason));
    }
    box.append(history);
   }
  }

  openDialog(t('Central de feedbacks'),box);
 }

 function routine(){
  const card=el('section',{class:'card'});
  card.append(el('h3',{},t('Revisão de feedbacks')),el('p',{},t('Segundas-feiras às 9h · {zone}. A IA só é acionada se houver feedback novo.',{zone:getState().feedback.timezone})),button(t('Feedbacks e melhorias'),()=>center('review')));
  return card;
 }

 return {actions,openComposer,center,routine};
}
