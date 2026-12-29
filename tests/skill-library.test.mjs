import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeSearchText,
  normalizeCategory,
  computeContentHash,
  findDuplicateGroups,
  summarizeCategories,
  filterSkills,
  buildSkillPreview,
  createSkillPreviewLoader,
} from '../dist/skill-library.mjs';
import { management, publicSkill } from '../management.mjs';

function makeTempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexbot-skill-lib-'));
  fs.mkdirSync(path.join(dir, '.private'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.runtime'), { recursive: true });
  return dir;
}

test('normalizeSearchText strips accents, collapses whitespace, and lowercases', () => {
  assert.equal(normalizeSearchText('  Revisão   de Código  '), 'revisao de codigo');
  assert.equal(normalizeSearchText(null), '');
});

test('normalizeCategory handles native skills, defaults, and truncation', () => {
  assert.equal(normalizeCategory('', { native: true }), 'Nativa');
  assert.equal(normalizeCategory('  Operações  Diárias '), 'Operações Diárias');
  assert.equal(normalizeCategory('   '), 'Geral');
  assert.equal(normalizeCategory('a'.repeat(60)).length, 40);
});

test('computeContentHash normalizes whitespace/case and returns null for empty input', () => {
  const h1 = computeContentHash('# Título\r\nUse   passos   claros.\n');
  const h2 = computeContentHash('  # título\nuse passos claros.  ');
  const h3 = computeContentHash('# Outro conteúdo');
  assert.ok(h1 && h1.length === 16);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.equal(computeContentHash('   \n\t '), null);
});

test('findDuplicateGroups detects duplicate non-native skills and ignores native skills', () => {
  const hash = computeContentHash('Instruções repetidas');
  const skills = [
    { id: 'a', name: 'Skill A', native: false, contentHash: hash },
    { id: 'b', name: 'Skill B', native: false, contentHash: hash },
    { id: 'c', name: 'Skill C', native: false, contentHash: computeContentHash('Única') },
    { id: 'n1', name: 'Nativa 1', native: true, contentHash: hash },
    { id: 'n2', name: 'Nativa 2', native: true, contentHash: hash },
  ];
  const { groups, bySkillId } = findDuplicateGroups(skills);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].skillIds, ['a', 'b']);
  assert.deepEqual(bySkillId.get('a').peerNames, ['Skill B']);
  assert.deepEqual(bySkillId.get('b').peerNames, ['Skill A']);
  assert.equal(bySkillId.has('c'), false);
  assert.equal(bySkillId.has('n1'), false);
});

test('summarizeCategories and filterSkills support accent-insensitive search, category, and scopes', () => {
  const dupHash = computeContentHash('Mesmo texto');
  const skills = [
    { id: 'deploy', name: 'Publicação Segura', description: 'Checklist de deploy', category: 'Operações', native: false, contentHash: dupHash },
    { id: 'deploy-copy', name: 'Cópia de Deploy', description: 'Mesmo checklist', category: 'Operações', native: false, contentHash: dupHash },
    { id: 'code', name: 'Revisão de Código', description: 'Análise estática', category: 'Engenharia', native: false, contentHash: computeContentHash('Outro') },
    { id: 'native-1', name: 'Feedback Review', description: 'Interna', native: true, contentHash: null },
  ];

  const categories = summarizeCategories(skills);
  assert.deepEqual(categories, [
    { category: 'Engenharia', count: 1 },
    { category: 'Nativa', count: 1 },
    { category: 'Operações', count: 2 },
  ]);

  assert.deepEqual(
    filterSkills(skills, { query: 'revisao codigo' }).map(s => s.id),
    ['code']
  );
  assert.deepEqual(
    filterSkills(skills, { category: 'operacoes' }).map(s => s.id),
    ['deploy', 'deploy-copy']
  );
  assert.deepEqual(
    filterSkills(skills, { scope: 'agent', agentSkillIds: ['code'] }).map(s => s.id),
    ['code']
  );
  assert.deepEqual(
    filterSkills(skills, { scope: 'duplicates' }).map(s => s.id),
    ['deploy', 'deploy-copy']
  );
});

