import test from 'node:test';
import assert from 'node:assert/strict';
import { contextWindow } from '../context.mjs';
import {
  buildContextWindow,
  compactContext,
  extractReferences,
  safeTruncate,
} from '../context-compaction.mjs';

test('buildContextWindow preserves exact legacy contextWindow behavior by default', () => {
  const messages = [
    { id: '1', role: 'user', text: 'Decisão: usar PostgreSQL.' },
    { id: '2', role: 'assistant', text: 'Anotado.' },
    { id: '3', role: 'system', text: 'INTERNAL_SECRET' },
    { id: '4', role: 'assistant', streaming: true, text: 'STREAMING_SECRET' },
  ];
  const legacy = contextWindow(messages);
  const compat = buildContextWindow(messages);
  assert.deepEqual(compat, legacy);
  assert.equal(compat.diagnostics, undefined);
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
  assert.ok(run1.text.includes('m-decision'), 'early decision must be preserved');
  assert.ok(run1.text.includes('m-pending'), 'early pending item must be preserved');
  assert.ok(run1.text.includes('m-noise-499'), 'latest turn must be preserved');
  assert.ok(run1.characters <= 12000, 'must stay within character budget');
  assert.ok(run1.diagnostics.preservedDecisions >= 1);
  assert.ok(run1.diagnostics.preservedPendings >= 1);
  assert.ok(run1.diagnostics.savedCharacters > 0);
});

test('compactContext deduplicates repeated tool outputs and keeps latest full output', () => {
  const repeatedOutput =
    'Saída da ferramenta lint_check:\n' + 'OK src/context-compaction.mjs:10\n'.repeat(30);
  const messages = [
    { id: 't1', role: 'tool', toolName: 'lint_check', text: repeatedOutput },
    { id: 'u1', role: 'user', text: 'Rode novamente.' },
    { id: 't2', role: 'tool', toolName: 'lint_check', text: repeatedOutput + '   \n' },
    { id: 'u2', role: 'user', text: 'Mais uma vez.' },
    { id: 't3', role: 'tool', toolName: 'lint_check', text: repeatedOutput },
  ];

  const result = compactContext(messages, { limits: { messages: 12, characters: 12000 } });
  assert.equal(result.diagnostics.deduplicatedToolOutputs, 2);
  assert.ok(result.text.includes('saída de ferramenta deduplicada ref=t3'));
  assert.ok(result.text.includes('OK src/context-compaction.mjs:10'));
});

test('safeTruncate preserves file paths and issue references inside truncated content', () => {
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
  assert.ok(truncated.preservedReferences >= 2);
});

test('compactContext preserves tool call and tool result pairs atomically', () => {
  const messages = [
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

  const full = compactContext(messages, { limits: { messages: 10, characters: 4000 } });
  assert.equal(full.diagnostics.preservedToolPairs, 1);
  assert.ok(full.text.includes('"id":"tc1"'));
  assert.ok(full.text.includes('"id":"tr1"'));

  // With a message limit of 1, the 2-message tool pair cannot be split.
  const tight = compactContext(messages, { limits: { messages: 1, characters: 4000 } });
  assert.equal(tight.diagnostics.preservedToolPairs, 0);
  assert.equal(tight.diagnostics.droppedIncompleteToolPairs, 1);
  assert.ok(!tight.text.includes('"id":"tc1"'));
  assert.ok(!tight.text.includes('"id":"tr1"'));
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
});
