import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { contextWindow } from '../context.mjs';
import {
  buildContextWindow,
  compactContext,
  extractReferences,
  safeTruncate,
} from '../context-compaction.mjs';

test('buildContextWindow preserves exact legacy contextWindow behavior by default and with compaction: false', () => {
  const messages = [
    { id: '1', role: 'user', text: 'Decisão: usar PostgreSQL.' },
    { id: '2', role: 'assistant', text: 'Anotado.' },
    { id: '3', role: 'system', text: 'INTERNAL_SECRET' },
    { id: '4', role: 'assistant', streaming: true, text: 'STREAMING_SECRET' },
  ];
  const root = { id: 'r1', role: 'user', text: 'Thread root' };
  const legacy = contextWindow(messages, { root });
  const compatDefault = buildContextWindow(messages, { root });
  const compatExplicitFalse = buildContextWindow(messages, { root, compaction: false });
  assert.deepEqual(compatDefault, legacy);
  assert.deepEqual(compatExplicitFalse, legacy);
  assert.equal(compatDefault.diagnostics, undefined);
});

test('compactContext strictly enforces global character budget including headers, anchor, and separators (H1)', () => {
  const messages = [
    { id: 'u1', role: 'user', text: 'Mensagem de teste longa '.repeat(20) },
    { id: 'a1', role: 'assistant', text: 'Resposta longa '.repeat(20) },
  ];

  // Tiny budget: characters = 1
  const tiny = compactContext(messages, {
    systemInstructions: ['Instrução importante'],
    limits: { characters: 1 },
  });
  assert.equal(tiny.characters, tiny.text.length);
  assert.equal(tiny.diagnostics.outputCharacters, tiny.text.length);
  assert.ok(tiny.text.length <= 1);
  assert.equal(tiny.diagnostics.preservedSystemInstructions, 0);

  // Small budget with root anchor: characters = 100
  const withRoot = compactContext(messages, {
    root: { id: 'root-1', role: 'user', text: 'Texto da raiz '.repeat(10) },
    limits: { characters: 100 },
  });
  assert.equal(withRoot.characters, withRoot.text.length);
  assert.equal(withRoot.diagnostics.outputCharacters, withRoot.text.length);
  assert.ok(withRoot.text.length <= 100);
});

test('compactContext excludes system and streaming root anchors unless preserveSystem is enabled (H2)', () => {
  const systemRoot = { id: 'r-sys', role: 'system', text: 'ROOT_SYSTEM_SECRET' };
  const streamingRoot = { id: 'r-str', role: 'user', streaming: true, text: 'ROOT_STREAM_SECRET' };

  const r1 = compactContext([], { root: systemRoot });
  assert.ok(!r1.text.includes('ROOT_SYSTEM_SECRET'));

  const r2 = compactContext([], { root: streamingRoot });
  assert.ok(!r2.text.includes('ROOT_STREAM_SECRET'));

  const r3 = compactContext([], { root: systemRoot, limits: { preserveSystem: true } });
  assert.ok(r3.text.includes('ROOT_SYSTEM_SECRET'));
});

test('compactContext deterministically preserves early decisions and pendings in long conversations', () => {
  const messages = [
    {
      id: 'm-decision',
      role: 'user',
      text: 'Decisão: adotar fila assíncrona em src/queue/worker.mjs e manter API v2.',
    },
    {
      id: 'm-pending',
      role: 'assistant',
      text: 'Pendência: validar limite de memória em deploy/prod.yaml antes do release.',
    },
  ];
  for (let i = 0; i < 500; i++) {
    messages.push({
      id: `m-noise-${i}`,
      role: i % 2 ? 'assistant' : 'user',
      text: `Conversa rotineira #${i} ` + 'x'.repeat(1200),
    });
  }

  const run1 = compactContext(messages);
  const run2 = compactContext(messages);

  assert.equal(run1.text, run2.text, 'output must be deterministic');
  assert.equal(run1.characters, run1.text.length);
  assert.ok(run1.text.length <= 12000, 'must stay within character budget');
  assert.ok(run1.text.includes('m-decision'), 'early decision must be preserved');
  assert.ok(run1.text.includes('m-pending'), 'early pending item must be preserved');
  assert.ok(run1.text.includes('m-noise-499'), 'latest turn must be preserved');
  assert.ok(run1.diagnostics.preservedDecisions >= 1);
  assert.ok(run1.diagnostics.preservedPendings >= 1);
  assert.ok(run1.diagnostics.savedCharacters > 0);
});

