import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
export const MAX_FILE=100*1024*1024;
export const MAX_TOTAL=2*1024*1024*1024;
export const MAX_ATTACHMENTS_PER_MESSAGE=10;
export function safeName(value){const cleaned=String(value||'arquivo').split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g,'').slice(0,180);return !cleaned||cleaned==='.'||cleaned==='..'?'arquivo':cleaned;}
export function validateAttachmentMeta({name,size,maxFileSize=MAX_FILE}={}){
 const filename=safeName(name);
 if(size!==undefined&&size!==null){
  const numeric=Number(size);
  if(!Number.isFinite(numeric)||numeric<0)throw Error('Tamanho de arquivo inválido.');
  if(numeric===0)throw Error(`${filename}: arquivo vazio.`);
  if(numeric>maxFileSize)throw Error(`${filename}: limite de ${Math.round(maxFileSize/(1024*1024))} MB por arquivo.`);
 }
 return {name:filename};
}
function abortError(){const err=new Error('Envio cancelado.');err.name='AbortError';return err;}
export function fileType(name,bytes){
 const ext=path.extname(name).toLowerCase();
 if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
 if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return 'image/jpeg';
 if(/^GIF8[79]a/.test(bytes.subarray(0,6).toString()))return 'image/gif';
 if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return 'image/webp';
 if(bytes.subarray(0,5).toString()==='%PDF-')return 'application/pdf';
 if(bytes.subarray(4,8).toString()==='ftyp')return ['.m4a','.aac'].includes(ext)?'audio/mp4':'video/mp4';
 if(bytes.subarray(0,4).equals(Buffer.from([26,69,223,163])))return ext==='.weba'?'audio/webm':'video/webm';
 if(bytes.subarray(0,4).toString()==='OggS')return ext==='.ogv'?'video/ogg':'audio/ogg';
 if(bytes.subarray(0,3).toString()==='ID3'||bytes[0]===255&&(bytes[1]&224)===224)return 'audio/mpeg';
 if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WAVE')return 'audio/wav';
 if(['.txt','.md','.csv','.json','.log'].includes(ext)&&!bytes.includes(0))return 'text/plain';
 return 'application/octet-stream';
}
export function byteRange(header,size){if(!header)return null;const m=/^bytes=(\d*)-(\d*)$/.exec(header);if(!m||(!m[1]&&!m[2]))throw Error('Range inválido');let start=m[1]?Number(m[1]):Math.max(0,size-Number(m[2])),end=m[1]?(m[2]?Number(m[2]):size-1):size-1;if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start> end||start>=size)throw Error('Range inválido');return {start,end:Math.min(end,size-1)};}
export function createAttachmentStore({directory,records,persist,frameOrigins=[]}){
 fs.mkdirSync(directory,{recursive:true,mode:0o700});
 const allowedOrigins=frameOrigins.flatMap(value=>{try{const origin=new URL(value).origin;return origin&&origin!=='null'?[origin]:[];}catch{return [];}});
 function totalSize(){return Object.values(records).reduce((n,f)=>n+(Number(f?.size)||0),0);}
 async function upload(iterable,name,owner='owner',options={}){
  const {signal=null,expectedSize=null,maxFileSize=MAX_FILE,maxTotalSize=MAX_TOTAL}=options||{};
  if(signal?.aborted)throw abortError();
  const filename=safeName(name);
  const usedBytes=totalSize();
  if(usedBytes>=maxTotalSize)throw Error('O armazenamento de anexos atingiu 2 GB.');
  if(expectedSize!==null&&expectedSize!==undefined){
   const parsed=Number(expectedSize);
   if(Number.isFinite(parsed)){
    if(parsed<0)throw Error('Tamanho de arquivo inválido.');
    if(parsed===0)throw Error('Arquivo vazio.');
    if(parsed>maxFileSize)throw Error('O limite por arquivo é 100 MB.');
    if(usedBytes+parsed>maxTotalSize)throw Error('O armazenamento de anexos atingiu 2 GB.');
   }
  }
  const id=randomUUID(),file=path.join(directory,id),handle=await fs.promises.open(file,'wx',0o600);let size=0,head=Buffer.alloc(0);
  try{
   for await(const chunk of iterable){
    if(signal?.aborted)throw abortError();
    const b=Buffer.from(chunk);
    size+=b.length;
    if(size>maxFileSize)throw Error('O limite por arquivo é 100 MB.');
    if(usedBytes+size>maxTotalSize)throw Error('O armazenamento de anexos atingiu 2 GB.');
    if(head.length<4096)head=Buffer.concat([head,b.subarray(0,4096-head.length)]);
    let offset=0;
    while(offset<b.length){
     if(signal?.aborted)throw abortError();
     const {bytesWritten}=await handle.write(b,offset,b.length-offset);
     if(!bytesWritten)throw Error('Falha ao gravar arquivo.');
     offset+=bytesWritten;
    }
   }
   if(signal?.aborted)throw abortError();
   if(!size)throw Error('Arquivo vazio.');
  }
  catch(e){await handle.close().catch(()=>{});fs.rmSync(file,{force:true});throw e;}
  await handle.close();
  if(signal?.aborted){fs.rmSync(file,{force:true});throw abortError();}
  const currentUsed=Object.values(records).reduce((sum,f)=>sum+f.size,0);
  if(currentUsed+size>maxTotalSize){fs.rmSync(file,{force:true});throw Error('O armazenamento de anexos atingiu 2 GB.');}
  const record={id,name:filename,size,mime:fileType(filename,head),owner,createdAt:new Date().toISOString()};records[id]=record;
  try{persist();}catch(e){delete records[id];fs.rmSync(file,{force:true});throw e;}
  return publicFile(record);
 }
 function get(id,owner){const f=typeof id==='string'&&Object.hasOwn(records,id)?records[id]:null;if(!f||(owner&&f.owner!==owner))throw Error('Anexo não encontrado.');return f;}
 function remove(id,owner){
  const f=get(id,owner);
  delete records[id];
  try{persist();}catch(e){records[id]=f;throw e;}
  fs.rmSync(path.join(directory,id),{force:true});
  return publicFile(f);
 }
 function publicFile(f){return {id:f.id,name:f.name,size:f.size,mime:f.mime};}
 function materialize(ids,owner,cwd){const dir=path.join(cwd,'anexos');fs.mkdirSync(dir,{recursive:true,mode:0o700});return ids.map(id=>{const f=get(id,owner),src=path.join(directory,id),dest=path.join(dir,id+'-'+f.name);if(!fs.existsSync(dest)){if(!fs.existsSync(src))throw Error('Anexo não encontrado.');fs.copyFileSync(src,dest);}return {...publicFile(f),path:dest};});}
 function serve(req,res,id){const f=get(id),file=path.join(directory,id);if(!fs.existsSync(file)){res.writeHead(404);res.end();return;}let range;try{range=byteRange(req.headers.range,f.size);}catch{res.writeHead(416,{'Content-Range':`bytes */${f.size}`});res.end();return;}
  const inline=/^(image\/(png|jpeg|gif|webp)|audio\/|video\/|application\/pdf|text\/plain)/.test(f.mime)&&!new URL(req.url,'http://localhost').searchParams.has('download');
  res.setHeader('Content-Type',f.mime);res.setHeader('Content-Disposition',`${inline?'inline':'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);res.setHeader('Accept-Ranges','bytes');res.setHeader('X-Content-Type-Options','nosniff');
  res.removeHeader('X-Frame-Options');res.setHeader('Content-Security-Policy',`default-src 'none'; sandbox; frame-ancestors 'self'${allowedOrigins.length?' '+allowedOrigins.join(' '):''}`);
  if(range){res.writeHead(206,{'Content-Range':`bytes ${range.start}-${range.end}/${f.size}`,'Content-Length':range.end-range.start+1});}else res.writeHead(200,{'Content-Length':f.size});
  if(req.method==='HEAD')return res.end();const stream=fs.createReadStream(file,range||{});stream.on('error',()=>res.destroy());res.on('close',()=>stream.destroy());stream.pipe(res);
 }
 return {upload,get,remove,publicFile,materialize,serve};
}
