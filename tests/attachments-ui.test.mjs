import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAttachmentQueue,
  createPreviewManager,
  validateClientFile,
  formatFileSize,
  updateAttachmentProgress,
  syncAttachmentTray,
} from '../dist/attachments-ui.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

test('validateClientFile enforces empty, size, and count limits with clear messages', () => {
  assert.equal(validateClientFile({ name: 'ok.txt', size: 10 }, 0).ok, true);
  assert.equal(validateClientFile({ name: 'empty.txt', size: 0 }, 0).code, 'empty');
  assert.equal(validateClientFile({ name: 'huge.bin', size: 101 * 1024 * 1024 }, 0).code, 'too_large');
  assert.equal(validateClientFile({ name: 'extra.txt', size: 10 }, 10).code, 'max_files');
  assert.match(formatFileSize(512, 'en-US'), /512 B/);
  assert.match(formatFileSize(2048, 'en-US'), /2 KB/);
});

test('attachment queue updates progress in place, bounds concurrency, cancels, and retries partial failures', async () => {
  const inFlight = new Map();
  const removedRemote = [];
  const progressEvents = [];
  let changeCalls = 0;
  let maxConcurrent = 0;
  let currentConcurrent = 0;

  const queue = createAttachmentQueue({
    concurrency: 2,
    onChange: () => { changeCalls += 1; },
    onProgress: (item) => { progressEvents.push(`${item.name}:${item.progress}`); },
    onRemoveRemote: (id) => removedRemote.push(id),
    upload: (file, { signal, onProgress }) => {
      currentConcurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, currentConcurrent);
      const d = deferred();
      inFlight.set(file.name, { d, signal, onProgress });
      signal.addEventListener('abort', () => {
        const err = new Error('Envio cancelado.');
        err.name = 'AbortError';
        d.reject(err);
      }, { once: true });
      return d.promise.finally(() => {
        currentConcurrent -= 1;
      });
    },
  });

  const { accepted, rejected } = queue.enqueue('gm', [
    { name: 'a.txt', size: 100, type: 'text/plain' },
    { name: 'b.txt', size: 200, type: 'text/plain' },
    { name: 'c.txt', size: 300, type: 'text/plain' },
    { name: 'empty.txt', size: 0, type: 'text/plain' },
  ]);

  assert.equal(accepted.length, 3);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].code, 'empty');
  await flush();
  assert.equal(maxConcurrent, 2);
  assert.equal(queue.hasActiveUploads('gm'), true);

  // Progress tick calls onProgress without triggering a full onChange rebuild
  const changesBeforeProgress = changeCalls;
  inFlight.get('a.txt').onProgress(45);
  assert.equal(queue.items('gm')[0].progress, 45);
  assert.deepEqual(progressEvents, ['a.txt:45']);
  assert.equal(changeCalls, changesBeforeProgress);

  // Cancel b.txt mid-upload; c.txt should start
  const bItem = queue.items('gm').find((i) => i.name === 'b.txt');
  assert.equal(queue.cancel('gm', bItem.itemId), true);
  assert.equal(inFlight.get('b.txt').signal.aborted, true);
  await flush();
  assert.equal(inFlight.has('c.txt'), true);

  // Complete a.txt, fail c.txt (partial failure)
  inFlight.get('a.txt').d.resolve({ id: 'id-a', name: 'a.txt', size: 100, mime: 'text/plain' });
  inFlight.get('c.txt').d.reject(new Error('Falha de rede'));
  await flush();

  assert.equal(queue.readyAttachments('gm').length, 1);
  assert.equal(queue.hasFailedUploads('gm'), true);

  // Retry c.txt and succeed
  const cItem = queue.items('gm').find((i) => i.name === 'c.txt');
  assert.equal(queue.retry('gm', cItem.itemId), true);
  await flush();
  inFlight.get('c.txt').d.resolve({ id: 'id-c', name: 'c.txt', size: 300, mime: 'text/plain' });
  await flush();

  assert.equal(queue.hasFailedUploads('gm'), false);
  assert.equal(queue.hasActiveUploads('gm'), false);
  assert.deepEqual(queue.readyAttachments('gm').map((f) => f.id), ['id-a', 'id-c']);

  // removeSent removes only sent ids, preserving others
  queue.removeSent('gm', ['id-c']);
  assert.deepEqual(queue.readyAttachments('gm').map((f) => f.id), ['id-a']);

  // Remove completed attachment triggers remote cleanup
  const aDone = queue.items('gm').find((i) => i.name === 'a.txt');
  assert.equal(queue.remove('gm', aDone.itemId), true);
  assert.deepEqual(removedRemote, ['id-a']);
});

