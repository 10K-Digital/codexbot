import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 1;

const VALID_STATUSES = new Set(['ok', 'error', 'cancelled', 'timeout']);
const MAX_ID_LENGTH = 128;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROTATED_FILES = 5;
const DEFAULT_BUCKET_MS = 60 * 60 * 1000;

function sanitizeIdentifier(value, fieldName, { required = false, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) {
      throw new TypeError(`${fieldName} is required and must be a non-empty string`);
    }
    return fallback;
  }
  if (typeof value !== 'string') {
    throw new TypeError(`${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) {
      throw new TypeError(`${fieldName} is required and must be a non-empty string`);
    }
    return fallback;
  }
  if (trimmed.length > MAX_ID_LENGTH) {
    throw new RangeError(`${fieldName} exceeds max length of ${MAX_ID_LENGTH} characters`);
  }
  if (/[\r\n\0\t]/.test(trimmed)) {
    throw new TypeError(`${fieldName} must not contain control characters`);
  }
  return trimmed;
}

function sanitizeNonNegativeInt(value, fieldName, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
    throw new RangeError(`${fieldName} must be a non-negative integer`);
  }
  return value;
}

function sanitizeNonNegativeNumber(value, fieldName, fallback = 0) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${fieldName} must be a non-negative finite number`);
  }
  return value;
}

function parseTimestampMs(value, fieldName = 'timestamp') {
  if (value === undefined || value === null) {
    return Date.now();
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`${fieldName} must be a valid non-negative timestamp`);
    }
    return Math.trunc(value);
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) {
      throw new RangeError(`${fieldName} must be a valid Date`);
    }
    return ms;
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) {
      throw new RangeError(`${fieldName} must be a valid ISO-8601 date string`);
    }
    return ms;
  }
  throw new TypeError(`${fieldName} must be a Date, epoch ms number, or ISO-8601 string`);
}

/**
 * Validates and normalizes a usage event using a strict allowlist so prompts,
 * tool payloads, and secrets are never persisted.
 */
export function normalizeUsageEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('Usage event must be a plain object');
  }

  const eventId = sanitizeIdentifier(
    raw.eventId ?? raw.idempotencyKey,
    'eventId',
    { required: false, fallback: null }
  ) ?? crypto.randomUUID();

  const tsMs = parseTimestampMs(raw.timestamp);
  const model = sanitizeIdentifier(raw.model, 'model', { required: true });
  const routine = sanitizeIdentifier(raw.routine, 'routine', { required: false, fallback: null });
  const threadId = sanitizeIdentifier(raw.threadId, 'threadId', { required: false, fallback: null });

  const status = raw.status === undefined || raw.status === null ? 'ok' : String(raw.status).trim().toLowerCase();
  if (!VALID_STATUSES.has(status)) {
    throw new RangeError(`status must be one of: ${Array.from(VALID_STATUSES).join(', ')}`);
  }

  const inputTokens = sanitizeNonNegativeInt(raw.inputTokens, 'inputTokens', 0);
  const outputTokens = sanitizeNonNegativeInt(raw.outputTokens, 'outputTokens', 0);
  const cachedInputTokens = sanitizeNonNegativeInt(raw.cachedInputTokens, 'cachedInputTokens', 0);
  if (cachedInputTokens > inputTokens) {
    throw new RangeError('cachedInputTokens cannot exceed inputTokens');
  }

  const computedTotal = inputTokens + outputTokens;
  const totalTokens = raw.totalTokens === undefined || raw.totalTokens === null
    ? computedTotal
    : sanitizeNonNegativeInt(raw.totalTokens, 'totalTokens', computedTotal);

  if (totalTokens < computedTotal) {
    throw new RangeError('totalTokens cannot be less than inputTokens + outputTokens');
  }

  const durationMs = Math.round(sanitizeNonNegativeNumber(raw.durationMs, 'durationMs', 0));

  return {
    schemaVersion: SCHEMA_VERSION,
    eventId,
    timestamp: new Date(tsMs).toISOString(),
    model,
    routine,
    threadId,
    status,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
    durationMs,
  };
}

