export const DEFAULT_HISTORY_PAGE_SIZE = 50;
export const MAX_HISTORY_PAGE_SIZE = 100;
export const DEFAULT_VISIBLE_MESSAGES = 60;

export function normalizeSearchText(value) {
 if (typeof value !== 'string') return '';
 return value
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/\s+/g, ' ')
  .trim();
}

export function matchesSearchQuery(text, query) {
 const needle = normalizeSearchText(query);
 if (!needle) return true;
 const haystack = normalizeSearchText(text);
 if (!haystack) return false;
 return haystack.includes(needle);
}

export function filterNavigationItems({ agents = [], channels = [], threads = [], query = '' } = {}) {
 const needle = normalizeSearchText(query);
 const agentNames = new Map(agents.map(a => [a.id, a.name || '']));
 const matchedAgents = needle
  ? agents.filter(a => matchesSearchQuery(a.name || '', needle))
  : [...agents];
 const matchedChannels = needle
  ? channels.filter(c => matchesSearchQuery(c.name || '', needle))
  : [...channels];
 const matchedThreads = needle
  ? threads.filter(thread =>
     matchesSearchQuery(thread.title || '', needle) ||
     matchesSearchQuery(agentNames.get(thread.agentId) || '', needle)
    )
  : [...threads];
 return {
  agents: matchedAgents,
  channels: matchedChannels,
  threads: matchedThreads,
  totalMatches: matchedAgents.length + matchedChannels.length + matchedThreads.length
 };
}

function messageSearchableText(message) {
 if (!message || typeof message !== 'object') return '';
 const parts = [message.text, message.from, message.card?.title];
 if (Array.isArray(message.attachments)) {
  for (const attachment of message.attachments) {
   if (attachment && typeof attachment.name === 'string') parts.push(attachment.name);
  }
 }
 return parts.filter(p => typeof p === 'string' && p.trim()).join(' ');
}

export function searchMessages(messages = [], query = '') {
 const normalizedQuery = normalizeSearchText(query);
 if (!normalizedQuery) {
  return { query: typeof query === 'string' ? query : '', normalizedQuery: '', matches: [] };
 }
 const matches = [];
 for (const message of messages) {
  if (!message?.id) continue;
  if (matchesSearchQuery(messageSearchableText(message), normalizedQuery)) {
   matches.push(message.id);
  }
 }
 return { query: typeof query === 'string' ? query : '', normalizedQuery, matches };
}

export function sliceVisibleMessages(messages = [], { limit = DEFAULT_VISIBLE_MESSAGES, focusedMessageId = null } = {}) {
 const totalCount = messages.length;
 const safeLimit = Math.max(1, Math.floor(Number(limit) || DEFAULT_VISIBLE_MESSAGES));
 if (totalCount <= safeLimit) {
  return { messages: [...messages], hiddenCount: 0, totalCount };
 }
 let start = totalCount - safeLimit;
 let end = totalCount;
 if (focusedMessageId) {
  const focusIndex = messages.findIndex(m => m?.id === focusedMessageId);
  if (focusIndex >= 0 && focusIndex < start) {
   const half = Math.floor(safeLimit / 2);
   start = Math.max(0, focusIndex - half);
   end = Math.min(totalCount, start + safeLimit);
  }
 }
 return {
  messages: messages.slice(start, end),
  hiddenCount: start,
  totalCount
 };
}

