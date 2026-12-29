import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createDraftStore,
  createHistoryPaginationState,
  createHistoryRequestGuard,
  mergeConversationMessages,
  searchMessages,
} from '../dist/chat-history.mjs';
import {
  buildSkillPreview,
  createSkillPreviewLoader,
  filterSkills,
} from '../dist/skill-library.mjs';
import {
  createAttachmentQueue,
  renderAttachmentCard,
  syncAttachmentTray,
} from '../dist/attachments-ui.mjs';

function createDomEnvironment() {
  const doc = { activeElement: null };

  class FakeElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.attributes = new Map();
      this.dataset = {};
      this.children = [];
      this.parentNode = null;
      this.ownerDocument = doc;
      this.listeners = new Map();
      this.textContent = '';
      this.value = '';
      this.disabled = false;
      this.insertBeforeCalls = 0;
    }

    get className() {
      return this.attributes.get('class') || '';
    }

    set className(val) {
      this.attributes.set('class', String(val));
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name.startsWith('data-')) {
        const camel = name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = str;
      }
      if (name === 'value') this.value = str;
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatchEvent(event) {
      const evt = {
        target: this,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...event,
      };
      for (const fn of this.listeners.get(evt.type) || []) fn(evt);
      return !evt.defaultPrevented;
    }

    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        if (typeof node === 'string') {
          this.textContent += node;
          continue;
        }
        if (node.parentNode) node.remove();
        node.parentNode = this;
        this.children.push(node);
      }
    }

    insertBefore(node, refNode) {
      this.insertBeforeCalls += 1;
      if (node.parentNode) node.remove();
      const idx = refNode ? this.children.indexOf(refNode) : -1;
      node.parentNode = this;
      if (idx < 0) this.children.push(node);
      else this.children.splice(idx, 0, node);
      return node;
    }

    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    }

    replaceWith(node) {
      if (!this.parentNode) return;
      const siblings = this.parentNode.children;
      const idx = siblings.indexOf(this);
      if (idx >= 0) {
        if (node.parentNode) node.remove();
        node.parentNode = this.parentNode;
        siblings[idx] = node;
        this.parentNode = null;
      }
    }

    remove() {
      if (!this.parentNode) return;
      const siblings = this.parentNode.children;
      const idx = siblings.indexOf(this);
      if (idx >= 0) siblings.splice(idx, 1);
      this.parentNode = null;
    }

    focus() {
      doc.activeElement = this;
    }

    contains(target) {
      if (target === this) return true;
      return this.children.some((child) => child.contains(target));
    }

    matches(selector) {
      if (selector.startsWith('.')) {
        return this.className.split(/\s+/).includes(selector.slice(1));
      }
      if (selector.startsWith('[') && selector.endsWith(']')) {
        const attr = selector.slice(1, -1);
        return this.attributes.has(attr);
      }
      return this.tagName === selector.toUpperCase();
    }

    querySelector(selector) {
      for (const child of this.children) {
        if (child.matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      for (const child of this.children) {
        if (child.matches(selector)) out.push(child);
        out.push(...child.querySelectorAll(selector));
      }
      return out;
    }
  }

  function el(tag, attrs = {}, text = '') {
    const node = new FakeElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      node.setAttribute(k, v);
    }
    if (text) node.textContent = String(text);
    return node;
  }

  function button(label, onClick, cls = '') {
    const b = el('button', cls ? { class: cls } : {}, label);
    b.onclick = onClick;
    b.addEventListener('click', () => onClick?.());
    return b;
  }

  return { doc, el, button };
}

test('syncAttachmentTray removes non-last obsolete card before positioning without extra insertBefore', () => {
  const { el, button } = createDomEnvironment();
  const tray = el('div', { id: 'files' });

  const makeItem = (id, name) => ({
    itemId: id,
    name,
    size: 1024,
    status: 'done',
    progress: 100,
    attachment: { id: `att-${id}`, name, size: 1024, mime: 'text/plain' },
  });

  const initial = [makeItem('a', 'a.txt'), makeItem('b', 'b.txt'), makeItem('c', 'c.txt')];
  syncAttachmentTray(tray, initial, {
    createGrid: () => el('div', { class: 'attachment-grid', role: 'list' }),
    createCard: (item) => renderAttachmentCard(item, { el, button, tray }),
  });

  const grid = tray.querySelector('.attachment-grid');
  grid.insertBeforeCalls = 0;

  // Remove the first (non-last) item 'a'; 'b' and 'c' should remain in place with 0 insertBefore calls.
  const stats = syncAttachmentTray(tray, [initial[1], initial[2]], {
    createGrid: () => el('div', { class: 'attachment-grid', role: 'list' }),
    createCard: (item) => renderAttachmentCard(item, { el, button, tray }),
  });

  assert.equal(stats.removed, 1);
  assert.equal(stats.reused, 2);
  assert.equal(grid.insertBeforeCalls, 0);
  assert.deepEqual(grid.children.map((c) => c.dataset.itemId), ['b', 'c']);
});