test('attachment queue enforces maxFiles on retry and aborts in-flight uploads on clearConversation', async () => {
  const inFlight = new Map();
  const announcements = [];
  const queue = createAttachmentQueue({
    maxFiles: 2,
    concurrency: 2,
    onAnnouncement: (msg) => announcements.push(msg),
    upload: (file, { signal }) => {
      const d = deferred();
      inFlight.set(file.name, { d, signal });
      signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        d.reject(err);
      }, { once: true });
      return d.promise;
    },
  });

  queue.enqueue('gm', [
    { name: 'f1.txt', size: 10 },
    { name: 'f2.txt', size: 10 },
  ]);
  await flush();
  inFlight.get('f1.txt').d.resolve({ id: 'id-1', name: 'f1.txt', size: 10, mime: 'text/plain' });
  inFlight.get('f2.txt').d.reject(new Error('err'));
  await flush();

  // Add f3 while f2 is in error (fills active/done slots to maxFiles=2)
  queue.enqueue('gm', [{ name: 'f3.txt', size: 10 }]);
  await flush();
  const f2 = queue.items('gm').find((i) => i.name === 'f2.txt');
  assert.equal(queue.retry('gm', f2.itemId), false);
  assert.equal(announcements.at(-1), 'Use até 2 anexos por mensagem.');

  // clearConversation aborts in-flight f3
  queue.clearConversation('gm');
  assert.equal(inFlight.get('f3.txt').signal.aborted, true);
  assert.equal(queue.items('gm').length, 0);
});

test('preview manager caches, revokes ObjectURLs on LRU eviction/clear, supports forceRefresh and transient release', async () => {
  let seq = 0;
  const revoked = [];
  const pending = new Map();
  let fetchCount = 0;

  const manager = createPreviewManager({
    maxEntries: 2,
    maxBytes: 12,
    createObjectURL: () => `blob:test-${++seq}`,
    revokeObjectURL: (url) => revoked.push(url),
    fetchPreview: ({ messageId, target, signal }) => {
      fetchCount += 1;
      const d = deferred();
      pending.set(`${messageId}:${target}:${fetchCount}`, { d, signal });
      signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        d.reject(err);
      }, { once: true });
      return d.promise;
    },
  });

  // Rapid switch: open m1:a.txt, then immediately open m1:b.txt -> first is aborted
  const p1 = manager.open({ messageId: 'm1', target: 'a.txt' });
  const p2 = manager.open({ messageId: 'm1', target: 'b.txt' });
  await assert.rejects(p1, (err) => err.name === 'AbortError');
  assert.equal(pending.get('m1:a.txt:1').signal.aborted, true);

  pending.get('m1:b.txt:2').d.resolve({ name: 'b.txt', mime: 'text/plain', text: 'hello' });
  const r2 = await p2;
  assert.equal(r2.cached, false);
  assert.equal(r2.url, 'blob:test-1');

  // Cache hit
  const r2Cached = await manager.open({ messageId: 'm1', target: 'b.txt' });
  assert.equal(r2Cached.cached, true);
  assert.equal(r2Cached.url, 'blob:test-1');

  // forceRefresh bypasses cache and revokes old URL
  const pRefresh = manager.open({ messageId: 'm1', target: 'b.txt', forceRefresh: true });
  pending.get('m1:b.txt:3').d.resolve({ name: 'b.txt', mime: 'text/plain', text: 'world' });
  const rRefresh = await pRefresh;
  assert.equal(rRefresh.cached, false);
  assert.equal(rRefresh.url, 'blob:test-2');
  assert.deepEqual(revoked, ['blob:test-1']);

  // Oversized entry (> maxBytes=12) is transient and released via releaseTransient
  const pBig = manager.open({ messageId: 'm1', target: 'big.txt' });
  pending.get('m1:big.txt:4').d.resolve({ name: 'big.txt', mime: 'text/plain', text: '123456789012345' });
  const rBig = await pBig;
  assert.equal(rBig.transient, true);
  manager.releaseTransient(rBig.url);
  assert.equal(revoked.includes(rBig.url), true);

  // clear() revokes remaining cached URLs
  manager.clear();
  assert.equal(manager.stats().entries, 0);
  assert.equal(revoked.includes('blob:test-2'), true);
});

function createMockElement(tag, ownerDocument, attrs = {}) {
  const attributes = new Map(Object.entries(attrs));
  const node = {
    tagName: tag.toUpperCase(),
    ownerDocument,
    parentNode: null,
    children: [],
    className: attrs.class || '',
    textContent: '',
    value: attrs.value ?? '',
    setAttribute(name, val) {
      attributes.set(name, String(val));
      if (name === 'class') this.className = String(val);
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    hasAttribute(name) {
      return attributes.has(name);
    },
    append(...nodes) {
      for (const child of nodes) {
        if (child.parentNode) child.remove();
        child.parentNode = this;
        this.children.push(child);
      }
    },
    insertBefore(newNode, refNode) {
      if (newNode.parentNode) newNode.remove();
      const idx = this.children.indexOf(refNode);
      newNode.parentNode = this;
      if (idx < 0) this.children.push(newNode);
      else this.children.splice(idx, 0, newNode);
    },
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    },
    replaceWith(nextNode) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      if (nextNode.parentNode) nextNode.remove();
      nextNode.parentNode = this.parentNode;
      this.parentNode.children[idx] = nextNode;
      this.parentNode = null;
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains(target));
    },
    focus() {
      ownerDocument.activeElement = this;
    },
    querySelector(selector) {
      const match = (el) => {
        if (selector.startsWith('.')) {
          return el.className.split(/\s+/).includes(selector.slice(1));
        }
        const attrVal = /^\[([^=\]]+)="([^"]*)"\]$/.exec(selector);
        if (attrVal) return el.getAttribute(attrVal[1]) === attrVal[2];
        const attrOnly = /^\[([^=\]]+)\]$/.exec(selector);
        if (attrOnly) return el.hasAttribute(attrOnly[1]);
        return false;
      };
      for (const child of this.children) {
        if (match(child)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    },
  };
  return node;
}

