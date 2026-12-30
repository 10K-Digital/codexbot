import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createA2A } from '../a2a.mjs';
import { createBuzzAcp, parseRoute } from '../buzz-acp.mjs';

function createMockRes() {
  const ee = new EventEmitter();
  let body = '';
  const chunks = [];
  const res = Object.assign(ee, {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    statusCode: 0,
    writeHead(code) {
      this.statusCode = code;
      this.headersSent = true;
    },
    flushHeaders() {},
    write(chunk) {
      chunks.push(String(chunk));
      body += String(chunk);
      return true;
    },
    end(chunk = '') {
      if (chunk) {
        chunks.push(String(chunk));
        body += String(chunk);
      }
      this.writableEnded = true;
    },
    close() {
      this.destroyed = true;
      this.emit('close');
    }
  });
  Object.defineProperties(res, {
    body: { get: () => body },
    chunks: { get: () => chunks },
    json: { get: () => JSON.parse(body) }
  });
  return res;
}

function makeA2AFixture(limits = {}) {
  const catalog = { agents: [{ id: 'gm', name: 'General', description: 'GM' }] };
  const state = { jobs: [], messages: [] };
  const principal = { id: 'p1', agentIds: ['gm'] };
  let persistCalls = 0;
  const a2a = createA2A({
    catalog,
    state,
    enqueue(agentId, text, meta) {
      const job = {
        id: 'job-' + (state.jobs.length + 1),
        agentId,
        text,
        status: 'queued',
        createdAt: new Date().toISOString(),
        a2a: meta.a2a
      };
      state.jobs.push(job);
      return job;
    },
    persist() {
      persistCalls++;
    },
    cancel: async job => {
      job.status = 'interrupted';
      job.finishedAt = new Date().toISOString();
    },
    answerInput: async (job, text) => {
      job.lastAnswer = text;
      job.status = 'completed';
      job.finishedAt = new Date().toISOString();
    },
    pendingFor: job => (job.status === 'waiting' ? [{ method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q1', question: 'Confirmar?' }] } }] : []),
    attachments: { upload: async () => ({ id: 'att-1' }) },
    baseUrl: 'http://127.0.0.1:4320',
    limits
  });
  const callRpc = async (payload, res = createMockRes(), p = principal) => {
    await a2a.handle(
      { method: 'POST', headers: {} },
      res,
      { agentId: 'gm', legacy: false, card: false },
      p,
      async () => payload
    );
    return res;
  };
  return { a2a, state, principal, callRpc, getPersistCalls: () => persistCalls };
}

test('a2a: rejects malformed params, parts, configuration and pageToken cleanly', async () => {
  const { callRpc } = makeA2AFixture({ maxWaitMs: 25, waitPollMs: 5 });

  const badParams = await callRpc({ jsonrpc: '2.0', id: 1, method: 'ListTasks', params: ['not-an-object'] });
  assert.equal(badParams.json.error.code, -32602);
  assert.match(badParams.json.error.message, /params deve ser um objeto/i);

  const badPart = await callRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'SendMessage',
    params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [null] } }
  });
  assert.equal(badPart.json.error.code, -32005);
  assert.doesNotMatch(badPart.json.error.message, /Cannot read properties/);

  const badConfig = await callRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'SendMessage',
    params: {
      message: { messageId: 'm2', role: 'ROLE_USER', parts: [{ text: 'oi' }] },
      configuration: { acceptedOutputModes: 'text/plain' }
    }
  });
  assert.equal(badConfig.json.error.code, -32602);

  const badToken = await callRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'ListTasks',
    params: { pageToken: '1e5' }
  });
  assert.equal(badToken.json.error.code, -32602);

  const badId = await callRpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'GetTask',
    params: { id: 12345 }
  });
  assert.equal(badId.json.error.code, -32602);

  // Optional null / empty fields remain accepted for client compatibility (M1)
  const okNullFields = await callRpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'SendMessage',
    params: {
      message: { messageId: 'm-opt', role: 'ROLE_USER', taskId: '', contextId: null, parts: [{ text: 'ok' }] },
      configuration: null
    }
  });
  assert.equal(okNullFields.json.error, undefined);
  assert.equal(okNullFields.json.result.task.status.state, 'TASK_STATE_SUBMITTED');

  const okListNulls = await callRpc({
    jsonrpc: '2.0',
    id: 7,
    method: 'ListTasks',
    params: { contextId: null, status: null, pageToken: null, statusTimestampAfter: null }
  });
  assert.equal(okListNulls.json.error, undefined);
});

