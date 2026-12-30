import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildConversationExport,
  escapeHtml,
  redactSecretsInText,
  scrubLocalPaths,
} from '../conversation-export.mjs';
import { filterExportableMessages, listExportableConversations } from '../dist/export-dialog.mjs';
import { translate } from '../dist/i18n.mjs';

function sampleState() {
  const agents = [
    { id: 'general-manager', name: 'General Manager <GM>' },
    { id: 'ops', name: 'Ops Agent' },
  ];
  const homePrefix = `${'/'}Users${'/'}alice`;
  const fakeSk = ['sk', 'proj', '1234567890abcdef123456'].join('-');
  const fakeGhp = ['ghp', '1234567890abcdefghij1234567890'].join('_');
  const state = {
    channels: [{ id: 'eng', name: 'Engineering', members: ['general-manager', 'ops'] }],
    messageThreads: [{ id: 'thread:1', title: 'Deploy Thread', baseConversationId: 'general-manager' }],
    jobs: [
      { id: 'job-1', agentId: 'general-manager' },
      { id: 'job-a2a', agentId: 'general-manager', a2a: { principal: 'ext', contextId: 'c1' } },
    ],
    exchanges: [
      { jobId: 'job-1', from: 'general-manager', to: 'ops', text: `Check token=supersecret123 in ${homePrefix}/.private/config.json` },
    ],
    messages: [
      {
        id: 'm1',
        agentId: 'general-manager',
        conversationId: 'general-manager',
        role: 'user',
        text: `Hello! Use Bearer abcdef1234567890 and key ${fakeSk} at ${homePrefix}/dev/app`,
        createdAt: '2026-12-29T10:00:00.000Z',
        attachments: [
          {
            id: 'att-1',
            name: 'report.pdf',
            mime: 'application/pdf',
            size: 2048,
            path: `${homePrefix}/.runtime/uploads/att-1`,
          },
        ],
      },
      {
        id: 'm2',
        agentId: 'general-manager',
        conversationId: 'general-manager',
        role: 'system',
        from: 'Rotina: Daily',
        text: 'Tool output: https://admin:pass1234@example.com/api',
        jobId: 'job-1',
        createdAt: '2026-12-29T10:01:00.000Z',
      },
      {
        id: 'm3',
        agentId: 'general-manager',
        conversationId: 'general-manager',
        role: 'assistant',
        text: `Done <script>alert("xss")</script> & checked file://${homePrefix}/secret.txt`,
        jobId: 'job-1',
        createdAt: '2026-12-29T10:02:00.000Z',
        card: {
          id: 'card-1',
          title: '<b>Approve</b>',
          blocks: [
            { type: 'text', text: `API key ${fakeGhp}` },
            { type: 'table', columns: ['Env', 'Status'], rows: [['Prod', 'Ready']] },
            { type: 'html', html: '<script>evil()</script>' },
          ],
          actions: [{ id: 'ok', label: 'Confirm' }],
          response: { actionId: 'ok', values: { api_key: 'secret-value-999' } },
        },
      },
      {
        id: 'm-card-only',
        agentId: 'general-manager',
        conversationId: 'general-manager',
        role: 'assistant',
        text: '',
        card: { id: 'card-2', title: 'Card only', blocks: [{ type: 'text', text: 'Only card' }] },
        createdAt: '2026-12-29T10:02:10.000Z',
      },
      {
        id: 'm-superseded',
        agentId: 'general-manager',
        conversationId: 'general-manager',
        role: 'assistant',
        text: 'Old retry text',
        superseded: true,
        createdAt: '2026-12-29T10:02:30.000Z',
      },
      {
        id: 'm-a2a',
        agentId: 'general-manager',
        conversationId: 'general-manager',
        role: 'user',
        text: 'External A2A message should never leak',
        jobId: 'job-a2a',
        createdAt: '2026-12-29T10:03:00.000Z',
      },
      {
        id: 'm-ch-1',
        agentId: 'ops',
        conversationId: 'channel:eng',
        role: 'user',
        text: 'Channel message',
        createdAt: '2026-12-29T11:00:00.000Z',
      },
      {
        id: 'm-th-1',
        agentId: 'general-manager',
        conversationId: 'thread:1',
        role: 'assistant',
        text: 'Thread reply',
        createdAt: '2026-12-29T12:00:00.000Z',
      },
    ],
  };
  return { state, agents };
}

