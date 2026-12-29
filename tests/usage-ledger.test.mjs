import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  aggregateUsage,
  buildUsageReport,
  createUsageLedger,
  detectAnomalies,
  estimateCost,
  evaluateBudgets,
  formatUsageReportText,
  normalizeUsageEvent,
  readUsageLedger,
} from '../usage-ledger.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-usage-ledger-'));
}

test('normalizeUsageEvent validates fields and strips prompts/secrets via strict allowlist', () => {
  const normalized = normalizeUsageEvent({
    eventId: 'evt-1',
    timestamp: '2026-12-29T10:00:00.000Z',
    model: 'model-alpha',
    routine: 'daily-digest',
    threadId: 'thread-42',
    inputTokens: 1200,
    outputTokens: 300,
    cachedInputTokens: 200,
    durationMs: 1450.6,
    prompt: 'DO NOT PERSIST THIS PROMPT',
    messages: [{ role: 'user', content: 'secret' }],
    apiKey: 'fake-key-do-not-store',
  });

  assert.equal(normalized.eventId, 'evt-1');
  assert.equal(normalized.totalTokens, 1500);
  assert.equal(normalized.durationMs, 1451);
  assert.equal(normalized.status, 'ok');
  assert.equal('prompt' in normalized, false);
  assert.equal('messages' in normalized, false);
  assert.equal('apiKey' in normalized, false);

  assert.throws(() => normalizeUsageEvent({ inputTokens: 10 }), TypeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', inputTokens: -1 }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', inputTokens: 100, cachedInputTokens: 150 }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', inputTokens: 100, outputTokens: 50, totalTokens: 100 }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', status: 'unknown' }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'bad\nmodel' }), TypeError);
});

