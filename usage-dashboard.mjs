import fs from 'node:fs';
import path from 'node:path';
import {
  SCHEMA_VERSION,
  readUsageLedger,
  aggregateUsage,
  detectAnomalies,
} from './usage-ledger.mjs';

export const VALID_PERIODS = new Set(['24h', '7d', '30d', 'all']);
export const DEFAULT_PERIOD = '7d';
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
export const MAX_PERIOD_BUCKETS = 60;
export const MAX_ANOMALIES = 50;
export const MAX_CONVERSATION_FILTER_OPTIONS = 100;

const PERIOD_CONFIG = {
  '24h': { windowMs: 24 * 60 * 60 * 1000, bucketMs: 60 * 60 * 1000 },
  '7d': { windowMs: 7 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000 },
  '30d': { windowMs: 30 * 24 * 60 * 60 * 1000, bucketMs: 24 * 60 * 60 * 1000 },
  all: { windowMs: null, bucketMs: 24 * 60 * 60 * 1000 },
};

/**
 * Resolves the local usage ledger path inside the runtime directory unless
 * explicitly overridden via CODEXBOT_USAGE_LEDGER.
 */
export function resolveUsageLedgerPath(dataDir, env = process.env) {
  const override = typeof env?.CODEXBOT_USAGE_LEDGER === 'string'
    ? env.CODEXBOT_USAGE_LEDGER.trim()
    : '';
  if (override) {
    return path.resolve(override);
  }
  return path.join(dataDir, 'usage-ledger.jsonl');
}

/**
 * Extracts a provider identifier only when explicitly present on the event
 * or encoded as a `provider/model` prefix. Never fabricates provider names.
 */
export function extractProvider(event) {
  if (!event || typeof event !== 'object') return null;
  if (typeof event.provider === 'string' && event.provider.trim()) {
    return event.provider.trim();
  }
  if (typeof event.model === 'string') {
    const slash = event.model.indexOf('/');
    if (slash > 0 && slash < event.model.length - 1) {
      return event.model.slice(0, slash).trim() || null;
    }
  }
  return null;
}

function parseBoundedInt(value, fallback, min, max, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new RangeError(`${name} deve ser um inteiro entre ${min} e ${max}.`);
  }
  return num;
}

function normalizeFilterString(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}

function summarizeGroup(events) {
  let runs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let totalTokens = 0;
  let totalDurationMs = 0;
  let errorCount = 0;
  let lastTimestamp = null;

  for (const event of events) {
    runs += 1;
    inputTokens += event.inputTokens;
    outputTokens += event.outputTokens;
    cachedInputTokens += event.cachedInputTokens;
    totalTokens += event.totalTokens;
    totalDurationMs += event.durationMs;
    if (event.status !== 'ok') errorCount += 1;
    if (!lastTimestamp || event.timestamp > lastTimestamp) {
      lastTimestamp = event.timestamp;
    }
  }

  return {
    runs,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
    totalDurationMs,
    avgDurationMs: runs > 0 ? Math.round(totalDurationMs / runs) : 0,
    errorCount,
    lastTimestamp,
  };
}

/**
 * Queries the local usage ledger and returns a bounded, UI-ready payload
 * with period aggregation, conversation breakdown, optional provider/model
 * filters, and detected anomalies.
 */
