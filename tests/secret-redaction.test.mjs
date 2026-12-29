import test from 'node:test';
import assert from 'node:assert/strict';
import {
  redactText,
  redactTextWithStats,
  redactValue,
  redactLogArgs,
  redactToolOutput,
  createRedactingLogger,
  createStreamRedactor,
  isSensitiveKey,
} from '../secret-redaction.mjs';

// All values below are obviously fake synthetic fixtures for testing only.
const FAKE_OPENAI_KEY = 'sk-proj-' + 'FakeTestKey0123456789abcdefghij';
const FAKE_GITHUB_TOKEN = 'ghp_' + 'FakeGitHubToken0123456789ABCDEFGH';
const FAKE_GITHUB_PAT = 'github_pat_' + '11FAKEPAT0000000000000_abcdefghijklmnopqrstuvwxyz';
const FAKE_AWS_KEY = 'AKIA' + 'FAKE0000TEST1234';
const FAKE_GOOGLE_KEY = 'AIza' + 'FakeGoogleApiKey0123456789abcdefghi';
const FAKE_SLACK_TOKEN = 'xoxb-' + '1234567890-1234567890-FakeSlackTokenTest';
const FAKE_STRIPE_KEY = 'sk_test_' + '51FakeStripeKey0123456789abcdef';
const FAKE_JWT =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
  'eyJzdWIiOiJmYWtlLXVzZXItMTIzIiwibmFtZSI6IlRlc3QgVXNlciJ9.' +
  'FakeSignaturePart0123456789abcdef';
const FAKE_TELEGRAM_TOKEN = '123456789:FakeTelegramBotToken0123456789abcde';

test('redacts common provider tokens, keys, and JWTs', () => {
  const input = [
    `openai=${FAKE_OPENAI_KEY}`,
    `gh=${FAKE_GITHUB_TOKEN}`,
    `gh_pat=${FAKE_GITHUB_PAT}`,
    `aws=${FAKE_AWS_KEY}`,
    `google=${FAKE_GOOGLE_KEY}`,
    `slack=${FAKE_SLACK_TOKEN}`,
    `stripe=${FAKE_STRIPE_KEY}`,
    `jwt=${FAKE_JWT}`,
    `tg=${FAKE_TELEGRAM_TOKEN}`,
  ].join('\n');

  const { text, stats } = redactTextWithStats(input);

  for (const secret of [
    FAKE_OPENAI_KEY,
    FAKE_GITHUB_TOKEN,
    FAKE_GITHUB_PAT,
    FAKE_AWS_KEY,
    FAKE_GOOGLE_KEY,
    FAKE_SLACK_TOKEN,
    FAKE_STRIPE_KEY,
    FAKE_JWT,
    FAKE_TELEGRAM_TOKEN,
  ]) {
    assert.ok(!text.includes(secret), `expected secret to be redacted: ${secret.slice(0, 12)}`);
  }
  assert.ok(stats.total >= 9);
  assert.equal(stats.byCategory['api-key'], 1);
  assert.equal(stats.byCategory['github-token'], 2);
  assert.equal(stats.byCategory['aws-key'], 1);
  assert.equal(stats.byCategory['google-api-key'], 1);
  assert.equal(stats.byCategory['slack-token'], 1);
  assert.equal(stats.byCategory['stripe-key'], 1);
  assert.equal(stats.byCategory['jwt'], 1);
  assert.equal(stats.byCategory['telegram-token'], 1);
});

test('redacts authorization headers and sensitive HTTP headers while preserving header names', () => {
  const input = [
    'Authorization: Bearer fake-bearer-token-0123456789',
    'Proxy-Authorization: Basic ZmFrZTp0ZXN0cGFzcw==',
    'X-API-Key: fake-header-api-key-98765',
    'Cookie: session=fake-session-cookie-value-12345',
    'Set-Cookie: sid=fake-set-cookie-value-67890; HttpOnly',
  ].join('\n');

  const out = redactText(input);

  assert.match(out, /Authorization: Bearer \[REDACTED:auth-header\]/);
  assert.match(out, /Proxy-Authorization: Basic \[REDACTED:auth-header\]/);
  assert.match(out, /X-API-Key: \[REDACTED:auth-header\]/);
  assert.match(out, /Cookie: \[REDACTED:auth-header\]/);
  assert.match(out, /Set-Cookie: \[REDACTED:auth-header\]/);
  assert.ok(!out.includes('fake-bearer-token'));
  assert.ok(!out.includes('ZmFrZTp0ZXN0cGFzcw=='));
  assert.ok(!out.includes('fake-header-api-key'));
  assert.ok(!out.includes('fake-session-cookie'));
  assert.ok(!out.includes('fake-set-cookie'));
});

