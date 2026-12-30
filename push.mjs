import {translate,supportedLanguages} from './dist/i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import webpush from 'web-push';
import {writeJsonAtomic,redactSecrets} from './lib.mjs';
const FORBIDDEN_KEYS=new Set(['__proto__','constructor','prototype']);
const MAX_READS=5000;
const MIN_RETRY_MS=15000;
const MAX_RETRY_MS=3600000;
const DEFAULT_SEND_TIMEOUT_MS=10000;
const MAX_SEND_TIMEOUT_MS=60000;
const MAX_FAILURES=1000;
const MAX_AGENT_NAME_LEN=80;
const MAX_CONVERSATION_LEN=160;
function sanitizeId(value,maxLen){
 if(typeof value!=='string')return '';
 return value.replace(/[\u0000-\u001f\u007f]+/g,' ').trim().slice(0,maxLen);
}
function sanitizeText(value,maxLen){
 if(typeof value!=='string')return '';
 return sanitizeId(redactSecrets(value),maxLen);
}
function parseRetryAfterMs(error,currentNow){
 const headers=error&&typeof error==='object'?error.headers:null;
 if(!headers||typeof headers!=='object')return 0;
 const raw=headers['retry-after']??headers['Retry-After'];
 if(raw===undefined||raw===null)return 0;
 const text=String(raw).trim();
 if(!text)return 0;
 if(/^\d+$/.test(text)){
  const seconds=Number(text);
  return Number.isFinite(seconds)?Math.min(MAX_RETRY_MS,Math.max(0,seconds*1000)):0;
 }
 const dateMs=Date.parse(text);
 if(!Number.isFinite(dateMs))return 0;
 return Math.min(MAX_RETRY_MS,Math.max(0,dateMs-currentNow));
}
function withTimeout(promiseFactory,timeoutMs){
 return new Promise((resolve,reject)=>{
  let settled=false;
  const timer=setTimeout(()=>{
   if(settled)return;
   settled=true;
   const err=new Error('Push send timed out');
   err.code='PUSH_TIMEOUT';
   reject(err);
  },timeoutMs);
  if(typeof timer.unref==='function')timer.unref();
  Promise.resolve().then(promiseFactory).then(
   value=>{if(!settled){settled=true;clearTimeout(timer);resolve(value);}},
   err=>{if(!settled){settled=true;clearTimeout(timer);reject(err);}}
  );
 });
}
export function validSubscription(s){
 try{if(!s||typeof s.endpoint!=='string'||typeof s.keys?.p256dh!=='string'||typeof s.keys?.auth!=='string')return false;const u=new URL(s.endpoint);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&(['fcm.googleapis.com','updates.push.services.mozilla.com','push.services.mozilla.com'].includes(u.hostname)||u.hostname.endsWith('.push.apple.com')||u.hostname==='web.push.apple.com')&&u.href.length<4096&&/^[\w-]{87}$/.test(s.keys.p256dh)&&/^[\w-]{22}$/.test(s.keys.auth);}catch{return false;}
}
export function createPush({directory,subject,state,send=webpush.sendNotification.bind(webpush),now=()=>Date.now(),sendTimeoutMs=DEFAULT_SEND_TIMEOUT_MS,onError=null}){
 const effectiveTimeoutMs=Number.isFinite(sendTimeoutMs)&&sendTimeoutMs>0?Math.min(MAX_SEND_TIMEOUT_MS,Math.max(50,Math.floor(sendTimeoutMs))):DEFAULT_SEND_TIMEOUT_MS;
 const file=path.join(directory,'push.json');
 const data=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{vapid:webpush.generateVAPIDKeys(),subscriptions:[],reads:{}};
 const save=()=>writeJsonAtomic(file,data,{spaces:0});save();
 const options={vapidDetails:{subject,publicKey:data.vapid.publicKey,privateKey:data.vapid.privateKey},TTL:3600,timeout:effectiveTimeoutMs};
 function subscribe(subscription){if(!validSubscription(subscription))throw Error('Serviço de notificações não reconhecido.');const clean={endpoint:subscription.endpoint,keys:{p256dh:subscription.keys.p256dh,auth:subscription.keys.auth}};const id=createHash('sha256').update(clean.endpoint).digest('hex');let entry=data.subscriptions.find(s=>s.id===id);if(!entry){if(data.subscriptions.length>=30)throw Error('Limite de dispositivos atingido.');entry={id,subscription:clean,since:now(),sent:[]};data.subscriptions.push(entry);}else entry.subscription=clean;entry.language=supportedLanguages.includes(subscription.language)?subscription.language:'pt';save();return {id};}
 function remove(endpoint){if(typeof endpoint!=='string'||!endpoint)return;const before=data.subscriptions.length;data.subscriptions=data.subscriptions.filter(s=>s.subscription.endpoint!==endpoint);if(data.subscriptions.length!==before)save();}
 function read(conversationId,through){if(typeof conversationId!=='string'||!conversationId||conversationId.length>MAX_CONVERSATION_LEN||FORBIDDEN_KEYS.has(conversationId))throw Error('Conversa inválida.');if(typeof through!=='string')throw Error('Data inválida.');const time=Date.parse(through);if(!Number.isFinite(time)||time>now()+5000)throw Error('Data inválida.');const prev=Object.hasOwn(data.reads,conversationId)?Number(data.reads[conversationId])||0:0;data.reads[conversationId]=Math.max(prev,Math.min(time,now()));const keys=Object.keys(data.reads);if(keys.length>MAX_READS){keys.sort((a,b)=>(Number(data.reads[a])||0)-(Number(data.reads[b])||0));for(const k of keys.slice(0,keys.length-MAX_READS))delete data.reads[k];}save();}
 let busy=false;
 async function tick(approvals,agents){if(busy)return;busy=true;try{
 const events=[],seenEventIds=new Set(),cards=[],approvalJobs=new Set();
 const pushEvent=(ev)=>{
  if(!ev||typeof ev.id!=='string'||!ev.id||seenEventIds.has(ev.id))return;
  seenEventIds.add(ev.id);
  events.push(ev);
 };
 for(const m of state.messages){
  if(!['assistant','agent'].includes(m.role)||m.streaming||m.superseded)continue;
  const job=state.jobs.find(j=>j.id===m.jobId);if(job?.a2a)continue;
  const conversation=m.conversationId||m.agentId;
  if(m.card?.actions?.length&&!m.card.response){cards.push(m);pushEvent({id:m.id,time:Date.parse(m.createdAt)||0,conversation,agentId:m.agentId,type:'task'});continue;}
  if(!m.text||job&&job.status!=='completed')continue;
  const time=Math.max(Date.parse(job?.finishedAt)||0,Date.parse(m.createdAt)||0);
  const readAt=Object.hasOwn(data.reads,conversation)?Number(data.reads[conversation])||0:0;
  if(!time||time<=readAt||now()-time<6000)continue;
  pushEvent({id:m.id,time,conversation,agentId:m.agentId,type:'reply'});
 }
 for(const a of approvals){const job=state.jobs.find(j=>j.id===a.jobId)||state.jobs.find(j=>j.agentId===a.agentId&&j.status==='waiting');if(job?.a2a)continue;if(job)approvalJobs.add(job.id);pushEvent({id:a.id,time:Date.parse(a.createdAt)||0,conversation:job?.conversationId||a.conversationId||a.agentId,agentId:a.agentId,type:'approval'});}
 for(const job of state.jobs){if(job.status!=='waiting'||job.resumeQueued||job.a2a||approvalJobs.has(job.id)||cards.some(m=>m.jobId===job.id))continue;pushEvent({id:'waiting:'+job.id,time:Date.parse(job.startedAt||job.createdAt)||0,conversation:job.conversationId||job.agentId,agentId:job.agentId,type:'task'});}
 for(const entry of [...data.subscriptions]){
  if(entry.retryAt>now())continue;
  const sentSet=new Set(Array.isArray(entry.sent)?entry.sent:[]);
  const candidates=events.filter(e=>(e.type!=='reply'||e.time>=entry.since)&&!sentSet.has(e.id));
  for(const event of candidates.slice(-8)){
   if(!data.subscriptions.includes(entry))break;
   if(sentSet.has(event.id))continue;
   const tr=(key,params)=>translate(key,entry.language||'pt',params);
   const rawName=agents.find(a=>a.id===event.agentId)?.name;
   const name=sanitizeText(rawName,MAX_AGENT_NAME_LEN)||tr('Sua equipe');
   const conversation=sanitizeId(String(event.conversation??''),MAX_CONVERSATION_LEN);
   const payload={title:event.type==='approval'?tr('Aprovação pendente'):event.type==='task'?tr('Tarefa pendente'):tr('{name} respondeu',{name}),body:event.type!=='reply'?tr('{name} precisa da sua revisão.',{name}):tr('Há uma resposta não lida na sua equipe.'),tag:event.type+':'+conversation,conversation,badge:events.length};
   try{
    await withTimeout(()=>send(entry.subscription,JSON.stringify(payload),options),effectiveTimeoutMs);
    if(!data.subscriptions.includes(entry))break;
    sentSet.add(event.id);
    entry.sent.push(event.id);entry.sent=entry.sent.slice(-2000);entry.lastSuccess=new Date(now()).toISOString();delete entry.lastError;delete entry.retryAt;entry.failures=0;save();
   }catch(e){
    const currentNow=now();
    const statusCode=typeof e?.statusCode==='number'?e.statusCode:null;
    const code=typeof e?.code==='string'?sanitizeText(e.code,64)||null:null;
    const timedOut=code==='PUSH_TIMEOUT';
    entry.lastError='Não foi possível entregar a notificação.';
    entry.failures=Math.min((entry.failures||0)+1,MAX_FAILURES);
    const backoffMs=Math.min(MAX_RETRY_MS,MIN_RETRY_MS*2**Math.min(entry.failures,8));
    const retryAfterMs=parseRetryAfterMs(e,currentNow);
    entry.retryAt=currentNow+Math.max(backoffMs,retryAfterMs);
    if(typeof onError==='function'){
     try{onError({deviceId:String(entry.id||'').slice(0,12),statusCode,code,timedOut,failures:entry.failures,retryAt:entry.retryAt});}catch{}
    }
    if(data.subscriptions.includes(entry)){
     if([404,410].includes(statusCode))remove(entry.subscription.endpoint);
     else save();
    }
    break;
   }
  }
 }
 }finally{busy=false;}}
 return {subscribe,remove,read,tick,publicKey:data.vapid.publicKey,status:()=>({devices:data.subscriptions.length})};
}
