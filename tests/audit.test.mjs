import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import * as helpers from '../lib/headless-utils.mjs';
import * as account from '../lib/account-state.mjs';
import { classifyHref } from '../src/markdown-renderer.js';
import { computeBlockSignature } from '../src/message-model.js';
import { quotaWindows } from '../src/quota-model.js';
import { buildInlineRunCardHtml } from '../lib/run-card.mjs';

const root = path.resolve(import.meta.dirname, '..');
const tempDirs = [];
test.after(() => { for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true }); });
const source = fs.readFileSync(path.join(root, 'lib/codex-rpc.mjs'), 'utf8')
  .replace(/^import[\s\S]*?from '[^']+';\r?\n/gm, '').replace(/^export /gm, '');
function fixture({ failSpawn = false, verify } = {}) {
  let child;
  let onRequest;
  const messages = [];
  const spawn = () => {
    child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.stdin = new EventEmitter(); child.stdin.writable = true;
    child.kill = () => { child.killed = true; };
    child.stdin.write = (line, callback) => {
      const msg = JSON.parse(line); messages.push(msg);
      if (failSpawn) return;
      if (!msg.method || msg.id == null) return;
      queueMicrotask(async () => {
        let result = {};
        if (onRequest) { const custom = await onRequest(msg); if (custom === false) return; if (custom !== undefined) result = custom; }
        if (msg.method === 'initialize') result = { userAgent: 'codex/1.0.0' };
        else if (msg.method === 'model/list') result = { data: [] };
        else if (msg.method === 'thread/list') result = { data: [], nextCursor: null };
        child.stdout.emit('data', Buffer.from(JSON.stringify(result?.fixtureError ? { id: msg.id, error: { code: -32000, message: result.fixtureError } } : { id: msg.id, result }) + '\n'));
        callback?.();
      });
      return true;
    };
    if (failSpawn) queueMicrotask(() => child.emit('error', new Error('fixture ENOENT')));
    return child;
  };
  const Manager = vm.runInNewContext(source + '\nCodexRuntimeManager;', {
    fs, os, path, crypto, spawn, StringDecoder, Buffer, process, console,
    Date, setTimeout, clearTimeout, AbortController, ...helpers, ...account,
    runVerifyCommand: verify || (async () => ({ ok: false, exitCode: 1, output: 'fixture failure' })),
  });
  // In-memory configuration; no reads or writes to the user's Codex threads/config.
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-audit-test-'));
  tempDirs.push(dataDir);
  const manager = new Manager(dataDir);
  manager.getConfig = () => ({ cwd: root, model: 'test', effort: 'medium', runtimeSource: 'auto', lastThreadId: '', sandbox: 'read-only' });
  return { manager, messages, setRequest(fn) { onRequest = fn; }, notify(method, params) {
    child.stdout.emit('data', Buffer.from(JSON.stringify({ method, params }) + '\n'));
  } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('quota labels use actual window lengths and reject invalid usage', () => {
  const windows = quotaWindows({ primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 108, windowDurationMins: 1440 } });
  assert.equal(windows[0].label, '5 小时窗口'); assert.equal(windows[0].remaining, 88);
  assert.equal(windows[1].label, '1 天窗口'); assert.equal(windows[1].used, 100);
  assert.match(windows[0].resetLabel, /2027/);
  assert.equal(quotaWindows({ primary: { usedPercent: '50' } }).length, 0);
  assert.equal(quotaWindows({ primary: { usedPercent: 4 } })[0].label, '主窗口');
});

test('subscription dates are validated and identify cached JWT source', () => {
  const sub = account.subscriptionFromClaims({ exp: 123, 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_subscription_active_until: 'invalid' } });
  assert.equal(sub.activeUntil, ''); assert.equal(sub.remainingMs, null); assert.equal(sub.source, 'local-id-token');
});

test('scope auditing accepts dot-prefixed filenames and rejects parent escapes', () => {
  assert.deepEqual(helpers.findOutOfScopeFiles(['..notes', '../outside', 'src/a.js'], root, ['**']), ['../outside']);
  assert.deepEqual(helpers.findOutOfScopeFiles(['src/a.js', 'other.js'], root, ['src/**']), ['other.js']);
});

test('JWTs are removed from output', () => {
  const secret = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.signature';
  assert.equal(helpers.redactSensitiveText(secret), '[REDACTED_JWT]');
});

test('account refresh is coalesced, throttled, multi-bucket, and notification-safe', async () => {
  const f = fixture(); const m = f.manager;
  f.setRequest(msg => msg.method === 'account/rateLimits/read' ? {
    rateLimits: { limitId: 'codex', primary: { usedPercent: 20 }, planType: 'plus' },
    rateLimitsByLimitId: { model: { limitId: 'model', secondary: { usedPercent: 80 } } },
  } : msg.method === 'account/read' ? { account: { type: 'chatgpt', planType: 'plus' } } : undefined);
  await m.ensureRunning();
  assert.equal(m.rateLimits.primary.usedPercent, 20); assert.ok(m.rateLimitsByLimitId.model);
  const count = f.messages.length;
  await Promise.all([m.refreshAccount(), m.refreshAccount()]); assert.equal(f.messages.length, count);
  f.notify('account/rateLimits/updated', { rateLimits: { limitId: 'model', primary: { usedPercent: 40 }, planType: null } });
  assert.equal(m.rateLimits.primary.usedPercent, 20); assert.equal(m.rateLimitsByLimitId.model.secondary.usedPercent, 80);
  f.notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 30 }, planType: null } });
  assert.equal(m.rateLimits.planType, 'plus'); assert.equal(m.rateLimits.primary.usedPercent, 30);
  let release;
  f.setRequest(msg => msg.method === 'account/rateLimits/read' ? new Promise(r => { release = r; }) : {});
  const pending = m.refreshAccount({ force: true }); await tick();
  f.notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 45 } } });
  release({ rateLimits: { limitId: 'codex', primary: { usedPercent: 1 } } }); await pending;
  assert.equal(m.rateLimits.primary.usedPercent, 45);
  m.stop(); assert.equal(m.rateLimits, null); assert.equal(m.live.pendingApproval, null);
});

