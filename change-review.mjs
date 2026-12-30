import fs from 'node:fs/promises';
import path from 'node:path';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {markdownLinks,localFileTarget} from './dist/file-links.mjs';

const execFileAsync=promisify(execFile);

const DEFAULT_MAX_FILES=100;
const DEFAULT_MAX_FILE_BYTES=256*1024;
const DEFAULT_MAX_LINES_PER_FILE=1200;
const SYNTHETIC_HUNK_LINES=60;
const GIT_TIMEOUT_MS=5000;
const GIT_MAX_BUFFER=4*1024*1024;
const MAX_WALK_DEPTH=4;

const FORBIDDEN_DIRS=new Set(['.git','.private','node_modules']);
const FORBIDDEN_SEGMENT_RE=/^(?:\.env(?:\.|$)|(?:device-token|credentials|id_rsa|id_ed25519)(?:\.|$)|.+\.(?:pem|key|p12|pfx)$)/i;

export function isForbiddenRelativePath(relativePath,{excludeConversationsDir=false}={}){
 if(!relativePath||typeof relativePath!=='string')return true;
 const normalized=relativePath.replaceAll('\\','/');
 if(path.isAbsolute(normalized)||normalized.startsWith('/'))return true;
 const parts=normalized.split('/').filter(Boolean);
 if(!parts.length)return true;
 if(excludeConversationsDir&&parts[0]==='conversations')return true;
 return parts.some(part=>part==='..'||part==='.'||FORBIDDEN_DIRS.has(part)||FORBIDDEN_SEGMENT_RE.test(part));
}

function stableHunkId(filePath,header,lines){
 const hash=createHash('sha256');
 hash.update(filePath);
 hash.update('\0');
 hash.update(header);
 hash.update('\0');
 for(const line of lines){
  hash.update(line.type);
  hash.update(':');
  hash.update(line.text);
  hash.update('\n');
 }
 return 'hunk-'+hash.digest('hex').slice(0,12);
}

export function parseUnifiedDiff(diffText,filePath=''){
 if(!diffText||typeof diffText!=='string')return [];
 const rawLines=diffText.replace(/\r\n/g,'\n').split('\n');
 const hunks=[];
 let current=null;
 let oldLine=0;
 let newLine=0;

 const flush=()=>{
  if(!current)return;
  current.id=stableHunkId(filePath,current.header,current.lines);
  hunks.push(current);
  current=null;
 };

 for(const raw of rawLines){
  const match=/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(raw);
  if(match){
   flush();
   const oldStart=Number(match[1]);
   const oldLines=match[2]===undefined?1:Number(match[2]);
   const newStart=Number(match[3]);
   const newLines=match[4]===undefined?1:Number(match[4]);
   oldLine=oldStart;
   newLine=newStart;
   current={
    id:'',
    header:raw.trim(),
    oldStart,
    oldLines,
    newStart,
    newLines,
    lines:[]
   };
   continue;
  }
  if(!current)continue;
  if(raw.startsWith('\\ No newline at end of file'))continue;
  if(raw.startsWith('+')){
   current.lines.push({type:'add',oldLine:null,newLine:newLine++,text:raw.slice(1)});
  }else if(raw.startsWith('-')){
   current.lines.push({type:'del',oldLine:oldLine++,newLine:null,text:raw.slice(1)});
  }else if(raw.startsWith(' ')){
   current.lines.push({type:'context',oldLine:oldLine++,newLine:newLine++,text:raw.slice(1)});
  }
 }
 flush();
 return hunks;
}

export function buildSyntheticHunks(text,filePath='',maxLines=DEFAULT_MAX_LINES_PER_FILE){
 const normalized=String(text||'').replace(/\r\n/g,'\n');
 const allLines=normalized.length?normalized.split('\n'):[];
 if(allLines.length>0&&allLines[allLines.length-1]==='')allLines.pop();
 const truncated=allLines.length>maxLines;
 const visible=truncated?allLines.slice(0,maxLines):allLines;
 const hunks=[];
 for(let start=0;start<visible.length;start+=SYNTHETIC_HUNK_LINES){
  const slice=visible.slice(start,start+SYNTHETIC_HUNK_LINES);
  const newStart=start+1;
  const newLines=slice.length;
  const header=`@@ -0,0 +${newStart},${newLines} @@`;
  const lines=slice.map((lineText,idx)=>({
   type:'add',
   oldLine:null,
   newLine:newStart+idx,
   text:lineText
  }));
  hunks.push({
   id:stableHunkId(filePath,header,lines),
   header,
   oldStart:0,
   oldLines:0,
   newStart,
   newLines,
   lines
  });
 }
 return {hunks,truncated,additions:visible.length};
}

