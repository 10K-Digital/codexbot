import {translate,resolveLanguage} from './dist/i18n.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes, scrypt as derive, timingSafeEqual, createHash} from 'node:crypto';
import {promisify} from 'node:util';
const scrypt=promisify(derive), COOKIE='__Host-codebox_public', TTL=12*60*60*1000;
const digest=value=>createHash('sha256').update(value).digest('hex');
const loopback=ip=>['127.0.0.1','::1','::ffff:127.0.0.1'].includes(ip);
export function publicOrigin(value){
 const url=new URL(value);
 if(url.protocol!=='https:'||url.origin!==value||url.username||url.password||url.port||url.hostname==='localhost'||!url.hostname.includes('.')||/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname))throw Error('Use uma URL HTTPS pública sem caminho, porta ou credenciais.');
 return url.origin;
}
export async function hashPassword(password){
 if(typeof password!=='string'||password.length<12||Buffer.byteLength(password)>256)throw Error('Use uma senha de 12 a 256 caracteres.');
 const salt=randomBytes(16).toString('hex');
 return {salt,hash:(await scrypt(password,salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024})).toString('hex')};
}
export async function verifyPassword(password,record){
 if(typeof password!=='string'||Buffer.byteLength(password)>256||!record||! /^[a-f0-9]{32}$/.test(record.salt)||! /^[a-f0-9]{64}$/.test(record.hash))return false;
 const result=await scrypt(password,record.salt,32,{N:32768,r:8,p:1,maxmem:64*1024*1024});
 return timingSafeEqual(result,Buffer.from(record.hash,'hex'));
}
async function smallBody(req){let text='';for await(const chunk of req){text+=chunk;if(Buffer.byteLength(text)>2048)throw Error('Request too large');}return text;}
function reply(res,status,body,type='application/json; charset=utf-8'){
 res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'});res.end(type.startsWith('application/json')?JSON.stringify(body):body);
}
const loginPage=(error,language)=>{const tr=key=>translate(key,language);return `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Entrar · Codebox</title><style>body{font:17px system-ui;background:#11151c;color:#eef2f8;max-width:400px;margin:12vh auto;padding:24px;line-height:1.6}input,button{box-sizing:border-box;width:100%;padding:14px;border-radius:10px;margin:12px 0;font:inherit}button{background:#315fdf;color:white;border:0}p{color:#b5bfce}.error{color:#ffb5b5}</style><h1>${tr('Seu Codebox')}</h1><p>${tr('Entre com a senha de acesso remoto definida no Mac.')}</p>${error?'<p role="alert" class="error">'+tr('Senha incorreta ou muitas tentativas. Aguarde e tente novamente.')+'</p>':''}<form method="post" action="/public/login"><label for="password">${tr('Senha')}</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256" autofocus><button>${tr('Entrar')}</button></form><p>${tr('Esqueceu a senha? Defina outra nas configurações do Codebox no Mac.')}</p></html>`;};
export function findCloudflared(){
 return [process.env.CODEXBOT_CLOUDFLARED,'/opt/homebrew/bin/cloudflared','/usr/local/bin/cloudflared',...(process.env.PATH||'').split(path.delimiter).map(p=>path.join(p,'cloudflared'))].filter(Boolean).find(p=>{try{fs.accessSync(p,fs.constants.X_OK);return true;}catch{return false;}})||null;
}
// This listener is exclusively for cloudflared. It never trusts Tailscale,
// browser bearer tokens, or any identity/authorization headers from the tunnel.
export function createPublicAccess({root,bridgePort,bridgeToken,port=bridgePort+1,spawnTunnel=spawn,cloudflared=findCloudflared,onError=null,retryDelayMs=15000,maxRetryDelayMs=300000,maxRetries=10}){
 const file=path.join(root,'.private/config.json'),tokenFile=path.join(root,'.runtime/public-tunnel-token');
 const baseDelay=Number.isFinite(retryDelayMs)&&retryDelayMs>=0?retryDelayMs:15000;
 const capDelay=Number.isFinite(maxRetryDelayMs)&&maxRetryDelayMs>=baseDelay?maxRetryDelayMs:Math.max(baseDelay,300000);
 const retryLimit=Number.isInteger(maxRetries)&&maxRetries>=0?maxRetries:10;
 const read=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
 let config={enabled:false},server=null,child=null,retry=null,status='disabled',revision=0,closed=false,serial=Promise.resolve(),verifying=0,failures=0;
 const sanitize=value=>{let text=String(value||'Erro desconhecido.');for(const secret of [config?.tunnelToken,bridgeToken,config?.passwordHash?.hash,config?.passwordHash?.salt])if(typeof secret==='string'&&secret.length>=6)text=text.replaceAll(secret,'[redacted]');if(typeof root==='string'&&root.length>1)text=text.replaceAll(root,'[root]');return text;};
 const reportError=(stage,error)=>{if(typeof onError!=='function')return;try{onError({stage,code:typeof error?.code==='string'?error.code:null,message:sanitize(error?.code||error?.message||'Erro desconhecido.')});}catch{}};
 try{config=read().publicAccess||{enabled:false};}catch{status='error';reportError('config',Error('Configuração ilegível.'));}
 const sessions=new Map(),attempts=new Map(),proxies=new Set();let windowStart=Date.now(),windowCount=0;
 const getStatus=()=>({enabled:config.enabled===true,requireTailscalePassword:config.requireTailscalePassword===true,origin:config.origin||'',passwordSet:!!config.passwordHash,tunnelConfigured:!!config.tunnelToken,connectorInstalled:!!cloudflared(),status,port:server?.address()?.port||port,authentication:'password'});
 function save(next){const all=read();all.publicAccess=next;const tmp=file+'.public.tmp';fs.writeFileSync(tmp,JSON.stringify(all,null,2),{mode:0o600});fs.renameSync(tmp,file);config=next;}
 function revoke(){revision++;sessions.clear();for(const p of proxies)p.destroy();proxies.clear();}
 function session(req,origin){const raw=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);if(!raw)return null;const key=digest(raw),entry=sessions.get(key);if(!entry||entry.expiresAt<Date.now()||entry.origin!==origin){sessions.delete(key);return null;}return key;}
 function canAttempt(req){
 const now=Date.now();if(now-windowStart>=60000){windowStart=now;windowCount=0;}
 for(const [key,v]of attempts)if(v.until<=now)attempts.delete(key);
 const ip=String(req.headers['cf-connecting-ip']||req.socket.remoteAddress).slice(0,64),v=attempts.get(ip)||{count:0,until:now+15*60000};
 if(verifying>=2||windowCount>=30||v.count>=5||attempts.size>=1000&&!attempts.has(ip))return false;
 v.count++;attempts.set(ip,v);windowCount++;return true;
 }
 async function handle(req,res,{tailscale=false,origin=config.origin}={}){
 const active=()=>tailscale?config.requireTailscalePassword===true:config.enabled===true;
 res.setHeader('Strict-Transport-Security','max-age=31536000');
 if(!active()||!config.passwordHash||!origin)return reply(res,503,{error:'Acesso público desativado.'});
 if(!loopback(req.socket.remoteAddress)||req.headers.host!==new URL(origin).host||(!tailscale&&req.headers['x-forwarded-proto']!=='https'))return reply(res,403,{error:'Conexão não autorizada.'});
 // Reject noncanonical paths so a denied route cannot be encoded past the gate.
 if(!req.url?.startsWith('/')||req.url.startsWith('//')||/[\\\x00-\x20]/.test(req.url))return reply(res,400,{error:'Caminho inválido.'});
 const url=new URL(req.url,origin);let decoded;try{decoded=decodeURIComponent(url.pathname);}catch{return reply(res,400,{error:'Caminho inválido.'});}
 if(decoded!==url.pathname||decoded!==req.url.split('?')[0])return reply(res,400,{error:'Caminho inválido.'});
 if(!['GET','HEAD','POST'].includes(req.method))return reply(res,405,{error:'Método não permitido.'});
 if((req.headers.origin&&req.headers.origin!==origin)||(req.method==='POST'&&req.headers.origin!==origin))return reply(res,403,{error:'Origem não autorizada.'});
 if(url.pathname==='/public/login'){
  const language=resolveLanguage(null,String(req.headers['accept-language']||'pt').split(',').map(v=>v.split(';')[0].trim()));
  res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  if(req.method==='GET')return reply(res,200,loginPage(false,language),'text/html; charset=utf-8');
  if(req.method!=='POST')return reply(res,405,{});
  if(!canAttempt(req)){res.setHeader('Retry-After','900');return reply(res,429,loginPage(true,language),'text/html; charset=utf-8');}
  const current=revision;verifying++;
  let valid=false;try{valid=await verifyPassword(new URLSearchParams(await smallBody(req)).get('password'),config.passwordHash);}finally{verifying--;}
  if(!valid||current!==revision||!active())return reply(res,401,loginPage(true,language),'text/html; charset=utf-8');
  for(const [key,entry]of sessions)if(entry.expiresAt<Date.now())sessions.delete(key);
  if(sessions.size>=32)sessions.delete(sessions.keys().next().value);
  const token=randomBytes(32).toString('base64url');sessions.set(digest(token),{expiresAt:Date.now()+TTL,origin});
  res.setHeader('Set-Cookie',`${COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${TTL/1000}`);
  res.writeHead(303,{'Location':'/','Cache-Control':'no-store'});return res.end();
 }
 if(url.pathname==='/public/logout'&&req.method==='POST'){
  sessions.delete(session(req,origin));res.setHeader('Set-Cookie',`${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`);res.setHeader('Clear-Site-Data','"cache", "storage"');res.writeHead(303,{'Location':'/public/login','Cache-Control':'no-store'});return res.end();
 }
 if(!session(req,origin)){
  if(url.pathname.startsWith('/api/'))return reply(res,401,{error:'Entre novamente com sua senha.',publicLogin:true});
  res.writeHead(303,{'Location':'/public/login','Cache-Control':'no-store'});return res.end();
 }
 if(url.pathname==='/connect'||url.pathname.startsWith('/api/public-access')||url.pathname.startsWith('/a2a')||url.pathname.startsWith('/.well-known')||url.pathname.startsWith('/public/'))return reply(res,403,{error:'Disponível somente no Mac.'});
 if(url.pathname==='/sw.js')return reply(res,200,fs.readFileSync(path.join(root,'dist/public-sw.js'),'utf8'),'text/javascript; charset=utf-8');
 if(url.pathname==='/config.js')return reply(res,200,'globalThis.CODEXBOT_CONFIG = '+JSON.stringify({publicConnection:!tailscale,passwordConnection:true,remoteOrigin:origin})+';','text/javascript; charset=utf-8');
 if(tailscale)return false;
 const headers={host:`127.0.0.1:${bridgePort}`,authorization:'Bearer '+bridgeToken};
 for(const name of ['content-type','content-length','accept','accept-language','range','if-range'])if(req.headers[name])headers[name]=req.headers[name];
 const upstream=http.request({host:'127.0.0.1',port:bridgePort,path:req.url,method:req.method,headers},response=>{
  const safe={...response.headers,'cache-control':'no-store'};delete safe['set-cookie'];delete safe['access-control-allow-origin'];delete safe['access-control-allow-private-network'];
  res.writeHead(response.statusCode,safe);response.pipe(res);
 });
 proxies.add(upstream);upstream.on('close',()=>proxies.delete(upstream));upstream.on('error',()=>{if(!res.headersSent)reply(res,502,{error:'O Mac não respondeu.'});else res.destroy();});
 upstream.setTimeout(200000,()=>upstream.destroy());res.on('close',()=>upstream.destroy());req.pipe(upstream);
 }
 async function stop(){
 revoke();clearTimeout(retry);retry=null;failures=0;
 if(child){
  const old=child;child=null;
  let exited=(old.exitCode!==undefined&&old.exitCode!==null)||!!old.signalCode,timer=null;
  const onExit=()=>{exited=true;clearTimeout(timer);};
  old.once?.('exit',onExit);
  try{old.kill('SIGTERM');}catch(error){reportError('stop',error);}
  if(!exited){timer=setTimeout(()=>{try{old.kill('SIGKILL');}catch{}},3000);timer.unref?.();}
  else old.off?.('exit',onExit);
 }
 if(server){const old=server;server=null;old.closeAllConnections();await new Promise(resolve=>old.close(resolve));}
 status='disabled';
 }
 function scheduleRetry(error){
 if(error)reportError('tunnel',error);
 if(closed||!config.enabled)return;
 failures++;
 if(failures>retryLimit){status='error';reportError('tunnel-limit',Error('Limite de reconexões do túnel atingido.'));return;}
 const delay=Math.min(capDelay,baseDelay*2**(failures-1));
 status='reconnecting';clearTimeout(retry);retry=setTimeout(launch,delay);retry.unref?.();
 }
 function launch(){
 clearTimeout(retry);retry=null;
 if(closed||!config.enabled||child)return;
 const binary=cloudflared();if(!binary){status='connector-missing';return;}
 let proc;
 try{
  fs.writeFileSync(tokenFile,config.tunnelToken,{mode:0o600});fs.chmodSync(tokenFile,0o600);
  status='connecting';
  proc=spawnTunnel(binary,['tunnel','--no-autoupdate','run','--token-file',tokenFile],{stdio:['ignore','ignore','pipe'],env:{PATH:process.env.PATH,HOME:process.env.HOME}});
  if(!proc||typeof proc.once!=='function')throw Error('Não foi possível iniciar o conector do túnel.');
 }catch(error){child=null;scheduleRetry(error);return;}
 child=proc;
 // Inspect only the readiness marker; raw connector output may contain private data.
 proc.stderr?.on('data',chunk=>{if(child===proc&&String(chunk).includes('Registered tunnel connection')){failures=0;status='connected';}});
 const ended=reason=>{if(child!==proc)return;child=null;scheduleRetry(reason instanceof Error?reason:Error('Conector do túnel encerrado.'));};proc.once('error',ended);proc.once('exit',ended);
 }
 async function start(){
 if(!config.enabled||closed)return;
 publicOrigin(config.origin);if(!config.passwordHash||!config.tunnelToken)throw Error('Configure uma senha e o túnel antes de ativar.');
 const created=http.createServer((req,res)=>{void handle(req,res).catch(error=>{reportError('request',error);if(!res.headersSent)reply(res,400,{error:'Requisição inválida.'});else res.destroy();});});
 created.requestTimeout=30000;created.headersTimeout=15000;
 await new Promise((resolve,reject)=>{created.once('error',reject);created.listen(port,'127.0.0.1',()=>{created.off('error',reject);resolve();});});
 if(closed){created.closeAllConnections();await new Promise(resolve=>created.close(resolve));return;}
 created.on('error',error=>reportError('server',error));
 server=created;launch();
 }
 function configure(input){const work=serial.then(async()=>{
  if(typeof input!=='object'||input===null)throw Error('Configuração inválida.');
  if(input.action==='install'){
   if(cloudflared())return getStatus();
   const brew=['/opt/homebrew/bin/brew','/usr/local/bin/brew'].find(p=>fs.existsSync(p));
   if(!brew)throw Error('Instale o Homebrew ou execute o instalador com --with-public-access.');
   await new Promise((resolve,reject)=>{const proc=spawn(brew,['install','cloudflared'],{stdio:'ignore',env:{...process.env,HOMEBREW_NO_AUTO_UPDATE:'1'},timeout:180000});proc.once('error',reject);proc.once('exit',code=>code===0?resolve():reject(Error('Não foi possível instalar o conector. Execute brew install cloudflared no Terminal.')));});
   if(config.enabled)launch();return getStatus();
  }
  const next={...config};if(input.enabled!==undefined){if(typeof input.enabled!=='boolean')throw Error('Configuração inválida.');next.enabled=input.enabled;}
  if(input.requireTailscalePassword!==undefined){if(typeof input.requireTailscalePassword!=='boolean')throw Error('Configuração inválida.');next.requireTailscalePassword=input.requireTailscalePassword;}
  if(input.origin!==undefined)next.origin=publicOrigin(input.origin);
  if(input.password)next.passwordHash=await hashPassword(input.password);
  if(input.tunnelToken){if(typeof input.tunnelToken!=='string'||! /^[A-Za-z0-9_+/=-]{40,4096}$/.test(input.tunnelToken))throw Error('Token do túnel inválido. Cole apenas o token, não o comando.');next.tunnelToken=input.tunnelToken;}
  if(next.requireTailscalePassword&&!next.passwordHash)throw Error('Defina uma senha antes de exigir autenticação no Tailscale.');
  if(next.enabled&&(!next.passwordHash||!next.origin||!next.tunnelToken))throw Error('Defina a URL, a senha e o token do túnel antes de ativar.');
  if(next.enabled&&!cloudflared())throw Error('Instale o conector Cloudflare no Mac antes de ativar.');
  await stop();save(next);try{await start();}catch(error){status='error';reportError('start',error);}
  return getStatus();
 });serial=work.catch(()=>{});return work;}
 return {status:getStatus,configure,revoke,async tailscaleGate(req,res,origin){if(!config.requireTailscalePassword)return false;return (await handle(req,res,{tailscale:true,origin}))!==false;},async start(){try{await start();}catch(error){status='error';reportError('start',error);}},async close(){closed=true;await serial;await stop();},handler:handle};
}