test('spawn failures reject startup and clear pending requests', async () => {
  const f = fixture({ failSpawn: true });
  await assert.rejects(f.manager.ensureRunning());
  assert.equal(f.manager.pendingRequests.size, 0); assert.equal(f.manager.proc, null);
});

test('approvals for background threads receive a response', async () => {
  const f = fixture(); await f.manager.ensureRunning();
  f.manager.activeThread = { id: 'panel' };
  f.notify('item/commandExecution/requestApproval', { threadId: 'other' });
  // Inject a server request rather than a notification.
  // The child response channel is exercised through the same stream parser below.
  f.manager.proc.stdout.emit('data', Buffer.from(JSON.stringify({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'other' } }) + '\n'));
  assert.equal(f.messages.find(x => x.id === 900).result.decision, 'decline'); f.manager.stop();
});

test('headless completion cannot clear panel state and cancellation settles waiter', async () => {
  const f = fixture(); const m = f.manager; await m.ensureRunning();
  m.activeThread = { id: 'thread' }; m.live.isStreaming = true; m.live.activeTurnId = 'panel-turn';
  m.headlessTurns.add('background');
  let completed;
  m.turnWaiters.set('background', { timer: setTimeout(() => {}, 10000), resolve: value => { completed = value; }, items: [] });
  f.notify('turn/completed', { threadId: 'thread', turn: { id: 'background', status: 'completed' } });
  assert.ok(completed); assert.equal(m.live.isStreaming, true); assert.equal(m.live.activeTurnId, 'panel-turn');
  let cancelled;
  m.headlessJobs.set('job', { jobId: 'job', status: 'running', threadId: 'other', turnId: 'cancel-turn', createdAt: Date.now() });
  m.jobRuntime.set('job', { controller: new AbortController(), turnActive: true, started: true });
  m.turnWaiters.set('cancel-turn', { timer: setTimeout(() => {}, 10000), resolve: value => { cancelled = value; }, items: [] });
  await m.cancelHeadlessJob('job'); assert.equal(cancelled.turn.status, 'interrupted'); assert.equal(m.getHeadlessJob('job').status, 'cancelled');
  m.stop();
});

test('run card initializes with SDK protocol, ignores foreign messages, and cannot switch jobs', async () => {
  const html = buildInlineRunCardHtml({ title: '</script><b>title', statusToolName: 'status', initialSnapshot: { jobId: 'wanted', status: 'running' } });
  assert.ok(html.includes('&lt;/script&gt;')); assert.equal((html.match(/<\/script>/g) || []).length, 1);
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1]; new vm.Script(script);
  let handler; const sent = []; const element = { innerHTML: '' }; const parent = { postMessage: msg => sent.push(msg) };
  vm.runInNewContext(script, { window: { parent, addEventListener: (_, fn) => { handler = fn; } }, document: { getElementById: () => element }, setTimeout: () => 1, clearTimeout() {}, setInterval() {} });
  assert.equal(sent[0].params.protocolVersion, '2026-01-26'); assert.ok(sent[0].params.appInfo); assert.ok(sent[0].params.appCapabilities);
  handler({ source: {}, data: { jsonrpc: '2.0', id: sent[0].id, result: {} } }); await tick(); assert.equal(sent.length, 1);
  handler({ source: parent, data: { jsonrpc: '2.0', id: sent[0].id, result: {} } }); await tick();
  const status = sent.find(x => x.method === 'tools/call'); assert.equal(status.params.arguments.jobId, 'wanted');
  const old = element.innerHTML;
  handler({ source: parent, data: { jsonrpc: '2.0', id: status.id, result: { structuredContent: { job: null, jobs: [{ jobId: 'wrong', status: 'completed', text: 'WRONG' }] } } } }); await tick();
  assert.equal(element.innerHTML, old);
});


test('startup callers wait for initialize before issuing application RPCs', async () => {
  const f = fixture();
  let release;
  f.setRequest(msg => msg.method === 'initialize' ? new Promise(r => { release = r; }) : undefined);
  const first = f.manager.ensureRunning(); await tick();
  let secondFinished = false;
  const second = f.manager.ensureRunning().then(() => { secondFinished = true; }); await tick();
  assert.equal(secondFinished, false); release({}); await Promise.all([first, second]);
  assert.equal(f.messages.filter(x => x.method === 'initialize').length, 1); f.manager.stop();
});

test('fast headless completion before start response retains text and failure status', async () => {
  const f = fixture(); const m = f.manager; await m.ensureRunning();
  f.setRequest(msg => {
    if (msg.method === 'thread/start') return { thread: { id: 'fast-thread' } };
    if (msg.method === 'turn/start') {
      f.notify('turn/started', { threadId: 'fast-thread', turn: { id: 'fast-turn' } });
      f.notify('item/completed', { threadId: 'fast-thread', turnId: 'fast-turn', item: { id: 'answer', type: 'agentMessage', text: 'partial answer' } });
      f.notify('turn/completed', { threadId: 'fast-thread', turn: { id: 'fast-turn', status: 'failed', error: { message: 'fixture error' } } });
      return { turn: { id: 'fast-turn' } };
    }
  });
  const job = await m.askCodex({ confirmDispatch: false, prompt: 'fixture', cwd: root, sandbox: 'read-only' });
  assert.equal(job.text, 'partial answer'); assert.equal(job.status, 'failed');
  assert.equal(m.turnWaiters.size, 0); assert.equal(m.pendingHeadlessStarts.size, 0); m.stop();
});

