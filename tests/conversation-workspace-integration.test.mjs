import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createConversationOrganization } from '../conversation-organization.mjs';
import { buildConversationExport } from '../conversation-export.mjs';
import {
  buildConversationItems,
  filterAndSortConversations,
  normalizeClientOrganization,
  setupConversationOrganization,
} from '../dist/conversation-organization.mjs';
import { createPromptStore, fillVariables, insertPromptText } from '../dist/prompt-library.mjs';
import { openExportDialog } from '../dist/export-dialog.mjs';

function makeDomNode(tag, attrs = {}, text = '') {
  const listeners = new Map();
  const children = [];
  const node = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    dataset: {},
    style: {},
    className: attrs.class || '',
    type: attrs.type || '',
    value: attrs.value || '',
    checked: false,
    disabled: false,
    hidden: false,
    textContent: text,
    children,
    parentNode: null,
    get childElementCount() {
      return children.length;
    },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'class') this.className = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
    removeAttribute(k) {
      delete this.attrs[k];
    },
    append(...items) {
      for (const item of items) {
        if (item == null) continue;
        if (typeof item === 'string') {
          this.textContent += item;
        } else {
          item.parentNode = this;
          children.push(item);
        }
      }
    },
    replaceChildren(...items) {
      children.length = 0;
      this.append(...items);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) fn(event);
      if (event.type === 'change' && typeof this.onchange === 'function') this.onchange(event);
      if (event.type === 'click' && typeof this.onclick === 'function') this.onclick(event);
    },
    click() {
      if (this.disabled) return;
      this.dispatchEvent({ type: 'click', preventDefault() {} });
    },
    focus() {
      globalThis.document.activeElement = this;
    },
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    querySelector(selector) {
      const match = selector.match(/^\[data-org-focus="([^"]+)"\]$/);
      if (!match) return null;
      const wanted = match[1];
      const stack = [...children];
      while (stack.length) {
        const cur = stack.shift();
        if (cur.dataset?.orgFocus === wanted) return cur;
        if (cur.children?.length) stack.push(...cur.children);
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  return node;
}

function createFakeDom() {
  const el = (tag, attrs = {}, text = '') => makeDomNode(tag, attrs, text);
  const button = (label, onclick, cls = '') => {
    const b = el('button', { type: 'button', class: cls }, label);
    b.onclick = onclick;
    return b;
  };
  const icon = (name) => el('svg', { 'data-icon': name });
  const t = (str, vars = {}) =>
    String(str).replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
  return { el, button, icon, t };
}

test('integrated flow: organize conversations, insert prompt without auto-send, and export selected conversations with secret redaction', async () => {
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  globalThis.document = { activeElement: null };
  globalThis.CSS = { escape: (s) => String(s) };

  try {
    const { el, button, icon, t } = createFakeDom();
    const state = {
      agents: [
        { id: 'alpha', name: 'Alpha Analyst' },
        { id: 'beta', name: 'Beta Builder' },
      ],
      channels: [{ id: 'ops', name: 'Ops Room', members: ['alpha', 'beta'] }],
      messageThreads: [],
      jobs: [{ id: 'job-a2a', a2a: true }],
      messages: [
        {
          id: 'm1',
          agentId: 'alpha',
          conversationId: 'alpha',
          role: 'user',
          text: 'Check status with token=' + 'ghp_' + '1234567890abcdef'.repeat(2) + '1234',
          createdAt: '2026-12-30T10:00:00.000Z',
        },
        {
          id: 'm2',
          agentId: 'alpha',
          conversationId: 'alpha',
          role: 'assistant',
          text: 'All green.',
          createdAt: '2026-12-30T10:01:00.000Z',
        },
        {
          id: 'm-a2a',
          agentId: 'alpha',
          conversationId: 'alpha',
          jobId: 'job-a2a',
          role: 'assistant',
          text: 'Internal A2A message must stay isolated',
          createdAt: '2026-12-30T10:02:00.000Z',
        },
        {
          id: 'm3',
          agentId: 'beta',
          conversationId: 'channel:ops',
          role: 'user',
          text: 'Deploy checklist ready',
          createdAt: '2026-12-30T10:05:00.000Z',
        },
      ],
      conversationOrganization: undefined, // legacy state without organization
    };

    const orgBackend = createConversationOrganization({
      state,
      hasConversation: (id) =>
        state.agents.some((a) => a.id === id) ||
        state.channels.some((c) => `channel:${c.id}` === id),
      persist: () => {},
    });

    // 1. Organize: create folder, move, pin, and filter
    const created = orgBackend.handleAction({ action: 'create-folder', name: 'Prioridades' });
    const folderId = created.folder.id;
    orgBackend.handleAction({
      action: 'move',
      conversationIds: ['alpha', 'channel:ops'],
      folderId,
    });
    orgBackend.handleAction({ action: 'pin', conversationIds: ['alpha'], pinned: true });

    const normalized = normalizeClientOrganization(state.conversationOrganization);
    const items = buildConversationItems(state, normalized);
    const filtered = filterAndSortConversations(items, {
      query: '',
      view: 'folder',
      folderId,
      locale: 'pt',
    });
    assert.deepEqual(
      filtered.map((i) => i.id),
      ['alpha', 'channel:ops']
    );
    assert.equal(filtered[0].pinned, true);

    // 2. Prompt library: create template, fill variable, insert into composer without auto-submit
    const memStorage = new Map();
    const storage = {
      getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
      setItem: (k, v) => memStorage.set(k, String(v)),
    };
    const store = createPromptStore(storage);
    const savedPrompt = store.create({
      title: 'Resumo de pasta',
      category: 'Operações',
      tags: ['resumo'],
      content: 'Resuma o andamento de {{projeto}} sem expor segredos.',
      favorite: true,
    });
    const filled = fillVariables(savedPrompt.content, { projeto: 'Prioridades' });
    let submitted = false;
    const composer = {
      value: 'Contexto inicial: ',
      selectionStart: 18,
      selectionEnd: 18,
      requestSubmit() {
        submitted = true;
      },
    };
    const inserted = insertPromptText(composer.value, filled, composer.selectionStart, composer.selectionEnd);
    composer.value = inserted.value;
    assert.equal(inserted.truncated, false);
    assert.equal(composer.value, 'Contexto inicial: Resuma o andamento de Prioridades sem expor segredos.');
    assert.equal(submitted, false, 'inserting a prompt must never auto-submit');

    // 3. Batch selection in organization bar -> Export button -> openExportDialog pre-selected
    let openedDialogTitle = '';
    let exportRequestPayload = null;
    const exportApi = async (route, body) => {
      if (route === 'export') {
        exportRequestPayload = body;
        return buildConversationExport({
          state,
          agents: state.agents,
          ...body,
        });
      }
      throw new Error(`Unexpected route: ${route}`);
    };

    const orgUI = setupConversationOrganization({
      api: async () => ({}),
      el,
      button,
      icon,
      t,
      toast: () => {},
      openDialog: () => {},
      closeDialog: () => {},
      refresh: async () => {},
      getState: () => state,
      onStateChange: () => {},
      onExportSelected: (ids) => {
        openExportDialog({
          state,
          selected: 'beta',
          initialConversationIds: ids,
          getConversationMessages: (id) =>
            state.messages.filter((m) => (m.conversationId || m.agentId) === id),
          api: exportApi,
          el,
          button,
          t,
          openDialog: (title) => {
            openedDialogTitle = title;
          },
          toast: () => {},
        });
      },
      storage,
    });

    const container = el('div');
    orgUI.toggleBatchMode(true);
    orgUI.toggleBatchSelection('alpha');
    orgUI.toggleBatchSelection('channel:ops');
    orgUI.renderControls(container, items, normalized, ['alpha', 'channel:ops']);

    const batchExportBtn = container.querySelector('[data-org-focus="batch-export"]');
    assert.ok(batchExportBtn, 'batch export button should be rendered');
    assert.equal(batchExportBtn.disabled, false);

    batchExportBtn.click();
    // Wait a tick for initial preview generation inside openExportDialog
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(openedDialogTitle, 'Exportar conversas');
    assert.deepEqual(exportRequestPayload.conversationIds, ['alpha', 'channel:ops']);
    assert.equal(exportRequestPayload.redactSecrets, true);

    const exported = buildConversationExport({
      state,
      agents: state.agents,
      conversationIds: ['alpha', 'channel:ops'],
      format: 'markdown',
      redactSecrets: true,
    });
    assert.match(exported.content, /\[REDACTED\]/);
    assert.doesNotMatch(exported.content, /1234567890abcdef1234567890abcdef/);
    assert.doesNotMatch(exported.content, /Internal A2A message must stay isolated/);
    assert.match(exported.content, /Deploy checklist ready/);
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});

test('batch move select preserves chosen folder across re-renders and restores focus safely', () => {
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  globalThis.document = { activeElement: null };
  globalThis.CSS = { escape: (s) => String(s) };

  try {
    const { el, button, icon, t } = createFakeDom();
    const state = {
      agents: [
        { id: 'a1', name: 'A1' },
        { id: 'a2', name: 'A2' },
      ],
      channels: [],
      messageThreads: [],
      conversationOrganization: {
        version: 1,
        folders: [{ id: 'f1', name: 'Trabalho' }],
        conversations: {},
      },
    };
    const org = normalizeClientOrganization(state.conversationOrganization);
    const items = buildConversationItems(state, org);
    const orgUI = setupConversationOrganization({
      api: async () => ({}),
      el,
      button,
      icon,
      t,
      toast: () => {},
      openDialog: () => {},
      closeDialog: () => {},
      refresh: async () => {},
      getState: () => state,
      onStateChange: () => {},
      storage: { getItem: () => null, setItem: () => {} },
    });

    const container = el('div');
    orgUI.toggleBatchMode(true);
    orgUI.toggleBatchSelection('a1');
    orgUI.renderControls(container, items, org, ['a1', 'a2']);

    const select = container.querySelector('[data-org-focus="batch-select"]');
    select.value = 'f1';
    select.dispatchEvent({ type: 'change' });

    // Selecting another conversation re-renders controls; folder choice must persist
    orgUI.toggleBatchSelection('a2');
    orgUI.renderControls(container, items, org, ['a1', 'a2']);
    const rerenderedSelect = container.querySelector('[data-org-focus="batch-select"]');
    assert.equal(rerenderedSelect.value, 'f1');

    // Focus on batch-pin, then clear selection -> focus should fall back to batch-toggle
    const pinBtn = container.querySelector('[data-org-focus="batch-pin"]');
    pinBtn.focus();
    orgUI.clearBatchSelection();
    orgUI.renderControls(container, items, org, ['a1', 'a2']);
    assert.equal(globalThis.document.activeElement?.dataset?.orgFocus, 'batch-toggle');
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});

test('HTTP integration: auth isolation and combined organization + export endpoints', async (t) => {
  const source = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-int-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await exited;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  for (const name of fs.readdirSync(source).filter((n) => n.endsWith('.mjs'))) {
    fs.copyFileSync(path.join(source, name), path.join(tmpDir, name));
  }
  for (const name of ['dist', 'builtin-skills']) {
    fs.cpSync(path.join(source, name), path.join(tmpDir, name), { recursive: true });
  }
  fs.symlinkSync(path.join(source, 'node_modules'), path.join(tmpDir, 'node_modules'), 'dir');

  const fake = path.join(tmpDir, 'fake-codex.cjs');
  fs.writeFileSync(
    fake,
    `#!${process.execPath}\nconst rl=require('readline').createInterface({input:process.stdin});rl.on('line',line=>{const x=JSON.parse(line);if(!x.id||!x.method)return;let result={};if(x.method==='model/list')result={data:[]};if(x.method==='account/read')result={account:{type:'chatgpt',planType:'test'}};process.stdout.write(JSON.stringify({id:x.id,result})+'\\n');});`,
    { mode: 0o700 }
  );

  const listener = net.createServer();
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  const port = listener.address().port;
  await new Promise((r) => listener.close(r));

  child = spawn(process.execPath, [path.join(tmpDir, 'server.mjs')], {
    env: { ...process.env, EQUIPE_CODEX: fake, CODEXBOT_PORT: String(port) },
    stdio: 'ignore',
  });

  let token = '';
  for (let i = 0; i < 100; i++) {
    try {
      token = fs.readFileSync(path.join(tmpDir, '.runtime/device-token'), 'utf8').trim();
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) break;
    } catch {
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  assert.ok(token, 'server should initialize device token');

  const base = `http://127.0.0.1:${port}`;

  // Unauthenticated requests must be rejected on both endpoints
  const unauthOrg = await fetch(`${base}/api/conversation-organization`);
  assert.equal(unauthOrg.status, 401);
  const unauthExport = await fetch(`${base}/api/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationIds: ['general-manager'], format: 'markdown' }),
  });
  assert.equal(unauthExport.status, 401);

  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // Authenticated organization + export flow
  const stateRes = await fetch(`${base}/api/state`, { headers });
  assert.equal(stateRes.status, 200);
  const stateJson = await stateRes.json();
  const firstAgentId = stateJson.agents[0].id;

  const folderRes = await fetch(`${base}/api/conversation-organization`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'create-folder', name: 'Integração' }),
  });
  assert.equal(folderRes.status, 200);
  const folderJson = await folderRes.json();
  assert.equal(folderJson.organization.folders.length, 1);

  const exportRes = await fetch(`${base}/api/export`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      conversationIds: [firstAgentId],
      format: 'json',
      redactSecrets: true,
    }),
  });
  assert.equal(exportRes.status, 200);
  const exportJson = await exportRes.json();
  assert.equal(exportJson.ok, true);
  assert.equal(exportJson.format, 'json');
  assert.equal(JSON.parse(exportJson.content).conversations.length, 1);

  // Static assets for all 3 features must be served
  for (const asset of [
    '/conversation-organization.mjs',
    '/prompt-library.mjs',
    '/prompt-library-ui.mjs',
    '/export-dialog.mjs',
  ]) {
    const res = await fetch(`${base}${asset}`);
    assert.equal(res.status, 200, `expected 200 for ${asset}`);
  }
});

test('review regressions: secret redaction edge cases, full card export, and saved folder filter before refresh', () => {
  const prevDoc = globalThis.document;
  const prevCss = globalThis.CSS;
  globalThis.document = { activeElement: null };
  globalThis.CSS = { escape: (s) => String(s) };

  try {
    // M1: URL with @ in password, JSON escaped quotes, unquoted ; and ,
    const rows = Array.from({ length: 75 }, (_, i) => [`Row ${i + 1}`, String(i + 1)]);
    const state = {
      agents: [{ id: 'a1', name: 'Alpha' }],
      channels: [],
      messageThreads: [],
      jobs: [],
      messages: [
        {
          id: 'm1',
          agentId: 'a1',
          conversationId: 'a1',
          role: 'user',
          text: [
            'postgres://user:p@ss@host/db',
            'redis://:s3cretpass@host:6379/0',
            'http://localhost:3000?email=a@b.com',
            '{"password":"p@ss\\"word123456"}',
            'password=abc;defghijkl',
            'DB_PASSWORD=p4ss,w0rd-long-value',
          ].join('\n'),
          createdAt: '2026-12-30T10:00:00.000Z',
        },
        {
          id: 'm2',
          agentId: 'a1',
          conversationId: 'a1',
          role: 'assistant',
          text: 'Summary card',
          card: {
            id: 'c1',
            title: 'Metrics',
            blocks: [
              { type: 'table', columns: ['Name', 'Val'], rows },
              { type: 'chart', label: 'Trend', points: [{ label: 'Jan', value: 10 }, { label: 'Feb', value: 25 }] },
            ],
            response: { actionId: 'approve', values: { env: 'staging', confirm: true } },
          },
          createdAt: '2026-12-30T10:01:00.000Z',
        },
      ],
    };

    const md = buildConversationExport({
      state,
      agents: state.agents,
      conversationIds: ['a1'],
      format: 'markdown',
      redactSecrets: true,
    });
    assert.doesNotMatch(md.content, /p@ss/);
    assert.doesNotMatch(md.content, /s3cretpass/);
    assert.doesNotMatch(md.content, /word123456/);
    assert.doesNotMatch(md.content, /defghijkl/);
    assert.doesNotMatch(md.content, /w0rd-long-value/);
    assert.match(md.content, /postgres:\/\/\[REDACTED\]@host\/db/);
    assert.match(md.content, /redis:\/\/\[REDACTED\]@host:6379\/0/);
    assert.match(md.content, /http:\/\/localhost:3000\?email=a@b\.com/);
    // M2: >50 table rows, chart points, and form response values preserved
    assert.match(md.content, /Row 75 \| 75/);
    assert.match(md.content, /Trend — Jan: 10, Feb: 25/);
    assert.match(md.content, /env=staging/);

    const html = buildConversationExport({
      state,
      agents: state.agents,
      conversationIds: ['a1'],
      format: 'html',
      redactSecrets: true,
    });
    assert.match(html.content, /Trend — Jan: 10, Feb: 25/);
    assert.match(html.content, /env=staging/);

    // M3: Saved folder view must not be wiped before server state loads
    const { el, button, icon, t } = createFakeDom();
    const mem = new Map([['codexbot-conversation-org-view', JSON.stringify({ view: 'folder', folderId: 'f-saved' })]]);
    const storage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
    };
    const loadingState = { agents: [], channels: [], messageThreads: [], conversationOrganization: undefined };
    const orgUI = setupConversationOrganization({
      api: async () => ({}),
      el,
      button,
      icon,
      t,
      toast: () => {},
      openDialog: () => {},
      closeDialog: () => {},
      refresh: async () => {},
      getState: () => loadingState,
      onStateChange: () => {},
      storage,
    });
    const container = el('div');
    orgUI.renderControls(container, [], normalizeClientOrganization(undefined), []);
    assert.deepEqual(orgUI.getViewState().view, 'folder');
    assert.deepEqual(orgUI.getViewState().folderId, 'f-saved');
    assert.equal(JSON.parse(mem.get('codexbot-conversation-org-view')).folderId, 'f-saved');
  } finally {
    globalThis.document = prevDoc;
    globalThis.CSS = prevCss;
  }
});
