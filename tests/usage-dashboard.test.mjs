import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageLedger } from '../usage-ledger.mjs';
import {
  queryUsageDashboard,
  extractProvider,
  resolveUsageLedgerPath,
  MAX_PERIOD_BUCKETS,
} from '../usage-dashboard.mjs';
import {
  buildUsageQueryString,
  createUsageController,
  renderUsagePanel,
  formatTokenCount,
} from '../dist/usage-panel.mjs';
import { createTabMemory } from '../dist/navigation.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-usage-dash-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Minimal DOM shim for testing renderUsagePanel without external dependencies
function createMiniDom() {
  class MiniNode {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attrs = Object.create(null);
      this.listeners = Object.create(null);
      this._text = '';
      this.className = '';
      this.value = '';
      this.selected = false;
      this.disabled = false;
      this.ownerDocument = doc;
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent).join('');
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'value') this.value = String(v);
      if (k === 'disabled') this.disabled = true;
    }
    getAttribute(k) {
      return this.attrs[k] ?? null;
    }
    append(...nodes) {
      for (const n of nodes) this.children.push(n);
    }
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }
    click() {
      for (const fn of this.listeners.click || []) fn({ target: this });
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
      const out = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if (matches(child, selector)) out.push(child);
          visit(child);
        }
      };
      visit(this);
      return out;
    }
  }
  function matches(node, selector) {
    if (!node || !node.tagName) return false;
    if (selector.startsWith('#')) return node.attrs.id === selector.slice(1);
    if (selector.startsWith('.')) {
      return (node.className || '').split(/\s+/).includes(selector.slice(1));
    }
    return node.tagName.toLowerCase() === selector.toLowerCase();
  }
  const doc = {
    createElement(tag) {
      return new MiniNode(tag);
    },
    createTextNode(text) {
      return { textContent: String(text), children: [] };
    },
  };
  return { doc, container: new MiniNode('section') };
}

test('extractProvider only returns explicit or slash-prefixed providers', () => {
  assert.equal(extractProvider({ model: 'openai/gpt-5' }), 'openai');
  assert.equal(extractProvider({ model: 'anthropic/claude-4' }), 'anthropic');
  assert.equal(extractProvider({ provider: 'google', model: 'gemini-2.5' }), 'google');
  assert.equal(extractProvider({ model: 'gpt-5-mini' }), null);
  assert.equal(extractProvider({ model: '/leading-slash' }), null);
});

test('resolveUsageLedgerPath respects CODEXBOT_USAGE_LEDGER override and defaults to runtime dir', () => {
  assert.equal(
    resolveUsageLedgerPath('/tmp/runtime', {}),
    path.join('/tmp/runtime', 'usage-ledger.jsonl')
  );
  assert.equal(
    resolveUsageLedgerPath('/tmp/runtime', { CODEXBOT_USAGE_LEDGER: '/tmp/custom.jsonl' }),
    path.resolve('/tmp/custom.jsonl')
  );
});

test('queryUsageDashboard handles missing ledger gracefully (empty state)', () => {
  withTempDir((dir) => {
    const filePath = path.join(dir, 'missing-ledger.jsonl');
    const result = queryUsageDashboard(filePath, { now: '2026-12-29T15:00:00.000Z' });
    assert.equal(result.meta.ledgerExists, false);
    assert.equal(result.summary.runs, 0);
    assert.equal(result.summary.totalTokens, 0);
    assert.deepEqual(result.byConversation.items, []);
    assert.deepEqual(result.availableFilters.providers, []);
    assert.deepEqual(result.availableFilters.models, []);
    assert.deepEqual(result.anomalies, []);
  });
});

