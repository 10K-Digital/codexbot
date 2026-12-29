/**
 * Defensive secret redaction pipeline for logs, diagnostics, and tool outputs.
 *
 * Design goals:
 * - Strictly linear time complexity (O(n)) with no catastrophic backtracking regexes
 *   and single-pass line-bounded PEM scanning.
 * - Bounded depth, node count, string length, and aggregate character budget for structured values.
 * - Safe circular reference handling and exception-safe traversal (Proxies, throwing getters).
 * - Streaming redaction across arbitrary chunk boundaries (including multi-chunk PEM blocks
 *   and secrets longer than the default overlap).
 * - Low false-positive rate on common identifiers (UUIDs, git SHAs, SHA-256 digests, token counts).
 */

const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_NODES = 2000;
const DEFAULT_MAX_STRING_LENGTH = 65536;
const DEFAULT_MAX_TOTAL_CHARS = 262144;
const DEFAULT_MAX_ARRAY_LENGTH = 500;
const DEFAULT_MAX_OBJECT_KEYS = 200;
const DEFAULT_STREAM_OVERLAP = 2048;
const DEFAULT_STREAM_MAX_LINE_HOLD = 16384;
const DEFAULT_STREAM_MAX_PEM_BYTES = 131072;

const PEM_BEGIN_PREFIX = '-----BEGIN ';
const PEM_END_PREFIX = '-----END ';

/**
 * Normalized sensitive key names (lowercased, stripped of `_`, `-`, and spaces).
 */
const SENSITIVE_KEY_EXACT = new Set([
  'password',
  'passwd',
  'pwd',
  'pass',
  'passphrase',
  'secret',
  'secrets',
  'secretkey',
  'secretaccesskey',
  'accesskey',
  'token',
  'jwt',
  'auth',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'clientsecret',
  'privatekey',
  'privkey',
  'signingkey',
  'signingsecret',
  'encryptionkey',
  'masterkey',
  'webhooksecret',
  'authorization',
  'proxyauthorization',
  'cookie',
  'cookies',
  'setcookie',
  'xapikey',
  'xauthtoken',
  'xaccesstoken',
  'xcsrftoken',
  'sessionid',
  'sessionkey',
  'sessiontoken',
  'csrf',
  'csrftoken',
  'xsrftoken',
  'credential',
  'credentials',
  'awssecretaccesskey',
  'awssessiontoken',
  'dbpassword',
  'databasepassword',
  'smtppassword',
  'vapidprivatekey',
  'bottoken',
  'accountkey',
]);

/**
 * Normalized key names that contain words like "token", "key", or "secret"
 * but represent non-sensitive metadata and should not be redacted as secrets.
 */
const SAFE_KEY_EXACT = new Set([
  'tokencount',
  'maxtokens',
  'prompttokens',
  'completiontokens',
  'totaltokens',
  'inputtokens',
  'outputtokens',
  'cachedtokens',
  'tokenlimit',
  'tokenbudget',
  'tokenusage',
  'tokentype',
  'tokenexpiry',
  'tokenexpiresat',
  'hastoken',
  'hassecret',
  'hasapikey',
  'secretname',
  'secretid',
  'keyid',
  'keyname',
  'keytype',
  'keylength',
  'publickey',
  'sshpublickey',
  'vapidpublickey',
  'primarykey',
  'foreignkey',
  'sortkey',
  'partitionkey',
  'cachekey',
  'idempotencykey',
  'passwordpolicy',
  'passwordminlength',
]);

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'access-token',
  'refresh_token',
  'refresh-token',
  'id_token',
  'id-token',
  'auth_token',
  'auth-token',
  'api_key',
  'api-key',
  'apikey',
  'x-api-key',
  'key',
  'secret',
  'client_secret',
  'client-secret',
  'password',
  'passwd',
  'pwd',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential',
  'auth',
  'session_id',
  'session-id',
  'session',
]);

function normalizeKeyName(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Determine whether an object property key name is sensitive.
 * @param {string} key
 * @returns {boolean}
 */
export function isSensitiveKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const norm = normalizeKeyName(key);
  if (!norm) return false;
  if (SAFE_KEY_EXACT.has(norm)) return false;
  if (SENSITIVE_KEY_EXACT.has(norm)) return true;

  if (
    norm.endsWith('password') ||
    norm.endsWith('passwd') ||
    norm.endsWith('passphrase') ||
    norm.endsWith('secret') ||
    norm.endsWith('secretkey') ||
    norm.endsWith('accesskey') ||
    norm.endsWith('apikey') ||
    norm.endsWith('privatekey') ||
    norm.endsWith('sessionkey') ||
    norm.endsWith('signingkey') ||
    norm.endsWith('encryptionkey') ||
    norm.endsWith('token')
  ) {
    return true;
  }
  return false;
}

function makePlaceholder(category, customPlaceholder) {
  if (typeof customPlaceholder === 'function') {
    return customPlaceholder(category);
  }
  if (typeof customPlaceholder === 'string') {
    return customPlaceholder;
  }
  return `[REDACTED:${category}]`;
}

function isExactPlaceholder(val, customPlaceholder) {
  if (typeof customPlaceholder === 'string') {
    return val === customPlaceholder;
  }
  return /^\[REDACTED:[a-z0-9-]+\]$/.test(val);
}

