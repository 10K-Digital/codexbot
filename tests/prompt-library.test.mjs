import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  MAX_CONTENT_LENGTH,
  MAX_IMPORT_BYTES,
  MAX_PROMPTS,
  createPromptStore,
  detectSecretLikeContent,
  extractVariables,
  fillVariables,
  insertPromptText,
} from '../dist/prompt-library.mjs';
import { setupPromptLibrary } from '../dist/prompt-library-ui.mjs';
import { messages } from '../dist/translations.mjs';

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
  };
}

test('CRUD, search, favorites, and sorting in prompt store', () => {
  let tick = 1;
  const now = () => `2026-12-29T12:00:0${tick++}.000Z`;
  const store = createPromptStore(memoryStorage(), { now });

  const p1 = store.create({ title: 'Revisão de PR', content: 'Revise o PR {{numero}}', category: 'Engenharia', tags: ['git', 'review'] });
  const p2 = store.create({ title: 'Resumo executivo', content: 'Resuma {{tema}} em 3 pontos', category: 'Escrita', tags: 'resumo, diretoria' });

  assert.equal(store.list().length, 2);
  assert.equal(store.list()[0].id, p2.id);

  store.toggleFavorite(p1.id);
  assert.equal(store.list()[0].id, p1.id);
  assert.equal(store.list({ favoritesOnly: true }).length, 1);

  assert.equal(store.list({ query: 'diretoria' }).length, 1);
  assert.equal(store.list({ query: 'engenharia' })[0].id, p1.id);

  const updated = store.update(p2.id, { title: 'Resumo executivo v2' });
  assert.equal(updated.title, 'Resumo executivo v2');
  assert.equal(store.get(p2.id).title, 'Resumo executivo v2');

  assert.equal(store.remove(p1.id), true);
  assert.equal(store.remove('missing'), false);
  assert.equal(store.list().length, 1);
});

test('extractVariables and fillVariables handle unique names and single-pass substitution', () => {
  const template = 'Olá {{nome}}, revise {{arquivo}} com foco em {{nome}} e {{criterio}}.';
  assert.deepEqual(extractVariables(template), ['nome', 'arquivo', 'criterio']);

  const filled = fillVariables(template, {
    nome: '{{criterio}}',
    arquivo: 'server.mjs',
    criterio: 'segurança',
  });
  assert.equal(filled, 'Olá {{criterio}}, revise server.mjs com foco em {{criterio}} e segurança.');
});

test('insertPromptText inserts cleanly and clamps to MAX_CONTENT_LENGTH', () => {
  assert.deepEqual(insertPromptText('', 'Olá mundo', 0, 0), {
    value: 'Olá mundo',
    cursor: 9,
    truncated: false,
  });

  const mid = insertPromptText('Antes depois', 'MEIO', 5, 6);
  assert.equal(mid.value, 'Antes\nMEIO\ndepois');
  assert.equal(mid.truncated, false);

  const huge = 'a'.repeat(MAX_CONTENT_LENGTH + 50);
  const clamped = insertPromptText('', huge, 0, 0);
  assert.equal(clamped.value.length, MAX_CONTENT_LENGTH);
  assert.equal(clamped.truncated, true);
});

test('detectSecretLikeContent blocks secrets but allows variable placeholders', () => {
  assert.equal(detectSecretLikeContent('Use a chave {{api_key}} no header Authorization: Bearer {{token}}').detected, false);
  const fakeProviderKey = 'sk' + '-proj-' + '1234567890abcdefghij123456';
  const fakePrivateKey = '-----BEGIN ' + 'RSA ' + 'PRIVATE KEY-----\nabc';
  const fakeBearer = 'Authorization: Bearer ' + 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc';
  const fakeGhToken = 'ghp' + '_' + '1234567890abcdefghij1234567890';
  assert.equal(detectSecretLikeContent(fakeProviderKey).detected, true);
  assert.equal(detectSecretLikeContent(fakePrivateKey).detected, true);
  assert.equal(detectSecretLikeContent(fakeBearer).detected, true);
  assert.equal(detectSecretLikeContent('api_key=supersecretvalue123456').detected, true);

  const store = createPromptStore(memoryStorage());
  assert.throws(() => store.create({ title: 'Leak', content: fakeGhToken }), /segredo/i);
});