function collectConversationRefs(messages){
 const map=new Map();
 for(const msg of Array.isArray(messages)?messages:[]){
  if(!msg||typeof msg.text!=='string')continue;
  for(const link of markdownLinks(msg.text)){
   const target=localFileTarget(link.target);
   if(!target)continue;
   const cleaned=target.replaceAll('\\','/').replace(/^\.\//,'');
   if(isForbiddenRelativePath(cleaned))continue;
   const list=map.get(cleaned)||[];
   if(!list.some(item=>item.messageId===msg.id)){
    list.push({messageId:msg.id,role:msg.role||'assistant',at:msg.at||null});
   }
   map.set(cleaned,list);
  }
 }
 return map;
}

async function safeReadWorkspaceFile(baseReal,relativePath,maxBytes,pathOpts={}){
 if(isForbiddenRelativePath(relativePath,pathOpts))return null;
 const candidate=path.resolve(baseReal,relativePath);
 let resolved;
 try{
  resolved=await fs.realpath(candidate);
 }catch{
  return null;
 }
 const rel=path.relative(baseReal,resolved);
 if(!rel||path.isAbsolute(rel)||isForbiddenRelativePath(rel,pathOpts))return null;
 let handle;
 try{
  handle=await fs.open(resolved,constants.O_RDONLY|constants.O_NOFOLLOW);
  const stat=await handle.stat();
  if(!stat.isFile())return null;
  const toRead=Math.min(stat.size,maxBytes+1);
  const buf=Buffer.alloc(toRead);
  let offset=0;
  while(offset<toRead){
   const res=await handle.read(buf,offset,toRead-offset,null);
   if(!res.bytesRead)break;
   offset+=res.bytesRead;
  }
  const data=buf.subarray(0,offset);
  const binary=data.includes(0);
  const truncated=stat.size>maxBytes||offset>maxBytes;
  return {
   size:stat.size,
   mtimeMs:stat.mtimeMs,
   binary,
   truncated,
   text:binary?'':data.subarray(0,Math.min(data.length,maxBytes)).toString('utf8')
  };
 }catch{
  return null;
 }finally{
  if(handle)await handle.close().catch(()=>{});
 }
}

function buildGitEnv(cwd,configOverrides=[]){
 const env={
  ...process.env,
  GIT_CEILING_DIRECTORIES:path.dirname(cwd),
  GIT_CONFIG_NOSYSTEM:'1',
  GIT_CONFIG_GLOBAL:'/dev/null',
  GIT_ATTR_NOSYSTEM:'1',
  GIT_OPTIONAL_LOCKS:'0',
  GIT_NO_LAZY_FETCH:'1',
  GIT_TERMINAL_PROMPT:'0'
 };
 if(configOverrides.length){
  env.GIT_CONFIG_COUNT=String(configOverrides.length);
  for(let i=0;i<configOverrides.length;i++){
   env[`GIT_CONFIG_KEY_${i}`]=configOverrides[i][0];
   env[`GIT_CONFIG_VALUE_${i}`]=configOverrides[i][1];
  }
 }
 return env;
}

const BASE_GIT_OVERRIDES=[
 ['core.fsmonitor','false'],
 ['core.hooksPath','/dev/null'],
 ['core.sshCommand','/bin/false'],
 ['core.pager','cat'],
 ['diff.external',''],
 ['diff.textconv','']
];

async function collectGitConfigOverrides(cwd){
 const overrides=[...BASE_GIT_OVERRIDES];
 const seen=new Set(overrides.map(([k])=>k));
 const decoder=new TextDecoder('utf-8',{fatal:true});
 const {stdout}=await execFileAsync('git',['config','--list','--includes','-z'],{
  cwd,
  env:buildGitEnv(cwd,BASE_GIT_OVERRIDES),
  timeout:GIT_TIMEOUT_MS,
  maxBuffer:GIT_MAX_BUFFER,
  encoding:'buffer'
 });
 let start=0;
 while(start<stdout.length){
  let end=stdout.indexOf(0,start);
  if(end<0)end=stdout.length;
  const entryBuf=stdout.subarray(start,end);
  start=end+1;
  if(!entryBuf.length)continue;
  const nl=entryBuf.indexOf(10);
  const keyBuf=nl>=0?entryBuf.subarray(0,nl):entryBuf;
  if(!keyBuf.length)continue;
  const key=decoder.decode(keyBuf);
  if(seen.has(key))continue;
  const lower=key.toLowerCase();
  if(/^filter\..*\.(?:clean|smudge|process)$/s.test(lower)||/^diff\..*\.(?:textconv|command)$/s.test(lower)){
   seen.add(key);
   overrides.push([key,'']);
  }else if(/^filter\..*\.required$/s.test(lower)){
   seen.add(key);
   overrides.push([key,'false']);
  }
 }
 return overrides;
}

async function runGit(cwd,args,configOverrides=BASE_GIT_OVERRIDES){
 const {stdout}=await execFileAsync('git',['--literal-pathspecs',...args],{
  cwd,
  env:buildGitEnv(cwd,configOverrides),
  timeout:GIT_TIMEOUT_MS,
  maxBuffer:GIT_MAX_BUFFER,
  encoding:'utf8'
 });
 return stdout;
}

async function isGitWorkspaceRoot(baseReal){
 try{
  const top=await runGit(baseReal,['rev-parse','--show-toplevel']);
  const topReal=await fs.realpath(top.trim());
  return topReal===baseReal;
 }catch{
  return false;
 }
}

function parseGitStatusZ(output){
 const entries=[];
 const tokens=output.split('\0');
 for(let i=0;i<tokens.length;i++){
  const token=tokens[i];
  if(!token||token.length<3)continue;
  const xy=token.slice(0,2);
  let filePath=token.slice(3);
  let oldPath=null;
  if(xy[0]==='R'||xy[0]==='C'||xy[1]==='R'||xy[1]==='C'){
   oldPath=tokens[i+1]||null;
   i++;
  }
  let status='modified';
  if(xy==='??')status='untracked';
  else if(xy.includes('D'))status='deleted';
  else if(xy.includes('R'))status='renamed';
  else if(xy.includes('A'))status='added';
  entries.push({path:filePath.replaceAll('\\','/'),oldPath:oldPath?oldPath.replaceAll('\\','/'):null,status,xy});
 }
 return entries;
}

async function walkWorkspaceFiles(baseReal,dir,relPrefix,depth,results,maxFiles,pathOpts={}){
 if(depth>MAX_WALK_DEPTH||results.length>=maxFiles)return;
 let entries;
 try{
  entries=await fs.readdir(dir,{withFileTypes:true});
 }catch{
  return;
 }
 entries.sort((a,b)=>a.name.localeCompare(b.name));
 for(const entry of entries){
  if(results.length>=maxFiles)return;
  if(entry.isSymbolicLink())continue;
  const rel=relPrefix?`${relPrefix}/${entry.name}`:entry.name;
  if(isForbiddenRelativePath(rel,pathOpts))continue;
  const full=path.join(dir,entry.name);
  if(entry.isDirectory()){
   await walkWorkspaceFiles(baseReal,full,rel,depth+1,results,maxFiles,pathOpts);
  }else if(entry.isFile()){
   results.push(rel);
  }
 }
}

export async function collectWorkspaceChanges({
 workspace,
 messages=[],
 maxFiles=DEFAULT_MAX_FILES,
 maxFileBytes=DEFAULT_MAX_FILE_BYTES,
 excludeConversationsDir=false
}={}){
 const pathOpts={excludeConversationsDir};
 const emptySummary={totalFiles:0,totalHunks:0,additions:0,deletions:0,referencedFiles:0};
 if(!workspace||typeof workspace!=='string'){
  return {supported:true,workspaceExists:false,mode:'empty',files:[],summary:emptySummary,truncated:false};
 }
 let baseReal;
 try{
  baseReal=await fs.realpath(workspace);
  const stat=await fs.stat(baseReal);
  if(!stat.isDirectory()){
   return {supported:true,workspaceExists:false,mode:'empty',files:[],summary:emptySummary,truncated:false};
  }
 }catch{
  return {supported:true,workspaceExists:false,mode:'empty',files:[],summary:emptySummary,truncated:false};
 }

 const refMap=collectConversationRefs(messages);
 const gitRoot=await isGitWorkspaceRoot(baseReal);
 const files=[];
 let truncated=false;

 let gitOverrides=null;
 if(gitRoot){
  try{
   gitOverrides=await collectGitConfigOverrides(baseReal);
  }catch{
   gitOverrides=null;
  }
 }

 if(gitRoot&&gitOverrides){
  let statusOut='';
  try{
   statusOut=await runGit(baseReal,['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=all'],gitOverrides);
  }catch{
   statusOut='';
  }
  const entries=parseGitStatusZ(statusOut).filter(e=>!isForbiddenRelativePath(e.path,pathOpts)&&(!e.oldPath||!isForbiddenRelativePath(e.oldPath,pathOpts)));
  if(entries.length>maxFiles)truncated=true;
  const limited=entries.slice(0,maxFiles);

  let hasHead=true;
  try{
   await runGit(baseReal,['rev-parse','--verify','HEAD'],gitOverrides);
  }catch{
   hasHead=false;
  }

  for(const entry of limited){
   const messageRefs=refMap.get(entry.path)||[];
   if(entry.status==='untracked'){
    const info=await safeReadWorkspaceFile(baseReal,entry.path,maxFileBytes,pathOpts);
    if(!info)continue;
    if(info.binary){
     files.push({
      path:entry.path,
      status:'untracked',
      binary:true,
      truncated:info.truncated,
      size:info.size,
      additions:0,
      deletions:0,
      referencedInConversation:messageRefs.length>0,
      messageRefs,
      hunks:[]
     });
    }else{
     const built=buildSyntheticHunks(info.text,entry.path);
     files.push({
      path:entry.path,
      status:'untracked',
      binary:false,
      truncated:info.truncated||built.truncated,
      size:info.size,
      additions:built.additions,
      deletions:0,
      referencedInConversation:messageRefs.length>0,
      messageRefs,
      hunks:built.hunks
     });
    }
    continue;
   }

   let diffText='';
   try{
    const args=hasHead
     ? ['diff','HEAD','--no-ext-diff','--no-textconv','--ignore-submodules=all','--no-color','-U3','--',entry.path]
     : ['diff','--cached','--no-ext-diff','--no-textconv','--ignore-submodules=all','--no-color','-U3','--',entry.path];
    diffText=await runGit(baseReal,args,gitOverrides);
   }catch{
    diffText='';
   }
   const binary=/^Binary files .* differ$/m.test(diffText)||/^GIT binary patch$/m.test(diffText);
   const hunks=binary?[]:parseUnifiedDiff(diffText,entry.path);
   let additions=0;
   let deletions=0;
   for(const h of hunks){
    for(const l of h.lines){
     if(l.type==='add')additions++;
     else if(l.type==='del')deletions++;
    }
   }
   const statInfo=entry.status==='deleted'?null:await safeReadWorkspaceFile(baseReal,entry.path,maxFileBytes,pathOpts);
   files.push({
    path:entry.path,
    oldPath:entry.oldPath||undefined,
    status:entry.status,
    binary,
    truncated:false,
    size:statInfo?.size||0,
    additions,
    deletions,
    referencedInConversation:messageRefs.length>0,
    messageRefs,
    hunks
   });
  }
 }else{
  const discovered=[];
  await walkWorkspaceFiles(baseReal,baseReal,'',0,discovered,maxFiles+1,pathOpts);
  if(discovered.length>maxFiles){
   truncated=true;
   discovered.length=maxFiles;
  }
  const ordered=[...discovered].sort((a,b)=>{
   const aRef=refMap.has(a)?0:1;
   const bRef=refMap.has(b)?0:1;
   if(aRef!==bRef)return aRef-bRef;
   return a.localeCompare(b);
  });
  for(const rel of ordered){
   const info=await safeReadWorkspaceFile(baseReal,rel,maxFileBytes,pathOpts);
   if(!info)continue;
   const messageRefs=refMap.get(rel)||[];
   if(info.binary){
    files.push({
     path:rel,
     status:'workspace',
     binary:true,
     truncated:info.truncated,
     size:info.size,
     additions:0,
     deletions:0,
     referencedInConversation:messageRefs.length>0,
     messageRefs,
     hunks:[]
    });
   }else{
    const built=buildSyntheticHunks(info.text,rel);
    files.push({
     path:rel,
     status:'workspace',
     binary:false,
     truncated:info.truncated||built.truncated,
     size:info.size,
     additions:built.additions,
     deletions:0,
     referencedInConversation:messageRefs.length>0,
     messageRefs,
     hunks:built.hunks
    });
   }
  }
 }

 const summary={
  totalFiles:files.length,
  totalHunks:files.reduce((acc,f)=>acc+f.hunks.length,0),
  additions:files.reduce((acc,f)=>acc+f.additions,0),
  deletions:files.reduce((acc,f)=>acc+f.deletions,0),
  referencedFiles:files.filter(f=>f.referencedInConversation).length
 };

 return {
  supported:true,
  workspaceExists:true,
  mode:(gitRoot&&gitOverrides)?'git':(files.length?'workspace':'empty'),
  files,
  summary,
  truncated
 };
}
