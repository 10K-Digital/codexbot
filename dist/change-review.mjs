const STORAGE_PREFIX='equipe-change-review:';
const MAX_COMMENT_LENGTH=4000;

function emptyData(){
 return {reviewed:{},comments:[]};
}

function loadData(storage,key){
 try{
  const raw=storage?.getItem?.(key);
  if(!raw)return emptyData();
  const parsed=JSON.parse(raw);
  if(!parsed||typeof parsed!=='object')return emptyData();
  const reviewed=parsed.reviewed&&typeof parsed.reviewed==='object'&&!Array.isArray(parsed.reviewed)?parsed.reviewed:{};
  const comments=Array.isArray(parsed.comments)
   ? parsed.comments.filter(c=>c&&typeof c.id==='string'&&typeof c.filePath==='string'&&typeof c.text==='string'&&c.text.trim())
   : [];
  return {reviewed,comments};
 }catch{
  return emptyData();
 }
}

function saveData(storage,key,data){
 try{
  storage?.setItem?.(key,JSON.stringify(data));
 }catch{}
}

function makeCommentId(){
 return 'rc-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8);
}

export function createReviewStore(storage,conversationId){
 const key=STORAGE_PREFIX+String(conversationId||'default');
 let data=loadData(storage,key);

 const persist=()=>saveData(storage,key,data);

 return {
  isReviewed(filePath,hunkId){
   return Boolean(data.reviewed?.[filePath]?.[hunkId]);
  },
  toggleReviewed(filePath,hunkId){
   if(!filePath||!hunkId)return false;
   const fileMap={...(data.reviewed[filePath]||{})};
   const next=!fileMap[hunkId];
   if(next)fileMap[hunkId]=true;
   else delete fileMap[hunkId];
   if(Object.keys(fileMap).length)data.reviewed={...data.reviewed,[filePath]:fileMap};
   else{
    const copy={...data.reviewed};
    delete copy[filePath];
    data.reviewed=copy;
   }
   persist();
   return next;
  },
  markFileReviewed(filePath,hunkIds,reviewed=true){
   if(!filePath||!Array.isArray(hunkIds)||!hunkIds.length)return;
   const fileMap={...(data.reviewed[filePath]||{})};
   for(const id of hunkIds){
    if(reviewed)fileMap[id]=true;
    else delete fileMap[id];
   }
   if(Object.keys(fileMap).length)data.reviewed={...data.reviewed,[filePath]:fileMap};
   else{
    const copy={...data.reviewed};
    delete copy[filePath];
    data.reviewed=copy;
   }
   persist();
  },
  addComment({filePath,hunkId,hunkHeader='',text}){
   const clean=String(text||'').trim().slice(0,MAX_COMMENT_LENGTH);
   if(!filePath||!hunkId||!clean)return null;
   const now=new Date().toISOString();
   const comment={
    id:makeCommentId(),
    filePath,
    hunkId,
    hunkHeader:String(hunkHeader||''),
    text:clean,
    createdAt:now,
    updatedAt:now
   };
   data={...data,comments:[...data.comments,comment]};
   persist();
   return comment;
  },
  updateComment(id,text){
   const clean=String(text||'').trim().slice(0,MAX_COMMENT_LENGTH);
   if(!id||!clean)return null;
   let updated=null;
   data={
    ...data,
    comments:data.comments.map(c=>{
     if(c.id!==id)return c;
     updated={...c,text:clean,updatedAt:new Date().toISOString()};
     return updated;
    })
   };
   if(updated)persist();
   return updated;
  },
  deleteComment(id){
   const before=data.comments.length;
   data={...data,comments:data.comments.filter(c=>c.id!==id)};
   if(data.comments.length!==before){
    persist();
    return true;
   }
   return false;
  },
  clearComments(){
   if(!data.comments.length)return;
   data={...data,comments:[]};
   persist();
  },
  getComments(filePath,hunkId){
   return data.comments.filter(c=>c.filePath===filePath&&c.hunkId===hunkId);
  },
  getFileComments(filePath){
   return data.comments.filter(c=>c.filePath===filePath);
  },
  getAllComments(){
   return [...data.comments];
  },
  getOrphanedComments(files){
   const validKeys=new Set();
   for(const f of Array.isArray(files)?files:[]){
    for(const h of Array.isArray(f.hunks)?f.hunks:[]){
     validKeys.add(`${f.path}\0${h.id}`);
    }
   }
   return data.comments.filter(c=>!validKeys.has(`${c.filePath}\0${c.hunkId}`));
  },
  getProgress(files){
   const list=Array.isArray(files)?files:[];
   let totalHunks=0;
   let reviewedHunks=0;
   let reviewedFiles=0;
   for(const file of list){
    const hunks=Array.isArray(file.hunks)?file.hunks:[];
    totalHunks+=hunks.length;
    let fileReviewedCount=0;
    for(const h of hunks){
     if(this.isReviewed(file.path,h.id)){
      reviewedHunks++;
      fileReviewedCount++;
     }
    }
    if(hunks.length>0&&fileReviewedCount===hunks.length)reviewedFiles++;
   }
   return {
    reviewedHunks,
    totalHunks,
    reviewedFiles,
    totalFiles:list.length,
    commentCount:data.comments.length
   };
  }
 };
}