test('verification failure marks a job failed even when a turn produced text', async () => {
  const f = fixture(); const m = f.manager; await m.ensureRunning();
  f.setRequest(msg => {
    if (msg.method === 'thread/start') return { thread: { id: 'verify-thread' } };
    if (msg.method === 'turn/start') {
      f.notify('item/completed', { threadId: 'verify-thread', turnId: 'verify-turn', item: { id: 'answer', type: 'agentMessage', text: 'answer' } });
      f.notify('turn/completed', { threadId: 'verify-thread', turn: { id: 'verify-turn', status: 'completed' } });
      return { turn: { id: 'verify-turn' } };
    }
  });
  const job = await m.askCodex({ confirmDispatch: false, prompt: 'fixture', cwd: root, sandbox: 'workspace-write', verifyCommand: 'fixture', maxFixRounds: 0 });
  assert.equal(job.status, 'failed'); assert.equal(job.verifyResult.ok, false); m.stop();
});


test('thread and turn startup errors persist failed foreground jobs', async () => {
  for (const method of ['thread/start', 'turn/start']) {
    const f = fixture(); const m = f.manager; await m.ensureRunning();
    f.setRequest(msg => msg.method === method ? { fixtureError: 'fixture startup failure' }
      : msg.method === 'thread/start' ? { thread: { id: 'thread' } } : undefined);
    await assert.rejects(m.askCodex({ confirmDispatch: false, prompt: 'fixture', cwd: root, sandbox: 'read-only' }), /fixture startup failure/);
    assert.equal(m.listHeadlessJobs()[0].status, 'failed'); m.stop();
  }
});


test('file URLs preserve Unix roots, Windows drives, and UNC servers', () => {
  assert.equal(classifyHref('file:///C:/My%20Project/app.js#L12').filePath, 'C:/My Project/app.js');
  assert.equal(classifyHref('file:///tmp/app.js').filePath, '/tmp/app.js');
  assert.equal(classifyHref('file://server/share/app.js').filePath, '//server/share/app.js');
  assert.equal(classifyHref('file:///C:/app.js#L12').line, '12');
});

test('tool error flag changes invalidate the rendered block signature', () => {
  const options = { expandedToolGroups: new Set(), expandedToolCards: new Set(), expandedEdits: new Set(), expandedThinking: new Set() };
  const block = { id: 'group', kind: 'toolGroup', tools: [{ toolCallId: 'tool', status: 'completed', isError: false }] };
  const before = computeBlockSignature(block, options); block.tools[0].isError = true;
  assert.notEqual(before, computeBlockSignature(block, options));
});


function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidekick-workspace-'));
  tempDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'allowed.txt'), 'original\n');
  fs.writeFileSync(path.join(dir, 'dirty.txt'), 'pre-existing dirty data\n');
  return dir;
}
function completeTurns(f, { edit, threadId = 'worker-thread', final = 'Final answer' } = {}) {
  let turns = 0;
  f.setRequest(msg => {
    if (msg.method === 'thread/start') return { thread: { id: threadId } };
    if (msg.method === 'turn/start' || msg.method === 'review/start') {
      const turnId = `worker-turn-${++turns}`;
      edit?.(turns, msg);
      for (const item of [
        { id: 'narration', type: 'agentMessage', phase: 'commentary', text: 'Intermediate narration' },
        { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: final },
      ]) f.notify('item/completed', { threadId, turnId, item });
      f.notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      return { turn: { id: turnId } };
    }
  });
}

test('delegation waits for confirmation, decouples defaults, and confirms the same job once', async () => {
  const f = fixture(); const m = f.manager; const cwd = workspace();
  completeTurns(f);
  const job = await m.askCodex({ prompt: 'bounded task', cwd, threadId: 'worker-thread' });
  assert.equal(job.status, 'awaiting_confirmation'); assert.equal(job.model, 'gpt-6.1-sol');
  assert.equal(job.effort, 'medium'); assert.equal(job.sandbox, 'workspace-write');
  assert.ok(m.models.length); assert.ok(job.availableModels[0].displayName);
  assert.equal(f.messages.some(x => x.method === 'thread/resume' || x.method === 'turn/start'), false);
  await assert.rejects(m.askCodex({ prompt: 'conflict', cwd, threadId: 'worker-thread' }), /locked/);
  await assert.rejects(m.confirmHeadlessDispatch({ jobId: job.jobId, model: 'invalid', effort: 'medium' }), /Unsupported/);
  const running = await m.confirmHeadlessDispatch({ jobId: job.jobId, model: job.model, effort: job.effort });
  assert.equal(running.jobId, job.jobId);
  await assert.rejects(m.confirmHeadlessDispatch({ jobId: job.jobId }), /not awaiting/);
  const result = await m.headlessJobStatus(job.jobId, { waitMs: 1000, detail: 'result' });
  // A state change can precede completion; poll terminal state as orchestrators do.
  if (result.status === 'running') await tick();
  assert.equal(m.getHeadlessJob(job.jobId).status, 'completed');
  assert.equal(m.getHeadlessJob(job.jobId).text, 'Final answer');
  assert.equal(m.threadLocks.size, 0); m.stop();
});

test('model selection honors live effort lists and falls back to nearest supported effort', async () => {
  const f = fixture(); const m = f.manager; await m.ensureRunning();
  m.models = [{ id: 'other', model: 'other', displayName: 'Other', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }];
  const job = await m.askCodex({ prompt: 'task', cwd: workspace(), model: 'other', effort: 'ultra' });
  assert.equal(job.model, 'other'); assert.equal(job.effort, 'high');
  await m.cancelHeadlessJob(job.jobId); assert.equal(m.getHeadlessJob(job.jobId).status, 'cancelled'); m.stop();
});

