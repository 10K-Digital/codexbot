export const MAX_ATTACHMENTS = 10;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const DEFAULT_UPLOAD_CONCURRENCY = 2;
export const DEFAULT_PREVIEW_CACHE_ENTRIES = 12;
export const DEFAULT_PREVIEW_CACHE_BYTES = 16 * 1024 * 1024;

export function formatFileSize(bytes, locale = 'pt-BR') {
  const numeric = Number(bytes) || 0;
  if (numeric < 1024) return `${numeric} B`;
  if (numeric < 1024 * 1024) {
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(numeric / 1024)} KB`;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(numeric / (1024 * 1024))} MB`;
}

export function validateClientFile(file, existingCount = 0, {
  maxFiles = MAX_ATTACHMENTS,
  maxFileBytes = MAX_FILE_BYTES,
} = {}) {
  const name = String(file?.name || 'arquivo');
  if (existingCount >= maxFiles) {
    return { ok: false, code: 'max_files', message: `Use até ${maxFiles} anexos por mensagem.` };
  }
  const size = Number(file?.size);
  if (!Number.isFinite(size) || size < 0) {
    return { ok: false, code: 'invalid_size', message: `${name}: tamanho de arquivo inválido.` };
  }
  if (size === 0) {
    return { ok: false, code: 'empty', message: `${name}: arquivo vazio.` };
  }
  if (size > maxFileBytes) {
    const limitMb = Math.round(maxFileBytes / (1024 * 1024));
    return { ok: false, code: 'too_large', message: `${name}: limite de ${limitMb} MB por arquivo.` };
  }
  return { ok: true };
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
}

