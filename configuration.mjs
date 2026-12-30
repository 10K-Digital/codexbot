import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';

export const MAX_CONFIG_BYTES=256*1024;
const MAX_DISPLAY_NAME_LENGTH=80;
const MAX_ORIGIN_LENGTH=2048;

function corruptError(message){
 const err=new Error(message);
 err.code='CONFIG_CORRUPT';
 return err;
}

export function writeFileAtomic(filePath,content,{mode=0o600}={}){
 const dir=path.dirname(filePath);
 const tmp=path.join(dir,`.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
 try{
  fs.writeFileSync(tmp,content,{mode,flag:'wx'});
  fs.renameSync(tmp,filePath);
 }catch(err){
  try{fs.unlinkSync(tmp);}catch{}
  throw err;
 }
}

export function readJsonObject(filePath,{maxBytes=MAX_CONFIG_BYTES,label=path.basename(filePath)}={}){
 let stat;
 try{
  stat=fs.statSync(filePath);
 }catch(err){
  if(err?.code==='ENOENT')return null;
  throw new Error(`Unable to read ${label}.`);
 }
 if(!stat.isFile())throw corruptError(`Invalid configuration in ${label}: expected a regular file.`);
 if(stat.size>maxBytes)throw corruptError(`Invalid configuration in ${label}: exceeds maximum size of ${maxBytes} bytes.`);
 let raw;
 try{
  raw=fs.readFileSync(filePath,'utf8');
 }catch{
  throw new Error(`Unable to read ${label}.`);
 }
 let parsed;
 try{
  parsed=JSON.parse(raw);
 }catch{
  throw corruptError(`Invalid configuration in ${label}: malformed JSON.`);
 }
 if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)){
  throw corruptError(`Invalid configuration in ${label}: expected a JSON object.`);
 }
 return parsed;
}

function validateConfiguration(input){
 if(!input||typeof input!=='object'||Array.isArray(input)){
  throw new Error('Configuration must be a JSON object.');
 }
 if(input.displayName!=null&&typeof input.displayName!=='string'){
  throw new Error('displayName must be a string.');
 }
 const displayName=String(input.displayName||'').replace(/[\u0000-\u001F\u007F]/g,'').trim().slice(0,MAX_DISPLAY_NAME_LENGTH);
 const config={displayName};
 for(const name of ['siteOrigin','remoteOrigin']){
  if(!input[name])continue;
  if(typeof input[name]!=='string'||input[name].length>MAX_ORIGIN_LENGTH){
   throw new Error(name+' must be an HTTPS origin without a path or credentials.');
  }
  let url;
  try{
   url=new URL(input[name]);
  }catch{
   throw new Error(name+' must be an HTTPS origin without a path or credentials.');
  }
  if(url.protocol!=='https:'||url.username||url.password||url.origin!==input[name]){
   throw new Error(name+' must be an HTTPS origin without a path or credentials.');
  }
  config[name]=url.origin;
 }
 return config;
}

export function ensureInstallation(root){
 for(const dir of ['.private','.runtime'])fs.mkdirSync(path.join(root,dir),{recursive:true,mode:0o700});
 const file=path.join(root,'.private/catalog.json');
 try{
  fs.writeFileSync(file,JSON.stringify({agents:[{id:'general-manager',name:'General Manager',description:'Coordinate tasks, clarify priorities, and delegate to the agents you create. Ask for approval before external or destructive actions.',skills:[],browser:false}],skills:[],routines:[]},null,2),{mode:0o600,flag:'wx'});
 }catch(err){
  if(err?.code!=='EEXIST')throw err;
 }
 return readConfiguration(root);
}

export function readConfigurationFile(root){
 const file=path.join(root,'.private/config.json');
 const backupFile=path.join(root,'.private/config.json.bak');
 try{
  return readJsonObject(file,{maxBytes:MAX_CONFIG_BYTES,label:'.private/config.json'})||{};
 }catch(err){
  if(err?.code==='CONFIG_CORRUPT'){
   try{
    const backup=readJsonObject(backupFile,{maxBytes:MAX_CONFIG_BYTES,label:'.private/config.json.bak'});
    if(backup){
     validateConfiguration(backup);
     console.warn('Recovered configuration from .private/config.json.bak after .private/config.json could not be read.');
     return backup;
    }
   }catch{}
  }
  throw err;
 }
}

export function writeConfigurationFile(root,data){
 if(!data||typeof data!=='object'||Array.isArray(data)){
  throw new Error('Configuration must be a JSON object.');
 }
 validateConfiguration(data);
 const dir=path.join(root,'.private');
 fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const file=path.join(dir,'config.json');
 const backupFile=path.join(dir,'config.json.bak');
 try{
  const current=readJsonObject(file,{maxBytes:MAX_CONFIG_BYTES,label:'.private/config.json'});
  if(current){
   validateConfiguration(current);
   writeFileAtomic(backupFile,JSON.stringify(current,null,2),{mode:0o600});
  }
 }catch{}
 writeFileAtomic(file,JSON.stringify(data,null,2),{mode:0o600});
}

export function readConfiguration(root){
 return validateConfiguration(readConfigurationFile(root));
}

export function writeFrontendConfiguration(root,config=readConfiguration(root)){
 const safeConfig=validateConfiguration(config);
 fs.mkdirSync(path.join(root,'dist'),{recursive:true});
 // Only non-secret presentation/endpoint configuration. Never serialize private state or tokens.
 writeFileAtomic(
  path.join(root,'dist/config.js'),
  'globalThis.CODEXBOT_CONFIG = '+JSON.stringify({remoteOrigin:safeConfig.remoteOrigin||'',displayName:safeConfig.displayName||''})+';\n',
  {mode:0o600}
 );
}
