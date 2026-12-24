import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPush } from '../push.mjs';
import { validateCard, validateCardResponse } from '../smart-cards.mjs';
import { browserLaunchArgs } from '../browser-launch.mjs';
import { detectLanguage, translate } from '../dist/i18n.mjs';

test('push: recovers gracefully from corrupted or partial push.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-push-corrupt-'));
  try {
    fs.writeFileSync(path.join(dir, 'push.json'), '{not valid json', 'utf8');
    const push = createPush({ directory: dir, subject: 'mailto:test@example.com', state: { messages: [], jobs: [] } });
    assert.equal(typeof push.publicKey, 'string');
    assert.ok(push.publicKey.length > 10);
    assert.deepEqual(push.status(), { devices: 0 });

    // Also test partial JSON with valid vapid but missing subscriptions/reads
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'push.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'push.json'), JSON.stringify({ vapid: saved.vapid }), 'utf8');
    const push2 = createPush({ directory: dir, subject: 'mailto:test@example.com', state: { messages: [], jobs: [] } });
    assert.equal(push2.publicKey, saved.vapid.publicKey);
    assert.deepEqual(push2.status(), { devices: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('push: tick handles missing or non-array approvals, agents, and state collections', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-push-tick-'));
  try {
    const push = createPush({ directory: dir, subject: 'mailto:test@example.com', state: {} });
    await assert.doesNotReject(() => push.tick(null, undefined));
    await assert.doesNotReject(() => push.tick([], null));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('smart-cards: validateCard rejects array input and validateCardResponse rejects malformed cards cleanly', () => {
  assert.throws(() => validateCard([]), /Card inválido\./);
  assert.throws(() => validateCardResponse(null, { actionId: 'ok' }), /Card inválido\./);
  assert.throws(() => validateCardResponse(undefined, { actionId: 'ok' }), /Card inválido\./);
  assert.throws(() => validateCardResponse([], { actionId: 'ok' }), /Card inválido\./);
  assert.throws(() => validateCardResponse({ actions: null, blocks: [] }, { actionId: 'ok' }), /Card inválido\./);
  assert.throws(() => validateCardResponse({ actions: [], blocks: null }, { actionId: 'ok' }), /Card inválido\./);
});

test('browser-launch: browserLaunchArgs rejects invalid directory values', () => {
  assert.throws(() => browserLaunchArgs('', 9222), /Diretório do navegador inválido\./);
  assert.throws(() => browserLaunchArgs('   ', 9222), /Diretório do navegador inválido\./);
  assert.throws(() => browserLaunchArgs(null, 9222), /Diretório do navegador inválido\./);
  assert.throws(() => browserLaunchArgs('/tmp/chrome\0bad', 9222), /Diretório do navegador inválido\./);
  const args = browserLaunchArgs('/tmp/chrome-profile', 9222);
  assert.ok(args.includes('--user-data-dir=/tmp/chrome-profile'));
});

test('i18n: translate and detectLanguage handle null/non-iterable inputs safely', () => {
  assert.equal(translate('Olá {name}', 'pt', null), 'Olá {name}');
  assert.equal(translate('Olá {name}', 'pt', 'invalid'), 'Olá {name}');
  assert.equal(detectLanguage(null), 'en');
  assert.equal(detectLanguage('pt-BR'), 'en');
});