export function createAttachmentQueue({
  initialFiles = {},
  maxFiles = MAX_ATTACHMENTS,
  maxFileBytes = MAX_FILE_BYTES,
  concurrency = DEFAULT_UPLOAD_CONCURRENCY,
  upload,
  onRemoveRemote = null,
  onChange = () => {},
  onProgress = null,
  onAnnouncement = () => {},
} = {}) {
  if (typeof upload !== 'function') throw new TypeError('upload transport is required');
  const byTarget = new Map();
  let seq = 0;
  let activeCount = 0;

  for (const [target, list] of Object.entries(initialFiles || {})) {
    if (!Array.isArray(list) || !list.length) continue;
    byTarget.set(
      target,
      list.map((attachment) => ({
        itemId: `att-${++seq}`,
        target,
        name: attachment.name,
        size: attachment.size,
        mime: attachment.mime,
        status: 'done',
        progress: 100,
        error: null,
        attachment,
        file: null,
        controller: null,
      })),
    );
  }

  function listFor(target) {
    let list = byTarget.get(target);
    if (!list) {
      list = [];
      byTarget.set(target, list);
    }
    return list;
  }

  function notify() {
    onChange();
  }

  function nextQueuedItem() {
    for (const list of byTarget.values()) {
      for (const item of list) {
        if (item.status === 'queued') return item;
      }
    }
    return null;
  }

  function drain() {
    while (activeCount < concurrency) {
      const item = nextQueuedItem();
      if (!item) break;
      startUpload(item);
    }
  }

  function startUpload(item) {
    const controller = new AbortController();
    item.status = 'uploading';
    item.progress = 0;
    item.error = null;
    item.controller = controller;
    activeCount += 1;
    onAnnouncement(`Enviando ${item.name}…`);
    notify();

    Promise.resolve()
      .then(() =>
        upload(item.file, {
          signal: controller.signal,
          onProgress: (percent) => {
            if (item.status !== 'uploading' || item.controller !== controller) return;
            const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
            if (clamped !== item.progress) {
              item.progress = clamped;
              if (typeof onProgress === 'function') onProgress(item);
              else notify();
            }
          },
        }),
      )
      .then((result) => {
        if (item.controller !== controller || controller.signal.aborted) return;
        item.status = 'done';
        item.progress = 100;
        item.attachment = result;
        item.name = result.name || item.name;
        item.size = result.size ?? item.size;
        item.mime = result.mime || item.mime;
        item.file = null;
        item.controller = null;
        onAnnouncement(`Anexo pronto: ${item.name}.`);
      })
      .catch((err) => {
        if (item.controller !== controller || controller.signal.aborted || isAbortError(err)) return;
        item.status = 'error';
        item.error = err?.message || 'Falha ao enviar anexo.';
        item.controller = null;
        onAnnouncement(`Falha ao enviar ${item.name}: ${item.error}`);
      })
      .finally(() => {
        activeCount = Math.max(0, activeCount - 1);
        notify();
        drain();
      });
  }

  function enqueue(target, files) {
    const list = listFor(target);
    const accepted = [];
    const rejected = [];
    for (const file of files || []) {
      const activeOrDoneCount = list.filter((i) => i.status !== 'error').length;
      const check = validateClientFile(file, activeOrDoneCount, { maxFiles, maxFileBytes });
      if (!check.ok) {
        rejected.push({ file, code: check.code, message: check.message });
        if (check.code === 'max_files') break;
        continue;
      }
      const item = {
        itemId: `att-${++seq}`,
        target,
        name: String(file.name || 'arquivo'),
        size: Number(file.size) || 0,
        mime: file.type || '',
        status: 'queued',
        progress: 0,
        error: null,
        attachment: null,
        file,
        controller: null,
      };
      list.push(item);
      accepted.push(item);
    }
    if (accepted.length) {
      notify();
      drain();
    }
    return { accepted, rejected };
  }

  function cancel(target, itemId) {
    const list = byTarget.get(target);
    if (!list) return false;
    const index = list.findIndex((item) => item.itemId === itemId);
    if (index < 0) return false;
    const item = list[index];
    if (item.status !== 'queued' && item.status !== 'uploading') return false;
    if (item.controller) {
      const controller = item.controller;
      item.controller = null;
      controller.abort();
    }
    list.splice(index, 1);
    onAnnouncement(`Envio cancelado: ${item.name}.`);
    notify();
    drain();
    return true;
  }

  function retry(target, itemId) {
    const list = byTarget.get(target);
    if (!list) return false;
    const item = list.find((entry) => entry.itemId === itemId);
    if (!item || item.status !== 'error' || !item.file) return false;
    const activeOrDoneCount = list.filter((entry) => entry.status !== 'error').length;
    if (activeOrDoneCount >= maxFiles) {
      onAnnouncement(`Use até ${maxFiles} anexos por mensagem.`);
      return false;
    }
    item.status = 'queued';
    item.progress = 0;
    item.error = null;
    notify();
    drain();
    return true;
  }

  function remove(target, itemId) {
    const list = byTarget.get(target);
    if (!list) return false;
    const index = list.findIndex((entry) => entry.itemId === itemId);
    if (index < 0) return false;
    const item = list[index];
    if (item.controller) {
      const controller = item.controller;
      item.controller = null;
      controller.abort();
    }
    list.splice(index, 1);
    if (item.status === 'done' && item.attachment?.id && typeof onRemoveRemote === 'function') {
      Promise.resolve(onRemoveRemote(item.attachment.id)).catch(() => {});
    }
    onAnnouncement(`Anexo removido: ${item.name}.`);
    notify();
    drain();
    return true;
  }

  function removeSent(target, ids) {
    const list = byTarget.get(target);
    if (!list || !Array.isArray(ids) || !ids.length) return;
    const idSet = new Set(ids);
    const next = list.filter((item) => !(item.status === 'done' && item.attachment && idSet.has(item.attachment.id)));
    if (next.length) byTarget.set(target, next);
    else byTarget.delete(target);
    notify();
  }

  function clearConversation(target) {
    const list = byTarget.get(target);
    if (!list) return;
    for (const item of list) {
      if (item.controller) item.controller.abort();
    }
    byTarget.delete(target);
    notify();
  }

  function items(target) {
    return [...(byTarget.get(target) || [])];
  }

  function readyAttachments(target) {
    return (byTarget.get(target) || [])
      .filter((item) => item.status === 'done' && item.attachment)
      .map((item) => item.attachment);
  }

  function hasActiveUploads(target) {
    const list = target === undefined
      ? [...byTarget.values()].flat()
      : (byTarget.get(target) || []);
    return list.some((item) => item.status === 'queued' || item.status === 'uploading');
  }

  function hasFailedUploads(target) {
    return (byTarget.get(target) || []).some((item) => item.status === 'error');
  }

  function exportReadyFiles() {
    const snapshot = {};
    for (const [target] of byTarget.entries()) {
      const ready = readyAttachments(target);
      if (ready.length) snapshot[target] = ready;
    }
    return snapshot;
  }

  return {
    enqueue,
    cancel,
    retry,
    remove,
    removeSent,
    clearConversation,
    items,
    readyAttachments,
    hasActiveUploads,
    hasFailedUploads,
    exportReadyFiles,
  };
}