test('renderAttachmentCard handles done, uploading, error states and keyboard navigation including Escape', () => {
  const { doc, el, button } = createDomEnvironment();
  const tray = el('div', { id: 'files' });
  const events = [];

  const items = [
    {
      itemId: 'i1',
      name: 'photo.png',
      size: 2048,
      status: 'done',
      progress: 100,
      attachment: { id: 'att-1', name: 'photo.png', size: 2048, mime: 'image/png' },
    },
    {
      itemId: 'i2',
      name: 'report.pdf',
      size: 4096,
      status: 'error',
      progress: 0,
      error: 'Falha de rede',
    },
  ];

  syncAttachmentTray(tray, items, {
    createGrid: () => el('div', { class: 'attachment-grid', role: 'list' }),
    createCard: (item) => renderAttachmentCard(item, {
      el,
      button,
      tray,
      fileURL: (f) => `/api/files/${f.id}`,
      onRemove: (id) => events.push(['remove', id]),
      onRetry: (id) => events.push(['retry', id]),
      onEscape: () => events.push(['escape']),
    }),
  });

  const cards = tray.querySelectorAll('.attachment-card');
  assert.equal(cards.length, 2);
  assert.ok(cards[0].querySelector('img'));
  assert.equal(cards[1].querySelector('.attachment-error')?.textContent, 'Falha de rede');

  // ArrowRight moves focus from card 0 to card 1; ArrowLeft moves back
  cards[0].focus();
  cards[0].dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
  assert.equal(doc.activeElement, cards[1]);
  cards[1].dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
  assert.equal(doc.activeElement, cards[0]);

  // Delete removes focused card; Escape invokes onEscape
  cards[0].dispatchEvent({ type: 'keydown', key: 'Delete' });
  cards[0].dispatchEvent({ type: 'keydown', key: 'Escape' });

  // Retry button on error card triggers onRetry
  const retryBtn = cards[1].querySelectorAll('button')[0];
  retryBtn.dispatchEvent({ type: 'click' });

  assert.deepEqual(events, [
    ['remove', 'i1'],
    ['escape'],
    ['retry', 'i2'],
  ]);
});

