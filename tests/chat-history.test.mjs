import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
 normalizeSearchText,
 matchesSearchQuery,
 filterNavigationItems,
 searchMessages,
 mergeConversationMessages,
 sliceVisibleMessages,
 paginateMessages,
 createDraftStore,
 createHistoryRequestGuard,
 createHistoryPaginationState
} from '../dist/chat-history.mjs';

function memoryStorage(initial = {}) {
 const data = new Map(Object.entries(initial));
 return {
  getItem: key => (data.has(key) ? data.get(key) : null),
  setItem: (key, value) => data.set(key, String(value))
 };
}

test('normalizeSearchText and matchesSearchQuery ignore accents, case, and extra spaces', () => {
 assert.equal(normalizeSearchText('  Gestão   de   Reuniões  '), 'gestao de reunioes');
 assert.equal(normalizeSearchText(null), '');
 assert.equal(matchesSearchQuery('Relatório Financeiro — São Paulo', 'relatorio financeiro'), true);
 assert.equal(matchesSearchQuery('Ação imediata para revisão', 'acao imediata'), true);
 assert.equal(matchesSearchQuery('Café com código', 'cafe com codigo'), true);
 assert.equal(matchesSearchQuery('Resumo semanal', 'mensal'), false);
 assert.equal(matchesSearchQuery('Qualquer texto', '   '), true);
});

test('filterNavigationItems matches agents, channels, and threads with accent normalization', () => {
 const agents = [
  { id: 'gestao', name: 'Gestão Comercial' },
  { id: 'dev', name: 'Engenharia' }
 ];
 const channels = [
  { id: 'fin', name: 'Finanças' }
 ];
 const threads = [
  { id: 'thread:1', agentId: 'gestao', title: 'Revisão do orçamento' },
  { id: 'thread:2', agentId: 'dev', title: 'Deploy da API' }
 ];

 const byAccent = filterNavigationItems({ agents, channels, threads, query: 'orcamento' });
 assert.equal(byAccent.agents.length, 0);
 assert.equal(byAccent.channels.length, 0);
 assert.deepEqual(byAccent.threads.map(t => t.id), ['thread:1']);
 assert.equal(byAccent.totalMatches, 1);

 const byOwner = filterNavigationItems({ agents, channels, threads, query: 'gestao' });
 assert.deepEqual(byOwner.agents.map(a => a.id), ['gestao']);
 assert.deepEqual(byOwner.threads.map(t => t.id), ['thread:1']);
 assert.equal(byOwner.totalMatches, 2);

 const byChannel = filterNavigationItems({ agents, channels, threads, query: 'financas' });
 assert.deepEqual(byChannel.channels.map(c => c.id), ['fin']);
 assert.equal(byChannel.totalMatches, 1);
});

test('searchMessages finds matches across text, sender, card title, and attachments', () => {
 const messages = [
  { id: 'm1', text: 'Preparar apresentação para reunião', from: 'Você' },
  { id: 'm2', text: 'Segue anexo', attachments: [{ name: 'relatório-técnico.pdf' }] },
  { id: 'm3', text: 'Aprovação pendente', card: { title: 'Configuração de rotina' } },
  { id: 'm4', text: 'Tudo pronto' }
 ];

 assert.deepEqual(searchMessages(messages, 'reuniao').matches, ['m1']);
 assert.deepEqual(searchMessages(messages, 'relatorio-tecnico').matches, ['m2']);
 assert.deepEqual(searchMessages(messages, 'configuracao').matches, ['m3']);
 assert.deepEqual(searchMessages(messages, '').matches, []);
});

test('sliceVisibleMessages bounds rendered messages and shifts window for focused search matches', () => {
 const messages = Array.from({ length: 120 }, (_, i) => ({ id: `m${i + 1}`, text: `Msg ${i + 1}` }));

 const latest = sliceVisibleMessages(messages, { limit: 50 });
 assert.equal(latest.messages.length, 50);
 assert.equal(latest.messages[0].id, 'm71');
 assert.equal(latest.messages.at(-1).id, 'm120');
 assert.equal(latest.hiddenCount, 70);
 assert.equal(latest.totalCount, 120);

 const focused = sliceVisibleMessages(messages, { limit: 50, focusedMessageId: 'm20' });
 assert.equal(focused.messages.length, 50);
 assert.ok(focused.messages.some(m => m.id === 'm20'));
 assert.equal(focused.totalCount, 120);
});

test('createDraftStore preserves drafts across conversation switches and survives corrupt storage', () => {
 const storage = memoryStorage();
 const drafts = createDraftStore(storage);

 drafts.set('agent-a', 'Rascunho A');
 assert.equal(drafts.switchConversation('agent-a', 'thread:1', 'Rascunho A editado'), '');
 drafts.set('thread:1', 'Resposta na thread');
 assert.equal(drafts.switchConversation('thread:1', 'agent-a', 'Resposta na thread'), 'Rascunho A editado');

 // Clearing removes empty keys from storage
 drafts.clear('agent-a');
 assert.equal(drafts.get('agent-a'), '');
 assert.equal(Object.hasOwn(drafts.snapshot(), 'agent-a'), false);

 // Survives reload
 const reloaded = createDraftStore(storage);
 assert.equal(reloaded.get('thread:1'), 'Resposta na thread');

 // Resilient to corrupt or throwing storage
 const corrupt = createDraftStore(memoryStorage({ 'equipe-drafts': '{broken' }));
 assert.equal(corrupt.get('agent-a'), '');
 const broken = createDraftStore({
  getItem() { throw Error('denied'); },
  setItem() { throw Error('quota'); }
 });
 assert.equal(broken.set('agent-a', 'texto'), true);
 assert.equal(broken.get('agent-a'), 'texto');
});