test('buildSkillPreview extracts heading, counts, and truncates long instructions', () => {
  const longText = '# Guia\n' + Array.from({ length: 20 }, (_, i) => `Linha ${i + 1}`).join('\n');
  const preview = buildSkillPreview(longText, { maxLines: 5, maxChars: 200 });
  assert.equal(preview.heading, 'Guia');
  assert.equal(preview.lineCount, 21);
  assert.equal(preview.truncated, true);
  assert.ok(preview.excerpt.endsWith('…'));

  const empty = buildSkillPreview('');
  assert.equal(empty.lineCount, 0);
  assert.equal(empty.truncated, false);
});

test('createSkillPreviewLoader caches, deduplicates concurrent loads, guards stale responses, and handles errors/retry', async () => {
  let calls = 0;
  let shouldFail = false;
  const loader = createSkillPreviewLoader(async id => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    if (shouldFail) throw new Error('Falha de rede');
    return { id, instructions: `Conteúdo de ${id} #${calls}`, contentHash: 'h1' };
  });

  const skill = { id: 's1', native: false, contentHash: 'h1' };
  const [r1, r2] = await Promise.all([loader.load(skill), loader.load(skill)]);
  assert.equal(calls, 1);
  assert.equal(r1.status, 'ready');
  assert.equal(r2.status, 'ready');

  // Cached hit when contentHash is unchanged
  const r3 = await loader.load(skill);
  assert.equal(calls, 1);
  assert.equal(r3.data.instructions, 'Conteúdo de s1 #1');

  // Cache miss when contentHash changes
  const r4 = await loader.load({ ...skill, contentHash: 'h2' });
  assert.equal(calls, 2);
  assert.equal(r4.status, 'ready');

  // Native skills are blocked without calling fetch
  const nativeRes = await loader.load({ id: 'codexbot-feedback-review', native: true, canRead: false });
  assert.equal(calls, 2);
  assert.equal(nativeRes.status, 'error');
  assert.match(nativeRes.error, /nativas/i);

  // Error state and retry
  shouldFail = true;
  loader.invalidate('s1');
  const errRes = await loader.load(skill);
  assert.equal(errRes.status, 'error');
  assert.equal(errRes.error, 'Falha de rede');

  shouldFail = false;
  const retryRes = await loader.load(skill, { force: true });
  assert.equal(retryRes.status, 'ready');
  assert.match(retryRes.data.instructions, /Conteúdo de s1/);
});

test('management integration: saves categories, computes contentHash, detects duplicates, and protects native skills', () => {
  const root = makeTempRoot();
  try {
    const catalog = { agents: [], skills: [], routines: [] };
    const state = { channels: [], routines: [], messageThreads: [], jobs: [] };
    const manage = management({
      catalog,
      state,
      root,
      persist: () => {},
      byAgent: new Map(),
      resetAgent: () => {},
    });

    const s1 = manage.skill({
      name: 'Checklist Deploy',
      description: 'Passos de publicação',
      category: 'Operações',
      instructions: '# Deploy\n1. Rodar testes\n2. Publicar',
    });
    const s2 = manage.skill({
      name: 'Checklist Release',
      description: 'Cópia dos passos',
      category: 'Operações',
      instructions: '  # deploy\r\n1.   rodar testes\n2. publicar  ',
    });
    manage.installNativeSkill({
      name: 'codexbot-feedback-review',
      description: 'Skill nativa',
      instructions: '# Interno',
    });

    assert.equal(s1.category, 'Operações');
    assert.ok(s1.contentHash);
    assert.equal(s1.contentHash, s2.contentHash);

    const listed = manage.listSkills();
    const nativeEntry = listed.find(s => s.id === 'codexbot-feedback-review');
    assert.equal(nativeEntry.native, true);
    assert.equal(nativeEntry.category, 'Nativa');
    assert.equal(nativeEntry.contentHash, null);

    const { groups } = findDuplicateGroups(listed);
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].skillIds.sort(), ['checklist-deploy', 'checklist-release']);

    // Invalid category type is rejected
    assert.throws(
      () => manage.skill({ name: 'Ruim', description: 'Desc', category: 123, instructions: 'Texto' }),
      /Categoria inválida/
    );

    // Deleting SKILL.md on disk yields clean error on readSkill
    fs.unlinkSync(catalog.skills.find(s => s.id === 'checklist-deploy').path);
    assert.throws(() => manage.readSkill('checklist-deploy'), /não estão disponíveis/);
    assert.equal(publicSkill(catalog.skills[0]).category, 'Operações');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('summarizeCategories merges accent-equivalent categories consistently with filterSkills', () => {
  const skills = [
    { id: 's1', name: 'A', description: 'd', category: 'Código', native: false },
    { id: 's2', name: 'B', description: 'd', category: 'codigo', native: false },
  ];
  const summary = summarizeCategories(skills);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].count, 2);
  assert.equal(filterSkills(skills, { category: summary[0].category }).length, 2);
});

