import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

function readJsonSafe(filePath, fallbackValue) {
  try {
    if (!fs.existsSync(filePath)) return fallbackValue;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return fallbackValue;
  }
}

function writeJsonSafe(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Read non-secret subscription dates from local Codex auth.json id_token JWT claims.
 */
function readCodexSubscriptionInfo() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const authPath = path.join(codexHome, 'auth.json');
  try {
    if (!fs.existsSync(authPath)) return null;
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf-8'));
    const idToken = auth?.tokens?.id_token;
    if (typeof idToken !== 'string') return null;
    const parts = idToken.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    const claim = payload?.['https://api.openai.com/auth'];
    if (!claim || typeof claim !== 'object') return null;

    const activeUntil = typeof claim.chatgpt_subscription_active_until === 'string'
      ? claim.chatgpt_subscription_active_until
      : '';
    const activeStart = typeof claim.chatgpt_subscription_active_start === 'string'
      ? claim.chatgpt_subscription_active_start
      : '';
    const untilMs = activeUntil ? Date.parse(activeUntil) : NaN;
    const remainingMs = Number.isFinite(untilMs) ? Math.max(0, untilMs - Date.now()) : null;

    return {
      planType: claim.chatgpt_plan_type || '',
      activeStart,
      activeUntil,
      lastChecked: typeof claim.chatgpt_subscription_last_checked === 'string'
        ? claim.chatgpt_subscription_last_checked
        : '',
      remainingMs,
    };
  } catch {
    return null;
  }
}

function findNewestCodexExeInDir(dirPath, exeName) {
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  const direct = path.join(dirPath, exeName);
  const hits = [];
  if (fs.existsSync(direct)) {
    try {
      hits.push({ file: direct, mtimeMs: fs.statSync(direct).mtimeMs });
    } catch {}
  }
  try {
    for (const ent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const sub = path.join(dirPath, ent.name, exeName);
      if (fs.existsSync(sub)) {
        try {
          hits.push({ file: sub, mtimeMs: fs.statSync(sub).mtimeMs });
        } catch {}
      }
    }
  } catch {}
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return hits[0]?.file || null;
}

