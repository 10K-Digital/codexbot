import {randomUUID,createHash} from 'node:crypto';
const active=['queued','running','waiting'];
const DEFAULT_LIMITS={
 maxWaitMs:5*60*1000,
 maxStreamMs:30*60*1000,
 waitPollMs:250,
 streamPollMs:500,
 keepaliveMs:15000,
 maxConcurrentStreams:64,
 maxStreamsPerPrincipal:16,
 maxCompletedTasks:0,
 completedTaskTtlMs:0,
 maxArtifactChars:256*1024
};
function isPlainObject(v){return v!==null&&typeof v==='object'&&!Array.isArray(v);}
function isClosed(res){return Boolean(res?.destroyed||res?.writableEnded);}
function sleepUntil(ms,signal){
 if(signal?.aborted)return Promise.resolve();
 return new Promise(resolve=>{
  const onAbort=()=>{clearTimeout(timer);resolve();};
  const timer=setTimeout(()=>{signal?.removeEventListener('abort',onAbort);resolve();},ms);
  signal?.addEventListener('abort',onAbort,{once:true});
 });
}
function attachCloseController(res){
 const controller=new AbortController();
 const onClose=()=>controller.abort();
 if(isClosed(res))controller.abort();
 else if(typeof res?.once==='function')res.once('close',onClose);
 return {
  signal:controller.signal,
  cleanup:()=>{if(typeof res?.off==='function')res.off('close',onClose);else if(typeof res?.removeListener==='function')res.removeListener('close',onClose);}
 };
}
export class A2AError extends Error{constructor(code,message){super(message);this.code=code;}}
const invalid=m=>{throw new A2AError(-32602,m);};
export function a2aRoute(pathname){
 if(pathname==='/.well-known/agent-card.json')return {agentId:'general-manager',card:true,legacy:false};
 if(pathname==='/a2a'||pathname==='/a2a/')return {catalog:true};
 const m=/^\/a2a\/(legacy\/)?([a-z0-9-]+)(\/\.well-known\/agent(?:-card)?\.json)?\/?$/.exec(pathname);
 return m?{agentId:m[2],legacy:!!m[1],card:!!m[3]}:null;
}
export function createA2A({catalog,state,enqueue,persist,cancel,answerInput,pendingFor,attachments,baseUrl,limits={}}){
 const cfg={...DEFAULT_LIMITS,...limits};
 let activeStreams=0;
 const streamsByPrincipal=new Map();
 const prunedContexts=new Set();
 const prunedMessages=new Map();
 function card(agentId,legacy=false){const a=catalog.agents.find(a=>a.id===agentId);if(!a)throw new A2AError(-32602,'Agente desconhecido.');const url=`${baseUrl}/a2a/${legacy?'legacy/':''}${a.id}`;
  const result={name:a.name,description:a.description,version:'2.0.0',capabilities:{streaming:true,pushNotifications:false},defaultInputModes:['text/plain','image/png','image/jpeg','application/pdf','application/octet-stream'],defaultOutputModes:['text/plain'],skills:[{id:a.id,name:a.name,description:a.description,tags:['equipe',a.id]}],iconUrl:baseUrl+'/icon.svg'};
  if(legacy)return {...result,protocolVersion:'0.3.0',url,preferredTransport:'JSONRPC',securitySchemes:{clientToken:{type:'http',scheme:'bearer'}},security:[{clientToken:[]}]};
  return {...result,supportedInterfaces:[{url,protocolBinding:'JSONRPC',protocolVersion:'1.0'}],securitySchemes:{clientToken:{httpAuthSecurityScheme:{scheme:'Bearer',description:'Token A2A emitido no Mac; transporte privado pela Tailnet.'}}},securityRequirements:[{schemes:{clientToken:{list:[]}}}]};
 }
 function visible(job,agentId,principal){return job.agentId===agentId&&job.a2a?.principal===principal.id;}
 function lookup(id,agentId,principal){
  if(typeof id!=='string'||!id.trim()||id.length>200)invalid('id da tarefa inválido.');
  const job=state.jobs.find(j=>j.id===id&&visible(j,agentId,principal));
  if(!job)throw new A2AError(-32001,'Tarefa não encontrada.');
  return job;
 }
 function status(job){return ({queued:'submitted',running:'working',waiting:pendingFor(job).some(p=>p.method!=='item/tool/requestUserInput')?'auth-required':'input-required',completed:'completed',failed:'failed',interrupted:'canceled'})[job.status]||'unknown';}
 function taskState(job,legacy=false){const st=status(job);return legacy?st:'TASK_STATE_'+st.replaceAll('-','_').toUpperCase();}
 function jobTimestampMs(job){const ms=Date.parse(job.finishedAt||job.startedAt||job.createdAt||'');return Number.isFinite(ms)?ms:0;}
 function pruneCompletedTasks(now=Date.now()){
  if(cfg.completedTaskTtlMs<=0&&cfg.maxCompletedTasks<=0)return 0;
  const byPrincipal=new Map();
  for(const j of state.jobs){
   if(!j.a2a||active.includes(j.status))continue;
   const pid=j.a2a.principal||'';
   let list=byPrincipal.get(pid);
   if(!list){list=[];byPrincipal.set(pid,list);}
   list.push(j);
  }
  const expiredIds=new Set();
  for(const list of byPrincipal.values()){
   const kept=[];
   for(const j of list){
    const ts=jobTimestampMs(j);
    if(cfg.completedTaskTtlMs>0&&ts>0&&now-ts>cfg.completedTaskTtlMs)expiredIds.add(j.id);
    else kept.push(j);
   }
   if(cfg.maxCompletedTasks>0&&kept.length>cfg.maxCompletedTasks){
    kept.sort((a,b)=>jobTimestampMs(a)-jobTimestampMs(b));
    const overflow=kept.length-cfg.maxCompletedTasks;
    for(let i=0;i<overflow;i++)expiredIds.add(kept[i].id);
   }
  }
  if(!expiredIds.size)return 0;
  for(const j of state.jobs){
   if(!expiredIds.has(j.id)||!j.a2a)continue;
   const scope=j.a2a.principal+':'+j.agentId;
   if(j.a2a.contextId)prunedContexts.add(scope+':'+j.a2a.contextId);
   if(j.a2a.messageId)prunedMessages.set(scope+':'+j.a2a.messageId,j.a2a.fingerprint||'');
  }
  state.jobs=state.jobs.filter(j=>!expiredIds.has(j.id));
  if(Array.isArray(state.messages))state.messages=state.messages.filter(m=>!expiredIds.has(m.jobId));
  if(typeof persist==='function')persist();
  return expiredIds.size;
 }
 function task(job,legacy=false,historyLength){
  if(historyLength!==undefined&&historyLength!==null&&(!Number.isInteger(historyLength)||historyLength<0))invalid('historyLength deve ser um inteiro não negativo.');
  const contextId=job.a2a.contextId,stateLabel=taskState(job,legacy);
  const msg=(role,text,id)=>({...(legacy?{kind:'message'}:{}),role:legacy?role:role==='user'?'ROLE_USER':'ROLE_AGENT',messageId:id,contextId,taskId:job.id,parts:[{...(legacy?{kind:'text'}:{}),text}]});
  const history=[],assistantTexts=[];
  for(const m of state.messages){
   if(m.jobId!==job.id)continue;
   if(m.role==='user'||m.role==='assistant'){
    if(historyLength!==0)history.push(msg(m.role==='user'?'user':'agent',m.text,m.id));
    if(m.role==='assistant'&&!m.streaming)assistantTexts.push(m.text);
   }
  }
  let text=assistantTexts.join('\n\n');
  if(cfg.maxArtifactChars>0&&text.length>cfg.maxArtifactChars)text=text.slice(0,cfg.maxArtifactChars)+'\n…[truncado]';
  const result={...(legacy?{kind:'task'}:{}),id:job.id,contextId,status:{state:stateLabel,timestamp:job.finishedAt||job.startedAt||job.createdAt}};
  if(historyLength!==0&&history.length)result.history=history.slice(-Math.min(historyLength??100,100));
  if(text)result.artifacts=[{artifactId:job.id+'-response',name:'Resposta',parts:[{...(legacy?{kind:'text'}:{}),text}]}];
  if(job.status==='waiting'){const requests=pendingFor(job);const input=requests.filter(r=>r.method==='item/tool/requestUserInput').flatMap(r=>(r.params.questions||[]).map(q=>q.question)).join('\n');result.status.message=msg('agent',input||`Esta ação precisa da sua aprovação no painel privado: ${baseUrl}/`,'status-'+job.id);}
  else if(job.error&&['failed','interrupted'].includes(job.status))result.status.message=msg('agent',job.error,'status-'+job.id);
  return result;
 }
 const sendLocks=new Map();
 async function sendMessage(params,agentId,principal,legacy){const key=principal.id+':'+agentId;const previous=sendLocks.get(key)||Promise.resolve();const current=previous.catch(()=>{}).then(()=>sendMessageUnlocked(params,agentId,principal,legacy));sendLocks.set(key,current);try{return await current;}finally{if(sendLocks.get(key)===current)sendLocks.delete(key);}}
 async function sendMessageUnlocked(params,agentId,principal,legacy){
  const m=params.message;if(!isPlainObject(m)||typeof m.messageId!=='string'||!m.messageId.trim()||m.messageId.length>200)invalid('message.messageId é obrigatório.');
  if(m.role!==(legacy?'user':'ROLE_USER')||!Array.isArray(m.parts)||!m.parts.length||m.parts.length>16)invalid('Mensagem de usuário com 1–16 partes é obrigatória.');
  if(params.tenant!==undefined&&params.tenant!==null)invalid('Este endpoint não utiliza tenant.');
  if(params.configuration!==undefined&&params.configuration!==null&&!isPlainObject(params.configuration))invalid('configuration deve ser um objeto.');
  const config=params.configuration||{};if(config.historyLength!==undefined&&config.historyLength!==null&&(!Number.isInteger(config.historyLength)||config.historyLength<0))invalid('historyLength inválido.');if(config.pushNotificationConfig||config.taskPushNotificationConfig)throw new A2AError(-32003,'Push notifications não são suportadas.');
  if(config.acceptedOutputModes!==undefined&&config.acceptedOutputModes!==null){if(!Array.isArray(config.acceptedOutputModes))invalid('acceptedOutputModes deve ser uma lista.');if(config.acceptedOutputModes.length&&!config.acceptedOutputModes.includes('text/plain'))throw new A2AError(-32005,'A saída suportada é text/plain.');}
  const fingerprint=createHash('sha256').update(JSON.stringify(m)).digest('hex');
  const scopeKey=principal.id+':'+agentId;
  const existing=state.jobs.find(j=>visible(j,agentId,principal)&&j.a2a.messageId===m.messageId);
  if(existing){if(existing.a2a.fingerprint!==fingerprint)invalid('messageId já usado com outro conteúdo.');return existing;}
  const prunedFp=prunedMessages.get(scopeKey+':'+m.messageId);
  if(prunedFp!==undefined){if(prunedFp!==fingerprint)invalid('messageId já usado com outro conteúdo.');throw new A2AError(-32001,'Tarefa já arquivada pela política de retenção.');}
  const hasTaskId=m.taskId!==undefined&&m.taskId!==null&&m.taskId!=='';
  const hasContextId=m.contextId!==undefined&&m.contextId!==null&&m.contextId!=='';
  if(hasTaskId){
   const current=lookup(m.taskId,agentId,principal);
   if(hasContextId&&(typeof m.contextId!=='string'||m.contextId!==current.a2a.contextId))invalid('contextId não corresponde à tarefa.');
   if(status(current)!=='input-required')throw new A2AError(-32004,'A tarefa não aceita novas mensagens. Aprovações são realizadas no painel.');
   const replyParts=[];
   for(const p of m.parts){
    if(!isPlainObject(p)||typeof p.text!=='string')throw new A2AError(-32005,'Respostas de entrada aceitam apenas partes de texto.');
    replyParts.push(p.text);
   }
   const text=replyParts.join('\n');
   if(text.length>32000)invalid('Texto acima de 32000 caracteres.');
   await answerInput(current,text);return current;
  }
  const contextId=hasContextId?m.contextId:randomUUID();
  if(typeof contextId!=='string'||!contextId.trim()||contextId.length>200)invalid('contextId inválido.');
  if(hasContextId&&!state.jobs.some(j=>visible(j,agentId,principal)&&j.a2a.contextId===contextId)&&!prunedContexts.has(scopeKey+':'+contextId))invalid('Contexto desconhecido para este agente/cliente.');
  const text=[],files=[];
  // Validate every part before writing files or enqueueing work. Remote URLs are never fetched.
  for(const p of m.parts){
   if(!isPlainObject(p))throw new A2AError(-32005,'Cada parte da mensagem deve ser um objeto válido.');
   if(typeof p.text==='string'){text.push(p.text);continue;}
   const bytes=legacy?p.kind==='file'&&isPlainObject(p.file)&&p.file.bytes:p.raw;
   const rawName=legacy?p.file?.name:p.filename;
   const name=typeof rawName==='string'&&rawName.trim()?rawName.trim().slice(0,255):'arquivo';
   if(typeof bytes!=='string'||bytes.length>140000000||!/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(bytes))throw new A2AError(-32005,'Use texto ou arquivo base64 (raw em 1.0, file.bytes em 0.3). URLs e dados estruturados não são aceitos.');
   files.push({bytes:Buffer.from(bytes,'base64'),name});
  }
  if(files.length>10||files.reduce((n,f)=>n+f.bytes.length,0)>100*1024*1024)invalid('Use até 10 arquivos, total de 100 MB.');
  if(text.join('\n').length>32000)invalid('Texto acima de 32000 caracteres.');
  pruneCompletedTasks();
  const uploaded=[];for(const f of files)uploaded.push(await attachments.upload([f.bytes],f.name,principal.id));
  return enqueue(agentId,text.join('\n')||'Analise os arquivos anexados.',{from:'user',attachments:uploaded.map(f=>f.id),attachmentOwner:principal.id,a2a:{principal:principal.id,contextId,messageId:m.messageId,fingerprint,agentIds:principal.agentIds}});
 }
 async function wait(job,res){
  const {signal,cleanup}=attachCloseController(res);
  const deadline=Date.now()+cfg.maxWaitMs;
  try{
   while(active.includes(job.status)&&job.status!=='waiting'&&!isClosed(res)&&Date.now()<deadline){
    await sleepUntil(Math.min(cfg.waitPollMs,Math.max(1,deadline-Date.now())),signal);
   }
  }finally{cleanup();}
 }
 function acquireStreamSlot(principal){
  const principalCount=streamsByPrincipal.get(principal.id)||0;
  if(activeStreams>=cfg.maxConcurrentStreams||principalCount>=cfg.maxStreamsPerPrincipal){
   throw new A2AError(-32099,'Limite de streams simultâneos atingido.');
  }
  activeStreams++;
  streamsByPrincipal.set(principal.id,principalCount+1);
  let released=false;
  return ()=>{
   if(released)return;
   released=true;
   activeStreams=Math.max(0,activeStreams-1);
   const nextCount=(streamsByPrincipal.get(principal.id)||1)-1;
   if(nextCount<=0)streamsByPrincipal.delete(principal.id);
   else streamsByPrincipal.set(principal.id,nextCount);
  };
 }
 async function stream(res,id,job,legacy,principal,releaseSlot){
  const release=releaseSlot||acquireStreamSlot(principal);
  const {signal,cleanup}=attachCloseController(res);
  const deadline=Date.now()+cfg.maxStreamMs;
  const safeWrite=chunk=>{
   if(isClosed(res))return false;
   try{res.write(chunk);return true;}catch{return false;}
  };
  try{
   res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive','X-Accel-Buffering':'no'});
   if(typeof res.flushHeaders==='function')res.flushHeaders();
   let last='',lastBeat=Date.now();
   const write=result=>safeWrite('data: '+JSON.stringify({jsonrpc:'2.0',id,result})+'\n\n');
   if(!write(legacy?task(job,true):{task:task(job)}))return;
   while(!isClosed(res)&&Date.now()<deadline){
    const t=task(job,legacy,0),serialized=JSON.stringify(t);
    if(serialized!==last){
     if(t.artifacts){
      for(const artifact of t.artifacts){
       if(!write(legacy?{kind:'artifact-update',taskId:job.id,contextId:t.contextId,artifact,append:false,lastChunk:!active.includes(job.status)}:{artifactUpdate:{taskId:job.id,contextId:t.contextId,artifact,append:false,lastChunk:!active.includes(job.status)}}))return;
      }
     }
     if(!write(legacy?{kind:'status-update',taskId:job.id,contextId:t.contextId,status:t.status,final:!active.includes(job.status)||job.status==='waiting'}:{statusUpdate:{taskId:job.id,contextId:t.contextId,status:t.status}}))return;
     last=serialized;
    }
    if(!active.includes(job.status)||job.status==='waiting')break;
    if(Date.now()-lastBeat>cfg.keepaliveMs){
     if(!safeWrite(': keepalive\n\n'))return;
     lastBeat=Date.now();
    }
    await sleepUntil(Math.min(cfg.streamPollMs,Math.max(1,deadline-Date.now())),signal);
   }
   if(!isClosed(res))res.end();
  }finally{
   cleanup();
   release();
  }
 }
 async function handle(req,res,route,principal,readBody){
  const send=(code,value)=>{if(isClosed(res))return;res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};let id=null;
  try{
   if(route.catalog){if(req.method!=='GET')return send(405,{error:'Use GET'});return send(200,{agents:catalog.agents.filter(a=>principal.agentIds.includes(a.id)).map(a=>({id:a.id,name:a.name,agentCardUrl:`${baseUrl}/a2a/${a.id}/.well-known/agent-card.json`,legacyCardUrl:`${baseUrl}/a2a/legacy/${a.id}/.well-known/agent-card.json`}))});}
   if(!principal.agentIds.includes(route.agentId))return send(403,{error:'Agente fora do escopo desta credencial.'});
   if(route.card){if(req.method!=='GET')return send(405,{error:'Use GET'});return send(200,card(route.agentId,route.legacy));}
   if(req.method!=='POST')return send(405,{error:'Use POST JSON-RPC'});
   const r=await readBody(req,150*1024*1024);id=isPlainObject(r)&&['string','number'].includes(typeof r.id)?r.id:null;if(!isPlainObject(r)||r.jsonrpc!=='2.0'||!['string','number'].includes(typeof r.id)||typeof r.method!=='string')throw new A2AError(-32600,'Requisição JSON-RPC inválida.');
   const expected=route.legacy?'0.3':'1.0';if(req.headers['a2a-version']&&!String(req.headers['a2a-version']).startsWith(expected))throw new A2AError(-32009,'Versão não suportada neste endpoint.');
   if(r.params!==undefined&&r.params!==null&&!isPlainObject(r.params))invalid('params deve ser um objeto.');
   const p=r.params||{};let result,job;const legacy=route.legacy;
   if(['SendMessage','SendStreamingMessage',...(legacy?['message/send','message/stream']:[])].includes(r.method)){
    const isStreaming=['SendStreamingMessage','message/stream'].includes(r.method);
    const releaseSlot=isStreaming?acquireStreamSlot(principal):null;
    try{
     job=await sendMessage(p,route.agentId,principal,legacy);
    }catch(e){
     releaseSlot?.();
     throw e;
    }
    if(isStreaming)return await stream(res,id,job,legacy,principal,releaseSlot);
    if(legacy?p.configuration?.blocking!==false:p.configuration?.returnImmediately!==true)await wait(job,res);
    result=legacy?task(job,true,p.configuration?.historyLength):{task:task(job,false,p.configuration?.historyLength)};
   }else if(['GetTask',...(legacy?['tasks/get']:[])].includes(r.method)){result=task(lookup(p.id,route.agentId,principal),legacy,p.historyLength);}
   else if(['CancelTask',...(legacy?['tasks/cancel']:[])].includes(r.method)){job=lookup(p.id,route.agentId,principal);if(!active.includes(job.status))throw new A2AError(-32002,'Tarefa já encerrada.');await cancel(job);await wait(job,res);result=task(job,legacy,p.historyLength);}
   else if(['SubscribeToTask',...(legacy?['tasks/resubscribe']:[])].includes(r.method)){job=lookup(p.id,route.agentId,principal);if(!active.includes(job.status))throw new A2AError(-32004,'Tarefa já encerrada.');return await stream(res,id,job,legacy,principal);}
   else if(r.method==='ListTasks'){
    if(p.contextId!==undefined&&p.contextId!==null&&(typeof p.contextId!=='string'||p.contextId.length>200))invalid('contextId inválido.');
    if(p.status!==undefined&&p.status!==null&&(typeof p.status!=='string'||p.status.length>64))invalid('status inválido.');
    const hasAfter=p.statusTimestampAfter!==undefined&&p.statusTimestampAfter!==null&&p.statusTimestampAfter!=='';
    const afterMs=hasAfter?Date.parse(p.statusTimestampAfter):null;
    if(hasAfter&&!Number.isFinite(afterMs))invalid('statusTimestampAfter inválido.');
    const size=p.pageSize??50;if(!Number.isInteger(size)||size<1||size>100)invalid('pageSize deve ser 1–100.');
    let offset=0;
    if(p.pageToken!==undefined&&p.pageToken!==null&&p.pageToken!==''){
     if(typeof p.pageToken!=='string'||!/^\d+$/.test(p.pageToken))invalid('pageToken inválido.');
     offset=Number(p.pageToken);
     if(!Number.isSafeInteger(offset)||offset<0)invalid('pageToken inválido.');
    }
    const jobs=state.jobs.filter(j=>visible(j,route.agentId,principal)&&(!p.contextId||j.a2a.contextId===p.contextId)&&(!p.status||taskState(j,false)===p.status)&&(!hasAfter||jobTimestampMs(j)>afterMs)).slice().reverse();
    result={tasks:jobs.slice(offset,offset+size).map(j=>{const t=task(j,legacy,p.historyLength);if(!p.includeArtifacts)delete t.artifacts;return t;}),nextPageToken:offset+size<jobs.length?String(offset+size):'',pageSize:size,totalSize:jobs.length};
   }else if(/PushNotification|pushNotification/.test(r.method))throw new A2AError(-32003,'Push notifications não são suportadas.');
   else throw new A2AError(-32601,'Método não suportado.');
   if(!isClosed(res))send(200,{jsonrpc:'2.0',id,result});
  }catch(e){if(!res.headersSent)send(200,{jsonrpc:'2.0',id,error:{code:e.code||(e instanceof SyntaxError?-32700:-32602),message:e.message}});else if(!isClosed(res))res.end();}
 }
 return {handle,card,task,pruneCompletedTasks};
}
