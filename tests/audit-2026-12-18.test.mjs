import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {createAttachmentStore} from '../attachments.mjs';
import {virtualBrowser} from '../virtual-browser.mjs';
import {management} from '../management.mjs';
import {createLiveVoice} from '../live-voice.mjs';
import {createRecovery} from '../recovery.mjs';

test('attachments: upload rolls back record and file if persist throws', async () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-att-rollback-'));
 try {
  const records = {};
  const store = createAttachmentStore({
   directory: dir,
   records,
   persist() { throw new Error('disk full'); },
  });
  await assert.rejects(
   store.upload([Buffer.from('hello world')], 'note.txt'),
   /disk full/
  );
  assert.deepEqual(Object.keys(records), []);
  assert.deepEqual(fs.readdirSync(dir), []);
 } finally {
  fs.rmSync(dir, {recursive: true, force: true});
 }
});

test('attachments: serve returns 404 for missing file and ignores invalid frameOrigins', async () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-att-serve-'));
 try {
  const records = {};
  const store = createAttachmentStore({
   directory: dir,
   records,
   persist() {},
   frameOrigins: ['not-a-url', 'file:///etc/passwd', 'https://example.com/path'],
  });
  const saved = await store.upload([Buffer.from('abc')], 'hello.txt');
  const headers = new Map();
  let status = null;
  let ended = false;
  const makeRes = () => ({
   setHeader(k, v) { headers.set(k, v); },
   removeHeader() {},
   writeHead(code) { status = code; },
   end() { ended = true; },
  });

  // HEAD request succeeds with sanitized frame-ancestors
  store.serve({method: 'HEAD', url: '/files/' + saved.id, headers: {}}, makeRes(), saved.id);
  assert.equal(status, 200);
  assert.equal(ended, true);
  assert.equal(
   headers.get('Content-Security-Policy'),
   "default-src 'none'; sandbox; frame-ancestors 'self' https://example.com"
  );

  // Removing the file on disk yields clean 404 on serve and clean error on materialize
  fs.rmSync(path.join(dir, saved.id), {force: true});
  status = null;
  ended = false;
  store.serve({method: 'GET', url: '/files/' + saved.id, headers: {}}, makeRes(), saved.id);
  assert.equal(status, 404);
  assert.equal(ended, true);
  assert.throws(
   () => store.materialize([saved.id], 'owner', dir),
   (err) => err.message === 'Anexo não encontrado.' && !err.message.includes(dir)
  );
 } finally {
  fs.rmSync(dir, {recursive: true, force: true});
 }
});

test('virtualBrowser: malformed CDP messages do not crash and send errors fail cleanly', async () => {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-vb-'));
 try {
  let socketInstance = null;
  let failSend = false;
  class FakeSocket extends EventTarget {
   constructor() {
    super();
    this.readyState = 1;
    socketInstance = this;
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
   }
   send(raw) {
    if (failSend) throw new Error('EPIPE');
    const msg = JSON.parse(raw);
    const result = msg.method === 'Page.getFrameTree'
     ? {frameTree: {frame: {url: 'https://example.com'}}}
     : {};
    queueMicrotask(() => {
     this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({id: msg.id, result})}));
    });
   }
   close() { this.readyState = 3; }
  }
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => { child.exitCode = 0; };

  const browser = virtualBrowser(dir, {
   spawnProcess: () => child,
   fileSystem: {existsSync: () => true, mkdirSync: () => {}},
   debugPort: async () => 9222,
   wait: async () => {},
   Socket: FakeSocket,
   fetchURL: async (url) => ({
    ok: true,
    json: async () => url.endsWith('/json/version')
     ? {webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1'}
     : [{id: 'tab-1', type: 'page', title: 'Example', url: 'https://example.com', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1'}],
   }),
  });

  const opened = await browser.action({action: 'open'}, 'user');
  assert.equal(opened.activeTargetId, 'tab-1');

  // Malformed JSON and incomplete CDP payloads should not throw
  assert.doesNotThrow(() => {
   socketInstance.dispatchEvent(new MessageEvent('message', {data: '{invalid-json'}));
   socketInstance.dispatchEvent(new MessageEvent('message', {data: 'null'}));
   socketInstance.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({method: 'Network.responseReceived'})}));
   socketInstance.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({method: 'Page.frameNavigated', params: {}})}));
  });

  // Synchronous socket.send failure rejects cleanly without leaking raw error
  failSend = true;
  await assert.rejects(
   browser.action({action: 'status'}, 'user'),
   /Navegador desconectado/
  );
  browser.close();
 } finally {
  fs.rmSync(dir, {recursive: true, force: true});
 }
});

