import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import {EventEmitter} from 'node:events';
import {createPublicAccess, hashPassword} from '../public-access.mjs';
import {ensureInstallation} from '../configuration.mjs';
import {createLiveVoice} from '../live-voice.mjs';
import {createRecovery} from '../recovery.mjs';
import {virtualBrowser} from '../virtual-browser.mjs';
import {describeRoutine, routineSchedule} from '../dist/schedule.mjs';

const sampleHash = await hashPassword('synthetic test password 123');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('public-access: tunnel reconnects with bounded backoff, stops at retry limit, and redacts secrets', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-pa-retry-'));
 ensureInstallation(root);
 const tunnelToken = 'T'.repeat(80);
 const bridgeToken = 'B'.repeat(40);
 fs.writeFileSync(path.join(root, '.private/config.json'), JSON.stringify({
  publicAccess: {enabled: true, origin: 'https://test.example.com', passwordHash: sampleHash, tunnelToken},
 }));
 const errors = [];
 const launches = [];
 const manager = createPublicAccess({
  root,
  bridgePort: 4320,
  bridgeToken,
  port: 0,
  cloudflared: () => '/fixture/cloudflared',
  retryDelayMs: 5,
  maxRetryDelayMs: 25,
  maxRetries: 3,
  onError: entry => errors.push(entry),
  spawnTunnel: () => {
   const proc = new EventEmitter();
   proc.stderr = new EventEmitter();
   proc.kill = () => {};
   launches.push(Date.now());
   queueMicrotask(() => proc.emit('error', Error(`spawn failed with ${tunnelToken} and ${bridgeToken} at ${root}`)));
   return proc;
  },
 });
 t.after(async () => {
  await manager.close();
  fs.rmSync(root, {recursive: true, force: true});
 });
 await manager.start();
 await wait(120);
 assert.equal(launches.length, 4); // 1 initial + 3 retries
 assert.equal(manager.status().status, 'error');
 assert.ok(errors.some(e => e.stage === 'tunnel-limit'));
 for (const entry of errors) {
  assert.ok(!entry.message.includes(tunnelToken), 'must not leak tunnelToken');
  assert.ok(!entry.message.includes(bridgeToken), 'must not leak bridgeToken');
  assert.ok(!entry.message.includes(root), 'must not leak root path');
 }
});

test('public-access: synchronous spawn failure is caught, connected tunnel resets retry budget, and stop cancels retries', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-pa-reset-'));
 ensureInstallation(root);
 const tunnelToken = 'S'.repeat(80);
 fs.writeFileSync(path.join(root, '.private/config.json'), JSON.stringify({
  publicAccess: {enabled: true, origin: 'https://test.example.com', passwordHash: sampleHash, tunnelToken},
 }));
 let attempt = 0;
 const procs = [];
 const errors = [];
 const manager = createPublicAccess({
  root,
  bridgePort: 4320,
  bridgeToken: 'bridge-secret-token',
  port: 0,
  cloudflared: () => '/fixture/cloudflared',
  retryDelayMs: 5,
  maxRetryDelayMs: 10,
  maxRetries: 2,
  onError: entry => errors.push(entry),
  spawnTunnel: () => {
   attempt++;
   if (attempt === 1) throw Error(`sync spawn error ${tunnelToken}`);
   const proc = new EventEmitter();
   proc.stderr = new EventEmitter();
   proc.kill = () => { throw Error('ESRCH'); };
   procs.push(proc);
   return proc;
  },
 });
 t.after(async () => {
  await manager.close();
  fs.rmSync(root, {recursive: true, force: true});
 });
 await manager.start();
 // Attempt 1 threw synchronously and scheduled retry #1
 assert.equal(manager.status().status, 'reconnecting');
 await wait(30);
 assert.equal(attempt, 2);
 assert.equal(manager.status().status, 'connecting');
 // Tunnel reaches connected -> resets failure counter
 procs[0].stderr.emit('data', 'Registered tunnel connection');
 assert.equal(manager.status().status, 'connected');
 // Subsequent drop gets a fresh budget (doesn't immediately hit error)
 procs[0].emit('exit', 1);
 assert.equal(manager.status().status, 'reconnecting');
 await wait(30);
 assert.equal(attempt, 3);
 // Closing cancels any pending timer and tolerates throwing kill()
 await manager.close();
 assert.equal(manager.status().status, 'disabled');
 await wait(30);
 assert.equal(attempt, 3);
 assert.ok(errors.some(e => e.stage === 'tunnel'));
 assert.ok(errors.some(e => e.stage === 'stop'));
 for (const entry of errors) assert.ok(!entry.message.includes(tunnelToken));
});