test('exportJson and importJson validate schema, size limits, prototype keys, and merge', () => {
  const storeA = createPromptStore(memoryStorage());
  const created = storeA.create({ title: 'Checklist', content: 'Verifique {{item}}', favorite: true });
  const exported = storeA.exportJson();

  const storeB = createPromptStore(memoryStorage());
  const first = storeB.importJson(exported);
  assert.deepEqual(first, { imported: 1, updated: 0, skipped: 0, total: 1 });
  assert.equal(storeB.get(created.id).title, 'Checklist');

  const second = storeB.importJson(exported);
  assert.deepEqual(second, { imported: 0, updated: 0, skipped: 1, total: 1 });

  assert.throws(() => storeB.importJson('not json'), /malformado/i);
  assert.throws(() => storeB.importJson('{"version":99,"prompts":[]}'), /não suportada/i);
  assert.throws(() => storeB.importJson('{"version":1,"prompts":{}}'), /formato de lista/i);
  assert.throws(() => storeB.importJson('{"version":1,"__proto__":{"polluted":true},"prompts":[]}'), /inválido/i);

  const oversized = '{"version":1,"prompts":[{"title":"x","content":"' + 'a'.repeat(MAX_IMPORT_BYTES) + '"}]}';
  assert.throws(() => storeB.importJson(oversized), /512 KB/i);

  const tooMany = JSON.stringify({
    version: 1,
    prompts: Array.from({ length: MAX_PROMPTS + 1 }, (_, i) => ({ title: `P${i}`, content: `C${i}` })),
  });
  assert.throws(() => storeB.importJson(tooMany), /limite máximo/i);
});

test('corrupt localStorage does not crash store', () => {
  const store = createPromptStore(memoryStorage({ 'codexbot-prompt-library': '{broken json' }));
  assert.deepEqual(store.list(), []);
  store.create({ title: 'Novo', content: 'Conteúdo' });
  assert.equal(store.list().length, 1);
});

