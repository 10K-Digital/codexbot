import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
export const MAX_AUDIO=12*1024*1024;
export const MAX_TRANSCRIPT=20000;
export function createVoice({root,execute=execFile,killTimeoutMs=2000}){
 const python=path.join(root,'.private/voice-env/bin/python'),model=path.join(root,'.private/voice-model/model.bin');let busy=false;
 const status=()=>({available:fs.existsSync(python)&&fs.existsSync(model),engine:'local-whisper',maxSeconds:180});
 async function transcribe(stream,language,{signal}={}){
  if(!status().available)throw Error('Instale a transcrição local no Mac: npm run setup:voice');
  if(signal?.aborted)throw Error('Transcrição cancelada.');
  if(busy)throw Error('Uma transcrição já está em andamento.');busy=true;
  const directory=path.join(root,'.runtime/voice'),file=path.join(directory,randomUUID());let handle;
  try{fs.mkdirSync(directory,{recursive:true,mode:0o700});
   handle=await fs.promises.open(file,'wx',0o600);let size=0;
   for await(const chunk of stream){if(signal?.aborted)throw Error('Transcrição cancelada.');size+=chunk.length;if(size>MAX_AUDIO)throw Error('Áudio muito grande. Use até 12 MB e 3 minutos.');await handle.writeFile(chunk);}
   await handle.close();handle=null;if(signal?.aborted)throw Error('Transcrição cancelada.');if(!size)throw Error('O áudio está vazio.');
   const text=await new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(Error('Transcrição cancelada.'));
    let done=false,child,killTimer=null;
    const onAbort=()=>{
     if(done)return;
     try{child?.kill?.('SIGTERM');}catch{}
     if(!killTimer&&child?.kill){killTimer=setTimeout(()=>{if(!done)try{child.kill('SIGKILL');}catch{}},killTimeoutMs);killTimer.unref?.();}
    };
    signal?.addEventListener('abort',onAbort,{once:true});
    const options={timeout:180000,maxBuffer:1024*1024,env:{...process.env,HF_HUB_OFFLINE:'1'}};
    child=execute(python,[path.join(root,'scripts/transcribe.py'),file,['pt','en','es'].includes(language)?language:'auto'],options,(error,stdout)=>{
     clearTimeout(killTimer);killTimer=null;
     signal?.removeEventListener('abort',onAbort);
     if(done)return;done=true;
     if(signal?.aborted)return reject(Error('Transcrição cancelada.'));
     if(error)return reject(Error('Não foi possível transcrever este áudio. Use até 3 minutos.'));
     resolve(stdout);
    });
   });
   let result;try{result=JSON.parse(text);}catch{throw Error('Não foi possível transcrever este áudio. Use até 3 minutos.');}
   if(!result||typeof result!=='object'||typeof result.text!=='string'||!result.text.trim())throw Error('Não foi detectada fala. Tente gravar novamente.');return {text:result.text.slice(0,MAX_TRANSCRIPT),language:result.language};
  }finally{try{if(handle)await handle.close();}catch{}try{fs.rmSync(file,{force:true});}catch{}busy=false;}
 }
 return {status,transcribe};
}
