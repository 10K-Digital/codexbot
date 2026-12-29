/**
 * Defensive secret redaction pipeline for logs, diagnostics, and tool outputs.
 *
 * Design goals:
 * - Linear time complexity (O(n)) with no catastrophic backtracking regexes.
 * - Bounded depth, string length, and node count for structured values.
 * - Safe circular reference handling.
 * - Streaming redaction across arbitrary chunk boundaries (including multi-chunk PEM blocks).
 * - Low false-positive rate on common identifiers (UUIDs, git SHAs, SHA-256 digests, token counts).
 */

const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_NODES = 2000;
const DEFAULT_MAX_STRING_LENGTH = 65536;
const DEFAULT_MAX_ARRAY_LENGTH = 500;
const DEFAULT_MAX_OBJECT_KEYS = 200;
const DEFAULT_STREAM_OVERLAP = 256;
const DEFAULT_STREAM_MAX_PEM_BYTES = 131072;

const PEM_BEGIN_PREFIX = '-----BEGIN ';
const PEM_PRIVATE_SUFFIX = 'PRIVATE KEY-----';
const PEM_END_PREFIX = '-----END ';

/**
 * Normalized sensitive key names (lowercased, stripped of `_`, `-`, and spaces).
 */
const SENSITIVE_KEY_EXACT = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'secrets',
  'token',
  'tokens',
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
  'setcookie',
  'xapikey',
  'xauthtoken',
  'xaccesstoken',
  'sessionid',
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
  'refresh_token',
  'id_token',
  'auth_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'client_secret',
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

  // Suffix / compound matches for custom env-like or config keys
  if (
    norm.endsWith('password') ||
    norm.endsWith('passwd') ||
    norm.endsWith('passphrase') ||
    norm.endsWith('secret') ||
    norm.endsWith('apikey') ||
    norm.endsWith('privatekey') ||
    norm.endsWith('accesstoken') ||
    norm.endsWith('refreshtoken') ||
    norm.endsWith('authtoken') ||
    norm.endsWith('bearertoken') ||
    norm.endsWith('sessiontoken') ||
    norm.endsWith('bottoken')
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

function recordHit(stats, category) {
  if (!stats) return;
  stats.total += 1;
  stats.byCategory[category] = (stats.byCategory[category] || 0) + 1;
}

/**
 * Linear-time PEM private key block redaction using indexOf scanning.
 * Handles both complete blocks (BEGIN ... END) and truncated blocks (BEGIN without END).
 */
function redactPemBlocks(input, placeholderFn, stats) {
  if (!input.includes(PEM_BEGIN_PREFIX)) return input;

  let out = '';
  let cursor = 0;

  while (cursor < input.length) {
    const beginIdx = input.indexOf(PEM_BEGIN_PREFIX, cursor);
    if (beginIdx === -1) {
      out += input.slice(cursor);
      break;
    }

    const headerEndIdx = input.indexOf('-----', beginIdx + PEM_BEGIN_PREFIX.length);
    if (headerEndIdx === -1) {
      out += input.slice(cursor);
      break;
    }

    const headerLine = input.slice(beginIdx, headerEndIdx + 5);
    const isPrivateKey = headerLine.endsWith(PEM_PRIVATE_SUFFIX) && !headerLine.includes('\n');

    if (!isPrivateKey) {
      out += input.slice(cursor, headerEndIdx + 5);
      cursor = headerEndIdx + 5;
      continue;
    }

    out += input.slice(cursor, beginIdx);
    const keyLabel = headerLine.slice(PEM_BEGIN_PREFIX.length, -5);
    const expectedEnd = `${PEM_END_PREFIX}${keyLabel}-----`;
    const endIdx = input.indexOf(expectedEnd, headerEndIdx + 5);

    recordHit(stats, 'private-key');
    out += placeholderFn('private-key');

    if (endIdx !== -1) {
      cursor = endIdx + expectedEnd.length;
    } else {
      // Truncated PEM block: redact through the base64/header body until a blank line or non-PEM line
      let scan = headerEndIdx + 5;
      while (scan < input.length) {
        const nl = input.indexOf('\n', scan);
        const lineEnd = nl === -1 ? input.length : nl;
        const line = input.slice(scan, lineEnd).trim();
        // Allow empty line right after header, Proc-Type/DEK-Info headers, or base64 lines
        if (
          line.length === 0 ||
          /^[A-Za-z0-9+/=]{16,}$/.test(line) ||
          /^(Proc-Type|DEK-Info):/.test(line)
        ) {
          scan = nl === -1 ? input.length : nl + 1;
          if (line.length === 0 && scan > headerEndIdx + 6) break;
        } else {
          break;
        }
      }
      cursor = scan;
    }
  }

  return out;
}

/**
 * Redact credentials embedded in URLs (userinfo and sensitive query params).
 * Uses simple non-backtracking regexes.
 */
function redactUrls(input, placeholderFn, stats) {
  let result = input;

  // 1. Userinfo in URLs: scheme://user:pass@host or scheme://token@host
  result = result.replace(
    /\b([a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/)([^\s/@"'`<>]{1,256})@([^\s/"'`<>]+)/g,
    (match, scheme, userinfo, host) => {
      // Skip already-redacted placeholders
      if (userinfo.includes('[REDACTED:')) return match;
      recordHit(stats, 'url-credentials');
      return `${scheme}${placeholderFn('url-credentials')}@${host}`;
    },
  );

  // 2. Sensitive query parameters in URLs or query strings: ?token=abc&foo=bar
  result = result.replace(
    /([?&])([A-Za-z0-9_.-]{1,64})=([^&#\s"'`<>]{1,512})/g,
    (match, sep, rawKey, rawVal) => {
      if (rawVal.startsWith('[REDACTED:')) return match;
      if (!SENSITIVE_QUERY_KEYS.has(rawKey.toLowerCase())) return match;
      recordHit(stats, 'url-query-secret');
      return `${sep}${rawKey}=${placeholderFn('url-query-secret')}`;
    },
  );

  return result;
}

/**
 * Ordered list of linear-time pattern rules.
 * Every regex uses simple character classes without nested quantifiers.
 */
const TEXT_RULES = [
  // Authorization & Proxy-Authorization headers (Bearer, Basic, Token, ApiKey, Digest)
  {
    category: 'auth-header',
    regex:
      /\b((?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token|ApiKey|Digest)\s+)([A-Za-z0-9._~+/=-]{8,1024})/gi,
    replace: (_m, prefix, _val, ph) => `${prefix}${ph}`,
  },
  // Standalone Bearer token (e.g. in logs or error messages)
  {
    category: 'bearer-token',
    regex: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,1024})\b/g,
    replace: (_m, prefix, _val, ph) => `${prefix}${ph}`,
  },
  // Sensitive HTTP headers: X-API-Key, X-Auth-Token, X-Access-Token, Cookie, Set-Cookie
  {
    category: 'auth-header',
    regex:
      /\b((?:X-API-Key|X-Auth-Token|X-Access-Token|X-Secret-Key|Cookie|Set-Cookie)\s*:\s*)([^\r\n]{6,1024})/gi,
    replace: (_m, prefix, _val, ph) => `${prefix}${ph}`,
  },
  // JSON Web Tokens (3 base64url segments starting with eyJ)
  {
    category: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8,1024}\.[A-Za-z0-9_-]{8,512}\b/g,
    replace: (_m, ph) => ph,
  },
  // OpenAI / Anthropic API keys (sk-..., sk-proj-..., sk-ant-..., sk-svcacct-...)
  {
    category: 'api-key',
    regex: /\bsk-(?:proj-|ant-|svcacct-|admin-)?[A-Za-z0-9_-]{20,256}\b/g,
    replace: (_m, ph) => ph,
  },
  // GitHub tokens (classic, fine-grained, OAuth, user-to-server, server-to-server, refresh)
  {
    category: 'github-token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,256}\b|\bgithub_pat_[A-Za-z0-9_]{20,256}\b/g,
    replace: (_m, ph) => ph,
  },
  // AWS Access Key IDs
  {
    category: 'aws-key',
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replace: (_m, ph) => ph,
  },
  // Google / Gemini API keys
  {
    category: 'google-api-key',
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: (_m, ph) => ph,
  },
  // Slack tokens
  {
    category: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,256}\b|\bxapp-[0-9A-Za-z-]{10,256}\b/g,
    replace: (_m, ph) => ph,
  },
  // Stripe keys & webhook secrets
  {
    category: 'stripe-key',
    regex: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,256}\b|\bwhsec_[0-9A-Za-z]{16,256}\b/g,
    replace: (_m, ph) => ph,
  },
  // Other well-known prefixed tokens (npm, PyPI, HuggingFace, Groq, xAI)
  {
    category: 'provider-token',
    regex:
      /\b(?:npm_[A-Za-z0-9]{20,128}|pypi-[A-Za-z0-9_-]{20,256}|hf_[A-Za-z0-9]{20,128}|gsk_[A-Za-z0-9]{20,128}|xai-[A-Za-z0-9]{20,128})\b/g,
    replace: (_m, ph) => ph,
  },
  // Telegram bot tokens (8-10 digit bot ID + colon + 35-char secret)
  {
    category: 'telegram-token',
    regex: /\b[0-9]{8,10}:[A-Za-z0-9_-]{35}\b/g,
    replace: (_m, ph) => ph,
  },
  // Key-value assignments in env/logs/config: api_key=..., password: "...", client_secret='...'
  {
    category: 'kv-secret',
    regex:
      /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|private[_-]?key|aws[_-]?secret[_-]?access[_-]?key|aws[_-]?session[_-]?token|db[_-]?password|database[_-]?password|password|passwd|passphrase|secret[_-]?key)\s*[:=]\s*["']?)([^\s"',;}\]]{6,512})(["']?)/gi,
    replace: (_m, prefix, val, suffix, ph) => {
      if (val.startsWith('[REDACTED:')) return `${prefix}${val}${suffix}`;
      return `${prefix}${ph}${suffix}`;
    },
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
    Number.isInteger(options.maxStringLength) && options.maxStringLength > 0
      ? options.maxStringLength
      : DEFAULT_MAX_STRING_LENGTH;

  let working = text;
  if (working.length > maxStringLength) {
    working = working.slice(0, maxStringLength);
    stats.truncated = true;
  }

  const phFn = (category) => makePlaceholder(category, options.placeholder);

  // 1. PEM private key blocks first (multiline, indexOf-based)
  working = redactPemBlocks(working, phFn, stats);

  // 2. URL credentials and sensitive query params
  working = redactUrls(working, phFn, stats);

  // 3. Pattern rules
  for (const rule of TEXT_RULES) {
    working = working.replace(rule.regex, (...args) => {
      const fullMatch = args[0];
      if (fullMatch.includes('[REDACTED:')) return fullMatch;
      const ph = phFn(rule.category);
      recordHit(stats, rule.category);
      if (rule.replace.length === 2) {
        return rule.replace(fullMatch, ph);
      }
      if (rule.replace.length === 4) {
        return rule.replace(fullMatch, args[1], args[2], ph);
      }
      return rule.replace(fullMatch, args[1], args[2], args[3], ph);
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

/**
 * Recursively redact secrets from any JS value (strings, objects, arrays, Errors, Maps, Sets, URLs, Headers).
 * Enforces depth limits, node/entry budgets, and handles circular references safely.
 *
 * @param {unknown} value
 * @param {object} [options]
 * @param {number} [options.maxDepth]
 * @param {number} [options.maxNodes]
 * @param {number} [options.maxStringLength]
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

  function visit(val, depth) {
    if (val === null || val === undefined) return val;

    const type = typeof val;
    if (type === 'string') {
      return redactText(val, options);
    }
    if (type === 'number' || type === 'boolean' || type === 'bigint') {
      return val;
    }
    if (type === 'symbol') {
      return val.toString();
    }
    if (type === 'function') {
      return `[Function: ${val.name || 'anonymous'}]`;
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

    if (val instanceof Date) {
      return Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString();
    }
    if (val instanceof RegExp) {
      return val.toString();
    }
    if (val instanceof URL) {
      return redactText(val.toString(), options);
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(val)) {
      return redactText(val.toString('utf8'), options);
    }
    if (ArrayBuffer.isView(val)) {
      return `[${val.constructor?.name || 'TypedArray'} byteLength=${val.byteLength}]`;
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
          out[k] = isSensitiveKey(k) ? phFn('sensitive-field') : redactText(v, options);
          count += 1;
        }
        return out;
      }

      if (val instanceof Error) {
        const out = {
          name: val.name,
          message: redactText(val.message || '', options),
        };
        if (typeof val.stack === 'string') {
          out.stack = redactText(val.stack, options);
        }
        if (val.code !== undefined) {
          out.code = typeof val.code === 'string' ? redactText(val.code, options) : val.code;
        }
        if (val.cause !== undefined) {
          out.cause = visit(val.cause, depth + 1);
        }
        for (const k of Object.keys(val)) {
          if (k === 'name' || k === 'message' || k === 'stack' || k === 'code' || k === 'cause') {
            continue;
          }
          out[k] = isSensitiveKey(k) ? phFn('sensitive-field') : visit(val[k], depth + 1);
        }
        return out;
      }

      if (Array.isArray(val)) {
        const len = Math.min(val.length, maxArrayLength);
        const out = new Array(len);
        for (let i = 0; i < len; i += 1) {
          out[i] = visit(val[i], depth + 1);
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
          out[keyStr] = isSensitiveKey(keyStr)
            ? phFn('sensitive-field')
            : visit(v, depth + 1);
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

      // Plain or custom object
      const keys = Object.keys(val);
      const out = {};
      const limit = Math.min(keys.length, maxObjectKeys);
      for (let i = 0; i < limit; i += 1) {
        const k = keys[i];
        const fieldVal = val[k];
        if (isSensitiveKey(k) && fieldVal !== null && fieldVal !== undefined && fieldVal !== '') {
          out[k] = phFn('sensitive-field');
        } else {
          out[k] = visit(fieldVal, depth + 1);
        }
      }
      if (keys.length > maxObjectKeys) {
        out['[TRUNCATED]'] = `${keys.length - maxObjectKeys} more keys`;
      }
      return out;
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
 * - Tracks multi-chunk PEM private key blocks directly so arbitrarily large keys spanning
 *   many chunks are completely redacted in O(n) time and O(1) memory.
 * - Maintains a bounded overlap tail (`overlapSize`, default 256 chars) so tokens, URLs,
 *   JWTs, and auth headers split across adjacent chunks are reassembled before redaction.
 * - Call `push(chunk)` for each incoming chunk and `flush()` at end-of-stream.
 *
 * @param {object} [options]
 * @param {number} [options.overlapSize=256]
 * @param {number} [options.maxPemBytes=131072]
 * @param {string|((category: string) => string)} [options.placeholder]
 * @returns {{ push: (chunk: string) => string, flush: () => string }}
 */
export function createStreamRedactor(options = {}) {
  const overlapSize =
    Number.isInteger(options.overlapSize) && options.overlapSize >= 32
      ? options.overlapSize
      : DEFAULT_STREAM_OVERLAP;
  const maxPemBytes =
    Number.isInteger(options.maxPemBytes) && options.maxPemBytes >= 1024
      ? options.maxPemBytes
      : DEFAULT_STREAM_MAX_PEM_BYTES;
  const phFn = (category) => makePlaceholder(category, options.placeholder);

  let buffer = '';
  let inPemBlock = false;
  let pemExpectedEnd = '';
  let pemBytesSeen = 0;

  function findSafeSplitIndex(text, targetSplit) {
    // Prefer splitting at whitespace or newline near targetSplit so we don't cut a token in half
    let idx = targetSplit;
    const minIdx = Math.max(0, targetSplit - 64);
    while (idx > minIdx) {
      const ch = text[idx - 1];
      if (ch === '\n' || ch === ' ' || ch === '\t') {
        return idx;
      }
      idx -= 1;
    }
    return targetSplit;
  }

  function processPemState() {
    let emitted = '';
    while (buffer.length > 0) {
      if (inPemBlock) {
        const endIdx = buffer.indexOf(pemExpectedEnd);
        if (endIdx !== -1) {
          buffer = buffer.slice(endIdx + pemExpectedEnd.length);
          inPemBlock = false;
          pemExpectedEnd = '';
          pemBytesSeen = 0;
          continue;
        }
        // Keep only enough tail to match pemExpectedEnd if it arrives split across chunks
        const keep = Math.max(pemExpectedEnd.length, 64);
        if (buffer.length > keep) {
          const dropped = buffer.length - keep;
          pemBytesSeen += dropped;
          buffer = buffer.slice(dropped);
        }
        if (pemBytesSeen > maxPemBytes) {
          // Safety valve: exit PEM mode if an unclosed BEGIN header was followed by huge non-PEM data
          inPemBlock = false;
          pemExpectedEnd = '';
          pemBytesSeen = 0;
        }
        break;
      }

      const beginIdx = buffer.indexOf(PEM_BEGIN_PREFIX);
      if (beginIdx === -1) {
        break;
      }

      const headerEndIdx = buffer.indexOf('-----', beginIdx + PEM_BEGIN_PREFIX.length);
      if (headerEndIdx === -1) {
        // Incomplete header at end of buffer; wait for more data unless it's clearly too long
        if (buffer.length - beginIdx > 128) {
          break;
        }
        // Emit everything before beginIdx (keeping overlap)
        if (beginIdx > overlapSize) {
          const safeCut = findSafeSplitIndex(buffer, beginIdx - overlapSize);
          emitted += redactText(buffer.slice(0, safeCut), options);
          buffer = buffer.slice(safeCut);
        }
        return { emitted, waitingForHeader: true };
      }

      const headerLine = buffer.slice(beginIdx, headerEndIdx + 5);
      if (!headerLine.endsWith(PEM_PRIVATE_SUFFIX) || headerLine.includes('\n')) {
        // Not a private key header; let normal processing handle it
        break;
      }

      // Redact everything before the PEM block and emit the placeholder immediately
      const before = buffer.slice(0, beginIdx);
      if (before.length > 0) {
        emitted += redactText(before, options);
      }
      emitted += phFn('private-key');

      const keyLabel = headerLine.slice(PEM_BEGIN_PREFIX.length, -5);
      pemExpectedEnd = `${PEM_END_PREFIX}${keyLabel}-----`;
      buffer = buffer.slice(headerEndIdx + 5);
      inPemBlock = true;
      pemBytesSeen = 0;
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

      if (buffer.length <= overlapSize * 2) {
        return pemEmitted;
      }

      // Redact the full buffer first so any secret straddling the cut point is redacted,
      // then emit the safe prefix while keeping an overlap tail for the next chunk.
      const cut = findSafeSplitIndex(buffer, buffer.length - overlapSize);
      const head = buffer.slice(0, cut);
      const tail = buffer.slice(cut);

      // Check if redacting the combined buffer changes anything across the boundary
      const combinedRedacted = redactText(buffer, options);
      const headRedacted = redactText(head, options);

      if (combinedRedacted.startsWith(headRedacted)) {
        buffer = tail;
        return pemEmitted + headRedacted;
      }

      // A secret straddled the boundary: emit the redacted prefix up to the overlap from the end
      const safeOutLen = Math.max(0, combinedRedacted.length - overlapSize);
      const outCut = findSafeSplitIndex(combinedRedacted, safeOutLen);
      buffer = combinedRedacted.slice(outCut);
      return pemEmitted + combinedRedacted.slice(0, outCut);
    },

    flush() {
      if (inPemBlock) {
        inPemBlock = false;
        pemExpectedEnd = '';
        pemBytesSeen = 0;
        buffer = '';
        return '';
      }
      if (buffer.length === 0) return '';
      const out = redactText(buffer, options);
      buffer = '';
      return out;
    },
  };
}