test('UI integration: renders text safely, fills variables, and never auto-submits composer', () => {
  class FakeNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attrs = {};
      this.listeners = {};
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.checked = false;
      this.hidden = false;
      this.focused = false;
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this.classList = {
        toggle: (cls, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          if (force === undefined ? !set.has(cls) : force) set.add(cls); else set.delete(cls);
          this.className = [...set].join(' ');
        },
      };
    }
    get childNodes() { return this.children; }
    get nextSibling() { return null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k]; }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
    dispatch(type, event = {}) {
      for (const fn of this.listeners[type] || []) fn(event);
      if (type === 'submit' && this.onsubmit) this.onsubmit(event);
      if (type === 'click' && this.onclick) this.onclick(event);
    }
    append(...nodes) { this.children.push(...nodes); }
    prepend(...nodes) { this.children.unshift(...nodes); }
    insertBefore(node) { this.children.push(node); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    querySelector() { return null; }
    focus() { this.focused = true; }
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) if (c instanceof FakeNode) c.findAll(pred, out);
      return out;
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new FakeNode(tag),
    createTextNode: text => ({ textContent: String(text) }),
    body: new FakeNode('body'),
  };

  try {
    const promptInput = new FakeNode('textarea');
    let submitted = false;
    let dispatchedEvents = 0;
    promptInput.form = {
      submit() { submitted = true; },
      requestSubmit() { submitted = true; },
    };
    promptInput.dispatchEvent = () => { dispatchedEvents++; };
    const footer = new FakeNode('div');
    let insertedCount = 0;
    let dialogContent = null;
    let dialogClosed = false;
    const toasts = [];

    const el = (tag, attrs = {}, text) => {
      const n = new FakeNode(tag);
      for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') n.className = v;
        else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
        else n.setAttribute(k, v);
      }
      if (text !== undefined) n.textContent = text;
      return n;
    };
    const button = (text, fn, cls = 'secondary') => el('button', { type: 'button', class: cls, onclick: fn }, text);
    const icon = name => el('svg', { 'data-icon': name });

    const ui = setupPromptLibrary({
      promptInput,
      footer,
      el,
      button,
      icon,
      openDialog: (_title, content) => { dialogContent = content; dialogClosed = false; },
      closeDialog: () => { dialogClosed = true; },
      toast: msg => toasts.push(msg),
      t: (k, params = {}) => k.replace(/\{(\w+)\}/g, (_, n) => params[n] ?? ''),
      onInsert: () => { insertedCount++; },
      storage: memoryStorage(),
    });

    assert.equal(footer.children.length, 2);

    // Create a prompt containing HTML-like text and a variable
    ui.store.create({
      title: '<script>alert(1)</script>',
      content: 'Analise <img src=x onerror=alert(1)> para {{alvo}}',
    });

    ui.openLibrary();
    const snippet = dialogContent.findAll(n => n.className === 'prompt-snippet')[0];
    assert.equal(snippet.textContent, 'Analise <img src=x onerror=alert(1)> para {{alvo}}');

    // Click Insert -> opens variable filler
    const insertBtn = dialogContent.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'Inserir')[0];
    insertBtn.dispatch('click');

    const varInput = dialogContent.findAll(n => n.tagName === 'INPUT')[0];
    varInput.value = 'produção';
    varInput.dispatch('input');

    const preview = dialogContent.findAll(n => n.className === 'prompt-preview')[0];
    assert.equal(preview.textContent, 'Analise <img src=x onerror=alert(1)> para produção');

    const form = dialogContent.findAll(n => n.tagName === 'FORM')[0];
    form.dispatch('submit', { preventDefault() {} });

    assert.equal(promptInput.value, 'Analise <img src=x onerror=alert(1)> para produção');
    assert.equal(insertedCount, 1);
    assert.equal(dialogClosed, true);
    assert.equal(promptInput.focused, true);
    assert.equal(submitted, false);
    assert.equal(dispatchedEvents, 0);

    // Focus is preserved when toggling favorite and entering delete confirmation
    ui.openLibrary();
    const favBtn = dialogContent.findAll(n => n.className.includes('prompt-fav-btn'))[0];
    favBtn.dispatch('click');
    const updatedFavBtn = dialogContent.findAll(n => n.className.includes('prompt-fav-btn'))[0];
    assert.equal(updatedFavBtn.focused, true);
    assert.equal(updatedFavBtn.getAttribute('aria-pressed'), 'true');

    const delBtn = dialogContent.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'Excluir')[0];
    delBtn.dispatch('click');
    const confirmBtn = dialogContent.findAll(n => n.tagName === 'BUTTON' && n.textContent === 'Confirmar exclusão')[0];
    assert.equal(confirmBtn.focused, true);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('all prompt library i18n keys have en and es translations', () => {
  const uiSource = readFileSync(new URL('../dist/prompt-library-ui.mjs', import.meta.url), 'utf8');
  const logicSource = readFileSync(new URL('../dist/prompt-library.mjs', import.meta.url), 'utf8');

  const keys = new Set();
  for (const m of uiSource.matchAll(/\bt\(\s*'([^']+)'/g)) keys.add(m[1]);
  for (const m of uiSource.matchAll(/\btoast\(\s*'([^']+)'/g)) keys.add(m[1]);
  for (const m of logicSource.matchAll(/new Error\(\s*'([^']+)'/g)) keys.add(m[1]);

  assert.ok(keys.size >= 30);
  for (const key of keys) {
    assert.ok(messages[key], `Missing translation entry for: ${key}`);
    assert.ok(typeof messages[key].en === 'string' && messages[key].en.length > 0, `Missing en translation for: ${key}`);
    assert.ok(typeof messages[key].es === 'string' && messages[key].es.length > 0, `Missing es translation for: ${key}`);
  }
});

test('server.mjs serves all relative ES module imports used by dist/app.js and prompt-library-ui.mjs', () => {
  const serverSource = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  for (const file of ['../dist/app.js', '../dist/prompt-library-ui.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const m of source.matchAll(/from\s+['"]\.\/([^'"]+)['"]/g)) {
      const route = `'/${m[1]}':'${m[1]}'`;
      assert.ok(serverSource.includes(route), `server.mjs is missing static route ${route} imported by ${file}`);
    }
  }
});
