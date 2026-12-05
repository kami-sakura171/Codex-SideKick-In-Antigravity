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
function fixture({ failSpawn = false } = {}) {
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
    setTimeout, clearTimeout, ...helpers, ...account,
    runVerifyCommand: async () => ({ ok: false, exitCode: 1, output: 'fixture failure' }),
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
  const job = await m.askCodex({ prompt: 'fixture', cwd: root, sandbox: 'read-only' });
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
  const job = await m.askCodex({ prompt: 'fixture', cwd: root, sandbox: 'workspace-write', verifyCommand: 'fixture', maxFixRounds: 0 });
  assert.equal(job.status, 'failed'); assert.equal(job.verifyResult.ok, false); m.stop();
});


test('thread and turn startup errors persist failed foreground jobs', async () => {
  for (const method of ['thread/start', 'turn/start']) {
    const f = fixture(); const m = f.manager; await m.ensureRunning();
    f.setRequest(msg => msg.method === method ? { fixtureError: 'fixture startup failure' }
      : msg.method === 'thread/start' ? { thread: { id: 'thread' } } : undefined);
    await assert.rejects(m.askCodex({ prompt: 'fixture', cwd: root, sandbox: 'read-only' }), /fixture startup failure/);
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
