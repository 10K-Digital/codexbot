import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

import {createConversationOrganization,normalizeOrganization} from '../conversation-organization.mjs';
import {
 UNFILED_FOLDER_ID,
 buildConversationItems,
 summarizeOrganization,
 filterAndSortConversations,
 nextKeyboardIndex,
 syncBatchSelection
} from '../dist/conversation-organization.mjs';

test('normalizeOrganization handles missing, legacy, and malformed data compatibly',()=>{
 const empty=Object.create(null);
 assert.deepEqual(normalizeOrganization(undefined),{version:1,folders:[],conversations:empty});
 assert.deepEqual(normalizeOrganization(null),{version:1,folders:[],conversations:empty});
 const normalized=normalizeOrganization({
  folders:[
   {id:'f1',name:'  Projetos  '},
   {id:'f2',name:'projetos'},
   {id:'',name:'Invalida'},
   {id:'f3',name:'   '}
  ],
  conversations:{
   'general-manager':{folderId:'f1',pinned:true,pinnedAt:'2026-12-29T10:00:00.000Z',archived:false},
   'orphan-folder':{folderId:'missing-folder',pinned:false,archived:false},
   'archived-only':{folderId:'missing-folder',pinned:false,archived:true,archivedAt:'2026-12-29T11:00:00.000Z'}
  }
 });
 assert.equal(normalized.folders.length,1);
 assert.equal(normalized.folders[0].name,'Projetos');
 assert.equal(normalized.conversations['general-manager'].folderId,'f1');
 assert.equal(normalized.conversations['orphan-folder'],undefined);
 assert.equal(normalized.conversations['archived-only'].folderId,null);
 assert.equal(normalized.conversations['archived-only'].archived,true);
});

test('backend organization supports folders, batch move, pin, archive, and non-destructive folder deletion',()=>{
 const known=new Set(['general-manager','analyst','channel:ops','thread:1']);
 const state={messages:[{id:'m1',conversationId:'general-manager',text:'Oi'}]};
 let persists=0;
 const org=createConversationOrganization({
  state,
  persist:()=>{persists++;},
  hasConversation:id=>known.has(id)
 });

 // Create & validate folders
 const created=org.createFolder('  Prioridades  ');
 assert.equal(created.folder.name,'Prioridades');
 assert.throws(()=>org.createFolder('prioridades'),/Já existe uma pasta/);
 assert.throws(()=>org.createFolder('   '),/Informe um nome/);

 const second=org.createFolder('Clientes');
 assert.equal(org.publicState().folders.length,2);

 // Rename folder
 const renamed=org.renameFolder(second.folder.id,'Clientes VIP');
 assert.equal(renamed.folder.name,'Clientes VIP');
 assert.throws(()=>org.renameFolder(second.folder.id,'Prioridades'),/Já existe uma pasta/);

 // Batch move conversations
 const moved=org.moveConversations({conversationIds:['general-manager','channel:ops','thread:1'],folderId:created.folder.id});
 assert.equal(moved.movedCount,3);
 assert.equal(org.publicState().conversations['general-manager'].folderId,created.folder.id);
 assert.equal(org.publicState().conversations['channel:ops'].folderId,created.folder.id);
 assert.throws(()=>org.moveConversations({conversationIds:['unknown-conv'],folderId:created.folder.id}),/Conversa desconhecida/);

 // Pin & archive
 org.setPinned({conversationIds:['general-manager','thread:1'],pinned:true});
 org.setArchived({conversationIds:['analyst'],archived:true});
 assert.equal(org.publicState().conversations['general-manager'].pinned,true);
 assert.equal(org.publicState().conversations['analyst'].archived,true);

 // Deleting folder returns conversations to general list without deleting messages or pinned state
 const deleted=org.deleteFolder(created.folder.id);
 assert.equal(deleted.movedToGeneral,3);
 assert.equal(org.publicState().folders.length,1);
 assert.equal(org.publicState().conversations['general-manager'].folderId,null);
 assert.equal(org.publicState().conversations['general-manager'].pinned,true);
 assert.equal(org.publicState().conversations['channel:ops'],undefined);
 assert.equal(state.messages.length,1);

 // Restore archived conversation
 org.setArchived({conversationIds:['analyst'],archived:false});
 assert.equal(org.publicState().conversations['analyst'],undefined);
 assert.ok(persists>=6);
});

