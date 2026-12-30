export const MAX_EXPORT_BYTES = 2 * 1024 * 1024;
export const MAX_EXPORT_CONVERSATIONS = 50;
export const MAX_EXPORT_MESSAGES = 5000;
export const SUPPORTED_EXPORT_FORMATS = new Set(['markdown', 'json', 'html']);

const REDACTED = '[REDACTED]';
const LOCAL_PATH_PLACEHOLDER = '[local-path]';

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /(?<![A-Za-z0-9_-])(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])((?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(glpat-[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(npm_[A-Za-z0-9]{16,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(xox[baprs]-[A-Za-z0-9-]{12,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])(AIza[0-9A-Za-z_-]{30,})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])((?:AKIA|ASIA)[0-9A-Z]{16})(?![A-Za-z0-9_-])/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  // URL credentials: empty username (never host:port), non-HTTP(S)/WS(S) schemes, and HTTP(S)/WS(S) with port guard
  /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{1,63}:\/\/):([^\s/]+)@/gi,
  /(?<![a-z0-9+.-])((?!(?:https?|wss?):\/\/)[a-z][a-z0-9+.-]{1,63}:\/\/)(?!\[)([^\s:@/?#]{1,128}):([^\s/]+)@/gi,
  /(?<![a-z0-9+.-])((?:https?|wss?):\/\/)(?!\[)([^\s:@/?#]{1,128}):(?!\d{1,5}[?#])([^\s/]+)@/gi,
  /(#device=)([a-f0-9]{32,})/gi,
  /(equipe_files=)([^;\s]+)/gi,
  // JSON / quoted key-value pairs with double-quoted values (handles escaped quotes in linear time)
  /(?<![A-Za-z0-9_.-])((?:"|')?(?=[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|auth[_-]?token|password|passwd|secret|token))[A-Za-z0-9_.-]+(?:"|')?)(\s*[:=]\s*)(")(?!\[REDACTED\])((?:\\.|[^"\\\r\n]){4,})"/gi,
  // Quoted key-value pairs with single-quoted values
  /(?<![A-Za-z0-9_.-])((?:"|')?(?=[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|auth[_-]?token|password|passwd|secret|token))[A-Za-z0-9_.-]+(?:"|')?)(\s*[:=]\s*)(')(?!\[REDACTED\])((?:\\.|[^'\\\r\n]){4,})'/gi,
  // Unquoted key-value pairs (e.g. .env lines like GITHUB_TOKEN=abc123 or DB_PASSWORD=p4ss,w0rd)
  /(?<![A-Za-z0-9_.-])((?=[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|auth[_-]?token|password|passwd|secret|token))[A-Za-z0-9_.-]+)(\s*[:=]\s*)(?!\[REDACTED\])([^\s"'}\])]{6,})/gi,
];

const SENSITIVE_PATH_PATTERNS = [
  /file:\/\/\/[^\s"'<>)\]`]+/gi,
  /(?<![\w.:/-])(?:\/Users\/[^/\r\n"'<>)\]`]+(?:\/[^\s"'<>)\]`]*)?|\/home\/[^/\s"'<>)\]`]+(?:\/[^\s"'<>)\]`]*)?|\/Volumes\/[^/\r\n"'<>)\]`]+(?:\/[^\s"'<>)\]`]*)?)/g,
  /(?<![\w.:/-])~\/[^\s"'<>)\]`]+/g,
  /(?<![\w.:\\-])[A-Za-z]:\\Users\\[^\\\r\n"'<>)\]`]+(?:\\[^\s"'<>)\]`]*)?/g,
  /(?<![\w.:/-])\/(?:private\/var|var\/folders|etc\/shadow|etc\/passwd)(?:\/[^\s"'<>)\]`]*)?/g,
  /(?<![\w.])(?:\.private|\.runtime|\.ssh|\.gnupg|\.aws)(?=\/|\s|$|`)(?:\/[^\s"'<>)\]`]*)?/g,
];

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function scrubLocalPaths(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  for (const pattern of SENSITIVE_PATH_PATTERNS) {
    out = out.replace(pattern, LOCAL_PATH_PLACEHOLDER);
  }
  return out;
}

export function redactSecretsInText(text, counter = { count: 0 }) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      counter.count += 1;
      const match = args[0];
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(match)) {
        return `${args[1]}${REDACTED}@`;
      }
      if (/^#device=/i.test(match) || /^equipe_files=/i.test(match)) {
        return `${args[1]}${REDACTED}`;
      }
      if (/^(Bearer|Basic)\s+/i.test(match)) {
        return `${args[1]} ${REDACTED}`;
      }
      // Quoted key-value: (key)(sep)(quote)(val)
      if (args.length >= 7 && typeof args[2] === 'string' && /[:=]/.test(args[2]) && (args[3] === '"' || args[3] === "'")) {
        return `${args[1]}${args[2]}${args[3]}${REDACTED}${args[3]}`;
      }
      // Unquoted key-value: (key)(sep)(val)
      if (args.length >= 6 && typeof args[2] === 'string' && /[:=]/.test(args[2])) {
        return `${args[1]}${args[2]}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  return out;
}

function sanitizeText(value, { redactSecrets, counter }) {
  const raw = String(value ?? '');
  const redacted = redactSecrets ? redactSecretsInText(raw, counter) : raw;
  return scrubLocalPaths(redacted);
}

function sanitizeValue(value, ctx, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return sanitizeText(value, ctx);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitizeValue(item, ctx, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'path' || k === 'localPath' || k === 'cwd' || k === 'workspace') continue;
      if (ctx.redactSecrets && /(secret|token|password|passwd|apikey|api_key|authorization|cookie|privatekey)/i.test(k)) {
        ctx.counter.count += 1;
        out[k] = REDACTED;
      } else {
        out[k] = sanitizeValue(v, ctx, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function resolveConversationMeta(id, { agents, channels, messageThreads }) {
  const agent = agents.find((a) => a.id === id);
  if (agent) {
    return { id, kind: 'agent', title: agent.name || id };
  }
  if (id.startsWith('channel:')) {
    const channelId = id.slice(8);
    const channel = (channels || []).find((c) => c.id === channelId);
    if (channel) {
      return { id, kind: 'channel', title: `#${channel.name || channelId}` };
    }
  }
  const thread = (messageThreads || []).find((t) => t.id === id);
  if (thread) {
    return { id, kind: 'thread', title: thread.title || id };
  }
  return null;
}

function isToolOrSystemMessage(message) {
  return message.role === 'system' || message.role === 'agent';
}

function sanitizeAttachment(att, ctx) {
  if (!att || typeof att !== 'object') return null;
  const name = sanitizeText(String(att.name || 'arquivo').split(/[\\/]/).at(-1) || 'arquivo', ctx);
  return {
    id: typeof att.id === 'string' ? att.id : undefined,
    name,
    mime: typeof att.mime === 'string' ? att.mime : 'application/octet-stream',
    size: Number.isFinite(att.size) ? att.size : undefined,
  };
}

function summarizeCardBlock(block, ctx) {
  if (!block || typeof block !== 'object') return null;
  const type = typeof block.type === 'string' ? block.type : 'block';
  if (type === 'text' && block.text) {
    return { type, text: sanitizeText(block.text, ctx) };
  }
  if (type === 'table' && Array.isArray(block.rows)) {
    const columns = Array.isArray(block.columns) ? block.columns.map((c) => sanitizeText(c, ctx)) : [];
    const rows = block.rows.slice(0, 200).map((row) =>
      Array.isArray(row) ? row.map((cell) => sanitizeText(cell, ctx)) : [sanitizeText(row, ctx)]
    );
    return { type, columns, rows };
  }
  if (type === 'choice' || type === 'field') {
    return {
      type,
      label: block.label ? sanitizeText(block.label, ctx) : undefined,
      options: Array.isArray(block.options) ? block.options.map((o) => sanitizeValue(o, ctx)) : undefined,
    };
  }
  if (type === 'html') {
    return { type, text: '[HTML block omitted]' };
  }
  return sanitizeValue(block, ctx);
}

function sanitizeCard(card, ctx) {
  if (!card || typeof card !== 'object') return null;
  const blocks = Array.isArray(card.blocks)
    ? card.blocks.slice(0, 50).map((b) => summarizeCardBlock(b, ctx)).filter(Boolean)
    : undefined;
  return {
    id: typeof card.id === 'string' ? card.id : undefined,
    title: sanitizeText(card.title || '', ctx),
    blocks: blocks?.length ? blocks : undefined,
    response: card.response
      ? {
          actionId: typeof card.response.actionId === 'string' ? card.response.actionId : undefined,
          at: typeof card.response.at === 'string' ? card.response.at : undefined,
          values: card.response.values ? sanitizeValue(card.response.values, ctx) : undefined,
        }
      : undefined,
  };
}

function formatRoleLabel(role, from) {
  if (role === 'user') return 'User';
  if (role === 'assistant') return from ? `Assistant (${from})` : 'Assistant';
  if (role === 'agent') return from ? `Agent (${from})` : 'Agent';
  if (role === 'system') return from ? `System (${from})` : 'System';
  return String(role || 'Message');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function cardBlockToLine(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.text) return block.text;
  if (block.type === 'table') {
    const head = block.columns?.length ? block.columns.join(' | ') : '';
    const body = (block.rows || []).map((r) => r.join(' | ')).join('; ');
    return [head, body].filter(Boolean).join(' — ');
  }
  if (block.type === 'chart' && Array.isArray(block.points)) {
    const pts = block.points
      .map((p) => (p && typeof p === 'object' ? `${p.label ?? ''}: ${p.value ?? ''}` : String(p ?? '')))
      .filter(Boolean)
      .join(', ');
    return [block.label || block.title || 'Chart', pts].filter(Boolean).join(' — ');
  }
  if (block.label) return block.label;
  return JSON.stringify(block);
}

function formatCardResponseValues(values) {
  if (!values || typeof values !== 'object') return '';
  const entries = Object.entries(values).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v ?? '')}`);
  return entries.join(', ');
}

function renderMarkdown(payload) {
  const lines = [];
  lines.push('# Codexbot Conversation Export');
  lines.push('');
  lines.push(`- Exported at: ${payload.exportedAt}`);
  lines.push(`- Conversations: ${payload.stats.conversationCount}`);
  lines.push(`- Messages: ${payload.stats.messageCount}`);
  lines.push(`- Secrets redacted: ${payload.options.redactSecrets ? `Yes (${payload.stats.redactionsCount})` : 'No'}`);
  lines.push('');

  for (const conv of payload.conversations) {
    lines.push(`## ${conv.title}`);
    lines.push('');
    lines.push(`- Conversation ID: \`${conv.id}\``);
    lines.push(`- Type: ${conv.kind}`);
    lines.push(`- Messages: ${conv.messages.length}`);
    lines.push('');
    for (const msg of conv.messages) {
      const header = `### ${formatRoleLabel(msg.role, msg.from)}${msg.createdAt ? ` · ${msg.createdAt}` : ''}`;
      lines.push(header);
      lines.push('');
      if (msg.text) {
        lines.push(msg.text);
        lines.push('');
      }
      if (msg.attachments?.length) {
        lines.push('**Attachments:**');
        for (const att of msg.attachments) {
          const meta = [att.mime, formatBytes(att.size)].filter(Boolean).join(', ');
          lines.push(`- ${att.name}${meta ? ` (${meta})` : ''}`);
        }
        lines.push('');
      }
      if (msg.card) {
        lines.push(`**Card:** ${msg.card.title || 'Card'}`);
        for (const block of msg.card.blocks || []) {
          const line = cardBlockToLine(block);
          if (line) lines.push(`> ${line}`);
        }
        if (msg.card.response) {
          lines.push(`- Response action: ${msg.card.response.actionId || 'submitted'}`);
          const vals = formatCardResponseValues(msg.card.response.values);
          if (vals) lines.push(`- Response values: ${vals}`);
        }
        lines.push('');
      }
      if (msg.toolOutputs?.length) {
        lines.push('**Delegations / Tool outputs:**');
        for (const out of msg.toolOutputs) {
          lines.push(`- ${out.summary}`);
        }
        lines.push('');
      }
    }
  }
  return lines.join('\n');
}

function renderHtml(payload) {
  const sections = payload.conversations
    .map((conv) => {
      const items = conv.messages
        .map((msg) => {
          const roleLabel = escapeHtml(formatRoleLabel(msg.role, msg.from));
          const createdAt = msg.createdAt ? `<time>${escapeHtml(msg.createdAt)}</time>` : '';
          const body = msg.text ? `<pre class="msg-text">${escapeHtml(msg.text)}</pre>` : '';
          const atts = msg.attachments?.length
            ? `<div class="meta-block"><strong>Attachments</strong><ul>${msg.attachments
                .map((att) => {
                  const meta = [att.mime, formatBytes(att.size)].filter(Boolean).join(', ');
                  return `<li>${escapeHtml(att.name)}${meta ? ` <span class="muted">(${escapeHtml(meta)})</span>` : ''}</li>`;
                })
                .join('')}</ul></div>`
            : '';
          const cardBlocksHtml = msg.card?.blocks?.length
            ? `<ul>${msg.card.blocks.map((b) => `<li>${escapeHtml(cardBlockToLine(b))}</li>`).join('')}</ul>`
            : '';
          const responseVals = msg.card?.response?.values ? formatCardResponseValues(msg.card.response.values) : '';
          const card = msg.card
            ? `<div class="meta-block"><strong>Card:</strong> ${escapeHtml(msg.card.title || 'Card')}${cardBlocksHtml}${
                msg.card.response
                  ? `<p class="muted">Response: ${escapeHtml(msg.card.response.actionId || 'submitted')}${
                      responseVals ? ` (${escapeHtml(responseVals)})` : ''
                    }</p>`
                  : ''
              }</div>`
            : '';
          const tools = msg.toolOutputs?.length
            ? `<div class="meta-block"><strong>Delegations / Tool outputs</strong><ul>${msg.toolOutputs
                .map((out) => `<li>${escapeHtml(out.summary)}</li>`)
                .join('')}</ul></div>`
            : '';
          return `<article class="message role-${escapeHtml(msg.role || 'other')}"><header class="msg-head"><span class="role">${roleLabel}</span>${createdAt}</header>${body}${atts}${card}${tools}</article>`;
        })
        .join('\n');
      return `<section class="conversation"><h2>${escapeHtml(conv.title)}</h2><p class="conv-meta">${escapeHtml(
        conv.id
      )} · ${escapeHtml(conv.kind)} · ${conv.messages.length} messages</p>${items}</section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>Codexbot Conversation Export</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f5;--surface:#ffffff;--ink:#1b241f;--muted:#5c6b63;--border:#d7dfd9;--accent:#245c44}
@media (prefers-color-scheme:dark){:root{--bg:#121916;--surface:#1a2420;--ink:#e8efe9;--muted:#9eb0a5;--border:#2b3a33;--accent:#6cc49a}}
*{box-sizing:border-box}
body{margin:0;padding:24px;font:15px/1.6 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--ink)}
main{max-width:860px;margin:0 auto}
.export-header{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:20px;margin-bottom:24px}
.export-header h1{margin:0 0 8px;font-size:1.4rem}
.export-stats{margin:0;color:var(--muted);font-size:.92rem}
.conversation{margin-bottom:28px}
.conversation h2{margin:0 0 4px;font-size:1.2rem;color:var(--accent)}
.conv-meta{margin:0 0 14px;color:var(--muted);font-size:.85rem}
.message{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px 16px;margin-bottom:12px}
.msg-head{display:flex;justify-content:space-between;gap:12px;align-items:baseline;margin-bottom:8px;font-size:.85rem}
.role{font-weight:600}
time,.muted{color:var(--muted)}
.msg-text{margin:0;white-space:pre-wrap;word-break:break-word;font:inherit}
.meta-block{margin-top:10px;padding-top:10px;border-top:1px solid var(--border);font-size:.9rem}
.meta-block ul{margin:6px 0 0;padding-left:20px}
</style>
</head>
<body>
<main>
<header class="export-header">
<h1>Codexbot Conversation Export</h1>
<p class="export-stats">Exported at ${escapeHtml(payload.exportedAt)} · ${payload.stats.conversationCount} conversation(s) · ${payload.stats.messageCount} message(s) · Secrets redacted: ${payload.options.redactSecrets ? `Yes (${payload.stats.redactionsCount})` : 'No'}</p>
</header>
${sections}
</main>
</body>
</html>`;
}

function safeFileSlug(value) {
  return (
    String(value || 'codexbot-export')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'codexbot-export'
  );
}

export function buildConversationExport({
  state,
  agents = [],
  conversationIds,
  fromMessageId,
  toMessageId,
  format = 'markdown',
  includeAttachments = true,
  includeToolOutputs = true,
  redactSecrets = true,
  maxBytes = MAX_EXPORT_BYTES,
  now = new Date(),
}) {
  if (!SUPPORTED_EXPORT_FORMATS.has(format)) {
    throw Error('Formato de exportação inválido.');
  }
  const rawIds = Array.isArray(conversationIds)
    ? [...new Set(conversationIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];
  if (!rawIds.length) {
    throw Error('Selecione pelo menos uma conversa para exportar.');
  }
  if (rawIds.length > MAX_EXPORT_CONVERSATIONS) {
    throw Error(`Selecione no máximo ${MAX_EXPORT_CONVERSATIONS} conversas por exportação.`);
  }

  const a2aJobIds = new Set((state.jobs || []).filter((j) => j?.a2a).map((j) => j.id));
  const exchangesByJob = new Map();
  for (const ex of state.exchanges || []) {
    if (!ex || !ex.jobId || a2aJobIds.has(ex.jobId)) continue;
    const list = exchangesByJob.get(ex.jobId) || [];
    list.push(ex);
    exchangesByJob.set(ex.jobId, list);
  }

  const ctx = { redactSecrets: redactSecrets !== false, counter: { count: 0 } };
  const conversations = [];
  const attachedExchangeJobs = new Set();
  let totalMessages = 0;

  for (const id of rawIds) {
    const meta = resolveConversationMeta(id, {
      agents,
      channels: state.channels || [],
      messageThreads: state.messageThreads || [],
    });
    if (!meta) {
      throw Error('Conversa desconhecida.');
    }

    let list = (state.messages || []).filter(
      (m) => m && (m.conversationId || m.agentId) === id && !a2aJobIds.has(m.jobId) && !m.superseded
    );

    if (rawIds.length === 1 && (fromMessageId || toMessageId)) {
      let start = 0;
      let end = list.length - 1;
      if (fromMessageId) {
        start = list.findIndex((m) => m.id === fromMessageId);
        if (start < 0) throw Error('Intervalo de mensagens inválido.');
      }
      if (toMessageId) {
        end = list.findIndex((m) => m.id === toMessageId);
        if (end < 0) throw Error('Intervalo de mensagens inválido.');
      }
      if (start > end) {
        [start, end] = [end, start];
      }
      list = list.slice(start, end + 1);
    }

    const exportedMessages = [];
    for (const m of list) {
      if (!includeToolOutputs && isToolOrSystemMessage(m)) continue;

      const text = sanitizeText(m.text || '', ctx);
      const attachments =
        includeAttachments && Array.isArray(m.attachments) && m.attachments.length
          ? m.attachments.map((att) => sanitizeAttachment(att, ctx)).filter(Boolean)
          : undefined;
      const card = includeToolOutputs && m.card ? sanitizeCard(m.card, ctx) : undefined;
      let toolOutputs;
      if (includeToolOutputs && m.jobId && exchangesByJob.has(m.jobId) && !attachedExchangeJobs.has(m.jobId)) {
        attachedExchangeJobs.add(m.jobId);
        toolOutputs = exchangesByJob.get(m.jobId).map((ex) => ({
          from: sanitizeText(ex.from || '', ctx),
          to: sanitizeText(ex.to || '', ctx),
          summary: sanitizeText(
            `${ex.from || 'agent'} -> ${ex.to || 'agent'}: ${ex.text || ex.summary || ''}`.trim(),
            ctx
          ),
        }));
      }

      if (!text && !attachments?.length && !card && !toolOutputs?.length) continue;

      totalMessages += 1;
      if (totalMessages > MAX_EXPORT_MESSAGES) {
        throw Error(`A exportação excede o limite de ${MAX_EXPORT_MESSAGES} mensagens.`);
      }

      const item = {
        id: m.id,
        role: m.role || 'assistant',
        from: m.from ? sanitizeText(m.from, ctx) : undefined,
        createdAt: typeof m.createdAt === 'string' ? m.createdAt : undefined,
        text,
      };
      if (attachments?.length) item.attachments = attachments;
      if (card) item.card = card;
      if (toolOutputs?.length) item.toolOutputs = toolOutputs;

      exportedMessages.push(item);
    }

    conversations.push({
      id: meta.id,
      kind: meta.kind,
      title: sanitizeText(meta.title, ctx),
      messages: exportedMessages,
    });
  }

  const exportedAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const payload = {
    version: 1,
    exportedAt,
    options: {
      format,
      includeAttachments: Boolean(includeAttachments),
      includeToolOutputs: Boolean(includeToolOutputs),
      redactSecrets: ctx.redactSecrets,
    },
    stats: {
      conversationCount: conversations.length,
      messageCount: totalMessages,
      redactionsCount: ctx.counter.count,
    },
    conversations,
  };

  let content;
  let mime;
  let ext;
  if (format === 'json') {
    content = JSON.stringify(payload, null, 2);
    mime = 'application/json; charset=utf-8';
    ext = 'json';
  } else if (format === 'html') {
    content = renderHtml(payload);
    mime = 'text/html; charset=utf-8';
    ext = 'html';
  } else {
    content = renderMarkdown(payload);
    mime = 'text/markdown; charset=utf-8';
    ext = 'md';
  }

  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > maxBytes) {
    throw Error('O tamanho da exportação excede o limite permitido. Reduza o intervalo ou o número de conversas.');
  }

  const dateStamp = exportedAt.slice(0, 10);
  const baseName =
    conversations.length === 1 ? safeFileSlug(conversations[0].title) : `codexbot-${conversations.length}-conversas`;
  const filename = `${baseName}-${dateStamp}.${ext}`;

  return {
    ok: true,
    format,
    mime,
    filename,
    content,
    stats: {
      ...payload.stats,
      bytes,
      limitBytes: maxBytes,
    },
  };
}
