import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
export const MAX_AUDIO=12*1024*1024;
export function createVoice({root,execute=execFile}){
 const python=path.join(root,'.private/voice-env/bin/python'),model=path.join(root,'.private/voice-model/model.bin');let busy=false;
 const status=()=>({available:fs.existsSync(python)&&fs.existsSync(model),engine:'local-whisper',maxSeconds:180});
 async function transcribe(stream,language){
  if(!status().available)throw Error('Instale a transcrição local no Mac: npm run setup:voice');
  if(busy)throw Error('Uma transcrição já está em andamento.');busy=true;
  let file,handle;
  // Everything after taking the lock is inside the try so that any failure releases it.
  try{const directory=path.join(root,'.runtime/voice');
   try{fs.mkdirSync(directory,{recursive:true,mode:0o700});}catch{throw Error('Não foi possível preparar a transcrição local.');}
   file=path.join(directory,randomUUID());handle=await fs.promises.open(file,'wx',0o600);let size=0;
   for await(const chunk of stream){size+=chunk.length;if(size>MAX_AUDIO)throw Error('Áudio muito grande. Use até 12 MB e 3 minutos.');await handle.writeFile(chunk);}
   await handle.close();handle=null;if(!size)throw Error('O áudio está vazio.');
   const text=await new Promise((resolve,reject)=>execute(python,[path.join(root,'scripts/transcribe.py'),file,['pt','en','es'].includes(language)?language:'auto'],{timeout:180000,maxBuffer:1024*1024,env:{...process.env,HF_HUB_OFFLINE:'1'}},(error,stdout)=>error?reject(Error('Não foi possível transcrever este áudio. Use até 3 minutos.')):resolve(stdout)));
   let result;try{result=JSON.parse(text);}catch{throw Error('Não foi possível transcrever este áudio. Use até 3 minutos.');}
   if(!result||typeof result!=='object'||typeof result.text!=='string'||!result.text.trim())throw Error('Não foi detectada fala. Tente gravar novamente.');return {text:result.text.slice(0,20000),language:result.language};
  }finally{busy=false;try{if(handle)await handle.close();}catch{}try{if(file)fs.rmSync(file,{force:true});}catch{}}
 }
 return {status,transcribe};
}
