import {fileURLToPath} from 'node:url';
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {randomBytes,randomUUID,createHash} from 'node:crypto';
const fail=message=>{console.error(message);process.exit(1);};
const here=path.dirname(fileURLToPath(import.meta.url)),descriptor=path.join(here,'.private/install.json');
const readJson=(file,fallback)=>{if(!fs.existsSync(file))return fallback;let value;try{value=JSON.parse(fs.readFileSync(file,'utf8'));}catch{return fail('Arquivo ilegível ou corrompido: '+path.basename(file));}if(!value||typeof value!=='object')return fail('Arquivo ilegível ou corrompido: '+path.basename(file));return value;};
const installed=process.env.EQUIPE_HOME?null:readJson(descriptor,{})?.root||null;
const args=process.argv.slice(2),root=process.env.EQUIPE_HOME||installed||(fs.existsSync(path.join(here,'.private/catalog.json'))?here:path.join(os.homedir(),'Library/Application Support/Codexbot')),file=path.join(root,'.runtime/a2a-clients.json');
const store=readJson(file,{clients:[]});if(!Array.isArray(store.clients))fail('Arquivo de clientes inválido.');
// Unique temporary name so concurrent invocations cannot clobber each other's write.
const save=()=>{fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});const tmp=file+'.'+process.pid+'.'+randomUUID()+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(store,null,2),{mode:0o600});fs.renameSync(tmp,file);}catch(e){fs.rmSync(tmp,{force:true});throw e;}};
// An option value must be present and must not be the next option.
const option=name=>{const i=args.indexOf(name);if(i<0)return undefined;const value=args[i+1];return value&&!value.startsWith('--')?value:null;};
const usage='Uso: node a2a-clients.mjs create NOME --agents id1,id2|all --output /caminho/privado/token';
if(args[0]==='list')console.log(JSON.stringify(store.clients.map(({hash,...c})=>c),null,2));
else if(args[0]==='revoke'){const c=store.clients.find(c=>c.id===args[1]);if(!c)fail('Cliente não encontrado.');c.revoked=true;try{save();}catch{fail('Não foi possível registrar a revogação.');}console.log('Credencial revogada.');}
else if(args[0]==='create'){
 const name=args[1],scope=option('--agents'),output=option('--output');
 if(!name||name.startsWith('--')||!scope||!output)fail(usage);
 const all=(readJson(path.join(root,'.private/catalog.json'),{agents:[]}).agents||[]).map(a=>a.id);const ids=scope==='all'?all:scope.split(',').filter(Boolean);if(!ids.length||ids.some(id=>!all.includes(id)))fail('Agente desconhecido.');
 const token=randomBytes(32).toString('base64url'),out=path.resolve(output);
 try{fs.writeFileSync(out,token+'\n',{mode:0o600,flag:'wx'});}catch(e){fail(e.code==='EEXIST'?'O arquivo de credencial já existe; escolha outro caminho.':'Não foi possível gravar o arquivo de credencial.');}
 const c={id:randomUUID(),name,agentIds:ids,hash:createHash('sha256').update(token).digest('hex'),createdAt:new Date().toISOString(),revoked:false};store.clients.push(c);
 try{save();}catch{fs.rmSync(out,{force:true});fail('Não foi possível registrar a credencial.');}
 console.log(JSON.stringify({id:c.id,name,agentIds:ids,credentialFile:out}));
}else console.log('Comandos: list | create NOME --agents id1,id2 --output ARQUIVO | revoke ID');