export function queryUsageDashboard(filePath, options = {}) {
  const periodRaw = normalizeFilterString(options.period) ?? DEFAULT_PERIOD;
  if (!VALID_PERIODS.has(periodRaw)) {
    throw new RangeError(`Período inválido: ${periodRaw}. Use 24h, 7d, 30d ou all.`);
  }
  const period = periodRaw;
  const limit = parseBoundedInt(options.limit, DEFAULT_LIMIT, 1, MAX_LIMIT, 'limit');
  const offset = parseBoundedInt(options.offset, 0, 0, 100000, 'offset');

  const conversationFilter = normalizeFilterString(options.conversationId);
  const providerFilter = normalizeFilterString(options.provider);
  const modelFilter = normalizeFilterString(options.model);
  const conversationLabels = options.conversationLabels && typeof options.conversationLabels === 'object'
    ? options.conversationLabels
    : Object.create(null);

  const nowMs = options.now !== undefined && options.now !== null
    ? (typeof options.now === 'number' ? options.now : Date.parse(options.now))
    : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new RangeError('Parâmetro now inválido.');
  }

  const { windowMs, bucketMs } = PERIOD_CONFIG[period];
  const sinceMs = windowMs !== null ? nowMs - windowMs : null;
  const untilMs = nowMs;

  const resolvedPath = path.resolve(filePath);
  const ledgerExists = fs.existsSync(resolvedPath);
  const { events, stats } = ledgerExists
    ? readUsageLedger(resolvedPath, options.readOptions ?? {})
    : { events: [], stats: { filesRead: 0, linesRead: 0, validEvents: 0, invalidEvents: 0, skippedLines: 0 } };

  // Events within the selected period (used to populate available filter options)
  const periodEvents = events.filter((event) => {
    const tsMs = Date.parse(event.timestamp);
    if (sinceMs !== null && tsMs < sinceMs) return false;
    if (tsMs > untilMs) return false;
    return true;
  });

  const providerSet = new Set();
  const modelSet = new Set();
  const conversationTotals = new Map();

  for (const event of periodEvents) {
    const provider = extractProvider(event);
    if (provider) providerSet.add(provider);
    if (!providerFilter || provider === providerFilter) {
      modelSet.add(event.model);
    }
    const convId = event.threadId ?? 'unassigned';
    conversationTotals.set(convId, (conversationTotals.get(convId) ?? 0) + event.totalTokens);
  }

  const availableProviders = Array.from(providerSet).sort();
  const availableModels = Array.from(modelSet).sort();
  const availableConversations = Array.from(conversationTotals.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_CONVERSATION_FILTER_OPTIONS)
    .map(([id, totalTokens]) => ({
      id,
      label: id === 'unassigned'
        ? 'Sem conversa associada'
        : (conversationLabels[id] || id),
      totalTokens,
    }));

  // Apply active filters (conversation, provider, model)
  const matchesFilters = (event) => {
    if (conversationFilter) {
      const convId = event.threadId ?? 'unassigned';
      if (convId !== conversationFilter) return false;
    }
    if (providerFilter && extractProvider(event) !== providerFilter) {
      return false;
    }
    if (modelFilter && event.model !== modelFilter) {
      return false;
    }
    return true;
  };

  // Keep full history matching non-time filters so anomaly detection has preceding baselines
  const baselineScopedEvents = events.filter(matchesFilters);
  const filteredPeriodEvents = periodEvents.filter(matchesFilters);

  const aggregation = aggregateUsage(filteredPeriodEvents, {
    bucketMs,
    since: sinceMs,
    until: untilMs,
    now: nowMs,
  });

  // Group by conversation
  const byConversationMap = new Map();
  for (const event of filteredPeriodEvents) {
    const convId = event.threadId ?? 'unassigned';
    if (!byConversationMap.has(convId)) byConversationMap.set(convId, []);
    byConversationMap.get(convId).push(event);
  }

  const allConversations = Array.from(byConversationMap.entries())
    .map(([id, group]) => ({
      conversationId: id,
      label: id === 'unassigned'
        ? 'Sem conversa associada'
        : (conversationLabels[id] || id),
      ...summarizeGroup(group),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.conversationId.localeCompare(b.conversationId));

  const conversationItems = allConversations.slice(offset, offset + limit);
  const hasMoreConversations = offset + conversationItems.length < allConversations.length;

  // Group by model
  const byModel = Object.entries(aggregation.byModel)
    .map(([model, summary]) => ({
      model,
      provider: extractProvider({ model }),
      ...summary,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model));

  // Bound period buckets for very large 'all' histories
  const rawBuckets = aggregation.byWindow;
  const bucketsTruncated = rawBuckets.length > MAX_PERIOD_BUCKETS;
  const byPeriod = bucketsTruncated
    ? rawBuckets.slice(rawBuckets.length - MAX_PERIOD_BUCKETS)
    : rawBuckets;

  // Detect anomalies using the ledger's anomaly detector
  const anomalyReport = detectAnomalies(baselineScopedEvents, {
    ...(options.anomalyOptions ?? {}),
    observationSince: sinceMs,
    observationUntil: untilMs,
  });
  const totalAnomalies = anomalyReport.anomalies.length;
  const anomalies = anomalyReport.anomalies.slice(0, MAX_ANOMALIES);

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    filters: {
      period,
      conversationId: conversationFilter,
      provider: providerFilter,
      model: modelFilter,
      limit,
      offset,
    },
    availableFilters: {
      providers: availableProviders,
      models: availableModels,
      conversations: availableConversations,
    },
    summary: {
      ...aggregation.totals,
      conversationCount: allConversations.length,
    },
    byPeriod,
    byConversation: {
      items: conversationItems,
      total: allConversations.length,
      limit,
      offset,
      hasMore: hasMoreConversations,
    },
    byModel,
    anomalies,
    meta: {
      ledgerExists,
      filesRead: stats.filesRead,
      validEvents: stats.validEvents,
      invalidEvents: stats.invalidEvents,
      skippedLines: stats.skippedLines,
      bucketsTruncated,
      anomaliesTruncated: totalAnomalies > MAX_ANOMALIES,
      totalAnomalies,
    },
  };
}