test('frontend filter, sort, summary, and keyboard helpers work consistently',()=>{
 const state={
  agents:[
   {id:'general-manager',name:'General Manager'},
   {id:'analyst',name:'Analista'},
   {id:'writer',name:'Redator'}
  ],
  channels:[{id:'ops',name:'Operacoes'}],
  messageThreads:[{id:'thread:1',agentId:'general-manager',title:'Revisao Q4'}]
 };
 const organization={
  version:1,
  folders:[{id:'f1',name:'Projetos'}],
  conversations:{
   'analyst':{folderId:'f1',pinned:true,pinnedAt:'2026-12-29T12:00:00.000Z',archived:false},
   'writer':{folderId:null,pinned:false,archived:true,archivedAt:'2026-12-29T11:00:00.000Z'},
   'thread:1':{folderId:'f1',pinned:false,archived:false}
  }
 };

 const items=buildConversationItems(state,organization);
 const summary=summarizeOrganization(items,organization);
 assert.equal(summary.totalActive,4);
 assert.equal(summary.pinnedCount,1);
 assert.equal(summary.archivedCount,1);
 assert.equal(summary.folderCounts.f1,2);
 assert.equal(summary.unfiledCount,2);

 // Default active view puts pinned first and hides archived
 const allActive=filterAndSortConversations(items,{view:'all'});
 assert.equal(allActive[0].id,'analyst');
 assert.equal(allActive.some(i=>i.id==='writer'),false);

 // Pinned view
 const pinned=filterAndSortConversations(items,{view:'pinned'});
 assert.deepEqual(pinned.map(i=>i.id),['analyst']);

 // Archived view
 const archived=filterAndSortConversations(items,{view:'archived'});
 assert.deepEqual(archived.map(i=>i.id),['writer']);

 // Folder view
 const inFolder=filterAndSortConversations(items,{view:'folder',folderId:'f1'});
 assert.deepEqual(inFolder.map(i=>i.id),['analyst','thread:1']);

 // Unfiled view
 const unfiled=filterAndSortConversations(items,{view:'folder',folderId:UNFILED_FOLDER_ID});
 assert.deepEqual(unfiled.map(i=>i.id),['general-manager','channel:ops']);

 // Keyboard navigation wrap-around
 assert.equal(nextKeyboardIndex(-1,'ArrowDown',3),0);
 assert.equal(nextKeyboardIndex(2,'ArrowDown',3),0);
 assert.equal(nextKeyboardIndex(0,'ArrowUp',3),2);
 assert.equal(nextKeyboardIndex(1,'Home',3),0);
 assert.equal(nextKeyboardIndex(1,'End',3),2);
 assert.equal(nextKeyboardIndex(0,'ArrowRight',2),1);
 assert.equal(nextKeyboardIndex(0,'ArrowLeft',2),1);

 // Batch selection sync
 const selected=new Set(['analyst','deleted-id']);
 syncBatchSelection(selected,['analyst','general-manager']);
 assert.deepEqual([...selected],['analyst']);
});

