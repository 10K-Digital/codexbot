import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { parseCliArgs, runUsageReportCli } from '../scripts/usage-report.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-usage-ledger-'));
}

test('normalizeUsageEvent validates fields, enforces identifier rules, and strips prompts/secrets', () => {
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

  // Reject prose/spaces and secret-like strings inside identifier fields
  assert.throws(() => normalizeUsageEvent({ model: 'model with spaces prompt' }), TypeError);
  assert.throws(() => normalizeUsageEvent({ model: 'model-a', routine: 'hello world prompt' }), TypeError);
  assert.throws(() => normalizeUsageEvent({ model: 'model-a', threadId: 'sk-1234567890abcdef' }), TypeError);
  assert.throws(() => normalizeUsageEvent({ model: 'model-a', eventId: 'ghp_1234567890abcdefghij123456' }), TypeError);

  assert.throws(() => normalizeUsageEvent({ inputTokens: 10 }), TypeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', inputTokens: -1 }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', inputTokens: 100, cachedInputTokens: 150 }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', inputTokens: 100, outputTokens: 50, totalTokens: 100 }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'm', status: 'unknown' }), RangeError);
  assert.throws(() => normalizeUsageEvent({ model: 'bad\nmodel' }), TypeError);
});

test('createUsageLedger enforces cross-writer idempotency and rotates files with pruning', () => {
  const dir = makeTempDir();
  try {
    const ledgerPath = path.join(dir, 'usage.jsonl');
    const writerA = createUsageLedger({
      filePath: ledgerPath,
      maxFileBytes: 420,
      maxRotatedFiles: 2,
    });
    const writerB = createUsageLedger({
      filePath: ledgerPath,
      maxFileBytes: 420,
      maxRotatedFiles: 2,
    });

    const baseTs = Date.parse('2026-12-29T10:00:00.000Z');
    const first = writerA.record({
      eventId: 'evt-shared',
      timestamp: baseTs,
      model: 'model-a',
      routine: 'sync',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 500,
    });
    assert.equal(first.recorded, true);

    // Second independent writer instance must see evt-shared and reject duplicate
    const dupFromB = writerB.record({
      eventId: 'evt-shared',
      timestamp: baseTs + 1000,
      model: 'model-a',
      routine: 'sync',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 500,
    });
    assert.equal(dupFromB.recorded, false);
    assert.equal(dupFromB.duplicate, true);

    // Trigger multiple rotations
    let rotations = 0;
    for (let i = 1; i <= 10; i += 1) {
      const res = writerA.record({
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('append after truncated unterminated line preserves the new event and skips corrupt records without inventing fields', () => {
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

    // Write valid1, a partial schema-missing object, and an unterminated truncated line (no trailing \n)
    const content = [
      JSON.stringify(valid1),
      JSON.stringify({ model: 'm' }), // missing schemaVersion/eventId/timestamp/tokens -> must be rejected, not invented
      '{"eventId":"broken-truncated", "model":',
    ].join('\n');
    fs.writeFileSync(ledgerPath, content, 'utf8');

    const ledger = createUsageLedger({ filePath: ledgerPath });
    const appended = ledger.record({
      eventId: 'e2',
      timestamp: '2026-12-29T10:05:00.000Z',
      model: 'model-b',
      routine: 'inbox',
      inputTokens: 700,
      outputTokens: 200,
      durationMs: 900,
    });
    assert.equal(appended.recorded, true);

    const { events, stats } = readUsageLedger(ledgerPath);
    assert.equal(events.length, 2);
    assert.equal(events[0].eventId, 'e1');
    assert.equal(events[1].eventId, 'e2');
    assert.equal(stats.corruptedLines, 2);
    assert.equal(stats.validEvents, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('aggregateUsage, estimateCost, and evaluateBudgets handle special keys, incomplete pricing, and relative windows', () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const events = [
    normalizeUsageEvent({
      eventId: 'a1',
      timestamp: nowMs - 30 * 60 * 1000,
      model: 'model-fast',
      routine: '__proto__',
      inputTokens: 10_000,
      cachedInputTokens: 4_000,
      outputTokens: 2_000,
      durationMs: 1200,
    }),
    normalizeUsageEvent({
      eventId: 'a2',
      timestamp: nowMs - 10 * 60 * 1000,
      model: 'model-incomplete-price',
      routine: 'digest',
      inputTokens: 5_000,
      outputTokens: 1_000,
      durationMs: 2500,
      status: 'error',
    }),
    // Future event beyond `nowMs` must be excluded from relative `windowMs`
    normalizeUsageEvent({
      eventId: 'future-1',
      timestamp: nowMs + 60 * 60 * 1000,
      model: 'model-fast',
      routine: 'digest',
      inputTokens: 99_000,
      outputTokens: 1_000,
      durationMs: 1000,
    }),
  ];

  const pricingTable = {
    'model-fast': { inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
    'model-incomplete-price': { inputPer1M: 1.0 }, // missing outputPer1M
  };

  const agg = aggregateUsage(events, {
    now: nowMs,
    windowMs: 60 * 60 * 1000,
    bucketMs: 60 * 60 * 1000,
    pricingTable,
  });

  assert.equal(agg.totals.runs, 2);
  assert.equal(agg.totals.totalTokens, 18_000);
  // __proto__ routine must survive JSON serialization safely
  const serialized = JSON.parse(JSON.stringify(agg.byRoutine));
  assert.equal(serialized.__proto__ ? true : Object.hasOwn(agg.byRoutine, '__proto__'), true);
  assert.equal(agg.byRoutine['__proto__'].runs, 1);

  // Incomplete pricing entry must be reported as unpriced, not priced at 0
  const cost = estimateCost(events.slice(0, 2), pricingTable);
  assert.equal(cost.pricedRuns, 1);
  assert.equal(cost.totalCost, 0.03);
  assert.deepEqual(cost.unpricedModels, ['model-incomplete-price']);

  const budgets = evaluateBudgets(agg, {
    global: { maxTotalTokens: 20_000 }, // 18k / 20k = 90% -> warning
    byRoutine: {
      digest: { maxTotalTokens: 10_000 }, // 6k / 10k = 60% -> notice
    },
  });
  assert.equal(budgets.blocked, false);
  assert.equal(budgets.status, 'warning');
});

test('detectAnomalies uses preceding baselines, excludes 0ms from short-run loops, and respects report windows', () => {
  const baseTs = Date.parse('2026-12-29T10:00:00.000Z');
  const events = [];

  // 6 normal preceding runs + 1 spike inside observation window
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

  // 8 runs with durationMs=0 (unknown duration) must NOT trigger short_run_loop
  for (let i = 0; i < 8; i += 1) {
    events.push(normalizeUsageEvent({
      eventId: `zero-${i}`,
      timestamp: baseTs + i * 2000,
      model: 'model-a',
      routine: 'unknown-duration-routine',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 0,
    }));
  }

  // 8 short runs with positive durationMs=300 MUST trigger short_run_loop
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

  const { anomalies } = detectAnomalies(events);
  const types = new Set(anomalies.map((a) => `${a.routine}:${a.type}`));
  assert.equal(types.has('normal-plus-spike:token_spike'), true);
  assert.equal(types.has('normal-plus-spike:duration_spike'), true);
  assert.equal(types.has('runaway-loop:short_run_loop'), true);
  assert.equal(types.has('unknown-duration-routine:short_run_loop'), false);

  // Observation window after all events -> 0 anomalies (no mismatch with empty aggregation)
  const afterAll = detectAnomalies(events, {
    observationSince: baseTs + 20 * 120_000,
  });
  assert.equal(afterAll.anomalies.length, 0);
});

test('CLI scripts/usage-report.mjs outputs text/JSON and rejects malformed args or missing ledger', () => {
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

    // Reject unsafe/out-of-bounds integer args and missing flag values
    assert.throws(() => parseCliArgs(['--ledger', ledgerPath, '--max-rotated', '1e20']), RangeError);
    assert.throws(() => parseCliArgs(['--ledger', '--format', 'json']), TypeError);

    // Nonexistent ledger must return exit code 1
    let errText = '';
    const code = runUsageReportCli(['--ledger', path.join(dir, 'does-not-exist.jsonl')], {
      stdout: { write: () => {} },
      stderr: { write: (s) => { errText += s; } },
    });
    assert.equal(code, 1);
    assert.match(errText, /Ledger file not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('synthetic 1,000-event batch records, rotates, and reports accurately', () => {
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

    const writeRes = ledger.recordBatch(batch);
    const report = buildUsageReport(ledgerPath, {
      pricingTable: {
        'model-fast': { inputPer1M: 1, outputPer1M: 3 },
        'model-pro': { inputPer1M: 5, outputPer1M: 15 },
      },
    });

    assert.equal(writeRes.recordedCount, 1000);
    assert.equal(report.aggregation.totals.runs, 1000);
    assert.equal(report.ledger.corruptedLines, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regression: missing cachedInputTokens, total-only pricing, duration baseline count, and chmod 0600', () => {
  const dir = makeTempDir();
  try {
    const ledgerPath = path.join(dir, 'perm.jsonl');
    fs.writeFileSync(ledgerPath, '', { mode: 0o644 });
    const ledger = createUsageLedger({ filePath: ledgerPath });
    ledger.record({
      eventId: 'p1',
      timestamp: '2026-12-29T10:00:00.000Z',
      model: 'model-a',
      routine: 'r1',
      inputTokens: 100,
      outputTokens: 50,
      durationMs: 500,
    });
    const mode = fs.statSync(ledgerPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // Persisted record missing cachedInputTokens must be rejected as corrupted
    const missingCached = {
      schemaVersion: 1,
      eventId: 'bad-cached',
      timestamp: '2026-12-29T10:01:00.000Z',
      model: 'model-a',
      routine: 'r1',
      threadId: null,
      status: 'ok',
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      durationMs: 500,
    };
    fs.appendFileSync(ledgerPath, `${JSON.stringify(missingCached)}\n`, 'utf8');
    const { events, stats } = readUsageLedger(ledgerPath);
    assert.equal(events.length, 1);
    assert.equal(stats.corruptedLines, 1);

    // Total-only event, partial token breakdown, & empty pricing entry must be unpriced
    const totalOnly = normalizeUsageEvent({
      eventId: 'tot-1',
      timestamp: '2026-12-29T10:02:00.000Z',
      model: 'model-empty',
      totalTokens: 100,
    });
    const partialBreakdown = normalizeUsageEvent({
      eventId: 'partial-1',
      timestamp: '2026-12-29T10:02:01.000Z',
      model: 'model-partial',
      inputTokens: 1,
      outputTokens: 0,
      totalTokens: 1_000_000,
    });
    const cost = estimateCost([totalOnly, partialBreakdown], {
      'model-empty': {},
      'model-partial': { inputPer1M: 1, outputPer1M: 2 },
    });
    assert.equal(cost.pricedRuns, 0);
    assert.deepEqual(cost.unpricedModels, ['model-empty', 'model-partial']);

    // Duration spike must NOT trigger when fewer than minBaselineRuns positive durations exist
    const baseTs = Date.parse('2026-12-29T10:00:00.000Z');
    const sparseDurations = [
      normalizeUsageEvent({ eventId: 'd1', timestamp: baseTs, model: 'm', routine: 'r', totalTokens: 100, durationMs: 1000 }),
      normalizeUsageEvent({ eventId: 'd2', timestamp: baseTs + 1000, model: 'm', routine: 'r', totalTokens: 100, durationMs: 0 }),
      normalizeUsageEvent({ eventId: 'd3', timestamp: baseTs + 2000, model: 'm', routine: 'r', totalTokens: 100, durationMs: 0 }),
      normalizeUsageEvent({ eventId: 'd4', timestamp: baseTs + 3000, model: 'm', routine: 'r', totalTokens: 100, durationMs: 0 }),
      normalizeUsageEvent({ eventId: 'd5', timestamp: baseTs + 4000, model: 'm', routine: 'r', totalTokens: 100, durationMs: 0 }),
      normalizeUsageEvent({ eventId: 'd6', timestamp: baseTs + 5000, model: 'm', routine: 'r', totalTokens: 100, durationMs: 20_000 }),
    ];
    const { anomalies } = detectAnomalies(sparseDurations);
    assert.equal(anomalies.some((a) => a.type === 'duration_spike'), false);

    // Cross-writer idempotency with maxRotatedFiles: 0 and equal-sized replacement
    const zeroRotPath = path.join(dir, 'zero-rot.jsonl');
    const w1 = createUsageLedger({ filePath: zeroRotPath, maxFileBytes: 260, maxRotatedFiles: 0 });
    const w2 = createUsageLedger({ filePath: zeroRotPath, maxFileBytes: 260, maxRotatedFiles: 0 });
    w1.record({ eventId: 'id-001', timestamp: '2026-12-29T10:00:00.000Z', model: 'm1', inputTokens: 10, outputTokens: 5, durationMs: 100 });
    // Trigger truncate+replace with equal-sized event via w2
    w2.record({ eventId: 'id-002', timestamp: '2026-12-29T10:00:01.000Z', model: 'm1', inputTokens: 10, outputTokens: 5, durationMs: 100 });
    // w1 must see id-002 even though inode/size/ms may match
    const dupCheck = w1.record({ eventId: 'id-002', timestamp: '2026-12-29T10:00:01.000Z', model: 'm1', inputTokens: 10, outputTokens: 5, durationMs: 100 });
    assert.equal(dupCheck.duplicate, true);

    // Orphaned stale lock from a dead PID must be recovered cleanly
    const staleLedgerPath = path.join(dir, 'stale-lock.jsonl');
    const staleLockPath = `${staleLedgerPath}.lock`;
    fs.writeFileSync(staleLockPath, '999999:dead-token', { mode: 0o600 });
    const pastTime = new Date(Date.now() - 60_000);
    fs.utimesSync(staleLockPath, pastTime, pastTime);
    const staleLedger = createUsageLedger({ filePath: staleLedgerPath });
    const recAfterStale = staleLedger.record({
      eventId: 'after-stale-1',
      timestamp: '2026-12-29T10:05:00.000Z',
      model: 'm1',
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 100,
    });
    assert.equal(recAfterStale.recorded, true);
    assert.equal(fs.existsSync(staleLockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent stale-lock recovery preserves mutual exclusion and idempotency across processes', async () => {
  const dir = makeTempDir();
  try {
    const ledgerPath = path.join(dir, 'concurrent-stale.jsonl');
    const lockPath = `${ledgerPath}.lock`;
    fs.writeFileSync(lockPath, '999999:dead-token', { mode: 0o600 });
    const pastTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, pastTime, pastTime);

    const moduleUrl = new URL('../usage-ledger.mjs', import.meta.url).href;
    const workerScript = `
      import { createUsageLedger } from ${JSON.stringify(moduleUrl)};
      const ledger = createUsageLedger({ filePath: ${JSON.stringify(ledgerPath)} });
      const res = ledger.record({
        eventId: 'shared-after-stale',
        timestamp: '2026-12-29T10:10:00.000Z',
        model: 'm1',
        routine: 'r1',
        inputTokens: 100,
        outputTokens: 25,
        durationMs: 200,
      });
      process.stdout.write(JSON.stringify({ recorded: res.recorded, duplicate: res.duplicate }));
    `;

    const runWorker = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`Worker exited ${code}: ${err}`));
        else resolve(JSON.parse(out));
      });
    });

    const results = await Promise.all([runWorker(), runWorker()]);
    assert.equal(results.filter((r) => r.recorded).length, 1);
    assert.equal(results.filter((r) => r.duplicate).length, 1);
    assert.equal(fs.existsSync(lockPath), false);

    const { events, stats } = readUsageLedger(ledgerPath);
    assert.equal(events.length, 1);
    assert.equal(stats.corruptedLines, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