test('exports single conversation to Markdown with secrets redacted, real card blocks, and deduplicated exchanges', () => {
  const { state, agents } = sampleState();
  const res = buildConversationExport({
    state,
    agents,
    conversationIds: ['general-manager'],
    format: 'markdown',
    now: new Date('2026-12-29T18:00:00.000Z'),
  });

  assert.equal(res.ok, true);
  assert.equal(res.format, 'markdown');
  assert.equal(res.filename, 'general-manager-gm-2026-12-29.md');
  assert.equal(res.stats.conversationCount, 1);
  assert.equal(res.stats.messageCount, 4);
  assert.ok(res.stats.redactionsCount >= 5);

  assert.doesNotMatch(res.content, /abcdef1234567890/);
  assert.doesNotMatch(res.content, /1234567890abcdef123456/);
  assert.doesNotMatch(res.content, /pass1234/);
  assert.doesNotMatch(res.content, /1234567890abcdefghij1234567890/);
  assert.doesNotMatch(res.content, /supersecret123/);
  assert.doesNotMatch(res.content, /alice\/dev\/app/);
  assert.doesNotMatch(res.content, /\.private/);
  assert.doesNotMatch(res.content, /\.runtime/);
  assert.doesNotMatch(res.content, /External A2A message/);
  assert.doesNotMatch(res.content, /Old retry text/);
  assert.doesNotMatch(res.content, /evil\(\)/);
  assert.match(res.content, /Env \| Status — Prod \| Ready/);
  assert.match(res.content, /\[HTML block omitted\]/);
  // Exchanges for job-1 must appear only once, not duplicated on both m2 and m3
  const exchangeMatches = res.content.match(/general-manager -> ops:/g) || [];
  assert.equal(exchangeMatches.length, 1);
});

test('exports multiple conversations (agent, channel, thread) to structured JSON', () => {
  const { state, agents } = sampleState();
  const res = buildConversationExport({
    state,
    agents,
    conversationIds: ['general-manager', 'channel:eng', 'thread:1'],
    format: 'json',
    now: new Date('2026-12-29T18:00:00.000Z'),
  });

  assert.equal(res.filename, 'codexbot-3-conversas-2026-12-29.json');
  const parsed = JSON.parse(res.content);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.stats.conversationCount, 3);
  assert.equal(parsed.stats.messageCount, 6);
  assert.equal(parsed.conversations[0].messages[0].attachments[0].path, undefined);
  assert.equal(parsed.conversations[0].messages[2].card.response.values.api_key, '[REDACTED]');
  assert.equal(parsed.conversations[0].messages[2].card.blocks.length, 3);
});

test('supports message range selection, omits attachments/tool outputs, and skips empty card-only messages', () => {
  const { state, agents } = sampleState();
  const res = buildConversationExport({
    state,
    agents,
    conversationIds: ['general-manager'],
    fromMessageId: 'm1',
    toMessageId: 'm-card-only',
    format: 'json',
    includeAttachments: false,
    includeToolOutputs: false,
  });

  const parsed = JSON.parse(res.content);
  // m2 (system) and m-card-only (empty when card omitted) are excluded -> only m1 and m3 remain
  assert.deepEqual(
    parsed.conversations[0].messages.map((m) => m.id),
    ['m1', 'm3']
  );
  assert.equal(parsed.conversations[0].messages[0].attachments, undefined);
  assert.equal(parsed.conversations[0].messages[1].card, undefined);
});

