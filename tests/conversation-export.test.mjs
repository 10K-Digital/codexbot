import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildConversationExport,
  escapeHtml,
  redactSecretsInText,
  scrubLocalPaths,
} from '../conversation-export.mjs';
import { listExportableConversations } from '../dist/export-dialog.mjs';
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
          kind: 'confirm',
          summary: `API key ${fakeGhp}`,
          response: { actionId: 'ok', values: { api_key: 'secret-value-999' } },
        },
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

test('exports single conversation to Markdown with secrets redacted and local paths scrubbed by default', () => {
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
  assert.equal(res.stats.messageCount, 3);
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
  assert.match(res.content, /\[REDACTED\]/);
  assert.match(res.content, /\[local-path\]/);
  assert.match(res.content, /report\.pdf/);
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
  assert.equal(parsed.stats.messageCount, 5);
  assert.equal(parsed.conversations[0].messages[0].attachments[0].path, undefined);
  assert.equal(parsed.conversations[0].messages[2].card.response.values.api_key, '[REDACTED]');
});

test('supports message range selection and omits attachments and tool outputs when disabled', () => {
  const { state, agents } = sampleState();
  const res = buildConversationExport({
    state,
    agents,
    conversationIds: ['general-manager'],
    fromMessageId: 'm1',
    toMessageId: 'm2',
    format: 'json',
    includeAttachments: false,
    includeToolOutputs: false,
  });

  const parsed = JSON.parse(res.content);
  // m2 is role=system so it is omitted when includeToolOutputs=false
  assert.equal(parsed.conversations[0].messages.length, 1);
  assert.equal(parsed.conversations[0].messages[0].id, 'm1');
  assert.equal(parsed.conversations[0].messages[0].attachments, undefined);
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

test('enforces export size limit and validates inputs', () => {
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

test('scrubLocalPaths and escapeHtml helpers handle edge cases', () => {
  assert.equal(escapeHtml(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  assert.equal(scrubLocalPaths(`See C:${'\\'}Users${'\\'}bob${'\\'}notes.txt`), 'See [local-path]');
  const counter = { count: 0 };
  const redacted = redactSecretsInText('token=#device=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', counter);
  assert.doesNotMatch(redacted, /0123456789abcdef/);
  assert.ok(counter.count >= 1);
});

test('UI wiring, exportable conversation list, and i18n translations are in place', () => {
  const { state, agents } = sampleState();
  const list = listExportableConversations({ ...state, agents }, (k) => k);
  assert.equal(list.length, 4);
  assert.equal(translate('Exportar conversas', 'en'), 'Export conversations');
  assert.equal(translate('Exportar conversas', 'es'), 'Exportar conversaciones');

  const html = fs.readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
  const appJs = fs.readFileSync(new URL('../dist/app.js', import.meta.url), 'utf8');
  assert.match(html, /id="export-chat"/);
  assert.match(appJs, /openExportDialog/);
});