test('management: readSkill hides filesystem paths and deleteSkill rolls back on save failure', () => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-mgmt-'));
 try {
  fs.mkdirSync(path.join(root, '.private'), {recursive: true});
  const missingPath = path.join(root, '.private/skills/ghost/SKILL.md');
  const catalog = {
   agents: [{id: 'gm', name: 'GM', description: 'desc', skills: ['ghost'], browser: false}],
   skills: [{id: 'ghost', name: 'Ghost', description: 'desc', path: missingPath}],
   routines: [],
  };
  const state = {routines: [], messageThreads: [], channels: [], jobs: []};
  const byAgent = new Map(catalog.agents.map(a => [a.id, a]));
  const mgmt = management({catalog, state, root, persist() {}, byAgent, resetAgent() {}});

  // readSkill throws clean message without leaking internal path
  assert.throws(
   () => mgmt.readSkill('ghost'),
   (err) => err.message === 'As instruções da skill não estão disponíveis.' && !err.message.includes(root)
  );
  // migrateImportedSkills skips skills with missing files instead of aborting boot
  assert.equal(mgmt.migrateImportedSkills(), 0);

  // Make .private/catalog.json a directory so save() fails deterministically
  fs.mkdirSync(path.join(root, '.private/catalog.json'));
  assert.throws(() => mgmt.deleteSkill({id: 'ghost'}));
  assert.equal(catalog.skills.length, 1);
  assert.deepEqual(catalog.agents[0].skills, ['ghost']);
  assert.deepEqual(fs.readdirSync(path.join(root, '.private')).filter(n => n.endsWith('.tmp')), []);
 } finally {
  fs.rmSync(root, {recursive: true, force: true});
 }
});

test('liveVoice: ignores null/malformed events and empty SDP payloads', async () => {
 let live;
 live = createLiveVoice({
  rpc: async (method) => {
   if (method === 'thread/realtime/start') {
    queueMicrotask(() => {
     live.event({method: 'thread/realtime/sdp', params: {threadId: 't1', sdp: ''}});
     live.event({method: 'thread/realtime/sdp', params: {threadId: 't1', sdp: 'v=0 valid'}});
    });
   }
  },
  begin: async () => ({id: 'j1', threadId: 't1'}),
  finish: async () => {},
  transcript: () => {},
 });
 assert.equal(live.event(null), false);
 assert.equal(live.event({}), false);
 const session = await live.start({agentId: 'gm', sdp: 'v=0 offer'});
 assert.equal(session.sdp, 'v=0 valid');
 await live.stop(session.sessionId);
});

test('recovery: rejects null or non-object inputs with clean validation errors', async () => {
 const recovery = createRecovery({
  state: {jobs: []},
  agents: new Map([['a', {}]]),
  persist() {},
  interrupt: async () => {},
  restart: async () => {},
 });
 assert.throws(() => recovery.preview(null), /Escolha um agente válido/);
 assert.throws(() => recovery.preview('x'), /Escolha um agente válido/);
 await assert.rejects(recovery.recover(null), /Escolha um agente válido/);
 await assert.rejects(recovery.recover(42), /Escolha um agente válido/);
});
