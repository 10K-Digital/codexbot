import {randomUUID} from 'node:crypto';

const MAX_FOLDERS=100;
const MAX_FOLDER_NAME_LENGTH=60;
const MAX_BATCH_SIZE=200;
const FORBIDDEN_KEYS=new Set(['__proto__','constructor','prototype']);

function nowIso(){return new Date().toISOString();}

function cleanFolderName(raw){
 if(typeof raw!=='string')throw Error('Informe um nome para a pasta.');
 const name=raw.replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim();
 if(!name)throw Error('Informe um nome para a pasta.');
 if(name.length>MAX_FOLDER_NAME_LENGTH)throw Error(`O nome da pasta deve ter no máximo ${MAX_FOLDER_NAME_LENGTH} caracteres.`);
 return name;
}

export function normalizeOrganization(raw,{hasConversation}={}){
 const folders=[];
 const folderIds=new Set();
 const seenNames=new Set();
 if(Array.isArray(raw?.folders)){
  for(const item of raw.folders){
   if(!item||typeof item!=='object')continue;
   const id=typeof item.id==='string'?item.id.trim():'';
   if(!id||FORBIDDEN_KEYS.has(id)||folderIds.has(id))continue;
   let name='';
   try{name=cleanFolderName(item.name);}catch{continue;}
   const key=name.toLocaleLowerCase('pt-BR');
   if(seenNames.has(key))continue;
   seenNames.add(key);
   folderIds.add(id);
   folders.push({
    id,
    name,
    createdAt:typeof item.createdAt==='string'&&item.createdAt?item.createdAt:nowIso(),
    updatedAt:typeof item.updatedAt==='string'&&item.updatedAt?item.updatedAt:nowIso()
   });
   if(folders.length>=MAX_FOLDERS)break;
  }
 }
 const conversations=Object.create(null);
 if(raw?.conversations&&typeof raw.conversations==='object'&&!Array.isArray(raw.conversations)){
  for(const [conversationId,entry]of Object.entries(raw.conversations)){
   if(!conversationId||FORBIDDEN_KEYS.has(conversationId)||typeof entry!=='object'||!entry)continue;
   if(typeof hasConversation==='function'&&!hasConversation(conversationId))continue;
   const folderId=typeof entry.folderId==='string'&&folderIds.has(entry.folderId)?entry.folderId:null;
   const pinned=entry.pinned===true;
   const archived=entry.archived===true;
   if(!folderId&&!pinned&&!archived)continue;
   conversations[conversationId]={
    folderId,
    pinned,
    pinnedAt:pinned&&typeof entry.pinnedAt==='string'?entry.pinnedAt:null,
    archived,
    archivedAt:archived&&typeof entry.archivedAt==='string'?entry.archivedAt:null,
    updatedAt:typeof entry.updatedAt==='string'&&entry.updatedAt?entry.updatedAt:nowIso()
   };
  }
 }
 return {version:1,folders,conversations};
}

function normalizeConversationIds(input){
 const list=Array.isArray(input.conversationIds)?input.conversationIds:(typeof input.conversationId==='string'?[input.conversationId]:[]);
 const ids=[...new Set(list.filter(id=>typeof id==='string'&&id.trim()).map(id=>id.trim()))];
 if(!ids.length)throw Error('Selecione ao menos uma conversa.');
 if(ids.length>MAX_BATCH_SIZE)throw Error(`Selecione no máximo ${MAX_BATCH_SIZE} conversas por vez.`);
 return ids;
}