function getRotatedPath(filePath, index) {
  return `${filePath}.${index}`;
}

function listLedgerFiles(filePath, maxRotatedFiles = DEFAULT_MAX_ROTATED_FILES) {
  const files = [];
  for (let i = maxRotatedFiles; i >= 1; i -= 1) {
    const candidate = getRotatedPath(filePath, i);
    if (fs.existsSync(candidate)) {
      files.push(candidate);
    }
  }
  if (fs.existsSync(filePath)) {
    files.push(filePath);
  }
  return files;
}

function parseLedgerLine(line) {
  if (!line || !line.trim()) return { kind: 'empty' };
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { kind: 'corrupted' };
  }
  try {
    const event = normalizeUsageEvent(parsed);
    return { kind: 'valid', event };
  } catch {
    return { kind: 'corrupted' };
  }
}

/**
 * Reads and deduplicates events from an append-only JSONL ledger and its rotated
 * files, tolerating truncated or corrupted lines.
 */
export function readUsageLedger(filePath, options = {}) {
  const maxRotatedFiles = sanitizeNonNegativeInt(
    options.maxRotatedFiles,
    'maxRotatedFiles',
    DEFAULT_MAX_ROTATED_FILES
  );
  const sinceMs = options.since !== undefined && options.since !== null
    ? parseTimestampMs(options.since, 'since')
    : null;
  const untilMs = options.until !== undefined && options.until !== null
    ? parseTimestampMs(options.until, 'until')
    : null;
  const modelFilter = options.model ? String(options.model).trim() : null;
  const routineFilter = options.routine ? String(options.routine).trim() : null;
  const threadFilter = options.threadId ? String(options.threadId).trim() : null;
  const statusFilter = options.status ? String(options.status).trim().toLowerCase() : null;

  const files = listLedgerFiles(filePath, maxRotatedFiles);
  const seenIds = new Set();
  const events = [];
  const stats = {
    filesRead: files.length,
    linesRead: 0,
    validEvents: 0,
    corruptedLines: 0,
    duplicateEvents: 0,
  };

  for (const currentFile of files) {
    let rawContent;
    try {
      rawContent = fs.readFileSync(currentFile, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    const lines = rawContent.split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      stats.linesRead += 1;
      const result = parseLedgerLine(line);
      if (result.kind === 'corrupted') {
        stats.corruptedLines += 1;
        continue;
      }
      if (result.kind !== 'valid') continue;

      const { event } = result;
      if (seenIds.has(event.eventId)) {
        stats.duplicateEvents += 1;
        continue;
      }
      seenIds.add(event.eventId);
      stats.validEvents += 1;

      const tsMs = Date.parse(event.timestamp);
      if (sinceMs !== null && tsMs < sinceMs) continue;
      if (untilMs !== null && tsMs > untilMs) continue;
      if (modelFilter !== null && event.model !== modelFilter) continue;
      if (routineFilter !== null && event.routine !== routineFilter) continue;
      if (threadFilter !== null && event.threadId !== threadFilter) continue;
      if (statusFilter !== null && event.status !== statusFilter) continue;

      events.push(event);
    }
  }

  events.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return { events, stats };
}

/**
 * Creates a local append-only usage ledger with validation, idempotency,
 * size-based rotation, and truncated-line tolerance.
 */
export function createUsageLedger(options) {
  if (!options || typeof options.filePath !== 'string' || !options.filePath.trim()) {
    throw new TypeError('createUsageLedger requires a non-empty filePath');
  }
  const filePath = path.resolve(options.filePath);
  const maxFileBytes = sanitizeNonNegativeInt(
    options.maxFileBytes,
    'maxFileBytes',
    DEFAULT_MAX_FILE_BYTES
  );
  if (maxFileBytes < 128) {
    throw new RangeError('maxFileBytes must be at least 128 bytes');
  }
  const maxRotatedFiles = sanitizeNonNegativeInt(
    options.maxRotatedFiles,
    'maxRotatedFiles',
    DEFAULT_MAX_ROTATED_FILES
  );

  let seenIds = null;

  function ensureIndexLoaded() {
    if (seenIds !== null) return;
    seenIds = new Set();
    const { events } = readUsageLedger(filePath, { maxRotatedFiles });
    for (const event of events) {
      seenIds.add(event.eventId);
    }
  }

  function rotateIfNeeded(incomingBytes) {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (stat.size === 0 || stat.size + incomingBytes <= maxFileBytes) {
      return false;
    }

    if (maxRotatedFiles === 0) {
      fs.truncateSync(filePath, 0);
      return true;
    }

    const oldest = getRotatedPath(filePath, maxRotatedFiles);
    if (fs.existsSync(oldest)) {
      fs.unlinkSync(oldest);
    }
    for (let i = maxRotatedFiles - 1; i >= 1; i -= 1) {
      const src = getRotatedPath(filePath, i);
      const dst = getRotatedPath(filePath, i + 1);
      if (fs.existsSync(src)) {
        fs.renameSync(src, dst);
      }
    }
    fs.renameSync(filePath, getRotatedPath(filePath, 1));
    return true;
  }

  function record(rawEvent) {
    ensureIndexLoaded();
    const event = normalizeUsageEvent(rawEvent);
    if (seenIds.has(event.eventId)) {
      return { recorded: false, duplicate: true, rotated: false, event };
    }

    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const rotated = rotateIfNeeded(lineBytes);
    fs.appendFileSync(filePath, line, 'utf8');
    seenIds.add(event.eventId);

    return { recorded: true, duplicate: false, rotated, event };
  }

  function recordBatch(rawEvents) {
    if (!Array.isArray(rawEvents)) {
      throw new TypeError('recordBatch expects an array of events');
    }
    const results = [];
    let recordedCount = 0;
    let duplicateCount = 0;
    let rotationCount = 0;
    for (const raw of rawEvents) {
      const res = record(raw);
      results.push(res);
      if (res.recorded) recordedCount += 1;
      if (res.duplicate) duplicateCount += 1;
      if (res.rotated) rotationCount += 1;
    }
    return { recordedCount, duplicateCount, rotationCount, results };
  }

  function read(readOptions = {}) {
    return readUsageLedger(filePath, { maxRotatedFiles, ...readOptions });
  }

  return {
    filePath,
    maxFileBytes,
    maxRotatedFiles,
    record,
    recordBatch,
    read,
  };
}

function percentile(sortedNumbers, p) {
  if (!sortedNumbers.length) return 0;
  const idx = Math.min(
    sortedNumbers.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedNumbers.length) - 1)
  );
  return sortedNumbers[idx];
}

