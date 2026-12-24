import {translate,supportedLanguages} from './dist/i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import webpush from 'web-push';
const FORBIDDEN_KEYS=new Set(['__proto__','constructor','prototype']);
const MAX_READS=5000;
export function validSubscription(s){
 try{if(!s||typeof s.endpoint!=='string'||typeof s.keys?.p256dh!=='string'||typeof s.keys?.auth!=='string')return false;const u=new URL(s.endpoint);return u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&(['fcm.googleapis.com','updates.push.services.mozilla.com','push.services.mozilla.com'].includes(u.hostname)||u.hostname.endsWith('.push.apple.com')||u.hostname==='web.push.apple.com')&&u.href.length<4096&&/^[\w-]{87}$/.test(s.keys.p256dh)&&/^[\w-]{22}$/.test(s.keys.auth);}catch{return false;}
}
export function createPush({directory,subject,state,send=webpush.sendNotification.bind(webpush),now=()=>Date.now()}){
 const file=path.join(directory,'push.json');
 let raw=null;
 if(fs.existsSync(file)){try{raw=JSON.parse(fs.readFileSync(file,'utf8'));}catch{raw=null;}}
 const validVapid=raw&&typeof raw==='object'&&typeof raw.vapid?.publicKey==='string'&&raw.vapid.publicKey&&typeof raw.vapid?.privateKey==='string'&&raw.vapid.privateKey;
 const data={vapid:validVapid?raw.vapid:webpush.generateVAPIDKeys(),subscriptions:Array.isArray(raw?.subscriptions)?raw.subscriptions:[],reads:raw?.reads&&typeof raw.reads==='object'&&!Array.isArray(raw.reads)?raw.reads:{}};
 const save=()=>{fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(file+'.tmp',JSON.stringify(data),{mode:0o600});fs.chmodSync(file+'.tmp',0o600);fs.renameSync(file+'.tmp',file);};save();
 const options={vapidDetails:{subject,publicKey:data.vapid.publicKey,privateKey:data.vapid.privateKey},TTL:3600,timeout:10000};
 function subscribe(subscription){if(!validSubscription(subscription))throw Error('Serviço de notificações não reconhecido.');const clean={endpoint:subscription.endpoint,keys:{p256dh:subscription.keys.p256dh,auth:subscription.keys.auth}};const id=createHash('sha256').update(clean.endpoint).digest('hex');let entry=data.subscriptions.find(s=>s.id===id);if(!entry){if(data.subscriptions.length>=30)throw Error('Limite de dispositivos atingido.');entry={id,subscription:clean,since:now(),sent:[]};data.subscriptions.push(entry);}else entry.subscription=clean;entry.language=supportedLanguages.includes(subscription.language)?subscription.language:'pt';save();return {id};}
 function remove(endpoint){if(typeof endpoint!=='string'||!endpoint)return;const before=data.subscriptions.length;data.subscriptions=data.subscriptions.filter(s=>s.subscription.endpoint!==endpoint);if(data.subscriptions.length!==before)save();}
 function read(conversationId,through){if(typeof conversationId!=='string'||!conversationId||conversationId.length>160||FORBIDDEN_KEYS.has(conversationId))throw Error('Conversa inválida.');if(typeof through!=='string')throw Error('Data inválida.');const time=Date.parse(through);if(!Number.isFinite(time)||time>now()+5000)throw Error('Data inválida.');const prev=Object.hasOwn(data.reads,conversationId)?Number(data.reads[conversationId])||0:0;data.reads[conversationId]=Math.max(prev,Math.min(time,now()));const keys=Object.keys(data.reads);if(keys.length>MAX_READS){keys.sort((a,b)=>(Number(data.reads[a])||0)-(Number(data.reads[b])||0));for(const k of keys.slice(0,keys.length-MAX_READS))delete data.reads[k];}save();}
 let busy=false;
 async function tick(approvals,agents){if(busy)return;busy=true;try{
 const safeApprovals=Array.isArray(approvals)?approvals:[];
 const safeAgents=Array.isArray(agents)?agents:[];
 const messages=Array.isArray(state?.messages)?state.messages:[];
 const jobs=Array.isArray(state?.jobs)?state.jobs:[];
 const events=[],cards=[],approvalJobs=new Set();
 for(const m of messages){
  if(!['assistant','agent'].includes(m.role)||m.streaming||m.superseded)continue;
  const job=jobs.find(j=>j.id===m.jobId);if(job?.a2a)continue;
  const conversation=m.conversationId||m.agentId;
  if(m.card?.actions?.length&&!m.card.response){cards.push(m);events.push({id:m.id,time:Date.parse(m.createdAt)||0,conversation,agentId:m.agentId,type:'task'});continue;}
  if(!m.text||job&&job.status!=='completed')continue;
  const time=Math.max(Date.parse(job?.finishedAt)||0,Date.parse(m.createdAt)||0);
  const readAt=Object.hasOwn(data.reads,conversation)?Number(data.reads[conversation])||0:0;
  if(!time||time<=readAt||now()-time<6000)continue;
  events.push({id:m.id,time,conversation,agentId:m.agentId,type:'reply'});
 }
 for(const a of safeApprovals){const job=jobs.find(j=>j.id===a.jobId)||jobs.find(j=>j.agentId===a.agentId&&j.status==='waiting');if(job?.a2a)continue;if(job)approvalJobs.add(job.id);events.push({id:a.id,time:Date.parse(a.createdAt)||0,conversation:job?.conversationId||a.conversationId||a.agentId,agentId:a.agentId,type:'approval'});}
 for(const job of jobs){if(job.status!=='waiting'||job.resumeQueued||job.a2a||approvalJobs.has(job.id)||cards.some(m=>m.jobId===job.id))continue;events.push({id:'waiting:'+job.id,time:Date.parse(job.startedAt||job.createdAt)||0,conversation:job.conversationId||job.agentId,agentId:job.agentId,type:'task'});}
 for(const entry of [...data.subscriptions]){if(entry.retryAt>now())continue;if(!Array.isArray(entry.sent))entry.sent=[];const candidates=events.filter(e=>(e.type!=='reply'||e.time>=entry.since)&&!entry.sent.includes(e.id));for(const event of candidates.slice(-8)){
 const tr=(key,params)=>translate(key,entry.language||'pt',params);const name=safeAgents.find(a=>a.id===event.agentId)?.name||tr('Sua equipe');const payload={title:event.type==='approval'?tr('Aprovação pendente'):event.type==='task'?tr('Tarefa pendente'):tr('{name} respondeu',{name}),body:event.type!=='reply'?tr('{name} precisa da sua revisão.',{name}):tr('Há uma resposta não lida na sua equipe.'),tag:event.type+':'+event.conversation,conversation:event.conversation,badge:events.length};
 try{await send(entry.subscription,JSON.stringify(payload),options);entry.sent.push(event.id);entry.sent=entry.sent.slice(-2000);entry.lastSuccess=new Date(now()).toISOString();delete entry.lastError;delete entry.retryAt;entry.failures=0;save();}catch(e){entry.lastError='Não foi possível entregar a notificação.';entry.failures=(entry.failures||0)+1;entry.retryAt=now()+Math.min(3600000,15000*2**Math.min(entry.failures,8));if([404,410].includes(e?.statusCode))remove(entry.subscription.endpoint);else save();break;}
 }}
 }finally{busy=false;}}
 return {subscribe,remove,read,tick,publicKey:data.vapid.publicKey,status:()=>({devices:data.subscriptions.length})};
}
