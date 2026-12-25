import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {browserFullscreen} from '../dist/browser-fullscreen.mjs';
import {avatarSeed,createAgentPresence,paintAvatar} from '../dist/connection.mjs';

const read=name=>fs.readFileSync(new URL('../dist/'+name,import.meta.url),'utf8');

function fakeNode(name){
 const classes=new Set(),attrs={};
 return {name,parent:null,inert:false,children:[],classList:{add:c=>classes.add(c),remove:c=>classes.delete(c),contains:c=>classes.has(c),toggle:(c,on)=>on?classes.add(c):classes.delete(c)},
  setAttribute:(k,v)=>{attrs[k]=v;},attrs,focus(){},querySelector:()=>null,
  get isConnected(){let n=this;while(n.parent)n=n.parent;return n.root===true;},
  replaceWith(other){if(!this.parent)return;if(other!==this)other.remove();const list=this.parent.children;list[list.indexOf(this)]=other;other.parent=this.parent;this.parent=null;},
  remove(){if(!this.parent)return;const list=this.parent.children;list.splice(list.indexOf(this),1);this.parent=null;}};
}
function fakeDocument(){
 const body=fakeNode('body');body.root=true;body.append=function(node){node.remove();this.children.push(node);node.parent=this;};
 const listeners=[];
 return {body,listeners,createComment:name=>fakeNode('#'+name),addEventListener:(type,fn,capture)=>listeners.push({type,fn,capture}),
  removeEventListener:(type,fn,capture)=>{const i=listeners.findIndex(l=>l.type===type&&l.fn===fn&&l.capture===capture);if(i>=0)listeners.splice(i,1);}};
}
function fullscreenFixture(){
 const doc=fakeDocument(),shell=fakeNode('shell'),sibling=fakeNode('sibling');
 doc.body.append(sibling);doc.body.append(shell);
 const changes=[];const api=browserFullscreen({shell,button:fakeNode('button'),t:x=>x,onChange:v=>changes.push(v),doc});
 return {doc,shell,sibling,api,changes};
}

test('browser fullscreen only holds a document Escape listener while it is open',()=>{
 const {doc,api,changes}=fullscreenFixture();
 assert.equal(doc.listeners.length,0);
 api.toggle();assert.equal(doc.listeners.length,1);assert.deepEqual(changes,[true]);
 const prevented=[];doc.listeners[0].fn({key:'Escape',preventDefault:()=>prevented.push('p'),stopImmediatePropagation:()=>prevented.push('s')});
 assert.equal(doc.listeners.length,0);assert.deepEqual(changes,[true,false]);assert.deepEqual(prevented,['p','s']);
 for(let i=0;i<3;i++){api.toggle();api.toggle();}
 assert.equal(doc.listeners.length,0);
});

test('browser fullscreen ignores other keys and puts the shell back in its original position',()=>{
 const {doc,shell,sibling,api}=fullscreenFixture();
 const parent=fakeNode('parent');parent.parent=doc.body;doc.body.children.splice(0,2,parent);
 shell.remove();parent.children.push(shell);shell.parent=parent;
 api.toggle();assert.equal(shell.parent,doc.body);
 doc.listeners[0].fn({key:'a',preventDefault(){throw Error('should not intercept');},stopImmediatePropagation(){throw Error('should not intercept');}});
 assert.equal(shell.classList.contains('browser-fullscreen'),true);
 api.toggle();assert.equal(shell.parent,parent);assert.equal(shell.isConnected,true);
 assert.equal(sibling.inert,false);
});

test('browser fullscreen removes an orphaned shell when its original position disappeared',()=>{
 const {doc,shell,api}=fullscreenFixture();
 const parent=fakeNode('parent');parent.parent=doc.body;doc.body.children.push(parent);
 shell.remove();parent.children.push(shell);shell.parent=parent;
 api.toggle();
 // The panel that contained the original position was rebuilt while fullscreen was open.
 parent.remove();
 api.toggle();
 assert.equal(shell.isConnected,false);assert(!doc.body.children.includes(shell));assert.equal(doc.listeners.length,0);
});

test('avatar helpers tolerate missing identifiers',()=>{
 assert.equal(avatarSeed(undefined),avatarSeed(''));assert.equal(avatarSeed(null),avatarSeed(''));
 assert.equal(typeof avatarSeed(42),'number');
 const created=[];const node={dataset:{},classList:{add(){},toggle(){}},replaceChildren:n=>created.push(n)};
 globalThis.document={createElementNS:()=>({setAttribute(){},append(){}})};
 try{assert.doesNotThrow(()=>paintAvatar(node,undefined));assert.equal(created.length,1);}finally{delete globalThis.document;}
});

test('agent presence ignores a malformed job list without forgetting history',()=>{
 const p=createAgentPresence();p.update([{id:'j',agentId:'a',status:'running'}],100);
 assert.doesNotThrow(()=>p.update(undefined,150));assert.doesNotThrow(()=>p.update([null,7,{id:'j',agentId:'a',status:'running'}],155));assert.doesNotThrow(()=>p.update({},160));
 assert.equal(p.get('a',170).working,true);
 p.update([{id:'j',agentId:'a',status:'completed'}],200);
 assert.equal(p.get('a',210).celebration,'j');
});

for(const name of ['sw.js','public-sw.js'])test(name+' shows a generic notification for malformed push payloads',async()=>{
 const handlers={};let shown=[];
 const ctx={URL,Promise,Math,Number,caches:{},fetch:async()=>new Response(''),self:{location:{origin:'https://example.com'},addEventListener:(n,fn)=>handlers[n]=fn,registration:{showNotification:async(title,options)=>shown.push({title,options})},navigator:{}}};
 vm.runInNewContext(read(name),ctx);
 const push=async json=>{let work;handlers.push({data:{json},waitUntil:p=>work=p});await work;return shown.at(-1);};
 for(const payload of [null,7,'text',[1,2],true]){const result=await push(()=>payload);assert.equal(result.title,'Equipe');assert.equal(result.options.body,'Há novidades na sua equipe.');assert.equal(result.options.tag,'equipe');assert.equal(result.options.data.conversation,'');}
 let work;handlers.push({data:null,waitUntil:p=>work=p});await work;assert.equal(shown.at(-1).title,'Equipe');
 const odd=await push(()=>({title:{x:1},body:['a'],tag:5,conversation:'thread:ok'}));
 assert.equal(odd.title,'Equipe');assert.equal(odd.options.body,'Há novidades na sua equipe.');assert.equal(odd.options.tag,'equipe');assert.equal(odd.options.data.conversation,'thread:ok');
 const blank=await push(()=>({title:' '.repeat(130)+'Aviso',body:'   '}));
 assert.equal(blank.title,'Aviso');assert.equal(blank.options.body,'Há novidades na sua equipe.');
 const good=await push(()=>({title:'Novo',body:'x'.repeat(1000),tag:'t1'}));
 assert.equal(good.title,'Novo');assert.equal(good.options.body.length,300);assert.equal(good.options.tag,'t1');
});