test('public-access: corrupted config fails closed on boot and port conflict reports start error without leaking server', async t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-pa-corrupt-'));
 ensureInstallation(root);
 fs.writeFileSync(path.join(root, '.private/config.json'), '{"publicAccess":{"tunnelToken":"SECRET_CONFIG_FRAGMENT');
 const bootErrors = [];
 const broken = createPublicAccess({
  root,
  bridgePort: 4320,
  bridgeToken: 'bridge-secret-token',
  port: 0,
  onError: e => bootErrors.push(e),
 });
 assert.equal(broken.status().enabled, false);
 assert.equal(broken.status().status, 'error');
 assert.equal(bootErrors[0]?.stage, 'config');
 assert.equal(bootErrors[0]?.message, 'Configuração ilegível.');
 assert.ok(!bootErrors[0]?.message.includes('SECRET_CONFIG_FRAGMENT'));
 await broken.close();

 // Occupy a port to trigger EADDRINUSE on start()
 const blocker = http.createServer((_req, res) => res.end('busy'));
 await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
 t.after(async () => {
  blocker.closeAllConnections();
  await new Promise(resolve => blocker.close(resolve));
  fs.rmSync(root, {recursive: true, force: true});
 });
 fs.writeFileSync(path.join(root, '.private/config.json'), JSON.stringify({
  publicAccess: {enabled: true, origin: 'https://test.example.com', passwordHash: sampleHash, tunnelToken: 'C'.repeat(80)},
 }));
 const startErrors = [];
 const conflicted = createPublicAccess({
  root,
  bridgePort: 4320,
  bridgeToken: 'bridge-secret-token',
  port: blocker.address().port,
  cloudflared: () => '/fixture/cloudflared',
  onError: e => startErrors.push(e),
 });
 await conflicted.start();
 assert.equal(conflicted.status().status, 'error');
 assert.ok(startErrors.some(e => e.stage === 'start' && e.code === 'EADDRINUSE'));
 // Close must succeed cleanly because unlistening server was not stored
 await conflicted.close();
 assert.equal(conflicted.status().status, 'disabled');
});

test('live-voice: finish failure and hanging stop RPC never permanently wedge session state', async () => {
 const errors = [];
 let finishCount = 0;
 let live;
 live = createLiveVoice({
  rpc: async method => {
   if (method === 'thread/realtime/start') {
    queueMicrotask(() => live.event({method: 'thread/realtime/sdp', params: {threadId: 't1', sdp: 'v=0 answer'}}));
   }
   if (method === 'thread/realtime/stop') {
    return new Promise(() => {}); // hangs indefinitely
   }
  },
  begin: async () => ({id: 'j1', threadId: 't1'}),
  finish: async () => {
   finishCount++;
   if (finishCount === 1) throw Error('finish failed');
  },
  transcript: () => {},
  stopTimeoutMs: 15,
  onError: entry => errors.push(entry),
 });
 const first = await live.start({agentId: 'gm', sdp: 'v=0 offer'});
 await live.stop(first.sessionId);
 assert.equal(finishCount, 1);
 assert.ok(errors.some(e => e.stage === 'stop-rpc'));
 assert.ok(errors.some(e => e.stage === 'finish'));
 // Active lock was released despite both stop RPC timeout and finish() throw
 const second = await live.start({agentId: 'gm', sdp: 'v=0 offer'});
 assert.notEqual(second.sessionId, first.sessionId);
 await live.stop(second.sessionId);
 assert.equal(finishCount, 2);
});

test('live-voice: begin failure never calls finish(null) and tick times out hung begin', async () => {
 const finished = [];
 const failBegin = createLiveVoice({
  rpc: async () => {},
  begin: async () => { throw Error('begin exploded'); },
  finish: async job => finished.push(job),
  transcript: () => {},
 });
 await assert.rejects(failBegin.start({agentId: 'gm', sdp: 'v=0 offer'}), /begin exploded/);
 assert.deepEqual(finished, []);

 // Hung begin() gets timed out by tick() and cleans up late job
 let now = 0;
 let resolveBegin;
 const lateFinished = [];
 const hung = createLiveVoice({
  rpc: async () => {},
  begin: () => new Promise(resolve => { resolveBegin = resolve; }),
  finish: async (job, reason) => lateFinished.push({id: job.id, reason}),
  transcript: () => {},
  now: () => now,
  idleMs: 1000,
 });
 const pendingStart = hung.start({agentId: 'gm', sdp: 'v=0 offer'});
 now = 2000;
 hung.tick();
 await wait(10);
 resolveBegin({id: 'late-job', threadId: 't-late'});
 await assert.rejects(pendingStart, /Sessão de voz encerrada/);
 assert.deepEqual(lateFinished, [{id: 'late-job', reason: 'error'}]);

 // Synchronous throw from rpc('thread/realtime/start') leaves no unhandled rejection
 const syncFail = createLiveVoice({
  rpc: method => {
   if (method === 'thread/realtime/start') throw Error('sync rpc boom');
   return Promise.resolve();
  },
  begin: async () => ({id: 'j-sync', threadId: 't-sync'}),
  finish: async () => {},
  transcript: () => {},
 });
 await assert.rejects(syncFail.start({agentId: 'gm', sdp: 'v=0 offer'}), /sync rpc boom/);
});