function median(sortedNumbers) {
  if (!sortedNumbers.length) return 0;
  const mid = Math.floor(sortedNumbers.length / 2);
  if (sortedNumbers.length % 2 === 1) return sortedNumbers[mid];
  return (sortedNumbers[mid - 1] + sortedNumbers[mid]) / 2;
}

function summarizeEvents(events, pricingTable = null) {
  let okRuns = 0;
  let errorRuns = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let totalTokens = 0;
  let totalDurationMs = 0;
  const tokenValues = [];
  const durationValues = [];

  for (const event of events) {
    if (event.status === 'ok') okRuns += 1;
    else errorRuns += 1;
    inputTokens += event.inputTokens;
    outputTokens += event.outputTokens;
    cachedInputTokens += event.cachedInputTokens;
    totalTokens += event.totalTokens;
    totalDurationMs += event.durationMs;
    tokenValues.push(event.totalTokens);
    durationValues.push(event.durationMs);
  }

  tokenValues.sort((a, b) => a - b);
  durationValues.sort((a, b) => a - b);

  const runs = events.length;
  const summary = {
    runs,
    okRuns,
    errorRuns,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    totalTokens,
    totalDurationMs,
    avgTokensPerRun: runs ? Math.round(totalTokens / runs) : 0,
    avgDurationMs: runs ? Math.round(totalDurationMs / runs) : 0,
    p95Tokens: percentile(tokenValues, 95),
    p95DurationMs: percentile(durationValues, 95),
  };

  if (pricingTable) {
    summary.cost = estimateCost(events, pricingTable);
  }

  return summary;
}