test('a2a: validates input-required reply parts and length limit', async () => {
  const { state, callRpc } = makeA2AFixture();
  state.jobs.push({
    id: 'job-wait',
    agentId: 'gm',
    status: 'waiting',
    createdAt: new Date().toISOString(),
    a2a: { principal: 'p1', contextId: 'ctx-1', messageId: 'm0', fingerprint: 'fp0' }
  });

  const nonText = await callRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'SendMessage',
    params: {
      message: { messageId: 'm-reply-1', role: 'ROLE_USER', taskId: 'job-wait', parts: [null] },
      configuration: { returnImmediately: true }
    }
  });
  assert.equal(nonText.json.error.code, -32005);

  const tooLong = await callRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'SendMessage',
    params: {
      message: { messageId: 'm-reply-2', role: 'ROLE_USER', taskId: 'job-wait', parts: [{ text: 'x'.repeat(32001) }] },
      configuration: { returnImmediately: true }
    }
  });
  assert.equal(tooLong.json.error.code, -32602);
});

test('a2a: wait respects maxWaitMs timeout and immediate client disconnect', async () => {
  const { callRpc } = makeA2AFixture({ maxWaitMs: 40, waitPollMs: 10 });
  const t0 = Date.now();
  const res = await callRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'SendMessage',
    params: { message: { messageId: 'm-timeout', role: 'ROLE_USER', parts: [{ text: 'oi' }] } }
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.json.result.task.status.state, 'TASK_STATE_SUBMITTED');
  assert.ok(elapsed < 500, `expected bounded wait, got ${elapsed}ms`);

  const { callRpc: callRpcLong } = makeA2AFixture({ maxWaitMs: 5000, waitPollMs: 100 });
  const resClose = createMockRes();
  const tClose = Date.now();
  const p = callRpcLong(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'SendMessage',
      params: { message: { messageId: 'm-close', role: 'ROLE_USER', parts: [{ text: 'oi' }] } }
    },
    resClose
  );
  setTimeout(() => resClose.close(), 15);
  await p;
  const closeElapsed = Date.now() - tClose;
  assert.ok(closeElapsed < 250, `expected immediate disconnect wakeup, got ${closeElapsed}ms`);
});

test('a2a: stream enforces concurrency limits and cleans up on close/timeout', async () => {
  const { state, callRpc } = makeA2AFixture({
    maxConcurrentStreams: 1,
    maxStreamsPerPrincipal: 1,
    maxStreamMs: 80,
    streamPollMs: 20
  });
  state.jobs.push({
    id: 'job-stream',
    agentId: 'gm',
    status: 'running',
    createdAt: new Date().toISOString(),
    a2a: { principal: 'p1', contextId: 'ctx-s', messageId: 'ms', fingerprint: 'fps' }
  });

  const res1 = createMockRes();
  const p1 = callRpc({ jsonrpc: '2.0', id: 1, method: 'SubscribeToTask', params: { id: 'job-stream' } }, res1);
  // Wait a tick so stream 1 is active
  await new Promise(r => setTimeout(r, 10));

  const res2 = await callRpc({ jsonrpc: '2.0', id: 2, method: 'SubscribeToTask', params: { id: 'job-stream' } });
  assert.equal(res2.json.error.code, -32099);

  // SendStreamingMessage checks stream capacity BEFORE enqueueing work (L2)
  const jobsBefore = state.jobs.length;
  const resSendStream = await callRpc({
    jsonrpc: '2.0',
    id: 20,
    method: 'SendStreamingMessage',
    params: { message: { messageId: 'm-stream-over', role: 'ROLE_USER', parts: [{ text: 'oi' }] } }
  });
  assert.equal(resSendStream.json.error.code, -32099);
  assert.equal(state.jobs.length, jobsBefore);

  res1.close();
  await p1;

  // After stream 1 closes, a new stream succeeds and ends at maxStreamMs
  const res3 = await callRpc({ jsonrpc: '2.0', id: 3, method: 'SubscribeToTask', params: { id: 'job-stream' } });
  assert.equal(res3.statusCode, 200);
  assert.equal(res3.writableEnded, true);
});