test('createUsageLedger enforces idempotency across reloads and rotates files with pruning', () => {
  const dir = makeTempDir();
  try {
    const ledgerPath = path.join(dir, 'usage.jsonl');
    const ledger = createUsageLedger({
      filePath: ledgerPath,
      maxFileBytes: 420,
      maxRotatedFiles: 2,
    });

    const baseTs = Date.parse('2026-12-29T10:00:00.000Z');
    const first = ledger.record({
      eventId: 'evt-dup',
      timestamp: baseTs,
      model: 'model-a',
      routine: 'sync',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 500,
    });
    assert.equal(first.recorded, true);
    assert.equal(first.duplicate, false);

    const dup = ledger.record({
      eventId: 'evt-dup',
      timestamp: baseTs + 1000,
      model: 'model-a',
      routine: 'sync',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 500,
    });
    assert.equal(dup.recorded, false);
    assert.equal(dup.duplicate, true);

    // Write enough events to trigger multiple rotations
    let rotations = 0;
    for (let i = 1; i <= 10; i += 1) {
      const res = ledger.record({
        eventId: `evt-${i}`,
        timestamp: baseTs + i * 1000,
        model: 'model-a',
        routine: 'sync',
        inputTokens: 100 * i,
        outputTokens: 50,
        durationMs: 400,
      });
      if (res.rotated) rotations += 1;
    }
    assert.ok(rotations >= 2, `expected >= 2 rotations, got ${rotations}`);
    assert.equal(fs.existsSync(`${ledgerPath}.1`), true);
    assert.equal(fs.existsSync(`${ledgerPath}.2`), true);
    assert.equal(fs.existsSync(`${ledgerPath}.3`), false);

    // New ledger instance reloads index and still deduplicates retained events
    const reloaded = createUsageLedger({
      filePath: ledgerPath,
      maxFileBytes: 420,
      maxRotatedFiles: 2,
    });
    const dupAfterReload = reloaded.record({
      eventId: 'evt-10',
      timestamp: baseTs + 20_000,
      model: 'model-a',
      routine: 'sync',
      inputTokens: 1000,
      outputTokens: 50,
      durationMs: 400,
    });
    assert.equal(dupAfterReload.recorded, false);
    assert.equal(dupAfterReload.duplicate, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readUsageLedger tolerates truncated and corrupted lines while deduplicating', () => {
  const dir = makeTempDir();
  try {
    const ledgerPath = path.join(dir, 'usage.jsonl');
    const valid1 = normalizeUsageEvent({
      eventId: 'e1',
      timestamp: '2026-12-29T10:00:00.000Z',
      model: 'model-a',
      routine: 'inbox',
      inputTokens: 500,
      outputTokens: 100,
      durationMs: 800,
    });
    const valid2 = normalizeUsageEvent({
      eventId: 'e2',
      timestamp: '2026-12-29T10:05:00.000Z',
      model: 'model-b',
      routine: 'inbox',
      inputTokens: 700,
      outputTokens: 200,
      durationMs: 900,
    });

    const content = [
      JSON.stringify(valid1),
      '{"eventId":"broken-truncated", "model":',
      JSON.stringify({ model: 'm', inputTokens: -5 }),
      JSON.stringify(valid1), // duplicate
      JSON.stringify(valid2),
      'not-even-json',
    ].join('\n');
    fs.writeFileSync(ledgerPath, content, 'utf8');

    const { events, stats } = readUsageLedger(ledgerPath);
    assert.equal(events.length, 2);
    assert.equal(events[0].eventId, 'e1');
    assert.equal(events[1].eventId, 'e2');
    assert.equal(stats.corruptedLines, 3);
    assert.equal(stats.duplicateEvents, 1);
    assert.equal(stats.validEvents, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('aggregateUsage, estimateCost, and evaluateBudgets produce gradual observational warnings without blocking', () => {
  const baseTs = Date.parse('2026-12-29T10:00:00.000Z');
  const events = [
    normalizeUsageEvent({
      eventId: 'a1',
      timestamp: baseTs,
      model: 'model-fast',
      routine: 'triage',
      inputTokens: 10_000,
      cachedInputTokens: 4_000,
      outputTokens: 2_000,
      durationMs: 1200,
    }),
    normalizeUsageEvent({
      eventId: 'a2',
      timestamp: baseTs + 30 * 60 * 1000,
      model: 'model-fast',
      routine: 'triage',
      inputTokens: 8_000,
      outputTokens: 2_000,
      durationMs: 1000,
    }),
    normalizeUsageEvent({
      eventId: 'a3',
      timestamp: baseTs + 90 * 60 * 1000,
      model: 'model-unpriced',
      routine: 'digest',
      inputTokens: 5_000,
      outputTokens: 1_000,
      durationMs: 2500,
      status: 'error',
    }),
  ];

  const pricingTable = {
    'model-fast': { inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
  };

  const agg = aggregateUsage(events, {
    bucketMs: 60 * 60 * 1000,
    pricingTable,
  });

  assert.equal(agg.totals.runs, 3);
  assert.equal(agg.totals.okRuns, 2);
  assert.equal(agg.totals.errorRuns, 1);
  assert.equal(agg.totals.totalTokens, 28_000);
  assert.equal(agg.byWindow.length, 2);
  assert.equal(agg.byModel['model-fast'].runs, 2);
  assert.equal(agg.byRoutine.triage.totalTokens, 22_000);

  // Cost check:
  // a1: (6000/1e6)*2 + (4000/1e6)*0.5 + (2000/1e6)*8 = 0.012 + 0.002 + 0.016 = 0.030
  // a2: (8000/1e6)*2 + (2000/1e6)*8 = 0.016 + 0.016 = 0.032
  // total = 0.062
  const cost = estimateCost(events, pricingTable);
  assert.equal(cost.totalCost, 0.062);
  assert.deepEqual(cost.unpricedModels, ['model-unpriced']);

  const budgets = evaluateBudgets(agg, {
    global: { maxTotalTokens: 30_000 }, // 28k / 30k = 93% -> warning
    byRoutine: {
      triage: { maxTotalTokens: 20_000 }, // 22k / 20k = 110% -> exceeded
      digest: { maxTotalTokens: 10_000 }, // 6k / 10k = 60% -> notice
    },
  });

  assert.equal(budgets.blocked, false);
  assert.equal(budgets.status, 'exceeded');
  const levels = Object.fromEntries(budgets.alerts.map((a) => [`${a.scope}:${a.target}`, a.level]));
  assert.equal(levels['global:all'], 'warning');
  assert.equal(levels['routine:triage'], 'exceeded');
  assert.equal(levels['routine:digest'], 'notice');
});

test('detectAnomalies identifies token spikes, duration spikes, short-run loops, and error bursts', () => {
  const baseTs = Date.parse('2026-12-29T10:00:00.000Z');
  const events = [];

  // Routine "normal-plus-spike": 6 normal runs + 1 huge token & duration spike
  for (let i = 0; i < 6; i += 1) {
    events.push(normalizeUsageEvent({
      eventId: `norm-${i}`,
      timestamp: baseTs + i * 120_000,
      model: 'model-a',
      routine: 'normal-plus-spike',
      inputTokens: 400,
      outputTokens: 100,
      durationMs: 1000,
    }));
  }
  events.push(normalizeUsageEvent({
    eventId: 'spike-1',
    timestamp: baseTs + 7 * 120_000,
    model: 'model-a',
    routine: 'normal-plus-spike',
    inputTokens: 4000,
    outputTokens: 1000,
    durationMs: 12_000,
  }));

  // Routine "runaway-loop": 8 very short runs in 16 seconds
  for (let i = 0; i < 8; i += 1) {
    events.push(normalizeUsageEvent({
      eventId: `loop-${i}`,
      timestamp: baseTs + i * 2000,
      model: 'model-a',
      routine: 'runaway-loop',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 300,
    }));
  }

  // Routine "flaky-job": 4 errors out of 5 runs
  for (let i = 0; i < 5; i += 1) {
    events.push(normalizeUsageEvent({
      eventId: `flaky-${i}`,
      timestamp: baseTs + i * 90_000,
      model: 'model-a',
      routine: 'flaky-job',
      inputTokens: 300,
      outputTokens: 100,
      durationMs: 6000,
      status: i < 4 ? 'error' : 'ok',
    }));
  }

  const { anomalies, baselines } = detectAnomalies(events);
  const types = new Set(anomalies.map((a) => `${a.routine}:${a.type}`));

  assert.equal(types.has('normal-plus-spike:token_spike'), true);
  assert.equal(types.has('normal-plus-spike:duration_spike'), true);
  assert.equal(types.has('runaway-loop:short_run_loop'), true);
  assert.equal(types.has('flaky-job:error_burst'), true);
  assert.equal(baselines['normal-plus-spike'].runs, 7);
});

test('CLI scripts/usage-report.mjs outputs text and JSON reports and handles errors', () => {
  const dir = makeTempDir();
  try {
    const ledgerPath = path.join(dir, 'usage.jsonl');
    const pricingPath = path.join(dir, 'pricing.json');
    const budgetsPath = path.join(dir, 'budgets.json');
    const ledger = createUsageLedger({ filePath: ledgerPath });
    ledger.record({
      eventId: 'cli-1',
      timestamp: '2026-12-29T10:00:00.000Z',
      model: 'model-x',
      routine: 'briefing',
      inputTokens: 2000,
      outputTokens: 500,
      durationMs: 1100,
    });
    fs.writeFileSync(pricingPath, JSON.stringify({ 'model-x': { inputPer1M: 1, outputPer1M: 4 } }));
    fs.writeFileSync(budgetsPath, JSON.stringify({ global: { maxTotalTokens: 3000 } }));

    const cliPath = path.resolve('scripts/usage-report.mjs');
    const jsonOut = execFileSync(process.execPath, [
      cliPath,
      '--ledger', ledgerPath,
      '--pricing', pricingPath,
      '--budgets', budgetsPath,
      '--format', 'json',
    ], { encoding: 'utf8', timeout: 5000 });

    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.aggregation.totals.totalTokens, 2500);
    assert.equal(parsed.aggregation.totals.cost.totalCost, 0.004);
    assert.equal(parsed.budgets.status, 'warning');
    assert.equal(parsed.budgets.blocked, false);

    const textOut = execFileSync(process.execPath, [
      cliPath,
      '--ledger', ledgerPath,
      '--format', 'text',
    ], { encoding: 'utf8', timeout: 5000 });
    assert.match(textOut, /CodexBot Local Usage Report/);
    assert.match(textOut, /briefing: 1 runs, 2500 tokens/);

    // Verify formatUsageReportText matches report structure
    const directReport = buildUsageReport(ledgerPath);
    assert.match(formatUsageReportText(directReport), /Observational Budgets: ok \(blocked: false\)/);

    // Missing --ledger returns non-zero exit code
    assert.throws(() => {
      execFileSync(process.execPath, [cliPath], { stdio: 'pipe', timeout: 5000 });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('lightweight synthetic benchmark: record + report 1,000 events under 1500ms', () => {
  const dir = makeTempDir();
  try {
    const ledgerPath = path.join(dir, 'bench.jsonl');
    const ledger = createUsageLedger({
      filePath: ledgerPath,
      maxFileBytes: 512 * 1024,
      maxRotatedFiles: 3,
    });
    const baseTs = Date.parse('2026-12-29T00:00:00.000Z');
    const batch = [];
    for (let i = 0; i < 1000; i += 1) {
      batch.push({
        eventId: `bench-${i}`,
        timestamp: baseTs + i * 10_000,
        model: i % 2 === 0 ? 'model-fast' : 'model-pro',
        routine: `routine-${i % 5}`,
        inputTokens: 500 + (i % 200),
        outputTokens: 150 + (i % 50),
        durationMs: 800 + (i % 300),
      });
    }

    const t0 = performance.now();
    const writeRes = ledger.recordBatch(batch);
    const report = buildUsageReport(ledgerPath, {
      pricingTable: {
        'model-fast': { inputPer1M: 1, outputPer1M: 3 },
        'model-pro': { inputPer1M: 5, outputPer1M: 15 },
      },
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(writeRes.recordedCount, 1000);
    assert.equal(report.aggregation.totals.runs, 1000);
    assert.ok(elapsedMs < 1500, `Benchmark took ${elapsedMs.toFixed(1)}ms (expected < 1500ms)`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