test('worker start and resume receive additive policy and model/effort configuration', async () => {
  for (const threadId of [undefined, 'worker-thread']) {
    const f = fixture(); completeTurns(f);
    const job = await f.manager.askCodex({ cwd: workspace(), prompt: 'Fix exactly the allowed file', confirmDispatch: false,
      threadId, allowedPaths: ['allowed.txt'], testPolicy: 'none', allowDependencies: false, verificationOwner: 'orchestrator' });
    assert.equal(job.status, 'completed');
    const params = f.messages.find(x => x.method === (threadId ? 'thread/resume' : 'thread/start')).params;
    assert.equal(params.model, 'gpt-6.1-sol'); assert.equal(params.config.model_reasoning_effort, 'medium');
    assert.equal('baseInstructions' in params, false);
    for (const text of ['Antigravity', 'minimal sufficient', 'allowed.txt', 'Fix exactly', 'orchestrator', 'none', 'blockers']) assert.ok(params.developerInstructions.includes(text));
    f.manager.stop();
  }
});

test('scope audit catches unreported shell edits and preserves pre-existing dirty files', async () => {
  const f = fixture(); const cwd = workspace();
  completeTurns(f, { edit: () => fs.writeFileSync(path.join(cwd, 'dirty.txt'), 'out of scope\n') });
  const job = await f.manager.askCodex({ cwd, prompt: 'bounded task', allowedPaths: ['allowed.txt'], confirmDispatch: false, verifyCommand: 'must not run' });
  assert.equal(job.status, 'failed'); assert.equal(job.scopeStatus, 'scope_violation');
  assert.ok(job.outOfScopeFiles.includes('dirty.txt')); assert.equal(job.verifyResult, null);
  assert.equal(fs.readFileSync(path.join(cwd, 'dirty.txt'), 'utf8'), 'out of scope\n');
  f.manager.stop();
  const clean = workspace(); const before = helpers.snapshotWorkspace(clean);
  fs.writeFileSync(path.join(clean, 'allowed.txt'), 'requested edit\n');
  const audit = helpers.auditWorkspace(before, clean, { allowedPaths: ['allowed.txt'] });
  assert.equal(audit.scopeStatus, 'within_scope'); assert.deepEqual(audit.changed, ['allowed.txt']);
});

test('scope budgets and new-file policy fail closed', () => {
  const cwd = workspace(); const before = helpers.snapshotWorkspace(cwd);
  fs.writeFileSync(path.join(cwd, 'allowed.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(cwd, 'new.txt'), 'new\n');
  const audit = helpers.auditWorkspace(before, cwd, { allowedPaths: ['**'], allowNewFiles: false, maxChangedFiles: 1, maxAddedLines: 1, maxDeletedLines: 0 });
  assert.equal(audit.scopeStatus, 'scope_violation'); assert.ok(audit.outOfScopeFiles.includes('new.txt'));
  assert.deepEqual(audit.exceeded, ['maxChangedFiles', 'maxAddedLines', 'maxDeletedLines']);
});

test('host verification defaults to zero repairs and is audited for scope violations', async () => {
  let calls = 0; const cwd = workspace();
  const f = fixture({ verify: async () => { calls++; fs.writeFileSync(path.join(cwd, 'dirty.txt'), 'verify edit'); return { ok: false, output: 'failed' }; } });
  completeTurns(f);
  const job = await f.manager.askCodex({ cwd, prompt: 'task', allowedPaths: ['allowed.txt'], verifyCommand: 'host-check', confirmDispatch: false });
  assert.equal(calls, 1); assert.equal(job.fixRoundsUsed, 0); assert.equal(job.scopeStatus, 'scope_violation'); assert.equal(job.status, 'failed');
  const start = f.messages.find(x => x.method === 'turn/start');
  assert.ok(start.params.input[0].text.includes('The host will run verification: host-check. Do not run it redundantly.'));
  f.manager.stop();
});

test('repairs include original task and scope and audit before a second verification', async () => {
  let calls = 0; const cwd = workspace();
  const f = fixture({ verify: async () => { calls++; return { ok: false, output: 'fixture error' }; } });
  completeTurns(f, { edit: round => { if (round === 2) fs.writeFileSync(path.join(cwd, 'dirty.txt'), 'repair escape'); } });
  const job = await f.manager.askCodex({ cwd, prompt: 'Original bounded task', allowedPaths: ['allowed.txt'], verifyCommand: 'verify', maxFixRounds: 1, confirmDispatch: false });
  assert.equal(job.status, 'failed'); assert.equal(job.scopeStatus, 'scope_violation'); assert.equal(calls, 1);
  const repair = f.messages.filter(x => x.method === 'turn/start')[1].params.input[0].text;
  assert.ok(repair.includes('Original bounded task')); assert.ok(repair.includes('allowed.txt')); assert.ok(repair.includes('fixture error'));
  f.manager.stop();
});

test('compact polling waits for revision changes and returns result/full only on request', async () => {
  const f = fixture(); const m = f.manager;
  const job = await m.askCodex({ cwd: workspace(), prompt: 'task' });
  const summary = await m.headlessJobStatus(job.jobId);
  assert.deepEqual(Object.keys(summary).sort(), ['jobId', 'status', 'phase', 'revision', 'elapsedMs', 'counts', 'currentAction', 'scopeStatus'].sort());
  const started = Date.now();
  const unchanged = await m.headlessJobStatus(job.jobId, { sinceRevision: summary.revision, waitMs: 70 });
  assert.equal(unchanged.revision, summary.revision); assert.ok(Date.now() - started >= 50);
  setTimeout(() => m.cancelHeadlessJob(job.jobId), 20);
  const changed = await m.headlessJobStatus(job.jobId, { sinceRevision: summary.revision, waitMs: 1000 });
  assert.equal(changed.status, 'cancelled'); assert.ok(changed.revision > summary.revision);
  assert.equal((await m.headlessJobStatus(job.jobId, { detail: 'result' })).text, '');
  assert.ok((await m.headlessJobStatus(job.jobId, { detail: 'full' })).availableModels); m.stop();
});

test('cancellation aborts host verification and holds the thread lock until it settles', async () => {
  let signal; let finish;
  const f = fixture({ verify: async (_cmd, _cwd, _timeout, abortSignal) => {
    signal = abortSignal;
    return new Promise(resolve => { finish = () => resolve({ ok: false, aborted: true, output: '' }); });
  } });
  const cwd = workspace(); completeTurns(f);
  const job = await f.manager.askCodex({ cwd, prompt: 'task', verifyCommand: 'wait', confirmDispatch: false, background: true });
  while (!signal) await tick();
  await f.manager.cancelHeadlessJob(job.jobId); assert.equal(signal.aborted, true);
  await assert.rejects(f.manager.askCodex({ cwd, prompt: 'conflict', threadId: 'worker-thread' }), /locked/);
  finish(); await tick();
  assert.equal(f.manager.getHeadlessJob(job.jobId).status, 'cancelled'); assert.equal(f.manager.threadLocks.size, 0); f.manager.stop();
});

test('job-wide deadline covers confirmation and verification', async (t) => {
  // Real Git snapshots can exceed this budget on Windows. Control both Date and
  // timers in the VM so the test measures the deadline, not process-launch speed.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const f = fixture(); const m = f.manager;
  const waiting = await m.askCodex({ cwd: workspace(), prompt: 'task', threadId: 'locked', timeoutMs: 30 });
  t.mock.timers.tick(30);
  assert.equal(m.getHeadlessJob(waiting.jobId).status, 'failed'); assert.equal(m.threadLocks.size, 0); m.stop();
  let aborted = false;
  let verificationBudget;
  const verificationStarted = Promise.withResolvers();
  const v = fixture({ verify: async (_cmd, _cwd, timeout, signal) => {
    verificationBudget = timeout;
    return new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve({ ok: false, aborted: true, output: '' }); }, { once: true });
      verificationStarted.resolve();
    });
  } });
  // Execution spends 40ms of the same 150ms deadline; verification gets 110ms.
  completeTurns(v, { edit: () => t.mock.timers.tick(40) });
  const result = v.manager.askCodex({ cwd: workspace(), prompt: 'task', verifyCommand: 'wait', confirmDispatch: false, timeoutMs: 150 });
  await verificationStarted.promise;
  assert.equal(verificationBudget, 110);
  t.mock.timers.tick(109);
  assert.equal(aborted, false);
  assert.equal(v.manager.listHeadlessJobs()[0].status, 'running');
  t.mock.timers.tick(1);
  const job = await result;
  assert.equal(job.status, 'failed'); assert.equal(aborted, true); assert.match(job.error, /deadline/); v.manager.stop();
  assert.equal(v.manager.threadLocks.size, 0);
});