function decodeBase64ToBytes(base64) {
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return Uint8Array.from(Buffer.from(base64, 'base64'));
}

export function createPreviewManager({
  fetchPreview,
  createObjectURL = (blob) => URL.createObjectURL(blob),
  revokeObjectURL = (url) => URL.revokeObjectURL(url),
  maxEntries = DEFAULT_PREVIEW_CACHE_ENTRIES,
  maxBytes = DEFAULT_PREVIEW_CACHE_BYTES,
} = {}) {
  if (typeof fetchPreview !== 'function') throw new TypeError('fetchPreview is required');
  const cache = new Map();
  let totalBytes = 0;
  let activeController = null;
  let activeVersion = 0;

  function cacheKey(messageId, target) {
    return `${messageId}::${target}`;
  }

  function deleteKey(key) {
    const entry = cache.get(key);
    if (!entry) return false;
    totalBytes -= entry.bytes;
    cache.delete(key);
    if (entry.url) revokeObjectURL(entry.url);
    return true;
  }

  function evictIfNeeded() {
    while ((cache.size > maxEntries || totalBytes > maxBytes) && cache.size > 0) {
      const oldestKey = cache.keys().next().value;
      deleteKey(oldestKey);
    }
  }

  function cancelActive() {
    activeVersion += 1;
    if (activeController) {
      const controller = activeController;
      activeController = null;
      controller.abort();
    }
  }

  async function open({ messageId, target, forceRefresh = false } = {}) {
    cancelActive();
    const version = activeVersion;
    const key = cacheKey(messageId, target);

    if (!forceRefresh && cache.has(key)) {
      const cached = cache.get(key);
      cache.delete(key);
      cache.set(key, cached);
      return { file: cached.file, url: cached.url, cached: true, version };
    }

    const controller = new AbortController();
    activeController = controller;
    let file;
    try {
      file = await fetchPreview({ messageId, target, signal: controller.signal });
    } finally {
      if (activeController === controller) activeController = null;
    }

    if (version !== activeVersion || controller.signal.aborted) {
      const err = new Error('Pré-visualização cancelada.');
      err.name = 'AbortError';
      throw err;
    }

    let blob;
    let bytesCount = 0;
    if (file.text !== undefined) {
      blob = new Blob([file.text], { type: 'text/plain;charset=utf-8' });
      bytesCount = blob.size;
    } else {
      const bytes = decodeBase64ToBytes(file.data || '');
      blob = new Blob([bytes], { type: file.mime || 'application/octet-stream' });
      bytesCount = bytes.byteLength;
    }

    const url = createObjectURL(blob);
    const entry = { file, url, bytes: bytesCount };

    if (maxEntries > 0 && bytesCount <= maxBytes) {
      deleteKey(key);
      cache.set(key, entry);
      totalBytes += bytesCount;
      evictIfNeeded();
      return { file, url, cached: false, transient: false, version };
    }

    return { file, url, cached: false, transient: true, version };
  }

  function releaseTransient(url) {
    if (!url) return;
    for (const entry of cache.values()) {
      if (entry.url === url) return;
    }
    revokeObjectURL(url);
  }

  function close() {
    cancelActive();
  }

  function clear() {
    cancelActive();
    for (const key of [...cache.keys()]) deleteKey(key);
  }

  function stats() {
    return { entries: cache.size, bytes: totalBytes, maxEntries, maxBytes };
  }

  return { open, close, clear, releaseTransient, stats };
}

