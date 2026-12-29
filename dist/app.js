import {recoveryDialog} from './recovery.mjs';
import {publicAccessSettings} from './public-access.js';
import {markdownLinks,localFileTarget} from './file-links.mjs';
import {MAX_ATTACHMENTS,createAttachmentQueue,createPreviewManager,formatFileSize,syncAttachmentTray,updateAttachmentProgress} from './attachments-ui.mjs';
import {detectedTimezone} from './timezone.mjs';
import {browserFullscreen} from './browser-fullscreen.mjs';
import {normalizeBrowserURL} from './browser-url.mjs';
import {setupBrowserClipboard} from './browser-clipboard.mjs';
import {createTabMemory} from './navigation.mjs';
import {routineEditor} from './routine-editor.mjs';
import {describeSchedule,describeRoutine} from './schedule.mjs';
import {setupFeedback} from './feedback.js';
import {setupVoice} from './voice.js';
import {renderCard,renderApproval} from './cards.mjs';
import {chatJobPresentation,renderChatJobState,attention,paintAvatar,createAgentPresence,paintPresence} from './connection.mjs';
import {t,locale,currentLanguage,storedPreference,detectLanguage,browserLanguages,translateStatic} from './i18n.mjs';
import {setupPWA} from './pwa.js';
import {connectionState} from './connection.mjs';
import {normalizeSearchText,filterNavigationItems,searchMessages,mergeConversationMessages,sliceVisibleMessages,createDraftStore,createHistoryRequestGuard,createHistoryPaginationState,DEFAULT_HISTORY_PAGE_SIZE} from './chat-history.mjs';
import {filterSkills,findDuplicateGroups,summarizeCategories,buildSkillPreview,createSkillPreviewLoader,normalizeCategory} from './skill-library.mjs';
const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
const passwordConnection=globalThis.CODEXBOT_CONFIG?.passwordConnection===true;
const publicConnection=globalThis.CODEXBOT_CONFIG?.publicConnection===true;
const REMOTE=(publicConnection||passwordConnection)?location.origin:localStorage.getItem('codexbot-remote-origin')||globalThis.CODEXBOT_CONFIG?.remoteOrigin||location.origin;
const local=['127.0.0.1','localhost'].includes(location.hostname);
const API=local?location.origin:REMOTE;
const remoteMode=!local;
const bridgeCredentials=new URL(API).origin===location.origin?'same-origin':'omit';
const initial=['General Manager'];
const slug=s=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
let state={agents:initial.map(name=>({id:slug(name),name,description:t('Conecte este Mac para carregar as instruções e o histórico.'),skills:[]})),messages:[],jobs:[],skills:[],routines:[],exchanges:[],approvals:[]},selected=localStorage.getItem('equipe-selected')||'general-manager',tab='chat',connected=false,device=localStorage.getItem('equipe-device')||'',lastRender='',loading=false,connectionIssue='';
let requestedConversation=null,restoreSelection=selected;const tabMemory=createTabMemory(localStorage);const olderMessages={};const searchHitMessages={};
function branch(){return (state.messageThreads||[]).find(t=>t.id===selected);}
function contiguousMessages(id=selected){return mergeConversationMessages(olderMessages[id]||[],state.messages.filter(m=>(m.conversationId||m.agentId)===id));}
function conversationMessages(){return mergeConversationMessages(olderMessages[selected]||[],searchHitMessages[selected]||[],state.messages.filter(matches));}
async function openThread(m){const thread=await api('threads',{messageId:m.id});await refresh();selectAgent(thread.id);setTab('chat');$('#prompt').focus();}

