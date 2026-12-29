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

test('validateClientFile enforces empty, size, and count limits with clear messages', () => {
  assert.equal(validateClientFile({ name: 'ok.txt', size: 10 }, 0).ok, true);
  assert.equal(validateClientFile({ name: 'empty.txt', size: 0 }, 0).code, 'empty');
  assert.equal(validateClientFile({ name: 'huge.bin', size: 101 * 1024 * 1024 }, 0).code, 'too_large');
  assert.equal(validateClientFile({ name: 'extra.txt', size: 10 }, 10).code, 'max_files');
  assert.match(formatFileSize(512, 'en-US'), /512 B/);
  assert.match(formatFileSize(2048, 'en-US'), /2 KB/);
});

test('attachment queue tracks progress, bounds concurrency, cancels in-flight upload, and retries partial failures', async () => {
  const inFlight = new Map();
  const removedRemote = [];
  let maxConcurrent = 0;
  let currentConcurrent = 0;
  let failOnce = true;

  const queue = createAttachmentQueue({
    concurrency: 2,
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
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(maxConcurrent, 2);
  assert.equal(queue.hasActiveUploads('gm'), true);

  // Report progress on a.txt
  inFlight.get('a.txt').onProgress(45);
  assert.equal(queue.items('gm')[0].progress, 45);

  // Cancel b.txt mid-upload; c.txt should immediately start
  const bItem = queue.items('gm').find((i) => i.name === 'b.txt');
  assert.equal(queue.cancel('gm', bItem.itemId), true);
  assert.equal(inFlight.get('b.txt').signal.aborted, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(inFlight.has('c.txt'), true);

  // Complete a.txt, fail c.txt once (partial failure)
  inFlight.get('a.txt').d.resolve({ id: 'id-a', name: 'a.txt', size: 100, mime: 'text/plain' });
  if (failOnce) {
    failOnce = false;
    inFlight.get('c.txt').d.reject(new Error('Falha de rede'));
  }
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(queue.readyAttachments('gm').length, 1);
  assert.equal(queue.hasFailedUploads('gm'), true);

  // Retry c.txt and succeed
  const cItem = queue.items('gm').find((i) => i.name === 'c.txt');
  assert.equal(queue.retry('gm', cItem.itemId), true);
  await new Promise((r) => setTimeout(r, 10));
  inFlight.get('c.txt').d.resolve({ id: 'id-c', name: 'c.txt', size: 300, mime: 'text/plain' });
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(queue.hasFailedUploads('gm'), false);
  assert.equal(queue.hasActiveUploads('gm'), false);
  assert.deepEqual(queue.readyAttachments('gm').map((f) => f.id), ['id-a', 'id-c']);

  // Remove completed attachment triggers remote cleanup
  const aDone = queue.items('gm').find((i) => i.name === 'a.txt');
  assert.equal(queue.remove('gm', aDone.itemId), true);
  assert.deepEqual(removedRemote, ['id-a']);
});

test('preview manager caches on-demand previews, revokes ObjectURLs on LRU eviction/clear, and aborts stale fetches', async () => {
  let seq = 0;
  const revoked = [];
  const calls = [];
  const pending = new Map();

  const manager = createPreviewManager({
    maxEntries: 2,
    maxBytes: 1024,
    createObjectURL: () => `blob:test-${++seq}`,
    revokeObjectURL: (url) => revoked.push(url),
    fetchPreview: ({ messageId, target, signal }) => {
      calls.push(`${messageId}:${target}`);
      const d = deferred();
      pending.set(`${messageId}:${target}`, { d, signal });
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
  assert.equal(pending.get('m1:a.txt').signal.aborted, true);

  pending.get('m1:b.txt').d.resolve({ name: 'b.txt', mime: 'text/plain', text: 'hello b' });
  const r2 = await p2;
  assert.equal(r2.cached, false);
  assert.equal(r2.url, 'blob:test-1');

  // Cache hit for m1:b.txt
  const r2Cached = await manager.open({ messageId: 'm1', target: 'b.txt' });
  assert.equal(r2Cached.cached, true);
  assert.equal(r2Cached.url, 'blob:test-1');

  // Add m1:c.txt and m1:d.txt -> evicts m1:b.txt and revokes blob:test-1
  const p3 = manager.open({ messageId: 'm1', target: 'c.txt' });
  pending.get('m1:c.txt').d.resolve({ name: 'c.txt', mime: 'text/plain', text: 'hello c' });
  await p3;

  const p4 = manager.open({ messageId: 'm1', target: 'd.txt' });
  pending.get('m1:d.txt').d.resolve({ name: 'd.txt', mime: 'text/plain', text: 'hello d' });
  await p4;

  assert.equal(manager.stats().entries, 2);
  assert.deepEqual(revoked, ['blob:test-1']);

  // clear() revokes remaining URLs
  manager.clear();
  assert.equal(manager.stats().entries, 0);
  assert.deepEqual(revoked, ['blob:test-1', 'blob:test-2', 'blob:test-3']);
});