export function updateAttachmentProgress(container, item) {
  if (!container || !item?.itemId) return false;
  const card = container.querySelector(`[data-item-id="${item.itemId}"]`);
  if (!card) return false;
  const bar = card.querySelector('[data-progress-bar]');
  const label = card.querySelector('[data-progress-label]');
  if (bar) {
    bar.value = item.progress;
    bar.setAttribute?.('value', String(item.progress));
  }
  if (label) label.textContent = `${item.progress}%`;
  return Boolean(bar || label);
}

export function syncAttachmentTray(tray, items, {
  createGrid,
  createCard,
  getRenderKey = (item) => `${item.status}:${item.attachment?.id || ''}:${item.error || ''}`,
  updateCard = null,
} = {}) {
  if (!tray) return { created: 0, reused: 0, replaced: 0, removed: 0 };
  if (!items || !items.length) {
    tray.replaceChildren();
    return { created: 0, reused: 0, replaced: 0, removed: 0 };
  }

  let grid = tray.querySelector('.attachment-grid');
  if (!grid) {
    grid = createGrid();
    tray.replaceChildren(grid);
  }

  const existingById = new Map();
  for (const child of [...grid.children]) {
    const id = child.getAttribute?.('data-item-id') || child.dataset?.itemId;
    if (id) existingById.set(id, child);
  }

  const activeDoc = tray.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const nextIds = new Set(items.map((item) => item.itemId));
  const stats = { created: 0, reused: 0, replaced: 0, removed: 0 };

  for (const [id, child] of existingById.entries()) {
    if (!nextIds.has(id)) {
      child.remove();
      existingById.delete(id);
      stats.removed += 1;
    }
  }

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const renderKey = getRenderKey(item);
    const existing = existingById.get(item.itemId);
    let node;

    if (existing && (existing.getAttribute?.('data-render-key') || existing.dataset?.renderKey) === renderKey) {
      node = existing;
      if (typeof updateCard === 'function') updateCard(node, item);
      stats.reused += 1;
    } else {
      node = createCard(item);
      node.setAttribute?.('data-item-id', item.itemId);
      node.setAttribute?.('data-render-key', renderKey);
      if (existing) {
        const hadFocus = Boolean(
          activeDoc?.activeElement
          && (activeDoc.activeElement === existing || existing.contains?.(activeDoc.activeElement)),
        );
        existing.replaceWith(node);
        if (hadFocus) node.focus?.();
        stats.replaced += 1;
      } else {
        stats.created += 1;
      }
    }

    const currentAtIndex = grid.children[index];
    if (currentAtIndex !== node) {
      if (currentAtIndex) grid.insertBefore(node, currentAtIndex);
      else grid.append(node);
    }
  }

  return stats;
}

