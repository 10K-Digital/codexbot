import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAttachmentQueue,
  createPreviewManager,
  validateClientFile,
  formatFileSize,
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
  const queue = createAttachmentQueue({
    maxFiles: 2,
    concurrency: 2,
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
