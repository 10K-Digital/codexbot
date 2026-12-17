import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

function startAcpBridge(t, {baseUrl, tokenFile, buzzCli, extraEnv = {}}) {
 const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
 const child = spawn(process.execPath, [path.join(source, 'buzz-acp.mjs'), 'general-manager'], {
  env: {
   ...process.env,
   EQUIPE_A2A_URL: baseUrl,
   EQUIPE_A2A_TOKEN_FILE: tokenFile,
   EQUIPE_BUZZ_CLI: buzzCli,
   BUZZ_RELAY_URL: 'https://relay.example.test',
   BUZZ_PRIVATE_KEY: 'synthetic-test-key',
   ...extraEnv
  },
  stdio: ['pipe', 'pipe', 'pipe']
 });
 t.after(() => {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
 });
 const pending = new Map();
 const rl = readline.createInterface({input: child.stdout});
 rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && pending.has(msg.id)) {
   const resolve = pending.get(msg.id);
   pending.delete(msg.id);
   resolve(msg);
  }
 });
 let nextId = 1;
 const rpc = (method, params = {}) => new Promise(resolve => {
  const id = nextId++;
  pending.set(id, resolve);
  child.stdin.write(JSON.stringify({jsonrpc: '2.0', id, method, params}) + '\n');
 });
 return {child, rpc};
}

test('M4: publish() times out on a hanging buzz CLI and releases session busy state', async t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-buzz-timeout-'));
 t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
 const tokenFile = path.join(dir, 'token');
 fs.writeFileSync(tokenFile, 'synthetic-token');
 const hangingCli = path.join(dir, 'fake-buzz.cjs');
 fs.writeFileSync(hangingCli, `#!${process.execPath}\nsetInterval(()=>{}, 60000);\n`, {mode: 0o700});

 const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
   const rpcReq = JSON.parse(body);
   res.writeHead(200, {'Content-Type': 'application/json'});
   res.end(JSON.stringify({
    jsonrpc: '2.0',
    id: rpcReq.id,
    result: {
     task: {
      id: 'task-1',
      contextId: 'ctx-1',
      status: {state: 'TASK_STATE_COMPLETED'},
      artifacts: [{parts: [{text: 'Resposta pronta'}]}]
     }
    }
   }));
  });
 });
 await new Promise(r => server.listen(0, '127.0.0.1', r));
 t.after(() => new Promise(r => server.close(r)));
 const baseUrl = `http://127.0.0.1:${server.address().port}`;

 const {rpc} = startAcpBridge(t, {
  baseUrl,
  tokenFile,
  buzzCli: hangingCli,
  extraEnv: {EQUIPE_BUZZ_PUBLISH_TIMEOUT_MS: '150'}
 });
 const {result: {sessionId}} = await rpc('session/new');
 const promptText = '<context>\nChannel: general (#11111111-2222-3333-4444-555555555555)\n</context>\nOi';
 const first = await rpc('session/prompt', {sessionId, prompt: [{type: 'text', text: promptText}]});
 assert(first.error, 'expected publish timeout error');
 assert.match(first.error.message, /Tempo esgotado|publicar/i);

 // Session must not remain permanently busy
 const second = await rpc('session/prompt', {sessionId, prompt: [{type: 'text', text: 'Sem contexto'}]});
 assert.equal(second.error, undefined, JSON.stringify(second.error));
 assert.equal(second.result.stopReason, 'end_turn');
});

test('M4: GetTask polling retries transient failures and enforces max polling duration', async t => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-buzz-poll-'));
 t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
 const tokenFile = path.join(dir, 'token');
 fs.writeFileSync(tokenFile, 'synthetic-token');
 const okCli = path.join(dir, 'ok-buzz.cjs');
 fs.writeFileSync(okCli, `#!${process.execPath}\nprocess.exit(0);\n`, {mode: 0o700});

 let mode = 'retry-then-complete';
 let getTaskCalls = 0;
 const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
   const rpcReq = JSON.parse(body);
   if (rpcReq.method === 'SendMessage') {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
     jsonrpc: '2.0',
     id: rpcReq.id,
     result: {task: {id: 'task-poll', contextId: 'ctx-poll', status: {state: 'TASK_STATE_WORKING'}}}
    }));
    return;
   }
   if (rpcReq.method === 'GetTask') {
    getTaskCalls++;
    if (mode === 'retry-then-complete') {
     if (getTaskCalls <= 2) {
      res.writeHead(503, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({error: {message: 'Temporarily unavailable'}}));
      return;
     }
     res.writeHead(200, {'Content-Type': 'application/json'});
     res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: rpcReq.id,
      result: {
       id: 'task-poll',
       contextId: 'ctx-poll',
       status: {state: 'TASK_STATE_COMPLETED'},
       artifacts: [{parts: [{text: 'Recuperado'}]}]
      }
     }));
     return;
    }
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
     jsonrpc: '2.0',
     id: rpcReq.id,
     result: {id: 'task-poll', contextId: 'ctx-poll', status: {state: 'TASK_STATE_WORKING'}}
    }));
   }
  });
 });
 await new Promise(r => server.listen(0, '127.0.0.1', r));
 t.after(() => new Promise(r => server.close(r)));
 const baseUrl = `http://127.0.0.1:${server.address().port}`;

 const {rpc} = startAcpBridge(t, {
  baseUrl,
  tokenFile,
  buzzCli: okCli,
  extraEnv: {
   EQUIPE_A2A_POLL_INTERVAL_MS: '20',
   EQUIPE_A2A_POLL_RETRY_BASE_MS: '15',
   EQUIPE_A2A_POLL_MAX_RETRIES: '3',
   EQUIPE_A2A_POLL_TIMEOUT_MS: '180'
  }
 });
 const {result: {sessionId}} = await rpc('session/new');

 // 1) Recovers from 2 transient GetTask errors
 const recovered = await rpc('session/prompt', {sessionId, prompt: [{type: 'text', text: 'Teste retry'}]});
 assert.equal(recovered.error, undefined, JSON.stringify(recovered.error));
 assert.equal(recovered.result.stopReason, 'end_turn');
 assert.equal(getTaskCalls, 3);

 // 2) Times out when task stays WORKING past EQUIPE_A2A_POLL_TIMEOUT_MS
 mode = 'never-complete';
 const timedOut = await rpc('session/prompt', {sessionId, prompt: [{type: 'text', text: 'Teste timeout'}]});
 assert(timedOut.error, 'expected GetTask polling timeout error');
 assert.match(timedOut.error.message, /Tempo limite/i);
});