/**
 * Estimates optional cost from a caller-provided pricing table:
 * `{ [model]: { inputPer1M, outputPer1M, cachedInputPer1M? } }`.
 * Does not hardcode prices or mutate billing.
 */
export function estimateCost(events, pricingTable, options = {}) {
  if (!pricingTable || typeof pricingTable !== 'object') {
    return null;
  }
  const currency = typeof options.currency === 'string' && options.currency.trim()
    ? options.currency.trim()
    : 'USD';

  let inputCost = 0;
  let cachedInputCost = 0;
  let outputCost = 0;
  let pricedRuns = 0;
  const unpricedModels = new Set();

  for (const event of events) {
    const rate = pricingTable[event.model];
    if (!rate || typeof rate !== 'object') {
      unpricedModels.add(event.model);
      continue;
    }
    const inputPer1M = sanitizeNonNegativeNumber(rate.inputPer1M, `pricing.${event.model}.inputPer1M`, 0);
    const outputPer1M = sanitizeNonNegativeNumber(rate.outputPer1M, `pricing.${event.model}.outputPer1M`, 0);
    const hasCachedRate = rate.cachedInputPer1M !== undefined && rate.cachedInputPer1M !== null;
    const cachedPer1M = hasCachedRate
      ? sanitizeNonNegativeNumber(rate.cachedInputPer1M, `pricing.${event.model}.cachedInputPer1M`, 0)
      : inputPer1M;

    const cachedTokens = event.cachedInputTokens || 0;
    const uncachedInputTokens = Math.max(0, event.inputTokens - cachedTokens);

    inputCost += (uncachedInputTokens / 1_000_000) * inputPer1M;
    cachedInputCost += (cachedTokens / 1_000_000) * cachedPer1M;
    outputCost += (event.outputTokens / 1_000_000) * outputPer1M;
    pricedRuns += 1;
  }

  const round6 = (n) => Math.round(n * 1_000_000) / 1_000_000;
  const totalCost = inputCost + cachedInputCost + outputCost;

  return {
    currency,
    pricedRuns,
    unpricedModels: Array.from(unpricedModels).sort(),
    inputCost: round6(inputCost),
    cachedInputCost: round6(cachedInputCost),
    outputCost: round6(outputCost),
    totalCost: round6(totalCost),
  };
}

/**
 * Aggregates usage events by totals, model, routine, and time window buckets.
 */