let network={phase:'connecting',failures:0,since:null},refreshPromise=null,sending=false,navKey='',panelKey='',menuOpen=false;
const draftStore=createDraftStore(localStorage);
const historyGuard=createHistoryRequestGuard();
const searchGuard=createHistoryRequestGuard();
const historyPagination=createHistoryPaginationState();
let chatSearchQuery='',chatSearchIndex=-1,chatSearchMatches=[],lastDraftConversation=selected,searchDebounceTimer=null;
const seen=JSON.parse(localStorage.getItem('equipe-seen')||'{}');
const presence=createAgentPresence();let timezoneSynced=false;
const hash=new URLSearchParams(location.hash.slice(1));if(hash.has('device')){device=hash.get('device');if(/^[a-f0-9]{64}$/.test(device))localStorage.setItem('equipe-device',device);else device='';history.replaceState(null,'',location.pathname+location.search);}
const initials=s=>s.split(' ').filter(Boolean).slice(0,2).map(x=>x[0]).join('').toUpperCase();
function el(tag,attrs={},text){const n=document.createElement(tag);for(const [k,v]of Object.entries(attrs)){if(k==='class')n.className=v;else if(k.startsWith('on'))n.addEventListener(k.slice(2),v);else n.setAttribute(k,v);}if(text!==undefined)n.textContent=text;return n;}
function button(text,fn,cls='secondary'){return el('button',{type:'button',class:cls,onclick:()=>Promise.resolve().then(fn).catch(e=>toast(e.message))},text);}
function iconButton(label,glyph,action){const b=button('',action,'icon-button');b.append(icon(glyph));b.title=t(label);b.setAttribute('aria-label',t(label));return b;}
function toast(text){$('#toast').textContent=t(text);$('#toast').hidden=false;clearTimeout(toast.timer);toast.timer=setTimeout(()=>$('#toast').hidden=true,6000);}
async function api(route,data){
 if(!device&&!remoteMode)throw Error(t('Conecte este Mac primeiro.'));
 const r=await fetch(API+'/api/'+route,{method:data===undefined?'GET':'POST',headers:{...(device&&!remoteMode?{Authorization:'Bearer '+device}:{}),...(data===undefined?{}:{'Content-Type':'application/json'})},body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(route==='public-access'?240000:data===undefined?8000:65000),credentials:bridgeCredentials});
 const b=await r.json();if(r.status===401&&b.publicLogin){saveDraft();location.assign(new URL('/public/login',API).href);}if(!r.ok){const error=Error(t(b.error)||t('Não foi possível concluir.'));error.status=r.status;throw error;}return b;
}
function openDialog(title,content){$('#dialog-title').textContent=title;$('#dialog-body').replaceChildren(content);if(!$('#dialog').open)$('#dialog').showModal();}
$('#close-dialog').onclick=()=>$('#dialog').close();
const pwa=setupPWA({api,el,button,toast,select:id=>{requestedConversation=id;void refresh().then(()=>setTab('chat'));},remote:REMOTE,openDialog,dialogBusy:()=>$('#dialog').open});
function recoverConversation(scope,agentId){return recoveryDialog({scope,agentId,name:state.agents.find(a=>a.id===agentId)?.name||'',api,el,button,t,openDialog,close:()=>$('#dialog').close(),refresh});}
function connectionDialog(){
 const box=el('div');
 if(local)box.append(publicAccessSettings({api,el,button}));
 if(publicConnection||passwordConnection){const logout=el('form',{method:'post',action:'/public/logout'});logout.append(el('button',{type:'submit'},t('Sair do acesso remoto')));box.append(logout);}box.append(el('h3',{},t('Idioma')));const language=el('select',{id:'language-setting','aria-label':t('Idioma da interface')});
 for(const [value,label]of [['auto',t('Automático (navegador)')],['pt','Português'],['en','English'],['es','Español']])language.append(el('option',{value},label));language.value=storedPreference();
 language.onchange=async()=>{saveDraft();sessionStorage.setItem('equipe-language-view',JSON.stringify({files:attachmentQueue.exportReadyFiles(),tab,scroll:$('#messages').scrollTop}));localStorage.setItem('equipe-language',language.value);await pwa.syncLanguage();location.reload();};
 box.append(language,el('p',{class:'muted'},t('Idioma detectado: {language}',{language:{pt:'Português',en:'English',es:'Español'}[detectLanguage(browserLanguages())]})));box.append(el('h3',{},t('Aparência')));const options=el('div',{class:'theme-options','aria-label':t('Tema')});
 for(const [value,label]of [['light',t('Claro')],['dark',t('Escuro')],['system',t('Sistema')]])options.append(button(label,()=>{applyTheme(value);connectionDialog();},'theme-option'));
 [...options.children].forEach((b,i)=>b.setAttribute('aria-pressed',String(['light','dark','system'][i]===theme)));box.append(options);
 if(!publicConnection)box.append(el('h3',{},t('A equipe vai com você')),el('p',{},t('No celular, ligue o Tailscale com a mesma conta do Mac e abra o endereço abaixo. O computador precisa permanecer ligado e conectado à internet.')),el('a',{href:REMOTE, class:'remote-link',target:'_blank',rel:'noopener'},t('Abrir minha equipe pelo Tailscale')),el('p',{},t('No Safari do iPhone, use Compartilhar → Adicionar à Tela de Início para ter o Codexbot sempre à mão.')));
 if(!publicConnection){const endpoint=el('input',{type:'url',placeholder:'https://your-mac.your-tailnet.ts.net','aria-label':t('Endereço privado do Mac')});endpoint.value=REMOTE===location.origin?'':REMOTE;box.append(el('label',{},t('Endereço privado do Mac')),endpoint,button(t('Salvar endereço'),()=>{const value=new URL(endpoint.value);if(value.protocol!=='https:'||value.username||value.password)throw Error(t('Use um endereço HTTPS.'));localStorage.setItem('codexbot-remote-origin',value.origin);location.reload();}));}
 box.append(el('h3',{},t('Conexão com o Mac')),el('p',{},connected?t('Seu histórico está sincronizado com o executor.'):t('Estamos aguardando uma conexão com o executor.')));
 if(local)box.append(el('a',{href:API+'/connect?lang='+currentLanguage(),class:'primary'},t('Conectar este navegador')));
 box.append(button(t('Verificar conexão'),async()=>{await refresh();toast(connected?t('Tudo conectado.'):t('Ainda não foi possível conectar. Confira o Tailscale e o Mac.'));}));
 if(connected&&!state.connection?.ready)box.append(button(t('Reconectar Codex'),async()=>{await api('connect',{});await refresh();toast('Conexão atualizada.');}));
 box.append(el('p',{class:'muted'},t('Os agentes usam sua assinatura do ChatGPT no Mac. Automações que controlam aplicativos podem precisar da tela desbloqueada.')));
 if(connected)box.append(el('h3',{},t('Recuperar conversas')),el('p',{},t('Se os agentes não responderem, cancele tarefas bloqueadas e reconecte o executor sem apagar seu histórico.')),button(t('Destravar todos os agentes'),()=>recoverConversation('all')));
 box.append(button(t('Feedbacks e melhorias'),()=>feedbackUI.center(),'text-link'));
 const notifications=el('section');box.append(notifications);void pwa.notificationsPanel(notifications).catch(e=>toast(e.message));
 box.append(button(t('Instruções para instalar na tela inicial'),()=>pwa.instructions(),'text-link'));openDialog(t('Seu espaço, do seu jeito'),box);
}
$('#connection').onclick=connectionDialog;$('#settings').onclick=connectionDialog;
function channel(){return (state.channels||[]).find(c=>'channel:'+c.id===selected);}
function matches(item){return (item.conversationId||item.agentId)===selected;}
function agent(){const b=branch();if(b){const a=state.agents.find(a=>a.id===b.agentId)||state.agents[0];return {...a,id:b.id,name:t('Thread')+' · '+a.name,description:b.title};}const c=channel();return c?{...c,id:'channel:'+c.id,skills:[],name:'# '+c.name}:state.agents.find(a=>a.id===selected)||state.agents[0]||{id:'',name:t('Crie seu primeiro agente'),description:t('Adicione um agente para começar uma conversa.'),skills:[]};}
function selectAgent(id){
 restoreSelection=null;
 const previous=selected;
 if(previous!==id){historyGuard.invalidate(previous);historyPagination.cancelLoad(previous);searchGuard.invalidate(previous);clearTimeout(searchDebounceTimer);}
 const restored=draftStore.switchConversation(previous,id,$('#prompt').value);
 selected=id;lastDraftConversation=id;localStorage.setItem('equipe-selected',id);$('#prompt').value=restored;resizePrompt();renderFiles();
 chatSearchQuery='';chatSearchIndex=-1;chatSearchMatches=[];const searchInput=$('#chat-search');if(searchInput)searchInput.value='';updateChatSearchControls();
 lastRender='';panelKey='';setMenu(false);setTab(tabMemory.get(id));render();$('#messages').scrollTop=$('#messages').scrollHeight;
}
function addAttention(button,id,includeThreads=false){const {unread,approvals,tasks,total}=attention(state,id,seen,includeThreads);if(!total)return;const label=[unread?t('{count} respostas novas',{count:unread}):'',approvals+tasks?t('{count} pendências para você',{count:approvals+tasks}):''].filter(Boolean).join(' · ');const badge=el('span',{class:'unread-count'+(approvals+tasks?' needs-approval':''),'aria-label':label,title:label},total>99?'99+':String(total));button.append(badge);button.setAttribute('aria-label',(button.getAttribute('aria-label')||button.textContent)+' · '+label);}
function nav(){
 const rawQuery=$('#agent-search').value;
 const query=normalizeSearchText(rawQuery);
 const key=JSON.stringify([selected,query,state.agents,state.channels,state.messageThreads,state.jobs.map(j=>[j.id,j.agentId,j.status]),state.messages.map(m=>[m.agentId,m.conversationId,m.id,m.streaming,m.superseded,!!m.card?.response]),state.approvals,seen]);if(key===navKey)return;navKey=key;
 const filtered=filterNavigationItems({agents:state.agents,channels:state.channels||[],threads:state.messageThreads||[],query:rawQuery});
 const wrap=$('#agents');const scroll=wrap.scrollTop,next=[],existing=new Map([...wrap.querySelectorAll('[data-agent-id]')].map(b=>[b.dataset.agentId,b]));
 const agentIndex=new Map(state.agents.map((a,i)=>[a.id,i]));
 for(const a of filtered.agents){
  const i=agentIndex.get(a.id)||0;
  const b=existing.get(a.id)||button('',()=>selectAgent(a.id));b.dataset.agentId=a.id;b.className='agent-button'+(a.id===selected?' active':'');b.removeAttribute('aria-current');for(const mark of b.querySelectorAll('.unread-count,.agent-status'))mark.remove();b.title=a.name;b.setAttribute('aria-label',a.name);if(a.id===selected)b.setAttribute('aria-current','page');
  b.style.setProperty('--agent-color',['#547258','#8a6c4f','#647f94','#887499'][i%4]);
  let portrait=b.querySelector('.avatar');if(!portrait){portrait=el('span',{class:'avatar'});b.append(portrait,el('span',{class:'agent-name'}));}b.querySelector('.agent-name').textContent=a.name;paintPresence(portrait,a.id,presence);
  const busy=state.jobs.some(j=>j.agentId===a.id&&['queued','running','waiting'].includes(j.status));
  addAttention(b,a.id,true);if(!attention(state,a.id,seen,true).total&&busy)b.append(el('span',{class:'agent-status','aria-label':t('Tarefa em andamento')}));next.push(b);
 }
 for(const c of filtered.channels){const b=button('# '+c.name,()=>selectAgent('channel:'+c.id),'agent-button'+(selected==='channel:'+c.id?' active':''));addAttention(b,'channel:'+c.id);next.push(b);}
 const threads=filtered.threads;
 if(threads.length)next.push(el('h3',{class:'thread-nav-heading'},t('Threads · conversas separadas')));
 for(const thread of threads){const owner=state.agents.find(a=>a.id===thread.agentId)?.name||t('Agente');const b=button('',()=>selectAgent(thread.id),'agent-button thread-nav'+(selected===thread.id?' active':''));const labels=el('span',{class:'thread-nav-labels'});labels.append(el('small',{},owner),el('span',{class:'agent-name'},thread.title||t('Thread')));b.append(icon('reply'),labels);b.title=thread.title;b.setAttribute('aria-label',t('Thread de {name}: {title}',{name:owner,title:thread.title}));if(selected===thread.id)b.setAttribute('aria-current','page');addAttention(b,thread.id);next.push(b);}
 $('#team-count').textContent=state.agents.length;
 const statusNode=$('#agent-search-status');if(statusNode)statusNode.textContent=query?(filtered.totalMatches?t('{count} resultados',{count:filtered.totalMatches}):t('Nenhum resultado para a busca.')):'';
 if(!filtered.totalMatches)next.push(el('p',{class:'empty'},t(state.agents.length?'Nenhum agente com esse nome.':'Nenhum agente ainda.')));let cursor=wrap.firstChild;for(const node of next){if(node!==cursor)wrap.insertBefore(node,cursor);cursor=node.nextSibling;}while(cursor){const old=cursor;cursor=cursor.nextSibling;old.remove();}wrap.scrollTop=scroll;
}
function setTab(next){if(!tabMemory.set(selected,next))return;tab=next;all('[data-tab]').forEach(b=>{b.setAttribute('aria-selected',String(b.dataset.tab===tab));b.tabIndex=b.dataset.tab===tab?0:-1;});for(const name of ['chat','skills','routines','activity','computer'])$('#'+name).hidden=name!==tab;lastRender='';panelKey='';renderPanel();}
const computerTab=el('button',{id:'tab-computer','aria-controls':'computer',role:'tab','data-tab':'computer','aria-selected':'false',tabindex:'-1'},t('Navegador'));$('.tabs').append(computerTab);const computer=el('section',{id:'computer','aria-labelledby':'tab-computer',class:'panel scroll-panel',hidden:'',role:'tabpanel'});$('#main').append(computer);
all('[data-tab]').forEach(b=>b.onclick=()=>setTab(b.dataset.tab));
function render(){
 const brand=document.querySelector('.brand-mark'),brandSource=network.phase==='connected'?'/icon-192.png':'/mascot.svg';if(brand.getAttribute('src')!==brandSource)brand.src=brandSource;
 nav();const a=agent();selected=a.id;if(selected!==lastDraftConversation){$('#prompt').value=draftStore.get(selected);resizePrompt();lastDraftConversation=selected;}$('#edit-profile').setAttribute('aria-label',t(channel()?'Editar canal':'Editar agente'));$('#edit-profile').title=t(channel()?'Editar canal':'Editar agente');$('#title').textContent=a.name;$('#profile-name').textContent=a.name;paintPresence($('#profile-avatar'),branch()?.agentId||a.id,presence);paintPresence($('#header-avatar'),branch()?.agentId||a.id,presence);$('#description').textContent=a.description;$('#prompt').placeholder=branch()?t('Responder nesta thread…'):t('Mensagem para {name}',{name:a.name});$('#prompt').setAttribute('aria-label',branch()?t('Responder nesta thread…'):t('Mensagem para {name}',{name:a.name}));renderThreadContext();
 const busy=state.jobs.find(j=>matches(j)&&['running','waiting','queued'].includes(j.status));
 $('#agent-subtitle').textContent=(a.description||'').replace(/\s+/g,' ').trim();$('#agent-subtitle').title=a.description||'';
 $('#composer').hidden=!selected||!!channel()&&!channel().members.length;$('#agent-info').disabled=!selected;$('#edit-profile').disabled=!selected;
 $('#send').disabled=!selected||sending||!connected||!state.connection?.ready||network.phase!=='connected';
 $('#connection-label').textContent=network.phase==='reconnecting'?t('Reconectando'):connected?(state.connection?.ready?t('Mac conectado'):t('Iniciando Codex')):network.phase==='offline'?t('Sem conexão'):network.phase==='unauthorized'?t('Conectar'):device||remoteMode?t('Conectando'):t('Conectar Mac');
 $('#connection').setAttribute('aria-label',$('#connection-label').textContent+t(' — preferências'));
 $('#connection').classList.toggle('online',connected&&state.connection?.ready&&network.phase==='connected');$('#connection').classList.toggle('reconnecting',['connecting','reconnecting'].includes(network.phase));
 const counts=all('.context-stat strong');[state.agents.length,state.skills.length,state.routines.length+(state.feedback&&state.agents.some(a=>a.id==='general-manager')?1:0)].forEach((n,i)=>{if(counts[i])counts[i].textContent=n;});
 $('#skill-count').textContent=a.skills?.length||'';$('#routine-count').textContent=(state.routines.filter(r=>r.agentId===selected).length+(selected==='general-manager'&&state.feedback?1:0))||'';
 let error=['offline','unauthorized'].includes(network.phase)?connectionIssue:'';
 if(connected&&!state.connection?.ready&&state.connection?.error)error=t('O Codex precisa reconectar. Abra as preferências para tentar novamente.');
 $('#notice').hidden=!error;$('#notice').textContent=error;renderPanel();
}
function welcome(){
 if(channel()&&!channel().members.length){const empty=el('div',{class:'welcome'});empty.append(el('h2',{},t('Este canal está sem agentes')),el('p',{},t('Adicione um agente ao canal para enviar mensagens.')),button(t('Editar canal'),()=>editChannel(channel()),'primary'));return empty;}
 if(!selected){const empty=el('div',{class:'welcome'});empty.append(el('h2',{},t('Crie seu primeiro agente')),el('p',{},t('Adicione um agente para começar uma conversa.')),button(t('Novo agente'),()=>editAgent(),'primary'));return empty;}
 const box=el('div',{class:'welcome'}),mark=el('div',{class:'welcome-icon'});mark.append(icon('spark'));box.append(mark,el('h2',{},connected?t('Vamos dar o próximo passo?'):t('Sua equipe, por perto.')),el('p',{},connected?t('Este é o espaço de {name}. Traga uma ideia, delegue uma tarefa ou peça ajuda para decidir por onde começar.',{name:agent().name}):t('Converse com seus agentes e acompanhe o trabalho, onde você estiver. Conecte o Mac para começar.')));
 if(!connected)box.append(button(t('Conectar minha equipe'),connectionDialog,'suggestion'));
 else for(const [label,prompt]of [[t('Por onde podemos começar?'),t('Revise suas responsabilidades e me diga como pode me ajudar hoje. Não faça alterações externas.')],[t('Revisar skills e dependências'),t('Revise suas skills e as dependências necessárias. Diga o que está pronto e o que falta, sem fazer alterações externas.')]]){
 const b=button(label,()=>{$('#prompt').value=prompt;saveDraft();resizePrompt();$('#prompt').focus();},'suggestion');b.append(icon('arrow'));box.append(b);
 }return box;
}
function appendWebLinks(parent,text){const re=/https?:\/\/[^\s<>"']+|\[[^\]\n]+\]\(https?:\/\/[^\s<>]+\)/g;let last=0;for(const match of text.matchAll(re)){parent.append(document.createTextNode(text.slice(last,match.index)));let label=match[0],url=label,suffix='';const md=/^\[([^\]]+)\]\((.+)\)$/.exec(label);if(md){label=md[1];url=md[2];}else{url=url.replace(/[.,;:!?]+$/,'');while(url.endsWith(')')&&(url.match(/\)/g)||[]).length>(url.match(/\(/g)||[]).length)url=url.slice(0,-1);suffix=label.slice(url.length);label=url;}try{const parsed=new URL(url);if(!['http:','https:'].includes(parsed.protocol))throw Error();parent.append(el('a',{href:parsed.href,target:'_blank',rel:'noopener noreferrer'},label),document.createTextNode(suffix));}catch{parent.append(document.createTextNode(match[0]));}last=match.index+match[0].length;}parent.append(document.createTextNode(text.slice(last)));}
function appendLinks(parent,text,messageId){
 let end=0;for(const link of markdownLinks(text)){appendWebLinks(parent,text.slice(end,link.index));
 if(localFileTarget(link.target)&&messageId){const a=el('a',{href:'#file-preview',class:'file-preview-link'},link.label);a.addEventListener('click',event=>{event.preventDefault();void openFilePreview(messageId,link.target,link.label);});parent.append(a);}
 else if(/^https?:\/\//i.test(link.target))parent.append(el('a',{href:link.target,target:'_blank',rel:'noopener noreferrer'},link.label));
 else parent.append(document.createTextNode(link.label));end=link.index+link.length;
 }appendWebLinks(parent,text.slice(end));
}
let previewVersion=0,previewReturnFocus=null,previewTransientURL=null;
const previewManager=createPreviewManager({
 fetchPreview:async({messageId,target,signal})=>{
  const response=await fetch(API+'/api/file-preview',{method:'POST',headers:{'Content-Type':'application/json',...(device&&!remoteMode?{Authorization:'Bearer '+device}:{})},body:JSON.stringify({messageId,target}),credentials:bridgeCredentials,signal});
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw Error(data.error||t('Não foi possível abrir este arquivo.'));
  return data;
 },
});
async function openFilePreview(messageId,target,label,forceRefresh=false){
 if(!forceRefresh&&document.activeElement instanceof HTMLElement)previewReturnFocus=document.activeElement;
 if(previewTransientURL){previewManager.releaseTransient(previewTransientURL);previewTransientURL=null;}
 const view=el('div',{class:'file-preview-content','aria-live':'polite'});view.append(el('p',{role:'status'},t('Carregando prévia…')));openDialog(label,view);
 try{
  const {file,url,transient}=await previewManager.open({messageId,target,forceRefresh});
  if(transient)previewTransientURL=url;
  view.replaceChildren();
  if(file.text!==undefined){const pre=el('pre',{class:'file-preview-text',tabindex:'0','aria-label':file.name});pre.append(el('code',{},file.text));view.append(pre);}
  else if(/^image\/(png|jpeg|gif|webp)$/.test(file.mime))view.append(el('img',{src:url,alt:file.name,class:'file-preview-image'}));
  else if(file.mime==='application/pdf')view.append(el('iframe',{src:url,title:file.name,class:'document-preview'}));
  else view.append(el('p',{},t('Este formato não tem prévia. Baixe o arquivo para abri-lo.')));
  const meta=el('div',{class:'file-preview-actions'});
  if(file.size)meta.append(el('small',{},formatFileSize(file.size,locale())));
  meta.append(el('a',{href:url,download:file.name,class:'secondary'},t('Baixar arquivo')));
  view.append(meta);
 }catch(err){
  if(err?.name==='AbortError')return;
  const msg=err?.message||t('Não foi possível abrir este arquivo. Ele pode ter sido movido, estar fora do espaço do agente ou exceder o limite de 8 MB. Peça ao agente para anexá-lo novamente.');
  const actions=el('div',{class:'file-preview-actions'});
  actions.append(button(t('Tentar novamente'),()=>void openFilePreview(messageId,target,label,true),'secondary'));
  view.replaceChildren(el('p',{role:'alert'},msg),actions);
 }
}
$('#dialog').addEventListener('close',()=>{
 previewManager.close();
 if(previewTransientURL){previewManager.releaseTransient(previewTransientURL);previewTransientURL=null;}
 if(previewReturnFocus&&previewReturnFocus.isConnected){previewReturnFocus.focus();previewReturnFocus=null;}
});
window.addEventListener('pagehide',()=>previewManager.clear());
function richText(text,messageId){
 const box=el('div',{class:'message-text'});const parts=text.split(/(```[\s\S]*?```)/g);
 function inline(parent,line){for(const part of line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)){if(part.startsWith('**')&&part.endsWith('**'))parent.append(el('strong',{},part.slice(2,-2)));else if(part.startsWith('`')&&part.endsWith('`'))parent.append(el('code',{},part.slice(1,-1)));else appendLinks(parent,part,messageId);}}
 for(const part of parts){if(!part)continue;if(part.startsWith('```')){const pre=el('pre');pre.append(el('code',{},part.slice(3,-3).replace(/^\w*\n/,'')));box.append(pre);continue;}
 let list=null;for(const line of part.split('\n')){
 const bullet=line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)/);
 if(bullet){if(!list){list=el(/^\s*\d/.test(line)?'ol':'ul');box.append(list);}const li=el('li');inline(li,bullet[1]);list.append(li);continue;}list=null;
 if(!line.trim())continue;const node=el(/^#{1,3}\s/.test(line)?'h3':'p');inline(node,line.replace(/^#{1,3}\s+/,''));box.append(node);
 }}return box;
}
let threadContextKey='';
function renderThreadContext(){
 const b=branch(),key=JSON.stringify([selected,b]);if(threadContextKey===key)return;threadContextKey=key;
 const bar=$('#thread-context');bar.replaceChildren();bar.hidden=!b;$('#main').classList.toggle('in-thread',!!b);$('#thread-compose-label').hidden=!b;
 if(!b)return;
 const parentThread=(state.messageThreads||[]).find(t=>t.id===b.parentConversationId),owner=state.agents.find(a=>a.id===b.agentId)?.name||t('Agente');
 const back=button(t(parentThread?'Voltar à thread anterior':'Voltar à conversa principal'),()=>{selectAgent(b.parentConversationId);setTab('chat');},'thread-back');back.prepend(icon('reply'));
 const origin=el('details',{class:'thread-origin'});origin.append(el('summary',{},t('Trecho da mensagem de origem')),el('p',{},b.title));
 bar.append(back,el('strong',{},t('Thread com {name}',{name:owner})),origin);
 $('#thread-compose-label').textContent=t('Sua resposta será enviada apenas nesta thread');
}
function updateChatSearchControls(){
 const status=$('#chat-search-status'),prev=$('#chat-search-prev'),next=$('#chat-search-next'),clear=$('#chat-search-clear');
 if(!status||!prev||!next||!clear)return;
 const hasQuery=Boolean(normalizeSearchText(chatSearchQuery));
 clear.hidden=!hasQuery;
 const count=chatSearchMatches.length;
 prev.disabled=!hasQuery||count===0;
 next.disabled=!hasQuery||count===0;
 if(!hasQuery){status.textContent='';return;}
 status.textContent=count?t('{current} de {total}',{current:chatSearchIndex+1,total:count}):t('Nenhuma mensagem encontrada');
}
function scrollToActiveSearchMatch(){
 if(chatSearchIndex<0||!chatSearchMatches.length)return;
 const activeId=chatSearchMatches[chatSearchIndex];
 const node=$('#messages')?.querySelector(`article[data-message-id="${CSS.escape(activeId)}"]`);
 if(node)node.scrollIntoView({block:'center',behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'});
}
function recomputeChatSearch({preserveActive=true,scroll=false}={}){
 const prevId=preserveActive&&chatSearchIndex>=0?chatSearchMatches[chatSearchIndex]:null;
 const list=conversationMessages().filter(m=>!m.superseded&&matches(m)&&!(m.role==='system'&&m.text.startsWith('Não foi possível executar:')));
 const result=searchMessages(list,chatSearchQuery);
 chatSearchMatches=result.matches;
 if(!chatSearchMatches.length){chatSearchIndex=-1;}
 else if(prevId&&chatSearchMatches.includes(prevId)){chatSearchIndex=chatSearchMatches.indexOf(prevId);}
 else{chatSearchIndex=chatSearchMatches.length-1;}
 updateChatSearchControls();
 lastRender='';
 chat();
 if(scroll)scrollToActiveSearchMatch();
}
function stepChatSearch(delta){
 if(!chatSearchMatches.length)return;
 chatSearchIndex=(chatSearchIndex+delta+chatSearchMatches.length)%chatSearchMatches.length;
 updateChatSearchControls();
 lastRender='';
 chat();
 scrollToActiveSearchMatch();
}
async function loadOlderMessages(){
 const targetId=selected;
 if(!targetId)return;
 const list=conversationMessages().filter(m=>!m.superseded&&matches(m)&&!(m.role==='system'&&m.text.startsWith('Não foi possível executar:')));
 const contiguous=contiguousMessages(targetId).filter(m=>!m.superseded&&!(m.role==='system'&&m.text.startsWith('Não foi possível executar:')));
 const pageState=historyPagination.get(targetId);
 const visible=sliceVisibleMessages(list,{limit:pageState.visibleLimit,focusedMessageId:chatSearchIndex>=0?chatSearchMatches[chatSearchIndex]:null});
 const box=$('#messages'),oldScroll=box.scrollTop,oldHeight=box.scrollHeight;
 if(visible.hiddenCount>0){
  historyPagination.expandVisible(targetId,DEFAULT_HISTORY_PAGE_SIZE);
  lastRender='';chat();
  box.scrollTop=oldScroll+(box.scrollHeight-oldHeight);
  return;
 }
 if(!historyPagination.startLoad(targetId))return;
 const token=historyGuard.begin(targetId);
 lastRender='';chat();
 try{
  const r=await api('messages?conversationId='+encodeURIComponent(targetId)+'&limit='+DEFAULT_HISTORY_PAGE_SIZE+(contiguous.length?'&before='+encodeURIComponent(contiguous[0].id):''));
  if(!historyGuard.isCurrent(targetId,token)){historyPagination.cancelLoad(targetId);return;}
  olderMessages[targetId]=mergeConversationMessages(r.messages||[],olderMessages[targetId]||[]);
  historyPagination.finishLoad(targetId,{receivedCount:r.messages?.length||0,hasMore:Boolean(r.hasMore)});
  if(selected===targetId){
   const beforeHeight=box.scrollHeight,beforeTop=box.scrollTop;
   if(normalizeSearchText(chatSearchQuery))recomputeChatSearch({preserveActive:true,scroll:false});
   else{lastRender='';chat();}
   box.scrollTop=beforeTop+(box.scrollHeight-beforeHeight);
   if(!r.messages?.length)toast('Não há mensagens anteriores.');
  }
 }catch(e){
  if(!historyGuard.isCurrent(targetId,token)){historyPagination.cancelLoad(targetId);return;}
  historyPagination.failLoad(targetId,e?.message||'');
  if(selected===targetId){lastRender='';chat();toast(e?.message||'Não foi possível carregar mensagens anteriores.');}
 }
}
async function runServerHistorySearch(query){
 const targetId=selected;
 const normalized=normalizeSearchText(query);
 if(!targetId||!normalized||!connected)return;
 const token=searchGuard.begin(targetId);
 try{
  const r=await api('messages?conversationId='+encodeURIComponent(targetId)+'&q='+encodeURIComponent(query)+'&limit='+DEFAULT_HISTORY_PAGE_SIZE);
  if(!searchGuard.isCurrent(targetId,token)||selected!==targetId||!normalizeSearchText(chatSearchQuery))return;
  if(r.messages?.length){
   searchHitMessages[targetId]=mergeConversationMessages(searchHitMessages[targetId]||[],r.messages);
   recomputeChatSearch({preserveActive:true,scroll:chatSearchIndex<0});
  }
 }catch{}
}
function chat(){const view=chatJobPresentation(state.jobs,selected,state.connection);const fullList=conversationMessages().filter(m=>!m.superseded&&matches(m)&&!(m.role==='system'&&m.text.startsWith('Não foi possível executar:')));const pageState=historyPagination.get(selected);const activeMatchId=chatSearchIndex>=0?chatSearchMatches[chatSearchIndex]:null;const matchSet=new Set(chatSearchMatches);const visible=sliceVisibleMessages(fullList,{limit:pageState.visibleLimit,focusedMessageId:activeMatchId});const list=visible.messages;const key=JSON.stringify([selected,connected,view,list,pageState,activeMatchId,chatSearchMatches,state.messageThreads,state.channels,state.feedback?.ratings,state.approvals,state.jobs.filter(j=>matches(j))]);if(key===lastRender)return;lastRender=key;const box=$('#messages'),bottom=box.scrollHeight-box.scrollTop-box.clientHeight<100,old=box.scrollTop;const next=[],existing=new Map([...box.querySelectorAll('article[data-message-id]')].map(n=>[n.dataset.messageId,n]));const b=branch();if(selected&&(pageState.hasMore||visible.hiddenCount>0)){const loadBtn=button(t(pageState.loading?'Carregando mensagens anteriores…':'Carregar mensagens anteriores'),loadOlderMessages,'text-link history-load');loadBtn.disabled=pageState.loading;loadBtn.setAttribute('aria-busy',String(pageState.loading));next.push(loadBtn);}if(!list.length&&!b)next.push(welcome());for(const m of list){const isMatch=matchSet.has(m.id),isActiveMatch=activeMatchId===m.id;const signature=JSON.stringify([m.text,m.streaming,m.attachments,m.card,isMatch,isActiveMatch,state.feedback?.ratings?.[m.id],state.messageThreads?.filter(t=>t.rootMessageId===m.id)]);const previous=existing.get(m.id);if(previous?.dataset.signature===signature){next.push(previous);continue;}const row=el('article',{class:'message '+m.role+(b?' thread-message':'')+(m.streaming?' streaming':'')+(isMatch?' search-match':'')+(isActiveMatch?' search-match-active':'')}),content=el('div',{class:'message-content'}),name=m.role==='user'?t('Você'):m.role==='system'?(m.from||'Codexbot'):m.role==='agent'?m.from:(state.agents.find(a=>a.id===m.agentId)?.name||agent().name);if(isActiveMatch)row.setAttribute('aria-current','true');const portrait=el('div',{class:'avatar '+(m.role==='user'?'self':'')},initials(name));if(m.role!=='user')paintAvatar(portrait,m.agentId||name,m.streaming===true);row.append(portrait);const meta=el('div',{class:'message-meta'});meta.append(el('span',{},name),el('time',{datetime:m.createdAt},new Date(m.createdAt).toLocaleTimeString(locale(),{hour:'2-digit',minute:'2-digit'})));content.append(meta,richText(m.text,m.id));if(m.card)content.append(renderCard(m.card,{el,button,richText,submit:async data=>{await api('card-response',data);await refresh();}}));if(m.attachments?.length)content.append(attachmentPreview(m.attachments));if(m.role==='assistant'&&!m.streaming&&m.text){const actions=el('div',{class:'message-actions'});actions.append(iconButton('Copiar resposta','copy',async()=>{await navigator.clipboard.writeText(m.text);toast('Resposta copiada.');}),...feedbackUI.actions(m));content.append(actions);}if(!m.streaming&&['user','assistant','agent'].includes(m.role)){const replies=(state.messageThreads||[]).find(t=>t.rootMessageId===m.id);const actions=content.querySelector('.message-actions')||el('div',{class:'message-actions'});actions.append(iconButton('Responder em thread','reply',()=>openThread(m)));if(replies){row.classList.add('has-thread');const link=button(t('Abrir conversa em thread'),()=>{selectAgent(replies.id);setTab('chat');},'thread-link');link.prepend(icon('reply'));content.append(link);}content.append(actions);}row.append(content);row.dataset.messageId=m.id;row.dataset.signature=signature;next.push(row);}
 if(view){const signature=JSON.stringify(view);let row=box.querySelector('[data-chat-state]');if(row?.dataset.signature!==signature){row=renderChatJobState(view,{el,button,t,paintAvatar,compose:()=>$('#prompt').focus(),recover:id=>recoverConversation('agent',id),review:id=>{selectAgent(id);setTab('chat');}});row.dataset.chatState='';row.dataset.signature=signature;}next.push(row);}
 next.forEach((node,i)=>{if(box.children[i]!==node)box.insertBefore(node,box.children[i]||null);});while(box.children.length>next.length)box.lastElementChild.remove();box.scrollTop=bottom?box.scrollHeight:old;renderApprovals();}
let approvalsKey='';
function renderApprovals(){const box=$('#approvals'),requests=state.approvals.filter(r=>matches((r.params?.threadId&&state.jobs.find(j=>j.threadId===r.params.threadId))||state.jobs.find(j=>j.agentId===r.agentId&&j.status==='waiting')||r)),key=JSON.stringify([selected,requests]);if(key===approvalsKey)return;approvalsKey=key;box.replaceChildren(...requests.map(r=>renderApproval(r,{el,button,submit:async body=>{await api('approval',{id:r.id,...body});await refresh();}})));}
function confirmDelete(kind,item){
 const skill=kind==='skill',isAgent=kind==='agent',title=t(isAgent?'Excluir agente':skill?'Excluir skill':'Excluir rotina'),box=el('div');
 box.append(el('p',{},t('Excluir “{name}”?',{name:item.name})));
 if(isAgent)box.append(el('p',{},t('O agente sairá da equipe e dos canais. Suas rotinas futuras serão removidas. O histórico e os arquivos ficarão guardados no Mac, sem acesso pelo painel. Skills compartilhadas serão mantidas.')));
 else if(skill){const agents=state.agents.filter(a=>a.skills?.includes(item.id));box.append(el('p',{},t('A skill será removida da biblioteca e de todos os agentes que a utilizam.')));if(agents.length)box.append(el('p',{},agents.map(a=>a.name).join(', ')));}
 else box.append(el('p',{},t('A rotina deixará de executar nos próximos horários. Tarefas já iniciadas ou na fila e o histórico serão mantidos.')));
 const actions=el('div',{class:'actions'}),error=el('p',{role:'alert'});let busy=false;
 actions.append(button(t('Cancelar'),()=>$('#dialog').close()),button(title,async()=>{if(busy)return;busy=true;for(const b of actions.querySelectorAll('button'))b.disabled=true;try{await api(isAgent?'agents/delete':skill?'skills/delete':'routine/delete',{id:item.id,...(isAgent?{confirmed:true}:{})});if(skill)skillPreviewLoader.invalidate(item.id);$('#dialog').close();panelKey='';await refresh();toast(isAgent?'Agente excluído.':skill?'Skill excluída.':'Rotina excluída.');}catch(e){error.textContent=t(e.message);}finally{busy=false;for(const b of actions.querySelectorAll('button'))b.disabled=false;}},'danger'));
 box.append(actions,error);openDialog(title,box);
}
const skillUI={query:'',category:'all',scope:'all',expanded:new Set(),expandedFull:new Set()};
const skillPreviewLoader=createSkillPreviewLoader(id=>api('skill?id='+encodeURIComponent(id)));
function renderSkillResults(container){
 const ids=agent().skills||[],agentSet=new Set(ids),duplicates=findDuplicateGroups(state.skills);
 const dupIds=new Set(duplicates.bySkillId.keys());
 const filtered=filterSkills(state.skills,{query:skillUI.query,category:skillUI.category,scope:skillUI.scope,agentSkillIds:ids,duplicateIds:dupIds});
 container.replaceChildren();
 const status=el('p',{class:'muted skill-summary','aria-live':'polite'},t('Exibindo {shown} de {total} skills',{shown:filtered.length,total:state.skills.length}));
 container.append(status);
 if(!filtered.length){
  const empty=el('div',{class:'empty'});
  empty.append(el('p',{},skillUI.query||skillUI.category!=='all'||skillUI.scope!=='all'?t('Nenhuma skill encontrada para os filtros atuais.'):t('Nenhuma skill cadastrada nesta biblioteca.')));
  if(skillUI.query||skillUI.category!=='all'||skillUI.scope!=='all'){
   empty.append(button(t('Limpar filtros'),()=>{skillUI.query='';skillUI.category='all';skillUI.scope='all';panelKey='';skillPanel();}));
  }
  container.append(empty);
  return;
 }
 for(const s of filtered){
  const cat=normalizeCategory(s.category,{native:s.native===true});
  const dup=duplicates.bySkillId.get(s.id);
  const c=el('div',{class:'card'+(s.native?' native-skill':'')});
  const head=el('div',{class:'skill-card-head'});
  head.append(el('h3',{},s.name),el('span',{class:'skill-badge'},cat));
  if(agentSet.has(s.id))head.append(el('span',{class:'skill-badge active'},t('Do agente')));
  if(dup)head.append(el('span',{class:'skill-badge warning',title:t('Conteúdo igual a: {names}',{names:dup.peerNames.join(', ')})},t('Conteúdo duplicado')));
  c.append(head,el('p',{},s.description));
  if(dup)c.append(el('p',{class:'muted skill-dup-note'},t('Conteúdo idêntico a: {names}',{names:dup.peerNames.join(', ')})));
  if(s.native){
   c.append(el('p',{class:'muted'},t('Skill nativa · instruções gerenciadas pelo sistema')));
   container.append(c);
   continue;
  }
  const actions=el('div',{class:'actions'});
  const expanded=skillUI.expanded.has(s.id);
  actions.append(button(expanded?t('Ocultar prévia'):t('Prévia local'),async()=>{
   if(skillUI.expanded.has(s.id)){skillUI.expanded.delete(s.id);renderSkillResults(container);return;}
   skillUI.expanded.add(s.id);renderSkillResults(container);
   await skillPreviewLoader.load(s);
   const target=$('#skill-results');if(tab==='skills'&&target)renderSkillResults(target);
  }));
  actions.append(button(t('Editar skill'),async()=>{
   const loaded=await skillPreviewLoader.load(s,{force:true});
   if(loaded.status==='ready'&&loaded.data)editSkill(loaded.data);
   else toast(t(loaded.error||'Não foi possível carregar as instruções da skill.'));
  }));
  actions.append(button(t('Excluir skill'),()=>confirmDelete('skill',s),'danger'));
  c.append(actions);
  if(expanded){
   const previewBox=el('div',{class:'skill-preview'});
   const expectedHash=s.contentHash??null;
   let st=skillPreviewLoader.getState(s.id);
   if(st.status==='idle'||(st.status==='ready'&&st.hash!==expectedHash&&st.requestedHash!==expectedHash)){
    previewBox.setAttribute('aria-busy','true');
    previewBox.append(el('p',{class:'muted'},t('Carregando instruções...')));
    void skillPreviewLoader.load(s).then(()=>{const target=$('#skill-results');if(tab==='skills'&&target)renderSkillResults(target);});
   }else if(st.status==='loading'){
    previewBox.setAttribute('aria-busy','true');
    previewBox.append(el('p',{class:'muted'},t('Carregando instruções...')));
    void skillPreviewLoader.load(s).then(()=>{const target=$('#skill-results');if(tab==='skills'&&target)renderSkillResults(target);});
   }else if(st.status==='error'){
    previewBox.append(el('p',{class:'skill-error',role:'alert'},t(st.error||'Não foi possível carregar as instruções da skill.')),button(t('Tentar novamente'),async()=>{
     renderSkillResults(container);
     await skillPreviewLoader.load(s,{force:true});
     const target=$('#skill-results');if(tab==='skills'&&target)renderSkillResults(target);
    }));
   }else if(st.status==='ready'&&st.data){
    const preview=buildSkillPreview(st.data.instructions);
    const full=skillUI.expandedFull.has(s.id);
    previewBox.append(el('p',{class:'muted skill-preview-meta'},t('{lines} linhas · {chars} caracteres',{lines:preview.lineCount,chars:preview.charCount})));
    previewBox.append(el('pre',{},full?preview.text:preview.excerpt));
    if(preview.truncated){
     previewBox.append(button(full?t('Recolher prévia'):t('Mostrar tudo'),()=>{
      if(full)skillUI.expandedFull.delete(s.id);else skillUI.expandedFull.add(s.id);
      renderSkillResults(container);
     }));
    }
   }
   c.append(previewBox);
  }
  container.append(c);
 }
}
function skillPanel(){
 const box=$('#skills');
 box.replaceChildren(el('h2',{},t('Biblioteca de skills')),el('p',{class:'intro'},t('Consulte, organize por categoria, pré-visualize sob demanda e identifique instruções duplicadas.')));
 if(!connected){box.append(el('p',{class:'empty'},t('Conecte o Mac para consultar as skills.')));return;}
 const topActions=el('div',{class:'actions'});
 topActions.append(button(t('Criar skill'),()=>editSkill()),button(t('Pedir uma skill ao agente'),()=>{setTab('chat');$('#prompt').value=t('Crie uma skill para ');$('#prompt').focus();saveDraft();}));
 box.append(topActions);
 const duplicates=findDuplicateGroups(state.skills),categories=summarizeCategories(state.skills);
 const toolbar=el('div',{class:'skill-toolbar'});
 const searchInput=el('input',{type:'search',class:'skill-search',value:skillUI.query,placeholder:t('Buscar skills por nome, descrição ou categoria...'),'aria-label':t('Buscar skills')});
 toolbar.append(searchInput);
 const scopeBar=el('div',{class:'skill-filters',role:'group','aria-label':t('Escopo das skills')});
 const scopeItems=[['all',t('Todas ({count})',{count:state.skills.length})],['agent',t('Do agente ({count})',{count:(agent().skills||[]).length})]];
 if(duplicates.groups.length)scopeItems.push(['duplicates',t('Duplicadas ({count})',{count:duplicates.bySkillId.size})]);
 else if(skillUI.scope==='duplicates')skillUI.scope='all';
 const results=el('div',{id:'skill-results'});
 for(const [key,label] of scopeItems){
  const chip=button(label,()=>{skillUI.scope=key;panelKey='';skillPanel();},'skill-chip'+(skillUI.scope===key?' active':''));
  chip.setAttribute('aria-pressed',String(skillUI.scope===key));
  scopeBar.append(chip);
 }
 toolbar.append(scopeBar);
 if(categories.length>1){
  const catBar=el('div',{class:'skill-filters',role:'group','aria-label':t('Categorias de skills')});
  const allChip=button(t('Todas categorias'),()=>{skillUI.category='all';panelKey='';skillPanel();},'skill-chip'+(skillUI.category==='all'?' active':''));
  allChip.setAttribute('aria-pressed',String(skillUI.category==='all'));
  catBar.append(allChip);
  for(const item of categories){
   const active=skillUI.category===item.category;
   const chip=button(`${item.category} (${item.count})`,()=>{skillUI.category=item.category;panelKey='';skillPanel();},'skill-chip'+(active?' active':''));
   chip.setAttribute('aria-pressed',String(active));
   catBar.append(chip);
  }
  toolbar.append(catBar);
 }
 searchInput.oninput=()=>{skillUI.query=searchInput.value;renderSkillResults(results);};
 box.append(toolbar,results);
 renderSkillResults(results);
}
function humanCron(cron){return describeSchedule(cron,t);}
function editRoutine(r){openDialog(r.name,routineEditor(r,{el,button,t,timezone:state.timezone||detectedTimezone(),save:async body=>{await api('routine',body);$('#dialog').close();await refresh();toast('Rotina atualizada.');}}));}
function routinePanel(){const box=$('#routines');box.replaceChildren(el('h2',{},t('Rotinas do agente')),el('p',{class:'intro'},t('Defina dias, horários e instruções. Fuso detectado: {zone}. Pausar afeta apenas as próximas execuções.',{zone:state.timezone||detectedTimezone()})));const native=selected==='general-manager'&&state.feedback;if(native)box.append(feedbackUI.routine());const list=state.routines.filter(r=>r.agentId===selected);for(const r of list){const c=el('div',{class:'card'}),h=el('h3',{},r.name);h.append(el('span',{class:'badge'+(r.enabled?' active':'')},r.enabled?t('Ativa'):r.dispatchedAt?t('Já disparada'):t('Pausada')));c.append(h,el('div',{class:'schedule'},describeRoutine(r,t)+' · '+(r.timezone||state.timezone||detectedTimezone())),el('p',{},r.migrationNote));const actions=el('div',{class:'actions'});actions.append(button(t('Revisar instruções'),()=>editRoutine(r)),button(r.dispatchedAt?t('Reagendar'):r.enabled?t('Pausar'):t('Ativar'),async()=>{if(r.dispatchedAt){editRoutine(r);return;}if(r.enabled){await api('routine',{id:r.id,enabled:false});await refresh();}else{const b=el('div');b.append(el('p',{},t('Esta rotina executará no Mac: {schedule}. Ela usará os limites da sua assinatura. Evite manter a mesma rotina ativa no Grok Bot.',{schedule:describeRoutine(r,t)})),el('p',{},r.migrationNote),el('pre',{},r.prompt));b.append(button(t('Ativar esta rotina'),async()=>{await api('routine',{id:r.id,enabled:true});$('#dialog').close();await refresh();toast('Rotina ativada.');},'primary'));openDialog(t('Ativar {name}',{name:r.name}),b);}}));actions.append(button(t('Excluir rotina'),()=>confirmDelete('routine',r),'danger'));c.append(actions);box.append(c);}if(!list.length&&!native)box.append(el('p',{class:'empty'},connected?t('Este agente ainda não tem rotinas.'):t('Conecte o Mac para carregar as rotinas.')));}
function activityPanel(){const box=$('#activity');box.replaceChildren(el('h2',{},t('Trabalho em equipe')),el('p',{class:'intro'},t('Delegações e execuções registradas neste ambiente.')));for(const x of state.exchanges.filter(x=>x.from===selected||x.to===selected).slice().reverse()){const c=el('div',{class:'card'});c.append(el('h3',{},(state.agents.find(a=>a.id===x.from)?.name||x.from)+' → '+(state.agents.find(a=>a.id===x.to)?.name||x.to)),el('p',{},x.text));box.append(c);}for(const j of state.jobs.filter(j=>matches(j)).slice().reverse().slice(0,30)){const c=el('div',{class:'card'});c.append(el('h3',{},({queued:t('Na fila'),running:t('Em execução'),waiting:t('Aguardando revisão'),completed:t('Concluída'),failed:t('Falhou'),interrupted:t('Interrompida')})[j.status]||j.status),el('p',{},j.text.slice(0,350)),el('p',{class:'muted'},new Date(j.createdAt).toLocaleString(locale())));if(j.route)c.append(el('p',{class:'muted'},j.route.model+' · '+j.route.effort));if(j.attempts?.length){const history=el('details');history.append(el('summary',{},t('Tentativas e modelos')));for(const a of j.attempts)history.append(el('p',{},'#'+a.number+' · '+a.model+' · '+a.effort+' · '+a.status+(a.error?' — '+a.error:'')));c.append(history);}if(j.retryStop)c.append(el('p',{class:'muted'},t('Motivo da parada: {reason}',{reason:t(({limit:'Limite de tentativas atingido',partial_execution:'Execução parcial possível; revise antes de repetir',access:'Acesso ou autorização necessária',quota:'Limite de uso atingido',connection:'Conexão indisponível',blocked:'Dependência externa ou informação ausente',no_stronger_model:'Nenhum modelo compatível mais capaz disponível',interrupted:'Interrompida pelo usuário ou sessão'})[j.retryStop]||j.retryStop)})));if(j.error)c.append(el('p',{},t(j.error)));box.append(c);}if(!state.jobs.some(j=>matches(j)))box.append(el('p',{class:'empty'},t('As primeiras execuções aparecerão aqui.')));}
function renderPanel(){const key=JSON.stringify([tab,selected,connected,state.skills,state.routines,state.exchanges,state.jobs]);if(tab!=='chat'&&panelKey===key)return;panelKey=key;if(tab==='chat')chat();else if(tab==='skills')skillPanel();else if(tab==='routines')routinePanel();else if(tab==='computer')computerPanel();else activityPanel();}
async function refresh(){
 if(refreshPromise)return refreshPromise;if(!device&&!remoteMode){globalThis.CODEXBOT_BOOT?.ready();return;}
 refreshPromise=(async()=>{try{
 state=await api('state');if(!timezoneSynced){const zone=detectedTimezone();if(state.timezone!==zone){const result=await api('timezone',{timezone:zone});state.timezone=result.timezone;}timezoneSynced=true;}presence.update(state.jobs);if(restoreSelection&&!requestedConversation){const id=restoreSelection;restoreSelection=null;if(state.agents.some(a=>a.id===id)||(state.channels||[]).some(c=>'channel:'+c.id===id)||(state.messageThreads||[]).some(t=>t.id===id))selectAgent(id);}if(requestedConversation){const id=requestedConversation;requestedConversation=null;if((state.messageThreads||[]).some(t=>t.id===id)||state.agents.some(a=>a.id===id)||(state.channels||[]).some(c=>'channel:'+c.id===id)){selectAgent(id);setTab('chat');}}connected=true;network=connectionState(network,{ok:true});connectionIssue='';globalThis.CODEXBOT_BOOT?.ready();
 if(!state.agents.some(a=>a.id===selected)&&!channel()&&!branch()&&selected!==(state.agents[0]?.id||''))selectAgent(state.agents[0]?.id||'');
 }catch(e){network=connectionState(network,{ok:false,status:e.status});
 if(['offline','unauthorized'].includes(network.phase))connected=false;
 if(network.phase==='unauthorized')globalThis.CODEXBOT_BOOT?.ready();else if(network.phase==='offline'||navigator.onLine===false)globalThis.CODEXBOT_BOOT?.offline();
 connectionIssue=network.phase==='unauthorized'?t('A conexão precisa ser autorizada. Abra as preferências para reconectar.'):publicConnection?t('Não conseguimos alcançar o Mac pela conexão pública. Confira se ele está ligado e conectado à internet.'):remoteMode?t('Não conseguimos alcançar seu Mac. Confira se o Tailscale está ligado nos dois aparelhos. Suas conversas continuam salvas.'):t('O Mac ainda não respondeu. Estamos tentando reconectar; sua conversa e seu rascunho continuam salvos.');
 }finally{render();if(connected&&!document.hidden&&tab==='chat'&&!document.querySelector('dialog[open],.browser-fullscreen')&&$('#messages').scrollHeight-$('#messages').scrollTop-$('#messages').clientHeight<100){const latest=state.messages.filter(m=>(m.conversationId||m.agentId)===selected&&!m.streaming).at(-1);if(latest){seen[selected]=new Date().toISOString();localStorage.setItem('equipe-seen',JSON.stringify(seen));}if(latest)void pwa.read(selected,state.jobs.find(j=>j.id===latest.jobId)?.finishedAt||latest.createdAt);}nav();pwa.badge([...new Set([...state.messages.map(m=>m.conversationId||m.agentId),...state.jobs.map(j=>j.conversationId||j.agentId),...state.approvals.map(r=>r.conversationId||r.agentId)])].reduce((sum,id)=>sum+attention(state,id,seen).total,0));refreshPromise=null;}})();return refreshPromise;
}
async function send(agentId,text,files=[]){if(!connected||network.phase!=='connected')throw Error(t('Aguarde a conexão com o Mac.'));const result=await api('send',{...(agentId.startsWith('thread:')?{threadId:agentId}:agentId.startsWith('channel:')?{channelId:agentId.slice(8)}:{agentId}),text,attachments:files.map(f=>f.id)});await refresh();return result;}
function saveDraft(){draftStore.set(selected,$('#prompt').value);}
function resizePrompt(){const p=$('#prompt');p.style.height='auto';p.style.height=Math.min(p.scrollHeight,matchMedia('(max-width:760px)').matches?150:200)+'px';}
$('#prompt').value=draftStore.get(selected);
$('#prompt').oninput=()=>{saveDraft();resizePrompt();mentionMenu();};
$('#composer').onsubmit=async e=>{e.preventDefault();if(sending)return;const input=$('#prompt'),text=input.value.trim();const files=attachmentQueue.readyAttachments(selected);if(!text&&!files.length&&!attachmentQueue.items(selected).length)return;if(attachmentQueue.hasActiveUploads(selected)){toast('Aguarde o envio dos anexos.');return;}if(attachmentQueue.hasFailedUploads(selected)){toast('Resolva ou remova os anexos com falha antes de enviar.');return;}if(!text&&!files.length)return;const target=selected;sending=true;render();renderFiles();try{await send(target,text,files);attachmentQueue.removeSent(target,files.map(f=>f.id));draftStore.clear(target);if(selected===target&&input.value.trim()===text){input.value='';resizePrompt();}$('#messages').scrollTop=$('#messages').scrollHeight;}catch(e){toast('Não confirmamos o envio. Confira a conversa antes de reenviar. Seu rascunho foi preservado.');}finally{sending=false;render();renderFiles();}};
$('#prompt').onkeydown=e=>{if(mentionKey(e))return;if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&matchMedia('(pointer:fine)').matches){e.preventDefault();if(!$('#send').disabled)$('#composer').requestSubmit();}};
if(document.modelContext?.registerTool){const lifecycle=new AbortController();addEventListener('pagehide',()=>lifecycle.abort(),{once:true});for(const tool of [{name:'list_team_agents',description:t('Lê os agentes e seu estado neste painel.'),inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true},execute:async()=>{await refresh();return {connected,pairingPresent:!!device,error:connectionIssue||null,agents:state.agents.map(a=>({id:a.id,name:a.name}))};}},{name:'send_agent_task',description:t('Envia uma tarefa para execução por um agente no Mac conectado. Usa os limites da assinatura.'),inputSchema:{type:'object',properties:{agentId:{type:'string'},text:{type:'string'}},required:['agentId','text'],additionalProperties:false},annotations:{readOnlyHint:false},execute:async input=>{if(!input||typeof input.text!=='string'||!input.text.trim()||!state.agents.some(a=>a.id===input.agentId))throw Error(t('Agente ou texto inválido.'));selectAgent(input.agentId);setTab('chat');return send(input.agentId,input.text);}}]){try{Promise.resolve(document.modelContext.registerTool(tool,{signal:lifecycle.signal})).catch(()=>{});}catch{}}}

const paths={clipboard:'M9 3h6v4H9ZM9 5H5v16h14V5h-4',paste:'M9 3h6v4H9ZM9 5H5v16h14V5h-4M9 12h6m-6 4h6',selectAll:'M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8h8v8H8Z',trash:'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',reply:'M9 4 3 10l6 6M3 10h10a7 7 0 0 1 7 7v3',copy:'M8 8h12v13H8ZM16 8V3H3v13h5',thumbsup:'M7 10h-4v11h4Zm0 11h10a2 2 0 0 0 2-1l3-9a2 2 0 0 0-2-2h-6V4a2 2 0 0 0-4-1L7 10',thumbsdown:'M7 14H3V3h4Zm0-11h10a2 2 0 0 1 2 1l3 9a2 2 0 0 1-2 2h-6v5a2 2 0 0 1-4 1L7 14',human:'M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21v-2a8 8 0 0 1 16 0v2',robot:'M12 3v3M10 3h4M5 6h14v14H5ZM2 11v5m20-5v5M9 11v2m6-2v2M9 17h6',back:'M19 12H5m6-6-6 6 6 6',play:'m8 5 11 7-11 7Z',handoff:'M4 12h16m-6-6 6 6-6 6',reload:'M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-1l2 6M4 12l2 6a7 7 0 0 0 12-1',expand:'M9 3H3v6m12-6h6v6M3 15v6h6m6 0h6v-6',keyboard:'M3 6h18v12H3ZM7 10h.1M11 10h.1M15 10h.1M18 10h.1M7 14h10',enter:'M19 4v10H5m5-5-5 5 5 5',clip:'m21 11-9 9a6 6 0 0 1-8.5-8.5L13 2a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8l9-9',plus:'M12 5v14M5 12h14',edit:'m16 3 5 5M4 20l5-1L21 7a2.1 2.1 0 0 0-5-5L4 14Z',menu:'M4 6h16M4 12h16M4 18h16',close:'m6 6 12 12M6 18 18 6',search:'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',sun:'M12 3V1m0 22v-2M3 12H1m22 0h-2M4.2 4.2l1.4 1.4m12.8 12.8 1.4 1.4M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0',moon:'M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11',settings:'M9 4h6l1 4 4 1v6l-4 1-1 4H9l-1-4-4-1V9l4-1ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',info:'M12 11v6m0-10v.1M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',chat:'M21 11a8 8 0 0 1-8 8H8l-5 3V6a3 3 0 0 1 3-3h7a8 8 0 0 1 8 8Z',book:'M12 5v16M3 3h5a4 4 0 0 1 4 2 4 4 0 0 1 4-2h5v16h-5a4 4 0 0 0-4 2 4 4 0 0 0-4-2H3Z',clock:'M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',activity:'M2 12h5l3-8 4 16 3-8h5',up:'M12 20V4m-6 6 6-6 6 6',down:'M12 4v16m-6-6 6 6 6-6',arrow:'M4 12h16m-6-6 6 6-6 6',shield:'m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6Z',spark:'M12 3v18M3 12h18M5.5 5.5l13 13m-13 0 13-13'};
function icon(name){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');for(const [k,v]of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.6','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))svg.setAttribute(k,v);const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d',paths[name]||paths.info);svg.append(path);return svg;}
all('[data-icon]').forEach(n=>n.replaceChildren(icon(n.dataset.icon)));
let theme=localStorage.getItem('equipe-theme')||'system';
function applyTheme(value){theme=value;localStorage.setItem('equipe-theme',value);const dark=value==='dark'||value==='system'&&matchMedia('(prefers-color-scheme:dark)').matches;document.documentElement.dataset.theme=dark?'dark':'light';$('#theme-toggle').replaceChildren(icon(dark?'sun':'moon'));$('#theme-toggle').setAttribute('aria-label',dark?t('Ativar tema claro'):t('Ativar tema escuro'));document.querySelector('meta[name="theme-color"]').content=dark?'#15231d':'#e9ede7';}
applyTheme(theme);matchMedia('(prefers-color-scheme:dark)').addEventListener('change',()=>{if(theme==='system')applyTheme(theme);});
$('#theme-toggle').onclick=()=>applyTheme(document.documentElement.dataset.theme==='dark'?'light':'dark');
function setMenu(open){menuOpen=open&&matchMedia('(max-width:760px)').matches;$('#sidebar').classList.toggle('open',menuOpen);$('#menu-backdrop').hidden=!menuOpen;$('#open-menu').setAttribute('aria-expanded',String(menuOpen));$('#main').inert=menuOpen;$('#sidebar').inert=matchMedia('(max-width:760px)').matches&&!menuOpen;if(menuOpen){$('#sidebar').setAttribute('role','dialog');$('#sidebar').setAttribute('aria-modal','true');$('#agent-search').focus();}else{$('#sidebar').removeAttribute('role');$('#sidebar').removeAttribute('aria-modal');}}
$('#open-menu').onclick=()=>setMenu(true);$('#close-menu').onclick=$('#menu-backdrop').onclick=()=>{setMenu(false);$('#open-menu').focus();};
$('#agent-search').oninput=nav;
if($('#chat-search')){
 const clearChatSearch=()=>{clearTimeout(searchDebounceTimer);searchGuard.invalidate(selected);chatSearchQuery='';chatSearchIndex=-1;chatSearchMatches=[];$('#chat-search').value='';updateChatSearchControls();lastRender='';chat();};
 $('#chat-search').oninput=e=>{chatSearchQuery=e.target.value;clearTimeout(searchDebounceTimer);recomputeChatSearch({preserveActive:false,scroll:true});if(normalizeSearchText(chatSearchQuery)){const q=chatSearchQuery;searchDebounceTimer=setTimeout(()=>void runServerHistorySearch(q),250);}else{searchGuard.invalidate(selected);}};
 $('#chat-search').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();stepChatSearch(e.shiftKey?-1:1);}else if(e.key==='Escape'){e.preventDefault();clearChatSearch();}};
 $('#chat-search-prev').onclick=()=>stepChatSearch(-1);
 $('#chat-search-next').onclick=()=>stepChatSearch(1);
 $('#chat-search-clear').onclick=()=>{clearChatSearch();$('#chat-search').focus();};
}
$('#agent-info').onclick=()=>{const box=el('div');box.append(el('p',{},agent().description),button(channel()?t('Editar canal'):t('Editar agente'),()=>channel()?editChannel(channel()):editAgent(state.agents.find(a=>a.id===(branch()?.agentId||selected)))));if(!channel())box.append(button(t('Destravar agente'),()=>recoverConversation('agent',branch()?.agentId||selected)),button(t('Excluir agente'),()=>confirmDelete('agent',state.agents.find(a=>a.id===(branch()?.agentId||selected))),'danger'));openDialog(agent().name,box);};
document.addEventListener('keydown',e=>{
 if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();if(matchMedia('(max-width:760px)').matches)setMenu(true);$('#agent-search').focus();}
 if(menuOpen&&e.key==='Escape'){setMenu(false);$('#open-menu').focus();}
 if(menuOpen&&e.key==='Tab'){const nodes=[...$('#sidebar').querySelectorAll('a,button,input')].filter(n=>n.getClientRects().length);const first=nodes[0],last=nodes.at(-1);if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}
});
$('.tabs').addEventListener('keydown',e=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;e.preventDefault();const buttons=all('[data-tab]'),i=buttons.indexOf(document.activeElement);let next=e.key==='Home'?0:e.key==='End'?buttons.length-1:(i+(e.key==='ArrowRight'?1:-1)+buttons.length)%buttons.length;setTab(buttons[next].dataset.tab);buttons[next].focus();});
matchMedia('(max-width:760px)').addEventListener('change',()=>setMenu(false));setMenu(false);
$('#messages').addEventListener('scroll',()=>{$('#latest').hidden=$('#messages').scrollHeight-$('#messages').scrollTop-$('#messages').clientHeight<180;});
$('#latest').onclick=()=>$('#messages').scrollTo({top:$('#messages').scrollHeight,behavior:matchMedia('(prefers-reduced-motion:reduce)').matches?'instant':'smooth'});
if(window.visualViewport){const fit=()=>{if(matchMedia('(max-width:760px)').matches)document.documentElement.style.setProperty('--app-height',window.visualViewport.height+'px');else document.documentElement.style.removeProperty('--app-height');};window.visualViewport.addEventListener('resize',fit);fit();}
let browserTimer=null;
function computerPanel(){const box=$('#computer');if(box.childElementCount)return;box.append(el('h2',{},t('Navegador da equipe')),el('p',{class:'intro'},t('Uma sessão separada no Mac, compartilhada com os agentes. Entre nos sites por aqui. Este ambiente é um navegador, não uma máquina virtual completa.')));
 const toolbar=el('form',{class:'browser-toolbar'}),url=el('input',{type:'text',inputmode:'url',autocapitalize:'off',spellcheck:'false',placeholder:'https://...', 'aria-label':t('Endereço do navegador')}),status=el('p',{class:'muted browser-error',role:'status'});const screen=el('img',{class:'browser-screen',alt:t('Tela do navegador da equipe'),tabindex:'0',draggable:'false'});let remoteWidth=1280,remoteHeight=800,polling=false,activeTargetId=null,tabsKey='',manual=false;status.hidden=true;
 const controlToggle=button('',async()=>{controlToggle.disabled=true;try{await act({action:manual?'release':'takeover'});manual=!manual;paintControl();await capture();}catch(e){showBrowserError(t(e.message));}finally{controlToggle.disabled=false;}},'browser-control-toggle');controlToggle.setAttribute('role','switch');controlToggle.append(icon('robot'),icon('human'));
 function paintControl(){controlToggle.setAttribute('aria-checked',String(manual));controlToggle.setAttribute('aria-label',t('Controle humano do navegador'));controlToggle.title=t(manual?'Você controla · toque para liberar aos agentes':'Agentes controlam · toque para assumir');}paintControl();
 function showBrowserError(message=''){status.textContent=message;status.hidden=!message;}
 const browserTabs=el('div',{class:'browser-tabs',role:'group','aria-label':t('Abas do navegador')});
 function drawBrowserTabs(r){activeTargetId=r.activeTargetId;const key=JSON.stringify([r.tabs,activeTargetId]);if(key===tabsKey)return;tabsKey=key;browserTabs.replaceChildren();for(const page of r.tabs||[]){const item=el('div',{class:'browser-tab'+(page.id===activeTargetId?' selected':'')});const select=button(page.title,async()=>{await act({action:'switchTab',targetId:page.id});await capture();},'browser-tab-select');select.title=page.url;select.setAttribute('aria-pressed',String(page.id===activeTargetId));item.append(select);if(r.tabs.length>1)item.append(iconButton('Fechar aba','close',async()=>{await act({action:'closeTab',targetId:page.id});await capture();}));browserTabs.append(item);}}
 async function act(data){const result=await api('browser',{...(!['open','screenshot','status','takeover','release','switchTab','closeTab'].includes(data.action)&&activeTargetId?{targetId:activeTargetId}:{}),...data});return result;}
 async function capture(){if(polling||tab!=='computer'||document.hidden)return;polling=true;try{const r=await act({action:'screenshot'});screen.src=r.image;remoteWidth=r.width||1280;remoteHeight=r.height||800;drawBrowserTabs(r);if(document.activeElement!==url&&r.url&&!r.url.startsWith('chrome-error:'))url.value=r.url;manual=r.manual;paintControl();showBrowserError(r.error?t('Falha ao abrir o site: {error}',{error:r.error}):'');}catch(e){showBrowserError(t(e.message));}finally{polling=false;}}
 const navigate=async()=>{url.value=normalizeBrowserURL(url.value);await act({action:'navigate',url:url.value});await capture();};
 toolbar.append(iconButton('Voltar','back',async()=>{await act({action:'back'});await capture();}),url,iconButton('Ir','handoff',navigate));toolbar.onsubmit=async e=>{e.preventDefault();try{await navigate();}catch(e){toast(e.message);}};
 const screenWrap=el('div',{class:'browser-viewport'});screenWrap.append(screen);const browserShell=el('div',{class:'browser-shell'}),fullscreenButton=iconButton('Tela cheia','expand',()=>fullscreen.toggle());const fullscreen=browserFullscreen({shell:browserShell,button:fullscreenButton,t,onChange:()=>requestAnimationFrame(resizeBrowser)});toolbar.append(iconButton('Recarregar','reload',async()=>{await act({action:'reload'});await capture();}),fullscreenButton);browserShell.append(toolbar,status,screenWrap);let resizeTimer;async function resizeBrowser(){const full=browserShell.classList.contains('browser-fullscreen'),rect=screenWrap.getBoundingClientRect(),width=full?Math.max(100,Math.min(3840,Math.round(rect.width))):1280,height=full?Math.max(100,Math.min(3840,Math.round(rect.height))):800;try{await act({action:'resize',width,height});await capture();}catch(e){showBrowserError(t(e.message));}}new ResizeObserver(()=>{if(browserShell.classList.contains('browser-fullscreen')){clearTimeout(resizeTimer);resizeTimer=setTimeout(resizeBrowser,150);}}).observe(screenWrap);const controls=el('div',{class:'actions'});
 const openBrowser=button(t('Abrir navegador'),async()=>{openBrowser.disabled=true;try{await act({action:'open'});await capture();}catch(e){showBrowserError(t(e.message));}finally{openBrowser.disabled=false;}});controls.append(openBrowser,controlToggle);
 let ignoreClickUntil=0;screen.onclick=async e=>{if(Date.now()<ignoreClickUntil)return;const r=screen.getBoundingClientRect();try{await act({action:'click',x:(e.clientX-r.left)*remoteWidth/r.width,y:(e.clientY-r.top)*remoteHeight/r.height});await capture();screen.focus();}catch(e){toast(e.message);}};
 screen.onkeydown=async e=>{if(['Enter','Tab','Backspace','Escape','ArrowDown','ArrowUp','ArrowLeft','ArrowRight','Delete'].includes(e.key)){e.preventDefault();await act({action:'key',key:e.key,shift:e.shiftKey});}else if(e.key.length===1&&!e.ctrlKey&&!e.metaKey){e.preventDefault();await act({action:'type',text:e.key});}};
 let dragStart=null;
 screen.addEventListener('pointerdown',e=>{if(e.pointerType!=='mouse'||e.button!==0)return;const r=screen.getBoundingClientRect();dragStart={x:(e.clientX-r.left)*remoteWidth/r.width,y:(e.clientY-r.top)*remoteHeight/r.height,clientX:e.clientX,clientY:e.clientY};screen.setPointerCapture(e.pointerId);});
 screen.addEventListener('pointerup',async e=>{const start=dragStart;dragStart=null;if(!start||Math.hypot(e.clientX-start.clientX,e.clientY-start.clientY)<5)return;ignoreClickUntil=Date.now()+600;const r=screen.getBoundingClientRect();try{await act({action:'drag',x:start.x,y:start.y,toX:(e.clientX-r.left)*remoteWidth/r.width,toY:(e.clientY-r.top)*remoteHeight/r.height});await capture();screen.focus();}catch(error){toast(error.message);}});
 screen.addEventListener('pointercancel',()=>dragStart=null);
 const clipboardUI=setupBrowserClipboard({screen,act,capture,el,iconButton,t,toast});
 toolbar.insertBefore(clipboardUI.trigger,fullscreenButton);browserShell.append(clipboardUI.panel);
 let gesture=null,scrollPending={deltaX:0,deltaY:0,x:640,y:400},scrollBusy=false;
 async function flushScroll(){if(scrollBusy)return;scrollBusy=true;try{while(scrollPending.deltaX||scrollPending.deltaY){const data={...scrollPending};scrollPending.deltaX=scrollPending.deltaY=0;await act({action:'scroll',...data});}await capture();}catch(e){showBrowserError(t(e.message));}finally{scrollBusy=false;}}
 const center=touches=>({x:(touches[0].clientX+touches[1].clientX)/2,y:(touches[0].clientY+touches[1].clientY)/2});
 screen.addEventListener('touchstart',e=>{if(e.touches.length===2){e.preventDefault();gesture=center(e.touches);ignoreClickUntil=Date.now()+1000;}},{passive:false});
 screen.addEventListener('touchmove',e=>{if(e.touches.length!==2){gesture=null;return;}e.preventDefault();const next=center(e.touches),r=screen.getBoundingClientRect();if(gesture){scrollPending.deltaX+=(gesture.x-next.x)*remoteWidth/r.width;scrollPending.deltaY+=(gesture.y-next.y)*remoteHeight/r.height;scrollPending.x=(next.x-r.left)*remoteWidth/r.width;scrollPending.y=(next.y-r.top)*remoteHeight/r.height;void flushScroll();}gesture=next;ignoreClickUntil=Date.now()+1000;},{passive:false});
 for(const event of ['touchend','touchcancel'])screen.addEventListener(event,()=>{if(gesture)ignoreClickUntil=Date.now()+700;gesture=null;});
 screen.addEventListener('wheel',e=>{e.preventDefault();const r=screen.getBoundingClientRect();scrollPending.deltaX+=e.deltaX;scrollPending.deltaY+=e.deltaY;scrollPending.x=(e.clientX-r.left)*remoteWidth/r.width;scrollPending.y=(e.clientY-r.top)*remoteHeight/r.height;void flushScroll();},{passive:false});
 box.append(el('p',{class:'browser-gesture-hint'},t('Use dois dedos para rolar; toque com um dedo para clicar.')));
 const entry=el('form',{class:'browser-toolbar'}),text=el('input',{type:'password',autocomplete:'off',placeholder:t('Texto para o campo selecionado'), 'aria-label':t('Texto para enviar ao navegador')});entry.append(text,iconButton('Digitar','keyboard',async()=>{await act({action:'type',text:text.value});text.value='';await capture();}),iconButton('Enter','enter',async()=>{await act({action:'key',key:'Enter'});await capture();}));entry.onsubmit=async e=>{e.preventDefault();await act({action:'type',text:text.value});text.value='';await capture();};
 controls.append(iconButton('Rolar acima','up',async()=>{await act({action:'scroll',deltaY:-500});await capture();}),iconButton('Rolar abaixo','down',async()=>{await act({action:'scroll',deltaY:500});await capture();}));box.append(browserTabs,controls,browserShell,entry);controlToggle.disabled=true;capture().finally(()=>controlToggle.disabled=false);clearInterval(browserTimer);browserTimer=setInterval(capture,1200);
}
let restoredView={};try{restoredView=JSON.parse(sessionStorage.getItem('equipe-language-view')||'{}');sessionStorage.removeItem('equipe-language-view');}catch{}
const fileLiveRegion=el('span',{class:'sr-only',role:'status'});
function uploadAttachmentXHR(file,{signal,onProgress}){
 return new Promise((resolve,reject)=>{
  if(signal?.aborted){const err=new Error('Envio cancelado.');err.name='AbortError';reject(err);return;}
  const xhr=new XMLHttpRequest();
  xhr.open('POST',API+'/api/uploads?name='+encodeURIComponent(file.name));
  xhr.timeout=180000;
  xhr.withCredentials=bridgeCredentials==='include';
  if(device&&!remoteMode)xhr.setRequestHeader('Authorization','Bearer '+device);
  const onAbort=()=>xhr.abort();
  signal?.addEventListener('abort',onAbort,{once:true});
  const cleanup=()=>signal?.removeEventListener('abort',onAbort);
  xhr.upload.onprogress=e=>{if(e.lengthComputable&&e.total>0)onProgress((e.loaded/e.total)*100);};
  xhr.onload=()=>{
   cleanup();
   let payload={};try{payload=JSON.parse(xhr.responseText||'{}');}catch{}
   if(xhr.status>=200&&xhr.status<300)resolve(payload);
   else reject(Error(payload.error||`Erro ${xhr.status} ao enviar anexo.`));
  };
  xhr.onerror=()=>{cleanup();reject(Error('Falha de rede ao enviar anexo.'));};
  xhr.ontimeout=()=>{cleanup();reject(Error('Tempo esgotado ao enviar anexo.'));};
  xhr.onabort=()=>{cleanup();const err=new Error('Envio cancelado.');err.name='AbortError';reject(err);};
  xhr.send(file);
 });
}
const attachmentQueue=createAttachmentQueue({
 initialFiles:restoredView.files||{},
 upload:uploadAttachmentXHR,
 onRemoveRemote:async id=>{await fetch(API+'/api/uploads/'+encodeURIComponent(id),{method:'DELETE',headers:device&&!remoteMode?{Authorization:'Bearer '+device}:{},credentials:bridgeCredentials});},
 onChange:()=>renderFiles(),
 onProgress:item=>updateFileProgress(item),
 onAnnouncement:text=>{fileLiveRegion.textContent=text;},
});
const fileInput=el('input',{type:'file',multiple:'',hidden:''});
const fileTray=el('div',{class:'attachment-tray',role:'region','aria-label':t('Anexos da mensagem')});$('#composer').prepend(fileTray,fileLiveRegion);$('#composer').append(fileInput);
const attachButton=button('',()=>fileInput.click(),'icon-button attach-button');attachButton.append(icon('clip'));attachButton.setAttribute('aria-label',t('Anexar'));attachButton.title=t('Anexar');$('.composer-footer').prepend(attachButton);
fileInput.onchange=()=>{void addFiles([...fileInput.files]);fileInput.value='';};
function fileURL(f){return API+'/api/files/'+encodeURIComponent(f.id);}
function attachmentPreview(files){const box=el('div',{class:'attachment-grid'});for(const f of files){const card=el('div',{class:'attachment-card'}),url=fileURL(f);if(f.mime?.startsWith('image/')){const img=el('img',{src:url,alt:f.name,loading:'lazy'});const link=el('a',{href:url,target:'_blank',rel:'noopener'});link.append(img);card.append(link);}else if(f.mime?.startsWith('video/'))card.append(el('video',{src:url,controls:'',preload:'metadata',playsinline:''}));else if(f.mime?.startsWith('audio/'))card.append(el('audio',{src:url,controls:'',preload:'metadata'}));else if(f.mime==='application/pdf'){card.append(button(t('Prévia do PDF'),()=>{const view=el('div');view.append(el('iframe',{src:url,title:f.name,class:'document-preview'}),el('a',{href:url,target:'_blank',rel:'noopener'},t('Abrir documento')));openDialog(f.name,view);}));}else card.append(el('span',{class:'file-symbol'},t('Arquivo')));
card.append(el('a',{href:url,target:'_blank',rel:'noopener',class:'file-name'},f.name),el('small',{},formatFileSize(f.size,locale())));box.append(card);}return box;}
function updateFileProgress(item){
 updateAttachmentProgress(fileTray,item);
}
function renderAttachmentCard(item){
 const card=el('div',{class:`attachment-card attachment-status-${item.status}`,role:'listitem',tabindex:'0','data-item-id':item.itemId,'aria-label':`${item.name} (${formatFileSize(item.size,locale())})`});
 card.addEventListener('keydown',e=>{
  const cards=[...fileTray.querySelectorAll('.attachment-card')];
  const index=cards.indexOf(card);
  if(e.key==='ArrowRight'&&index>=0&&cards[index+1]){e.preventDefault();cards[index+1].focus();}
  else if(e.key==='ArrowLeft'&&index>0&&cards[index-1]){e.preventDefault();cards[index-1].focus();}
  else if(e.key==='Delete'&&e.target===card&&!sending){
   e.preventDefault();
   const current=attachmentQueue.items(selected).find(entry=>entry.itemId===item.itemId);
   if(!current)return;
   if(current.status==='queued'||current.status==='uploading')attachmentQueue.cancel(selected,current.itemId);
   else attachmentQueue.remove(selected,current.itemId);
  }
 });
 if(item.status==='done'&&item.attachment){
  const f=item.attachment,url=fileURL(f);
  if(f.mime?.startsWith('image/')){const img=el('img',{src:url,alt:f.name,loading:'lazy'});const link=el('a',{href:url,target:'_blank',rel:'noopener'});link.append(img);card.append(link);}
  else if(f.mime?.startsWith('video/'))card.append(el('video',{src:url,controls:'',preload:'metadata',playsinline:''}));
  else if(f.mime?.startsWith('audio/'))card.append(el('audio',{src:url,controls:'',preload:'metadata'}));
  else if(f.mime==='application/pdf'){card.append(button(t('Prévia do PDF'),()=>{const view=el('div');view.append(el('iframe',{src:url,title:f.name,class:'document-preview'}),el('a',{href:url,target:'_blank',rel:'noopener'},t('Abrir documento')));openDialog(f.name,view);}));}
  else card.append(el('span',{class:'file-symbol'},t('Arquivo')));
  card.append(el('a',{href:url,target:'_blank',rel:'noopener',class:'file-name'},f.name),el('small',{},formatFileSize(f.size,locale())));
  const removeBtn=button(t('Remover'),()=>attachmentQueue.remove(selected,item.itemId),'secondary');
  removeBtn.disabled=sending;
  card.append(removeBtn);
 }else{
  card.append(el('span',{class:'file-name'},item.name),el('small',{},formatFileSize(item.size,locale())));
  if(item.status==='queued'||item.status==='uploading'){
   const progress=el('progress',{max:'100',value:String(item.progress),'data-progress-bar':'','aria-label':t('Progresso do envio')});
   card.append(progress,el('small',{'data-progress-label':''},item.status==='queued'?t('Na fila…'):`${item.progress}%`));
   const cancelBtn=button(t('Cancelar'),()=>attachmentQueue.cancel(selected,item.itemId),'secondary');
   cancelBtn.disabled=sending;
   card.append(cancelBtn);
  }else if(item.status==='error'){
   card.append(el('p',{class:'attachment-error',role:'alert'},t(item.error||'Falha ao enviar anexo.')));
   const actions=el('div',{class:'attachment-actions'});
   const retryBtn=button(t('Tentar novamente'),()=>{
    if(!attachmentQueue.retry(selected,item.itemId)&&attachmentQueue.items(selected).filter(entry=>entry.status!=='error').length>=MAX_ATTACHMENTS){
     toast(t('Use até 10 anexos por mensagem.'));
    }
   },'secondary');
   const removeBtn=button(t('Remover'),()=>attachmentQueue.remove(selected,item.itemId),'secondary');
   retryBtn.disabled=sending;removeBtn.disabled=sending;
   actions.append(retryBtn,removeBtn);
   card.append(actions);
  }
 }
 return card;
}
function renderFiles(){
 const items=attachmentQueue.items(selected);
 syncAttachmentTray(fileTray,items,{
  createGrid:()=>el('div',{class:'attachment-grid',role:'list'}),
  createCard:renderAttachmentCard,
  getRenderKey:item=>`${item.status==='queued'||item.status==='uploading'?'pending':item.status}:${item.attachment?.id||''}:${item.error||''}:${sending?'1':'0'}`,
  updateCard:(card,item)=>{
   card.className=`attachment-card attachment-status-${item.status}`;
   if(item.status==='queued'||item.status==='uploading'){
    const bar=card.querySelector('[data-progress-bar]');
    const label=card.querySelector('[data-progress-label]');
    if(bar){bar.value=item.progress;bar.setAttribute('value',String(item.progress));}
    if(label)label.textContent=item.status==='queued'?t('Na fila…'):`${item.progress}%`;
   }
  },
 });
}
async function addFiles(files){
 const {rejected}=attachmentQueue.enqueue(selected,files);
 for(const item of rejected)toast(item.message);
}
$('#prompt').addEventListener('paste',e=>{const files=[...(e.clipboardData?.files||[])];if(files.length){e.preventDefault();void addFiles(files);}});
$('#chat').addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files')){e.preventDefault();$('#composer').classList.add('dragging');}});
$('#chat').addEventListener('dragleave',()=>$('#composer').classList.remove('dragging'));
$('#chat').addEventListener('drop',e=>{e.preventDefault();$('#composer').classList.remove('dragging');void addFiles([...e.dataTransfer.files]);});
const mentions=el('div',{id:'mentions',role:'listbox',class:'mention-menu',hidden:''});$('#composer').prepend(mentions);$('#prompt').setAttribute('aria-controls','mentions');$('#prompt').setAttribute('aria-autocomplete','list');let mentionItems=[],mentionIndex=0,mentionStart=0;
function mentionMenu(){const p=$('#prompt'),before=p.value.slice(0,p.selectionStart),match=/(?:^|\s)@([^@\n]{0,80})$/.exec(before);if(!match){mentions.hidden=true;return;}mentionStart=before.lastIndexOf('@');const pool=channel()?state.agents.filter(a=>channel().members.includes(a.id)):state.agents;mentionItems=pool.filter(a=>a.name.toLocaleLowerCase().includes(match[1].toLocaleLowerCase())).slice(0,8);mentionIndex=0;drawMentions();}
function drawMentions(){mentions.replaceChildren();mentions.hidden=!mentionItems.length;$('#prompt').setAttribute('aria-expanded',String(!mentions.hidden));mentionItems.forEach((a,i)=>{const b=button(a.name,()=>insertMention(a),'mention-option');b.id='mention-'+i;b.setAttribute('role','option');b.setAttribute('aria-selected',String(i===mentionIndex));b.onmousedown=e=>e.preventDefault();mentions.append(b);});if(mentionItems.length)$('#prompt').setAttribute('aria-activedescendant','mention-'+mentionIndex);}
function insertMention(a){const p=$('#prompt'),end=p.selectionStart;p.setRangeText('@'+a.name+' ',mentionStart,end,'end');mentions.hidden=true;mentionItems=[];p.removeAttribute('aria-activedescendant');p.focus();saveDraft();resizePrompt();}
function mentionKey(e){if(mentions.hidden)return false;if(e.key==='Escape'){mentions.hidden=true;return true;}if(['ArrowDown','ArrowUp'].includes(e.key)){e.preventDefault();mentionIndex=(mentionIndex+(e.key==='ArrowDown'?1:-1)+mentionItems.length)%mentionItems.length;drawMentions();return true;}if(['Enter','Tab'].includes(e.key)){e.preventDefault();insertMention(mentionItems[mentionIndex]);return true;}return false;}
function field(box,label,value='',multiline=false){const id='field-'+crypto.randomUUID(),input=el(multiline?'textarea':'input',{id,...(multiline?{rows:'7'}:{})});input.value=value;box.append(el('label',{for:id},label),input);return input;}
function choices(box,items,selectedIds=[]){const wrap=el('div',{class:'checkbox-list'}),inputs=[];for(const item of items){const label=el('label'),input=el('input',{type:'checkbox',value:item.id});input.checked=selectedIds.includes(item.id);label.append(input,document.createTextNode(item.name));wrap.append(label);inputs.push(input);}box.append(wrap);return ()=>inputs.filter(i=>i.checked).map(i=>i.value);}
function editAgent(a){const box=el('div'),name=field(box,t('Nome'),a?.name),description=field(box,t('Papel e instruções'),a?.description,true);box.append(el('h3',{},t('Skills do agente')));const skills=choices(box,state.skills,a?.skills);const browser=el('input',{type:'checkbox'});browser.checked=a?.browser===true;const label=el('label');label.append(browser,document.createTextNode(t(' Usa navegador (execução exclusiva)')));box.append(label,button(t('Salvar agente'),async()=>{const result=await api('agents',{id:a?.id,name:name.value,description:description.value,skills:skills(),browser:browser.checked});$('#dialog').close();await refresh();selectAgent(result.id);toast('Agente salvo.');},'primary'));if(a?.id)box.append(button(t('Excluir agente'),()=>confirmDelete('agent',a),'danger'));openDialog(a?t('Editar agente'):t('Novo agente'),box);}
function editChannel(c){const box=el('div'),name=field(box,t('Nome do canal'),c?.name),description=field(box,t('Objetivo'),c?.description);box.append(el('p',{},t('Sem menções, todos os participantes respondem. Use @ para chamar apenas agentes específicos.')),el('h3',{},t('Participantes')));const members=choices(box,state.agents,c?.members);box.append(button(t('Salvar canal'),async()=>{const result=await api('channels',{id:c?.id,name:name.value,description:description.value,members:members()});$('#dialog').close();await refresh();selectAgent('channel:'+result.id);},'primary'));openDialog(c?t('Editar canal'):t('Novo canal'),box);}
function editSkill(s){if(s?.native||s?.canEdit===false){toast(t('As instruções de skills nativas são gerenciadas pelo sistema.'));return;}const box=el('div'),name=field(box,t('Nome'),s?.name),category=field(box,t('Categoria'),s?.category==='Geral'?'':(s?.category||'')),description=field(box,t('Descrição'),s?.description),instructions=field(box,t('Instruções completas (Markdown)'),s?.instructions,true),error=el('p',{class:'skill-error',role:'alert'});category.placeholder=t('Ex.: Operações, Código, Pesquisa');instructions.classList.add('skill-editor');box.append(error,button(t('Salvar skill'),async()=>{error.textContent='';try{const saved=await api('skills',{id:s?.id,name:name.value,category:category.value,description:description.value,instructions:instructions.value});skillPreviewLoader.invalidate(s?.id||saved?.id);$('#dialog').close();panelKey='';await refresh();toast('Skill salva. Associe-a ao agente em Editar agente.');}catch(e){error.textContent=t(e.message||'Não foi possível salvar a skill.');}},'primary'));if(s?.id)box.append(button(t('Excluir skill'),()=>confirmDelete('skill',s),'danger'));openDialog(s?t('Editar skill'):t('Nova skill'),box);}
const creation=el('div',{class:'creation-control'});
const createTrigger=button('',()=>toggleCreation(createMenu.hidden),'icon-button');
createTrigger.append(icon('plus'));createTrigger.setAttribute('aria-label',t('Adicionar agente ou canal'));createTrigger.title=t('Adicionar agente ou canal');createTrigger.setAttribute('aria-haspopup','menu');createTrigger.setAttribute('aria-expanded','false');createTrigger.setAttribute('aria-controls','create-menu');
const createMenu=el('div',{id:'create-menu',class:'create-menu',role:'menu',hidden:'','aria-label':t('Adicionar agente ou canal')});
for(const [label,action,glyph] of [['Criar agente',()=>editAgent(),'spark'],['Criar canal',()=>editChannel(),'chat']]){const item=button('',()=>{toggleCreation(false);if(menuOpen){setMenu(false);$('#open-menu').focus();}else createTrigger.focus();action();},'create-menu-item');item.setAttribute('role','menuitem');item.append(icon(glyph),el('span',{},t(label)));createMenu.append(item);}
function toggleCreation(open){createMenu.hidden=!open;createTrigger.setAttribute('aria-expanded',String(open));if(open)createMenu.firstElementChild.focus();}
creation.append(createTrigger,createMenu);$('.team-heading-actions').append(creation);
creation.addEventListener('keydown',e=>{if(e.key==='Escape'&&!createMenu.hidden){e.preventDefault();e.stopPropagation();toggleCreation(false);createTrigger.focus();}else if(['ArrowDown','ArrowUp','Home','End'].includes(e.key)){e.preventDefault();const items=[...createMenu.children],index=items.indexOf(document.activeElement);toggleCreation(true);items[e.key==='Home'?0:e.key==='End'?items.length-1:(index+(e.key==='ArrowUp'?-1:1)+items.length)%items.length].focus();}});
document.addEventListener('pointerdown',e=>{if(!creation.contains(e.target))toggleCreation(false);});
document.addEventListener('focusin',e=>{if(!creation.contains(e.target))toggleCreation(false);});
$('#edit-profile').onclick=()=>channel()?editChannel(channel()):editAgent(branch()?state.agents.find(a=>a.id===branch().agentId):agent());