test('queryUsageDashboard aggregates by conversation, period, provider/model, and detects anomalies', () => {
  withTempDir((dir) => {
    const filePath = path.join(dir, 'usage-ledger.jsonl');
    const ledger = createUsageLedger({ filePath });
    const now = Date.parse('2026-12-29T15:00:00.000Z');

    // Baseline runs for routine-a + token spike anomaly
    for (let i = 0; i < 5; i++) {
      ledger.record({
        eventId: `base-${i}`,
        timestamp: new Date(now - (10 - i) * 3600_000).toISOString(),
        model: 'openai/gpt-5',
        routine: 'daily-brief',
        threadId: 'general-manager',
        inputTokens: 100,
        outputTokens: 50,
        durationMs: 500,
      });
    }
    // Spike event in general-manager
    ledger.record({
      eventId: 'spike-1',
      timestamp: new Date(now - 1 * 3600_000).toISOString(),
      model: 'openai/gpt-5',
      routine: 'daily-brief',
      threadId: 'general-manager',
      inputTokens: 1500,
      outputTokens: 500,
      durationMs: 800,
    });
    // Another conversation with different provider/model
    ledger.record({
      eventId: 'other-1',
      timestamp: new Date(now - 2 * 3600_000).toISOString(),
      model: 'anthropic/claude-4',
      routine: 'code-review',
      threadId: 'thread-abc',
      inputTokens: 400,
      outputTokens: 200,
      cachedInputTokens: 100,
      durationMs: 1200,
    });

    const full = queryUsageDashboard(filePath, {
      period: '24h',
      now,
      conversationLabels: {
        'general-manager': 'General Manager',
        'thread-abc': 'Revisão de PR',
      },
    });

    assert.equal(full.meta.ledgerExists, true);
    assert.equal(full.summary.runs, 7);
    assert.equal(full.summary.conversationCount, 2);
    assert.deepEqual(full.availableFilters.providers, ['anthropic', 'openai']);
    assert.deepEqual(full.availableFilters.models, ['anthropic/claude-4', 'openai/gpt-5']);
    assert.equal(full.byConversation.items[0].conversationId, 'general-manager');
    assert.equal(full.byConversation.items[0].label, 'General Manager');
    assert.equal(full.byConversation.items[1].label, 'Revisão de PR');
    assert.ok(full.anomalies.some((a) => a.type === 'token_spike' && a.routine === 'daily-brief'));

    // Provider filter narrows results
    const anthropicOnly = queryUsageDashboard(filePath, {
      period: '24h',
      provider: 'anthropic',
      now,
    });
    assert.equal(anthropicOnly.summary.runs, 1);
    assert.equal(anthropicOnly.summary.totalTokens, 600);
    assert.deepEqual(anthropicOnly.availableFilters.models, ['anthropic/claude-4']);

    // Conversation filter narrows results
    const convOnly = queryUsageDashboard(filePath, {
      period: '24h',
      conversationId: 'thread-abc',
      now,
    });
    assert.equal(convOnly.summary.runs, 1);
    assert.equal(convOnly.byConversation.items[0].conversationId, 'thread-abc');
  });
});

test('queryUsageDashboard paginates large conversation lists and bounds period buckets', () => {
  withTempDir((dir) => {
    const filePath = path.join(dir, 'usage-ledger.jsonl');
    const ledger = createUsageLedger({ filePath });
    const now = Date.parse('2026-12-29T15:00:00.000Z');

    // 70 distinct conversations across 70 distinct days
    for (let i = 0; i < 70; i++) {
      ledger.record({
        eventId: `conv-evt-${i}`,
        timestamp: new Date(now - i * 24 * 3600_000).toISOString(),
        model: 'gpt-5-mini',
        threadId: `conv-${String(i).padStart(3, '0')}`,
        inputTokens: 100 + i,
        outputTokens: 50,
        durationMs: 200,
      });
    }

    const page1 = queryUsageDashboard(filePath, { period: 'all', limit: 20, offset: 0, now });
    assert.equal(page1.byConversation.total, 70);
    assert.equal(page1.byConversation.items.length, 20);
    assert.equal(page1.byConversation.hasMore, true);
    assert.equal(page1.byPeriod.length, MAX_PERIOD_BUCKETS);
    assert.equal(page1.meta.bucketsTruncated, true);
    // Models without provider prefix should NOT fabricate provider filter options
    assert.deepEqual(page1.availableFilters.providers, []);

    const page2 = queryUsageDashboard(filePath, { period: 'all', limit: 20, offset: 20, now });
    assert.equal(page2.byConversation.items.length, 20);
    assert.equal(page2.byConversation.hasMore, true);
    assert.notEqual(page1.byConversation.items[0].conversationId, page2.byConversation.items[0].conversationId);
  });
});

