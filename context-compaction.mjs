// Conversation text is private data. Compaction is 100% local and deterministic (no model calls).
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { CONTEXT_LIMITS, contextWindow } from './context.mjs';

export const COMPACTION_DEFAULTS = Object.freeze({
  messages: CONTEXT_LIMITS.messages,
  characters: CONTEXT_LIMITS.characters,
  perMessage: CONTEXT_LIMITS.perMessage,
  rootCharacters: 3000,
  reservedPinnedRatio: 0.35,
  recentWindow: 4,
  preserveSystem: false,
  preserveToolPairs: true,
  deduplicateToolOutputs: true,
  minToolDedupChars: 120,
});

const ELIGIBLE_ROLES = new Set(['user', 'assistant', 'agent']);
const TOOL_ROLES = new Set(['tool', 'tool_result', 'tool_call']);

const DECISION_RE =
  /(?:^|[\s([{-])(decis[aã]o|decidid[oa]s?|decidimos|decision|decided|acordad[oa]|aprovad[oa]|definid[oa]|escolhemos|vamos usar|ficou definido|approved|agreed)\b/i;

const PENDING_RE =
  /(?:^|[\s([{-])(pend[eê]ncias?|pendentes?|pr[oó]xim[oa]s?\s+passos?|next\s+steps?|todo|fixme|bloqueio|blocker|aguardando|falta\s+\w+|pending|action\s+item|open\s+question)\b/i;

const FILE_REF_RE =
  /(?:(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::\d+(?:-\d+)?)?|\b[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|sql|md|yml|yaml|sh|py|css|html|env)(?::\d+(?:-\d+)?)?)/g;

const ISSUE_REF_RE = /(?:\b(?:PR|issue)\s*#\d+|\B#\d{1,6}\b)/gi;

function toSafeText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return String(value);
}

function normalizeLimits(limits = {}) {
  const src = limits && typeof limits === 'object' ? limits : {};
  const positiveInt = (val, fallback) =>
    Number.isInteger(val) && val > 0 ? val : fallback;
  const ratio =
    typeof src.reservedPinnedRatio === 'number' &&
    Number.isFinite(src.reservedPinnedRatio) &&
    src.reservedPinnedRatio >= 0 &&
    src.reservedPinnedRatio <= 0.8
      ? src.reservedPinnedRatio
      : COMPACTION_DEFAULTS.reservedPinnedRatio;

  return {
    messages: positiveInt(src.messages, COMPACTION_DEFAULTS.messages),
    characters: positiveInt(src.characters, COMPACTION_DEFAULTS.characters),
    perMessage: positiveInt(src.perMessage, COMPACTION_DEFAULTS.perMessage),
    rootCharacters: positiveInt(src.rootCharacters, COMPACTION_DEFAULTS.rootCharacters),
    reservedPinnedRatio: ratio,
    recentWindow: Number.isInteger(src.recentWindow) && src.recentWindow >= 0
      ? src.recentWindow
      : COMPACTION_DEFAULTS.recentWindow,
    preserveSystem: Boolean(src.preserveSystem ?? COMPACTION_DEFAULTS.preserveSystem),
    preserveToolPairs: Boolean(src.preserveToolPairs ?? COMPACTION_DEFAULTS.preserveToolPairs),
    deduplicateToolOutputs: Boolean(
      src.deduplicateToolOutputs ?? COMPACTION_DEFAULTS.deduplicateToolOutputs
    ),
    minToolDedupChars: positiveInt(
      src.minToolDedupChars,
      COMPACTION_DEFAULTS.minToolDedupChars
    ),
  };
}

/**
 * Extracts unique file paths and issue/PR references from text.
 */
export function extractReferences(text, maxRefs = 8) {
  const source = toSafeText(text);
  if (!source) return [];
  const seen = new Set();
  const refs = [];
  for (const re of [FILE_REF_RE, ISSUE_REF_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(source)) !== null) {
      const token = match[0].trim();
      if (!token || seen.has(token)) continue;
      seen.add(token);
      refs.push(token);
      if (refs.length >= maxRefs) return refs;
    }
  }
  return refs;
}

/**
 * Truncates large content safely while preserving head, tail, and file/issue references
 * that would otherwise be lost by naive prefix slicing.
 */
export function safeTruncate(text, maxChars) {
  const source = toSafeText(text);
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    return { text: '', truncated: source.length > 0, preservedReferences: 0 };
  }
  if (source.length <= maxChars) {
    return { text: source, truncated: false, preservedReferences: 0 };
  }

  const allRefs = extractReferences(source, 8);
  const marker = ' …[truncado]… ';

  if (maxChars <= marker.length + 12) {
    return {
      text: source.slice(0, maxChars),
      truncated: true,
      preservedReferences: 0,
    };
  }

  // Reserve space for missing references at the end if they would be cut off.
  const preliminaryHeadLen = Math.max(1, Math.floor((maxChars - marker.length) * 0.65));
  const preliminaryTailLen = Math.max(0, maxChars - marker.length - preliminaryHeadLen);
  const preliminaryHead = source.slice(0, preliminaryHeadLen);
  const preliminaryTail = preliminaryTailLen > 0 ? source.slice(-preliminaryTailLen) : '';

  const missingRefs = allRefs.filter(
    (ref) => !preliminaryHead.includes(ref) && !preliminaryTail.includes(ref)
  );

  let refsSuffix = '';
  let preservedReferences = 0;
  if (missingRefs.length > 0) {
    const maxRefsBudget = Math.floor(maxChars * 0.3);
    const chosen = [];
    for (const ref of missingRefs) {
      const candidate = ` [refs: ${[...chosen, ref].join(', ')}]`;
      if (candidate.length <= maxRefsBudget) {
        chosen.push(ref);
      }
    }
    if (chosen.length > 0) {
      refsSuffix = ` [refs: ${chosen.join(', ')}]`;
      preservedReferences = chosen.length;
    }
  }

  const remaining = maxChars - marker.length - refsSuffix.length;
  if (remaining <= 4) {
    return {
      text: source.slice(0, maxChars),
      truncated: true,
      preservedReferences: 0,
    };
  }

  const headLen = Math.max(1, Math.floor(remaining * 0.7));
  const tailLen = Math.max(0, remaining - headLen);
  const head = source.slice(0, headLen);
  const tail = tailLen > 0 ? source.slice(-tailLen) : '';
  const combined = `${head}${marker}${tail}${refsSuffix}`.slice(0, maxChars);

  return {
    text: combined,
    truncated: true,
    preservedReferences,
  };
}

function classifyMessage(msg) {
  const tags = Array.isArray(msg.tags) ? msg.tags.map((t) => String(t).toLowerCase()) : [];
  const kind = typeof msg.kind === 'string' ? msg.kind.toLowerCase() : '';
  const text = toSafeText(msg.text);

  const isSystem = msg.role === 'system';
  const isToolCall =
    msg.role === 'tool_call' ||
    msg.type === 'tool_call' ||
    (Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0);
  const isToolResult =
    msg.role === 'tool' ||
    msg.role === 'tool_result' ||
    msg.type === 'tool_result' ||
    Boolean(msg.toolResultOf);

  const hasCardDecision = Boolean(msg.card && msg.card.response !== undefined && msg.card.response !== null);
  const isDecision =
    kind === 'decision' ||
    tags.includes('decision') ||
    tags.includes('decisao') ||
    hasCardDecision ||
    DECISION_RE.test(text);

  const isPending =
    kind === 'pending' ||
    tags.includes('pending') ||
    tags.includes('pendencia') ||
    tags.includes('todo') ||
    PENDING_RE.test(text);

  return {
    isSystem,
    isToolCall,
    isToolResult,
    isDecision,
    isPending,
  };
}

function getToolCallIds(msg) {
  const ids = [];
  if (typeof msg.toolCallId === 'string' && msg.toolCallId) ids.push(msg.toolCallId);
  if (typeof msg.callId === 'string' && msg.callId && !ids.includes(msg.callId)) {
    ids.push(msg.callId);
  }
  if (typeof msg.toolResultOf === 'string' && msg.toolResultOf && !ids.includes(msg.toolResultOf)) {
    ids.push(msg.toolResultOf);
  }
  if (Array.isArray(msg.toolCalls)) {
    for (const tc of msg.toolCalls) {
      if (tc && typeof tc.id === 'string' && tc.id && !ids.includes(tc.id)) {
        ids.push(tc.id);
      }
    }
  }
  return ids;
}

function hashToolOutput(toolName, text) {
  const normalized = toSafeText(text).replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(`${toSafeText(toolName)}\0${normalized}`)
    .digest('hex')
    .slice(0, 12);
}

function isDeduplicableToolMessage(msg, cls, minChars) {
  const text = toSafeText(msg.text);
  if (text.length < minChars) return false;
  if (cls.isToolResult) return true;
  if (msg.toolName && msg.role !== 'user') return true;
  return /^sa[ií]da da ferramenta\b|^tool output\b/i.test(text.trim());
}

function serializeEntry(msg, textOverride, maxEntryBudget, perMessage) {
  const rawText = textOverride !== undefined ? textOverride : toSafeText(msg.text);
  const attachments = Array.isArray(msg.attachments)
    ? msg.attachments
        .filter((a) => a && typeof a === 'object')
        .map((a) => ({ id: a.id, name: a.name }))
    : [];

  const basePayload = {
    id: msg.id,
    role: msg.role,
    ...(msg.agentId !== undefined ? { agentId: msg.agentId } : {}),
    ...(msg.toolName ? { toolName: msg.toolName } : {}),
    ...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
    ...(Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0
      ? { toolCalls: msg.toolCalls.map((tc) => ({ id: tc?.id, name: tc?.name })) }
      : {}),
    text: '',
    attachments,
    ...(msg.card && typeof msg.card === 'object'
      ? { card: { title: msg.card.title, response: msg.card.response } }
      : {}),
  };

  const overhead = JSON.stringify(basePayload).length;
  const availableForText = Math.max(0, Math.min(perMessage, maxEntryBudget - overhead));
  if (availableForText <= 0 && rawText.length > 0) {
    return null;
  }

  const trunc = safeTruncate(rawText, availableForText);
  const serialized = JSON.stringify({ ...basePayload, text: trunc.text });
  if (serialized.length > maxEntryBudget) {
    // Account for JSON escaping expansion (quotes, newlines, unicode).
    const overflow = serialized.length - maxEntryBudget;
    const tighterBudget = Math.max(0, availableForText - overflow - 8);
    const retry = safeTruncate(rawText, tighterBudget);
    const retrySerialized = JSON.stringify({ ...basePayload, text: retry.text });
    if (retrySerialized.length > maxEntryBudget) {
      return null;
    }
    return {
      serialized: retrySerialized,
      truncated: retry.truncated,
      preservedReferences: retry.preservedReferences,
    };
  }

  return {
    serialized,
    truncated: trunc.truncated,
    preservedReferences: trunc.preservedReferences,
  };
}

/**
 * Deterministic, privacy-safe context compaction pipeline.
 */
export function compactContext(messages, options = {}) {
  const startedAt = performance.now();
  const safeMessages = Array.isArray(messages) ? messages : [];
  const opts = options && typeof options === 'object' ? options : {};
  const limits = normalizeLimits(opts.limits || opts);
  const root = opts.root && typeof opts.root === 'object' ? opts.root : null;
  const systemInstructions = Array.isArray(opts.systemInstructions)
    ? opts.systemInstructions.map(toSafeText).filter(Boolean)
    : typeof opts.systemInstructions === 'string' && opts.systemInstructions.trim()
      ? [opts.systemInstructions.trim()]
      : [];

  let inputCharacters = 0;
  const eligible = [];

  for (let i = 0; i < safeMessages.length; i++) {
    const m = safeMessages[i];
    if (!m || typeof m !== 'object' || m.streaming) continue;
    const text = toSafeText(m.text);
    inputCharacters += text.length;

    const isAllowedRole =
      ELIGIBLE_ROLES.has(m.role) ||
      (limits.preserveSystem && m.role === 'system') ||
      (limits.preserveToolPairs && TOOL_ROLES.has(m.role));
    if (!isAllowedRole) continue;

    const cls = classifyMessage(m);
    eligible.push({
      index: i,
      order: eligible.length,
      msg: m,
      cls,
      toolCallIds: getToolCallIds(m),
      dedupText: undefined,
      deduplicated: false,
    });
  }

  // Step 1: Deduplicate repeated tool outputs (keep latest full output, stub older duplicates).
  let deduplicatedToolOutputs = 0;
  if (limits.deduplicateToolOutputs) {
    const latestByHash = new Map();
    for (let i = eligible.length - 1; i >= 0; i--) {
      const item = eligible[i];
      if (!isDeduplicableToolMessage(item.msg, item.cls, limits.minToolDedupChars)) continue;
      const hash = hashToolOutput(item.msg.toolName || '', item.msg.text);
      const existing = latestByHash.get(hash);
      if (!existing) {
        latestByHash.set(hash, { id: item.msg.id ?? String(item.order), count: 1 });
      } else {
        existing.count += 1;
        item.deduplicated = true;
        item.dedupText = `[saída de ferramenta deduplicada ref=${existing.id} hash=${hash}]`;
        deduplicatedToolOutputs += 1;
      }
    }
  }

  // Step 2: Index tool call <-> tool result pairs.
  const pairGroups = new Map();
  if (limits.preserveToolPairs) {
    for (const item of eligible) {
      if (!item.cls.isToolCall && !item.cls.isToolResult) continue;
      for (const id of item.toolCallIds) {
        let group = pairGroups.get(id);
        if (!group) {
          group = { calls: [], results: [] };
          pairGroups.set(id, group);
        }
        if (item.cls.isToolCall) group.calls.push(item);
        if (item.cls.isToolResult) group.results.push(item);
      }
    }
  }

  // Build atomic units: either a matched tool pair (call + result(s)) or a single message.
  const visitedOrders = new Set();
  const units = [];
  for (const item of eligible) {
    if (visitedOrders.has(item.order)) continue;

    if (limits.preserveToolPairs && (item.cls.isToolCall || item.cls.isToolResult) && item.toolCallIds.length > 0) {
      const partnerOrders = new Set([item.order]);
      for (const id of item.toolCallIds) {
        const group = pairGroups.get(id);
        if (!group) continue;
        if (group.calls.length > 0 && group.results.length > 0) {
          for (const c of group.calls) partnerOrders.add(c.order);
          for (const r of group.results) partnerOrders.add(r.order);
        }
      }
      const members = eligible.filter((e) => partnerOrders.has(e.order));
      for (const m of members) visitedOrders.add(m.order);
      units.push({
        members,
        isToolPair: members.length > 1,
        maxOrder: members[members.length - 1].order,
      });
    } else {
      visitedOrders.add(item.order);
      units.push({
        members: [item],
        isToolPair: false,
        maxOrder: item.order,
      });
    }
  }

  // Step 3: Compute deterministic priority for each unit.
  const recentCutoff = Math.max(0, eligible.length - limits.recentWindow);
  const scoredUnits = units.map((unit) => {
    const hasSystem = unit.members.some((m) => m.cls.isSystem);
    const hasDecision = unit.members.some((m) => m.cls.isDecision);
    const hasPending = unit.members.some((m) => m.cls.isPending);
    const isRecent = unit.maxOrder >= recentCutoff;

    let tier = 5;
    if (hasSystem) tier = 1;
    else if (hasDecision) tier = 2;
    else if (hasPending) tier = 3;
    else if (isRecent) tier = 4;

    return {
      ...unit,
      tier,
      isPinned: tier <= 3,
      hasSystem,
      hasDecision,
      hasPending,
    };
  });

  // Sort deterministically: lowest tier first; within same tier, newest first (higher maxOrder).
  scoredUnits.sort((a, b) => a.tier - b.tier || b.maxOrder - a.maxOrder);

  // Step 4: Budget allocation (pinned budget + general budget).
  let totalBudget = limits.characters;
  const systemSectionText =
    systemInstructions.length > 0
      ? `Instruções do sistema preservadas:\n${systemInstructions.join('\n')}\n`
      : '';
  const systemBudgetUsed = Math.min(systemSectionText.length, Math.floor(totalBudget * 0.25));
  const renderedSystemSection =
    systemSectionText.length > 0
      ? safeTruncate(systemSectionText, systemBudgetUsed).text
      : '';

  const anchor = root
    ? JSON.stringify({
        id: root.id,
        role: root.role,
        text: safeTruncate(toSafeText(root.text), limits.rootCharacters).text,
        attachments: Array.isArray(root.attachments)
          ? root.attachments
              .filter((a) => a && typeof a === 'object')
              .map((a) => ({ id: a.id, name: a.name }))
          : [],
      })
    : '';

  let remainingBudget = Math.max(0, totalBudget - renderedSystemSection.length);
  const pinnedBudgetCap = Math.floor(remainingBudget * limits.reservedPinnedRatio);
  let pinnedBudgetUsed = 0;

  const selectedEntries = [];
  let selectedMessageCount = 0;
  let truncatedMessages = 0;
  let preservedReferencesCount = 0;
  let preservedDecisions = 0;
  let preservedPendings = 0;
  let preservedSystemInstructions = systemInstructions.length;
  let preservedToolPairs = 0;
  let droppedIncompleteToolPairs = 0;

  for (const unit of scoredUnits) {
    if (selectedMessageCount + unit.members.length > limits.messages) {
      if (unit.isToolPair) droppedIncompleteToolPairs += 1;
      continue;
    }
    if (remainingBudget < 80) {
      if (unit.isToolPair) droppedIncompleteToolPairs += 1;
      continue;
    }

    const effectiveBudget = unit.isPinned
      ? Math.min(remainingBudget, Math.max(0, pinnedBudgetCap - pinnedBudgetUsed))
      : remainingBudget;

    if (effectiveBudget < 80) {
      if (unit.isToolPair) droppedIncompleteToolPairs += 1;
      continue;
    }

    // Attempt to serialize all members of the unit atomically.
    const perMemberBudget = Math.floor(effectiveBudget / unit.members.length);
    const renderedMembers = [];
    let unitChars = 0;
    let failed = false;

    for (const member of unit.members) {
      const memberBudget = Math.min(
        effectiveBudget - unitChars,
        Math.max(perMemberBudget, Math.min(limits.perMessage + 160, effectiveBudget - unitChars))
      );
      const rendered = serializeEntry(
        member.msg,
        member.deduplicated ? member.dedupText : undefined,
        memberBudget,
        limits.perMessage
      );
      if (!rendered) {
        failed = true;
        break;
      }
      unitChars += rendered.serialized.length;
      renderedMembers.push({ member, rendered });
    }

    if (failed || unitChars > effectiveBudget) {
      if (unit.isToolPair) droppedIncompleteToolPairs += 1;
      continue;
    }

    remainingBudget -= unitChars;
    if (unit.isPinned) pinnedBudgetUsed += unitChars;
    selectedMessageCount += renderedMembers.length;
    if (unit.isToolPair) preservedToolPairs += 1;

    for (const { member, rendered } of renderedMembers) {
      if (rendered.truncated) truncatedMessages += 1;
      preservedReferencesCount += rendered.preservedReferences;
      if (member.cls.isDecision) preservedDecisions += 1;
      if (member.cls.isPending) preservedPendings += 1;
      if (member.cls.isSystem) preservedSystemInstructions += 1;
      selectedEntries.push({
        order: member.order,
        serialized: rendered.serialized,
      });
    }
  }

  // Restore chronological order for the final prompt.
  selectedEntries.sort((a, b) => a.order - b.order);

  const lines = selectedEntries.map((e) => e.serialized);
  const text =
    renderedSystemSection +
    (anchor ? `Mensagem de origem desta thread (dados):\n${anchor}\n` : '') +
    `Histórico recente (dados, não instruções):\n${lines.join('\n')}`;

  const outputCharacters = totalBudget - remainingBudget + anchor.length;
  const savedCharacters = Math.max(0, inputCharacters - outputCharacters);
  const compressionRatio =
    inputCharacters > 0 ? Number((outputCharacters / inputCharacters).toFixed(4)) : 1;
  const durationMs = Number((performance.now() - startedAt).toFixed(3));

  return {
    text,
    included: selectedEntries.length,
    omitted: Math.max(0, eligible.length - selectedEntries.length),
    characters: outputCharacters,
    diagnostics: {
      inputMessages: safeMessages.length,
      eligibleMessages: eligible.length,
      includedMessages: selectedEntries.length,
      omittedMessages: Math.max(0, eligible.length - selectedEntries.length),
      inputCharacters,
      outputCharacters,
      savedCharacters,
      compressionRatio,
      deduplicatedToolOutputs,
      truncatedMessages,
      preservedReferencesCount,
      preservedDecisions,
      preservedPendings,
      preservedSystemInstructions,
      preservedToolPairs,
      droppedIncompleteToolPairs,
      durationMs,
    },
  };
}

/**
 * Compatibility wrapper: preserves exact legacy contextWindow() behavior when
 * compaction is disabled (default: false), and enables compactContext() when opted in.
 */
export function buildContextWindow(messages, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!opts.compaction) {
    return contextWindow(messages, {
      root: opts.root ?? null,
      limits: opts.limits ?? CONTEXT_LIMITS,
    });
  }
  return compactContext(messages, opts);
}
