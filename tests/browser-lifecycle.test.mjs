import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import vm from 'node:vm';
import {virtualBrowser} from '../virtual-browser.mjs';

function harness({mode='ready',attachFails=false,deferKill=false}={}){
 const children=[],profiles=[],calls=[];let currentMode=mode,failAttach=attachFails,failList=false;
 const page={id:'page',type:'page',url:'about:blank',webSocketDebuggerUrl:'ws://127.0.0.1:9222/page'};
 class Socket extends EventTarget{
  readyState=1;
  constructor(){super();queueMicrotask(()=>{if(failAttach)this.readyState=3;this.dispatchEvent(new Event(failAttach?'error':'open'));});}
  send(raw){const {id,method,params}=JSON.parse(raw);calls.push({method,params});let result={};
   if(method==='Page.getFrameTree')result={frameTree:{frame:{url:page.url}}};
   if(method==='Page.captureScreenshot')result={data:'image'};
   if(method==='Runtime.evaluate')result={result:{value:'text'}};
   queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id,result})})));
  }
  close(){this.readyState=3;this.dispatchEvent(new Event('close'));}
 }
 const browser=virtualBrowser('/test/isolated-profile',{
  fileSystem:{existsSync:()=>true,mkdirSync:directory=>profiles.push(directory)},
  Socket,debugPort:async()=>9222,wait:async()=>{},
  spawnProcess:(binary,args)=>{
   const child=new EventEmitter();child.exitCode=null;child.signalCode=null;
   child.exit=()=>{child.exitCode=0;child.emit('exit',0);};child.kill=()=>{child.killed=true;if(!deferKill)child.exit();};
   children.push(child);assert(args.includes('--user-data-dir=/test/isolated-profile'));
   if(currentMode==='exit')queueMicrotask(child.exit);
   if(currentMode==='spawnError')queueMicrotask(()=>child.emit('error',Error('spawn failed')));
   return child;
  },
  fetchURL:async url=>{
   if(url.endsWith('/json/version')){if(currentMode==='timeout')throw Error('not ready');return {ok:true,json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1:9222'})};}
   if(failList)throw Error('disconnected');
   return {ok:true,json:async()=>[page]};
  },
 });
 return {browser,children,profiles,calls,ready:()=>{currentMode='ready';failAttach=false;failList=false;},disconnect:()=>{failList=true;}};
}

test('background reads and resize never start Chrome; concurrent opens reuse one session',async()=>{
 const h=harness();
 for(const action of ['screenshot','status','text','resize'])await assert.rejects(h.browser.action({action,width:1280,height:800}),/Abrir navegador/);
 assert.equal(h.children.length,0);
 await Promise.all(Array.from({length:8},()=>h.browser.action({action:'open'})));
 await Promise.all(['screenshot','status','resize','open'].map(action=>h.browser.action({action,width:1280,height:800})));
 assert.equal(h.children.length,1);assert.deepEqual(h.profiles,['/test/isolated-profile']);h.browser.close();
});

for(const mode of ['timeout','exit','spawnError'])test(`${mode}: polling, queued requests and agent retries cannot relaunch; explicit retry can`,async()=>{
 const h=harness({mode});
 const results=await Promise.allSettled(Array.from({length:8},()=>h.browser.action({action:'open'})));
 assert(results.every(result=>result.status==='rejected'));assert.equal(h.children.length,1);
 for(let i=0;i<5;i++)for(const action of ['screenshot','status','navigate'])await assert.rejects(h.browser.action({action,url:'https://example.com'},action==='navigate'?'agent':'user'));
 assert.equal(h.children.length,1);
 h.ready();await h.browser.action({action:'open'});assert.equal(h.children.length,2);
 assert.deepEqual(h.profiles,['/test/isolated-profile','/test/isolated-profile']);h.browser.close();
});

test('concurrent agent navigations initialize once; closed browser only reopens deliberately',async()=>{
 const h=harness();await Promise.all(Array.from({length:5},()=>h.browser.action({action:'navigate',url:'https://example.com'},'agent')));
 assert.equal(h.children.length,1);h.children[0].exit();
 for(const action of ['screenshot','status','navigate'])await assert.rejects(h.browser.action({action,url:'https://example.com'},'agent'));
 assert.equal(h.children.length,1);await h.browser.action({action:'open'});assert.equal(h.children.length,2);h.browser.close();
});

test('failed attachment and lost page connection reuse the live process without spawning another',async()=>{
 const h=harness({attachFails:true});await assert.rejects(h.browser.action({action:'open'}),/conectar/);
 await assert.rejects(h.browser.action({action:'screenshot'}));assert.equal(h.children.length,1);
 h.ready();await h.browser.action({action:'open'});assert.equal(h.children.length,1);
 h.disconnect();for(const action of ['screenshot','open','navigate'])await assert.rejects(h.browser.action({action,url:'https://example.com'}));
 assert.equal(h.children.length,1);h.ready();await h.browser.action({action:'open'});assert.equal(h.children.length,1);h.browser.close();
});

test('retry waits for an owned process to exit after startup timeout',async()=>{
 const h=harness({mode:'timeout',deferKill:true});
 await assert.rejects(h.browser.action({action:'open'}));
 assert.equal(h.children[0].killed,true);h.ready();
 await assert.rejects(h.browser.action({action:'open'}));assert.equal(h.children.length,1);
 h.children[0].exit();await h.browser.action({action:'open'});assert.equal(h.children.length,2);h.browser.close();h.children[1].exit();
});

for(const action of ['takeover','click','type','key','scroll','back','reload','text','switchTab','closeTab','clipboardCopy'])test(`${action}: failed connection does not acquire manual control`,async()=>{
 const h=harness();await assert.rejects(h.browser.action({action,text:'hello',key:'Enter',targetId:'page'}),/Abrir navegador/);
 assert.equal(h.children.length,0);
 const result=await h.browser.action({action:'navigate',url:'https://example.com'},'agent');
 assert.equal(result.manual,false);assert.equal(h.children.length,1);h.browser.close();
});

test('panel takeover failures preserve backend/UI control and allow later takeover and release',async()=>{
 const h=harness(),buttons=[];
 const context={manual:false,status:{},t:x=>x,icon:()=>({}),act:input=>h.browser.action(input),
  button:(label,onclick)=>{const button={onclick,disabled:false,attributes:{},setAttribute(name,value){this.attributes[name]=value;},append:()=>{}};buttons.push(button);return button;},
 };
 vm.createContext(context);
 context.capture=async()=>{context.manual=(await h.browser.action({action:'status'})).manual;vm.runInContext('paintControl()',context);};
 const source=fs.readFileSync(new URL('../dist/app.js',import.meta.url),'utf8');
 const start=source.indexOf(' const controlToggle=button('),end=source.indexOf(' const browserTabs=',start);
 vm.runInContext(source.slice(start,end),context);const toggle=buttons[0];
 for(let i=0;i<2;i++){
  await toggle.onclick();assert.equal(toggle.disabled,false);assert.equal(context.manual,false);
  assert.equal(toggle.attributes['aria-checked'],'false');assert.match(context.status.textContent,/Abrir navegador/);
 }
 assert.equal(h.children.length,0);
 const result=await h.browser.action({action:'navigate',url:'https://example.com'},'agent');assert.equal(result.manual,false);assert.equal(h.children.length,1);
 await toggle.onclick();assert.equal(context.manual,true);assert.equal(toggle.attributes['aria-checked'],'true');
 assert.equal((await h.browser.action({action:'status'})).manual,true);
 await assert.rejects(h.browser.action({action:'navigate',url:'https://example.com'},'agent'),/usuário está controlando/);
 await toggle.onclick();assert.equal(context.manual,false);assert.equal(toggle.attributes['aria-checked'],'false');
 assert.equal((await h.browser.action({action:'status'})).manual,false);assert.equal(h.children.length,1);h.browser.close();
});

test('failed user navigation startup and lost-session interactions leave agents in control',async()=>{
 const h=harness({mode:'timeout'});
 await assert.rejects(h.browser.action({action:'navigate',url:'https://example.com'}));
 h.ready();assert.equal((await h.browser.action({action:'open'})).manual,false);
 h.disconnect();
 for(const action of ['takeover','click'])await assert.rejects(h.browser.action({action}));
 h.ready();assert.equal((await h.browser.action({action:'navigate',url:'https://example.com'},'agent')).manual,false);
 assert.equal(h.children.length,2);h.browser.close();
});

test('attach handshake times out and closes hung sockets instead of deadlocking the queue',async()=>{
 let closedSockets=0;
 class HangingSocket extends EventTarget{
  readyState=0;
  close(){closedSockets++;this.readyState=3;}
 }
 const page={id:'page',type:'page',url:'about:blank',webSocketDebuggerUrl:'ws://127.0.0.1:9222/page'};
 const children=[];
 const browser=virtualBrowser('/test/isolated-profile',{
  fileSystem:{existsSync:()=>true,mkdirSync:()=>{}},
  Socket:HangingSocket,debugPort:async()=>9222,wait:async()=>{},connectTimeoutMs:25,
  spawnProcess:()=>{const c=new EventEmitter();c.exitCode=null;c.signalCode=null;c.kill=()=>{c.killed=true;c.exitCode=0;c.emit('exit',0);};children.push(c);return c;},
  fetchURL:async url=>url.endsWith('/json/version')?{ok:true,json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1:9222'})}:{ok:true,json:async()=>[page]},
 });
 await assert.rejects(browser.action({action:'open'}),/demorou para conectar/);
 assert.equal(closedSockets,1);
 browser.close();
 assert.equal(children[0].killed,true);
});

test('close() rejects pending RPCs immediately and cancels an in-flight startup without leaking processes',async()=>{
 const page={id:'page',type:'page',url:'about:blank',webSocketDebuggerUrl:'ws://127.0.0.1:9222/page'};
 let markDebugPortEntered,releaseDebugPort;
 const debugPortEntered=new Promise(resolve=>{markDebugPortEntered=resolve;});
 const debugPortGate=new Promise(resolve=>{releaseDebugPort=resolve;});
 const childrenBeforeSpawn=[];
 const browserStarting=virtualBrowser('/test/isolated-profile',{
  fileSystem:{existsSync:()=>true,mkdirSync:()=>{}},
  debugPort:async()=>{markDebugPortEntered();await debugPortGate;return 9222;},
  wait:async()=>{},
  spawnProcess:()=>{const c=new EventEmitter();c.exitCode=null;c.signalCode=null;c.kill=()=>{c.killed=true;c.exitCode=0;c.emit('exit',0);};childrenBeforeSpawn.push(c);return c;},
  fetchURL:async()=>({ok:true,json:async()=>[page]}),
 });
 const openPromise=browserStarting.action({action:'open'});
 await debugPortEntered;
 browserStarting.close();
 releaseDebugPort();
 await assert.rejects(openPromise,/encerrado/);
 assert.equal(childrenBeforeSpawn.length,0);

 let markListEntered,releaseList;
 const listEntered=new Promise(resolve=>{markListEntered=resolve;});
 const listGate=new Promise(resolve=>{releaseList=resolve;});
 const childrenAfterSpawn=[];
 const browserListing=virtualBrowser('/test/isolated-profile',{
  fileSystem:{existsSync:()=>true,mkdirSync:()=>{}},
  debugPort:async()=>9222,wait:async()=>{},
  spawnProcess:()=>{const c=new EventEmitter();c.exitCode=null;c.signalCode=null;c.kill=()=>{c.killed=true;c.exitCode=0;c.emit('exit',0);};childrenAfterSpawn.push(c);return c;},
  fetchURL:async url=>{
   if(url.endsWith('/json/version'))return {ok:true,json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1:9222'})};
   markListEntered();await listGate;
   return {ok:true,json:async()=>[page]};
  },
 });
 const listOpen=browserListing.action({action:'open'});
 await listEntered;
 browserListing.close();
 releaseList();
 await assert.rejects(listOpen,/encerrado/);
 assert.equal(childrenAfterSpawn.length,1);
 assert.equal(childrenAfterSpawn[0].killed,true);

 let blockScreenshot=false,markShotSent;
 const shotSent=new Promise(resolve=>{markShotSent=resolve;});
 class StallingSocket extends EventTarget{
  readyState=1;
  constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
  send(raw){
   const {id,method}=JSON.parse(raw);
   if(method==='Page.captureScreenshot'&&blockScreenshot){markShotSent();return;}
   const result=method==='Page.getFrameTree'?{frameTree:{frame:{url:page.url}}}:{data:'img'};
   queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id,result})})));
  }
  close(){this.readyState=3;}
 }
 const browserPending=virtualBrowser('/test/isolated-profile',{
  fileSystem:{existsSync:()=>true,mkdirSync:()=>{}},
  Socket:StallingSocket,debugPort:async()=>9222,wait:async()=>{},rpcTimeoutMs:60000,
  spawnProcess:()=>{const c=new EventEmitter();c.exitCode=null;c.signalCode=null;c.kill=()=>{c.killed=true;c.exitCode=0;c.emit('exit',0);};return c;},
  fetchURL:async url=>url.endsWith('/json/version')?{ok:true,json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1:9222'})}:{ok:true,json:async()=>[page]},
 });
 await browserPending.action({action:'open'});
 blockScreenshot=true;
 const shot=browserPending.action({action:'screenshot'});
 await shotSent;
 browserPending.close();
 await assert.rejects(shot,/encerrado/);
});