export function aggregateUsage(events, options = {}) {
  const bucketMs = sanitizeNonNegativeInt(options.bucketMs, 'bucketMs', DEFAULT_BUCKET_MS);
  if (bucketMs < 1000) {
    throw new RangeError('bucketMs must be at least 1000ms');
  }
  const nowMs = options.now !== undefined && options.now !== null
    ? parseTimestampMs(options.now, 'now')
    : Date.now();
  const windowMs = options.windowMs !== undefined && options.windowMs !== null
    ? sanitizeNonNegativeInt(options.windowMs, 'windowMs', 0)
    : null;
  const sinceMs = options.since !== undefined && options.since !== null
    ? parseTimestampMs(options.since, 'since')
    : (windowMs !== null ? nowMs - windowMs : null);
  const untilMs = options.until !== undefined && options.until !== null
    ? parseTimestampMs(options.until, 'until')
    : null;
  const pricingTable = options.pricingTable ?? null;

  const filtered = events.filter((event) => {
    const tsMs = Date.parse(event.timestamp);
    if (sinceMs !== null && tsMs < sinceMs) return false;
    if (untilMs !== null && tsMs > untilMs) return false;
    return true;
  });

  const byModelMap = new Map();
  const byRoutineMap = new Map();
  const byBucketMap = new Map();

  for (const event of filtered) {
    if (!byModelMap.has(event.model)) byModelMap.set(event.model, []);
    byModelMap.get(event.model).push(event);

    const routineKey = event.routine ?? 'unassigned';
    if (!byRoutineMap.has(routineKey)) byRoutineMap.set(routineKey, []);
    byRoutineMap.get(routineKey).push(event);

    const tsMs = Date.parse(event.timestamp);
    const bucketStart = Math.floor(tsMs / bucketMs) * bucketMs;
    if (!byBucketMap.has(bucketStart)) byBucketMap.set(bucketStart, []);
    byBucketMap.get(bucketStart).push(event);
  }

  const byModel = {};
  for (const key of Array.from(byModelMap.keys()).sort()) {
    byModel[key] = summarizeEvents(byModelMap.get(key), pricingTable);
  }

  const byRoutine = {};
  for (const key of Array.from(byRoutineMap.keys()).sort()) {
    byRoutine[key] = summarizeEvents(byRoutineMap.get(key), pricingTable);
  }

  const byWindow = Array.from(byBucketMap.keys())
    .sort((a, b) => a - b)
    .map((bucketStart) => ({
      windowStart: new Date(bucketStart).toISOString(),
      windowEnd: new Date(bucketStart + bucketMs).toISOString(),
      ...summarizeEvents(byBucketMap.get(bucketStart), pricingTable),
    }));

  return {
    window: {
      since: sinceMs !== null ? new Date(sinceMs).toISOString() : null,
      until: untilMs !== null ? new Date(untilMs).toISOString() : null,
      bucketMs,
    },
    totals: summarizeEvents(filtered, pricingTable),
    byModel,
    byRoutine,
    byWindow,
  };
}

const LEVEL_RANK = { ok: 0, notice: 1, warning: 2, exceeded: 3 };

function classifyBudgetRatio(ratio, thresholds) {
  const [noticeAt, warningAt, exceededAt] = thresholds;
  if (ratio >= exceededAt) return 'exceeded';
  if (ratio >= warningAt) return 'warning';
  if (ratio >= noticeAt) return 'notice';
  return 'ok';
}

function normalizeThresholds(thresholds) {
  if (!thresholds) return [0.5, 0.8, 1.0];
  if (!Array.isArray(thresholds) || thresholds.length !== 3) {
    throw new TypeError('warningThresholds must be a 3-element array [notice, warning, exceeded]');
  }
  const [a, b, c] = thresholds;
  if (!(a > 0 && a < b && b < c)) {
    throw new RangeError('warningThresholds must be strictly increasing positive numbers');
  }
  return [a, b, c];
}

function checkBudgetSpec(scope, target, summary, spec) {
  if (!spec || !summary) return [];
  const thresholds = normalizeThresholds(spec.warningThresholds);
  const alerts = [];

  const checks = [
    ['totalTokens', summary.totalTokens, spec.maxTotalTokens],
    ['runs', summary.runs, spec.maxRuns],
    ['estimatedCost', summary.cost ? summary.cost.totalCost : null, spec.maxEstimatedCost],
  ];

  for (const [metric, current, limit] of checks) {
    if (limit === undefined || limit === null) continue;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
      throw new RangeError(`Budget limit for ${scope}.${target}.${metric} must be a positive number`);
    }
    if (current === null || current === undefined) continue;
    const ratio = current / limit;
    const level = classifyBudgetRatio(ratio, thresholds);
    if (level !== 'ok') {
      alerts.push({
        scope,
        target,
        metric,
        current,
        limit,
        ratio: Math.round(ratio * 1000) / 1000,
        level,
        message: `${scope}:${target} ${metric} at ${Math.round(ratio * 100)}% of observational budget (${current}/${limit})`,
      });
    }
  }
  return alerts;
}