function recordHit(stats, category) {
  if (!stats) return;
  stats.total += 1;
  stats.byCategory[category] = (stats.byCategory[category] || 0) + 1;
}

function isPrivatePemHeader(headerLine) {
  return (
    headerLine.startsWith(PEM_BEGIN_PREFIX) &&
    (headerLine.endsWith('PRIVATE KEY-----') || headerLine.endsWith('PRIVATE KEY BLOCK-----'))
  );
}

function isPemBodyLine(trimmedLine, linePrefix = '') {
  let candidate = trimmedLine;
  if (linePrefix) {
    if (candidate.startsWith(linePrefix)) {
      candidate = candidate.slice(linePrefix.length).trim();
    } else if (candidate.length > 0 && !/^[A-Za-z0-9+/=]{12,}(?:\s+[A-Za-z0-9+/=]{12,})*\s*$/.test(candidate)) {
      return false;
    }
  }
  if (candidate.length === 0) return true;
  if (/^(Proc-Type|DEK-Info|Version|Comment|Hash|Charset):/i.test(candidate)) return true;
  // Base64 (single or space-separated chunks) or OpenPGP armored checksum line (=xxxx)
  return /^(?:[A-Za-z0-9+/=]{4,}\s+)*=?[A-Za-z0-9+/=]{1,}$/.test(candidate);
}

/**
 * Strictly O(n) single-pass PEM private key block redaction.
 * Handles:
 * - Complete PEM blocks (RSA, EC, OPENSSH, ENCRYPTED, PGP PRIVATE KEY BLOCK, etc.)
 *   including single-line, per-line-prefixed (`[stderr] ...`), and JSON-escaped (`\n` / `\\n`).
 * - Truncated/unterminated PEM blocks (falling back to line-bounded base64 scanning).
 * - Stray `-----BEGIN foo` followed by a real private key header without skipping the real key.
 */
function redactPemBlocks(input, placeholderFn, stats, maxPemBytes = DEFAULT_STREAM_MAX_PEM_BYTES) {
  if (!input.includes(PEM_BEGIN_PREFIX)) return input;

  const hasAnyEnd = input.includes(PEM_END_PREFIX);
  // Cache the next known occurrence of each END marker so repeated unclosed headers stay strictly O(n)
  const nextEndCache = new Map();
  const parts = [];
  let cursor = 0;

  while (cursor < input.length) {
    const beginIdx = input.indexOf(PEM_BEGIN_PREFIX, cursor);
    if (beginIdx === -1) {
      parts.push(input.slice(cursor));
      break;
    }

    // Search for header end ONLY within a bounded 96-char window (strictly O(1) per header)
    const headerWindow = input.slice(beginIdx, beginIdx + 96);
    const nlInWindow = headerWindow.indexOf('\n');
    const escNlInWindow = headerWindow.indexOf('\\n');
    let maxHeaderLen = headerWindow.length;
    if (nlInWindow !== -1 && nlInWindow < maxHeaderLen) maxHeaderLen = nlInWindow;
    if (escNlInWindow !== -1 && escNlInWindow < maxHeaderLen) maxHeaderLen = escNlInWindow;

    const relHeaderEnd = headerWindow.indexOf('-----', PEM_BEGIN_PREFIX.length);
    if (relHeaderEnd === -1 || relHeaderEnd + 5 > maxHeaderLen) {
      parts.push(input.slice(cursor, beginIdx + PEM_BEGIN_PREFIX.length));
      cursor = beginIdx + PEM_BEGIN_PREFIX.length;
      continue;
    }

    const headerEndIdx = beginIdx + relHeaderEnd;
    const headerLine = input.slice(beginIdx, headerEndIdx + 5);
    if (!isPrivatePemHeader(headerLine)) {
      parts.push(input.slice(cursor, headerEndIdx + 5));
      cursor = headerEndIdx + 5;
      continue;
    }

    parts.push(input.slice(cursor, beginIdx));
    const keyLabel = headerLine.slice(PEM_BEGIN_PREFIX.length, -5);
    const expectedEnd = `${PEM_END_PREFIX}${keyLabel}-----`;

    recordHit(stats, 'private-key');
    parts.push(placeholderFn('private-key'));

    const bodyStart = headerEndIdx + 5;

    // Fast path (strictly O(n) amortized via nextEndCache):
    // If matching END marker exists within maxPemBytes, redact everything up to it.
    if (hasAnyEnd) {
      let cachedEnd = nextEndCache.get(expectedEnd);
      if (cachedEnd === undefined || (cachedEnd !== -1 && cachedEnd < bodyStart)) {
        cachedEnd = input.indexOf(expectedEnd, bodyStart);
        nextEndCache.set(expectedEnd, cachedEnd);
      }
      if (cachedEnd !== -1 && cachedEnd - bodyStart <= maxPemBytes) {
        cursor = cachedEnd + expectedEnd.length;
        continue;
      }
    }

    // Fallback for unterminated/truncated PEM blocks: line-bounded base64 scan
    const lineStart = input.lastIndexOf('\n', beginIdx - 1) + 1;
    const pemLinePrefix = input.slice(lineStart, beginIdx).trim();
    let scan = bodyStart;
    const usesEscapedNl =
      input.startsWith('\\n', scan) || input.startsWith('\\r\\n', scan);
    const sep = usesEscapedNl ? '\\n' : '\n';
    if (usesEscapedNl) {
      scan += input.startsWith('\\r\\n', scan) ? 4 : 2;
    } else if (input.startsWith('\r\n', scan)) {
      scan += 2;
    } else if (input.startsWith('\n', scan)) {
      scan += 1;
    }

    let blankLinesSeen = 0;
    while (scan < input.length) {
      const nextSep = input.indexOf(sep, scan);
      const lineEnd = nextSep === -1 ? input.length : nextSep;
      let rawLine = input.slice(scan, lineEnd);
      if (usesEscapedNl) {
        if (rawLine.endsWith('\\r')) rawLine = rawLine.slice(0, -2);
        const quoteIdx = rawLine.indexOf('"');
        if (quoteIdx !== -1) {
          const beforeQuote = rawLine.slice(0, quoteIdx).trim();
          if (beforeQuote.length > 0 && isPemBodyLine(beforeQuote)) {
            scan += quoteIdx;
          }
          break;
        }
      }
      const trimmed = rawLine.trim();

      if (trimmed.length === 0) {
        blankLinesSeen += 1;
        scan = nextSep === -1 ? input.length : nextSep + sep.length;
        if (blankLinesSeen > 1) break;
        continue;
      }

      if (isPemBodyLine(trimmed, pemLinePrefix)) {
        scan = nextSep === -1 ? input.length : nextSep + sep.length;
        continue;
      }

      break;
    }

    cursor = scan;
  }

  return parts.join('');
}