test('queryUsageDashboard rejects invalid period and out-of-range pagination', () => {
  withTempDir((dir) => {
    const filePath = path.join(dir, 'usage-ledger.jsonl');
    assert.throws(() => queryUsageDashboard(filePath, { period: '999y' }), RangeError);
    assert.throws(() => queryUsageDashboard(filePath, { limit: 500 }), RangeError);
    assert.throws(() => queryUsageDashboard(filePath, { offset: -1 }), RangeError);
  });
});

test('createUsageController enforces cooldown, pagination, contextual filter, and error/empty states', async () => {
  let clock = 1000;
  let calls = [];
  let mode = 'ready';

  const controller = createUsageController({
    now: () => clock,
    cooldownMs: 30_000,
    pageSize: 2,
    fetchUsage: async (route) => {
      calls.push(route);
      if (mode === 'error') throw new Error('Falha de rede simulada');
      if (mode === 'empty') {
        return {
          summary: { runs: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0, avgDurationMs: 0, errorCount: 0, conversationCount: 0 },
          availableFilters: { providers: [], models: [], conversations: [] },
          byPeriod: [],
          byConversation: { items: [], total: 0, limit: 2, offset: 0, hasMore: false },
          byModel: [],
          anomalies: [],
          meta: { ledgerExists: true, totalAnomalies: 0 },
        };
      }
      const isPage2 = route.includes('offset=2');
      return {
        summary: { runs: 4, inputTokens: 800, outputTokens: 200, cachedInputTokens: 50, totalTokens: 1000, avgDurationMs: 400, errorCount: 0, conversationCount: 3 },
        availableFilters: { providers: [], models: ['gpt-5'], conversations: [{ id: 'c1', label: 'Agent 1' }] },
        byPeriod: [{ windowStart: '2026-12-29T00:00:00.000Z', totalTokens: 1000, runs: 4 }],
        byConversation: isPage2
          ? { items: [{ conversationId: 'c3', label: 'Agent 3', runs: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, errorCount: 0 }], total: 3, limit: 2, offset: 2, hasMore: false }
          : {
              items: [
                { conversationId: 'c1', label: 'Agent 1', runs: 2, inputTokens: 500, outputTokens: 100, totalTokens: 600, errorCount: 0 },
                { conversationId: 'c2', label: 'Agent 2', runs: 1, inputTokens: 200, outputTokens: 50, totalTokens: 250, errorCount: 0 },
              ],
              total: 3,
              limit: 2,
              offset: 0,
              hasMore: true,
            },
        byModel: [{ model: 'gpt-5', provider: null, runs: 4, totalTokens: 1000 }],
        anomalies: [],
        meta: { ledgerExists: true, totalAnomalies: 0 },
      };
    },
  });

  // Initial load
  await controller.load();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().conversations.length, 2);
  assert.equal(calls.length, 1);

  // Within cooldown -> no redundant fetch
  clock += 5_000;
  await controller.load();
  assert.equal(calls.length, 1);

  // Load more appends page 2
  await controller.loadMore();
  assert.equal(calls.length, 2);
  assert.equal(controller.getState().conversations.length, 3);
  assert.equal(controller.getState().data.byConversation.hasMore, false);

  // Contextual open for conversation
  await controller.openForConversation('c1');
  assert.equal(controller.getState().filters.conversationId, 'c1');
  assert.ok(calls[calls.length - 1].includes('conversationId=c1'));

  // Empty state
  mode = 'empty';
  await controller.load({ force: true });
  assert.equal(controller.getState().phase, 'empty');

  // Error state after reset
  controller.reset();
  mode = 'error';
  await controller.load({ force: true });
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().error, 'Falha de rede simulada');
});