test('a2a: retention is opt-in by default and prunes per-principal when enabled', async () => {
  // Default (opt-in disabled): completed tasks are preserved
  const defaultFx = makeA2AFixture();
  defaultFx.state.jobs.push({
    id: 'old-default',
    agentId: 'gm',
    status: 'completed',
    createdAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    finishedAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
    a2a: { principal: 'p1', contextId: 'c-old', messageId: 'm-old', fingerprint: 'f-old' }
  });
  assert.equal(defaultFx.a2a.pruneCompletedTasks(), 0);
  assert.equal(defaultFx.state.jobs.length, 1);

  const { state, callRpc, getPersistCalls } = makeA2AFixture({
    maxCompletedTasks: 2,
    completedTaskTtlMs: 60_000
  });
  const now = Date.now();
  // Non-A2A job must never be pruned
  state.jobs.push({ id: 'owner-job', agentId: 'gm', status: 'completed', createdAt: new Date(now - 999_999).toISOString(), finishedAt: new Date(now - 999_999).toISOString() });
  // Active A2A job must never be pruned
  state.jobs.push({ id: 'active-a2a', agentId: 'gm', status: 'running', createdAt: new Date(now - 999_999).toISOString(), a2a: { principal: 'p1', contextId: 'c0', messageId: 'm0', fingerprint: 'f0' } });
  // Another principal's completed job must not be evicted by p1's quota
  state.jobs.push({ id: 'p2-done', agentId: 'gm', status: 'completed', createdAt: new Date(now - 5000).toISOString(), finishedAt: new Date(now - 5000).toISOString(), a2a: { principal: 'p2', contextId: 'cp2', messageId: 'mp2', fingerprint: 'fp2' } });
  // Expired A2A job
  state.jobs.push({ id: 'expired-a2a', agentId: 'gm', status: 'completed', createdAt: new Date(now - 120_000).toISOString(), finishedAt: new Date(now - 120_000).toISOString(), a2a: { principal: 'p1', contextId: 'c1', messageId: 'm1', fingerprint: 'f1' } });
  // 3 recent completed A2A jobs for p1 (only 2 newest should remain)
  for (let i = 1; i <= 3; i++) {
    state.jobs.push({
      id: 'done-' + i,
      agentId: 'gm',
      status: 'completed',
      createdAt: new Date(now - (4 - i) * 1000).toISOString(),
      finishedAt: new Date(now - (4 - i) * 1000).toISOString(),
      a2a: { principal: 'p1', contextId: 'c' + i, messageId: 'md' + i, fingerprint: 'fd' + i }
    });
    state.messages.push({ id: 'msg-done-' + i, jobId: 'done-' + i, role: 'assistant', text: 'ok ' + i });
  }
  state.messages.push({ id: 'msg-expired', jobId: 'expired-a2a', role: 'assistant', text: 'old' });

  await callRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'SendMessage',
    params: { message: { messageId: 'm-new', role: 'ROLE_USER', parts: [{ text: 'hello' }] }, configuration: { returnImmediately: true } }
  });

  const ids = new Set(state.jobs.map(j => j.id));
  assert.ok(ids.has('owner-job'));
  assert.ok(ids.has('active-a2a'));
  assert.ok(ids.has('p2-done'));
  assert.ok(!ids.has('expired-a2a'));
  assert.ok(!ids.has('done-1'));
  assert.ok(ids.has('done-2'));
  assert.ok(ids.has('done-3'));
  assert.ok(!state.messages.some(m => m.jobId === 'expired-a2a' || m.jobId === 'done-1'));
  assert.ok(getPersistCalls() >= 1);
});

test('a2a: truncates oversized artifacts defensively', async () => {
  const { a2a, state } = makeA2AFixture({ maxArtifactChars: 20 });
  const job = {
    id: 'job-big',
    agentId: 'gm',
    status: 'completed',
    createdAt: new Date().toISOString(),
    a2a: { principal: 'p1', contextId: 'ctx-big', messageId: 'mb', fingerprint: 'fb' }
  };
  state.jobs.push(job);
  state.messages.push({ id: 'm1', jobId: 'job-big', role: 'assistant', text: 'a'.repeat(50) });
  const t = a2a.task(job, false, 0);
  assert.equal(t.artifacts[0].parts[0].text, 'a'.repeat(20) + '\n…[truncado]');
});

