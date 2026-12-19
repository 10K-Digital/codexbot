import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {browserClipboardAction} from '../browser-clipboard.mjs';
import {readConfiguration} from '../configuration.mjs';
import {byteRange,fileType,createAttachmentStore} from '../attachments.mjs';
import {contextWindow,searchHistory,createMessageThreads} from '../context.mjs';
import {management,resolveTargets} from '../management.mjs';

test('browserClipboardAction rejects null/non-object input and Object.prototype action keys, while preserving copy/paste RPCs', async () => {
  const rpcEvents = [];
  let copied = 'copied-text';
  const ctx = {
    actor: 'user',
    rpc: async (method, params) => { rpcEvents.push({method, params}); },
    clipboard: {read: async () => copied, write: async (v) => { copied = v; }},
  };
  await assert.rejects(() => browserClipboardAction(null, ctx), /Ação de clipboard inválida/);
  await assert.rejects(() => browserClipboardAction('clipboardCopy', ctx), /Ação de clipboard inválida/);
  await assert.rejects(() => browserClipboardAction({action: 'toString'}, ctx), /Ação de clipboard inválida/);
  await assert.rejects(() => browserClipboardAction({action: 'constructor'}, ctx), /Ação de clipboard inválida/);
  assert.equal(rpcEvents.length, 0);

  const copyRes = await browserClipboardAction({action: 'clipboardCopy'}, ctx);
  assert.deepEqual(copyRes, {text: 'copied-text'});
  assert.equal(rpcEvents.length, 2);

  rpcEvents.length = 0;
  const pasteRes = await browserClipboardAction({action: 'clipboardPaste', text: 'hello'}, ctx);
  assert.deepEqual(pasteRes, {ok: true});
  assert.equal(copied, 'hello');
  assert.equal(rpcEvents.length, 2);
});

test('readConfiguration returns defaults when missing and rejects malformed JSON, non-object JSON, and invalid origin types cleanly', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-config-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  assert.deepEqual(readConfiguration(root), {displayName: ''});

  const dir = path.join(root, '.private');
  fs.mkdirSync(dir, {recursive: true});
  const file = path.join(dir, 'config.json');

  fs.writeFileSync(file, '{not-json');
  assert.throws(() => readConfiguration(root), /Invalid configuration JSON/);

  fs.writeFileSync(file, 'null');
  assert.throws(() => readConfiguration(root), /Configuration must be a JSON object/);

  fs.writeFileSync(file, '[]');
  assert.throws(() => readConfiguration(root), /Configuration must be a JSON object/);

  fs.writeFileSync(file, JSON.stringify({siteOrigin: 12345}));
  assert.throws(() => readConfiguration(root), /siteOrigin must be an HTTPS origin/);

  fs.writeFileSync(file, JSON.stringify({remoteOrigin: 'not a url'}));
  assert.throws(() => readConfiguration(root), /remoteOrigin must be an HTTPS origin/);
});

