export const DEFAULT_PAGE_SIZE = 25;
export const REFRESH_COOLDOWN_MS = 30_000;

export function buildUsageQueryString(filters = {}) {
  const params = new URLSearchParams();
  if (filters.period) params.set('period', String(filters.period));
  if (filters.conversationId) params.set('conversationId', String(filters.conversationId));
  if (filters.provider) params.set('provider', String(filters.provider));
  if (filters.model) params.set('model', String(filters.model));
  if (Number.isInteger(filters.limit) && filters.limit > 0) params.set('limit', String(filters.limit));
  if (Number.isInteger(filters.offset) && filters.offset > 0) params.set('offset', String(filters.offset));
  const qs = params.toString();
  return qs ? `/api/usage?${qs}` : '/api/usage';
}

export function formatTokenCount(value) {
  const n = Number(value) || 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatDurationMs(ms) {
  const n = Number(ms) || 0;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)} s`;
  return `${Math.round(n)} ms`;
}

function formatBucketLabel(isoString, period) {
  try {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return isoString;
    if (period === '24h') {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', timeZone: 'UTC' });
  } catch {
    return isoString;
  }
}

export function createUsageController({
  fetchUsage,
  onUpdate = () => {},
  cooldownMs = REFRESH_COOLDOWN_MS,
  pageSize = DEFAULT_PAGE_SIZE,
  now = () => Date.now(),
}) {
  const state = {
    phase: 'idle',
    refreshing: false,
    loadingMore: false,
    error: null,
    filters: {
      period: '7d',
      conversationId: '',
      provider: '',
      model: '',
      limit: pageSize,
    },
    data: null,
    conversations: [],
    lastFetchedAt: 0,
  };

  let requestSeq = 0;

  function emit() {
    onUpdate(getState());
  }

  function getState() {
    return {
      ...state,
      filters: { ...state.filters },
      conversations: state.conversations.slice(),
    };
  }

  async function load({ force = false, append = false } = {}) {
    if (append) {
      if (state.loadingMore || !state.data?.byConversation?.hasMore) return getState();
    } else if (!force && state.lastFetchedAt > 0 && now() - state.lastFetchedAt < cooldownMs) {
      return getState();
    }

    const seq = ++requestSeq;
    const offset = append ? state.conversations.length : 0;

    if (append) {
      state.loadingMore = true;
    } else if (state.data) {
      state.refreshing = true;
      state.error = null;
    } else {
      state.phase = 'loading';
      state.error = null;
    }
    emit();

    try {
      const route = buildUsageQueryString({
        ...state.filters,
        offset,
      });
      const payload = await fetchUsage(route);
      if (seq !== requestSeq) return getState();

      state.data = payload;
      const incoming = Array.isArray(payload?.byConversation?.items)
        ? payload.byConversation.items
        : [];
      state.conversations = append ? [...state.conversations, ...incoming] : incoming;
      state.lastFetchedAt = now();
      state.refreshing = false;
      state.loadingMore = false;
      state.error = null;
      state.phase = (payload?.summary?.runs ?? 0) > 0 ? 'ready' : 'empty';
      emit();
      return getState();
    } catch (err) {
      if (seq !== requestSeq) return getState();
      state.refreshing = false;
      state.loadingMore = false;
      state.error = err?.message || 'Não foi possível carregar os dados de uso.';
      if (!state.data) {
        state.phase = 'error';
      }
      emit();
      return getState();
    }
  }

  function setFilter(patch = {}) {
    const next = { ...state.filters, ...patch };
    if (Object.hasOwn(patch, 'period') && patch.period !== state.filters.period) {
      next.provider = '';
      next.model = '';
    } else if (Object.hasOwn(patch, 'provider') && patch.provider !== state.filters.provider) {
      next.model = '';
    }
    state.filters = next;
    state.data = null;
    state.conversations = [];
    return load({ force: true, append: false });
  }

  function openForConversation(conversationId) {
    state.filters = {
      ...state.filters,
      conversationId: conversationId || '',
    };
    state.data = null;
    state.conversations = [];
    return load({ force: true, append: false });
  }

  function clearFilters() {
    state.filters = {
      ...state.filters,
      conversationId: '',
      provider: '',
      model: '',
    };
    state.data = null;
    state.conversations = [];
    return load({ force: true, append: false });
  }

  function loadMore() {
    return load({ force: true, append: true });
  }

  function reset() {
    requestSeq += 1;
    state.phase = 'idle';
    state.refreshing = false;
    state.loadingMore = false;
    state.error = null;
    state.data = null;
    state.conversations = [];
    state.lastFetchedAt = 0;
    emit();
  }

  return {
    getState,
    load,
    setFilter,
    openForConversation,
    clearFilters,
    loadMore,
    reset,
  };
}

function makeEl(doc, tag, attrs = {}, ...children) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? doc.createTextNode(child) : child);
  }
  return node;
}

export function renderUsagePanel(container, controller, options = {}) {
  const doc = options.document || container.ownerDocument;
  const t = options.t || ((s, vars) => {
    if (!vars) return s;
    return s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ''));
  });
  const state = controller.getState();
  const data = state.data;
  const filters = state.filters;

  container.textContent = '';

  const root = makeEl(doc, 'div', { class: 'usage-dashboard' });

  // Header
  const header = makeEl(doc, 'div', { class: 'usage-header' });
  const heading = makeEl(doc, 'div', { class: 'usage-heading' },
    makeEl(doc, 'h2', { text: t('Uso de tokens') }),
    makeEl(doc, 'p', {
      class: 'usage-subtitle',
      text: t('Consumo local registrado por conversa, período e modelo.'),
    })
  );
  const actions = makeEl(doc, 'div', { class: 'usage-header-actions' });
  const refreshBtn = makeEl(doc, 'button', {
    type: 'button',
    class: 'secondary usage-refresh',
    disabled: state.phase === 'loading' || state.refreshing,
    text: state.refreshing ? t('Atualizando…') : t('Atualizar'),
  });
  refreshBtn.addEventListener('click', () => { void controller.load({ force: true }); });
  actions.append(refreshBtn);
  header.append(heading, actions);
  root.append(header);

  // Contextual conversation banner when filtered
  if (filters.conversationId) {
    const matched = data?.availableFilters?.conversations?.find((c) => c.id === filters.conversationId);
    const label = matched?.label
      || (filters.conversationId === options.currentConversationId ? options.currentConversationLabel : null)
      || filters.conversationId;
    const banner = makeEl(doc, 'div', { class: 'usage-context-banner' },
      makeEl(doc, 'span', { text: t('Filtrado para a conversa: {name}', { name: label }) })
    );
    const clearConvBtn = makeEl(doc, 'button', {
      type: 'button',
      class: 'ghost usage-clear-context',
      text: t('Ver todas as conversas'),
    });
    clearConvBtn.addEventListener('click', () => { void controller.setFilter({ conversationId: '' }); });
    banner.append(clearConvBtn);
    root.append(banner);
  }

  // Filter bar
  const filterBar = makeEl(doc, 'div', { class: 'usage-filters', role: 'region', 'aria-label': t('Filtros de uso') });

  const periodSelect = makeEl(doc, 'select', { id: 'usage-period', 'aria-label': t('Período') });
  for (const [value, label] of [
    ['24h', t('Últimas 24h')],
    ['7d', t('Últimos 7 dias')],
    ['30d', t('Últimos 30 dias')],
    ['all', t('Todo o período')],
  ]) {
    const opt = makeEl(doc, 'option', { value, text: label });
    if (filters.period === value) opt.selected = true;
    periodSelect.append(opt);
  }
  periodSelect.addEventListener('change', () => { void controller.setFilter({ period: periodSelect.value }); });
  filterBar.append(makeEl(doc, 'label', { class: 'usage-filter-field' }, makeEl(doc, 'span', { text: t('Período') }), periodSelect));

  // Conversation filter
  const convOptions = data?.availableFilters?.conversations || [];
  const convSelect = makeEl(doc, 'select', { id: 'usage-conversation', 'aria-label': t('Conversa') });
  convSelect.append(makeEl(doc, 'option', { value: '', text: t('Todas as conversas') }));
  let hasSelectedConv = !filters.conversationId;
  for (const c of convOptions) {
    const opt = makeEl(doc, 'option', { value: c.id, text: c.label });
    if (filters.conversationId === c.id) {
      opt.selected = true;
      hasSelectedConv = true;
    }
    convSelect.append(opt);
  }
  if (!hasSelectedConv && filters.conversationId) {
    const opt = makeEl(doc, 'option', { value: filters.conversationId, text: filters.conversationId });
    opt.selected = true;
    convSelect.append(opt);
  }
  convSelect.addEventListener('change', () => { void controller.setFilter({ conversationId: convSelect.value }); });
  filterBar.append(makeEl(doc, 'label', { class: 'usage-filter-field' }, makeEl(doc, 'span', { text: t('Conversa') }), convSelect));

  // Provider filter — ONLY when provider data exists (or an active provider filter is set)
  const providers = data?.availableFilters?.providers || [];
  if (providers.length > 0 || filters.provider) {
    const providerSelect = makeEl(doc, 'select', { id: 'usage-provider', 'aria-label': t('Provedor') });
    providerSelect.append(makeEl(doc, 'option', { value: '', text: t('Todos os provedores') }));
    let hasSelectedProvider = !filters.provider;
    for (const p of providers) {
      const opt = makeEl(doc, 'option', { value: p, text: p });
      if (filters.provider === p) {
        opt.selected = true;
        hasSelectedProvider = true;
      }
      providerSelect.append(opt);
    }
    if (!hasSelectedProvider && filters.provider) {
      const opt = makeEl(doc, 'option', { value: filters.provider, text: filters.provider });
      opt.selected = true;
      providerSelect.append(opt);
    }
    providerSelect.addEventListener('change', () => { void controller.setFilter({ provider: providerSelect.value }); });
    filterBar.append(makeEl(doc, 'label', { class: 'usage-filter-field' }, makeEl(doc, 'span', { text: t('Provedor') }), providerSelect));
  }

  // Model filter — ONLY when model data exists (or an active model filter is set)
  const models = data?.availableFilters?.models || [];
  if (models.length > 0 || filters.model) {
    const modelSelect = makeEl(doc, 'select', { id: 'usage-model', 'aria-label': t('Modelo') });
    modelSelect.append(makeEl(doc, 'option', { value: '', text: t('Todos os modelos') }));
    let hasSelectedModel = !filters.model;
    for (const m of models) {
      const opt = makeEl(doc, 'option', { value: m, text: m });
      if (filters.model === m) {
        opt.selected = true;
        hasSelectedModel = true;
      }
      modelSelect.append(opt);
    }
    if (!hasSelectedModel && filters.model) {
      const opt = makeEl(doc, 'option', { value: filters.model, text: filters.model });
      opt.selected = true;
      modelSelect.append(opt);
    }
    modelSelect.addEventListener('change', () => { void controller.setFilter({ model: modelSelect.value }); });
    filterBar.append(makeEl(doc, 'label', { class: 'usage-filter-field' }, makeEl(doc, 'span', { text: t('Modelo') }), modelSelect));
  }

  root.append(filterBar);

  // Inline refresh error banner when previous data exists
  if (state.error && state.phase !== 'error') {
    const errBanner = makeEl(doc, 'div', { class: 'usage-state usage-error-inline', role: 'alert' },
      makeEl(doc, 'span', { text: state.error })
    );
    const retryBtn = makeEl(doc, 'button', { type: 'button', class: 'secondary', text: t('Tentar novamente') });
    retryBtn.addEventListener('click', () => { void controller.load({ force: true }); });
    errBanner.append(retryBtn);
    root.append(errBanner);
  }

  // Loading state
  if (state.phase === 'loading' || state.phase === 'idle') {
    root.append(
      makeEl(doc, 'div', { class: 'usage-state usage-loading', role: 'status', 'aria-busy': 'true' },
        makeEl(doc, 'p', { text: t('Carregando registros de uso…') })
      )
    );
    container.append(root);
    return;
  }

  // Error state
  if (state.phase === 'error') {
    const errBox = makeEl(doc, 'div', { class: 'usage-state usage-error', role: 'alert' },
      makeEl(doc, 'h3', { text: t('Erro ao carregar uso') }),
      makeEl(doc, 'p', { text: state.error })
    );
    const retryBtn = makeEl(doc, 'button', { type: 'button', class: 'primary', text: t('Tentar novamente') });
    retryBtn.addEventListener('click', () => { void controller.load({ force: true }); });
    errBox.append(retryBtn);
    root.append(errBox);
    container.append(root);
    return;
  }

  // Empty state
  if (state.phase === 'empty') {
    const hasActiveFilter = Boolean(filters.conversationId || filters.provider || filters.model);
    const ledgerExists = Boolean(data?.meta?.ledgerExists);
    const emptyBox = makeEl(doc, 'div', { class: 'usage-state usage-empty', role: 'status' },
      makeEl(doc, 'h3', {
        text: !ledgerExists
          ? t('Nenhum registro de uso encontrado')
          : t('Sem consumo neste recorte'),
      }),
      makeEl(doc, 'p', {
        text: !ledgerExists
          ? t('Os registros locais de uso de tokens aparecerão aqui assim que houver execuções gravadas.')
          : t('Tente ampliar o período ou limpar os filtros ativos.'),
      })
    );
    if (hasActiveFilter) {
      const clearBtn = makeEl(doc, 'button', { type: 'button', class: 'secondary', text: t('Limpar filtros') });
      clearBtn.addEventListener('click', () => { void controller.clearFilters(); });
      emptyBox.append(clearBtn);
    }
    root.append(emptyBox);
    container.append(root);
    return;
  }

  // Ready state: Summary KPIs
  const summary = data.summary;
  const kpiGrid = makeEl(doc, 'div', { class: 'usage-kpi-grid' },
    makeEl(doc, 'div', { class: 'usage-kpi-card' },
      makeEl(doc, 'span', { class: 'usage-kpi-label', text: t('Total de tokens') }),
      makeEl(doc, 'strong', { class: 'usage-kpi-value', text: formatTokenCount(summary.totalTokens) }),
      makeEl(doc, 'small', { text: `${formatTokenCount(summary.inputTokens)} in · ${formatTokenCount(summary.outputTokens)} out` })
    ),
    makeEl(doc, 'div', { class: 'usage-kpi-card' },
      makeEl(doc, 'span', { class: 'usage-kpi-label', text: t('Execuções') }),
      makeEl(doc, 'strong', { class: 'usage-kpi-value', text: String(summary.runs) }),
      makeEl(doc, 'small', { text: t('Média {ms}', { ms: formatDurationMs(summary.avgDurationMs) }) })
    ),
    makeEl(doc, 'div', { class: 'usage-kpi-card' },
      makeEl(doc, 'span', { class: 'usage-kpi-label', text: t('Cache de entrada') }),
      makeEl(doc, 'strong', { class: 'usage-kpi-value', text: formatTokenCount(summary.cachedInputTokens) }),
      makeEl(doc, 'small', { text: t('Conversas: {count}', { count: String(summary.conversationCount) }) })
    ),
    makeEl(doc, 'div', { class: 'usage-kpi-card' },
      makeEl(doc, 'span', { class: 'usage-kpi-label', text: t('Erros') }),
      makeEl(doc, 'strong', { class: 'usage-kpi-value', text: String(summary.errorRuns ?? summary.errorCount ?? 0) }),
      makeEl(doc, 'small', { text: t('Anomalias: {count}', { count: String(data.meta?.totalAnomalies ?? data.anomalies.length) }) })
    )
  );
  root.append(kpiGrid);

  // Anomalies section
  const anomaliesSection = makeEl(doc, 'section', { class: 'usage-section usage-anomalies' },
    makeEl(doc, 'h3', { text: t('Anomalias detectadas') })
  );
  if (!data.anomalies || data.anomalies.length === 0) {
    anomaliesSection.append(makeEl(doc, 'p', { class: 'usage-muted', text: t('Nenhuma anomalia detectada neste período.') }));
  } else {
    const list = makeEl(doc, 'ul', { class: 'usage-anomaly-list' });
    for (const anomaly of data.anomalies) {
      const severity = anomaly.severity === 'high' ? 'high' : 'medium';
      const item = makeEl(doc, 'li', { class: `usage-anomaly-item severity-${severity}` },
        makeEl(doc, 'div', { class: 'usage-anomaly-head' },
          makeEl(doc, 'span', { class: `usage-badge severity-${severity}`, text: severity.toUpperCase() }),
          makeEl(doc, 'strong', { text: anomaly.routine || anomaly.type }),
          makeEl(doc, 'span', { class: 'usage-muted', text: anomaly.type })
        ),
        makeEl(doc, 'p', { text: anomaly.message })
      );
      list.append(item);
    }
    anomaliesSection.append(list);
    if (data.meta?.anomaliesTruncated) {
      anomaliesSection.append(makeEl(doc, 'p', {
        class: 'usage-muted',
        text: t('Exibindo {shown} de {total} anomalias.', {
          shown: String(data.anomalies.length),
          total: String(data.meta.totalAnomalies),
        }),
      }));
    }
  }
  root.append(anomaliesSection);

  // Period breakdown section
  const periodSection = makeEl(doc, 'section', { class: 'usage-section usage-period-section' },
    makeEl(doc, 'h3', { text: t('Consumo por período') })
  );
  const buckets = data.byPeriod || [];
  if (buckets.length === 0) {
    periodSection.append(makeEl(doc, 'p', { class: 'usage-muted', text: t('Sem janelas registradas.') }));
  } else {
    const maxTokens = Math.max(1, ...buckets.map((b) => b.totalTokens));
    const bars = makeEl(doc, 'div', { class: 'usage-bars' });
    for (const bucket of buckets) {
      const pct = Math.max(2, Math.round((bucket.totalTokens / maxTokens) * 100));
      const row = makeEl(doc, 'div', { class: 'usage-bar-row' },
        makeEl(doc, 'span', { class: 'usage-bar-label', text: formatBucketLabel(bucket.windowStart, filters.period) }),
        makeEl(doc, 'div', { class: 'usage-bar-track' },
          makeEl(doc, 'div', { class: 'usage-bar-fill', style: `width:${pct}%` })
        ),
        makeEl(doc, 'span', {
          class: 'usage-bar-value',
          text: `${formatTokenCount(bucket.totalTokens)} (${bucket.runs})`,
        })
      );
      bars.append(row);
    }
    periodSection.append(bars);
    if (data.meta?.bucketsTruncated) {
      periodSection.append(makeEl(doc, 'p', {
        class: 'usage-muted',
        text: t('Exibindo as últimas {count} janelas do período.', { count: String(buckets.length) }),
      }));
    }
  }
  root.append(periodSection);

  // Conversation breakdown section (paginated / bounded)
  const convSection = makeEl(doc, 'section', { class: 'usage-section usage-conversations-section' });
  const totalConvs = data.byConversation?.total ?? state.conversations.length;
  convSection.append(
    makeEl(doc, 'div', { class: 'usage-section-head' },
      makeEl(doc, 'h3', { text: t('Consumo por conversa') }),
      makeEl(doc, 'span', {
        class: 'usage-muted',
        text: t('{shown} de {total}', {
          shown: String(state.conversations.length),
          total: String(totalConvs),
        }),
      })
    )
  );
  const convList = makeEl(doc, 'div', { class: 'usage-list' });
  for (const item of state.conversations) {
    const row = makeEl(doc, 'div', { class: 'usage-list-row' });
    const info = makeEl(doc, 'div', { class: 'usage-list-info' },
      makeEl(doc, 'strong', { text: item.label }),
      makeEl(doc, 'small', {
        class: 'usage-muted',
        text: `${item.runs} ${t('execuções')} · ${formatTokenCount(item.inputTokens)} in · ${formatTokenCount(item.outputTokens)} out${item.errorCount > 0 ? ` · ${item.errorCount} ${t('erros')}` : ''}`,
      })
    );
    const right = makeEl(doc, 'div', { class: 'usage-list-actions' },
      makeEl(doc, 'strong', { class: 'usage-tokens', text: formatTokenCount(item.totalTokens) })
    );
    if (filters.conversationId !== item.conversationId) {
      const filterBtn = makeEl(doc, 'button', { type: 'button', class: 'ghost', text: t('Filtrar') });
      filterBtn.addEventListener('click', () => { void controller.openForConversation(item.conversationId); });
      right.append(filterBtn);
    }
    if (
      options.onSelectConversation
      && item.conversationId !== 'unassigned'
      && (!options.canOpenConversation || options.canOpenConversation(item.conversationId))
    ) {
      const openBtn = makeEl(doc, 'button', { type: 'button', class: 'ghost', text: t('Abrir') });
      openBtn.addEventListener('click', () => { options.onSelectConversation(item.conversationId); });
      right.append(openBtn);
    }
    row.append(info, right);
    convList.append(row);
  }
  convSection.append(convList);

  if (data.byConversation?.hasMore) {
    const loadMoreBtn = makeEl(doc, 'button', {
      type: 'button',
      class: 'secondary usage-load-more',
      disabled: state.loadingMore,
      text: state.loadingMore ? t('Carregando mais…') : t('Carregar mais conversas'),
    });
    loadMoreBtn.addEventListener('click', () => { void controller.loadMore(); });
    convSection.append(loadMoreBtn);
  }
  root.append(convSection);

  // Model breakdown section
  if (data.byModel && data.byModel.length > 0) {
    const modelSection = makeEl(doc, 'section', { class: 'usage-section usage-models-section' },
      makeEl(doc, 'h3', { text: t('Consumo por modelo') })
    );
    const modelList = makeEl(doc, 'div', { class: 'usage-list' });
    for (const m of data.byModel) {
      const row = makeEl(doc, 'div', { class: 'usage-list-row' },
        makeEl(doc, 'div', { class: 'usage-list-info' },
          makeEl(doc, 'strong', { text: m.model }),
          makeEl(doc, 'small', {
            class: 'usage-muted',
            text: `${m.provider ? `${m.provider} · ` : ''}${m.runs} ${t('execuções')}`,
          })
        ),
        makeEl(doc, 'strong', { class: 'usage-tokens', text: formatTokenCount(m.totalTokens) })
      );
      modelList.append(row);
    }
    modelSection.append(modelList);
    root.append(modelSection);
  }

  container.append(root);
}