test('review validates adversarial branch refs and applies continuation controls and focus', async () => {
  const f = fixture(); const m = f.manager; completeTurns(f);
  for (const baseRef of ['', '--bad', 'main; echo injected', '../escape']) await assert.rejects(m.reviewWithCodex({ target: 'baseBranch', baseRef, adversarial: true }), /baseRef/);
  const job = await m.reviewWithCodex({ cwd: workspace(), target: 'baseBranch', baseRef: 'main', instructions: 'Focus on races', threadId: 'worker-thread', confirmDispatch: false });
  assert.equal(job.status, 'completed'); assert.equal(job.sandbox, 'read-only');
  const resume = f.messages.find(x => x.method === 'thread/resume').params;
  assert.equal(resume.model, 'gpt-6.1-sol'); assert.equal(resume.config.model_reasoning_effort, 'medium'); assert.equal(resume.config.review_model, 'gpt-6.1-sol');
  assert.ok(resume.developerInstructions.includes('Focus on races'));
  const review = f.messages.find(x => x.method === 'review/start').params;
  assert.equal(review.target.type, 'baseBranch'); assert.equal(review.target.branch, 'main'); assert.equal('effort' in review, false); m.stop();
});

test('picker changes effort options, confirms via app tool, and transitions the same inline card', async () => {
  const initialSnapshot = { jobId: 'pick', status: 'awaiting_confirmation', model: 'gpt-6.1-sol', effort: 'medium', availableModels: [
    { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'Sol', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
    { id: 'other', model: 'other', displayName: 'Other', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
  ] };
  const html = buildInlineRunCardHtml({ statusToolName: 'status', initialSnapshot });
  const script = html.match(/<script>([\s\S]*)<\/script>/)[1];
  const elements = new Map(); const sent = []; let handler;
  const parent = { postMessage: msg => sent.push(msg) };
  const document = { getElementById(id) { if (!elements.has(id)) elements.set(id, { innerHTML: '' }); return elements.get(id); } };
  vm.runInNewContext(script, { window: { parent, addEventListener: (_, fn) => { handler = fn; } }, document, setTimeout: () => 1, clearTimeout() {}, setInterval() {} });
  assert.ok(elements.get('app').innerHTML.includes('请选择模型以及思考强度'));
  elements.get('dispatch-model').onchange({ target: { value: 'other' } });
  assert.ok(elements.get('app').innerHTML.includes('high')); assert.equal(elements.get('app').innerHTML.includes('>medium</option>'), false);
  const clicked = elements.get('dispatch-confirm').onclick();
  const call = sent.find(x => x.params?.name === 'app_codex_confirm_dispatch');
  assert.equal(call.params.arguments.jobId, 'pick'); assert.equal(call.params.arguments.model, 'other'); assert.equal(call.params.arguments.effort, 'high');
  handler({ source: parent, data: { jsonrpc: '2.0', id: call.id, result: { structuredContent: { jobId: 'pick', status: 'running', currentAction: 'Working' } } } });
  await clicked; assert.ok(elements.get('app').innerHTML.includes('Working'));
});

test('runVerifyCommand respects a pre-aborted signal', async () => {
  const controller = new AbortController(); controller.abort();
  const result = await helpers.runVerifyCommand('node -e "process.exit(99)"', root, 10000, controller.signal);
  assert.equal(result.aborted, true); assert.equal(result.ok, false);
});

test('allowedPaths rejects blank patterns at helper, dispatch and server boundaries', async () => {
  for (const patterns of [[''], [' ', '\t'], ['allowed.txt', ' ']]) {
    assert.throws(() => helpers.findOutOfScopeFiles([], root, patterns), /allowedPaths/);
    const f = fixture();
    await assert.rejects(f.manager.askCodex({ cwd: workspace(), prompt: 'task', allowedPaths: patterns }), /allowedPaths/);
    assert.equal(f.messages.length, 0); f.manager.stop();
  }
  assert.deepEqual(helpers.validateAllowedPaths([' allowed.txt ']), ['allowed.txt']);
  assert.match(fs.readFileSync(path.join(root, 'server.mjs'), 'utf8'), /array\(z\.string\(\)\.trim\(\)\.min\(1/);
});

test('persisted and serialized jobs recursively redact previews, errors, commands and verification', async () => {
  const secret = 'sk-proj-abcdefghijklmnopqrstuvwx';
  const f = fixture({ verify: async () => ({ ok: false, command: secret, output: secret, nested: { text: secret } }) });
  const m = f.manager; const cwd = workspace();
  const pending = await m.askCodex({ cwd, prompt: secret });
  const raw = m.headlessJobs.get(pending.jobId);
  Object.assign(raw, { promptPreview: secret, streamPreview: secret, currentAction: secret, error: secret, text: secret,
    commands: [{ command: secret, nested: { output: secret } }], verifyResult: { command: secret, output: secret, nested: { text: secret } } });
  assert.equal(JSON.stringify(m.getHeadlessJob(pending.jobId)).includes(secret), false);
  const other = await m.askCodex({ cwd: workspace(), prompt: 'trigger persistence' });
  assert.equal(fs.readFileSync(m.headlessJobsPath, 'utf8').includes(secret), false);
  assert.equal(raw.text, secret); // Persistence must not replace live records.
  await m.cancelHeadlessJob(pending.jobId); await m.cancelHeadlessJob(other.jobId);
  completeTurns(f);
  const done = await m.askCodex({ cwd, prompt: 'task', verifyCommand: `echo ${secret}`, confirmDispatch: false });
  assert.equal(JSON.stringify(done).includes(secret), false);
  assert.equal(m.jobRuntime.size, 0);
  const revision = done.revision;
  assert.equal(m.getHeadlessJob(done.jobId).revision, revision); m.stop();
});

test('audit catches reported paths even when workspace bytes have not changed', async () => {
  const cwd = workspace(); const before = helpers.snapshotWorkspace(cwd);
  const audit = helpers.auditWorkspace(before, cwd, { allowedPaths: ['allowed.txt'] }, ['dirty.txt', '../outside.txt']);
  assert.deepEqual(audit.outOfScopeFiles.sort(), ['../outside.txt', 'dirty.txt']);
  const f = fixture(); completeTurns(f, { edit: (_round, msg) => f.notify('item/completed', {
    threadId: msg.params.threadId, turnId: 'worker-turn-1', item: { type: 'fileChange', changes: [{ path: '../reported.txt', kind: 'update' }] },
  }) });
  const job = await f.manager.askCodex({ cwd, prompt: 'task', allowedPaths: ['allowed.txt'], confirmDispatch: false });
  assert.equal(job.scopeStatus, 'scope_violation'); assert.ok(job.outOfScopeFiles.includes('../reported.txt')); f.manager.stop();
});

test('snapshots capture Git config, hooks, HEAD, refs and index without reading objects', () => {
  const cwd = workspace();
  fs.mkdirSync(path.join(cwd, '.git/hooks'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.git/refs/heads'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.git/objects'), { recursive: true });
  const names = ['config', 'hooks/pre-commit', 'HEAD', 'refs/heads/main', 'index'];
  for (const name of names) fs.writeFileSync(path.join(cwd, '.git', name), 'before');
  fs.writeFileSync(path.join(cwd, '.git/objects/large'), Buffer.alloc(helpers.SNAPSHOT_LIMITS.maxFileBytes + 1));
  const before = helpers.snapshotWorkspace(cwd);
  for (const name of names) fs.writeFileSync(path.join(cwd, '.git', name), 'after');
  const audit = helpers.auditWorkspace(before, cwd, { allowedPaths: ['allowed.txt'] });
  assert.deepEqual(audit.changed.sort(), names.map(p => `.git/${p}`).sort());
  assert.equal(audit.scopeStatus, 'scope_violation');
});

test('linked worktree metadata includes shared configuration and refs', () => {
  const cwd = workspace(); const common = workspace(); const worktree = path.join(common, 'worktrees/test');
  fs.mkdirSync(worktree, { recursive: true }); fs.mkdirSync(path.join(common, 'refs'));
  fs.writeFileSync(path.join(cwd, '.git'), `gitdir: ${worktree}\n`);
  fs.writeFileSync(path.join(worktree, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(common, 'config'), 'before');
  const before = helpers.snapshotWorkspace(cwd);
  fs.writeFileSync(path.join(common, 'config'), 'after');
  const audit = helpers.auditWorkspace(before, cwd, { allowedPaths: ['allowed.txt'] });
  assert.ok(audit.outOfScopeFiles.some(p => p.endsWith('/config')));
});

function directoryLink(target, link) { fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir'); }

test('symlink target edits, retargets and external containment are audited', () => {
  const cwd = workspace(); const external = workspace();
  fs.mkdirSync(path.join(cwd, 'build')); fs.writeFileSync(path.join(cwd, 'build/target.txt'), 'before');
  directoryLink(path.join(cwd, 'build'), path.join(cwd, 'alias'));
  const before = helpers.snapshotWorkspace(cwd);
  fs.writeFileSync(path.join(cwd, 'build/target.txt'), 'after');
  let audit = helpers.auditWorkspace(before, cwd, { allowedPaths: ['allowed.txt'] });
  assert.ok(audit.changed.includes('alias/@target/target.txt'));
  fs.unlinkSync(path.join(cwd, 'alias')); directoryLink(external, path.join(cwd, 'alias'));
  audit = helpers.auditWorkspace(before, cwd, { allowedPaths: ['**'] });
  assert.ok(audit.changed.includes('alias')); assert.ok(audit.outOfScopeFiles.includes('alias'));
  assert.deepEqual(helpers.findOutOfScopeFiles(['alias/new.txt'], cwd, ['**']), ['alias/new.txt']);
  assert.deepEqual(helpers.findOutOfScopeFiles(['../escape'], cwd, []), ['../escape']);
  // Even names normally ignored for performance must not hide external links.
  directoryLink(external, path.join(cwd, 'node_modules'));
  assert.ok(helpers.snapshotWorkspace(cwd).unsafe.includes('node_modules'));
});

test('snapshots skip heavy outputs, reject resource overflows, and bound adversarial diffs', () => {
  const cwd = workspace();
  for (const dir of ['node_modules', '.next', 'coverage', '.cache']) {
    fs.mkdirSync(path.join(cwd, dir)); fs.writeFileSync(path.join(cwd, dir, 'large'), Buffer.alloc(1000));
  }
  assert.equal(helpers.snapshotWorkspace(cwd, { maxFileBytes: 100 }).size, 2);
  assert.throws(() => helpers.snapshotWorkspace(cwd, { maxFiles: 2 }), /count limit/);
  assert.throws(() => helpers.snapshotWorkspace(cwd, { maxTotalBytes: 5 }), /byte limit/);
  fs.writeFileSync(path.join(cwd, 'oversized'), Buffer.alloc(101));
  assert.throws(() => helpers.snapshotWorkspace(cwd, { maxFileBytes: 100 }), /byte limit/);
  const a = Buffer.from('a\n'.repeat(12000)); const b = Buffer.from('b\n'.repeat(12000));
  assert.deepEqual(helpers.countLineChanges(a, b), { added: 12000, deleted: 12000 });
  assert.deepEqual(helpers.countLineChanges(Buffer.from('a\nb\n'), Buffer.from('a\nc\n')), { added: 1, deleted: 1 });
});

async function runningFixture({ interrupt } = {}) {
  const f = fixture(); const cwd = workspace();
  f.setRequest(msg => {
    if (msg.method === 'thread/start') return { thread: { id: 'live-thread' } };
    if (msg.method === 'turn/start') return { turn: { id: 'live-turn' } };
    if (msg.method === 'turn/interrupt') return interrupt?.(msg);
  });
  const job = await f.manager.askCodex({ cwd, prompt: 'task', allowedPaths: ['allowed.txt'], confirmDispatch: false, background: true });
  while (!f.manager.turnWaiters.has('live-turn')) await tick();
  return { ...f, cwd, job };
}

test('cancellation waits for interrupt acknowledgment before final audit and lock release', async () => {
  let acknowledge;
  const f = await runningFixture({ interrupt: () => new Promise(resolve => { acknowledge = resolve; }) });
  const m = f.manager; const cancellation = m.cancelHeadlessJob(f.job.jobId);
  while (!acknowledge) await tick();
  assert.equal(m.getHeadlessJob(f.job.jobId).status, 'stopping');
  assert.equal(m.turnWaiters.size, 1); assert.equal(m.workspaceLocks.size, 1); assert.equal(m.threadLocks.size, 1);
  // A completion notification racing with interrupt must still wait for the RPC.
  f.notify('turn/completed', { threadId: 'live-thread', turn: { id: 'live-turn', status: 'interrupted' } });
  await tick(); assert.equal(m.workspaceLocks.size, 1);
  fs.writeFileSync(path.join(f.cwd, 'dirty.txt'), 'late interrupt edit');
  acknowledge({}); await cancellation; await tick();
  assert.equal(m.getHeadlessJob(f.job.jobId).scopeStatus, 'scope_violation');
  assert.equal(m.workspaceLocks.size, 0); assert.equal(m.jobRuntime.size, 0); m.stop();
});

test('failed interrupts leave an explicit stopping state and retain workspace isolation', async () => {
  const f = await runningFixture({ interrupt: () => ({ fixtureError: 'interrupt refused' }) });
  const m = f.manager; await m.cancelHeadlessJob(f.job.jobId); await tick();
  const job = m.getHeadlessJob(f.job.jobId);
  assert.equal(job.status, 'stopping'); assert.match(job.error, /Interrupt uncertain/);
  assert.equal(m.workspaceLocks.size, 1); assert.equal(m.threadLocks.size, 1);
  await assert.rejects(m.reviewWithCodex({ cwd: f.cwd }), /locked/);
  fs.writeFileSync(path.join(f.cwd, 'dirty.txt'), 'late edit');
  f.notify('turn/completed', { threadId: 'live-thread', turn: { id: 'live-turn', status: 'interrupted' } });
  assert.equal(m.getHeadlessJob(f.job.jobId).scopeStatus, 'scope_violation');
  assert.equal(m.workspaceLocks.size, 0); assert.equal(m.jobRuntime.size, 0); m.stop();
});

test('interrupt RPC timeouts keep the workspace locked', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await runningFixture({ interrupt: () => false });
  const cancelled = f.manager.cancelHeadlessJob(f.job.jobId);
  await tick(); t.mock.timers.tick(5000); await cancelled; await tick();
  assert.equal(f.manager.getHeadlessJob(f.job.jobId).status, 'stopping');
  assert.equal(f.manager.workspaceLocks.size, 1); f.manager.stop();
});

test('canonical workspace locks exclude other threads and reviews and are reusable after completion', async () => {
  const f = fixture(); const cwd = workspace(); const parent = workspace(); const alias = path.join(parent, 'alias');
  directoryLink(cwd, alias);
  const first = await f.manager.askCodex({ cwd, prompt: 'first', threadId: 'one' });
  await assert.rejects(f.manager.askCodex({ cwd: alias, prompt: 'second', threadId: 'two' }), /Workspace.*locked/);
  await assert.rejects(f.manager.reviewWithCodex({ cwd: path.join(cwd, '.'), threadId: 'three' }), /Workspace.*locked/);
  await f.manager.cancelHeadlessJob(first.jobId);
  assert.equal(f.manager.jobRuntime.size, 0);
  completeTurns(f);
  for (let i = 0; i < 35; i++) await f.manager.askCodex({ cwd: alias, prompt: 'finish', confirmDispatch: false });
  assert.equal(f.manager.workspaceLocks.size, 0); assert.equal(f.manager.threadLocks.size, 0); assert.equal(f.manager.jobRuntime.size, 0);
  assert.ok(f.manager.headlessJobs.size <= 30); f.manager.stop();
});

// Fake the OS boundary so Windows failure/pipe behavior is tested on every host.
function verifyFixture({ killResult = { status: 0 }, specialStat } = {}) {
  const code = fs.readFileSync(path.join(root, 'lib/headless-utils.mjs'), 'utf8')
    .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
  const child = new EventEmitter(); child.pid = 42; let killed = false; let unref = false;
  child.kill = () => { killed = true; }; child.unref = () => { unref = true; };
  for (const key of ['stdout', 'stderr']) { child[key] = new EventEmitter(); child[key].destroy = () => { child[key].destroyed = true; }; }
  const context = vm.runInNewContext(code + '\n({ runVerifyCommand, snapshotWorkspace });', {
    path, crypto, Buffer, console, setTimeout, clearTimeout,
    fs: specialStat ? { ...fs, lstatSync: () => specialStat } : fs,
    process: { platform: 'win32', env: {} },
    spawn: () => child, spawnSync: () => killResult,
  });
  return { ...context, child, get killed() { return killed; }, get unref() { return unref; } };
}

test('Windows verification timeout/abort settle despite failed taskkill and inherited open pipes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const killResult of [{ status: 1 }, { status: null, error: new Error('taskkill missing') }]) {
    for (const mode of ['timeout', 'abort']) {
      const f = verifyFixture({ killResult }); const controller = new AbortController();
      const secret = 'sk-proj-abcdefghijklmnopqrstuvwx';
      const promise = f.runVerifyCommand(`echo ${secret}`, root, 20, controller.signal);
      f.child.stdout.emit('data', Buffer.from(secret));
      if (mode === 'abort') controller.abort(); else t.mock.timers.tick(20);
      assert.equal(f.killed, true); t.mock.timers.tick(1000);
      const result = await promise;
      assert.equal(result.ok, false); assert.equal(result.aborted, mode === 'abort'); assert.equal(result.timedOut, mode === 'timeout');
      assert.equal(JSON.stringify(result).includes(secret), false);
      assert.equal(f.child.stdout.destroyed, true); assert.equal(f.child.stderr.destroyed, true); assert.equal(f.unref, true);
    }
  }
  const blocked = await verifyFixture().runVerifyCommand('shutdown sk-proj-abcdefghijklmnopqrstuvwx', root);
  assert.equal(blocked.command.includes('sk-proj-'), false);
});

test('snapshots never open special files', () => {
  const stat = { mode: 4096, isSymbolicLink: () => false, isDirectory: () => false, isFile: () => false };
  const f = verifyFixture({ specialStat: stat });
  const snapshot = f.snapshotWorkspace(workspace());
  assert.equal(snapshot.unsafe.length, 1);
});

test('absolute reported paths retain existing-file policy semantics', () => {
  const cwd = workspace(); const before = helpers.snapshotWorkspace(cwd);
  const audit = helpers.auditWorkspace(before, cwd, { allowedPaths: ['allowed.txt'], allowNewFiles: false }, [path.join(cwd, 'allowed.txt')]);
  assert.equal(audit.scopeStatus, 'within_scope'); assert.deepEqual(audit.changed, ['allowed.txt']);
});

test('an incomplete final audit fails explicitly and releases finished runtime resources', async () => {
  const cwd = workspace(); const f = fixture();
  completeTurns(f, { edit: () => fs.writeFileSync(path.join(cwd, 'too-large'), Buffer.alloc(helpers.SNAPSHOT_LIMITS.maxFileBytes + 1)) });
  await assert.rejects(f.manager.askCodex({ cwd, prompt: 'task', confirmDispatch: false }), /snapshot byte limit/);
  const job = f.manager.listHeadlessJobs()[0];
  assert.equal(job.status, 'failed'); assert.equal(job.scopeStatus, 'audit_failed'); assert.match(job.error, /Workspace audit failed/);
  assert.equal(f.manager.jobRuntime.size, 0); assert.equal(f.manager.workspaceLocks.size, 0); f.manager.stop();
});

test('cancelling while turn/start is in flight still waits for interrupt settlement', async () => {
  const f = fixture(); const cwd = workspace(); let start; let interrupt;
  f.setRequest(msg => {
    if (msg.method === 'thread/start') return { thread: { id: 'starting-thread' } };
    if (msg.method === 'turn/start') return new Promise(resolve => { start = resolve; });
    if (msg.method === 'turn/interrupt') return new Promise(resolve => { interrupt = resolve; });
  });
  const job = await f.manager.askCodex({ cwd, prompt: 'task', confirmDispatch: false, background: true });
  while (!start) await tick();
  await f.manager.cancelHeadlessJob(job.jobId);
  start({ turn: { id: 'starting-turn' } });
  while (!interrupt) await tick();
  assert.equal(f.manager.workspaceLocks.size, 1); assert.equal(f.manager.jobRuntime.size, 1);
  interrupt({}); await tick(); await tick();
  assert.equal(f.manager.getHeadlessJob(job.jobId).status, 'cancelled');
  assert.equal(f.manager.workspaceLocks.size, 0); assert.equal(f.manager.jobRuntime.size, 0); f.manager.stop();
});
