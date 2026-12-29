import fs from 'node:fs/promises';
import path from 'node:path';
import {constants} from 'node:fs';
import {markdownLinks,localFileTarget} from './dist/file-links.mjs';
import {fileType} from './attachments.mjs';
export const PREVIEW_LIMIT=8*1024*1024;
const LIMIT=PREVIEW_LIMIT;
const DEFAULT_CACHE_ENTRIES=24;
const DEFAULT_CACHE_BYTES=24*1024*1024;
const DEFAULT_CACHE_TTL_MS=5*60*1000;
function abortError(){const err=new Error('Pré-visualização cancelada.');err.name='AbortError';return err;}
function entryBytes(value){
 if(!value)return 0;
 if(typeof value.text==='string')return Buffer.byteLength(value.text,'utf8');
 if(typeof value.data==='string')return Buffer.byteLength(value.data,'utf8');
 return 0;
}
export function createFilePreviewCache({maxEntries=DEFAULT_CACHE_ENTRIES,maxBytes=DEFAULT_CACHE_BYTES,ttlMs=DEFAULT_CACHE_TTL_MS,now=()=>Date.now()}={}){
 const entries=new Map();
 let totalBytes=0;
 function removeEntry(key){
  const item=entries.get(key);
  if(!item)return false;
  totalBytes-=item.bytes;
  entries.delete(key);
  return true;
 }
 function pruneExpired(){
  if(ttlMs<=0)return;
  const current=now();
  for(const [key,item] of entries){
   if(current-item.storedAt>ttlMs)removeEntry(key);
  }
 }
 function evictIfNeeded(){
  while((entries.size>maxEntries||totalBytes>maxBytes)&&entries.size>0){
   const oldest=entries.keys().next().value;
   removeEntry(oldest);
  }
 }
 function get(key,{size,mtimeMs}={}){
  pruneExpired();
  const item=entries.get(key);
  if(!item)return null;
  if((size!==undefined&&item.size!==size)||(mtimeMs!==undefined&&item.mtimeMs!==mtimeMs)){
   removeEntry(key);
   return null;
  }
  entries.delete(key);
  entries.set(key,item);
  return {...item.value,cached:true};
 }
 function set(key,value,{size,mtimeMs}={}){
  pruneExpired();
  const bytes=entryBytes(value);
  if(bytes>maxBytes||maxEntries<=0)return false;
  removeEntry(key);
  entries.set(key,{value:{...value},size,mtimeMs,bytes,storedAt:now()});
  totalBytes+=bytes;
  evictIfNeeded();
  return true;
 }
 function clear(){entries.clear();totalBytes=0;}
 function stats(){pruneExpired();return {entries:entries.size,bytes:totalBytes,maxEntries,maxBytes};}
 return {get,set,delete:removeEntry,clear,stats};
}
export async function previewMessageFile({message,target,workspace,cache=null,signal=null}){
 if(signal?.aborted)throw abortError();
 if(!message||!markdownLinks(message.text).some(link=>link.target===target))throw Error('Este arquivo não está vinculado à mensagem.');
 const local=localFileTarget(target);if(!local)throw Error('Link de arquivo inválido.');
 const base=await fs.realpath(workspace),candidate=path.resolve(base,local);
 const forbidden=relative=>relative.split(path.sep).some(p=>p==='..'||p==='.private'||p==='.git'||/^\.env(?:\.|$)/.test(p)||/^(?:device-token|credentials|id_rsa|id_ed25519)(?:\.|$)/i.test(p));
 let resolved;try{resolved=await fs.realpath(candidate);}catch{throw Error('Arquivo não encontrado. Peça ao agente para gerar ou anexar o arquivo novamente.');}
 const relative=path.relative(base,resolved);if(!relative||path.isAbsolute(relative)||forbidden(relative))throw Error('Este arquivo não pode ser aberto na prévia.');
 if(signal?.aborted)throw abortError();
 const handle=await fs.open(resolved,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const stat=await handle.stat();if(!stat.isFile())throw Error('Este link aponta para uma pasta, não para um arquivo.');
  if(stat.size>LIMIT)throw Error('O arquivo é grande demais para a prévia (limite de 8 MB). Peça ao agente uma versão menor.');
  if(cache){
   const cached=cache.get(resolved,{size:stat.size,mtimeMs:stat.mtimeMs});
   if(cached)return cached;
  }
  const bytes=Buffer.alloc(LIMIT+1);let length=0;
  while(length<bytes.length){
   if(signal?.aborted)throw abortError();
   const read=await handle.read(bytes,length,bytes.length-length,null);
   if(!read.bytesRead)break;
   length+=read.bytesRead;
  }
  if(signal?.aborted)throw abortError();
  if(length>LIMIT)throw Error('O arquivo é grande demais para a prévia (limite de 8 MB).');
  const data=bytes.subarray(0,length),name=path.basename(resolved),mime=fileType(name,data);
  const textExtensions=/\.(?:txt|md|csv|json|jsonl|log|yaml|yml|xml|html|css|js|mjs|ts|tsx|jsx|py|sh|toml|ini|sql)$/i;
  const result=(mime==='text/plain'||textExtensions.test(name))&&!data.includes(0)
   ?{name,mime:'text/plain',size:length,text:data.toString('utf8')}
   :{name,mime,size:length,data:data.toString('base64')};
  if(cache)cache.set(resolved,result,{size:stat.size,mtimeMs:stat.mtimeMs});
  return result;
 }finally{await handle.close();}
}
