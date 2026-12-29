export function normalizeSearchText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCategory(value, { native = false } = {}) {
  if (native) return 'Nativa';
  if (typeof value !== 'string') return 'Geral';
  const cleaned = value.replace(/\s+/g, ' ').trim().slice(0, 40);
  return cleaned || 'Geral';
}

export function normalizeSkillContent(instructions) {
  if (typeof instructions !== 'string') return '';
  return instructions
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function fnv1a32(text, seed) {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function computeContentHash(instructions) {
  const normalized = normalizeSkillContent(instructions);
  if (!normalized) return null;
  return fnv1a32(normalized, 0x811c9dc5) + fnv1a32(normalized, 0x9e3779b1);
}

export function findDuplicateGroups(skills = []) {
  const buckets = new Map();
  for (const skill of skills) {
    if (!skill || skill.native || typeof skill.contentHash !== 'string' || !skill.contentHash) continue;
    const list = buckets.get(skill.contentHash) || [];
    list.push(skill);
    buckets.set(skill.contentHash, list);
  }
  const groups = [];
  const bySkillId = new Map();
  for (const [hash, list] of buckets.entries()) {
    if (list.length < 2) continue;
    groups.push({
      hash,
      skillIds: list.map(s => s.id),
      skills: list.map(s => ({ id: s.id, name: s.name })),
    });
    for (const item of list) {
      const peers = list.filter(other => other.id !== item.id);
      bySkillId.set(item.id, {
        hash,
        peerIds: peers.map(p => p.id),
        peerNames: peers.map(p => p.name),
      });
    }
  }
  return { groups, bySkillId };
}

export function summarizeCategories(skills = []) {
  const buckets = new Map();
  for (const skill of skills) {
    if (!skill) continue;
    const cat = normalizeCategory(skill.category, { native: skill.native === true });
    const key = normalizeSearchText(cat);
    const entry = buckets.get(key);
    if (entry) entry.count += 1;
    else buckets.set(key, { category: cat, count: 1 });
  }
  return [...buckets.values()].sort((a, b) => a.category.localeCompare(b.category, 'pt-BR'));
}

export function filterSkills(skills = [], options = {}) {
  const {
    query = '',
    category = 'all',
    scope = 'all',
    agentSkillIds = [],
    duplicateIds = null,
  } = options;
  const normalizedQuery = normalizeSearchText(query);
  const normalizedCategoryFilter = category && category !== 'all' ? normalizeSearchText(category) : '';
  const agentSet = new Set(Array.isArray(agentSkillIds) ? agentSkillIds : []);
  const dupSet = duplicateIds instanceof Set
    ? duplicateIds
    : new Set(Array.isArray(duplicateIds) ? duplicateIds : findDuplicateGroups(skills).bySkillId.keys());

  return skills.filter(skill => {
    if (!skill) return false;
    if (scope === 'agent' && !agentSet.has(skill.id)) return false;
    if (scope === 'library' && agentSet.has(skill.id)) return false;
    if (scope === 'duplicates' && !dupSet.has(skill.id)) return false;

    const skillCategory = normalizeCategory(skill.category, { native: skill.native === true });
    if (normalizedCategoryFilter && normalizeSearchText(skillCategory) !== normalizedCategoryFilter) {
      return false;
    }

    if (!normalizedQuery) return true;
    const haystack = normalizeSearchText(
      [skill.name, skill.description, skillCategory, skill.id].filter(Boolean).join(' ')
    );
    return normalizedQuery.split(' ').every(token => haystack.includes(token));
  });
}

export function buildSkillPreview(instructions, { maxLines = 12, maxChars = 480 } = {}) {
  if (typeof instructions !== 'string' || !instructions.trim()) {
    return {
      text: '',
      excerpt: '',
      truncated: false,
      lineCount: 0,
      charCount: 0,
      heading: '',
    };
  }
  const normalized = instructions.replace(/\r\n?/g, '\n').trim();
  const lines = normalized.split('\n');
  const firstHeadingLine = lines.find(line => /^#{1,6}\s+/.test(line.trim())) || '';
  const heading = firstHeadingLine.replace(/^#{1,6}\s+/, '').trim();

  let excerptLines = lines.slice(0, maxLines);
  let excerpt = excerptLines.join('\n');
  let truncated = lines.length > maxLines;

  if (excerpt.length > maxChars) {
    excerpt = excerpt.slice(0, maxChars).trimEnd() + '…';
    truncated = true;
  } else if (truncated) {
    excerpt = excerpt.trimEnd() + '\n…';
  }

  return {
    text: normalized,
    excerpt,
    truncated,
    lineCount: lines.length,
    charCount: normalized.length,
    heading,
  };
}

export function createSkillPreviewLoader(fetchSkill) {
  const cache = new Map();
  const inFlight = new Map();
  const latestRequest = new Map();
  let seq = 0;

  function getState(id) {
    return cache.get(id) || { status: 'idle', data: null, error: '', hash: null, requestedHash: null };
  }

  function invalidate(id) {
    seq += 1;
    if (id === undefined) {
      cache.clear();
      inFlight.clear();
      latestRequest.clear();
      return;
    }
    cache.delete(id);
    inFlight.delete(id);
    latestRequest.set(id, seq);
  }

  async function load(skill, { force = false } = {}) {
    if (!skill || !skill.id) {
      return { status: 'error', data: null, error: 'Skill inválida.', hash: null, requestedHash: null };
    }
    if (skill.native || skill.canRead === false) {
      const state = {
        status: 'error',
        data: null,
        error: 'As instruções de skills nativas são gerenciadas pelo sistema.',
        hash: null,
        requestedHash: null,
      };
      cache.set(skill.id, state);
      return state;
    }

    const expectedHash = skill.contentHash ?? null;
    const existing = cache.get(skill.id);
    if (!force && existing?.status === 'ready' && (existing.hash === expectedHash || existing.requestedHash === expectedHash)) {
      return existing;
    }
    const activeFlight = inFlight.get(skill.id);
    if (!force && activeFlight && activeFlight.hash === expectedHash) {
      return activeFlight.promise;
    }

    const requestId = ++seq;
    latestRequest.set(skill.id, requestId);
    cache.set(skill.id, { status: 'loading', data: existing?.data || null, error: '', hash: expectedHash, requestedHash: expectedHash });

    const promise = Promise.resolve()
      .then(() => fetchSkill(skill.id))
      .then(data => {
        if (latestRequest.get(skill.id) !== requestId) {
          return cache.get(skill.id) || { status: 'idle', data: null, error: '', hash: null, requestedHash: null };
        }
        const next = {
          status: 'ready',
          data,
          error: '',
          hash: data?.contentHash ?? expectedHash,
          requestedHash: expectedHash,
        };
        cache.set(skill.id, next);
        return next;
      })
      .catch(err => {
        if (latestRequest.get(skill.id) !== requestId) {
          return cache.get(skill.id) || { status: 'idle', data: null, error: '', hash: null, requestedHash: null };
        }
        const next = {
          status: 'error',
          data: null,
          error: err?.message || 'Não foi possível carregar as instruções da skill.',
          hash: expectedHash,
          requestedHash: expectedHash,
        };
        cache.set(skill.id, next);
        return next;
      })
      .finally(() => {
        if (inFlight.get(skill.id)?.promise === promise) {
          inFlight.delete(skill.id);
        }
      });

    inFlight.set(skill.id, { promise, hash: expectedHash });
    return promise;
  }

  return { getState, load, invalidate };
}