test('redacts credentials in URLs and sensitive query parameters while keeping safe params', () => {
  const input =
    'Fetching https://fakeuser:fakepass123@api.example.test/v1/items?page=2&token=fake-query-tok-999&sort=asc&X-Amz-Signature=fakeamzsig123456';
  const out = redactText(input);

  assert.ok(!out.includes('fakeuser:fakepass123'));
  assert.ok(!out.includes('fake-query-tok-999'));
  assert.ok(!out.includes('fakeamzsig123456'));
  assert.ok(out.includes('https://[REDACTED:url-credentials]@api.example.test/v1/items'));
  assert.ok(out.includes('page=2'));
  assert.ok(out.includes('sort=asc'));
  assert.ok(out.includes('token=[REDACTED:url-query-secret]'));
  assert.ok(out.includes('X-Amz-Signature=[REDACTED:url-query-secret]'));
});

test('redacts complete and truncated PEM private key blocks', () => {
  const beginRsa = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
  const endRsa = '-----END ' + 'RSA PRIVATE KEY-----';
  const completePem = [
    'before-pem',
    beginRsa,
    'MIIEowIBAAKCAQEAfakeBase64LineOne0123456789abcdef',
    'fakeBase64LineTwo0123456789abcdef+/==',
    endRsa,
    'after-pem',
  ].join('\n');

  const outComplete = redactText(completePem);
  assert.equal(outComplete, 'before-pem\n[REDACTED:private-key]\nafter-pem');

  const beginOpenSsh = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----';
  const truncatedPem = [
    'start',
    beginOpenSsh,
    'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB',
    'AAAAMwAAAAtzc2gtZWQyNTUxOQAAACBfakeTruncatedKeyData',
    '',
    'trailing-safe-line',
  ].join('\n');

  const outTruncated = redactText(truncatedPem);
  assert.ok(!outTruncated.includes('b3BlbnNzaC1rZXktdjE'));
  assert.ok(!outTruncated.includes('fakeTruncatedKeyData'));
  assert.ok(outTruncated.includes('[REDACTED:private-key]'));
  assert.ok(outTruncated.includes('trailing-safe-line'));
});

