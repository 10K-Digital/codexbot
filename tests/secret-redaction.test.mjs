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