test('recovery: surfaces interrupt failures safely, handles sync throws, and bounds hanging restart', async () => {
 const errors = [];
 const state = {
  jobs: [
   {id: 'j1', agentId: 'a', status: 'running'},
   {id: 'j2', agentId: 'a', status: 'running'},
  ],
 };
 let releaseRestart;
 let restartCalls = 0;
 const rec = createRecovery({
  state,
  agents: new Map([['a', {}]]),
  persist() {},
  interrupt: job => {
   if (job.id === 'j1') throw Error('secret internal stack');
   job.status = 'interrupted';
   return Promise.resolve();
  },
  restart: () => {
   restartCalls++;
   return new Promise(resolve => { releaseRestart = resolve; });
  },
  timeoutMs: 15,
  restartTimeoutMs: 20,
  onError: entry => errors.push(entry),
 });
 const preview = rec.preview({scope: 'agent', agentId: 'a'});
 const result = await rec.recover({scope: 'agent', agentId: 'a', confirmed: true, ...preview});
 assert.equal(result.stopped, 1);
 assert.equal(result.remaining, 1);
 assert.ok(result.error);
 assert.ok(!result.error.includes('secret internal stack'));
 assert.equal(rec.busy, false);
 assert.ok(errors.some(e => e.stage === 'interrupt' && e.jobId === 'j1'));

 // Global restart timeout releases busy lock, reports error, and blocks overlapping restarts until settled
 const allPreview = rec.preview({scope: 'all'});
 const allResult = await rec.recover({scope: 'all', confirmed: true, ...allPreview});
 assert.equal(allResult.reconnected, false);
 assert.ok(allResult.error);
 assert.equal(rec.busy, false);
 assert.ok(errors.some(e => e.stage === 'restart'));
 await assert.rejects(rec.recover({scope: 'all', confirmed: true, ...allPreview}), /reinicialização anterior/);
 assert.equal(restartCalls, 1);
 releaseRestart();
 await wait(5);
 const retryResult = await rec.recover({scope: 'all', confirmed: true, ...allPreview});
 assert.equal(retryResult.reconnected, false);
 assert.equal(restartCalls, 2);
 releaseRestart();
});

test('virtual-browser: attach handles close-before-open and timeout, drag preserves original error, and close cleans up', async () => {
 let mode = 'close';
 let failMove = false;
 let failRelease = false;
 let throwOnClose = false;
 let closedCount = 0;
 let killedCount = 0;
 class FakeSocket extends EventTarget {
  readyState = 1;
  constructor() {
   super();
   if (mode === 'close') {
    queueMicrotask(() => { this.readyState = 3; this.dispatchEvent(new Event('close')); });
   } else if (mode === 'open') {
    queueMicrotask(() => this.dispatchEvent(new Event('open')));
   }
   // mode === 'hang': never emits open/error/close
  }
  send(raw) {
   const {id, method, params} = JSON.parse(raw);
   if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && failMove) {
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({id, error: {message: 'move failed'}})})));
    return;
   }
   if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased' && failRelease) {
    queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({id, error: {message: 'release failed'}})})));
    return;
   }
   const result = method === 'Page.getFrameTree' ? {frameTree: {frame: {url: 'https://example.com'}}} : {};
   queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify({id, result})})));
  }
  close() {
   closedCount++;
   this.readyState = 3;
   if (throwOnClose) throw Error('socket close error');
  }
 }
 const child = new EventEmitter();
 child.exitCode = null;
 child.signalCode = null;
 child.kill = () => { killedCount++; };

 const browser = virtualBrowser('/test/profile', {
  fileSystem: {existsSync: () => true, mkdirSync: () => {}},
  spawnProcess: () => child,
  debugPort: async () => 9222,
  wait: async () => {},
  Socket: FakeSocket,
  connectTimeoutMs: 20,
  rpcTimeoutMs: 50,
  fetchURL: async url => ({
   ok: true,
   json: async () => url.endsWith('/json/version')
    ? {webSocketDebuggerUrl: 'ws://127.0.0.1:9222/browser'}
    : [{id: 'tab-1', type: 'page', title: 'Test', url: 'https://example.com', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/page'}],
  }),
 });

 // 1) Socket closing before open rejects immediately without deadlocking the queue
 await assert.rejects(browser.action({action: 'open'}, 'user'), /Falha ao conectar/);

 // 2) Hanging WebSocket times out via connectTimeoutMs and closes half-open socket
 mode = 'hang';
 await assert.rejects(browser.action({action: 'open'}, 'user'), /demorou para conectar/);
 assert.ok(closedCount >= 1);

 // 3) Queue remains healthy and subsequent open succeeds
 mode = 'open';
 const opened = await browser.action({action: 'open'}, 'user');
 assert.equal(opened.activeTargetId, 'tab-1');

 // 4) drag() preserves original mouseMoved error even if finally mouseReleased fails
 failMove = true;
 failRelease = true;
 await assert.rejects(browser.action({action: 'drag', x: 10, y: 10, toX: 100, toY: 100}, 'user'), /move failed/);

 // 5) close() still kills child even if socket.close() throws
 throwOnClose = true;
 assert.doesNotThrow(() => browser.close());
 assert.equal(killedCount, 1);
});