test('HTTP integration persists conversation organization across server lifecycle',async t=>{
 const source=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-org-'));
 let child;
 t.after(async()=>{
  if(child&&child.exitCode===null&&child.signalCode===null){
   const exited=new Promise(r=>child.once('exit',r));
   child.kill('SIGTERM');
   await exited;
  }
  fs.rmSync(root,{recursive:true,force:true});
 });

 for(const name of fs.readdirSync(source).filter(n=>n.endsWith('.mjs'))){
  fs.copyFileSync(path.join(source,name),path.join(root,name));
 }
 for(const name of ['dist','builtin-skills']){
  fs.cpSync(path.join(source,name),path.join(root,name),{recursive:true});
 }
 fs.symlinkSync(path.join(source,'node_modules'),path.join(root,'node_modules'),'dir');

 const fake=path.join(root,'fake-codex.cjs');
 fs.writeFileSync(fake,`#!${process.execPath}\nconst rl=require('readline').createInterface({input:process.stdin});rl.on('line',line=>{const x=JSON.parse(line);if(!x.id||!x.method)return;let result={};if(x.method==='model/list')result={data:[]};if(x.method==='account/read')result={account:{type:'chatgpt',planType:'test'}};process.stdout.write(JSON.stringify({id:x.id,result})+'\\n');});`,{mode:0o700});

 const listener=net.createServer();
 await new Promise(r=>listener.listen(0,'127.0.0.1',r));
 const port=listener.address().port;
 await new Promise(r=>listener.close(r));

 child=spawn(process.execPath,[path.join(root,'server.mjs')],{
  env:{...process.env,EQUIPE_CODEX:fake,CODEXBOT_PORT:String(port)},
  stdio:'ignore'
 });

 let token;
 for(let i=0;i<100;i++){
  try{
   token=fs.readFileSync(path.join(root,'.runtime/device-token'),'utf8').trim();
   const r=await fetch('http://127.0.0.1:'+port+'/health');
   if(r.ok)break;
  }catch{await delay(30);}
 }
 assert.ok(token,'device token ready');

 const api=async(route,body)=>{
  const r=await fetch('http://127.0.0.1:'+port+'/api/'+route,{
   method:body?'POST':'GET',
   headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
   body:body?JSON.stringify(body):undefined
  });
  const j=await r.json();
  assert.ok(r.ok,JSON.stringify(j));
  return j;
 };

 // Static module served
 const asset=await fetch('http://127.0.0.1:'+port+'/conversation-organization.mjs');
 assert.equal(asset.status,200);
 assert.match(asset.headers.get('content-type'),/javascript/);

 // Initial state has compatible conversationOrganization
 const initialState=await api('state');
 assert.deepEqual(initialState.conversationOrganization,{version:1,folders:[],conversations:{}});

 // Create folder, move, pin, archive, rename, delete
 const created=await api('conversation-organization',{action:'create-folder',name:'Trabalho'});
 const folderId=created.folder.id;
 await api('conversation-organization',{action:'move',conversationIds:['general-manager'],folderId});
 await api('conversation-organization',{action:'pin',conversationIds:['general-manager'],pinned:true});
 await api('conversation-organization',{action:'rename-folder',folderId,name:'Trabalho 2026'});

 const afterRename=await api('conversation-organization');
 assert.equal(afterRename.folders[0].name,'Trabalho 2026');
 assert.equal(afterRename.conversations['general-manager'].folderId,folderId);
 assert.equal(afterRename.conversations['general-manager'].pinned,true);

 // Delete folder returns conversation to general list without deleting it
 const deleted=await api('conversation-organization',{action:'delete-folder',folderId});
 assert.equal(deleted.movedToGeneral,1);
 assert.equal(deleted.organization.folders.length,0);
 assert.equal(deleted.organization.conversations['general-manager'].folderId,null);
 assert.equal(deleted.organization.conversations['general-manager'].pinned,true);

 // Verify persisted on disk
 const persistedState=JSON.parse(fs.readFileSync(path.join(root,'.runtime/state.json'),'utf8'));
 assert.equal(persistedState.conversationOrganization.conversations['general-manager'].pinned,true);
});