test('exports self-contained HTML with strict escaping and restrictive CSP', () => {
  const { state, agents } = sampleState();
  const res = buildConversationExport({
    state,
    agents,
    conversationIds: ['general-manager'],
    format: 'html',
  });

  assert.equal(res.mime, 'text/html; charset=utf-8');
  assert.match(res.content, /Content-Security-Policy/);
  assert.match(res.content, /default-src 'none'/);
  assert.doesNotMatch(res.content, /<script>alert/);
  assert.doesNotMatch(res.content, /<b>Approve<\/b>/);
  assert.match(res.content, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
  assert.match(res.content, /&lt;b&gt;Approve&lt;\/b&gt;/);
  assert.match(res.content, /General Manager &lt;GM&gt;/);
});

test('redacts env vars, JSON secrets, quoted passphrases, non-HTTP URLs, and provider tokens', () => {
  const samples = [
    ['GITHUB_TOKEN=abc123xyz789', /abc123xyz789/],
    ['AWS_SECRET_ACCESS_KEY=abcd/efgh1234', /abcd\/efgh1234/],
    ['{"password":"hunter2222"}', /hunter2222/],
    ['{"api_key": "abcd1234efgh"}', /abcd1234efgh/],
    ['password: "my long pass phrase"', /my long pass phrase/],
    ['postgres://u:pw12345@h/db', /pw12345/],
    ['mongodb+srv://user:pass999@cluster', /pass999/],
    [['npm', '1234567890abcdef12'].join('_'), /1234567890abcdef12/],
    [['glpat', '1234567890abcdef12'].join('-'), /1234567890abcdef12/],
    [['sk', 'live', '1234567890abcdef12'].join('_'), /1234567890abcdef12/],
  ];
  for (const [input, leaked] of samples) {
    const counter = { count: 0 };
    const out = redactSecretsInText(input, counter);
    assert.doesNotMatch(out, leaked, `Expected secret to be redacted in: ${input}`);
    assert.ok(counter.count >= 1, `Expected redaction count >= 1 for: ${input}`);
  }
});

test('scrubLocalPaths preserves legitimate URLs/domains and scrubs sensitive paths', () => {
  assert.equal(scrubLocalPaths('Visit https://x.com/home/page now'), 'Visit https://x.com/home/page now');
  assert.equal(scrubLocalPaths('Contact mail.aws.amazon.com'), 'Contact mail.aws.amazon.com');
  assert.equal(scrubLocalPaths(`See C:${'\\'}Users${'\\'}bob${'\\'}notes.txt`), 'See [local-path]');
  assert.equal(scrubLocalPaths('Open ~/Dev/codexbot/.env'), 'Open [local-path]');
  assert.equal(scrubLocalPaths(`Disk ${'/'}Volumes/Backup/data`), 'Disk [local-path]');
  assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
});

test('enforces export size and conversation count limits and validates inputs', () => {
  const { state, agents } = sampleState();
  assert.throws(
    () =>
      buildConversationExport({
        state,
        agents,
        conversationIds: ['general-manager'],
        format: 'markdown',
        maxBytes: 64,
      }),
    /limite permitido/
  );
  assert.throws(
    () => buildConversationExport({ state, agents, conversationIds: [], format: 'markdown' }),
    /Selecione pelo menos uma conversa/
  );
  const tooMany = Array.from({ length: 51 }, (_, i) => `a-${i}`);
  assert.throws(
    () => buildConversationExport({ state, agents, conversationIds: tooMany, format: 'markdown' }),
    /no máximo 50 conversas/
  );
  assert.throws(
    () => buildConversationExport({ state, agents, conversationIds: ['unknown'], format: 'markdown' }),
    /Conversa desconhecida/
  );
  assert.throws(
    () => buildConversationExport({ state, agents, conversationIds: ['general-manager'], format: 'xml' }),
    /Formato de exportação inválido/
  );
  assert.throws(
    () =>
      buildConversationExport({
        state,
        agents,
        conversationIds: ['general-manager'],
        fromMessageId: 'missing',
        format: 'markdown',
      }),
    /Intervalo de mensagens inválido/
  );
});

test('UI wiring, client A2A filtering, and i18n translations are in place', () => {
  const { state, agents } = sampleState();
  const list = listExportableConversations({ ...state, agents }, (k) => k);
  assert.equal(list.length, 4);

  const clientMsgs = filterExportableMessages(
    state.messages.filter((m) => (m.conversationId || m.agentId) === 'general-manager'),
    state.jobs
  );
  assert.equal(clientMsgs.some((m) => m.id === 'm-a2a'), false);
  assert.equal(clientMsgs.some((m) => m.id === 'm-superseded'), false);

  assert.equal(translate('Exportar conversas', 'en'), 'Export conversations');
  assert.equal(translate('Exportar conversas', 'es'), 'Exportar conversaciones');
  assert.equal(translate('Conversa desconhecida.', 'en'), 'Unknown conversation.');

  const html = fs.readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
  const appJs = fs.readFileSync(new URL('../dist/app.js', import.meta.url), 'utf8');
  const serverJs = fs.readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(html, /id="export-chat"/);
  assert.match(appJs, /openExportDialog/);
  assert.match(serverJs, /'\/export-dialog\.mjs'\s*:\s*'export-dialog\.mjs'/);
});

test('secret redaction runs in linear time on large non-whitespace inputs and avoids double redaction', () => {
  for (const bigBlob of ['A'.repeat(100_000), 'token'.repeat(20_000)]) {
    const start = performance.now();
    const out = redactSecretsInText(bigBlob, { count: 0 });
    const elapsedMs = performance.now() - start;
    assert.equal(out.length, bigBlob.length);
    assert.ok(elapsedMs < 250, `Expected linear-time redaction (<250ms), took ${elapsedMs.toFixed(1)}ms`);
  }

  const envLine = `ANTHROPIC_API_KEY=${['sk', 'ant', '1234567890abcdef1234'].join('-')}`;
  assert.equal(redactSecretsInText(envLine, { count: 0 }), 'ANTHROPIC_API_KEY=[REDACTED]');
  assert.equal(scrubLocalPaths(`Use \`${'/'}Users${'/'}alice/app\``), 'Use `[local-path]`');
});

test('redacts long secret values (>256 chars) completely and handles long key prefixes (>40 chars)', () => {
  const longSecret = `${'x'.repeat(300)}TAILMARKER999`;
  assert.equal(redactSecretsInText(`token=${longSecret}`, { count: 0 }), 'token=[REDACTED]');
  assert.equal(redactSecretsInText(`{"token":"${longSecret}"}`, { count: 0 }), '{"token":"[REDACTED]"}');
  assert.equal(
    redactSecretsInText(`https://alice:${longSecret}@example.com/api`, { count: 0 }),
    'https://[REDACTED]@example.com/api'
  );

  const longPrefix = 'ORG_PLATFORM_PRODUCTION_SERVICE_INTEGRATION_V2_API_TOKEN';
  assert.ok(longPrefix.indexOf('API_TOKEN') > 40);
  assert.equal(
    redactSecretsInText(`${longPrefix}=fakesecretvalue123`, { count: 0 }),
    `${longPrefix}=[REDACTED]`
  );
  assert.equal(
    redactSecretsInText(`{"${longPrefix.toLowerCase()}": "fakesecretvalue123"}`, { count: 0 }),
    `{"${longPrefix.toLowerCase()}": "[REDACTED]"}`
  );
});

test('redacts URL passwords with literal ? or # across preview and all export formats without over-redacting normal URLs', () => {
  const sampleLines = [
    'postgres://demo:pass?word1@db.example.invalid/app',
    'postgres://demo:pass#word2@db.example.invalid/app',
    'postgres://demo:p?a#s@word3@db.example.invalid:5432/app',
    'postgres://demo:1234?numpass4@db.example.invalid/app',
    'postgres://demo:1234#numpass5@db.example.invalid/app',
    'postgres://us[er:bracketpass10@db.example.invalid/app',
    'postgresql+psycopg2://app:psycopgpass11@db.example.invalid/app',
    'postgresql+asyncpg://:asyncpgpass12@db.example.invalid/app',
    'redis://:emptyuser?pass#6@cache.example.invalid:6379/0',
    'redis://:2024#numempty7@cache.example.invalid:6379/0',
    'redis://:s3cretpass8@cache.example.invalid:6379/0',
    'https://demo:web?pass#9@api.example.invalid/v1',
    'http://localhost:3000?email=alice@example.invalid',
    'http://localhost:3000#contact=bob@example.invalid',
    'http://[::1]:3000?email=ipv6@example.invalid',
    'ws://localhost:3000?email=ws@example.invalid',
    'https://example.invalid:8443/path?email=carol@example.invalid#top',
    'https://example.invalid?email=dave@example.invalid',
  ];

  const text = sampleLines.join('\n');
  const counter = { count: 0 };
  const redacted = redactSecretsInText(text, counter);
  assert.equal(counter.count, 12);
  for (const leak of [
    'pass?word1',
    'pass#word2',
    'p?a#s@word3',
    '1234?numpass4',
    '1234#numpass5',
    'bracketpass10',
    'psycopgpass11',
    'asyncpgpass12',
    'emptyuser?pass#6',
    '2024#numempty7',
    's3cretpass8',
    'web?pass#9',
  ]) {
    assert.ok(!redacted.includes(leak), `Expected ${leak} to be redacted`);
  }
  const redactedLines = redacted.split('\n');
  assert.deepEqual(redactedLines, [
    'postgres://[REDACTED]@db.example.invalid/app',
    'postgres://[REDACTED]@db.example.invalid/app',
    'postgres://[REDACTED]@db.example.invalid:5432/app',
    'postgres://[REDACTED]@db.example.invalid/app',
    'postgres://[REDACTED]@db.example.invalid/app',
    'postgres://[REDACTED]@db.example.invalid/app',
    'postgresql+psycopg2://[REDACTED]@db.example.invalid/app',
    'postgresql+asyncpg://[REDACTED]@db.example.invalid/app',
    'redis://[REDACTED]@cache.example.invalid:6379/0',
    'redis://[REDACTED]@cache.example.invalid:6379/0',
    'redis://[REDACTED]@cache.example.invalid:6379/0',
    'https://[REDACTED]@api.example.invalid/v1',
    'http://localhost:3000?email=alice@example.invalid',
    'http://localhost:3000#contact=bob@example.invalid',
    'http://[::1]:3000?email=ipv6@example.invalid',
    'ws://localhost:3000?email=ws@example.invalid',
    'https://example.invalid:8443/path?email=carol@example.invalid#top',
    'https://example.invalid?email=dave@example.invalid',
  ]);

  const state = {
    messages: [
      {
        id: 'm1',
        conversationId: 'general',
        agentId: 'general',
        role: 'user',
        text,
        createdAt: '2026-12-30T17:00:00.000Z',
      },
    ],
    channels: [],
    messageThreads: [],
    jobs: [],
    exchanges: [],
  };
  const agents = [{ id: 'general', name: 'Helper' }];

  for (const format of ['markdown', 'json', 'html']) {
    const exported = buildConversationExport({
      state,
      agents,
      conversationIds: ['general'],
      format,
      redactSecrets: true,
    });
    assert.equal(exported.stats.redactionsCount, 12, `Expected exact 12 redactions in ${format}`);
    for (const leak of [
      'pass?word1',
      'pass#word2',
      'p?a#s@word3',
      '1234?numpass4',
      '1234#numpass5',
      'bracketpass10',
      'psycopgpass11',
      'asyncpgpass12',
      'emptyuser?pass#6',
      '2024#numempty7',
      's3cretpass8',
      'web?pass#9',
    ]) {
      assert.ok(!exported.content.includes(leak), `Expected ${leak} to be redacted in ${format}`);
    }
    assert.ok(exported.content.includes('alice@example.invalid'), `Expected query email preserved in ${format}`);
    assert.ok(exported.content.includes('bob@example.invalid'), `Expected fragment email preserved in ${format}`);
    assert.ok(exported.content.includes('ipv6@example.invalid'), `Expected IPv6 query email preserved in ${format}`);
    assert.ok(exported.content.includes('ws@example.invalid'), `Expected ws query email preserved in ${format}`);
    assert.ok(exported.content.includes('carol@example.invalid'), `Expected path+query email preserved in ${format}`);
    assert.ok(exported.content.includes('dave@example.invalid'), `Expected host+query email preserved in ${format}`);
  }
});