/**
 * Evaluates observational budgets with gradual warning levels.
 * Never blocks execution (`blocked: false`) and never mutates billing.
 */
export function evaluateBudgets(aggregation, budgets = {}) {
  if (!budgets || typeof budgets !== 'object') {
    return { status: 'ok', blocked: false, alerts: [] };
  }

  const alerts = [];
  if (budgets.global) {
    alerts.push(...checkBudgetSpec('global', 'all', aggregation.totals, budgets.global));
  }
  if (budgets.byRoutine && typeof budgets.byRoutine === 'object') {
    for (const [routine, spec] of Object.entries(budgets.byRoutine)) {
      const summary = aggregation.byRoutine[routine];
      if (summary) {
        alerts.push(...checkBudgetSpec('routine', routine, summary, spec));
      }
    }
  }
  if (budgets.byModel && typeof budgets.byModel === 'object') {
    for (const [model, spec] of Object.entries(budgets.byModel)) {
      const summary = aggregation.byModel[model];
      if (summary) {
        alerts.push(...checkBudgetSpec('model', model, summary, spec));
      }
    }
  }

  let status = 'ok';
  for (const alert of alerts) {
    if (LEVEL_RANK[alert.level] > LEVEL_RANK[status]) {
      status = alert.level;
    }
  }

  return {
    status,
    blocked: false,
    alerts,
  };
}

/**
 * Detects anomalous executions relative to each routine's own baseline:
 * - `token_spike`: single run far above routine baseline token usage
 * - `duration_spike`: single run far above routine baseline duration
 * - `short_run_loop`: burst of many short runs in a tight time window
 * - `error_burst`: elevated error count/rate within a routine
 */