test('dist/schedule: describeRoutine handles invalid timestamps, invalid timezones, and null inputs safely', () => {
 assert.equal(routineSchedule(null), null);
 assert.equal(describeRoutine(null), 'Agendamento personalizado preservado');
 assert.equal(describeRoutine({schedule: {kind: 'once', at: 'invalid-date'}, timezone: 'UTC'}), 'Agendamento personalizado preservado');
 const fallbackZone = describeRoutine({schedule: {kind: 'once', at: '2027-01-15T12:00:00Z'}, timezone: 'Mars/Olympus'});
 assert.ok(fallbackZone.startsWith('Uma única vez · '));
});

test('dist/boot: clears probe timers on attach and backs off to a finite retry cap while offline', async () => {
 const source = fs.readFileSync(new URL('../dist/boot.js', import.meta.url), 'utf8');
 let nextId = 1;
 const activeTimers = new Map();
 const scheduledDelays = [];
 const handlers = {};
 const docHandlers = {};
 const nodes = {img: {removeAttribute(name) { delete this[name]; }}, h1: {}, p: {}, button: {}};
 const screen = {hidden: true, dataset: {}, querySelector: key => nodes[key]};
 const workspace = {};
 let fetchCalls = 0;

 const ctx = {
  document: {
   getElementById: () => screen,
   body: {dataset: {offline: 'true'}},
   documentElement: {lang: 'pt'},
   querySelector: () => workspace,
   addEventListener: (name, fn) => { docHandlers[name] = fn; },
   hidden: false,
  },
  navigator: {onLine: true, languages: ['pt-BR']},
  matchMedia: () => ({matches: true}),
  localStorage: {getItem: () => null},
  addEventListener: (name, fn) => { handlers[name] = fn; },
  setTimeout: (fn, ms) => {
   const id = nextId++;
   activeTimers.set(id, {fn, ms});
   if (ms !== 15000) scheduledDelays.push(ms);
   return id;
  },
  clearTimeout: id => { activeTimers.delete(id); },
  dispatchEvent() {},
  Event,
  AbortSignal,
  fetch: async () => { fetchCalls++; throw Error('offline'); },
  location: {hash: '', replace() {}},
 };

 vm.runInNewContext(source, ctx);
 // Run probe timers until boot stops rescheduling
 let guard = 0;
 while (guard < 50) {
  const probeEntry = [...activeTimers.entries()].find(([, entry]) => entry.ms !== 15000);
  if (!probeEntry) break;
  const [id, entry] = probeEntry;
  activeTimers.delete(id);
  entry.fn();
  await new Promise(resolve => setImmediate(resolve));
  guard++;
 }
 assert.equal(fetchCalls, 20);
 assert.deepEqual(scheduledDelays.slice(0, 5), [5000, 10000, 20000, 40000, 60000]);
 assert.equal(scheduledDelays.length, 20);

 // Manual retry and pageshow/focus reset backoff and schedule again; attach() clears all timers
 nodes.button.onclick();
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(fetchCalls, 21);
 assert.ok(activeTimers.size > 0);
 handlers.focus();
 await new Promise(resolve => setImmediate(resolve));
 assert.equal(fetchCalls, 22);
 ctx.CODEXBOT_BOOT.attach();
 assert.equal(activeTimers.size, 0);
});