test('compactContext allows pinned decisions to use general budget when reserved cap is small or zero (M3)', () => {
  const messages = [{ id: 'd1', role: 'user', text: 'Decision: yes' }];

  const smallBudget = compactContext(messages, { limits: { characters: 200 } });
  assert.equal(smallBudget.included, 1);
  assert.ok(smallBudget.text.includes('Decision: yes'));
  assert.ok(smallBudget.text.length <= 200);

  const zeroReserve = compactContext(messages, {
    limits: { characters: 400, reservedPinnedRatio: 0 },
  });
  assert.equal(zeroReserve.included, 1);
  assert.ok(zeroReserve.text.includes('Decision: yes'));

  // M3: 270-char decision in 500-char budget must not remain truncated when general budget has room.
  const longDecisionText = 'Decision: ' + 'd'.repeat(260);
  const longDecision = compactContext([{ id: 'd2', role: 'user', text: longDecisionText }], {
    limits: { characters: 500 },
  });
  assert.equal(longDecision.included, 1);
  assert.ok(longDecision.text.includes(longDecisionText), 'decision should fit untruncated');

  // M3: Decision with 90 quotes in 500-char budget fits untruncated (accounting for JSON escaping).
  const quotedDecisionText = 'Decision: ' + '"'.repeat(90);
  const quotedDecision = compactContext([{ id: 'd3', role: 'user', text: quotedDecisionText }], {
    limits: { characters: 500 },
  });
  assert.equal(quotedDecision.included, 1);
  assert.equal(quotedDecision.diagnostics.truncatedMessages, 0);
});

test('compactContext deduplicates repeated tool outputs safely without leaving dangling refs (H3, M7)', () => {
  const repeatedOutput =
    'Saída da ferramenta lint_check:\n' + 'OK src/context-compaction.mjs:10\n'.repeat(30);
  const messages = [
    { id: 't1', role: 'tool', toolName: 'lint_check', text: repeatedOutput },
    { id: 'u1', role: 'user', text: 'Tool output: ' + 'z'.repeat(200) },
    { id: 'u2', role: 'user', text: 'Tool output: ' + 'z'.repeat(200) },
    { id: 't2', role: 'tool', toolName: 'lint_check', text: repeatedOutput + '   \n' },
    { id: 't3', role: 'tool', toolName: 'lint_check', text: repeatedOutput },
  ];

  const result = compactContext(messages, { limits: { messages: 12, characters: 12000 } });
  assert.equal(result.diagnostics.deduplicatedToolOutputs, 2);
  assert.ok(result.text.includes('saída de ferramenta deduplicada ref=t3'));
  assert.ok(result.text.includes('OK src/context-compaction.mjs:10'));
  // User messages starting with "Tool output" must NOT be deduplicated.
  assert.ok(!result.text.includes('ref=u2'));

  // H3: If the latest duplicate cannot fit (huge metadata), older duplicate keeps original text.
  const hugeAttachments = Array.from({ length: 40 }, (_, i) => ({
    id: `att-${i}`,
    name: `very-long-attachment-name-${i}.bin`,
  }));
  const h3Messages = [
    { id: 'old-tool', role: 'tool', toolName: 'check', text: repeatedOutput },
    {
      id: 'huge-tool',
      role: 'tool',
      toolName: 'check',
      text: repeatedOutput,
      attachments: hugeAttachments,
    },
  ];
  const h3Result = compactContext(h3Messages, { limits: { characters: 1000 } });
  assert.ok(!h3Result.text.includes('ref=huge-tool'), 'must not emit dangling dedup reference');
  assert.ok(h3Result.text.includes('OK src/context-compaction.mjs:10'), 'must retain content');

  // H3: Target without scalar serializable id (missing or object id) must NOT produce dangling ref.
  const noIdResult = compactContext([
    { id: 'old-1', role: 'tool', toolName: 'check', text: repeatedOutput },
    { role: 'tool', toolName: 'check', text: repeatedOutput },
  ]);
  assert.equal(noIdResult.diagnostics.deduplicatedToolOutputs, 0);
  assert.ok(!noIdResult.text.includes('ref='));

  const objectIdResult = compactContext([
    { id: 'old-2', role: 'tool', toolName: 'check', text: repeatedOutput },
    { id: {}, role: 'tool', toolName: 'check', text: repeatedOutput },
  ]);
  assert.equal(objectIdResult.diagnostics.deduplicatedToolOutputs, 0);
  assert.ok(!objectIdResult.text.includes('ref='));

  // M7: Code with different indentation (including leading spaces on line 1) must NOT be deduplicated.
  const indentedA = '  if (ok) {\n  run();\n}\n'.repeat(10);
  const indentedB = 'if (ok) {\n  run();\n}\n'.repeat(10);
  const indentResult = compactContext([
    { id: 'i1', role: 'tool', toolName: 'fmt', text: indentedA },
    { id: 'i2', role: 'tool', toolName: 'fmt', text: indentedB },
  ]);
  assert.equal(indentResult.diagnostics.deduplicatedToolOutputs, 0);

  // M7: Plain assistant messages starting with "Tool output" must NOT be deduplicated.
  const assistantToolLike = compactContext([
    { id: 'a1', role: 'assistant', text: 'Tool output: ' + 'q'.repeat(200) },
    { id: 'a2', role: 'assistant', text: 'Tool output: ' + 'q'.repeat(200) },
  ]);
  assert.equal(assistantToolLike.diagnostics.deduplicatedToolOutputs, 0);
});