test('createSkillPreviewLoader starts a new request when contentHash changes mid-flight and ignores stale response', async () => {
  const resolvers = [];
  const loader = createSkillPreviewLoader(id => new Promise(resolve => {
    resolvers.push(resolve);
  }));

  const p1 = loader.load({ id: 's1', native: false, contentHash: 'h1' });
  const p2 = loader.load({ id: 's1', native: false, contentHash: 'h2' });
  await Promise.resolve();
  assert.equal(resolvers.length, 2);

  // Resolve newer request first, then older stale request
  resolvers[1]({ id: 's1', instructions: 'Versão nova', contentHash: 'h2' });
  const r2 = await p2;
  assert.equal(r2.status, 'ready');
  assert.equal(r2.data.instructions, 'Versão nova');

  resolvers[0]({ id: 's1', instructions: 'Versão antiga', contentHash: 'h1' });
  await p1;
  const current = loader.getState('s1');
  assert.equal(current.status, 'ready');
  assert.equal(current.data.instructions, 'Versão nova');
  assert.equal(current.hash, 'h2');
});

test('management preserves existing category when omitted and clears it when explicitly empty', () => {
  const root = makeTempRoot();
  try {
    const catalog = { agents: [], skills: [], routines: [] };
    const state = { channels: [], routines: [], messageThreads: [], jobs: [] };
    const manage = management({
      catalog,
      state,
      root,
      persist: () => {},
      byAgent: new Map(),
      resetAgent: () => {},
    });

    const created = manage.skill({
      name: 'Deploy',
      description: 'Passos',
      category: 'Operações',
      instructions: 'Passo 1',
    });
    const updatedWithoutCategory = manage.skill({
      id: created.id,
      name: 'Deploy',
      description: 'Passos atualizados',
      instructions: 'Passo 1 e 2',
    });
    assert.equal(updatedWithoutCategory.category, 'Operações');

    const clearedCategory = manage.skill({
      id: created.id,
      name: 'Deploy',
      description: 'Passos atualizados',
      category: '',
      instructions: 'Passo 1 e 2',
    });
    assert.equal(clearedCategory.category, 'Geral');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server.mjs exposes /skill-library.mjs in static allowlist for browser import', () => {
  const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.mjs'), 'utf8');
  assert.match(serverSource, /'\/skill-library\.mjs'\s*:\s*'skill-library\.mjs'/);
});

test('createSkillPreviewLoader tracks requestedHash to avoid reload loops when API returns a newer hash', async () => {
  let calls = 0;
  const loader = createSkillPreviewLoader(async id => {
    calls += 1;
    return { id, instructions: 'Atualizado no disco', contentHash: 'h-new' };
  });

  const catalogSkill = { id: 's1', native: false, contentHash: 'h-old' };
  const first = await loader.load(catalogSkill);
  assert.equal(calls, 1);
  assert.equal(first.hash, 'h-new');
  assert.equal(first.requestedHash, 'h-old');

  // Re-loading with the same stale catalog entry reuses cache without looping
  const second = await loader.load(catalogSkill);
  assert.equal(calls, 1);
  assert.equal(second.data.instructions, 'Atualizado no disco');
});