function findExtensionCodexBinary(extRoot, exeName) {
  if (!extRoot || !fs.existsSync(extRoot)) return null;
  const archSub = process.platform === 'win32'
    ? (process.arch === 'arm64' ? 'windows-aarch64' : 'windows-x86_64')
    : process.platform === 'darwin'
      ? (process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64')
      : (process.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64');
  try {
    const dirs = fs.readdirSync(extRoot)
      .filter((name) => name.startsWith('openai.chatgpt-'))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidate = path.join(extRoot, d, 'bin', archSub, exeName);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {}
  return null;
}

/**
 * Locate local Codex runtime: supports npm CLI (@openai/codex), OpenAI Codex Desktop Client,
 * or installed VS Code / Antigravity / Cursor Codex extension binaries.
 */
export function resolveCodexLaunch() {
  const isWin = process.platform === 'win32';
  const exeName = isWin ? 'codex.exe' : 'codex';

  if (process.env.CODEX_CLI_BIN && fs.existsSync(process.env.CODEX_CLI_BIN)) {
    return { command: process.env.CODEX_CLI_BIN, argsPrefix: [], source: 'env-bin' };
  }

  // 1. npm-installed @openai/codex CLI (codex.js)
  const jsCandidates = [];
  if (process.env.CODEX_CLI_JS) jsCandidates.push(process.env.CODEX_CLI_JS);
  if (process.env.APPDATA) {
    jsCandidates.push(path.join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
  }
  jsCandidates.push(
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
    '/usr/lib/node_modules/@openai/codex/bin/codex.js',
  );
  for (const p of jsCandidates) {
    if (p && fs.existsSync(p)) {
      return { command: process.execPath, argsPrefix: [p], source: 'npm-cli' };
    }
  }

  // 2. OpenAI Codex / ChatGPT Desktop Client bundled binary
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const desktopExe = findNewestCodexExeInDir(path.join(localAppData, 'OpenAI', 'Codex', 'bin'), exeName);
    if (desktopExe) {
      return { command: desktopExe, argsPrefix: [], source: 'desktop-client' };
    }
  } else if (process.platform === 'darwin') {
    for (const macBin of [
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(os.homedir(), 'Applications', 'Codex.app', 'Contents/Resources/codex'),
    ]) {
      if (fs.existsSync(macBin)) {
        return { command: macBin, argsPrefix: [], source: 'desktop-client' };
      }
    }
  }

  // 3. VS Code / Antigravity / Cursor Codex extension bundled binary
  for (const extDir of [
    path.join(os.homedir(), '.vscode', 'extensions'),
    path.join(os.homedir(), '.antigravity', 'extensions'),
    path.join(os.homedir(), '.cursor', 'extensions'),
  ]) {
    const extExe = findExtensionCodexBinary(extDir, exeName);
    if (extExe) {
      return { command: extExe, argsPrefix: [], source: 'ide-extension' };
    }
  }

  return null;
}

export function resolveCodexCliPath() {
  const launch = resolveCodexLaunch();
  if (!launch) return null;
  return launch.argsPrefix[0] || launch.command;
}

/**
 * Extract plain displayable text from a Codex UserInput content array.
 */
function extractUserInputText(content = []) {
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (!part) return '';
      if (part.type === 'text') return part.text || '';
      if (part.type === 'localImage') return `[image: ${path.basename(part.path || 'image')}]`;
      if (part.type === 'image') return '[image]';
      if (part.type === 'mention') return `@${part.name || part.path || 'ref'}`;
      if (part.type === 'skill') return `$${part.name || 'skill'}`;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Normalize a Codex ThreadItem into a unified sidekick tool card entry.
 */
function normalizeToolItem(item) {
  if (!item || typeof item !== 'object') return null;
  const status = item.status === 'failed' || item.status === 'declined'
    ? 'error'
    : (item.status === 'inProgress' ? 'running' : 'done');

  if (item.type === 'commandExecution') {
    return {
      toolCallId: item.id,
      toolName: 'shell',
      title: item.command || 'Command',
      cwd: item.cwd || '',
      status,
      isError: item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0),
      exitCode: item.exitCode ?? null,
      durationMs: item.durationMs ?? null,
      output: item.aggregatedOutput || '',
    };
  }

  if (item.type === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const summaryPaths = changes.map((c) => c.path).filter(Boolean).join(', ');
    const diffText = changes
      .map((c) => {
        const kind = typeof c.kind === 'string' ? c.kind : (c.kind?.type || 'update');
        return `### ${c.path} (${kind})\n${c.diff || ''}`;
      })
      .join('\n\n');
    return {
      toolCallId: item.id,
      toolName: 'file_change',
      title: summaryPaths || `${changes.length} file(s)`,
      status,
      isError: item.status === 'failed' || item.status === 'declined',
      output: diffText,
    };
  }

  if (item.type === 'mcpToolCall') {
    let out = '';
    if (item.error?.message) out = item.error.message;
    else if (item.result?.content) {
      out = Array.isArray(item.result.content)
        ? item.result.content.map((c) => c.text || JSON.stringify(c)).join('\n')
        : JSON.stringify(item.result, null, 2);
    }
    return {
      toolCallId: item.id,
      toolName: `mcp:${item.server}/${item.tool}`,
      title: `${item.server}.${item.tool}`,
      args: item.arguments,
      status,
      isError: item.status === 'failed' || Boolean(item.error),
      durationMs: item.durationMs ?? null,
      output: out,
    };
  }

  if (item.type === 'webSearch') {
    return {
      toolCallId: item.id,
      toolName: 'web_search',
      title: item.query || 'Web search',
      status: 'done',
      isError: false,
      output: item.action ? JSON.stringify(item.action, null, 2) : '',
    };
  }

  if (item.type === 'dynamicToolCall') {
    const out = Array.isArray(item.contentItems)
      ? item.contentItems.map((c) => c.text || JSON.stringify(c)).join('\n')
      : '';
    return {
      toolCallId: item.id,
      toolName: item.tool || 'tool',
      title: item.tool || 'Dynamic Tool',
      args: item.arguments,
      status,
      isError: item.success === false,
      durationMs: item.durationMs ?? null,
      output: out,
    };
  }

  if (item.type === 'contextCompaction') {
    return {
      toolCallId: item.id,
      toolName: 'compact',
      title: 'Context compacted',
      status: 'done',
      isError: false,
      output: '',
    };
  }

  if (item.type === 'enteredReviewMode' || item.type === 'exitedReviewMode') {
    return {
      toolCallId: item.id,
      toolName: 'review',
      title: item.type === 'enteredReviewMode' ? 'Started code review' : 'Finished code review',
      status: 'done',
      isError: false,
      output: item.review || '',
    };
  }

  return null;
}

function countDiffLines(diffText = '') {
  let added = 0;
  let removed = 0;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

/**
 * Convert Codex Turn list from `thread/resume` or `thread/read` into chat messages.
 */
function turnsToMessages(turns = [], activeTurnId = '') {
  const messages = [];
  for (const turn of turns) {
    if (!turn || turn.id === activeTurnId) continue;
    const items = Array.isArray(turn.items) ? turn.items : [];
    const reasoningParts = [];
    const toolExecutions = [];
    const fileEdits = [];
    const assistantTextParts = [];
    const planParts = [];

    for (const item of items) {
      if (!item) continue;
      if (item.type === 'userMessage') {
        const text = extractUserInputText(item.content);
        if (text) {
          messages.push({
            id: item.id || `${turn.id}_user`,
            role: 'user',
            text,
            timestamp: turn.startedAt ? turn.startedAt * 1000 : Date.now(),
          });
        }
        continue;
      }

      if (item.type === 'reasoning') {
        if (Array.isArray(item.summary) && item.summary.length) {
          reasoningParts.push(item.summary.join('\n\n'));
        } else if (Array.isArray(item.content) && item.content.length) {
          reasoningParts.push(item.content.join('\n'));
        }
        continue;
      }

      if (item.type === 'agentMessage') {
        if (item.text) assistantTextParts.push(item.text);
        continue;
      }

      if (item.type === 'plan') {
        if (item.text) planParts.push(item.text);
        continue;
      }

      if (item.type === 'fileChange' && Array.isArray(item.changes)) {
        for (const c of item.changes) {
          if (!c?.path) continue;
          const counts = countDiffLines(c.diff || '');
          const existing = fileEdits.find((f) => f.path === c.path);
          if (existing) {
            existing.added += counts.added;
            existing.removed += counts.removed;
            existing.diff = existing.diff ? `${existing.diff}\n${c.diff || ''}` : (c.diff || '');
          } else {
            fileEdits.push({
              path: c.path,
              added: counts.added,
              removed: counts.removed,
              diff: c.diff || '',
            });
          }
        }
      }

      const toolCard = normalizeToolItem(item);
      if (toolCard) {
        toolExecutions.push(toolCard);
      }
    }

    const combinedText = [
      ...(planParts.length ? [`**Plan**\n${planParts.join('\n\n')}`] : []),
      ...assistantTextParts,
    ]
      .filter(Boolean)
      .join('\n\n');

    const computedDurationMs = typeof turn.durationMs === 'number'
      ? turn.durationMs
      : (turn.startedAt && turn.completedAt ? Math.max(0, (turn.completedAt - turn.startedAt) * 1000) : null);

    if (
      combinedText ||
      reasoningParts.length ||
      toolExecutions.length ||
      fileEdits.length ||
      turn.error?.message
    ) {
      messages.push({
        id: `${turn.id}_assistant`,
        role: 'assistant',
        thinking: reasoningParts.join('\n\n'),
        toolExecutions,
        fileEdits,
        text: combinedText,
        error: turn.error?.message || '',
        durationMs: computedDurationMs,
        timestamp: turn.completedAt ? turn.completedAt * 1000 : Date.now(),
      });
    }
  }
  return messages;
}

/**
 * Manages the local `codex app-server --stdio` JSON-RPC 2.0 daemon and UI state.
 */
export class CodexRuntimeManager {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'codex-config.json');
    this.proc = null;
    this.startPromise = null;
    this.nextRpcId = 1;
    this.pendingRequests = new Map();
    this.turnWaiters = new Map(); // turnId -> { resolve, reject, timer, items }
    this.fileCache = { cwd: '', at: 0, files: [] };

    // Cached state from Codex app-server
    this.models = [];
    this.threads = [];
    this.activeThread = null;
    this.accountInfo = null;
    this.rateLimits = null;
    this.tokenUsage = null;
    this.headlessTurns = new Set(); // turnIds initiated by headless ask_codex

    this.live = this.#freshLiveState();
  }

  #freshLiveState() {
    return {
      isStreaming: false,
      activeTurnId: '',
      startedAtMs: 0,
      thinking: '',
      text: '',
      planText: '',
      turnDiff: '',
      toolExecutions: [],
      pendingApproval: null, // { id, method, params, summary }
      lastError: '',
      notifications: [],
    };
  }

  getConfig() {
    const saved = readJsonSafe(this.configPath, {});
    const fallbackCwd = os.homedir();
    const cwd = typeof saved.cwd === 'string' && saved.cwd.trim() && fs.existsSync(saved.cwd.trim())
      ? saved.cwd.trim()
      : (fs.existsSync(process.cwd()) ? process.cwd() : fallbackCwd);

    return {
      cwd,
      model: typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : 'gpt-6.1-sol',
      effort: typeof saved.effort === 'string' && saved.effort.trim() ? saved.effort.trim() : 'medium',
      sandbox: ['read-only', 'workspace-write', 'danger-full-access'].includes(saved.sandbox)
        ? saved.sandbox
        : 'workspace-write',
      approvalPolicy: ['on-request', 'never', 'untrusted'].includes(saved.approvalPolicy)
        ? saved.approvalPolicy
        : 'on-request',
      approvalsReviewer: ['user', 'auto_review'].includes(saved.approvalsReviewer)
        ? saved.approvalsReviewer
        : 'user',
      serviceTier: saved.serviceTier === 'fast' ? 'fast' : 'default',
      lastThreadId: typeof saved.lastThreadId === 'string' ? saved.lastThreadId.trim() : '',
    };
  }

  updateConfig(patch = {}) {
    const current = readJsonSafe(this.configPath, {});
    const next = { ...current };

    if (typeof patch.cwd === 'string' && patch.cwd.trim()) {
      const target = patch.cwd.trim();
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        throw new Error(`工作目录不存在: ${target}`);
      }
      if (target !== current.cwd) {
        this.fileCache = { cwd: '', at: 0, files: [] };
      }
      next.cwd = target;
    }
    if (typeof patch.model === 'string' && patch.model.trim()) {
      next.model = patch.model.trim();
    }
    if (typeof patch.effort === 'string' && patch.effort.trim()) {
      next.effort = patch.effort.trim();
    }
    if (['read-only', 'workspace-write', 'danger-full-access'].includes(patch.sandbox)) {
      next.sandbox = patch.sandbox;
    }
    if (['on-request', 'never', 'untrusted'].includes(patch.approvalPolicy)) {
      next.approvalPolicy = patch.approvalPolicy;
    }
    if (['user', 'auto_review'].includes(patch.approvalsReviewer)) {
      next.approvalsReviewer = patch.approvalsReviewer;
    }
    if (patch.serviceTier === 'fast' || patch.serviceTier === 'default') {
      next.serviceTier = patch.serviceTier;
    }
    if (typeof patch.lastThreadId === 'string') {
      next.lastThreadId = patch.lastThreadId;
    }

    writeJsonSafe(this.configPath, next);
    return this.getConfig();
  }

  async ensureRunning() {
    if (this.proc && !this.proc.killed) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.#spawnAppServer();
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async #spawnAppServer() {
    const launch = resolveCodexLaunch();
    if (!launch) {
      throw new Error('未在本机找到 Codex CLI、Codex 桌面客户端或 VS Code Codex 扩展的 codex 运行时。');
    }

    const cfg = this.getConfig();
    const proc = spawn(launch.command, [...launch.argsPrefix, 'app-server', '--stdio'], {
      cwd: cfg.cwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc = proc;
    this.live = this.#freshLiveState();

    const decoder = new StringDecoder('utf8');
    let buffer = '';
    proc.stdout.on('data', (chunk) => {
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      while (true) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line.trim()) continue;
        try {
          this.#handleJsonRpcLine(JSON.parse(line));
        } catch {
          // ignore malformed line
        }
      }
    });

    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    proc.on('exit', (code) => {
      if (this.proc === proc) this.proc = null;
      this.live.isStreaming = false;
      this.live.activeTurnId = '';
      if (code && code !== 0 && stderrTail) {
        this.live.lastError = `Codex app-server 退出 (${code}): ${stderrTail.trim().split(/\r?\n/).pop()}`;
      }
      for (const [, pending] of this.pendingRequests) {
        clearTimeout(pending.timer);
        pending.reject(new Error(this.live.lastError || `Codex exited with code ${code}`));
      }
      this.pendingRequests.clear();
      for (const [, waiter] of this.turnWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(this.live.lastError || `Codex exited with code ${code}`));
      }
      this.turnWaiters.clear();
    });

    await this.request(
      'initialize',
      {
        clientInfo: {
          name: 'codex-sidekick',
          title: 'Codex Sidekick',
          version: '0.1.0',
        },
        capabilities: {
          experimentalApi: true,
        },
      },
      15000,
    );
    this.notify('initialized');

    await Promise.allSettled([
      this.refreshModels(),
      this.refreshAccount(),
      this.refreshThreads(),
    ]);

    if (cfg.lastThreadId) {
      try {
        await this.switchThread(cfg.lastThreadId);
      } catch {
        // Ignore stale thread ID
        this.updateConfig({ lastThreadId: '' });
      }
    }
  }

  notify(method, params) {
    if (!this.proc || !this.proc.stdin.writable) return;
    const msg = params === undefined
      ? { jsonrpc: '2.0', method }
      : { jsonrpc: '2.0', method, params };
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  request(method, params, timeoutMs = 20000) {
    if (!this.proc || !this.proc.stdin.writable) {
      return Promise.reject(new Error('Codex app-server 尚未运行'));
    }
    const id = this.nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Codex RPC ${method} 超时`));
      }, timeoutMs);
      this.pendingRequests.set(id, { resolve, reject, timer });
      const payload = params === undefined
        ? { jsonrpc: '2.0', id, method }
        : { jsonrpc: '2.0', id, method, params };
      this.proc.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  #sendServerResponse(id, result, error) {
    if (!this.proc || !this.proc.stdin.writable) return;
    const payload = error
      ? { jsonrpc: '2.0', id, error }
      : { jsonrpc: '2.0', id, result };
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  #handleJsonRpcLine(msg) {
    // 1. Response to client request
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const pending = this.pendingRequests.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Server-initiated request (approvals / elicitation / user input)
    if (msg.id !== undefined && msg.id !== null && msg.method) {
      this.#handleServerRequest(msg);
      return;
    }

    // 3. Server notification
    if (msg.method) {
      this.#handleNotification(msg.method, msg.params || {});
    }
  }

  #handleServerRequest(msg) {
    const { id, method, params = {} } = msg;
    const turnId = params.turnId || '';

    // If initiated by headless ask_codex, auto-resolve according to sandbox
    if (turnId && this.headlessTurns.has(turnId)) {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        const allow = this.getConfig().sandbox !== 'read-only';
        this.#sendServerResponse(id, { decision: allow ? 'accept' : 'decline' });
        return;
      }
      if (method === 'item/tool/requestUserInput') {
        this.#sendServerResponse(id, { answers: {} });
        return;
      }
    }

    if (method === 'item/commandExecution/requestApproval') {
      this.live.pendingApproval = {
        id,
        method,
        kind: 'command',
        title: '命令执行审批',
        command: params.command || '',
        cwd: params.cwd || '',
        reason: params.reason || '',
        params,
      };
      return;
    }

    if (method === 'item/fileChange/requestApproval') {
      this.live.pendingApproval = {
        id,
        method,
        kind: 'file',
        title: '文件修改审批',
        reason: params.reason || '',
        grantRoot: params.grantRoot || '',
        params,
      };
      return;
    }

    if (method === 'item/tool/requestUserInput') {
      this.live.pendingApproval = {
        id,
        method,
        kind: 'input',
        title: 'Codex 需要你的输入',
        questions: Array.isArray(params.questions) ? params.questions : [],
        params,
      };
      return;
    }

    // Fallback for unhandled server requests so RPC never deadlocks
    this.#sendServerResponse(id, {}, { code: -32601, message: `Unsupported server request: ${method}` });
  }

  #findLiveTool(itemId) {
    return this.live.toolExecutions.find((t) => t.toolCallId === itemId);
  }

  #handleNotification(method, params) {
    if (method === 'account/rateLimits/updated') {
      this.rateLimits = params.rateLimits || params;
      return;
    }

    if (method === 'thread/started' && params.thread) {
      if (!this.activeThread || this.activeThread.id === params.thread.id) {
        this.activeThread = params.thread;
      }
      return;
    }

    if (method === 'thread/name/updated') {
      if (this.activeThread && this.activeThread.id === params.threadId) {
        this.activeThread.name = params.threadName || this.activeThread.name;
      }
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      if (!this.activeThread || params.threadId === this.activeThread.id) {
        this.tokenUsage = params.tokenUsage || null;
      }
      return;
    }

    if (method === 'turn/started') {
      const turn = params.turn || {};
      const waiter = this.turnWaiters.get(turn.id);
      if (waiter) {
        waiter.turn = turn;
      }
      if (!this.headlessTurns.has(turn.id) && (!this.activeThread || params.threadId === this.activeThread.id)) {
        this.live.isStreaming = true;
        this.live.activeTurnId = turn.id || '';
        this.live.startedAtMs = this.live.startedAtMs || Date.now();
        this.live.thinking = '';
        this.live.text = '';
        this.live.planText = '';
        this.live.turnDiff = '';
        this.live.toolExecutions = [];
        this.live.lastError = '';
      }
      return;
    }

    if (method === 'item/reasoning/summaryPartAdded') {
      if (this.live.activeTurnId === params.turnId && this.live.thinking) {
        this.live.thinking += '\n\n';
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      if (this.live.activeTurnId === params.turnId && params.delta) {
        this.live.thinking += params.delta;
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      if (this.live.activeTurnId === params.turnId && params.delta) {
        this.live.text += params.delta;
      }
      return;
    }

    if (method === 'item/plan/delta') {
      if (this.live.activeTurnId === params.turnId && params.delta) {
        this.live.planText += params.delta;
      }
      return;
    }

    if (method === 'turn/diff/updated') {
      if (this.live.activeTurnId === params.turnId) {
        this.live.turnDiff = params.diff || '';
      }
      return;
    }

    if (method === 'item/started') {
      const item = params.item;
      if (!item) return;
      if (this.live.activeTurnId === params.turnId) {
        const card = normalizeToolItem(item);
        if (card && !this.#findLiveTool(card.toolCallId)) {
          this.live.toolExecutions.push(card);
        }
      }
      return;
    }

    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      if (this.live.activeTurnId === params.turnId && params.delta) {
        const card = this.#findLiveTool(params.itemId);
        if (card) {
          card.output = `${card.output || ''}${params.delta}`.slice(-12000);
        }
      }
      return;
    }

    if (method === 'item/completed') {
      const item = params.item;
      if (!item) return;
      const waiter = this.turnWaiters.get(params.turnId);
      if (waiter) {
        waiter.items.push(item);
      }
      if (this.live.activeTurnId === params.turnId) {
        const card = normalizeToolItem(item);
        if (card) {
          const existing = this.#findLiveTool(card.toolCallId);
          if (existing) Object.assign(existing, card);
          else this.live.toolExecutions.push(card);
        }
      }
      return;
    }

    if (method === 'serverRequest/resolved') {
      if (this.live.pendingApproval && String(this.live.pendingApproval.id) === String(params.requestId)) {
        this.live.pendingApproval = null;
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn || {};
      const waiter = this.turnWaiters.get(turn.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.turnWaiters.delete(turn.id);
        this.headlessTurns.delete(turn.id);
        waiter.resolve({ turn, items: waiter.items });
      }
      if (this.live.activeTurnId === turn.id || params.threadId === this.activeThread?.id) {
        this.live.isStreaming = false;
        this.live.activeTurnId = '';
        this.live.pendingApproval = null;
        if (turn.error?.message) {
          this.live.lastError = turn.error.message;
        }
        // Refresh active thread from disk/store to synchronize turn history
        if (this.activeThread?.id) {
          this.request('thread/read', { threadId: this.activeThread.id, includeTurns: true }, 10000)
            .then((res) => {
              if (res?.thread) this.activeThread = res.thread;
            })
            .catch(() => {});
          this.refreshThreads().catch(() => {});
        }
      }
      return;
    }

    if (method === 'error') {
      const errMsg = params.error?.message || params.message || '';
      if (errMsg && !params.willRetry) {
        this.live.lastError = errMsg;
      }
    }
  }

  async refreshModels() {
    const res = await this.request('model/list', { includeHidden: false, limit: 100 }, 10000);
    this.models = Array.isArray(res?.data) ? res.data : [];
    return this.models;
  }

  async refreshAccount() {
    const [acctRes, rlRes] = await Promise.allSettled([
      this.request('account/read', { refreshToken: false }, 8000),
      this.request('account/rateLimits/read', {}, 8000),
    ]);
    if (acctRes.status === 'fulfilled') {
      this.accountInfo = acctRes.value;
    }
    if (rlRes.status === 'fulfilled') {
      this.rateLimits = rlRes.value?.rateLimits || rlRes.value || null;
      this.rateLimitResetCredits = rlRes.value?.rateLimitResetCredits || null;
    }
  }

  async refreshThreads() {
    const res = await this.request('thread/list', { limit: 50, sortKey: 'updated_at' }, 10000);
    this.threads = Array.isArray(res?.data) ? res.data : [];
    return this.threads;
  }

  async newThread() {
    await this.ensureRunning();
    this.activeThread = null;
    this.tokenUsage = null;
    this.live = this.#freshLiveState();
    this.updateConfig({ lastThreadId: '' });
    return this.getFullUiState();
  }

  async switchThread(threadId) {
    await this.ensureRunning();
    const cfg = this.getConfig();
    const res = await this.request(
      'thread/resume',
      {
        threadId,
        cwd: cfg.cwd,
        approvalPolicy: cfg.approvalPolicy,
        approvalsReviewer: cfg.approvalsReviewer,
        sandbox: cfg.sandbox,
      },
      15000,
    );
    if (!res?.thread) {
      throw new Error(`未找到会话: ${threadId}`);
    }
    this.activeThread = res.thread;
    this.live = this.#freshLiveState();
    this.updateConfig({ lastThreadId: res.thread.id });
    if (res.model) this.updateConfig({ model: res.model });
    if (res.reasoningEffort) this.updateConfig({ effort: res.reasoningEffort });
    return this.getFullUiState();
  }

  async sendMessage({ message, mode = 'send' }) {
    await this.ensureRunning();
    const text = String(message || '').trim();
    if (!text) throw new Error('消息不能为空');

    const cfg = this.getConfig();
    const input = [{ type: 'text', text, text_elements: [] }];

    if (this.live.isStreaming && this.live.activeTurnId && this.activeThread?.id && mode === 'steer') {
      await this.request(
        'turn/steer',
        {
          threadId: this.activeThread.id,
          expectedTurnId: this.live.activeTurnId,
          input,
        },
        10000,
      );
      return this.getFullUiState();
    }

    if (this.live.isStreaming) {
      throw new Error('Codex 正在生成中，请先等待完成、中断或使用引导 (Steer)。');
    }

    if (!this.activeThread?.id) {
      const startRes = await this.request(
        'thread/start',
        {
          model: cfg.model,
          cwd: cfg.cwd,
          approvalPolicy: cfg.approvalPolicy,
          approvalsReviewer: cfg.approvalsReviewer,
          sandbox: cfg.sandbox,
        },
        15000,
      );
      this.activeThread = startRes?.thread || null;
      if (this.activeThread?.id) {
        this.updateConfig({ lastThreadId: this.activeThread.id });
      }
    }

    if (!this.activeThread?.id) {
      throw new Error('未能创建 Codex 会话线程');
    }

    // Optimistic local user turn state while streaming starts
    this.live.isStreaming = true;
    this.live.startedAtMs = Date.now();
    this.live.thinking = '';
    this.live.text = '';
    this.live.planText = '';
    this.live.turnDiff = '';
    this.live.toolExecutions = [];
    this.live.lastError = '';

    const turnRes = await this.request(
      'turn/start',
      {
        threadId: this.activeThread.id,
        input,
        cwd: cfg.cwd,
        approvalPolicy: cfg.approvalPolicy,
        approvalsReviewer: cfg.approvalsReviewer,
        serviceTierForTurn: cfg.serviceTier === 'fast' ? 'fast' : 'default',
        model: cfg.model,
        effort: cfg.effort,
      },
      15000,
    );
    if (turnRes?.turn?.id) {
      this.live.activeTurnId = turnRes.turn.id;
      this.activeThread.turns = [
        ...(Array.isArray(this.activeThread.turns) ? this.activeThread.turns : []),
        {
          id: turnRes.turn.id,
          status: 'inProgress',
          items: [{ type: 'userMessage', id: `${turnRes.turn.id}_u`, clientId: null, content: input }],
          startedAt: Math.floor(Date.now() / 1000),
        },
      ];
    }

    return this.getFullUiState();
  }

  async abort() {
    if (!this.activeThread?.id || !this.live.activeTurnId) return this.getFullUiState();
    await this.request(
      'turn/interrupt',
      {
        threadId: this.activeThread.id,
        turnId: this.live.activeTurnId,
      },
      10000,
    );
    this.live.isStreaming = false;
    this.live.activeTurnId = '';
    this.live.pendingApproval = null;
    return this.getFullUiState();
  }

  async compactThread() {
    await this.ensureRunning();
    if (!this.activeThread?.id) {
      throw new Error('当前没有活跃会话可压缩');
    }
    await this.request('thread/compact/start', { threadId: this.activeThread.id }, 15000);
    return this.getFullUiState();
  }

  async archiveThread(threadId) {
    await this.ensureRunning();
    const targetId = String(threadId || '').trim();
    if (!targetId) throw new Error('缺少会话 ID');
    await this.request('thread/archive', { threadId: targetId }, 15000);
    if (this.activeThread?.id === targetId) {
      this.activeThread = null;
      this.tokenUsage = null;
      this.live = this.#freshLiveState();
      this.updateConfig({ lastThreadId: '' });
    }
    await this.refreshThreads().catch(() => {});
    return this.getFullUiState();
  }

  async startReview({ instructions } = {}) {
    await this.ensureRunning();
    const cfg = this.getConfig();
    if (!this.activeThread?.id) {
      const startRes = await this.request(
        'thread/start',
        {
          model: cfg.model,
          cwd: cfg.cwd,
          approvalPolicy: cfg.approvalPolicy,
          sandbox: cfg.sandbox,
        },
        15000,
      );
      this.activeThread = startRes?.thread || null;
      if (this.activeThread?.id) this.updateConfig({ lastThreadId: this.activeThread.id });
    }
    const target = instructions && instructions.trim()
      ? { type: 'custom', instructions: instructions.trim() }
      : { type: 'uncommittedChanges' };
    await this.request(
      'review/start',
      {
        threadId: this.activeThread.id,
        target,
        delivery: 'inline',
      },
      15000,
    );
    return this.getFullUiState();
  }

  async respondApproval({ requestId, decision, answers }) {
    const pending = this.live.pendingApproval;
    if (!pending) throw new Error('当前没有待处理的审批请求');
    if (requestId !== undefined && String(pending.id) !== String(requestId)) {
      throw new Error('审批请求已过期或已处理');
    }
    if (pending.kind === 'input') {
      this.#sendServerResponse(pending.id, { answers: answers || {} });
    } else {
      this.#sendServerResponse(pending.id, { decision: decision || 'decline' });
    }
    this.live.pendingApproval = null;
    return this.getFullUiState();
  }

  async setModelAndEffort({ model, effort }) {
    const patch = {};
    if (typeof model === 'string' && model.trim()) patch.model = model.trim();
    if (typeof effort === 'string' && effort.trim()) patch.effort = effort.trim();
    this.updateConfig(patch);
    return this.getFullUiState();
  }

  listFiles(query = '', limit = 40) {
    const cfg = this.getConfig();
    const cwd = cfg.cwd;
    const now = Date.now();
    if (this.fileCache.cwd !== cwd || now - this.fileCache.at > 15000) {
      const collected = [];
      const stack = [''];
      while (stack.length > 0 && collected.length < 800) {
        const relDir = stack.pop();
        const absDir = relDir ? path.join(cwd, relDir) : cwd;
        let entries = [];
        try {
          entries = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const ent of entries) {
          const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            if (!IGNORED_DIRS.has(ent.name)) stack.push(relPath);
          } else {
            collected.push(relPath);
            if (collected.length >= 800) break;
          }
        }
      }
      collected.sort((a, b) => a.localeCompare(b));
      this.fileCache = { cwd, at: now, files: collected };
    }

    const q = String(query || '').trim().toLowerCase();
    const matches = q
      ? this.fileCache.files.filter((f) => f.toLowerCase().includes(q))
      : this.fileCache.files;
    return matches.slice(0, limit);
  }

  /**
   * Headless prompt execution used by the `ask_codex` Antigravity MCP tool.
   */
  async askCodex({
    prompt,
    cwd,
    model,
    effort,
    sandbox = 'workspace-write',
    threadId,
    timeoutMs = 180000,
  }) {
    await this.ensureRunning();
    const cfg = this.getConfig();
    const effectiveCwd = cwd || cfg.cwd;
    const effectiveModel = model || cfg.model;
    const effectiveEffort = effort || cfg.effort;

    let targetThreadId = threadId;
    if (!targetThreadId) {
      const started = await this.request(
        'thread/start',
        {
          model: effectiveModel,
          cwd: effectiveCwd,
          approvalPolicy: 'never',
          sandbox,
          ephemeral: false,
        },
        15000,
      );
      targetThreadId = started?.thread?.id;
    } else {
      await this.request(
        'thread/resume',
        {
          threadId: targetThreadId,
          cwd: effectiveCwd,
          approvalPolicy: 'never',
          sandbox,
        },
        15000,
      );
    }

    if (!targetThreadId) {
      throw new Error('无法创建 Codex 执行线程');
    }

    const turnRes = await this.request(
      'turn/start',
      {
        threadId: targetThreadId,
        input: [{ type: 'text', text: String(prompt || ''), text_elements: [] }],
        cwd: effectiveCwd,
        approvalPolicy: 'never',
        model: effectiveModel,
        effort: effectiveEffort,
      },
      15000,
    );

    const turnId = turnRes?.turn?.id;
    if (!turnId) {
      throw new Error('Codex turn/start 未返回 turn ID');
    }
    this.headlessTurns.add(turnId);

    const completed = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.turnWaiters.delete(turnId);
        this.headlessTurns.delete(turnId);
        this.request('turn/interrupt', { threadId: targetThreadId, turnId }, 5000).catch(() => {});
        reject(new Error(`Codex 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
      }, timeoutMs);
      this.turnWaiters.set(turnId, { resolve, reject, timer, items: [] });
    });

    const items = completed.items || [];
    const text = items
      .filter((i) => i.type === 'agentMessage' && i.text)
      .map((i) => i.text)
      .join('\n\n');
    const commands = items
      .filter((i) => i.type === 'commandExecution')
      .map((i) => ({ command: i.command, exitCode: i.exitCode, status: i.status }));
    const fileChanges = items
      .filter((i) => i.type === 'fileChange')
      .flatMap((i) => (i.changes || []).map((c) => ({ path: c.path, kind: c.kind })));

    return {
      threadId: targetThreadId,
      model: effectiveModel,
      effort: effectiveEffort,
      status: completed.turn?.status || 'completed',
      error: completed.turn?.error?.message || '',
      text,
      commands,
      fileChanges,
    };
  }

  async getFullUiState(extra = {}) {
    await this.ensureRunning();
    const cfg = this.getConfig();

    const activeTurnId = this.live.isStreaming ? this.live.activeTurnId : '';
    const messages = this.activeThread
      ? turnsToMessages(this.activeThread.turns || [], activeTurnId)
      : [];

    // Include optimistic streaming user prompt if active turn exists
    if (this.live.isStreaming && this.activeThread?.turns) {
      const activeTurn = this.activeThread.turns.find((t) => t.id === activeTurnId);
      if (activeTurn) {
        const userItem = (activeTurn.items || []).find((i) => i.type === 'userMessage');
        if (userItem) {
          const text = extractUserInputText(userItem.content);
          if (text) {
            messages.push({
              id: userItem.id || `${activeTurnId}_user`,
              role: 'user',
              text,
              timestamp: Date.now(),
            });
          }
        }
      }
    }

    const activeModelObj = this.models.find((m) => m.id === cfg.model || m.model === cfg.model) || this.models[0];
    const supportedEfforts = Array.isArray(activeModelObj?.supportedReasoningEfforts)
      ? activeModelObj.supportedReasoningEfforts.map((e) => e.reasoningEffort)
      : ['low', 'medium', 'high', 'xhigh'];

    return {
      backend: 'codex-app-server',
      cwd: cfg.cwd,
      model: cfg.model,
      effort: cfg.effort,
      supportedEfforts,
      sandbox: cfg.sandbox,
      approvalPolicy: cfg.approvalPolicy,
      approvalsReviewer: cfg.approvalsReviewer,
      serviceTier: cfg.serviceTier,
      threadId: this.activeThread?.id || '',
      threadName: this.activeThread?.name || this.activeThread?.preview || '',
      account: this.accountInfo?.account || null,
      subscription: readCodexSubscriptionInfo(),
      rateLimits: this.rateLimits,
      resetCreditsCount: this.rateLimitResetCredits?.availableCount ?? 0,
      tokenUsage: this.tokenUsage,
      models: this.models.map((m) => ({
        id: m.id,
        displayName: m.displayName || m.id,
        description: m.description || '',
        defaultEffort: m.defaultReasoningEffort || 'medium',
        supportedEfforts: (m.supportedReasoningEfforts || []).map((e) => e.reasoningEffort),
      })),
      threads: this.threads.map((t) => ({
        id: t.id,
        name: t.name || t.preview || '(无标题)',
        preview: t.preview || '',
        cwd: t.cwd || '',
        updatedAt: t.updatedAt || t.createdAt || 0,
        modelProvider: t.modelProvider || '',
      })),
      messages,
      live: { ...this.live, toolExecutions: [...this.live.toolExecutions] },
      ...extra,
    };
  }
}