test('overlapping screenshot polls coalesce by actor and targetId, and reset after state-changing actions',async()=>{
 const h=harness();
 await h.browser.action({action:'open'});
 const before=h.calls.filter(c=>c.method==='Page.captureScreenshot').length;
 const shots=await Promise.all([
  h.browser.action({action:'screenshot'}),
  h.browser.action({action:'screenshot'}),
  h.browser.action({action:'screenshot'}),
 ]);
 assert.equal(shots.length,3);
 assert.equal(shots[0].image,shots[1].image);
 assert.equal(h.calls.filter(c=>c.method==='Page.captureScreenshot').length-before,1);

 const [validTarget,staleTarget]=await Promise.allSettled([
  h.browser.action({action:'screenshot',targetId:'page'}),
  h.browser.action({action:'screenshot',targetId:'other-tab'}),
 ]);
 assert.equal(validTarget.status,'fulfilled');
 assert.equal(staleTarget.status,'rejected');
 assert.match(staleTarget.reason.message,/aba mudou/);

 const first=h.browser.action({action:'screenshot'});
 const click=h.browser.action({action:'click',x:10,y:10});
 const second=h.browser.action({action:'screenshot'});
 await Promise.all([first,click,second]);
 assert.equal(h.calls.filter(c=>c.method==='Page.captureScreenshot').length-before,4);
 h.browser.close();
});

