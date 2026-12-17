import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import * as lib from '../lib.mjs';

async function startTempServer(t) {
 const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-hardening-'));
 let child;
 t.after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
   const exited = new Promise(r => child.once('exit', r));
   child.kill('SIGTERM');
   await exited;
  }
  fs.rmSync(root, {recursive: true, force: true});
 });
 for (const name of fs.readdirSync(source).filter(n => n.endsWith('.mjs'))) {
  fs.copyFileSync(path.join(source, name), path.join(root, name));
 }
 for (const name of ['dist', 'builtin-skills']) {
  fs.cpSync(path.join(source, name), path.join(root, name), {recursive: true});
 }
 fs.symlinkSync(path.join(source, 'node_modules'), path.join(root, 'node_modules'), 'dir');
 const fake = path.join(root, 'fake-codex.cjs');
 fs.writeFileSync(
  fake,
  `#!${process.execPath}\nconst rl=require('readline').createInterface({input:process.stdin});rl.on('line',line=>{const x=JSON.parse(line);if(!x.id||!x.method)return;let result={};if(x.method==='model/list')result={data:[]};if(x.method==='account/read')result={account:{type:'chatgpt',planType:'test'}};process.stdout.write(JSON.stringify({id:x.id,result})+'\\n');});`,
  {mode: 0o700}
 );
 const listener = net.createServer();
 await new Promise(r => listener.listen(0, '127.0.0.1', r));
 const port = listener.address().port;
 await new Promise(r => listener.close(r));
 child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
  env: {...process.env, EQUIPE_CODEX: fake, CODEXBOT_PORT: String(port)},
  stdio: 'ignore'
 });
 let token;
 for (let i = 0; i < 100; i++) {
  try {
   token = fs.readFileSync(path.join(root, '.runtime/device-token'), 'utf8');
   await fetch(`http://127.0.0.1:${port}/health`);
   break;
  } catch {
   await delay(30);
  }
 }
 assert(token, 'server failed to start');
 return {root, port, token, child};
}

test('L4: httpErrorResponse sanitizes internal and filesystem errors while preserving domain errors', () => {
 assert.equal(typeof lib.httpErrorResponse, 'function');
 const syntheticPrivatePath = ['', 'Users', 'alice', '.private', 'secret.json'].join('/');
 const syntheticHomePath = ['', 'Users', 'alice', 'secret.txt'].join('/');
 const fsErr = Object.assign(new Error(`ENOENT: no such file or directory, open '${syntheticPrivatePath}'`), {
  code: 'ENOENT',
  errno: -2,
  syscall: 'open'
 });
 assert.deepEqual(lib.httpErrorResponse(fsErr), {status: 500, error: 'Erro interno do servidor.'});
 assert.deepEqual(lib.httpErrorResponse(new TypeError('Cannot read properties of undefined')), {status: 500, error: 'Erro interno do servidor.'});
 assert.deepEqual(lib.httpErrorResponse(new Error(`Falha ao ler ${syntheticHomePath}`)), {status: 500, error: 'Erro interno do servidor.'});
 assert.deepEqual(lib.httpErrorResponse(new Error(`Falha: '${syntheticHomePath}'`)), {status: 500, error: 'Erro interno do servidor.'});
 assert.deepEqual(lib.httpErrorResponse(new Error('Fila cheia.')), {status: 400, error: 'Fila cheia.'});
});

test('M2, M3, L3, L4: main server CSP, corrupt a2a-clients fail-closed, invalid JSON, and keep-alive shutdown', async t => {
 const {root, port, token, child} = await startTempServer(t);

 // M2: CSP on / and static assets
 const indexRes = await fetch(`http://127.0.0.1:${port}/`);
 assert.equal(indexRes.status, 200);
 const csp = indexRes.headers.get('content-security-policy') || '';
 assert.match(csp, /default-src 'self'/);
 assert.match(csp, /script-src 'self'/);
 assert.match(csp, /object-src 'none'/);
 assert.match(csp, /base-uri 'none'/);
 assert.match(csp, /frame-ancestors 'none'/);
 assert.match(csp, /img-src 'self'[^;]*blob:/);
 assert.match(csp, /frame-src 'self'[^;]*blob:/);

 const assetRes = await fetch(`http://127.0.0.1:${port}/app.js`);
 assert.equal(assetRes.status, 200);
 assert.match(assetRes.headers.get('content-security-policy') || '', /default-src 'self'/);

 // L3: corrupted a2a-clients.json fails closed with 401
 fs.writeFileSync(path.join(root, '.runtime/a2a-clients.json'), '{not-valid-json', {mode: 0o600});
 const a2aRes = await fetch(`http://127.0.0.1:${port}/a2a/general-manager`, {
  method: 'POST',
  headers: {
   Authorization: 'Bearer ' + 'a'.repeat(48),
   'Content-Type': 'application/json'
  },
  body: JSON.stringify({jsonrpc: '2.0', id: '1', method: 'GetTask', params: {id: 'x'}})
 });
 assert.equal(a2aRes.status, 401);

 // L4: invalid JSON returns 400 with clean message (no internal parser leak)
 const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/send`, {
  method: 'POST',
  headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
  body: '{bad-json'
 });
 assert.equal(badJsonRes.status, 400);
 const badJsonBody = await badJsonRes.json();
 assert.equal(badJsonBody.error, 'JSON inválido.');

 // M3: shutdown() closes active keep-alive connections and exits promptly on SIGTERM
 const agent = new http.Agent({keepAlive: true});
 await new Promise((resolve, reject) => {
  const req = http.get({host: '127.0.0.1', port, path: '/health', agent}, res => {
   res.resume();
   res.on('end', resolve);
  });
  req.on('error', reject);
 });
 const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));
 const started = Date.now();
 child.kill('SIGTERM');
 const result = await Promise.race([
  exitPromise,
  delay(2500).then(() => ({timeout: true}))
 ]);
 agent.destroy();
 assert.equal(result.timeout, undefined, 'server hung on SIGTERM with an open keep-alive connection');
 assert(Date.now() - started < 2500, 'shutdown took too long');
});