test('createHistoryRequestGuard rejects stale and out-of-order async responses', () => {
 const guard = createHistoryRequestGuard();

 const req1 = guard.begin('agent-a');
 const req2 = guard.begin('agent-a');
 assert.equal(guard.isCurrent('agent-a', req1), false);
 assert.equal(guard.isCurrent('agent-a', req2), true);

 // Switching away invalidates in-flight request
 guard.invalidate('agent-a');
 assert.equal(guard.isCurrent('agent-a', req2), false);

 // Independent conversation token remains valid
 const reqB = guard.begin('agent-b');
 assert.equal(guard.isCurrent('agent-b', reqB), true);
});

test('createHistoryPaginationState guards concurrent loads and tracks visibility', () => {
 const pagination = createHistoryPaginationState(60);
 assert.equal(pagination.startLoad('agent-a'), true);
 assert.equal(pagination.startLoad('agent-a'), false);

 const done = pagination.finishLoad('agent-a', { receivedCount: 50, hasMore: false });
 assert.equal(done.loading, false);
 assert.equal(done.hasMore, false);
 assert.equal(done.visibleLimit, 110);

 pagination.startLoad('agent-a');
 const failed = pagination.failLoad('agent-a', new Error('timeout'));
 assert.equal(failed.loading, false);
 assert.equal(failed.error, 'timeout');

 pagination.startLoad('agent-a');
 pagination.cancelLoad('agent-a');
 assert.equal(pagination.get('agent-a').loading, false);
});

test('mergeConversationMessages deduplicates and preserves chronological order', () => {
 const merged = mergeConversationMessages(
  [{ id: 'm3', createdAt: '2026-12-29T10:03:00Z', text: 'terceira' }],
  [{ id: 'm1', createdAt: '2026-12-29T10:01:00Z', text: 'primeira' }],
  [
   { id: 'm2', createdAt: '2026-12-29T10:02:00Z', text: 'segunda' },
   { id: 'm3', createdAt: '2026-12-29T10:03:00Z', text: 'terceira atualizada' }
  ]
 );
 assert.deepEqual(merged.map(m => m.id), ['m1', 'm2', 'm3']);
 assert.equal(merged[2].text, 'terceira atualizada');
});

test('paginateMessages supports cursor pagination, limit clamping, and accent-normalized search', () => {
 const list = [
  { id: 'm1', text: 'Reunião inicial' },
  { id: 'm2', text: 'Análise de métricas' },
  { id: 'm3', text: 'Reunião de acompanhamento' },
  { id: 'm4', text: 'Conclusão do projeto' }
 ];

 const page1 = paginateMessages(list, { limit: 2 });
 assert.deepEqual(page1.messages.map(m => m.id), ['m3', 'm4']);
 assert.equal(page1.hasMore, true);
 assert.equal(page1.totalMatches, 4);

 const page2 = paginateMessages(list, { before: 'm3', limit: 2 });
 assert.deepEqual(page2.messages.map(m => m.id), ['m1', 'm2']);
 assert.equal(page2.hasMore, false);

 const search = paginateMessages(list, { query: 'reuniao', limit: 10 });
 assert.deepEqual(search.messages.map(m => m.id), ['m1', 'm3']);
 assert.equal(search.hasMore, false);
 assert.equal(search.totalMatches, 2);

 assert.throws(() => paginateMessages(list, { before: 'missing-id' }), /Cursor inválido/);
});

test('frontend and server integration wires chat history search, pagination, and accessibility', () => {
 const root = path.resolve(import.meta.dirname, '..');
 const html = fs.readFileSync(path.join(root, 'dist/index.html'), 'utf8');
 const app = fs.readFileSync(path.join(root, 'dist/app.js'), 'utf8');
 const css = fs.readFileSync(path.join(root, 'dist/style.css'), 'utf8');
 const server = fs.readFileSync(path.join(root, 'server.mjs'), 'utf8');

 assert.match(html, /id="chat-search-bar"[^>]*role="search"/);
 assert.match(html, /id="chat-search"[^>]*aria-controls="messages"/);
 assert.match(html, /id="chat-search-status"[^>]*aria-live="polite"/);
 assert.match(html, /id="agent-search-status"[^>]*aria-live="polite"/);

 assert.match(app, /from '\.\/chat-history\.mjs'/);
 assert.match(app, /historyGuard\.isCurrent/);
 assert.match(app, /draftStore\.switchConversation/);
 assert.match(app, /sliceVisibleMessages/);
 assert.match(app, /aria-busy/);
 assert.match(app, /aria-current/);

 assert.match(css, /\.chat-search/);
 assert.match(css, /\.message\.search-match-active/);

 assert.match(server, /from '\.\/dist\/chat-history\.mjs'/);
 assert.match(server, /paginateMessages\(list/);

 // Regression test (C1): every relative ./file.mjs import in dist/app.js must be served by server.mjs
 const appImports = [...app.matchAll(/from\s+['"]\.\/([^'"]+\.(?:mjs|js))['"]/g)].map(m => m[1]);
 assert.ok(appImports.includes('chat-history.mjs'));
 for (const mod of appImports) {
  assert.ok(server.includes(`'/${mod}':'${mod}'`), `server.mjs static allowlist missing /${mod}`);
 }
});