export function renderAttachmentCard(item, {
  el,
  button,
  t = (text) => text,
  locale = () => 'pt-BR',
  fileURL = (file) => file?.url || '',
  openPdfPreview = null,
  tray = null,
  isSending = () => false,
  getCurrentItem = null,
  onCancel = () => {},
  onRemove = () => {},
  onRetry = () => {},
  onEscape = null,
} = {}) {
  const card = el('div', {
    class: `attachment-card attachment-status-${item.status}`,
    role: 'listitem',
    tabindex: '0',
    'data-item-id': item.itemId,
    'aria-label': `${item.name} (${formatFileSize(item.size, locale())})`,
  });

  card.addEventListener?.('keydown', (e) => {
    const cards = tray ? [...tray.querySelectorAll('.attachment-card')] : [];
    const index = cards.indexOf(card);
    if (e.key === 'ArrowRight' && index >= 0 && cards[index + 1]) {
      e.preventDefault();
      cards[index + 1].focus();
    } else if (e.key === 'ArrowLeft' && index > 0 && cards[index - 1]) {
      e.preventDefault();
      cards[index - 1].focus();
    } else if (e.key === 'Escape' && typeof onEscape === 'function') {
      e.preventDefault();
      onEscape();
    } else if (e.key === 'Delete' && e.target === card && !isSending()) {
      e.preventDefault();
      const current = typeof getCurrentItem === 'function' ? getCurrentItem(item.itemId) : item;
      if (!current) return;
      if (current.status === 'queued' || current.status === 'uploading') onCancel(current.itemId);
      else onRemove(current.itemId);
    }
  });

  const sendingNow = Boolean(isSending());
  if (item.status === 'done' && item.attachment) {
    const f = item.attachment;
    const url = fileURL(f);
    if (f.mime?.startsWith('image/')) {
      const img = el('img', { src: url, alt: f.name, loading: 'lazy' });
      const link = el('a', { href: url, target: '_blank', rel: 'noopener' });
      link.append(img);
      card.append(link);
    } else if (f.mime?.startsWith('video/')) {
      card.append(el('video', { src: url, controls: '', preload: 'metadata', playsinline: '' }));
    } else if (f.mime?.startsWith('audio/')) {
      card.append(el('audio', { src: url, controls: '', preload: 'metadata' }));
    } else if (f.mime === 'application/pdf' && typeof openPdfPreview === 'function') {
      card.append(button(t('Prévia do PDF'), () => openPdfPreview(f, url)));
    } else {
      card.append(el('span', { class: 'file-symbol' }, t('Arquivo')));
    }
    card.append(
      el('a', { href: url, target: '_blank', rel: 'noopener', class: 'file-name' }, f.name),
      el('small', {}, formatFileSize(f.size, locale())),
    );
    const removeBtn = button(t('Remover'), () => onRemove(item.itemId), 'secondary');
    removeBtn.disabled = sendingNow;
    card.append(removeBtn);
  } else {
    card.append(el('span', { class: 'file-name' }, item.name), el('small', {}, formatFileSize(item.size, locale())));
    if (item.status === 'queued' || item.status === 'uploading') {
      const progress = el('progress', {
        max: '100',
        value: String(item.progress),
        'data-progress-bar': '',
        'aria-label': t('Progresso do envio'),
      });
      card.append(
        progress,
        el('small', { 'data-progress-label': '' }, item.status === 'queued' ? t('Na fila…') : `${item.progress}%`),
      );
      const cancelBtn = button(t('Cancelar'), () => onCancel(item.itemId), 'secondary');
      cancelBtn.disabled = sendingNow;
      card.append(cancelBtn);
    } else if (item.status === 'error') {
      card.append(el('p', { class: 'attachment-error', role: 'alert' }, t(item.error || 'Falha ao enviar anexo.')));
      const actions = el('div', { class: 'attachment-actions' });
      const retryBtn = button(t('Tentar novamente'), () => onRetry(item.itemId), 'secondary');
      const removeBtn = button(t('Remover'), () => onRemove(item.itemId), 'secondary');
      retryBtn.disabled = sendingNow;
      removeBtn.disabled = sendingNow;
      actions.append(retryBtn, removeBtn);
      card.append(actions);
    }
  }

  return card;
}