test('buzz-acp: enforces maxSessions, line limit, polling timeout and publish timeout', async () => {
  const outputs = [];
  let cancelCalled = false;
  const acp = createBuzzAcp({
    readToken: () => 'fake-token',
    output: x => outputs.push(x),
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.method === 'SendMessage') {
        return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { task: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_WORKING' } } } }) };
      }
      if (body.method === 'GetTask') {
        return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_WORKING' } } }) };
      }
      if (body.method === 'CancelTask') {
        cancelCalled = true;
        return { ok: true, text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { id: 't1', status: { state: 'TASK_STATE_CANCELED' } } }) };
      }
      return { ok: false, text: async () => 'bad' };
    },
    limits: { maxSessions: 2, maxLineBytes: 128, pollIntervalMs: 10, maxPollMs: 35 }
  });

  // Oversized line rejected cleanly
  await acp.handleLine('x'.repeat(200));
  assert.equal(outputs.at(-1).error.code, -32600);

  // maxSessions evicts oldest idle session
  const s1 = await acp.handle({ method: 'session/new' });
  const s2 = await acp.handle({ method: 'session/new' });
  const s3 = await acp.handle({ method: 'session/new' });
  assert.equal(acp.sessions.size, 2);
  assert.equal(acp.sessions.has(s1.sessionId), false);
  assert.equal(acp.sessions.has(s2.sessionId), true);
  assert.equal(acp.sessions.has(s3.sessionId), true);

  // Polling timeout does NOT cancel legitimate running task, emits update with task ID and releases busy flag (H2)
  const promptRes = await acp.handle({ method: 'session/prompt', params: { sessionId: s3.sessionId, prompt: [{ type: 'text', text: 'oi' }] } });
  assert.equal(promptRes.stopReason, 'end_turn');
  assert.equal(cancelCalled, false);
  assert.match(outputs.at(-1).params.update.content.text, /t1/);
  assert.equal(acp.sessions.get(s3.sessionId).busy, false);

  // parseRoute still parses valid context blocks
  const route = parseRoute('<context>\nChannel: (#12345678-1234-1234-1234-1234567890ab)\n</context>\nhello');
  assert.equal(route.channel, '12345678-1234-1234-1234-1234567890ab');
});

test('buzz-acp: handles non-JSON executor response and publish child timeout', async () => {
  const acpBadJson = createBuzzAcp({
    readToken: () => 'fake-token',
    output: () => {},
    fetchImpl: async () => ({ ok: true, text: async () => '<html>502 Bad Gateway</html>' })
  });
  const s = await acpBadJson.handle({ method: 'session/new' });
  await assert.rejects(
    () => acpBadJson.handle({ method: 'session/prompt', params: { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'oi' }] } }),
    /Resposta inválida do executor/
  );

  const signals = [];
  const acpSlowPublish = createBuzzAcp({
    readToken: () => 'fake-token',
    env: { BUZZ_RELAY_URL: 'https://relay.invalid', BUZZ_PRIVATE_KEY: 'synthetic' },
    output: () => {},
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      return {
        ok: true,
        text: async () => JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { task: { id: 't2', contextId: 'c2', status: { state: 'TASK_STATE_COMPLETED' }, artifacts: [{ parts: [{ text: 'ok' }] }] } }
        })
      };
    },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { end() {} };
      child.kill = sig => { signals.push(sig); };
      return child;
    },
    limits: { publishTimeoutMs: 25, killGraceMs: 25 }
  });
  const s2 = await acpSlowPublish.handle({ method: 'session/new' });
  await assert.rejects(
    () => acpSlowPublish.handle({
      method: 'session/prompt',
      params: {
        sessionId: s2.sessionId,
        prompt: [{ type: 'text', text: '<context>\nChannel: 12345678-1234-1234-1234-1234567890ab\n</context>\noi' }]
      }
    }),
    /Tempo limite ao publicar/
  );
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
});
