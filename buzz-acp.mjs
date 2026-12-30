// ACP stdio adapter for Buzz. Inference stays in the existing ChatGPT-backed executor.
import fs from 'node:fs';import path from 'node:path';import {fileURLToPath} from 'node:url';import readline from 'node:readline';import {randomUUID} from 'node:crypto';import {spawn} from 'node:child_process';

const DEFAULT_LIMITS={
 maxSessions:100,
 maxLineBytes:1024*1024,
 requestTimeoutMs:65000,
 pollIntervalMs:1000,
 maxPollMs:30*60*1000,
 publishTimeoutMs:30000,
 killGraceMs:2000,
 maxStderrBytes:8192
};

function isPlainObject(v){return v!==null&&typeof v==='object'&&!Array.isArray(v);}

export function parseRoute(text){
 if(typeof text!=='string')return null;
 const sections=[...text.matchAll(/^<context>\n([\s\S]*?)\n<\/context>/gm)];
 if(sections.length!==1)return null;
 const ctx=sections[0][1],line=ctx.match(/^Channel: (.+)$/m)?.[1],uuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
 const channel=line?.match(new RegExp('(?:^|\\(#)('+uuid+')(?:\\))?$','i'))?.[1];
 if(!channel)return null;
 const reply=ctx.match(/--reply-to ([a-f0-9]{64})\b/i)?.[1];
 return {channel,reply};
}