export function detectAnomalies(events, options = {}) {
  const minBaselineRuns = sanitizeNonNegativeInt(options.minBaselineRuns, 'minBaselineRuns', 5);
  const tokenSpikeMultiplier = sanitizeNonNegativeNumber(options.tokenSpikeMultiplier, 'tokenSpikeMultiplier', 3.0);
  const minSpikeTokens = sanitizeNonNegativeInt(options.minSpikeTokens, 'minSpikeTokens', 1000);
  const durationSpikeMultiplier = sanitizeNonNegativeNumber(options.durationSpikeMultiplier, 'durationSpikeMultiplier', 3.0);
  const minSpikeDurationMs = sanitizeNonNegativeInt(options.minSpikeDurationMs, 'minSpikeDurationMs', 5000);
  const loopWindowMs = sanitizeNonNegativeInt(options.loopWindowMs, 'loopWindowMs', 60_000);
  const loopMinRuns = sanitizeNonNegativeInt(options.loopMinRuns, 'loopMinRuns', 6);
  const loopMaxDurationMs = sanitizeNonNegativeInt(options.loopMaxDurationMs, 'loopMaxDurationMs', 5_000);
  const errorBurstMinErrors = sanitizeNonNegativeInt(options.errorBurstMinErrors, 'errorBurstMinErrors', 3);
  const errorBurstMinRatio = sanitizeNonNegativeNumber(options.errorBurstMinRatio, 'errorBurstMinRatio', 0.5);

  const byRoutine = new Map();
  for (const event of events) {
    const key = event.routine ?? 'unassigned';
    if (!byRoutine.has(key)) byRoutine.set(key, []);
    byRoutine.get(key).push(event);
  }

  const anomalies = [];
  const baselines = {};

  for (const routine of Array.from(byRoutine.keys()).sort()) {
    const routineEvents = byRoutine.get(routine)
      .slice()
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    const tokenList = routineEvents.map((e) => e.totalTokens).sort((a, b) => a - b);
    const durationList = routineEvents.map((e) => e.durationMs).sort((a, b) => a - b);
    const medianTokens = median(tokenList);
    const medianDurationMs = median(durationList);

    baselines[routine] = {
      runs: routineEvents.length,
      medianTokens,
      p95Tokens: percentile(tokenList, 95),
      medianDurationMs,
      p95DurationMs: percentile(durationList, 95),
    };

    if (routineEvents.length >= minBaselineRuns) {
      for (const event of routineEvents) {
        if (
          medianTokens > 0 &&
          event.totalTokens >= minSpikeTokens &&
          event.totalTokens >= medianTokens * tokenSpikeMultiplier
        ) {
          const ratio = Math.round((event.totalTokens / medianTokens) * 100) / 100;
          anomalies.push({
            type: 'token_spike',
            severity: ratio >= tokenSpikeMultiplier * 2 ? 'high' : 'medium',
            routine,
            eventId: event.eventId,
            timestamp: event.timestamp,
            observed: event.totalTokens,
            baseline: medianTokens,
            ratio,
            message: `Routine "${routine}" consumed ${event.totalTokens} tokens (${ratio}x baseline median ${medianTokens})`,
          });
        }

        if (
          medianDurationMs > 0 &&
          event.durationMs >= minSpikeDurationMs &&
          event.durationMs >= medianDurationMs * durationSpikeMultiplier
        ) {
          const ratio = Math.round((event.durationMs / medianDurationMs) * 100) / 100;
          anomalies.push({
            type: 'duration_spike',
            severity: ratio >= durationSpikeMultiplier * 2 ? 'high' : 'medium',
            routine,
            eventId: event.eventId,
            timestamp: event.timestamp,
            observed: event.durationMs,
            baseline: medianDurationMs,
            ratio,
            message: `Routine "${routine}" ran for ${event.durationMs}ms (${ratio}x baseline median ${medianDurationMs}ms)`,
          });
        }
      }
    }

    // Sliding window detection for tight short-run loops
    const shortRuns = routineEvents.filter((e) => e.durationMs <= loopMaxDurationMs);
    let bestLoop = null;
    let left = 0;
    for (let right = 0; right < shortRuns.length; right += 1) {
      const rightTs = Date.parse(shortRuns[right].timestamp);
      while (rightTs - Date.parse(shortRuns[left].timestamp) > loopWindowMs) {
        left += 1;
      }
      const count = right - left + 1;
      if (count >= loopMinRuns && (!bestLoop || count > bestLoop.count)) {
        bestLoop = {
          count,
          windowStart: shortRuns[left].timestamp,
          windowEnd: shortRuns[right].timestamp,
          avgDurationMs: Math.round(
            shortRuns.slice(left, right + 1).reduce((sum, e) => sum + e.durationMs, 0) / count
          ),
        };
      }
    }
    if (bestLoop) {
      anomalies.push({
        type: 'short_run_loop',
        severity: bestLoop.count >= loopMinRuns * 2 ? 'high' : 'medium',
        routine,
        timestamp: bestLoop.windowEnd,
        windowStart: bestLoop.windowStart,
        windowEnd: bestLoop.windowEnd,
        observed: bestLoop.count,
        baseline: loopMinRuns,
        avgDurationMs: bestLoop.avgDurationMs,
        message: `Routine "${routine}" executed ${bestLoop.count} short runs (avg ${bestLoop.avgDurationMs}ms) within ${loopWindowMs}ms`,
      });
    }

    // Error burst detection
    const errorCount = routineEvents.filter((e) => e.status !== 'ok').length;
    const errorRatio = routineEvents.length ? errorCount / routineEvents.length : 0;
    if (errorCount >= errorBurstMinErrors && errorRatio >= errorBurstMinRatio) {
      anomalies.push({
        type: 'error_burst',
        severity: errorRatio >= 0.8 ? 'high' : 'medium',
        routine,
        timestamp: routineEvents[routineEvents.length - 1].timestamp,
        observed: errorCount,
        totalRuns: routineEvents.length,
        ratio: Math.round(errorRatio * 1000) / 1000,
        message: `Routine "${routine}" had ${errorCount}/${routineEvents.length} non-ok runs (${Math.round(errorRatio * 100)}%)`,
      });
    }
  }

  return { anomalies, baselines };
}