export function filterReviewFiles(files,store,filter='all'){
 const list=Array.isArray(files)?files:[];
 if(filter==='unreviewed'){
  return list.filter(f=>{
   if(!f.hunks?.length)return true;
   return f.hunks.some(h=>!store.isReviewed(f.path,h.id));
  });
 }
 if(filter==='commented'){
  return list.filter(f=>store.getFileComments(f.path).length>0);
 }
 if(filter==='referenced'){
  return list.filter(f=>Boolean(f.referencedInConversation));
 }
 return list;
}

export function flattenHunkTargets(files){
 const targets=[];
 for(let fileIndex=0;fileIndex<(files?.length||0);fileIndex++){
  const file=files[fileIndex];
  const hunks=Array.isArray(file.hunks)?file.hunks:[];
  for(let hunkIndex=0;hunkIndex<hunks.length;hunkIndex++){
   targets.push({
    filePath:file.path,
    hunkId:hunks[hunkIndex].id,
    fileIndex,
    hunkIndex
   });
  }
 }
 return targets;
}

export function formatReviewForComposer({comments=[],files=[]}={}){
 const valid=Array.isArray(comments)?comments.filter(c=>c&&c.text&&c.text.trim()):[];
 if(!valid.length)return '';
 const grouped=new Map();
 for(const file of Array.isArray(files)?files:[]){
  const fileComments=valid.filter(c=>c.filePath===file.path);
  if(fileComments.length)grouped.set(file.path,fileComments);
 }
 for(const c of valid){
  if(!grouped.has(c.filePath))grouped.set(c.filePath,[]);
  if(!grouped.get(c.filePath).includes(c))grouped.get(c.filePath).push(c);
 }
 const fileCount=grouped.size;
 const lines=[
  `Revisão das alterações (${valid.length} ${valid.length===1?'comentário':'comentários'} em ${fileCount} ${fileCount===1?'arquivo':'arquivos'}):`,
  ''
 ];
 for(const [filePath,items] of grouped.entries()){
  lines.push(`### \`${filePath}\``);
  for(const item of items){
   const loc=item.hunkHeader?`**Trecho \`${item.hunkHeader}\`**: `:'';
   lines.push(`- ${loc}${item.text.trim()}`);
  }
  lines.push('');
 }
 return lines.join('\n').trim();
}

export function composeWithDraft(existingDraft,reviewText,maxLength=32000){
 const review=String(reviewText||'').trim();
 if(!review)return String(existingDraft||'').slice(0,maxLength);
 const current=String(existingDraft||'').trimEnd();
 const combined=current?`${current}\n\n${review}`:review;
 return combined.length>maxLength?combined.slice(0,maxLength):combined;
}