export function createBuzzAcp({
 agentId='general-manager',
 base=process.env.EQUIPE_A2A_URL||'http://127.0.0.1:4320',
 tokenFile=process.env.EQUIPE_A2A_TOKEN_FILE||path.join(path.dirname(fileURLToPath(import.meta.url)),'.runtime/buzz-token'),
 env=process.env,
 output=x=>process.stdout.write(JSON.stringify(x)+'\n'),
 fetchImpl=globalThis.fetch,
 spawnImpl=spawn,
 readToken=()=>fs.readFileSync(tokenFile,'utf8').trim(),
 limits={}
}={}){
 const cfg={...DEFAULT_LIMITS,...limits};
 const sessions=new Map();

 async function call(method,params){
  const token=readToken();
  const response=await fetchImpl(base+'/a2a/'+encodeURIComponent(agentId),{
   method:'POST',
   headers:{Authorization:'Bearer '+token,'Content-Type':'application/json','A2A-Version':'1.0'},
   body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method,params}),
   signal:AbortSignal.timeout(cfg.requestTimeoutMs)
  });
  const raw=await response.text();
  let value;
  try{value=JSON.parse(raw);}catch{throw Error('Resposta inválida do executor.');}
  if(!response.ok||!isPlainObject(value)||value.error)throw Error(value?.error?.message||value?.error||'Executor indisponível.');
  return value.result;
 }

 async function publish(destination,text){
  if(!destination||!env.BUZZ_RELAY_URL||!env.BUZZ_PRIVATE_KEY)return;
  const cli=env.EQUIPE_BUZZ_CLI||'/Applications/Buzz.app/Contents/MacOS/buzz';
  const args=['messages','send','--channel',destination.channel,...(destination.reply?['--reply-to',destination.reply]:[]),'--content','-'];
  await new Promise((resolve,reject)=>{
   const child=spawnImpl(cli,args,{env,stdio:['pipe','ignore','pipe']});
   let error='',settled=false,killTimer=null;
   const finish=err=>{
    if(settled)return;
    settled=true;
    clearTimeout(timer);
    if(err)reject(err);else resolve();
   };
   const clearKill=()=>{if(killTimer){clearTimeout(killTimer);killTimer=null;}};
   const timer=setTimeout(()=>{
    try{child.kill('SIGTERM');}catch{}
    killTimer=setTimeout(()=>{try{child.kill('SIGKILL');}catch{}},cfg.killGraceMs);
    killTimer.unref?.();
    finish(Error('Tempo limite ao publicar a resposta no Buzz.'));
   },cfg.publishTimeoutMs);
   child.stdin?.on?.('error',()=>{});
   child.stderr?.on('data',c=>{if(error.length<cfg.maxStderrBytes)error+=String(c).slice(0,cfg.maxStderrBytes-error.length);});
   child.on('error',err=>{clearKill();finish(err);});
   child.on('exit',code=>{clearKill();finish(code===0?null:Error('Não foi possível publicar a resposta no Buzz.'));});
   child.stdin?.end(text);
  });
 }

 function touchSession(sessionId,s){
  sessions.delete(sessionId);
  sessions.set(sessionId,s);
 }

 function evictIdleSessionIfNeeded(){
  if(sessions.size<cfg.maxSessions)return;
  for(const [id,s] of sessions.entries()){
   if(!s.busy){sessions.delete(id);return;}
  }
  throw Error('Limite de sessões simultâneas atingido.');
 }

 async function handle(req){
  if(!isPlainObject(req)||typeof req.method!=='string')throw Error('Requisição ACP inválida.');
  if(req.params!==undefined&&req.params!==null&&!isPlainObject(req.params))throw Error('Parâmetros ACP inválidos.');
  const p=req.params||{};
  if(req.method==='initialize')return {protocolVersion:1,agentInfo:{name:'codexbot',title:'Equipe · ChatGPT no Mac',version:'2.0.0'},agentCapabilities:{loadSession:false,promptCapabilities:{image:false,embeddedContext:false}},authMethods:[]};
  if(req.method==='session/new'){
   evictIdleSessionIfNeeded();
   const sessionId=randomUUID();
   sessions.set(sessionId,{busy:false,cancelled:false});
   return {sessionId};
  }
  if(typeof p.sessionId!=='string'||!sessions.has(p.sessionId))throw Error('Sessão desconhecida.');
  const s=sessions.get(p.sessionId);
  touchSession(p.sessionId,s);
  if(req.method==='session/cancel'){
   s.cancelled=true;
   if(s.taskId){
    try{await call('CancelTask',{id:s.taskId});}catch{}
   }
   return {};
  }
  if(req.method!=='session/prompt')throw Error('Método ACP não suportado.');
  if(s.busy)throw Error('Sessão ocupada.');
  if(!Array.isArray(p.prompt))throw Error('Envie uma mensagem de texto.');
  s.busy=true;s.cancelled=false;
  try{
   const text=p.prompt.filter(x=>isPlainObject(x)&&x.type==='text'&&typeof x.text==='string').map(x=>x.text).join('\n');
   if(!text.trim())throw Error('Envie uma mensagem de texto.');
   const destination=parseRoute(text);
   const r=await call('SendMessage',{message:{messageId:randomUUID(),role:'ROLE_USER',...(s.contextId?{contextId:s.contextId}:{}),parts:[{text:text.slice(0,31500)+'\n\nResponda no resultado desta tarefa. A ponte cuida de devolver a resposta ao cliente; não use comandos externos para publicar a resposta.'}]},configuration:{returnImmediately:true}});
   let task=r?.task;
   if(!isPlainObject(task)||typeof task.id!=='string'||!isPlainObject(task.status))throw Error('Resposta de tarefa inválida do executor.');
   s.taskId=task.id;s.contextId=task.contextId;
   const deadline=Date.now()+cfg.maxPollMs;
   let timedOut=false;
   while(['TASK_STATE_SUBMITTED','TASK_STATE_WORKING'].includes(task.status?.state)&&!s.cancelled){
    if(Date.now()>=deadline){
     timedOut=true;
     break;
    }
    await new Promise(r=>setTimeout(r,Math.min(cfg.pollIntervalMs,Math.max(1,deadline-Date.now()))));
    if(s.cancelled)break;
    task=await call('GetTask',{id:s.taskId});
    if(!isPlainObject(task)||!isPlainObject(task.status))throw Error('Estado de tarefa inválido do executor.');
   }
   if(timedOut){
    const pendingMsg=`A tarefa ${s.taskId} continua em execução no executor.`;
    output({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:pendingMsg}}}});
    if(!s.cancelled)await publish(destination,pendingMsg);
    return {stopReason:'end_turn'};
   }
   const answer=task.artifacts?.flatMap(a=>Array.isArray(a?.parts)?a.parts.map(pt=>pt?.text||''):[]).join('\n\n')||task.status?.message?.parts?.map(pt=>pt?.text||'').join('\n')||'Tarefa encerrada.';
   output({jsonrpc:'2.0',method:'session/update',params:{sessionId:p.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:answer}}}});
   if(!s.cancelled)await publish(destination,answer);
   return {stopReason:s.cancelled?'cancelled':'end_turn'};
  }finally{s.busy=false;}
 }

 async function handleLine(line){
  if(Buffer.byteLength(line,'utf8')>cfg.maxLineBytes){
   output({jsonrpc:'2.0',id:null,error:{code:-32600,message:'Linha JSON-RPC excede o limite permitido.'}});
   return;
  }
  let req;
  try{
   req=JSON.parse(line);
   const result=await handle(req);
   if(isPlainObject(req)&&req.id!==undefined)output({jsonrpc:'2.0',id:req.id,result});
  }catch(e){
   if(isPlainObject(req)&&req.id!==undefined)output({jsonrpc:'2.0',id:req.id,error:{code:-32603,message:e.message}});
  }
 }

 return {handle,handleLine,sessions,parseRoute};
}

let isMain=false;
try{
 isMain=Boolean(process.argv[1])&&fs.realpathSync(process.argv[1])===fs.realpathSync(fileURLToPath(import.meta.url));
}catch{isMain=false;}
if(isMain){
 const acp=createBuzzAcp({agentId:process.argv[2]||'general-manager'});
 readline.createInterface({input:process.stdin}).on('line',line=>{void acp.handleLine(line);});
}