test('redacts sensitive fields in nested objects, Errors, Maps, Sets, URLs, and Headers while preserving safe metadata', () => {
  const err = new Error(`Request failed with ${FAKE_OPENAI_KEY}`);
  err.code = 'EAUTH';
  err.apiKey = 'fake-custom-error-key-12345';

  const headers = new Headers({
    Authorization: `Bearer ${FAKE_GITHUB_TOKEN}`,
    'Content-Type': 'application/json',
  });

  const payload = {
    user: 'alice',
    password: 'fake-password-12345',
    nested: {
      clientSecret: 'fake-client-secret-999',
      tokenCount: 1500,
      maxTokens: 4096,
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePublicKey',
      keyId: 'key-2026-01',
      secretName: 'prod-webhook-secret-name',
    },
    endpoint: new URL('https://bot:fakepwd@hooks.example.test/cb?api_key=fake12345&env=test'),
    headers,
    map: new Map([
      ['accessToken', 'fake-map-access-token'],
      ['region', 'sa-east-1'],
    ]),
    set: new Set([FAKE_SLACK_TOKEN, 'normal-tag']),
    error: err,
  };

  const out = redactValue(payload);

  assert.equal(out.user, 'alice');
  assert.equal(out.password, '[REDACTED:sensitive-field]');
  assert.equal(out.nested.clientSecret, '[REDACTED:sensitive-field]');
  assert.equal(out.nested.tokenCount, 1500);
  assert.equal(out.nested.maxTokens, 4096);
  assert.equal(out.nested.publicKey, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakePublicKey');
  assert.equal(out.nested.keyId, 'key-2026-01');
  assert.equal(out.nested.secretName, 'prod-webhook-secret-name');
  assert.ok(!out.endpoint.includes('fakepwd'));
  assert.ok(!out.endpoint.includes('fake12345'));
  assert.ok(out.endpoint.includes('env=test'));
  assert.equal(out.headers.authorization, '[REDACTED:sensitive-field]');
  assert.equal(out.headers['content-type'], 'application/json');
  assert.equal(out.map.accessToken, '[REDACTED:sensitive-field]');
  assert.equal(out.map.region, 'sa-east-1');
  assert.deepEqual(out.set, ['[REDACTED:slack-token]', 'normal-tag']);
  assert.ok(!out.error.message.includes(FAKE_OPENAI_KEY));
  assert.equal(out.error.apiKey, '[REDACTED:sensitive-field]');
  assert.equal(out.error.code, 'EAUTH');
});

test('handles circular references, depth limits, and size budgets safely', () => {
  const circular = { name: 'root', token: 'fake-root-token-123' };
  circular.self = circular;
  circular.list = [circular];

  const redactedCircular = redactValue(circular);
  assert.equal(redactedCircular.name, 'root');
  assert.equal(redactedCircular.token, '[REDACTED:sensitive-field]');
  assert.equal(redactedCircular.self, '[Circular]');
  assert.equal(redactedCircular.list[0], '[Circular]');

  // Depth limit
  let deep = { secret: 'fake-deep-secret' };
  for (let i = 0; i < 20; i += 1) {
    deep = { child: deep };
  }
  const redactedDeep = redactValue(deep, { maxDepth: 4 });
  assert.equal(redactedDeep.child.child.child.child.child, '[TRUNCATED:max-depth]');

  // String length limit
  const longText = `prefix ${FAKE_GITHUB_TOKEN} ` + 'a'.repeat(500);
  const redactedLong = redactText(longText, { maxStringLength: 120 });
  assert.ok(!redactedLong.includes(FAKE_GITHUB_TOKEN));
  assert.ok(redactedLong.endsWith('...[TRUNCATED]'));

  // Array length limit
  const bigArr = Array.from({ length: 20 }, (_, i) => i);
  const redactedArr = redactValue(bigArr, { maxArrayLength: 5 });
  assert.equal(redactedArr.length, 6);
  assert.equal(redactedArr[5], '[TRUNCATED:15 more items]');
});

test('createStreamRedactor catches secrets split across arbitrary chunk boundaries', () => {
  const stream = createStreamRedactor({ overlapSize: 64 });
  const full =
    'Log start: ' +
    `key=${FAKE_OPENAI_KEY} ` +
    `url=https://user:fakepass999@host.test/p?token=fakeqtok123456 ` +
    `jwt=${FAKE_JWT} ` +
    'end.';

  // Feed in tiny 11-character chunks to split every secret across multiple chunks
  let output = '';
  for (let i = 0; i < full.length; i += 11) {
    output += stream.push(full.slice(i, i + 11));
  }
  output += stream.flush();

  assert.ok(output.includes('Log start:'));
  assert.ok(output.includes('end.'));
  assert.ok(!output.includes(FAKE_OPENAI_KEY));
  assert.ok(!output.includes('fakepass999'));
  assert.ok(!output.includes('fakeqtok123456'));
  assert.ok(!output.includes(FAKE_JWT));
});

test('createStreamRedactor redacts multi-chunk PEM private keys across split headers and footers', () => {
  const stream = createStreamRedactor({ overlapSize: 64 });
  const chunks = [
    'Before key\n-----BEG',
    'IN EC PRIVATE KEY-----\n',
    'MHcCAQEEIFakeStreamKeyPartOne0123456789abcdef\n',
    'FakeStreamKeyPartTwo0123456789abcdef+/==\n',
    '-----END EC PRIVA',
    'TE KEY-----\nAfter key',
  ];

  let out = '';
  for (const chunk of chunks) {
    out += stream.push(chunk);
  }
  out += stream.flush();

  assert.ok(out.includes('Before key'));
  assert.ok(out.includes('[REDACTED:private-key]'));
  assert.ok(out.includes('After key'));
  assert.ok(!out.includes('FakeStreamKeyPartOne'));
  assert.ok(!out.includes('FakeStreamKeyPartTwo'));
});

test('avoids false positives on git SHAs, SHA-256 digests, UUIDs, and normal URLs', () => {
  const gitSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const normalUrl = 'https://github.com/10K-Digital/codexbot/pull/14?tab=files&w=1';
  const filePath = '/opt/codexbot/secret-redaction.mjs';

  const input = `commit=${gitSha} sha256=${sha256} id=${uuid} url=${normalUrl} file=${filePath}`;
  const { text, stats } = redactTextWithStats(input);

  assert.equal(text, input);
  assert.equal(stats.total, 0);
  assert.equal(isSensitiveKey('tokenCount'), false);
  assert.equal(isSensitiveKey('maxTokens'), false);
  assert.equal(isSensitiveKey('publicKey'), false);
  assert.equal(isSensitiveKey('password'), true);
  assert.equal(isSensitiveKey('custom_api_key'), true);
});

test('maintains linear time on adversarial large inputs without backtracking stalls', () => {
  const adversarial = [
    'Authorization: Bearer ' + 'a'.repeat(5000),
    '-----BEGIN FAKE ' + 'X'.repeat(5000),
    'https://' + 'user:'.repeat(1000) + 'example.test',
    'api_key=' + 'k'.repeat(5000),
  ].join('\n');

  const repeated = adversarial.repeat(5); // ~100KB
  const start = performance.now();
  const out = redactText(repeated, { maxStringLength: 200000 });
  const elapsedMs = performance.now() - start;

  assert.ok(out.length > 0);
  assert.ok(elapsedMs < 250, `Expected linear-time redaction (<250ms), took ${elapsedMs.toFixed(1)}ms`);
});

test('createRedactingLogger, redactLogArgs, and redactToolOutput sanitize logs and tool payloads', () => {
  const captured = [];
  const sink = {
    info: (...args) => captured.push(['info', ...args]),
    error: (...args) => captured.push(['error', ...args]),
  };

  const logger = createRedactingLogger(sink);
  logger.info('Calling API', { apiKey: 'fake-key-123', model: 'gpt-5' });
  logger.error(`Failed with ${FAKE_STRIPE_KEY}`);

  assert.equal(captured.length, 2);
  assert.equal(captured[0][2].apiKey, '[REDACTED:sensitive-field]');
  assert.equal(captured[0][2].model, 'gpt-5');
  assert.ok(!captured[1][1].includes(FAKE_STRIPE_KEY));

  const toolOut = redactToolOutput({
    exitCode: 0,
    stdout: `Exported token ${FAKE_GITHUB_TOKEN}`,
    stderr: '',
  });
  assert.equal(toolOut.exitCode, 0);
  assert.ok(!toolOut.stdout.includes(FAKE_GITHUB_TOKEN));

  const args = redactLogArgs(['msg', { password: 'fake-pwd-999' }]);
  assert.equal(args[1].password, '[REDACTED:sensitive-field]');
});

test('redacts long tokens (>300 chars) and long JWTs (>1100 chars) without length-cap bypass', () => {
  const longGhp = 'ghp_' + 'A'.repeat(320);
  const longJwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
    'eyJ' +
    'B'.repeat(1200) +
    '.' +
    'C'.repeat(64);
  const longCookie = 'Cookie: sid=' + 'D'.repeat(1200);
  const longQuery = 'https://api.example.test/x?token=' + 'E'.repeat(700);

  const out = redactText([longGhp, longJwt, longCookie, longQuery].join('\n'));
  assert.ok(!out.includes('A'.repeat(50)));
  assert.ok(!out.includes('B'.repeat(50)));
  assert.ok(!out.includes('D'.repeat(50)));
  assert.ok(!out.includes('E'.repeat(50)));
});

test('redacts JSON key-value pairs, env vars, CLI flags, Basic auth, and Telegram bot URLs', () => {
  const input = [
    JSON.stringify({
      password: 'fake-json-password-123',
      apiKey: 'fake-json-apikey-456',
      token: 'fake-json-token-789',
      cookie: 'sid=fake-json-cookie-abc',
      maxTokens: 2048,
    }),
    'GITHUB_TOKEN=fake-env-gh-token-12345',
    'OPENAI_API_KEY=fake-env-openai-12345',
    'MY_SECRET=fake-env-secret-12345',
    'cmd --password fake-cli-pass --token=fake-cli-tok',
    'curl -s -u fakeuser:fakepass https://api.example.test',
    'auth: Basic ZmFrZTp0ZXN0cGFzc3dvcmQ=',
    `https://api.telegram.org/bot${FAKE_TELEGRAM_TOKEN}/getMe`,
  ].join('\n');

  const out = redactText(input);
  for (const leak of [
    'fake-json-password-123',
    'fake-json-apikey-456',
    'fake-json-token-789',
    'fake-json-cookie-abc',
    'fake-env-gh-token-12345',
    'fake-env-openai-12345',
    'fake-env-secret-12345',
    'fake-cli-pass',
    'fake-cli-tok',
    'fakeuser:fakepass',
    'ZmFrZTp0ZXN0cGFzc3dvcmQ=',
    FAKE_TELEGRAM_TOKEN,
  ]) {
    assert.ok(!out.includes(leak), `expected to redact: ${leak}`);
  }
  assert.ok(out.includes('"maxTokens":2048'));
});

test('isSensitiveKey catches provider *_TOKEN, *_KEY, cookies, auth, jwt, and pass', () => {
  for (const k of [
    'GITHUB_TOKEN',
    'NPM_TOKEN',
    'SECRET_KEY',
    'secretAccessKey',
    'accessKey',
    'x-csrf-token',
    'cookies',
    'auth',
    'jwt',
    'slackToken',
    'sessionKey',
    'pass',
  ]) {
    assert.equal(isSensitiveKey(k), true, `expected ${k} to be sensitive`);
  }
});

test('handles PGP private key blocks, stray BEGIN headers, and JSON-escaped PEM blocks', () => {
  const beginPgp = '-----BEGIN ' + 'PGP PRIVATE KEY BLOCK-----';
  const endPgp = '-----END ' + 'PGP PRIVATE KEY BLOCK-----';
  const pgp = `${beginPgp}\nVersion: Test\n\nlQOYBGfakePgpBody0123456789abcdef\n=abcd\n${endPgp}`;
  const outPgp = redactText(pgp);
  assert.equal(outPgp, '[REDACTED:private-key]');

  const beginPriv = '-----BEGIN ' + 'PRIVATE KEY-----';
  const endPriv = '-----END ' + 'PRIVATE KEY-----';
  const stray = `-----BEGIN foo\n${beginPriv}\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKY=\n${endPriv}`;
  const outStray = redactText(stray);
  assert.ok(!outStray.includes('MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKY'));
  assert.ok(outStray.includes('[REDACTED:private-key]'));

  const escaped = `{"key":"${beginPriv}\\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKY=\\nshort="}`;
  const outEscaped = redactText(escaped);
  assert.ok(!outEscaped.includes('MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKY'));
  assert.ok(!outEscaped.includes('short='));
});

test('handles URLs with unencoded @ in password, form bodies, and percent-encoded query keys', () => {
  const u1 = redactText('https://user:p@ss@host.example.test/x');
  assert.equal(u1, 'https://[REDACTED:url-credentials]@host.example.test/x');

  const form = redactText('api_key=fakeformkey123&page=1;access-token=faketok456&api%5Fkey=fakeenc789');
  assert.ok(!form.includes('fakeformkey123'));
  assert.ok(!form.includes('faketok456'));
  assert.ok(!form.includes('fakeenc789'));
  assert.ok(form.includes('page=1'));
});

test('redactValue never throws on throwing getters or revoked Proxies and handles special shapes', () => {
  const throwingObj = {
    ok: 'safe',
    get boom() {
      throw new Error('getter exploded');
    },
  };
  const { proxy: revoked, revoke } = Proxy.revocable({ a: 1 }, {});
  revoke();

  const protoObj = Object.create(null);
  protoObj.__proto__ = 'fake-proto-value';
  protoObj[FAKE_GITHUB_TOKEN] = 'value-under-secret-key';

  const res = redactValue({
    throwingObj,
    revoked,
    protoObj,
    boxed: new String(FAKE_OPENAI_KEY),
    sym: Symbol(FAKE_SLACK_TOKEN),
    bigBuf: Buffer.from(`buf ${FAKE_STRIPE_KEY} ` + 'x'.repeat(2000)),
  }, { maxStringLength: 100 });

  assert.equal(res.throwingObj.ok, 'safe');
  assert.equal(res.throwingObj.boom, '[Unreadable]');
  assert.equal(res.revoked, '[Unreadable]');
  assert.equal(Object.getOwnPropertyDescriptor(res.protoObj, '__proto__')?.value, 'fake-proto-value');
  assert.ok(!Object.keys(res.protoObj).some((k) => k.includes(FAKE_GITHUB_TOKEN)));
  assert.equal(res.boxed, '[REDACTED:api-key]');
  assert.ok(!res.sym.includes(FAKE_SLACK_TOKEN));
  assert.ok(!res.bigBuf.includes(FAKE_STRIPE_KEY));
});

test('createStreamRedactor handles long secrets, cert-then-key bundles, >64KB pushes, and unterminated PEMs', () => {
  // 1. Long secrets split across small chunks (no tail leak)
  const longCookie = 'Cookie: sid=' + 'X'.repeat(600);
  const longJwt =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ' + 'Y'.repeat(1200) + '.FakeSig0123456789';
  const payload = `${longCookie}\n${longJwt}\nnormal-line\n`;
  const s1 = createStreamRedactor({ overlapSize: 128 });
  let out1 = '';
  for (let i = 0; i < payload.length; i += 37) {
    out1 += s1.push(payload.slice(i, i + 37));
  }
  out1 += s1.flush();
  assert.ok(!out1.includes('X'.repeat(20)));
  assert.ok(!out1.includes('Y'.repeat(20)));
  assert.ok(out1.includes('normal-line'));

  // 2. Cert-then-key bundle split across chunks
  const beginCert = '-----BEGIN ' + 'CERTIFICATE-----';
  const endCert = '-----END ' + 'CERTIFICATE-----';
  const beginKey = '-----BEGIN ' + 'PRIVATE KEY-----';
  const endKey = '-----END ' + 'PRIVATE KEY-----';
  const bundle = `${beginCert}\nMIIBCertData123456\n${endCert}\n${beginKey}\nMIIBFakeKeySecret999\n${endKey}\ndone\n`;
  const s2 = createStreamRedactor({ overlapSize: 128 });
  let out2 = '';
  for (let i = 0; i < bundle.length; i += 19) {
    out2 += s2.push(bundle.slice(i, i + 19));
  }
  out2 += s2.flush();
  assert.ok(out2.includes('MIIBCertData123456'));
  assert.ok(!out2.includes('MIIBFakeKeySecret999'));
  assert.ok(out2.includes('[REDACTED:private-key]'));
  assert.ok(out2.includes('done'));

  // 3. >64KB push is NOT truncated
  const s3 = createStreamRedactor();
  const bigChunk = ('safe log line 0123456789\n').repeat(4000); // ~100KB
  const out3 = s3.push(bigChunk) + s3.flush();
  assert.equal(out3.length, bigChunk.length);

  // 4. Unterminated PEM header followed by ordinary log lines does NOT swallow logs
  const s4 = createStreamRedactor();
  const unterminated = `${beginKey}\nMIIBFakeTruncatedBody==\n2026-12-29 INFO server healthy\n`;
  const out4 = s4.push(unterminated) + s4.flush();
  assert.ok(!out4.includes('MIIBFakeTruncatedBody'));
  assert.ok(out4.includes('2026-12-29 INFO server healthy'));
});

test('redactPemBlocks stays strictly linear on 500KB of repeated unclosed BEGIN headers', () => {
  const beginPriv = '-----BEGIN ' + 'PRIVATE KEY-----\n';
  const repeated = beginPriv.repeat(18000); // ~500KB
  const start = performance.now();
  const out = redactText(repeated, { maxStringLength: 600000 });
  const elapsedMs = performance.now() - start;
  assert.ok(out.includes('[REDACTED:private-key]'));
  assert.ok(elapsedMs < 250, `Expected linear-time PEM scan (<250ms), took ${elapsedMs.toFixed(1)}ms`);
});

test('redacts single-line, per-line-prefixed, and single-chunk JSON-escaped PEM blocks (H-A, H-B, L1)', () => {
  const beginPriv = '-----BEGIN ' + 'PRIVATE KEY-----';
  const endPriv = '-----END ' + 'PRIVATE KEY-----';

  // Single-line space-separated PEM (env/CI style)
  const singleLine = `PRIVATE_KEY="${beginPriv} MIIEFakePart1 MIIEFakePart2 ${endPriv}"`;
  const outSingle = redactText(singleLine);
  assert.ok(!outSingle.includes('MIIEFakePart1'));
  assert.ok(!outSingle.includes('MIIEFakePart2'));
  assert.ok(outSingle.includes('[REDACTED:private-key]'));

  // Per-line-prefixed PEM (docker/CI logs)
  const prefixed = `[stderr] ${beginPriv}\n[stderr] MIIEFakeLine1\n[stderr] Qw\n[stderr] ${endPriv}\n[stderr] ok`;
  const outPrefixed = redactText(prefixed);
  assert.ok(!outPrefixed.includes('MIIEFakeLine1'));
  assert.ok(!outPrefixed.includes('Qw'));
  assert.ok(outPrefixed.includes('[REDACTED:private-key]'));
  assert.ok(outPrefixed.includes('[stderr] ok'));

  // Stream redactor: single-chunk JSON-escaped PEM (H-B)
  const stream = createStreamRedactor();
  const jsonEscapedLine = `{"k":"${beginPriv}\\nMIIEFakeJsonStreamBody\\n${endPriv}","n":1}\n`;
  const outStream = stream.push(jsonEscapedLine) + stream.flush();
  assert.ok(!outStream.includes('MIIEFakeJsonStreamBody'));
  assert.ok(outStream.includes('[REDACTED:private-key]'));
  assert.ok(outStream.includes('"n":1'));
});

test('handles quoted passphrases with spaces, apostrophes, escaped quotes, and trailing-dash tokens (M-C, L2)', () => {
  const input = [
    'passphrase="correct horse battery staple"',
    '{"password":"it\'s-a-long-secret"}',
    '{"password":"abc\\"defghijkl"}',
    'https://api.telegram.org/bot123456789:FakeTelegramTokenEndingWithDash012-/getMe',
  ].join('\n');

  const out = redactText(input);
  assert.ok(!out.includes('correct horse'));
  assert.ok(!out.includes('battery staple'));
  assert.ok(!out.includes("it's-a-long-secret"));
  assert.ok(!out.includes('defghijkl'));
  assert.ok(!out.includes('FakeTelegramTokenEndingWithDash012-'));
});

test('stream redactor does not leak split token on lines exceeding maxLineHold (M-A)', () => {
  const stream = createStreamRedactor({ overlapSize: 128, maxLineHold: 1024 });
  const prefix = 'word '.repeat(250); // 1250 chars > maxLineHold
  const splitIdx = 22;
  const part1 = prefix + FAKE_GITHUB_TOKEN.slice(0, splitIdx);
  const part2 = FAKE_GITHUB_TOKEN.slice(splitIdx) + ' tail\n';

  const out = stream.push(part1) + stream.push(part2) + stream.flush();
  assert.ok(!out.includes(FAKE_GITHUB_TOKEN));
  assert.ok(!out.includes(FAKE_GITHUB_TOKEN.slice(splitIdx)));
  assert.ok(out.includes('tail'));
});

test('redactValue handles revoked function Proxy, object Error.code, and numeric tokens count (L4, L5, L6)', () => {
  const { proxy: revokedFn, revoke } = Proxy.revocable(() => {}, {});
  revoke();
  assert.equal(redactValue(revokedFn), '[Unreadable]');

  const err = Object.assign(new Error('fail'), { code: { token: 'fake-err-code-token' } });
  const outErr = redactValue(err);
  assert.equal(outErr.code.token, '[REDACTED:sensitive-field]');

  const usage = redactValue({ tokens: 500 });
  assert.equal(usage.tokens, 500);
});

test('handles line-by-line prefixed/space-separated stream PEMs and truncated prefixed/JSON-escaped PEMs (R3 H1, M1)', () => {
  const beginPriv = '-----BEGIN ' + 'PRIVATE KEY-----';
  const endPriv = '-----END ' + 'PRIVATE KEY-----';

  // R3 H1 Repro 1: line-by-line `[stderr] `-prefixed PEM in stream
  const s1 = createStreamRedactor();
  const out1 =
    s1.push(`[stderr] ${beginPriv}\n`) +
    s1.push('[stderr] MIIEFakeLineOne0123456789\n') +
    s1.push('[stderr] MIIEFakeLineTwo0123456789\n') +
    s1.push(`[stderr] ${endPriv}\n`) +
    s1.push('[stderr] done\n') +
    s1.flush();
  assert.ok(!out1.includes('MIIEFakeLineOne'));
  assert.ok(!out1.includes('MIIEFakeLineTwo'));
  assert.ok(out1.includes('[REDACTED:private-key]'));
  assert.ok(out1.includes('[stderr] done'));

  // R3 H1 Repro 2: space-separated body on BEGIN line followed by END on next chunk
  const s2 = createStreamRedactor();
  const out2 =
    s2.push(`x ${beginPriv} MIIEFakeSpaceOne MIIEFakeSpaceTwo\n`) +
    s2.push(`${endPriv} y\n`) +
    s2.flush();
  assert.ok(!out2.includes('MIIEFakeSpaceOne'));
  assert.ok(!out2.includes('MIIEFakeSpaceTwo'));
  assert.ok(out2.includes('[REDACTED:private-key]'));
  assert.ok(out2.includes('y'));

  // R3 M1 non-stream: truncated `[stderr] `-prefixed PEM
  const truncPrefixed = `[stderr] ${beginPriv}\n[stderr] MIIEFakeTrunc1\n[stderr] MIIEFakeTrunc2\nnext`;
  const outTrunc = redactText(truncPrefixed);
  assert.ok(!outTrunc.includes('MIIEFakeTrunc1'));
  assert.ok(!outTrunc.includes('MIIEFakeTrunc2'));
  assert.ok(outTrunc.includes('next'));

  // R3 M1 stream: truncated JSON-escaped PEM
  const s3 = createStreamRedactor();
  const out3 = s3.push(`{"k":"${beginPriv}\\nMIIEFakeJsonTrunc1\\nMIIEFakeJsonTrunc2"}\n`) + s3.flush();
  assert.ok(!out3.includes('MIIEFakeJsonTrunc1'));
  assert.ok(!out3.includes('MIIEFakeJsonTrunc2'));
  assert.ok(out3.includes('[REDACTED:private-key]'));
});

test('isPemBodyLine stays strictly linear on 5000-char adversarial non-matching line under prefixed PEM header', () => {
  const beginPriv = '-----BEGIN ' + 'PRIVATE KEY-----';
  const adversarial = `[stderr] ${beginPriv}\n${'A'.repeat(5000)}!\n`;
  const start = performance.now();
  const out = redactText(adversarial);
  const elapsedMs = performance.now() - start;

  assert.ok(out.includes('[REDACTED:private-key]'));
  assert.ok(elapsedMs < 100, `Expected linear-time PEM body check (<100ms), took ${elapsedMs.toFixed(1)}ms`);
});