test('safeTruncate preserves references near boundaries and extractReferences runs in linear time (M4, M6)', () => {
  const big =
    'Início do relatório de análise. ' +
    'a'.repeat(500) +
    ' Veja db/migrations/004_index.sql:88 e PR #42 para detalhes. ' +
    'b'.repeat(500) +
    ' Fim do relatório.';

  const refs = extractReferences(big);
  assert.ok(refs.includes('db/migrations/004_index.sql:88'));
  assert.ok(refs.includes('PR #42'));

  const truncated = safeTruncate(big, 220);
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.text.length <= 220);
  assert.ok(truncated.text.includes('db/migrations/004_index.sql:88'));
  assert.ok(truncated.text.includes('PR #42'));

  // M4: Boundary case where #42 sits near the tail cut.
  const boundary = 'x'.repeat(150) + ' #42 ' + 'y'.repeat(25);
  const boundaryTrunc = safeTruncate(boundary, 100);
  assert.ok(boundaryTrunc.text.length <= 100);
  assert.ok(boundaryTrunc.text.includes('#42'), 'boundary reference #42 must be preserved');

  // M4: Multi-iteration boundary case must never cut off refsSuffix.
  const multiRef = 'a'.repeat(48) + ' #1 #2 ' + 'b'.repeat(80) + ' #3 ' + 'z'.repeat(60);
  const multiTrunc = safeTruncate(multiRef, 100);
  assert.ok(multiTrunc.text.length <= 100);
  assert.ok(!multiTrunc.text.endsWith(','), 'refsSuffix must not be cut mid-list');
  if (multiTrunc.preservedReferences > 0) {
    assert.ok(multiTrunc.text.endsWith(']'), 'refsSuffix must end cleanly with ]');
  }

  // M6: Linear performance on 20,000 continuous chars and "PR " + 8,000 dots + "x".
  const continuous = 'a'.repeat(20000);
  const prDots = 'PR ' + '.'.repeat(8000) + 'x';
  const t0 = performance.now();
  const none1 = extractReferences(continuous);
  const none2 = extractReferences(prDots);
  const elapsed = performance.now() - t0;
  assert.deepEqual(none1, []);
  assert.deepEqual(none2, []);
  assert.ok(elapsed < 25, `extractReferences took ${elapsed.toFixed(2)}ms, expected linear time`);
});

