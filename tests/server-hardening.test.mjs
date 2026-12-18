import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import net from 'node:net';import {spawn} from 'node:child_process';import {setTimeout as delay} from 'node:timers/promises';import {fileURLToPath} from 'node:url';
const source=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
async function boot(t,fakeBody='setInterval(()=>{},1000);',{removeDist=[]}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'codexbot-hardening-'));let child,stderr='';
 t.after(async()=>{if(child&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill('SIGTERM');const timer=setTimeout(()=>child.kill('SIGKILL'),2000);await exited;clearTimeout(timer);}fs.rmSync(root,{recursive:true,force:true});});
 for(const name of fs.readdirSync(source).filter(n=>n.endsWith('.mjs')))fs.copyFileSync(path.join(source,name),path.join(root,name));
 for(const name of ['dist','builtin-skills','scripts'])fs.cpSync(path.join(source,name),path.join(root,name),{recursive:true});fs.symlinkSync(path.join(source,'node_modules'),path.join(root,'node_modules'),'dir');
 for(const name of removeDist)fs.rmSync(path.join(root,'dist',name));
 const fake=path.join(root,'fake-codex.cjs');fs.writeFileSync(fake,`#!${process.execPath}\n${fakeBody}\n`,{mode:0o755});
 const listener=net.createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));const port=listener.address().port;await new Promise(r=>listener.close(r));
 child=spawn(process.execPath,[path.join(root,'server.mjs')],{env:{...process.env,EQUIPE_CODEX:fake,CODEXBOT_PORT:String(port)},stdio:['ignore','ignore','pipe']});child.stderr.on('data',c=>{stderr+=c;});
 let up=false;for(let i=0;i<200&&!up;i++){try{await fetch('http://127.0.0.1:'+port+'/health');up=true;}catch{await delay(30);}}
 assert(up,'server did not start\n'+stderr);
 // Raw request: fetch() normalises paths, so malformed request targets need a socket.
 const raw=(requestLine,headers={})=>new Promise(resolve=>{const socket=net.connect(port,'127.0.0.1',()=>socket.write(requestLine+' HTTP/1.1\r\nHost: 127.0.0.1:'+port+'\r\nConnection: close\r\n'+Object.entries(headers).map(([k,v])=>k+': '+v+'\r\n').join('')+'\r\n'));let data='';const timer=setTimeout(()=>{socket.destroy();},3000);const done=()=>{clearTimeout(timer);resolve(data);};socket.on('data',c=>{data+=c;});socket.on('close',done);socket.on('error',done);});
 return {root,port,raw,alive:()=>child.exitCode===null&&child.signalCode===null,stderr:()=>stderr,health:async()=>(await fetch('http://127.0.0.1:'+port+'/health')).status};
}
test('malformed request targets are rejected without crashing the server',async t=>{
 const s=await boot(t);
 for(const target of ['GET //','POST //','GET //:']){const response=await s.raw(target);assert.match(response,/^HTTP\/1\.1 400 /,target+' -> '+response.slice(0,80));assert(s.alive(),'server crashed after '+target+'\n'+s.stderr());}
 for(const target of ['GET //x','GET ///a/b']){await s.raw(target);assert(s.alive(),'server crashed after '+target+'\n'+s.stderr());}
 assert.equal(await s.health(),200);
});
test('a corrupted A2A client store denies access instead of crashing the server',async t=>{
 const s=await boot(t);fs.writeFileSync(path.join(s.root,'.runtime/a2a-clients.json'),'{not json');
 const response=await s.raw('GET /a2a',{Authorization:'Bearer '+'a'.repeat(43)});
 assert.match(response,/^HTTP\/1\.1 401 /,response.slice(0,80));assert(s.alive(),'server crashed\n'+s.stderr());assert.equal(await s.health(),200);
});

test('a missing static asset yields an error response instead of crashing the server',async t=>{
 const s=await boot(t,undefined,{removeDist:['sw.js']});
 const response=await s.raw('GET /sw.js');
 assert.match(response,/^HTTP\/1\.1 (400|500) /,response.slice(0,80));assert(s.alive(),'server crashed\n'+s.stderr());assert.equal(await s.health(),200);
});