/**
 * Redact credentials embedded in URLs (userinfo and sensitive query/form params).
 */
function redactUrls(input, placeholderFn, stats, customPlaceholder) {
  let result = input;

  // 1. Userinfo in URLs: scheme://user:pass@host (handles unencoded `@` inside password by greedy match to last `@` before `/` or whitespace)
  result = result.replace(
    /\b([a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/)([^\s/"'`<>]+)@([^\s/"'`<>]+)/g,
    (match, scheme, userinfo, host) => {
      if (isExactPlaceholder(userinfo, customPlaceholder)) return match;
      recordHit(stats, 'url-credentials');
      return `${scheme}${placeholderFn('url-credentials')}@${host}`;
    },
  );

  // 2. Sensitive query/form parameters: ?token=abc, &api_key=xyz, ;secret=123, or start-of-string form body
  result = result.replace(
    /(^|[?&;])([A-Za-z0-9_.%-]{1,64})=([^&#;\s"'`<>]+)/g,
    (match, sep, rawKey, rawVal) => {
      if (isExactPlaceholder(rawVal, customPlaceholder)) return match;
      let decodedKey = rawKey;
      if (rawKey.includes('%')) {
        try {
          decodedKey = decodeURIComponent(rawKey);
        } catch {
          decodedKey = rawKey;
        }
      }
      if (!SENSITIVE_QUERY_KEYS.has(decodedKey.toLowerCase())) return match;
      recordHit(stats, 'url-query-secret');
      return `${sep}${rawKey}=${placeholderFn('url-query-secret')}`;
    },
  );

  return result;
}

/**
 * Ordered list of linear-time pattern rules.
 * Every regex uses simple character classes without nested quantifiers or artificial upper caps
 * that could break `\b` on long tokens.
 */
const TEXT_RULES = [
  // Authorization & Proxy-Authorization headers (Bearer, Basic, Token, ApiKey, Digest)
  {
    category: 'auth-header',
    regex:
      /\b((?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token|ApiKey|Digest)\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: (_m, g, ph) => `${g[0]}${ph}`,
  },
  // Standalone Bearer or Basic token (e.g. in JSON, util.inspect, or error messages)
  {
    category: 'bearer-token',
    regex: /\b((?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{16,})/g,
    replace: (_m, g, ph) => `${g[0]}${ph}`,
  },
  // Sensitive HTTP headers: X-API-Key, X-Auth-Token, X-Access-Token, X-Secret-Key, Cookie, Set-Cookie
  {
    category: 'auth-header',
    regex:
      /\b((?:X-API-Key|X-Auth-Token|X-Access-Token|X-Secret-Key|Cookie|Set-Cookie)\s*:\s*)([^\r\n]{6,})/gi,
    replace: (_m, g, ph) => `${g[0]}${ph}`,
  },
  // JSON Web Tokens (3 base64url segments starting with eyJ, no upper length cap)
  {
    category: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g,
    replace: (_m, _g, ph) => ph,
  },
  // OpenAI / Anthropic API keys (sk-..., sk-proj-..., sk-ant-..., sk-svcacct-...)
  {
    category: 'api-key',
    regex: /\bsk-(?:proj-|ant-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replace: (_m, _g, ph) => ph,
  },
  // GitHub tokens (classic, fine-grained, OAuth, user-to-server, server-to-server, refresh)
  {
    category: 'github-token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: (_m, _g, ph) => ph,
  },
  // GitLab personal access tokens
  {
    category: 'gitlab-token',
    regex: /\bglpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    replace: (_m, _g, ph) => ph,
  },
  // AWS Access Key IDs
  {
    category: 'aws-key',
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replace: (_m, _g, ph) => ph,
  },
  // Google / Gemini API keys & OAuth tokens
  {
    category: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b|\bya29\.[0-9A-Za-z_-]{20,}\b|\bGOCSPX-[0-9A-Za-z_-]{20,}\b/g,
    replace: (_m, _g, ph) => ph,
  },
  // Slack tokens
  {
    category: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b|\bxapp-[0-9A-Za-z-]{10,}\b/g,
    replace: (_m, _g, ph) => ph,
  },
  // Stripe keys & webhook secrets
  {
    category: 'stripe-key',
    regex: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b|\bwhsec_[0-9A-Za-z]{16,}\b/g,
    replace: (_m, _g, ph) => ph,
  },
  // SendGrid API keys
  {
    category: 'sendgrid-key',
    regex: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
    replace: (_m, _g, ph) => ph,
  },
  // Other well-known prefixed tokens (npm, PyPI, HuggingFace, Groq, xAI)
  {
    category: 'provider-token',
    regex:
      /\b(?:npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,})\b/g,
    replace: (_m, _g, ph) => ph,
  },
  // Telegram bot tokens (both bare and `bot<id>:<token>` in Telegram API URLs)
  {
    category: 'telegram-token',
    regex: /(?:\bbot|\b)([0-9]{8,10}:[A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])/g,
    replace: (m, g, ph) => (m.startsWith('bot') ? `bot${ph}` : ph),
  },
  // CLI flags: --password val, --token=val, --api-key val, curl -u user:pass
  {
    category: 'cli-secret',
    regex: /(--(?:password|passwd|token|api-key|apikey|secret|client-secret|auth-token)(?:=|\s+))([^\s"'`]{4,})/gi,
    replace: (_m, g, ph) => `${g[0]}${ph}`,
  },
  {
    category: 'cli-secret',
    regex: /(\bcurl\s+[^\r\n]{0,120}-u\s+["']?)([^\s"'`:]+:[^\s"'`]+)(["']?)/gi,
    replace: (_m, g, ph) => `${g[0]}${ph}${g[2]}`,
  },
  // Double-quoted key-value pairs (JSON or env/config): "password": "it's a \"secret\"", passphrase="correct horse"
  {
    category: 'kv-secret',
    regex: /(["']?)([A-Za-z0-9_.-]{2,64})\1(\s*[:=]\s*")((?:[^"\\\r\n]|\\.){4,})(")/g,
    shouldRedact: (g) => isSensitiveKey(g[1]),
    valueIndex: 3,
    replace: (_m, g, ph) => `${g[0]}${g[1]}${g[0]}${g[2]}${ph}${g[4]}`,
  },
  // Single-quoted key-value pairs: 'password': 'say "hi" secret', passphrase='correct horse'
  {
    category: 'kv-secret',
    regex: /(["']?)([A-Za-z0-9_.-]{2,64})\1(\s*[:=]\s*')((?:[^'\\\r\n]|\\.){4,})(')/g,
    shouldRedact: (g) => isSensitiveKey(g[1]),
    valueIndex: 3,
    replace: (_m, g, ph) => `${g[0]}${g[1]}${g[0]}${g[2]}${ph}${g[4]}`,
  },
  // Unquoted / env-style key-value assignments: GITHUB_TOKEN=..., api_key=..., password=...
  {
    category: 'kv-secret',
    regex: /\b([A-Za-z0-9_.-]{2,64})(\s*[:=]\s*["']?)([^\s"',;}&]{4,})(["']?)/g,
    shouldRedact: (g) => {
      if (!isSensitiveKey(g[0])) return false;
      const val = g[2];
      // Do not overwrite auth scheme keywords already handled by auth-header rule
      if (/^(?:Bearer|Basic|Token|ApiKey|Digest)$/i.test(val)) return false;
      return true;
    },
    valueIndex: 2,
    replace: (_m, g, ph) => `${g[0]}${g[1]}${ph}${g[3]}`,
  },
];

/**
 * Redact secrets from a string and return both the redacted text and hit statistics.
 *
 * @param {string} text
 * @param {object} [options]
 * @param {number} [options.maxStringLength]
 * @param {string|((category: string) => string)} [options.placeholder]
 * @returns {{ text: string, stats: { total: number, byCategory: Record<string, number>, truncated: boolean } }}
 */
export function redactTextWithStats(text, options = {}) {
  const stats = { total: 0, byCategory: Object.create(null), truncated: false };
  if (typeof text !== 'string' || text.length === 0) {
    return { text: typeof text === 'string' ? text : '', stats };
  }

  const maxStringLength =
    options.maxStringLength === Infinity
      ? Infinity
      : Number.isInteger(options.maxStringLength) && options.maxStringLength > 0
        ? options.maxStringLength
        : DEFAULT_MAX_STRING_LENGTH;

  let working = text;
  if (working.length > maxStringLength) {
    working = working.slice(0, maxStringLength);
    stats.truncated = true;
  }

  const phFn = (category) => makePlaceholder(category, options.placeholder);

  // 1. PEM private key blocks first (multiline, strictly O(n) line-bounded scan)
  working = redactPemBlocks(working, phFn, stats);

  // 2. URL credentials and sensitive query/form params
  working = redactUrls(working, phFn, stats, options.placeholder);

  // 3. Pattern rules
  for (const rule of TEXT_RULES) {
    working = working.replace(rule.regex, (...args) => {
      const fullMatch = args[0];
      const groups = args.slice(1, -2);
      if (rule.shouldRedact && !rule.shouldRedact(groups)) {
        return fullMatch;
      }
      const valToCheck =
        typeof rule.valueIndex === 'number' ? groups[rule.valueIndex] : fullMatch;
      if (isExactPlaceholder(valToCheck, options.placeholder)) {
        return fullMatch;
      }
      const ph = phFn(rule.category);
      recordHit(stats, rule.category);
      return rule.replace(fullMatch, groups, ph);
    });
  }

  if (stats.truncated) {
    working += '...[TRUNCATED]';
  }

  return { text: working, stats };
}

/**
 * Redact secrets from a string.
 * @param {string} text
 * @param {object} [options]
 * @returns {string}
 */
export function redactText(text, options = {}) {
  return redactTextWithStats(text, options).text;
}

function setSafeProperty(obj, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(obj, '__proto__', {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

/**
 * Recursively redact secrets from any JS value (strings, objects, arrays, Errors, Maps, Sets, URLs, Headers).
 * Enforces depth limits, node/entry budgets, aggregate char budgets, circular reference handling,
 * and exception-safe property access (Proxies / throwing getters).
 *
 * @param {unknown} value
 * @param {object} [options]
 * @param {number} [options.maxDepth]
 * @param {number} [options.maxNodes]
 * @param {number} [options.maxStringLength]
 * @param {number} [options.maxTotalChars]
 * @param {number} [options.maxArrayLength]
 * @param {number} [options.maxObjectKeys]
 * @param {string|((category: string) => string)} [options.placeholder]
 * @returns {unknown}
 */
export function redactValue(value, options = {}) {
  const maxDepth =
    Number.isInteger(options.maxDepth) && options.maxDepth >= 0
      ? options.maxDepth
      : DEFAULT_MAX_DEPTH;
  const maxNodes =
    Number.isInteger(options.maxNodes) && options.maxNodes > 0
      ? options.maxNodes
      : DEFAULT_MAX_NODES;
  const maxStringLength =
    Number.isInteger(options.maxStringLength) && options.maxStringLength > 0
      ? options.maxStringLength
      : DEFAULT_MAX_STRING_LENGTH;
  const maxTotalChars =
    Number.isInteger(options.maxTotalChars) && options.maxTotalChars > 0
      ? options.maxTotalChars
      : DEFAULT_MAX_TOTAL_CHARS;
  const maxArrayLength =
    Number.isInteger(options.maxArrayLength) && options.maxArrayLength > 0
      ? options.maxArrayLength
      : DEFAULT_MAX_ARRAY_LENGTH;
  const maxObjectKeys =
    Number.isInteger(options.maxObjectKeys) && options.maxObjectKeys > 0
      ? options.maxObjectKeys
      : DEFAULT_MAX_OBJECT_KEYS;

  const phFn = (category) => makePlaceholder(category, options.placeholder);
  const ancestors = new WeakSet();
  let nodeCount = 0;
  let totalChars = 0;

  function redactBoundedString(str) {
    nodeCount += 1;
    if (nodeCount > maxNodes) {
      return '[TRUNCATED:max-nodes]';
    }
    const remaining = maxTotalChars - totalChars;
    if (remaining <= 0) {
      return '[TRUNCATED:max-chars]';
    }
    const effectiveLimit = Math.min(maxStringLength, remaining);
    const out = redactText(str, { ...options, maxStringLength: effectiveLimit });
    totalChars += out.length;
    return out;
  }

  function visit(val, depth) {
    if (val === null || val === undefined) return val;

    const type = typeof val;
    if (type === 'string') {
      return redactBoundedString(val);
    }
    if (type === 'number' || type === 'boolean' || type === 'bigint') {
      return val;
    }
    if (type === 'symbol') {
      return redactBoundedString(val.toString());
    }
    if (type === 'function') {
      try {
        return `[Function: ${val.name || 'anonymous'}]`;
      } catch {
        return '[Unreadable]';
      }
    }

    // Object types
    nodeCount += 1;
    if (nodeCount > maxNodes) {
      return '[TRUNCATED:max-nodes]';
    }
    if (depth > maxDepth) {
      return '[TRUNCATED:max-depth]';
    }
    if (ancestors.has(val)) {
      return '[Circular]';
    }

    // Handle boxed primitives safely (e.g. `new String(secret)`)
    try {
      if (val instanceof String) {
        return redactBoundedString(val.valueOf());
      }
      if (val instanceof Number || val instanceof Boolean) {
        return val.valueOf();
      }
      if (val instanceof Date) {
        return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
      }
      if (val instanceof RegExp) {
        return redactBoundedString(val.toString());
      }
      if (val instanceof URL) {
        return redactBoundedString(val.toString());
      }
      if (typeof Buffer !== 'undefined' && Buffer.isBuffer(val)) {
        const maxBytes = Math.min(val.length, maxStringLength * 4);
        const sliced = val.length > maxBytes ? val.subarray(0, maxBytes) : val;
        const suffix = val.length > maxBytes ? '...[TRUNCATED]' : '';
        return redactBoundedString(sliced.toString('utf8')) + suffix;
      }
      if (ArrayBuffer.isView(val)) {
        return `[${val.constructor?.name || 'TypedArray'} byteLength=${val.byteLength}]`;
      }
    } catch {
      return '[Unreadable]';
    }

    ancestors.add(val);
    try {
      if (typeof Headers !== 'undefined' && val instanceof Headers) {
        const out = {};
        let count = 0;
        for (const [k, v] of val.entries()) {
          if (count >= maxObjectKeys) {
            out['[TRUNCATED]'] = 'max-keys';
            break;
          }
          const safeKey = redactBoundedString(k);
          setSafeProperty(
            out,
            safeKey,
            isSensitiveKey(k) ? phFn('sensitive-field') : redactBoundedString(v),
          );
          count += 1;
        }
        return out;
      }

      if (val instanceof Error) {
        const out = {
          name: redactBoundedString(String(val.name || 'Error')),
          message: redactBoundedString(String(val.message || '')),
        };
        if (typeof val.stack === 'string') {
          out.stack = redactBoundedString(val.stack);
        }
        if (val.code !== undefined) {
          out.code = visit(val.code, depth + 1);
        }
        if (val.cause !== undefined) {
          out.cause = visit(val.cause, depth + 1);
        }
        let keys;
        try {
          keys = Object.keys(val);
        } catch {
          keys = [];
        }
        for (const k of keys) {
          if (k === 'name' || k === 'message' || k === 'stack' || k === 'code' || k === 'cause') {
            continue;
          }
          const safeKey = redactBoundedString(k);
          try {
            const propVal = val[k];
            setSafeProperty(
              out,
              safeKey,
              isSensitiveKey(k) ? phFn('sensitive-field') : visit(propVal, depth + 1),
            );
          } catch {
            setSafeProperty(out, safeKey, '[Unreadable]');
          }
        }
        return out;
      }

      if (Array.isArray(val)) {
        const len = Math.min(val.length, maxArrayLength);
        const out = new Array(len);
        for (let i = 0; i < len; i += 1) {
          try {
            out[i] = visit(val[i], depth + 1);
          } catch {
            out[i] = '[Unreadable]';
          }
        }
        if (val.length > maxArrayLength) {
          out.push(`[TRUNCATED:${val.length - maxArrayLength} more items]`);
        }
        return out;
      }

      if (val instanceof Map) {
        const out = {};
        let count = 0;
        for (const [k, v] of val.entries()) {
          if (count >= maxObjectKeys) {
            out['[TRUNCATED]'] = 'max-keys';
            break;
          }
          const keyStr = typeof k === 'string' ? k : String(k);
          const safeKey = redactBoundedString(keyStr);
          setSafeProperty(
            out,
            safeKey,
            isSensitiveKey(keyStr) ? phFn('sensitive-field') : visit(v, depth + 1),
          );
          count += 1;
        }
        return out;
      }

      if (val instanceof Set) {
        const out = [];
        let count = 0;
        for (const item of val.values()) {
          if (count >= maxArrayLength) {
            out.push('[TRUNCATED:max-items]');
            break;
          }
          out.push(visit(item, depth + 1));
          count += 1;
        }
        return out;
      }

      // Plain or custom object (exception-safe for Proxies and throwing getters)
      let keys;
      try {
        keys = Object.keys(val);
      } catch {
        return '[Unreadable]';
      }

      const out = {};
      const limit = Math.min(keys.length, maxObjectKeys);
      for (let i = 0; i < limit; i += 1) {
        const k = keys[i];
        const safeKey = redactBoundedString(k);
        let fieldVal;
        try {
          fieldVal = val[k];
        } catch {
          setSafeProperty(out, safeKey, '[Unreadable]');
          continue;
        }
        if (isSensitiveKey(k) && fieldVal !== null && fieldVal !== undefined && fieldVal !== '') {
          setSafeProperty(out, safeKey, phFn('sensitive-field'));
        } else {
          setSafeProperty(out, safeKey, visit(fieldVal, depth + 1));
        }
      }
      if (keys.length > maxObjectKeys) {
        out['[TRUNCATED]'] = `${keys.length - maxObjectKeys} more keys`;
      }
      return out;
    } catch {
      return '[Unreadable]';
    } finally {
      ancestors.delete(val);
    }
  }

  return visit(value, 0);
}

/**
 * Redact an array of log arguments (e.g. from console.log(...args)).
 * @param {unknown[]} args
 * @param {object} [options]
 * @returns {unknown[]}
 */
export function redactLogArgs(args, options = {}) {
  if (!Array.isArray(args)) return [redactValue(args, options)];
  return args.map((arg) => redactValue(arg, options));
}

/**
 * Redact a tool output (string, Buffer, or structured object like { stdout, stderr, output, error }).
 * @param {unknown} output
 * @param {object} [options]
 * @returns {unknown}
 */
export function redactToolOutput(output, options = {}) {
  return redactValue(output, options);
}

/**
 * Create a redacting logger wrapper around any console-like sink.
 *
 * @param {object} [sink=console]
 * @param {object} [options]
 * @returns {{ log: Function, info: Function, warn: Function, error: Function, debug: Function }}
 */
export function createRedactingLogger(sink = console, options = {}) {
  const methods = ['log', 'info', 'warn', 'error', 'debug'];
  const logger = {};
  for (const method of methods) {
    const target = typeof sink?.[method] === 'function' ? sink[method].bind(sink) : () => {};
    logger[method] = (...args) => target(...redactLogArgs(args, options));
  }
  return logger;
}

/**
 * Create a stateful streaming redactor that catches secrets split across arbitrary chunk boundaries.
 *
 * Strategy:
 * - Tracks multi-chunk PEM private key blocks (skipping non-private PEM blocks like CERTIFICATE
 *   and exiting immediately if an unterminated PEM header is followed by non-PEM log lines).
 * - Never truncates stream data at `maxStringLength`.
 * - Splits only at newline boundaries (or whitespace if a single line exceeds `maxLineHold`),
 *   holding back a bounded tail (`overlapSize`, default 2048 chars) so secrets split across
 *   chunks are reassembled before redaction.
 *
 * @param {object} [options]
 * @param {number} [options.overlapSize=2048]
 * @param {number} [options.maxLineHold=16384]
 * @param {number} [options.maxPemBytes=131072]
 * @param {string|((category: string) => string)} [options.placeholder]
 * @returns {{ push: (chunk: string) => string, flush: () => string }}
 */
export function createStreamRedactor(options = {}) {
  const overlapSize =
    Number.isInteger(options.overlapSize) && options.overlapSize >= 128
      ? options.overlapSize
      : DEFAULT_STREAM_OVERLAP;
  const maxLineHold =
    Number.isInteger(options.maxLineHold) && options.maxLineHold >= overlapSize
      ? options.maxLineHold
      : Math.max(DEFAULT_STREAM_MAX_LINE_HOLD, overlapSize * 2);
  const maxPemBytes =
    Number.isInteger(options.maxPemBytes) && options.maxPemBytes >= 1024
      ? options.maxPemBytes
      : DEFAULT_STREAM_MAX_PEM_BYTES;
  const phFn = (category) => makePlaceholder(category, options.placeholder);
  const streamTextOpts = { ...options, maxStringLength: Infinity };

  let buffer = '';
  let inPemBlock = false;
  let pemExpectedEnd = '';
  let pemLinePrefix = '';
  let pemEscapedNl = false;
  let pemBytesSeen = 0;
  let pemBlankLines = 0;

  function resetPemState() {
    inPemBlock = false;
    pemExpectedEnd = '';
    pemLinePrefix = '';
    pemEscapedNl = false;
    pemBytesSeen = 0;
    pemBlankLines = 0;
  }

  function processPemState() {
    let emitted = '';
    let searchFrom = 0;

    while (buffer.length > 0) {
      if (inPemBlock) {
        // First check if the matching END marker is anywhere in the buffer
        // (handles single-line, space-separated, JSON-escaped, and prefixed PEMs).
        const endIdx = buffer.indexOf(pemExpectedEnd);
        if (endIdx !== -1) {
          buffer = buffer.slice(endIdx + pemExpectedEnd.length);
          resetPemState();
          searchFrom = 0;
          continue;
        }

        // Handle JSON-escaped truncated PEM blocks in stream mode (e.g. `\\n<b64>\\n<b64>"`)
        if (pemEscapedNl) {
          const escSepIdx = buffer.indexOf('\\n');
          const quoteIdx = buffer.indexOf('"');
          if (escSepIdx !== -1 && (quoteIdx === -1 || escSepIdx < quoteIdx)) {
            let seg = buffer.slice(0, escSepIdx);
            if (seg.endsWith('\\r')) seg = seg.slice(0, -2);
            if (isPemBodyLine(seg.trim()) && pemBytesSeen <= maxPemBytes) {
              pemBytesSeen += escSepIdx + 2;
              buffer = buffer.slice(escSepIdx + 2);
              continue;
            }
            resetPemState();
            searchFrom = 0;
            continue;
          }
          if (quoteIdx !== -1) {
            const beforeQuote = buffer.slice(0, quoteIdx).trim();
            if (beforeQuote.length > 0 && isPemBodyLine(beforeQuote)) {
              buffer = buffer.slice(quoteIdx);
            }
            resetPemState();
            searchFrom = 0;
            continue;
          }
          if (buffer.length > maxPemBytes) {
            resetPemState();
            searchFrom = 0;
            break;
          }
          break;
        }

        const nlIdx = buffer.indexOf('\n');
        if (nlIdx === -1) {
          if (buffer.length > maxPemBytes) {
            resetPemState();
            searchFrom = 0;
            break;
          }
          break;
        }

        const rawLine = buffer.slice(0, nlIdx);
        const trimmed = rawLine.trim();

        if (trimmed.length === 0) {
          pemBlankLines += 1;
          pemBytesSeen += nlIdx + 1;
          buffer = buffer.slice(nlIdx + 1);
          if (pemBlankLines > 1 || pemBytesSeen > maxPemBytes) {
            resetPemState();
            searchFrom = 0;
          }
          continue;
        }

        if (isPemBodyLine(trimmed, pemLinePrefix) && pemBytesSeen <= maxPemBytes) {
          pemBytesSeen += nlIdx + 1;
          buffer = buffer.slice(nlIdx + 1);
          continue;
        }

        // Non-PEM line encountered with no END marker in buffer: exit PEM mode without consuming this line
        resetPemState();
        searchFrom = 0;
        continue;
      }

      const beginIdx = buffer.indexOf(PEM_BEGIN_PREFIX, searchFrom);
      if (beginIdx === -1) {
        break;
      }

      const nlAfterBegin = buffer.indexOf('\n', beginIdx);
      const headerEndIdx = buffer.indexOf('-----', beginIdx + PEM_BEGIN_PREFIX.length);

      if (headerEndIdx === -1) {
        // Incomplete header at end of buffer; wait for more data if within header length
        if (nlAfterBegin === -1 && buffer.length - beginIdx <= 96) {
          return { emitted, waitingForHeader: true };
        }
        searchFrom = beginIdx + PEM_BEGIN_PREFIX.length;
        continue;
      }

      if (nlAfterBegin !== -1 && headerEndIdx > nlAfterBegin) {
        // Stray `-----BEGIN foo\n...`: skip past `-----BEGIN ` and keep scanning
        searchFrom = beginIdx + PEM_BEGIN_PREFIX.length;
        continue;
      }

      const headerLine = buffer.slice(beginIdx, headerEndIdx + 5);
      if (!isPrivatePemHeader(headerLine)) {
        // Non-private PEM block (e.g. CERTIFICATE): advance past it and keep scanning!
        searchFrom = headerEndIdx + 5;
        continue;
      }

      // Redact everything before the PEM block and emit the placeholder immediately
      const before = buffer.slice(0, beginIdx);
      const lineStartInBefore = before.lastIndexOf('\n') + 1;
      pemLinePrefix = before.slice(lineStartInBefore).trim();
      if (before.length > 0) {
        emitted += redactText(before, streamTextOpts);
      }
      emitted += phFn('private-key');

      const keyLabel = headerLine.slice(PEM_BEGIN_PREFIX.length, -5);
      pemExpectedEnd = `${PEM_END_PREFIX}${keyLabel}-----`;
      buffer = buffer.slice(headerEndIdx + 5);
      pemEscapedNl = buffer.startsWith('\\n') || buffer.startsWith('\\r\\n');
      if (pemEscapedNl) {
        buffer = buffer.slice(buffer.startsWith('\\r\\n') ? 4 : 2);
      } else if (buffer.startsWith('\r\n')) {
        buffer = buffer.slice(2);
      } else if (buffer.startsWith('\n')) {
        buffer = buffer.slice(1);
      }
      inPemBlock = true;
      pemBytesSeen = 0;
      pemBlankLines = 0;
      searchFrom = 0;
    }

    return { emitted, waitingForHeader: false };
  }

  return {
    push(chunk) {
      if (typeof chunk !== 'string' || chunk.length === 0) return '';
      buffer += chunk;

      const { emitted: pemEmitted, waitingForHeader } = processPemState();
      if (inPemBlock || waitingForHeader) {
        return pemEmitted;
      }

      if (buffer.length <= overlapSize) {
        return pemEmitted;
      }

      // Prefer splitting at the last newline before (buffer.length - overlapSize)
      // so multi-hundred-char tokens/cookies/JWTs on a line are never cut in half.
      const safeLimit = buffer.length - overlapSize;
      const lastNl = buffer.lastIndexOf('\n', safeLimit);
      if (lastNl !== -1) {
        const cut = lastNl + 1;
        const head = buffer.slice(0, cut);
        buffer = buffer.slice(cut);
        return pemEmitted + redactText(head, streamTextOpts);
      }

      // No newline yet: hold the line up to maxLineHold so long single-line secrets stay intact
      if (buffer.length <= maxLineHold) {
        return pemEmitted;
      }

      // Single line exceeded maxLineHold: split on the RAW buffer at whitespace/delimiter
      // before the retained overlap tail so we never partially redact a token split across pushes.
      const cutLimit = Math.max(0, buffer.length - overlapSize);
      let rawCut = -1;
      for (let i = cutLimit; i > 0; i -= 1) {
        const ch = buffer[i - 1];
        if (ch === ' ' || ch === '\t' || ch === ',' || ch === ';' || ch === '&' || ch === '}') {
          rawCut = i;
          break;
        }
      }
      if (rawCut > 0) {
        const head = buffer.slice(0, rawCut);
        buffer = buffer.slice(rawCut);
        return pemEmitted + redactText(head, streamTextOpts);
      }

      // No whitespace/delimiter in the entire >maxLineHold line: redact and emit up to overlap
      const redacted = redactText(buffer, streamTextOpts);
      const cut = Math.max(0, redacted.length - overlapSize);
      const head = redacted.slice(0, cut);
      buffer = redacted.slice(cut);
      return pemEmitted + head;
    },

    flush() {
      if (inPemBlock) {
        inPemBlock = false;
        pemExpectedEnd = '';
        pemBytesSeen = 0;
        pemBlankLines = 0;
        buffer = '';
        return '';
      }
      if (buffer.length === 0) return '';
      const out = redactText(buffer, streamTextOpts);
      buffer = '';
      return out;
    },
  };
}