test('backend rejects prototype keys, non-boolean flags, and enforces folder/batch limits',()=>{
 const known=new Set(['general-manager']);
 const rawWithProto=JSON.parse('{"folders":[],"conversations":{"__proto__":{"pinned":true},"constructor":{"archived":true},"general-manager":{"pinned":true},"deleted-agent":{"pinned":true}}}');
 const normalized=normalizeOrganization(rawWithProto,{hasConversation:id=>known.has(id)});
 assert.equal(Object.getPrototypeOf(normalized.conversations),null);
 assert.equal(Object.keys(normalized.conversations).length,1);
 assert.equal(normalized.conversations['general-manager'].pinned,true);

 const state={};
 const org=createConversationOrganization({state,persist:()=>{},hasConversation:id=>known.has(id)});
 assert.throws(()=>org.handleAction({action:'pin',conversationIds:['__proto__'],pinned:true}),/Conversa desconhecida/);
 assert.throws(()=>org.handleAction({action:'pin',conversationIds:['general-manager'],pinned:'false'}),/booleano/);
 assert.throws(()=>org.handleAction({action:'archive',conversationIds:['general-manager'],archived:'false'}),/booleano/);

 // Enforce 100 folders limit
 for(let i=0;i<100;i++)org.createFolder(`Pasta ${i+1}`);
 assert.throws(()=>org.createFolder('Pasta 101'),/Limite de 100 pastas/);

 // Enforce 200 batch size limit
 const manyIds=Array.from({length:201},(_,i)=>`conv-${i}`);
 assert.throws(()=>org.moveConversations({conversationIds:manyIds,folderId:null}),/no máximo 200 conversas/);

 // Orphan conversation entries are excluded from publicState when conversation is deleted
 org.setPinned({conversationIds:['general-manager'],pinned:true});
 assert.equal(org.publicState().conversations['general-manager'].pinned,true);
 known.delete('general-manager');
 assert.equal(org.publicState().conversations['general-manager'],undefined);
});

test('HTTP endpoint enforces authentication and rejects unknown conversations',async t=>{
 const source=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-org-auth-'));
 let child;
 t.after(async()=>{
  if(child&&child.exitCode===null&&child.signalCode===null){
   const exited=new Promise(r=>child.once('exit',r));
   child.kill('SIGTERM');
   await exited;
  }
  fs.rmSync(root,{recursive:true,force:true});
 });
 for(const name of fs.readdirSync(source).filter(n=>n.endsWith('.mjs'))){
  fs.copyFileSync(path.join(source,name),path.join(root,name));
 }
 for(const name of ['dist','builtin-skills']){
  fs.cpSync(path.join(source,name),path.join(root,name),{recursive:true});
 }
 fs.symlinkSync(path.join(source,'node_modules'),path.join(root,'node_modules'),'dir');
 const fake=path.join(root,'fake-codex.cjs');
 fs.writeFileSync(fake,`#!${process.execPath}\nconst rl=require('readline').createInterface({input:process.stdin});rl.on('line',line=>{const x=JSON.parse(line);if(!x.id||!x.method)return;process.stdout.write(JSON.stringify({id:x.id,result:{}})+'\\n');});`,{mode:0o700});
 const listener=net.createServer();
 await new Promise(r=>listener.listen(0,'127.0.0.1',r));
 const port=listener.address().port;
 await new Promise(r=>listener.close(r));
 child=spawn(process.execPath,[path.join(root,'server.mjs')],{
  env:{...process.env,EQUIPE_CODEX:fake,CODEXBOT_PORT:String(port)},
  stdio:'ignore'
 });
 let token;
 for(let i=0;i<100;i++){
  try{
   token=fs.readFileSync(path.join(root,'.runtime/device-token'),'utf8').trim();
   const r=await fetch('http://127.0.0.1:'+port+'/health');
   if(r.ok)break;
  }catch{await delay(30);}
 }
 assert.ok(token);

 // 401 without token
 const unauthGet=await fetch('http://127.0.0.1:'+port+'/api/conversation-organization');
 assert.equal(unauthGet.status,401);
 const unauthPost=await fetch('http://127.0.0.1:'+port+'/api/conversation-organization',{
  method:'POST',
  headers:{'Content-Type':'application/json'},
  body:JSON.stringify({action:'create-folder',name:'Teste'})
 });
 assert.equal(unauthPost.status,401);

 // 400 on unknown conversationIds
 const badMove=await fetch('http://127.0.0.1:'+port+'/api/conversation-organization',{
  method:'POST',
  headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
  body:JSON.stringify({action:'move',conversationIds:['non-existent'],folderId:null})
 });
 assert.equal(badMove.status,400);
});