test('compactContext handles JSON escaping expansion accurately via binary search (M5)', () => {
  const quotes = '"'.repeat(300);
  const res = compactContext([{ id: 'q1', role: 'user', text: quotes }], {
    limits: { characters: 260 },
  });
  assert.equal(res.included, 1);
  assert.equal(res.characters, res.text.length);
  assert.ok(res.text.length <= 260);
  // Each quote escapes to 2 chars (\\"); should preserve far more than 6 quotes.
  const quoteCount = (res.text.match(/\\"/g) || []).length;
  assert.ok(quoteCount >= 40, `expected >= 40 escaped quotes, got ${quoteCount}`);
});

test('compactContext validates tool pair completeness and shares budget across pair members (M1, M2)', () => {
  // Complete pair
  const completeMsgs = [
    { id: 'u0', role: 'user', text: 'Verifique os testes.' },
    {
      id: 'tc1',
      role: 'assistant',
      toolCalls: [{ id: 'call-1', name: 'run_tests' }],
      text: 'Chamando run_tests.',
    },
    {
      id: 'tr1',
      role: 'tool',
      toolCallId: 'call-1',
      toolName: 'run_tests',
      text: 'Todos os 12 testes passaram em tests/context.test.mjs.',
    },
    { id: 'a1', role: 'assistant', text: 'Os testes passaram.' },
  ];

  const full = compactContext(completeMsgs, { limits: { messages: 10, characters: 4000 } });
  assert.equal(full.diagnostics.preservedToolPairs, 1);
  assert.ok(full.text.includes('"id":"tc1"'));
  assert.ok(full.text.includes('"id":"tr1"'));

  // M1: Partial multi-call (call has a & b, only result a exists) must be rejected as incomplete.
  const partialMsgs = [
    {
      id: 'tc-ab',
      role: 'assistant',
      toolCalls: [
        { id: 'a', name: 'fnA' },
        { id: 'b', name: 'fnB' },
      ],
      text: 'Chamando A e B.',
    },
    { id: 'tr-a', role: 'tool', toolCallId: 'a', toolName: 'fnA', text: 'ok A' },
  ];
  const partial = compactContext(partialMsgs);
  assert.equal(partial.diagnostics.preservedToolPairs, 0);
  assert.equal(partial.diagnostics.droppedIncompleteToolPairs, 1);
  assert.ok(!partial.text.includes('"id":"tc-ab"'));
  assert.ok(!partial.text.includes('"id":"tr-a"'));

  // M1: Mixed message with toolCalls:[{id:'b'}] and toolResultOf:'a' without partners is incomplete.
  const mixedIncomplete = compactContext([
    {
      id: 'mixed-1',
      role: 'assistant',
      toolCalls: [{ id: 'b', name: 'fnB' }],
      toolResultOf: 'a',
      text: 'Mixed call/result',
    },
  ]);
  assert.equal(mixedIncomplete.diagnostics.preservedToolPairs, 0);
  assert.equal(mixedIncomplete.diagnostics.droppedIncompleteToolPairs, 1);
  assert.ok(!mixedIncomplete.text.includes('"id":"mixed-1"'));

  // Tight message limit of 1 cannot split a 2-message tool pair.
  const tightMsgLimit = compactContext(completeMsgs, { limits: { messages: 1, characters: 4000 } });
  assert.equal(tightMsgLimit.diagnostics.preservedToolPairs, 0);
  assert.equal(tightMsgLimit.diagnostics.droppedIncompleteToolPairs, 1);
  assert.ok(!tightMsgLimit.text.includes('"id":"tc1"'));
  assert.ok(!tightMsgLimit.text.includes('"id":"tr1"'));

  // M2: Long tool call + short tool result fits within tight 360-char budget preserving result text "ok".
  const tightPair = compactContext(
    [
      {
        id: 'tc-long',
        role: 'assistant',
        toolCalls: [{ id: 'c1', name: 'search' }],
        text: 'x'.repeat(500),
      },
      { id: 'tr-ok', role: 'tool', toolCallId: 'c1', toolName: 'search', text: 'ok' },
    ],
    { limits: { characters: 360 } }
  );
  assert.equal(tightPair.diagnostics.preservedToolPairs, 1);
  assert.ok(tightPair.text.includes('"id":"tc-long"'));
  assert.ok(tightPair.text.includes('"id":"tr-ok"'));
  assert.ok(tightPair.text.includes('"text":"ok"'), 'tool result text must not be emptied');
  assert.ok(tightPair.text.length <= 360);

  // M1: Mixed role:'tool_call' with toolCallId:'a' and toolResultOf:'b' cannot self-satisfy 'a'.
  const selfSatisfy = compactContext([
    { id: 'c-b', role: 'tool_call', toolCallId: 'b', text: 'call b' },
    { id: 'm-ab', role: 'tool_call', toolCallId: 'a', toolResultOf: 'b', text: 'mixed' },
  ]);
  assert.equal(selfSatisfy.diagnostics.preservedToolPairs, 0);
  assert.equal(selfSatisfy.diagnostics.droppedIncompleteToolPairs, 1);

  // M2: 200-char call + short "ok" result in 450-char budget fits without truncating the call.
  const pairUntruncated = compactContext(
    [
      {
        id: 'tc-200',
        role: 'assistant',
        toolCalls: [{ id: 'c2', name: 'search' }],
        text: 'y'.repeat(200),
      },
      { id: 'tr-ok2', role: 'tool', toolCallId: 'c2', toolName: 'search', text: 'ok' },
    ],
    { limits: { characters: 450 } }
  );
  assert.equal(pairUntruncated.diagnostics.preservedToolPairs, 1);
  assert.equal(pairUntruncated.diagnostics.truncatedMessages, 0);
  assert.ok(pairUntruncated.text.includes('y'.repeat(200)));
  assert.ok(pairUntruncated.text.includes('"text":"ok"'));
});

test('compactContext preserves explicit system instructions while excluding system role by default', () => {
  const messages = [
    { id: 'sys-1', role: 'system', text: 'SYSTEM_SECRET_SHOULD_STAY_HIDDEN' },
    { id: 'u-1', role: 'user', text: 'Olá.' },
  ];

  const defaultRun = compactContext(messages, {
    systemInstructions: ['Responda sempre com referências verificadas.'],
  });
  assert.ok(defaultRun.text.includes('Responda sempre com referências verificadas.'));
  assert.ok(!defaultRun.text.includes('SYSTEM_SECRET_SHOULD_STAY_HIDDEN'));
  assert.equal(defaultRun.diagnostics.preservedSystemInstructions, 1);

  const optedIn = compactContext(messages, {
    limits: { preserveSystem: true },
  });
  assert.ok(optedIn.text.includes('SYSTEM_SECRET_SHOULD_STAY_HIDDEN'));
  assert.equal(optedIn.diagnostics.preservedSystemInstructions, 1);

  // L1: System message included but truncated to empty text must not be counted as preserved.
  const emptySys = compactContext([{ id: 's1', role: 'system', text: 'hello' }], {
    limits: { preserveSystem: true, characters: 97 },
  });
  assert.equal(emptySys.included, 1);
  assert.equal(emptySys.diagnostics.preservedSystemInstructions, 0);
});

test('diagnostics contains only aggregate counts and never leaks private content', () => {
  const secret = 'PRIVATE_TOKEN_XYZ_987654321';
  const messages = [
    { id: 'u1', role: 'user', text: `Decisão: guardar ${secret} em secrets/prod.env` },
    { id: 'a1', role: 'assistant', text: `Pendência: rotacionar ${secret}` },
  ];

  const result = compactContext(messages);
  const serializedDiag = JSON.stringify(result.diagnostics);
  assert.ok(!serializedDiag.includes(secret));
  assert.ok(!serializedDiag.includes('secrets/prod.env'));
  for (const [key, value] of Object.entries(result.diagnostics)) {
    assert.equal(typeof value, 'number', `diagnostic field ${key} must be numeric`);
    assert.ok(Number.isFinite(value), `diagnostic field ${key} must be finite`);
  }
});

test('compactContext handles malformed inputs and edge cases gracefully', () => {
  const empty = compactContext(null);
  assert.equal(empty.included, 0);
  assert.equal(empty.omitted, 0);
  assert.equal(empty.diagnostics.inputMessages, 0);

  const messy = compactContext(
    [
      null,
      undefined,
      { id: 's1', role: 'assistant', streaming: true, text: 'ignore' },
      { id: 'u1', role: 'user', text: 12345, attachments: [null, { id: 'a1', name: 'doc.pdf' }] },
    ],
    { limits: { messages: -5, characters: 500, perMessage: 0 } }
  );
  assert.equal(messy.included, 1);
  assert.ok(messy.text.includes('12345'));
  assert.ok(messy.text.includes('doc.pdf'));
  assert.ok(messy.text.length <= 500);
});