test('updateAttachmentProgress updates progress bar and label in place in DOM', () => {
  const doc = { activeElement: null };
  const tray = createMockElement('div', doc, { class: 'attachment-tray' });
  const card = createMockElement('div', doc, { class: 'attachment-card', 'data-item-id': 'att-1' });
  const bar = createMockElement('progress', doc, { 'data-progress-bar': '', value: '0' });
  const label = createMockElement('small', doc, { 'data-progress-label': '' });
  label.textContent = '0%';
  card.append(bar, label);
  tray.append(card);

  assert.equal(updateAttachmentProgress(tray, { itemId: 'att-1', progress: 64 }), true);
  assert.equal(bar.value, 64);
  assert.equal(bar.getAttribute('value'), '64');
  assert.equal(label.textContent, '64%');

  assert.equal(updateAttachmentProgress(tray, { itemId: 'att-missing', progress: 50 }), false);
});

test('syncAttachmentTray reuses unchanged cards, updates queued->uploading in place, and preserves focus', () => {
  const doc = { activeElement: null };
  const tray = createMockElement('div', doc, { class: 'attachment-tray' });
  let createdCards = 0;

  const opts = {
    createGrid: () => createMockElement('div', doc, { class: 'attachment-grid' }),
    createCard: (item) => {
      createdCards += 1;
      const card = createMockElement('div', doc, { class: `attachment-card attachment-status-${item.status}` });
      if (item.status === 'queued' || item.status === 'uploading') {
        const bar = createMockElement('progress', doc, { 'data-progress-bar': '', value: String(item.progress) });
        const label = createMockElement('small', doc, { 'data-progress-label': '' });
        label.textContent = item.status === 'queued' ? 'Na fila…' : `${item.progress}%`;
        card.append(bar, label);
      }
      return card;
    },
    getRenderKey: (item) => `${item.status === 'queued' || item.status === 'uploading' ? 'pending' : item.status}:${item.attachment?.id || ''}:${item.error || ''}`,
    updateCard: (card, item) => {
      card.className = `attachment-card attachment-status-${item.status}`;
      const label = card.querySelector('[data-progress-label]');
      if (label) label.textContent = item.status === 'queued' ? 'Na fila…' : `${item.progress}%`;
    },
  };

  // Initial render: 1 done, 1 queued
  const first = syncAttachmentTray(tray, [
    { itemId: 'att-1', status: 'done', progress: 100, attachment: { id: 'id-1' } },
    { itemId: 'att-2', status: 'queued', progress: 0 },
  ], opts);
  assert.deepEqual(first, { created: 2, reused: 0, replaced: 0, removed: 0 });
  const gridRef = tray.children[0];
  const card1Ref = gridRef.children[0];
  const card2Ref = gridRef.children[1];

  // Transition att-2 from queued -> uploading: both cards reused, 0 rebuilds
  const second = syncAttachmentTray(tray, [
    { itemId: 'att-1', status: 'done', progress: 100, attachment: { id: 'id-1' } },
    { itemId: 'att-2', status: 'uploading', progress: 15 },
  ], opts);
  assert.deepEqual(second, { created: 0, reused: 2, replaced: 0, removed: 0 });
  assert.equal(tray.children[0], gridRef);
  assert.equal(gridRef.children[0], card1Ref);
  assert.equal(gridRef.children[1], card2Ref);
  assert.equal(card2Ref.className, 'attachment-card attachment-status-uploading');
  assert.equal(card2Ref.querySelector('[data-progress-label]').textContent, '15%');

  // Focus card2, then transition att-2 to done: only card2 is replaced and focus is preserved
  card2Ref.focus();
  const third = syncAttachmentTray(tray, [
    { itemId: 'att-1', status: 'done', progress: 100, attachment: { id: 'id-1' } },
    { itemId: 'att-2', status: 'done', progress: 100, attachment: { id: 'id-2' } },
  ], opts);
  assert.deepEqual(third, { created: 0, reused: 1, replaced: 1, removed: 0 });
  assert.equal(gridRef.children[0], card1Ref);
  assert.notEqual(gridRef.children[1], card2Ref);
  assert.equal(doc.activeElement, gridRef.children[1]);
  assert.equal(createdCards, 3);

  // Empty list clears tray
  syncAttachmentTray(tray, [], opts);
  assert.equal(tray.children.length, 0);
});