test('failed attach setup RPC discards the partially configured socket so the next attempt re-attaches cleanly',async()=>{
 const page={id:'page',type:'page',url:'about:blank',webSocketDebuggerUrl:'ws://127.0.0.1:9222/page'};
 let failNetworkEnable=true,socketsCreated=0,socketsClosed=0;
 class FlakySetupSocket extends EventTarget{
  readyState=1;
  constructor(){super();socketsCreated++;queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
  send(raw){
   const {id,method}=JSON.parse(raw);
   if(method==='Network.enable'&&failNetworkEnable){
    queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id,error:{message:'network init failed'}})})));
    return;
   }
   const result=method==='Page.getFrameTree'?{frameTree:{frame:{url:page.url}}}:{};
   queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({id,result})})));
  }
  close(){socketsClosed++;this.readyState=3;}
 }
 const browser=virtualBrowser('/test/isolated-profile',{
  fileSystem:{existsSync:()=>true,mkdirSync:()=>{}},
  Socket:FlakySetupSocket,debugPort:async()=>9222,wait:async()=>{},
  spawnProcess:()=>{const c=new EventEmitter();c.exitCode=null;c.signalCode=null;c.kill=()=>{c.killed=true;c.exitCode=0;c.emit('exit',0);};return c;},
  fetchURL:async url=>url.endsWith('/json/version')?{ok:true,json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1:9222'})}:{ok:true,json:async()=>[page]},
 });
 await assert.rejects(browser.action({action:'open'}),/network init failed/);
 assert.equal(socketsCreated,1);
 assert.equal(socketsClosed,1);
 failNetworkEnable=false;
 await browser.action({action:'open'});
 assert.equal(socketsCreated,2);
 browser.close();
});

test('concurrent open coalescing isolates actors and resets after intervening actions',async()=>{
 const h=harness();
 await h.browser.action({action:'open'});
 await h.browser.action({action:'takeover'});
 const [userOpen,agentOpen]=await Promise.allSettled([
  h.browser.action({action:'open'},'user'),
  h.browser.action({action:'open'},'agent'),
 ]);
 assert.equal(userOpen.status,'fulfilled');
 assert.equal(agentOpen.status,'rejected');
 assert.match(agentOpen.reason.message,/usuário está controlando/);

 const firstOpen=h.browser.action({action:'open'});
 const nav=h.browser.action({action:'navigate',url:'https://example.com'});
 const secondOpen=h.browser.action({action:'open'});
 await Promise.all([firstOpen,nav,secondOpen]);
 assert.notEqual(firstOpen,secondOpen);
 h.browser.close();
});