export function createConversationOrganization({state,persist,hasConversation}){
 state.conversationOrganization=normalizeOrganization(state.conversationOrganization,{hasConversation});

 function org(){
  if(!state.conversationOrganization||typeof state.conversationOrganization!=='object'){
   state.conversationOrganization=normalizeOrganization(null,{hasConversation});
  }
  return state.conversationOrganization;
 }

 function ensureKnownConversations(ids){
  for(const id of ids){
   if(FORBIDDEN_KEYS.has(id))throw Error('Conversa desconhecida.');
   if(typeof hasConversation==='function'&&!hasConversation(id))throw Error('Conversa desconhecida.');
  }
 }

 function publicState(){
  const current=org();
  const conversations={};
  for(const [id,entry]of Object.entries(current.conversations)){
   if(FORBIDDEN_KEYS.has(id))continue;
   if(typeof hasConversation==='function'&&!hasConversation(id))continue;
   conversations[id]={...entry};
  }
  return {
   version:1,
   folders:current.folders.map(f=>({...f})),
   conversations
  };
 }

 function cleanupEntry(conversationId){
  const current=org();
  const entry=current.conversations[conversationId];
  if(entry&&!entry.folderId&&!entry.pinned&&!entry.archived){
   delete current.conversations[conversationId];
  }
 }

 function createFolder(nameInput){
  const current=org();
  if(current.folders.length>=MAX_FOLDERS)throw Error(`Limite de ${MAX_FOLDERS} pastas atingido.`);
  const name=cleanFolderName(nameInput);
  const key=name.toLocaleLowerCase('pt-BR');
  if(current.folders.some(f=>f.name.toLocaleLowerCase('pt-BR')===key)){
   throw Error('Já existe uma pasta com esse nome.');
  }
  const timestamp=nowIso();
  const folder={id:'folder-'+randomUUID().slice(0,12),name,createdAt:timestamp,updatedAt:timestamp};
  current.folders.push(folder);
  persist();
  return {folder:{...folder},organization:publicState()};
 }

 function renameFolder(folderId,nameInput){
  const current=org();
  const folder=current.folders.find(f=>f.id===folderId);
  if(!folder)throw Error('Pasta não encontrada.');
  const name=cleanFolderName(nameInput);
  const key=name.toLocaleLowerCase('pt-BR');
  if(current.folders.some(f=>f.id!==folderId&&f.name.toLocaleLowerCase('pt-BR')===key)){
   throw Error('Já existe uma pasta com esse nome.');
  }
  folder.name=name;
  folder.updatedAt=nowIso();
  persist();
  return {folder:{...folder},organization:publicState()};
 }

 function deleteFolder(folderId){
  const current=org();
  const index=current.folders.findIndex(f=>f.id===folderId);
  if(index<0)throw Error('Pasta não encontrada.');
  current.folders.splice(index,1);
  let movedToGeneral=0;
  const timestamp=nowIso();
  for(const [conversationId,entry]of Object.entries(current.conversations)){
   if(entry.folderId===folderId){
    entry.folderId=null;
    entry.updatedAt=timestamp;
    movedToGeneral++;
    cleanupEntry(conversationId);
   }
  }
  persist();
  return {deletedFolderId:folderId,movedToGeneral,organization:publicState()};
 }

 function moveConversations(input){
  const current=org();
  const ids=normalizeConversationIds(input||{});
  ensureKnownConversations(ids);
  const targetFolderId=input?.folderId===null||input?.folderId===''||input?.folderId===undefined?null:String(input.folderId);
  if(targetFolderId!==null&&!current.folders.some(f=>f.id===targetFolderId)){
   throw Error('Pasta não encontrada.');
  }
  const timestamp=nowIso();
  for(const id of ids){
   const prev=current.conversations[id]||{folderId:null,pinned:false,pinnedAt:null,archived:false,archivedAt:null,updatedAt:timestamp};
   current.conversations[id]={...prev,folderId:targetFolderId,updatedAt:timestamp};
   cleanupEntry(id);
  }
  persist();
  return {movedCount:ids.length,folderId:targetFolderId,organization:publicState()};
 }

 function setPinned(input){
  const current=org();
  if(typeof input?.pinned!=='boolean')throw Error('Informe um valor booleano para fixar.');
  const ids=normalizeConversationIds(input||{});
  ensureKnownConversations(ids);
  const pinned=input.pinned;
  const timestamp=nowIso();
  for(const id of ids){
   const prev=current.conversations[id]||{folderId:null,pinned:false,pinnedAt:null,archived:false,archivedAt:null,updatedAt:timestamp};
   current.conversations[id]={
    ...prev,
    pinned,
    pinnedAt:pinned?(prev.pinnedAt||timestamp):null,
    updatedAt:timestamp
   };
   cleanupEntry(id);
  }
  persist();
  return {updatedCount:ids.length,pinned,organization:publicState()};
 }

 function setArchived(input){
  const current=org();
  if(typeof input?.archived!=='boolean')throw Error('Informe um valor booleano para arquivar.');
  const ids=normalizeConversationIds(input||{});
  ensureKnownConversations(ids);
  const archived=input.archived;
  const timestamp=nowIso();
  for(const id of ids){
   const prev=current.conversations[id]||{folderId:null,pinned:false,pinnedAt:null,archived:false,archivedAt:null,updatedAt:timestamp};
   current.conversations[id]={
    ...prev,
    archived,
    archivedAt:archived?(prev.archivedAt||timestamp):null,
    updatedAt:timestamp
   };
   cleanupEntry(id);
  }
  persist();
  return {updatedCount:ids.length,archived,organization:publicState()};
 }

 function handleAction(body){
  if(!body||typeof body!=='object')throw Error('Ação de organização inválida.');
  switch(body.action){
   case 'create-folder': return createFolder(body.name);
   case 'rename-folder': return renameFolder(body.folderId,body.name);
   case 'delete-folder': return deleteFolder(body.folderId);
   case 'move': return moveConversations(body);
   case 'pin': return setPinned(body);
   case 'archive': return setArchived(body);
   default: throw Error('Ação de organização desconhecida.');
  }
 }

 return {
  publicState,
  createFolder,
  renameFolder,
  deleteFolder,
  moveConversations,
  setPinned,
  setArchived,
  handleAction
 };
}