if(hash.has('conversation'))requestedConversation=hash.get('conversation');;
const feedbackUI=setupFeedback({api,el,button,iconButton,openDialog,toast,refresh,getState:()=>state});
globalThis.CODEXBOT_BOOT?.attach();
translateStatic();renderFiles();resizePrompt();
render();refresh().then(()=>{if(restoredView.tab)setTab(restoredView.tab);if(restoredView.scroll!==undefined)$('#messages').scrollTop=restoredView.scroll;});setInterval(()=>{if(!document.hidden)void refresh();},2000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void refresh();});window.addEventListener('online',()=>{globalThis.CODEXBOT_BOOT?.loading();void refresh();});window.addEventListener('codebox-retry',()=>void refresh());

const avatarObserver=new IntersectionObserver(entries=>{for(const e of entries)e.target.classList.toggle('in-view',e.isIntersecting);});for(const node of [$('#header-avatar'),$('#profile-avatar')])avatarObserver.observe(node);document.addEventListener('visibilitychange',()=>document.documentElement.classList.toggle('page-hidden',document.hidden));

if(globalThis.CODEXBOT_CONFIG?.displayName){$('#owner-name').textContent=globalThis.CODEXBOT_CONFIG.displayName;$('#owner-avatar').textContent=initials(globalThis.CODEXBOT_CONFIG.displayName);}

setupVoice({api,el,button,openDialog,toast,target:()=>selected,accept:(id,text)=>{const previous=(id===selected?$('#prompt').value:draftStore.get(id))||'';const nextDraft=previous+(previous?'\n':'')+text;draftStore.set(id,nextDraft);if(id===selected){$('#prompt').value=nextDraft;$('#prompt').dispatchEvent(new Event('input'));}},upload:async(blob,lang)=>{const r=await fetch(API+'/api/voice/transcribe?lang='+encodeURIComponent(lang),{method:'POST',headers:device&&!remoteMode?{Authorization:'Bearer '+device}:{},body:blob,credentials:bridgeCredentials,signal:AbortSignal.timeout(190000)});const result=await r.json();if(!r.ok)throw Error(result.error);return result;}});

if(local&&new URLSearchParams(location.search).get('setup')==='public')connectionDialog();