/**
 * Builds a complete local usage report from a ledger file path.
 */
export function buildUsageReport(filePath, options = {}) {
  const { events, stats } = readUsageLedger(filePath, options.readOptions ?? {});
  const aggregation = aggregateUsage(events, {
    bucketMs: options.bucketMs,
    windowMs: options.windowMs,
    since: options.since,
    until: options.until,
    now: options.now,
    pricingTable: options.pricingTable ?? null,
  });
  const budgets = evaluateBudgets(aggregation, options.budgets ?? {});
  const anomalyReport = detectAnomalies(events, options.anomalyOptions ?? {});

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(options.now ?? Date.now()).toISOString(),
    ledger: {
      filePath: path.resolve(filePath),
      ...stats,
    },
    aggregation,
    budgets,
    anomalies: anomalyReport.anomalies,
    baselines: anomalyReport.baselines,
  };
}

/**
 * Formats a usage report into a concise human-readable text summary.
 */
export function formatUsageReportText(report) {
  const lines = [];
  const { totals } = report.aggregation;
  lines.push('CodexBot Local Usage Report');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(
    `Ledger: ${report.ledger.validEvents} valid events (${report.ledger.filesRead} file(s), ${report.ledger.corruptedLines} corrupted line(s) skipped, ${report.ledger.duplicateEvents} duplicate(s) skipped)`
  );
  lines.push('');
  lines.push('Totals:');
  lines.push(
    `  Runs: ${totals.runs} (ok: ${totals.okRuns}, non-ok: ${totals.errorRuns}) | Tokens: ${totals.totalTokens} (in: ${totals.inputTokens}, out: ${totals.outputTokens}, cached: ${totals.cachedInputTokens})`
  );
  lines.push(
    `  Avg/run: ${totals.avgTokensPerRun} tokens, ${totals.avgDurationMs}ms | P95: ${totals.p95Tokens} tokens, ${totals.p95DurationMs}ms`
  );
  if (totals.cost) {
    lines.push(
      `  Estimated cost: ${totals.cost.totalCost} ${totals.cost.currency} (priced runs: ${totals.cost.pricedRuns}${totals.cost.unpricedModels.length ? `, unpriced: ${totals.cost.unpricedModels.join(', ')}` : ''})`
    );
  }

  const models = Object.entries(report.aggregation.byModel);
  if (models.length) {
    lines.push('');
    lines.push('By Model:');
    for (const [model, summary] of models) {
      const costPart = summary.cost ? ` | cost: ${summary.cost.totalCost} ${summary.cost.currency}` : '';
      lines.push(`  - ${model}: ${summary.runs} runs, ${summary.totalTokens} tokens, avg ${summary.avgDurationMs}ms${costPart}`);
    }
  }

  const routines = Object.entries(report.aggregation.byRoutine);
  if (routines.length) {
    lines.push('');
    lines.push('By Routine:');
    for (const [routine, summary] of routines) {
      const costPart = summary.cost ? ` | cost: ${summary.cost.totalCost} ${summary.cost.currency}` : '';
      lines.push(`  - ${routine}: ${summary.runs} runs, ${summary.totalTokens} tokens, avg ${summary.avgDurationMs}ms${costPart}`);
    }
  }

  lines.push('');
  lines.push(`Observational Budgets: ${report.budgets.status} (blocked: ${report.budgets.blocked})`);
  if (report.budgets.alerts.length) {
    for (const alert of report.budgets.alerts) {
      lines.push(`  [${alert.level.toUpperCase()}] ${alert.message}`);
    }
  } else {
    lines.push('  No budget warnings.');
  }

  lines.push('');
  lines.push(`Anomalies Detected: ${report.anomalies.length}`);
  if (report.anomalies.length) {
    for (const anomaly of report.anomalies) {
      lines.push(`  [${anomaly.severity.toUpperCase()}][${anomaly.type}] ${anomaly.message}`);
    }
  } else {
    lines.push('  None.');
  }

  return lines.join('\n');
}