test('renderUsagePanel renders states, hides provider filter when absent, and shows contextual banner', async () => {
  const { doc, container } = createMiniDom();
  const controller = createUsageController({
    fetchUsage: async () => ({
      summary: { runs: 2, inputTokens: 1200, outputTokens: 300, cachedInputTokens: 100, totalTokens: 1500, avgDurationMs: 500, errorCount: 1, conversationCount: 1 },
      availableFilters: { providers: [], models: ['gpt-5'], conversations: [{ id: 'gm', label: 'General Manager' }] },
      byPeriod: [{ windowStart: '2026-12-29T00:00:00.000Z', totalTokens: 1500, runs: 2 }],
      byConversation: {
        items: [{ conversationId: 'gm', label: 'General Manager', runs: 2, inputTokens: 1200, outputTokens: 300, totalTokens: 1500, errorCount: 1 }],
        total: 1,
        limit: 25,
        offset: 0,
        hasMore: false,
      },
      byModel: [{ model: 'gpt-5', provider: null, runs: 2, totalTokens: 1500 }],
      anomalies: [{ type: 'token_spike', severity: 'high', routine: 'daily', message: 'Spike detected' }],
      meta: { ledgerExists: true, totalAnomalies: 1 },
    }),
  });

  // Loading state before fetch completes
  renderUsagePanel(container, controller, { document: doc });
  assert.ok(container.querySelector('.usage-loading'));

  await controller.openForConversation('gm');
  renderUsagePanel(container, controller, { document: doc, currentConversationId: 'gm', currentConversationLabel: 'General Manager' });

  // Provider select should be omitted when providers list is empty
  assert.equal(container.querySelector('#usage-provider'), null);
  assert.ok(container.querySelector('#usage-model'));
  assert.ok(container.querySelector('.usage-context-banner'));
  assert.ok(container.querySelector('.usage-anomaly-item'));
  assert.equal(formatTokenCount(1500), '1.5k');
  assert.equal(buildUsageQueryString({ period: '7d', conversationId: 'gm' }), '/api/usage?period=7d&conversationId=gm');
});

test('regression: errorRuns renders numerically, period change clears provider/model, and filter failure does not show stale data', async () => {
  const { doc, container } = createMiniDom();
  let failNext = false;
  const controller = createUsageController({
    fetchUsage: async () => {
      if (failNext) throw new Error('Erro simulado após troca de filtro');
      return {
        summary: { runs: 3, inputTokens: 900, outputTokens: 100, cachedInputTokens: 0, totalTokens: 1000, avgDurationMs: 200, errorRuns: 2, conversationCount: 1 },
        availableFilters: { providers: ['openai'], models: ['openai/gpt-5'], conversations: [{ id: 'gm', label: 'GM' }] },
        byPeriod: [{ windowStart: '2026-12-29T00:00:00.000Z', totalTokens: 1000, runs: 3 }],
        byConversation: { items: [], total: 0, limit: 25, offset: 0, hasMore: false },
        byModel: [{ model: 'openai/gpt-5', provider: 'openai', runs: 3, totalTokens: 1000 }],
        anomalies: [],
        meta: { ledgerExists: true, totalAnomalies: 0 },
      };
    },
  });

  await controller.setFilter({ provider: 'openai', model: 'openai/gpt-5' });
  renderUsagePanel(container, controller, { document: doc });
  const kpiValues = container.querySelectorAll('.usage-kpi-value').map((n) => n.textContent);
  assert.equal(kpiValues[3], '2');
  assert.ok(!kpiValues.includes('undefined'));

  // Changing period clears provider/model; if fetch fails, phase becomes error (no stale data)
  failNext = true;
  await controller.setFilter({ period: '24h' });
  assert.equal(controller.getState().filters.provider, '');
  assert.equal(controller.getState().filters.model, '');
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().data, null);
});

test('regression: dist/app.js does not invoke icon() before paths is initialized for usage UI', () => {
  const appSource = fs.readFileSync(new URL('../dist/app.js', import.meta.url), 'utf8');
  const pathsIdx = appSource.indexOf('const paths=');
  const usageTabIdx = appSource.indexOf("id:'tab-usage'");
  assert.ok(pathsIdx > 0 && usageTabIdx > 0);
  const slice = appSource.slice(usageTabIdx, pathsIdx);
  assert.equal(slice.includes("icon('activity')"), false);
  assert.ok(slice.includes("'data-icon':'activity'"));
});

test('navigation tab memory accepts usage tab', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  const mem = createTabMemory(storage);
  assert.equal(mem.set('general-manager', 'usage'), true);
  assert.equal(mem.get('general-manager'), 'usage');
});
