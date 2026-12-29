import test from 'node:test';
import assert from 'node:assert/strict';
import {attention} from '../dist/connection.mjs';
import {contextWindow, searchHistory} from '../context.mjs';

test('attention preserves unread, pending cards, approvals and waiting deduplication on large state', () => {
 const jobs = [];
 const messages = [];
 const base = Date.parse('2026-12-01T00:00:00.000Z');
 for (let i = 0; i < 400; i++) {
  const agentId = `agent-${i % 10}`;
  jobs.push({
   id: `job-${i}`,
   agentId,
   conversationId: agentId,
   status: i === 398 ? 'waiting' : i === 399 ? 'waiting' : 'completed',
   createdAt: new Date(base + i * 1000).toISOString(),
   finishedAt: new Date(base + i * 1000 + 500).toISOString(),
  });
  messages.push({
   id: `msg-${i}`,
   agentId,
   conversationId: agentId,
   jobId: `job-${i}`,
   role: 'assistant',
   text: `Reply ${i}`,
   createdAt: new Date(base + i * 1000 + 200).toISOString(),
  });
 }
 // Add a thread message with a pending card for agent-0
 messages.push({
  id: 'msg-card',
  agentId: 'agent-0',
  conversationId: 'thread:root-1',
  jobId: 'job-398',
  role: 'assistant',
  text: '',
  card: {id: 'c1', title: 'Confirm', actions: [{id: 'ok', label: 'OK'}]},
  createdAt: new Date(base + 500000).toISOString(),
 });
 // Approval without jobId for agent-9 (covers job-399 which is waiting)
 const approvals = [{id: 'app-1', agentId: 'agent-9', conversationId: 'agent-9'}];
 const state = {jobs, messages, approvals};
 const seen = {'agent-0': new Date(base + 380000).toISOString(), 'agent-9': new Date(base + 500000).toISOString()};

 const a0 = attention(state, 'agent-0', seen, true);
 assert.equal(a0.unread, 2); // job-380 (finishedAt 380500 > 380000) and job-390 (390500 > 380000)
 assert.equal(a0.tasks, 1); // pending card on thread:root-1
 assert.equal(a0.approvals, 0);
 assert.equal(a0.total, 3);

 const a9 = attention(state, 'agent-9', seen, false);
 assert.equal(a9.approvals, 1);
 assert.equal(a9.tasks, 0); // job-399 is deduplicated by approval without jobId
 assert.equal(a9.unread, 0);
 assert.equal(a9.total, 1);
});

test('searchHistory and contextWindow preserve exact pagination and counts on long conversations', () => {
 const messages = [];
 for (let i = 0; i < 600; i++) {
  messages.push({
   id: `m-${i}`,
   agentId: 'gm',
   role: i % 2 === 0 ? 'user' : 'assistant',
   text: i % 10 === 0 ? `Alpha Beta entry number ${i}` : `Regular message ${i}`,
   createdAt: new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 1000).toISOString(),
  });
 }
 // Add a streaming message that must be ignored
 messages.push({id: 'm-stream', agentId: 'gm', role: 'assistant', text: 'Alpha Beta streaming', streaming: true, createdAt: '2026-12-02T00:00:00.000Z'});

 const page1 = searchHistory(messages, {query: 'ALPHA beta', limit: 3});
 assert.deepEqual(page1.results.map(r => r.id), ['m-590', 'm-580', 'm-570']);
 assert.equal(page1.hasMore, true);
 assert.equal(page1.nextBefore, 'm-570');

 const page2 = searchHistory(messages, {query: 'alpha BETA', before: page1.nextBefore, limit: 3});
 assert.deepEqual(page2.results.map(r => r.id), ['m-560', 'm-550', 'm-540']);
 assert.equal(page2.hasMore, true);

 assert.throws(() => searchHistory(messages, {before: 'm-stream'}), /Cursor inválido/);

 const ctx = contextWindow(messages);
 assert.equal(ctx.included, 12);
 assert.equal(ctx.omitted, 588);
 assert.match(ctx.text, /m-599/);
 assert.doesNotMatch(ctx.text, /m-stream/);
});
