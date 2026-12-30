export const PROMPT_STORAGE_KEY = 'codexbot-prompt-library';
export const PROMPT_SCHEMA_VERSION = 1;
export const MAX_PROMPTS = 200;
export const MAX_TITLE_LENGTH = 120;
export const MAX_CONTENT_LENGTH = 32000;
export const MAX_CATEGORY_LENGTH = 40;
export const MAX_TAGS = 10;
export const MAX_TAG_LENGTH = 32;
export const MAX_VARIABLE_NAME_LENGTH = 60;
export const MAX_IMPORT_BYTES = 512 * 1024;

const VARIABLE_PATTERN = /\{\{\s*([a-zA-Z0-9_.\- ]{1,60}?)\s*\}\}/g;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SECRET_PATTERNS = [
  { reason: 'private-key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { reason: 'api-key', regex: /\b(?:sk-proj-|sk-ant-|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/ },
  { reason: 'bearer-token', regex: /\bBearer\s+(?!\{\{)[A-Za-z0-9._~+/-]{20,}=*/i },
  { reason: 'credential-assignment', regex: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|private[_-]?key|client[_-]?secret)\s*[:=]\s*["']?(?!\{\{)[^\s"']{12,}/i },
];

export function detectSecretLikeContent(text) {
  const source = typeof text === 'string' ? text : '';
  for (const { reason, regex } of SECRET_PATTERNS) {
    if (regex.test(source)) {
      return { detected: true, reason };
    }
  }
  return { detected: false, reason: null };
}

export function extractVariables(content) {
  const source = typeof content === 'string' ? content : '';
  const seen = new Set();
  const names = [];
  for (const match of source.matchAll(VARIABLE_PATTERN)) {
    const name = match[1].trim();
    if (!name || name.length > MAX_VARIABLE_NAME_LENGTH || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function fillVariables(content, values = {}) {
  const source = typeof content === 'string' ? content : '';
  const map = values && typeof values === 'object' ? values : {};
  return source.replace(VARIABLE_PATTERN, (match, rawName) => {
    const name = rawName.trim();
    if (!name || !Object.hasOwn(map, name)) return match;
    return String(map[name] ?? '');
  });
}

export function insertPromptText(currentText, promptText, selectionStart, selectionEnd) {
  const base = typeof currentText === 'string' ? currentText : '';
  const insert = typeof promptText === 'string' ? promptText : '';
  if (!base.trim()) {
    const clamped = insert.slice(0, MAX_CONTENT_LENGTH);
    return { value: clamped, cursor: clamped.length, truncated: insert.length > MAX_CONTENT_LENGTH };
  }
  const hasRange = Number.isInteger(selectionStart) && Number.isInteger(selectionEnd)
    && selectionStart >= 0 && selectionEnd >= selectionStart && selectionEnd <= base.length;
  const start = hasRange ? selectionStart : base.length;
  const end = hasRange ? selectionEnd : base.length;
  const before = base.slice(0, start);
  const after = base.slice(end);
  const needsLeadingSpace = before.length > 0 && !/\s$/.test(before) && insert.length > 0 && !/^\s/.test(insert);
  const needsTrailingSpace = after.length > 0 && !/^\s/.test(after) && insert.length > 0 && !/\s$/.test(insert);
  const piece = (needsLeadingSpace ? '\n' : '') + insert + (needsTrailingSpace ? '\n' : '');
  const combined = before + piece + after;
  const truncated = combined.length > MAX_CONTENT_LENGTH;
  const value = truncated ? combined.slice(0, MAX_CONTENT_LENGTH) : combined;
  const cursor = Math.min(before.length + piece.length, value.length);
  return { value, cursor, truncated };
}

function hasForbiddenKeys(value, depth = 0) {
  if (depth > 8 || !value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some(item => hasForbiddenKeys(item, depth + 1));
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys(value[key], depth + 1)) return true;
  }
  return false;
}

function normalizeTags(rawTags) {
  const list = Array.isArray(rawTags)
    ? rawTags
    : typeof rawTags === 'string'
      ? rawTags.split(',')
      : [];
  const seen = new Set();
  const tags = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, MAX_TAG_LENGTH);
    if (!cleaned) continue;
    const key = cleaned.toLocaleLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(cleaned);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

function defaultId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return 'prompt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

export function normalizePrompt(raw, { now = new Date().toISOString(), idFactory = defaultId, existing = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Formato de prompt inválido.');
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title) throw new Error('Informe um título para o prompt.');
  if (title.length > MAX_TITLE_LENGTH) {
    throw new Error('O título do prompt excede o limite de caracteres.');
  }

  const content = typeof raw.content === 'string' ? raw.content.trim() : '';
  if (!content) throw new Error('Informe o conteúdo do prompt.');
  if (content.length > MAX_CONTENT_LENGTH) {
    throw new Error('O conteúdo do prompt excede o limite de caracteres.');
  }

  const secretCheck = detectSecretLikeContent(title + '\n' + content);
  if (secretCheck.detected) {
    throw new Error('Este prompt parece conter um segredo ou credencial. Remova o valor sensível e use {{var}}.');
  }

  const category = typeof raw.category === 'string' ? raw.category.trim().slice(0, MAX_CATEGORY_LENGTH) : '';
  const tags = normalizeTags(raw.tags);
  const favorite = Boolean(raw.favorite);
  const id = typeof raw.id === 'string' && raw.id.trim() && raw.id.trim().length <= 120
    ? raw.id.trim()
    : (existing?.id || idFactory());
  const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
    ? raw.createdAt
    : (existing?.createdAt || now);
  const updatedAt = typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
    ? raw.updatedAt
    : now;

  return {
    id,
    title,
    content,
    category,
    tags,
    favorite,
    createdAt,
    updatedAt,
  };
}

function sortPrompts(items) {
  return [...items].sort((a, b) => {
    if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
    const timeDiff = Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
    if (timeDiff !== 0) return timeDiff;
    return a.title.localeCompare(b.title);
  });
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

export function createPromptStore(storage, { key = PROMPT_STORAGE_KEY, now = () => new Date().toISOString(), idFactory = defaultId } = {}) {
  function readAll() {
    if (!storage) return [];
    try {
      const raw = storage.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.prompts) ? parsed.prompts : [];
      const valid = [];
      const seenIds = new Set();
      for (const item of list) {
        if (valid.length >= MAX_PROMPTS) break;
        try {
          const normalized = normalizePrompt(item, { now: now(), idFactory });
          if (seenIds.has(normalized.id)) continue;
          seenIds.add(normalized.id);
          valid.push(normalized);
        } catch {
          // Ignore corrupted entries in storage
        }
      }
      return valid;
    } catch {
      return [];
    }
  }

  function writeAll(items) {
    if (!storage) return;
    const payload = JSON.stringify({
      version: PROMPT_SCHEMA_VERSION,
      prompts: items,
    });
    try {
      storage.setItem(key, payload);
    } catch {
      throw new Error('Não foi possível salvar os prompts neste navegador.');
    }
  }

  function list({ query = '', favoritesOnly = false, category = '' } = {}) {
    const q = String(query || '').trim().toLocaleLowerCase();
    const cat = String(category || '').trim().toLocaleLowerCase();
    const items = readAll().filter(item => {
      if (favoritesOnly && !item.favorite) return false;
      if (cat && item.category.toLocaleLowerCase() !== cat) return false;
      if (!q) return true;
      const haystack = [item.title, item.content, item.category, ...(item.tags || [])]
        .join('\n')
        .toLocaleLowerCase();
      return haystack.includes(q);
    });
    return sortPrompts(items);
  }

  function get(id) {
    return readAll().find(item => item.id === id) || null;
  }

  function create(input) {
    const items = readAll();
    if (items.length >= MAX_PROMPTS) {
      throw new Error('Limite máximo de prompts atingido.');
    }
    const timestamp = now();
    const prompt = normalizePrompt({ ...input, id: undefined, createdAt: timestamp, updatedAt: timestamp }, { now: timestamp, idFactory });
    items.push(prompt);
    writeAll(items);
    return prompt;
  }

  function update(id, patch) {
    const items = readAll();
    const index = items.findIndex(item => item.id === id);
    if (index === -1) throw new Error('Prompt não encontrado.');
    const existing = items[index];
    const timestamp = now();
    const updated = normalizePrompt(
      { ...existing, ...patch, id: existing.id, createdAt: existing.createdAt, updatedAt: timestamp },
      { now: timestamp, idFactory, existing },
    );
    items[index] = updated;
    writeAll(items);
    return updated;
  }

  function toggleFavorite(id) {
    const existing = get(id);
    if (!existing) throw new Error('Prompt não encontrado.');
    return update(id, { favorite: !existing.favorite });
  }

  function remove(id) {
    const items = readAll();
    const next = items.filter(item => item.id !== id);
    if (next.length === items.length) return false;
    writeAll(next);
    return true;
  }

  function exportJson() {
    return JSON.stringify({
      version: PROMPT_SCHEMA_VERSION,
      exportedAt: now(),
      prompts: sortPrompts(readAll()),
    }, null, 2);
  }

  function importJson(jsonText) {
    if (typeof jsonText !== 'string' || !jsonText.trim()) {
      throw new Error('Arquivo JSON vazio ou inválido.');
    }
    if (byteLength(jsonText) > MAX_IMPORT_BYTES) {
      throw new Error('O arquivo JSON excede o limite de 512 KB.');
    }
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw new Error('Arquivo JSON malformado.');
    }
    if (hasForbiddenKeys(parsed)) {
      throw new Error('Arquivo JSON inválido.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('O JSON deve conter um objeto com a lista de prompts.');
    }
    if (parsed.version !== undefined && parsed.version !== PROMPT_SCHEMA_VERSION) {
      throw new Error('Versão de exportação não suportada.');
    }
    if (!Array.isArray(parsed.prompts)) {
      throw new Error('O JSON deve conter um campo "prompts" em formato de lista.');
    }
    if (parsed.prompts.length > MAX_PROMPTS) {
      throw new Error('O arquivo excede o limite máximo de prompts permitidos.');
    }

    const current = readAll();
    const byId = new Map(current.map(item => [item.id, item]));
    const bySignature = new Set(current.map(item => item.title.toLocaleLowerCase() + '\0' + item.content));

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const timestamp = now();

    for (const raw of parsed.prompts) {
      const normalized = normalizePrompt(raw, { now: timestamp, idFactory });
      const existing = byId.get(normalized.id);
      if (existing) {
        if (
          existing.title === normalized.title &&
          existing.content === normalized.content &&
          existing.category === normalized.category &&
          existing.favorite === normalized.favorite &&
          JSON.stringify(existing.tags) === JSON.stringify(normalized.tags)
        ) {
          skipped++;
          continue;
        }
        byId.set(normalized.id, { ...normalized, createdAt: existing.createdAt, updatedAt: timestamp });
        updated++;
        continue;
      }

      const signature = normalized.title.toLocaleLowerCase() + '\0' + normalized.content;
      if (bySignature.has(signature)) {
        skipped++;
        continue;
      }
      if (byId.size >= MAX_PROMPTS) {
        throw new Error('Importação excede o limite máximo de prompts.');
      }
      byId.set(normalized.id, normalized);
      bySignature.add(signature);
      imported++;
    }

    const next = [...byId.values()];
    writeAll(next);
    return { imported, updated, skipped, total: next.length };
  }

  return {
    list,
    get,
    create,
    update,
    toggleFavorite,
    remove,
    exportJson,
    importJson,
  };
}