export function paginateMessages(list = [], { before = '', limit = DEFAULT_HISTORY_PAGE_SIZE, query = '' } = {}) {
 const parsedLimit = Number.parseInt(String(limit ?? DEFAULT_HISTORY_PAGE_SIZE), 10);
 const pageSize = Number.isFinite(parsedLimit)
  ? Math.min(MAX_HISTORY_PAGE_SIZE, Math.max(1, parsedLimit))
  : DEFAULT_HISTORY_PAGE_SIZE;
 let filtered = Array.isArray(list) ? list : [];
 const normalizedQuery = normalizeSearchText(query);
 if (normalizedQuery) {
  filtered = filtered.filter(m => matchesSearchQuery(messageSearchableText(m), normalizedQuery));
 }
 const totalMatches = filtered.length;
 if (before) {
  const cursorIndex = filtered.findIndex(m => m?.id === before);
  if (cursorIndex < 0) throw Error('Cursor inválido.');
  filtered = filtered.slice(0, cursorIndex);
 }
 return {
  messages: filtered.slice(-pageSize),
  hasMore: filtered.length > pageSize,
  totalMatches
 };
}

export function createDraftStore(storage, key = 'equipe-drafts') {
 let saved = {};
 try {
  const raw = storage?.getItem?.(key);
  const parsed = JSON.parse(raw || '{}');
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
   for (const [id, text] of Object.entries(parsed)) {
    if (typeof text === 'string' && text.length > 0) saved[id] = text;
   }
  }
 } catch {}

 function persist() {
  try {
   storage?.setItem?.(key, JSON.stringify(saved));
  } catch {}
 }

 return {
  get(id) {
   if (!id || !Object.hasOwn(saved, id)) return '';
   return saved[id];
  },
  set(id, text) {
   if (!id) return false;
   const value = typeof text === 'string' ? text : '';
   if (value.length > 0) {
    saved = { ...saved, [id]: value };
   } else if (Object.hasOwn(saved, id)) {
    const next = { ...saved };
    delete next[id];
    saved = next;
   }
   persist();
   return true;
  },
  clear(id) {
   return this.set(id, '');
  },
  switchConversation(fromId, toId, currentText) {
   if (fromId) this.set(fromId, currentText);
   return this.get(toId);
  },
  snapshot() {
   return { ...saved };
  }
 };
}

export function createHistoryRequestGuard() {
 let sequence = 0;
 const activeByConversation = new Map();

 return {
  begin(conversationId) {
   const token = ++sequence;
   if (conversationId) activeByConversation.set(conversationId, token);
   return token;
  },
  isCurrent(conversationId, token) {
   if (!conversationId) return false;
   return activeByConversation.get(conversationId) === token;
  },
  invalidate(conversationId) {
   if (conversationId) activeByConversation.set(conversationId, ++sequence);
  }
 };
}

export function createHistoryPaginationState(defaultVisibleLimit = DEFAULT_VISIBLE_MESSAGES) {
 const stateByConversation = new Map();

 function ensure(id) {
  if (!stateByConversation.has(id)) {
   stateByConversation.set(id, {
    loading: false,
    hasMore: true,
    visibleLimit: defaultVisibleLimit,
    error: ''
   });
  }
  return stateByConversation.get(id);
 }

 return {
  get(id) {
   if (!id) return { loading: false, hasMore: false, visibleLimit: defaultVisibleLimit, error: '' };
   return { ...ensure(id) };
  },
  startLoad(id) {
   const entry = ensure(id);
   if (entry.loading) return false;
   entry.loading = true;
   entry.error = '';
   return true;
  },
  finishLoad(id, { receivedCount = 0, hasMore = false } = {}) {
   const entry = ensure(id);
   entry.loading = false;
   entry.hasMore = Boolean(hasMore);
   entry.visibleLimit += Math.max(0, Number(receivedCount) || 0);
   entry.error = '';
   return { ...entry };
  },
  failLoad(id, error = '') {
   const entry = ensure(id);
   entry.loading = false;
   entry.error = typeof error === 'string' ? error : String(error?.message || '');
   return { ...entry };
  },
  expandVisible(id, step = DEFAULT_HISTORY_PAGE_SIZE) {
   const entry = ensure(id);
   entry.visibleLimit += Math.max(1, Number(step) || DEFAULT_HISTORY_PAGE_SIZE);
   return { ...entry };
  },
  reset(id) {
   if (id) stateByConversation.delete(id);
  }
 };
}