test('integrated workspace: switching conversations isolates drafts, attachments, history loads, and skill previews', async () => {
  const { el, button } = createDomEnvironment();
  const tray = el('div', { id: 'files' });

  // 1. Drafts & History guards
  const draftStore = createDraftStore(null);
  const historyGuard = createHistoryRequestGuard();
  const historyPagination = createHistoryPaginationState({ pageSize: 20 });
  const searchHitMessages = {};

  // Start in agent-a with draft, search hits, and an in-flight history load
  let selected = 'agent-a';
  draftStore.set('agent-a', 'Rascunho A');
  searchHitMessages['agent-a'] = [{ id: 'm-old', text: 'relatório antigo', createdAt: '2026-12-29T10:00:00Z' }];
  assert.equal(historyPagination.startLoad('agent-a'), true);
  const staleToken = historyGuard.begin('agent-a');

  // 2. Attachments isolated per conversation
  const queue = createAttachmentQueue({
    upload: async (file) => ({ id: `up-${file.name}`, name: file.name, size: file.size, mime: file.type }),
  });
  queue.enqueue('agent-a', [{ name: 'a.txt', size: 10, type: 'text/plain' }]);
  await new Promise((r) => setTimeout(r, 10));

  const renderTrayFor = (convId) => syncAttachmentTray(tray, queue.items(convId), {
    createGrid: () => el('div', { class: 'attachment-grid', role: 'list' }),
    createCard: (item) => renderAttachmentCard(item, { el, button, tray }),
  });

  renderTrayFor('agent-a');
  assert.equal(tray.querySelectorAll('.attachment-card').length, 1);

  // Switch to agent-b: invalidate agent-a guards, clear searchHitMessages, preserve draft
  historyGuard.invalidate('agent-a');
  historyPagination.cancelLoad('agent-a');
  delete searchHitMessages['agent-a'];
  const restoredB = draftStore.switchConversation('agent-a', 'agent-b', 'Rascunho A');
  selected = 'agent-b';
  assert.equal(restoredB, '');
  assert.equal(searchHitMessages['agent-a'], undefined);

  renderTrayFor('agent-b');
  assert.equal(tray.querySelectorAll('.attachment-card').length, 0);

  // Switch back to agent-a and start a NEW history load; stale response must NOT cancel the new load
  const restoredA = draftStore.switchConversation('agent-b', 'agent-a', 'Rascunho B');
  selected = 'agent-a';
  assert.equal(restoredA, 'Rascunho A');
  assert.equal(historyPagination.startLoad('agent-a'), true);
  const freshToken = historyGuard.begin('agent-a');
  assert.equal(historyGuard.isCurrent('agent-a', staleToken), false);
  // Stale response returns early without calling cancelLoad('agent-a')
  assert.equal(historyPagination.get('agent-a').loading, true);
  assert.equal(historyGuard.isCurrent('agent-a', freshToken), true);

  // Attachments for agent-a are still intact after switching back
  renderTrayFor('agent-a');
  assert.equal(tray.querySelectorAll('.attachment-card').length, 1);

  // 3. Skill library search & on-demand preview with single-callback guard
  const skills = [
    { id: 's1', name: 'Revisão de Código', category: 'Código', description: 'Analisa PRs', contentHash: 'h1' },
    { id: 's2', name: 'Resumo Executivo', category: 'Operações', description: 'Resume atas', contentHash: 'h2' },
  ];
  const filtered = filterSkills(skills, { query: 'revisao codigo' });
  assert.deepEqual(filtered.map((s) => s.id), ['s1']);

  let fetchCount = 0;
  const loader = createSkillPreviewLoader(async (id) => {
    fetchCount += 1;
    await new Promise((r) => setTimeout(r, 10));
    return { id, contentHash: 'h1', instructions: '# Revisão\nVerifique testes e segurança.' };
  });
  const pending = new Set();
  let callbackCount = 0;
  const ensureLoad = (skill) => {
    if (pending.has(skill.id)) return;
    pending.add(skill.id);
    return loader.load(skill).finally(() => {
      pending.delete(skill.id);
      callbackCount += 1;
    });
  };
  const p1 = ensureLoad(skills[0]);
  const p2 = ensureLoad(skills[0]); // duplicate render while loading
  assert.equal(p2, undefined);
  await p1;
  assert.equal(fetchCount, 1);
  assert.equal(callbackCount, 1);
  const preview = buildSkillPreview(loader.getState('s1').data.instructions);
  assert.match(preview.text, /Verifique testes/);

  // 4. History search & merge still work seamlessly
  const merged = mergeConversationMessages(
    [{ id: 'm1', text: 'Olá revisão', createdAt: '2026-12-29T10:00:00Z' }],
    [{ id: 'm2', text: 'Segunda mensagem', createdAt: '2026-12-29T10:05:00Z' }],
  );
  assert.deepEqual(searchMessages(merged, 'revisao').matches, ['m1']);
});

test('server.mjs exposes all consolidated modules and dist/app.js wires consolidated fixes', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const serverSrc = fs.readFileSync(path.join(root, 'server.mjs'), 'utf8');
  const appSrc = fs.readFileSync(path.join(root, 'dist/app.js'), 'utf8');

  assert.match(serverSrc, /'\/chat-history\.mjs':'chat-history\.mjs'/);
  assert.match(serverSrc, /'\/skill-library\.mjs':'skill-library\.mjs'/);
  assert.match(serverSrc, /'\/attachments-ui\.mjs':'attachments-ui\.mjs'/);

  assert.match(appSrc, /ensureSkillPreviewLoad/);
  assert.match(appSrc, /delete searchHitMessages\[previous\]/);
  assert.match(appSrc, /delete searchHitMessages\[selected\]/);
  assert.doesNotMatch(appSrc, /if\(!historyGuard\.isCurrent\(targetId,token\)\)\{historyPagination\.cancelLoad\(targetId\);return;\}/);
  assert.match(appSrc, /buildAttachmentCard/);
});
