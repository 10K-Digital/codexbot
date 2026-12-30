import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadVoice(env={}){
 const dialogListeners=new Map(),docListeners=new Map(),winListeners=new Map();
 const mkEl=(tag,attrs={},text='')=>{
  const elem={tag,attrs,textContent:text,value:'',hidden:false,disabled:false,files:[],children:[],
   classList:{add(){},remove(){},toggle(){}},
   append(...items){this.children.push(...items);},
   after(...items){this.afterItems=items;},
   setAttribute(k,v){this.attrs[k]=v;},
   addEventListener(ev,fn){if(!dialogListeners.has(ev))dialogListeners.set(ev,[]);dialogListeners.get(ev).push(fn);},
   close(){for(const fn of (dialogListeners.get('close')||[]).splice(0))fn();}
  };
  return elem;
 };
 const dialog=mkEl('dialog'),attach=mkEl('button');
 const buttons=[];
 const button=(label,onClick,cls)=>{const b=mkEl('button',{class:cls},label);b.onclick=onClick;b.click=()=>onClick?.();buttons.push(b);return b;};
 const context=vm.createContext({
  t:x=>x,currentLanguage:()=>'pt',Blob,AbortController,Date,clearTimeout,clearInterval,setTimeout,setInterval,
  document:{
   hidden:false,
   querySelector:sel=>sel==='#dialog'?dialog:sel==='.attach-button'?attach:mkEl('div'),
   addEventListener:(ev,fn)=>{if(!docListeners.has(ev))docListeners.set(ev,[]);docListeners.get(ev).push(fn);},
   removeEventListener:(ev,fn)=>{const list=docListeners.get(ev)||[];const i=list.indexOf(fn);if(i>=0)list.splice(i,1);}
  },
  window:{
   addEventListener:(ev,fn)=>{if(!winListeners.has(ev))winListeners.set(ev,[]);winListeners.get(ev).push(fn);},
   removeEventListener:(ev,fn)=>{const list=winListeners.get(ev)||[];const i=list.indexOf(fn);if(i>=0)list.splice(i,1);}
  },
  navigator:{mediaDevices:{getUserMedia:env.getUserMedia}},
  MediaRecorder:env.MediaRecorder
 });
 const src=fs.readFileSync(new URL('../dist/voice.js',import.meta.url),'utf8')
  .replace(/^import .*;\n/gm,'')
  .replace('export function','function')+'\nglobalThis.setupVoice=setupVoice;';
 context.liveVoiceControl=()=>async()=>{};
 vm.runInContext(src,context);
 return {context,dialog,buttons,docListeners,winListeners,mkEl,button};
}

test('voice dialog aborts in-flight transcription and releases mic on close',async()=>{
 let observedSignal=null,tracksStopped=0,recorderInstance=null;
 class FakeRecorder{
  static isTypeSupported(){return true;}
  constructor(stream,opts){this.stream=stream;this.mimeType=opts?.mimeType||'audio/webm';this.state='inactive';recorderInstance=this;}
  start(){this.state='recording';}
  stop(){this.state='inactive';this.onstop?.();}
 }
 const h=loadVoice({
  getUserMedia:async()=>({getTracks:()=>[{stop(){tracksStopped++;}}]}),
  MediaRecorder:FakeRecorder
 });
 h.context.setupVoice({
  api:async()=>({available:true}),
  upload:(blob,lang,{signal})=>{observedSignal=signal;return new Promise(()=>{});},
  el:h.mkEl,button:h.button,openDialog:()=>{},toast:()=>{},target:()=>'gm',accept:()=>{}
 });
 const launch=h.buttons[1];
 await launch.click();
 await new Promise(r=>setTimeout(r,5));
 recorderInstance.ondataavailable({data:new Blob([new Uint8Array(16)])});
 recorderInstance.stop();
 await new Promise(r=>setTimeout(r,5));
 assert.equal(tracksStopped,1);
 assert.ok(observedSignal);
 assert.equal(observedSignal.aborted,false);
 h.dialog.close();
 assert.equal(observedSignal.aborted,true);
 assert.equal((h.winListeners.get('pagehide')||[]).length,0);
});

test('voice recorder stops immediately and skips upload when live recording exceeds 12 MB',async()=>{
 let uploaded=0,tracksStopped=0,recorderInstance=null;
 class FakeRecorder{
  static isTypeSupported(){return true;}
  constructor(stream,opts){this.stream=stream;this.mimeType=opts?.mimeType||'audio/webm';this.state='inactive';recorderInstance=this;}
  start(){this.state='recording';}
  stop(){this.state='inactive';this.onstop?.();}
 }
 const h=loadVoice({
  getUserMedia:async()=>({getTracks:()=>[{stop(){tracksStopped++;}}]}),
  MediaRecorder:FakeRecorder
 });
 h.context.setupVoice({
  api:async()=>({available:true}),
  upload:async()=>{uploaded++;return {text:'never'};},
  el:h.mkEl,button:h.button,openDialog:()=>{},toast:()=>{},target:()=>'gm',accept:()=>{}
 });
 const launch=h.buttons[1];
 await launch.click();
 await new Promise(r=>setTimeout(r,5));
 recorderInstance.ondataavailable({data:{size:7*1024*1024}});
 recorderInstance.ondataavailable({data:{size:6*1024*1024}});
 await new Promise(r=>setTimeout(r,5));
 assert.equal(uploaded,0);
 assert.equal(tracksStopped,1);
 h.dialog.close();
});

test('voice dialog ignores duplicate clicks during getUserMedia and clears stale preview on new recording',async()=>{
 let gumCalls=0,resolveGum,tracksStopped=0,recorderInstance=null;
 class FakeRecorder{
  static isTypeSupported(){return true;}
  constructor(stream,opts){this.stream=stream;this.mimeType=opts?.mimeType||'audio/webm';this.state='inactive';recorderInstance=this;}
  start(){this.state='recording';}
  stop(){this.state='inactive';this.onstop?.();}
 }
 const h=loadVoice({
  getUserMedia:()=>{gumCalls++;return new Promise(r=>resolveGum=r);},
  MediaRecorder:FakeRecorder
 });
 h.context.setupVoice({
  api:async()=>({available:true}),
  upload:async()=>({text:'Primeira transcrição'}),
  el:h.mkEl,button:h.button,openDialog:()=>{},toast:()=>{},target:()=>'gm',accept:()=>{}
 });
 const launch=h.buttons[1];
 await launch.click();
 const recordBtn=h.buttons[2];
 const useBtn=h.buttons[3];
 recordBtn.click();
 assert.equal(gumCalls,1);
 resolveGum({getTracks:()=>[{stop(){tracksStopped++;}}]});
 await new Promise(r=>setTimeout(r,5));
 recorderInstance.ondataavailable({data:new Blob([new Uint8Array(8)])});
 recorderInstance.stop();
 await new Promise(r=>setTimeout(r,5));
 assert.equal(useBtn.hidden,false);
 recordBtn.click();
 assert.equal(useBtn.hidden,true);
 h.dialog.close();
 resolveGum({getTracks:()=>[{stop(){tracksStopped++;}}]});
 await new Promise(r=>setTimeout(r,5));
 assert.equal(tracksStopped,2);
});
