const PREVIEW_CHAR_LIMIT = 12000;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function summarizeMessage(msg, index, t) {
  const role = msg.role === 'user' ? t('Você') : msg.from || msg.role || t('Assistente');
  const snippet = String(msg.text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  return `#${index + 1} · ${role}${snippet ? `: ${snippet}` : ''}`;
}

export function filterExportableMessages(messages = [], jobs = []) {
  const a2aJobIds = new Set((jobs || []).filter((j) => j?.a2a).map((j) => j.id));
  return (messages || []).filter((m) => m && !m.superseded && !a2aJobIds.has(m.jobId));
}

export function listExportableConversations(state, t) {
  const items = [];
  for (const agent of state.agents || []) {
    items.push({ id: agent.id, label: agent.name || agent.id, kind: t('Agente') });
  }
  for (const ch of state.channels || []) {
    items.push({ id: `channel:${ch.id}`, label: `#${ch.name || ch.id}`, kind: t('Canal') });
  }
  for (const thread of state.messageThreads || []) {
    items.push({ id: thread.id, label: thread.title || thread.id, kind: t('Thread') });
  }
  return items;
}

export function downloadTextFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime || 'text/plain; charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'codexbot-export.txt';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function openExportDialog({
  state,
  selected,
  initialConversationIds,
  getConversationMessages,
  api,
  el,
  button,
  t,
  openDialog,
  toast,
}) {
  const conversations = listExportableConversations(state, t);
  const validIds = new Set(conversations.map((c) => c.id));
  const requestedIds = Array.isArray(initialConversationIds)
    ? initialConversationIds.filter((id) => typeof id === 'string' && validIds.has(id))
    : [];
  const selectedIds = new Set(
    requestedIds.length
      ? requestedIds
      : selected && validIds.has(selected)
        ? [selected]
        : conversations.slice(0, 1).map((c) => c.id)
  );
  let format = 'markdown';
  let useRange = false;
  let fromMessageId = '';
  let toMessageId = '';
  let includeAttachments = true;
  let includeToolOutputs = true;
  let redactSecrets = true;
  let latestResult = null;
  let latestPayloadKey = '';
  let requestVersion = 0;
  let busy = false;

  const box = el('div', { class: 'export-dialog' });
  box.append(
    el(
      'p',
      { class: 'export-privacy-note' },
      t('Exportação local: o arquivo é gerado no seu Mac e baixado para este dispositivo, sem envio a terceiros.')
    )
  );

  // 1. Conversation selection
  const convFieldset = el('fieldset', { class: 'export-section' });
  convFieldset.append(el('legend', {}, t('Conversas para exportar')));
  const convActions = el('div', { class: 'export-inline-actions' });
  const convList = el('div', { class: 'export-conv-list' });
  const checkboxes = new Map();

  function buildPayload() {
    return {
      conversationIds: [...selectedIds],
      format,
      includeAttachments,
      includeToolOutputs,
      redactSecrets,
      ...(selectedIds.size === 1 && useRange ? { fromMessageId, toMessageId } : {}),
    };
  }

  function markDirty() {
    latestPayloadKey = '';
    updateRangeVisibility();
  }

  for (const conv of conversations) {
    const id = `export-conv-${conv.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const input = el('input', { type: 'checkbox', id });
    input.checked = selectedIds.has(conv.id);
    input.addEventListener('change', () => {
      if (input.checked) selectedIds.add(conv.id);
      else selectedIds.delete(conv.id);
      markDirty();
    });
    checkboxes.set(conv.id, input);
    const label = el('label', { class: 'export-check-row', for: id });
    label.append(input, el('span', {}, conv.label), el('small', { class: 'muted' }, conv.kind));
    convList.append(label);
  }

  convActions.append(
    button(t('Apenas atual'), () => {
      selectedIds.clear();
      if (selected && checkboxes.has(selected)) selectedIds.add(selected);
      for (const [id, input] of checkboxes) input.checked = selectedIds.has(id);
      markDirty();
    }),
    button(t('Selecionar todas'), () => {
      for (const [id, input] of checkboxes) {
        selectedIds.add(id);
        input.checked = true;
      }
      markDirty();
    })
  );
  convFieldset.append(convActions, convList);
  box.append(convFieldset);

  // 2. Message range (only when 1 conversation is selected)
  const rangeFieldset = el('fieldset', { class: 'export-section' });
  rangeFieldset.append(el('legend', {}, t('Intervalo de mensagens')));
  const rangeToggleId = 'export-use-range';
  const rangeToggle = el('input', { type: 'checkbox', id: rangeToggleId });
  const rangeToggleLabel = el('label', { class: 'export-check-row', for: rangeToggleId });
  rangeToggleLabel.append(rangeToggle, el('span', {}, t('Exportar apenas um intervalo de mensagens')));
  const rangeControls = el('div', { class: 'export-range-grid' });
  const fromSelect = el('select', { id: 'export-from-msg' });
  const toSelect = el('select', { id: 'export-to-msg' });
  const fromWrap = el('label', { for: 'export-from-msg' }, t('De'));
  fromWrap.append(fromSelect);
  const toWrap = el('label', { for: 'export-to-msg' }, t('Até'));
  toWrap.append(toSelect);
  rangeControls.append(fromWrap, toWrap);
  rangeControls.hidden = true;

  rangeToggle.addEventListener('change', () => {
    useRange = rangeToggle.checked;
    rangeControls.hidden = !useRange;
    latestPayloadKey = '';
  });
  fromSelect.addEventListener('change', () => {
    fromMessageId = fromSelect.value;
    latestPayloadKey = '';
  });
  toSelect.addEventListener('change', () => {
    toMessageId = toSelect.value;
    latestPayloadKey = '';
  });

  rangeFieldset.append(rangeToggleLabel, rangeControls);
  box.append(rangeFieldset);

  function updateRangeVisibility() {
    if (selectedIds.size !== 1) {
      rangeFieldset.hidden = true;
      useRange = false;
      rangeToggle.checked = false;
      rangeControls.hidden = true;
      return;
    }
    const [onlyId] = [...selectedIds];
    const msgs = filterExportableMessages(getConversationMessages(onlyId), state.jobs);
    if (!msgs.length) {
      rangeFieldset.hidden = true;
      useRange = false;
      rangeToggle.checked = false;
      rangeControls.hidden = true;
      return;
    }
    rangeFieldset.hidden = false;
    fromSelect.replaceChildren();
    toSelect.replaceChildren();
    msgs.forEach((m, index) => {
      const label = summarizeMessage(m, index, t);
      fromSelect.append(el('option', { value: m.id }, label));
      toSelect.append(el('option', { value: m.id }, label));
    });
    if (!msgs.some((m) => m.id === fromMessageId)) fromMessageId = msgs[0].id;
    if (!msgs.some((m) => m.id === toMessageId)) toMessageId = msgs.at(-1).id;
    fromSelect.value = fromMessageId;
    toSelect.value = toMessageId;
  }

  // 3. Format selector
  const formatFieldset = el('fieldset', { class: 'export-section' });
  formatFieldset.append(el('legend', {}, t('Formato')));
  const formatRow = el('div', { class: 'export-format-row' });
  for (const opt of [
    { value: 'markdown', label: 'Markdown (.md)' },
    { value: 'json', label: 'JSON (.json)' },
    { value: 'html', label: t('HTML autocontido (.html)') },
  ]) {
    const id = `export-format-${opt.value}`;
    const radio = el('input', { type: 'radio', name: 'export-format', value: opt.value, id });
    radio.checked = opt.value === format;
    radio.addEventListener('change', () => {
      if (radio.checked) {
        format = opt.value;
        latestPayloadKey = '';
      }
    });
    const label = el('label', { class: 'export-radio-chip', for: id });
    label.append(radio, el('span', {}, opt.label));
    formatRow.append(label);
  }
  formatFieldset.append(formatRow);
  box.append(formatFieldset);

  // 4. Options
  const optionsFieldset = el('fieldset', { class: 'export-section' });
  optionsFieldset.append(el('legend', {}, t('Opções')));
  function addOption(id, labelText, initial, onChange) {
    const input = el('input', { type: 'checkbox', id });
    input.checked = initial;
    input.addEventListener('change', () => {
      onChange(input.checked);
      latestPayloadKey = '';
    });
    const label = el('label', { class: 'export-check-row', for: id });
    label.append(input, el('span', {}, labelText));
    optionsFieldset.append(label);
  }
  addOption('export-redact-secrets', t('Ocultar segredos e credenciais (recomendado)'), redactSecrets, (v) => {
    redactSecrets = v;
  });
  addOption('export-include-attachments', t('Incluir anexos (metadados)'), includeAttachments, (v) => {
    includeAttachments = v;
  });
  addOption('export-include-tools', t('Incluir mensagens de sistema, cards e delegações'), includeToolOutputs, (v) => {
    includeToolOutputs = v;
  });
  box.append(optionsFieldset);

  // 5. Status, stats, and preview
  const statusEl = el('p', { class: 'export-status', role: 'status', 'aria-live': 'polite' });
  const errorEl = el('p', { class: 'export-error', role: 'alert' });
  const previewPre = el('pre', { class: 'export-preview', role: 'region', tabindex: '0', 'aria-label': t('Prévia da exportação') });

  async function generateExport() {
    if (!selectedIds.size) {
      errorEl.textContent = t('Selecione pelo menos uma conversa para exportar.');
      return null;
    }
    const version = ++requestVersion;
    const payload = buildPayload();
    const payloadKey = JSON.stringify(payload);
    busy = true;
    box.setAttribute('aria-busy', 'true');
    errorEl.textContent = '';
    statusEl.textContent = t('Gerando prévia…');
    previewBtn.disabled = true;
    downloadBtn.disabled = true;
    try {
      const result = await api('export', payload);
      if (version !== requestVersion || payloadKey !== JSON.stringify(buildPayload())) {
        return null;
      }
      latestResult = result;
      latestPayloadKey = payloadKey;
      const stats = result.stats || {};
      const sizeText = `${formatBytes(stats.bytes)} / ${formatBytes(stats.limitBytes)}`;
      const redactedText = payload.redactSecrets
        ? t(' · {count} segredo(s) ocultado(s)', { count: stats.redactionsCount || 0 })
        : '';
      statusEl.textContent = t('{conversations} conversa(s) · {messages} mensagem(ns) · {size}{redacted}', {
        conversations: stats.conversationCount || 0,
        messages: stats.messageCount || 0,
        size: sizeText,
        redacted: redactedText,
      });
      const text = String(result.content || '');
      previewPre.textContent =
        text.length > PREVIEW_CHAR_LIMIT
          ? `${text.slice(0, PREVIEW_CHAR_LIMIT)}\n\n… (${t('prévia truncada; o arquivo baixado contém tudo')})`
          : text;
      return result;
    } catch (err) {
      if (version === requestVersion) {
        errorEl.textContent = t(err.message || 'Não foi possível gerar a exportação.');
        statusEl.textContent = '';
      }
      return null;
    } finally {
      if (version === requestVersion) {
        busy = false;
        box.removeAttribute('aria-busy');
        previewBtn.disabled = false;
        downloadBtn.disabled = false;
      }
    }
  }

  const actions = el('div', { class: 'export-actions' });
  const previewBtn = button(t('Atualizar prévia'), () => generateExport());
  const downloadBtn = button(
    t('Baixar arquivo'),
    async () => {
      const currentKey = JSON.stringify(buildPayload());
      const result = latestResult && latestPayloadKey === currentKey ? latestResult : await generateExport();
      if (!result) return;
      downloadTextFile(result.filename, result.content, result.mime);
      toast(t('Arquivo exportado: {name}', { name: result.filename }));
    },
    'primary'
  );
  actions.append(previewBtn, downloadBtn);
  box.append(actions, statusEl, errorEl, previewPre);

  updateRangeVisibility();
  openDialog(t('Exportar conversas'), box);
  void generateExport();
}