test('attachments: fileType, byteRange and materialize reject invalid inputs cleanly', (t) => {
  assert.equal(fileType(null, null), 'application/octet-stream');
  const sliced = new Uint8Array(Buffer.from('XXhello')).subarray(2);
  assert.equal(fileType('notes.txt', sliced), 'text/plain');

  assert.throws(() => byteRange(['bytes=0-1'], 10), /Range inválido/);
  assert.throws(() => byteRange('bytes=0-1', -1), /Range inválido/);
  assert.throws(() => byteRange('bytes=0-1', Number.NaN), /Range inválido/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-att-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const store = createAttachmentStore({directory: dir, records: {}, persist: () => {}});
  assert.throws(() => store.materialize('not-an-array', 'owner', dir), /Anexos inválidos/);
});

test('context: contextWindow, searchHistory and createMessageThreads handle invalid inputs and persist rollback', () => {
  const win = contextWindow(
    [null, {id: 'm1', role: 'user', text: 'ola', attachments: [null, {id: 'a1', name: 'f.txt'}]}],
    {root: {id: 'r1', role: 'user', text: 42, attachments: [null]}, limits: null},
  );
  assert.equal(win.included, 1);
  assert.match(win.text, /"text":"42"/);
  assert.match(win.text, /"id":"a1"/);

  assert.throws(() => searchHistory([], null), /Busca inválida/);
  assert.throws(() => searchHistory([], []), /Busca inválida/);
  const found = searchHistory([null, {id: 'm1', role: 'user', text: 12345}], {query: '234'});
  assert.equal(found.results.length, 1);

  const state = {messages: [{id: 'm1', role: 'user', agentId: 'a1', text: 'hello'}], messageThreads: []};
  const threads = createMessageThreads({state, persist: () => { throw new Error('disk full'); }});
  assert.throws(() => threads.create('m1'), /disk full/);
  assert.equal(state.messageThreads.length, 0);
});

test('management: rejects null/non-object inputs, non-array channel members, and rolls back create and update on save/persist failure', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-mgmt-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  fs.mkdirSync(path.join(root, '.private'), {recursive: true});
  // Intentionally omit `browser` key on existing agent to verify update rollback deletes newly added keys
  const catalog = {agents: [{id: 'gm', name: 'GM', description: 'desc', skills: []}], skills: [], routines: []};
  const byAgent = new Map(catalog.agents.map(a => [a.id, a]));
  let failPersist = false;
  let resetCalls = 0;
  const state = {channels: [], routines: [], jobs: [], messageThreads: []};
  const api = management({
    catalog,
    state,
    root,
    persist: () => { if (failPersist) throw new Error('persist failed'); },
    byAgent,
    resetAgent: () => { resetCalls++; },
  });

  assert.throws(() => api.agent(null), /Dados inválidos/);
  assert.throws(() => api.deleteAgent(null), /Agente não encontrado/);
  assert.throws(() => api.skill(null), /Dados inválidos/);
  assert.throws(() => api.deleteSkill(null), /Skill não encontrada/);
  assert.throws(() => api.channel(null), /Dados inválidos/);
  assert.throws(() => api.channel({name: 'Ops', members: 'gm'}), /Selecione entre 1 e 20 agentes válidos/);
  assert.throws(() => api.installNativeSkill(null), /Skill nativa desconhecida/);
  assert.deepEqual(resolveTargets(null, null, ['gm']), ['gm']);

  // Create a skill and a channel successfully first so we can test update rollbacks
  const createdSkill = api.skill({name: 'Skill0', description: 'd0', instructions: 'original instructions'});
  const createdChannel = api.channel({name: 'Chan0', members: ['gm']});

  // Channel create & update rollback when persist throws
  failPersist = true;
  assert.throws(() => api.channel({name: 'Ops', members: ['gm']}), /persist failed/);
  assert.equal(state.channels.length, 1);
  assert.throws(() => api.channel({id: createdChannel.id, name: 'Chan0-Updated', members: ['gm']}), /persist failed/);
  assert.equal(state.channels[0].name, 'Chan0');
  failPersist = false;

  // Force catalog save failure (EISDIR)
  const tmpDir = path.join(root, '.private/catalog.json.tmp');
  fs.mkdirSync(tmpDir);

  // Agent create rollback + resetAgent not called
  assert.throws(() => api.agent({name: 'Novo', description: 'desc'}), (e) => e.code === 'EISDIR');
  assert.equal(catalog.agents.length, 1);
  assert.equal(byAgent.has('novo'), false);
  assert.equal(resetCalls, 0);

  // Agent update rollback: removes newly added `browser` key and does not call resetAgent
  assert.throws(() => api.agent({id: 'gm', name: 'GM2', description: 'desc2', browser: true}), (e) => e.code === 'EISDIR');
  assert.equal(catalog.agents[0].name, 'GM');
  assert.equal(Object.hasOwn(catalog.agents[0], 'browser'), false);
  assert.equal(resetCalls, 0);

  // Skill create rollback: removes catalog entry and orphan skill directory
  assert.throws(() => api.skill({name: 'Skill1', description: 'desc', instructions: 'do stuff'}), (e) => e.code === 'EISDIR');
  assert.equal(catalog.skills.length, 1);
  assert.equal(fs.existsSync(path.join(root, '.private/skills/skill1')), false);

  // Skill update rollback: restores catalog entry AND SKILL.md content on disk
  assert.throws(() => api.skill({id: createdSkill.id, name: 'Skill0-Updated', description: 'd1', instructions: 'new instructions'}), (e) => e.code === 'EISDIR');
  assert.equal(catalog.skills[0].name, 'Skill0');
  assert.equal(fs.readFileSync(path.join(root, '.private/skills', createdSkill.id, 'SKILL.md'), 'utf8'), 'original instructions');
});
