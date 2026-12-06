import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

export const ADVERSARIAL_REVIEW_PREAMBLE = [
  'Perform an ADVERSARIAL design and code review.',
  'Do not only list minor implementation bugs — challenge the approach, architecture, and hidden assumptions.',
  'Interrogate:',
  '1) Is this the right design, or would a simpler/safer alternative be better? Name the tradeoff.',
  '2) Which assumptions are unstated or fragile under real-world failures (auth, concurrency/races, data loss, rollback, permissions, scale)?',
  '3) Are there edge cases, silent error swallowing, or security/credential leaks?',
  'Cite specific file paths and symbols/lines. End with a concise verdict on whether the approach is sound.',
].join('\n');

const SENSITIVE_PATTERNS = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, rep: '[REDACTED_PRIVATE_KEY]' },
  { re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, rep: '[REDACTED_API_KEY]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, rep: '[REDACTED_GH_TOKEN]' },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, rep: '[REDACTED_GH_PAT]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, rep: '[REDACTED_AWS_KEY]' },
  { re: /\bAIza[0-9A-Za-z_-]{24,}\b/g, rep: '[REDACTED_GOOGLE_KEY]' },
  { re: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, rep: '[REDACTED_JWT]' },
  { re: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, rep: '$1[REDACTED_TOKEN]' },
];

/**
 * Redact common secrets and private keys before returning external agent output.
 */
export function redactSensitiveText(text) {
  let out = String(text ?? '');
  if (!out) return '';
  for (const { re, rep } of SENSITIVE_PATTERNS) {
    out = out.replace(re, rep);
  }
  return out;
}

// Sanitize every string, including future nested result/command fields.
export function sanitizeJobRecord(value) {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map(sanitizeJobRecord);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeJobRecord(item)]));
  return value;
}

export function validateAllowedPaths(value) {
  if (value == null) return value;
  if (!Array.isArray(value) || value.some(p => typeof p !== 'string' || !p.trim())) {
    throw new Error('allowedPaths must contain non-blank path patterns');
  }
  return value.map(p => p.trim());
}

export function canonicalWorkspace(cwd) {
  const resolved = fs.realpathSync(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const DANGEROUS_CMD_PATTERNS = [
  /\brm\s+-[^\n]*r[^\n]*f[^\n]*\s+(?:\/|~|\$HOME|[A-Za-z]:\\)/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bformat\s+[A-Za-z]:/i,
  /\b(?:shutdown|reboot|halt|poweroff)\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/,
  /\bdel\s+\/[fqs][^\n]*\s+[A-Za-z]:\\/i,
];

export function isDangerousVerifyCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s) return true;
  return DANGEROUS_CMD_PATTERNS.some((re) => re.test(s));
}

function appendBounded(buf, chunk, maxBytes = 32768) {
  const next = buf + chunk;
  if (next.length <= maxBytes) return next;
  const head = next.slice(0, Math.floor(maxBytes * 0.35));
  const tail = next.slice(-Math.floor(maxBytes * 0.6));
  return `${head}\n...[output truncated]...\n${tail}`;
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 1000,
      });
      if (result.error || result.status !== 0) throw result.error || new Error(`taskkill exited ${result.status}`);
    } else {
      process.kill(-proc.pid, 'SIGKILL');
    }
  } catch {
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
}

/**
 * Run a post-edit verification command (e.g. `node --check ...` or `npm test`) in `cwd`.
 */
export function runVerifyCommand(command, cwd, timeoutMs = 45000, signal) {
  if (signal?.aborted) return Promise.resolve({ ok: false, aborted: true, exitCode: -1, output: 'Verification cancelled.' });
  const cmd = String(command || '').trim();
  if (!cmd) {
    return Promise.resolve(null);
  }
  if (isDangerousVerifyCommand(cmd)) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      timedOut: false,
      command: redactSensitiveText(cmd),
      output: 'Blocked potentially destructive verifyCommand.',
    });
  }

  return new Promise((resolve) => {
    const startMs = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let aborted = false;
    let graceTimer;

    const proc = spawn(cmd, {
      cwd,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    const terminate = () => {
      clearTimeout(timer);
      killProcessTree(proc);
      // A descendant can retain pipes even after the shell exits. Do not wait
      // indefinitely for 'close'; sever our pipe handles after a bounded grace.
      graceTimer ??= setTimeout(() => {
        proc.stdout?.destroy(); proc.stderr?.destroy(); proc.unref();
        finish(-1);
      }, 1000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1, timeoutMs));
    const abort = () => { aborted = true; terminate(); };

    proc.stdout?.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk.toString('utf8'));
    });
    proc.stderr?.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk.toString('utf8'));
    });

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      signal?.removeEventListener('abort', abort);
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
      resolve({
        ok: !timedOut && !aborted && code === 0,
        aborted,
        exitCode: code ?? -1,
        timedOut,
        durationMs: Date.now() - startMs,
        command: redactSensitiveText(cmd),
        output: redactSensitiveText(combined || (timedOut ? 'Verification command timed out.' : '')),
      });
    };

    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();

    proc.on('error', (err) => {
      stderr = appendBounded(stderr, err?.message || String(err));
      finish(-1);
    });
    proc.on('close', (code) => finish(code));
  });
}

function normalizeRelPath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

function globToRegex(pattern) {
  const norm = normalizeRelPath(pattern);
  if (!norm) return null;
  const flags = process.platform === 'win32' ? 'i' : '';
  let expr = '';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          expr += '(?:.*/)?';
          i += 2;
        } else {
          expr += '.*';
          i += 1;
        }
      } else {
        expr += '[^/]*';
      }
    } else if (ch === '?') {
      expr += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      expr += `\\${ch}`;
    } else {
      expr += ch;
    }
  }
  const hasWildcard = /[*?]/.test(norm);
  const fullExpr = hasWildcard ? `^${expr}$` : `^${expr}(?:/.*)?$`;
  return new RegExp(fullExpr, flags);
}

/**
 * Audit edited file paths against an `allowedPaths` glob whitelist.
 */
export function findOutOfScopeFiles(filePaths, cwd, allowedPaths) {
  allowedPaths = validateAllowedPaths(allowedPaths);
  const regexes = allowedPaths?.length ? allowedPaths.map(globToRegex).filter(Boolean) : null;

  const resolvedCwd = path.resolve(String(cwd || '.'));
  const violations = [];
  for (const raw of filePaths || []) {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedCwd, raw);
    const rel = normalizeRelPath(path.relative(resolvedCwd, abs));
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      violations.push(String(raw));
      continue;
    }
    let contained = true;
    // Resolve the nearest existing ancestor too, so new files beneath a
    // directory symlink cannot escape containment.
    let ancestor = abs;
    while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    try {
      const realRel = path.relative(fs.realpathSync(resolvedCwd), fs.realpathSync(ancestor));
      contained = realRel !== '..' && !realRel.startsWith(`..${path.sep}`) && !path.isAbsolute(realRel);
    } catch { contained = false; }
    if (!contained || (regexes && !regexes.some((re) => re.test(rel)))) {
      violations.push(rel);
    }
  }
  return [...new Set(violations)];
}

// Snapshot limits are hard failures: an incomplete audit must never report success.
export const SNAPSHOT_LIMITS = Object.freeze({ maxFiles: 10000, maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 32 * 1024 * 1024 });
const HEAVY_DIRS = new Set(['node_modules', '.cache', '.next', '.nuxt', 'coverage', '__pycache__', '.venv']);
export function snapshotWorkspace(cwd, limits = SNAPSHOT_LIMITS) {
  cwd = fs.realpathSync(cwd);
  limits = { ...SNAPSHOT_LIMITS, ...limits };
  const files = new Map();
  files.index = new Map(); files.unsafe = [];
  let totalBytes = 0; let entries = 0;
  const readBounded = (absolute, stat) => {
    if (stat.size > limits.maxFileBytes || totalBytes + stat.size > limits.maxTotalBytes) throw new Error('Workspace snapshot byte limit exceeded');
    // O_NOFOLLOW where supported plus fstat prevents reading a swapped special
    // file. O_NONBLOCK avoids blocking on a FIFO substituted during traversal.
    const fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const actual = fs.fstatSync(fd);
      if (!actual.isFile()) throw new Error('Workspace snapshot file type changed');
      const capacity = Math.min(limits.maxFileBytes, limits.maxTotalBytes - totalBytes);
      if (actual.size > capacity) throw new Error('Workspace snapshot byte limit exceeded');
      const buffer = Buffer.alloc(Math.min(actual.size + 1, capacity + 1));
      let size = 0; let n;
      while (size < buffer.length && (n = fs.readSync(fd, buffer, size, buffer.length - size, null))) size += n;
      if (size > capacity || size > actual.size) throw new Error('Workspace snapshot file grew during read');
      totalBytes += size;
      return buffer.subarray(0, size);
    } finally { fs.closeSync(fd); }
  };
  const visit = (absolute, relative, metadata = false, ancestors = new Set()) => {
    if (++entries > limits.maxFiles) throw new Error('Workspace snapshot file count limit exceeded');
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      const target = fs.readlinkSync(absolute);
      let real;
      try { real = fs.realpathSync(absolute); } catch { files.unsafe.push(relative); }
      const rel = real && path.relative(cwd, real);
      if (real && (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) files.unsafe.push(relative);
      // External targets are never read; their presence makes containment
      // unprovable. Internal targets are also captured through the alias, even
      // when the target lives beneath a normally skipped output directory.
      const bytes = Buffer.from(target);
      totalBytes += bytes.length;
      if (totalBytes > limits.maxTotalBytes) throw new Error('Workspace snapshot byte limit exceeded');
      files.set(relative, { hash: `symlink:${target}`, bytes });
      if (real && !files.unsafe.includes(relative)) visit(real, `${relative}/@target`, metadata, ancestors);
    } else if (stat.isDirectory()) {
      const real = fs.realpathSync(absolute);
      if (ancestors.has(real) || ancestors.size >= 128) throw new Error('Workspace snapshot directory cycle/depth limit exceeded');
      const nextAncestors = new Set(ancestors).add(real);
      // Iterate entries rather than allocating an unbounded readdir array.
      const dir = fs.opendirSync(absolute);
      try {
        let entry;
        while ((entry = dir.readSync())) {
          if (relative === '.git' && ['objects', 'logs'].includes(entry.name)) continue;
          if (!metadata && entry.name === '.git') continue;
          if (!metadata && HEAVY_DIRS.has(entry.name) && fs.lstatSync(path.join(absolute, entry.name)).isDirectory()) continue;
          visit(path.join(absolute, entry.name), relative ? `${relative}/${entry.name}` : entry.name, metadata, nextAncestors);
        }
      } finally { dir.closeSync(); }
    } else if (stat.isFile()) {
      const bytes = readBounded(absolute, stat);
      files.set(relative, { hash: crypto.createHash('sha256').update(bytes).digest('hex'), bytes });
    } else {
      // Never open devices, sockets or FIFOs.
      files.unsafe.push(relative);
      files.set(relative, { hash: `special:${stat.mode}`, bytes: Buffer.alloc(0) });
    }
  };
  visit(cwd, '');
  const gitPath = path.join(cwd, '.git');
  if (fs.existsSync(gitPath)) {
    const stat = fs.lstatSync(gitPath);
    if (stat.isDirectory()) visit(gitPath, '.git', true);
    else if (stat.isFile()) {
      visit(gitPath, '.git', true);
      const pointer = files.get('.git').bytes.toString('utf8').match(/^gitdir: (.+)\s*$/);
      if (!pointer) throw new Error('Invalid worktree git metadata pointer');
      const gitDir = path.resolve(cwd, pointer[1].trim());
      const dirs = new Set([gitDir]);
      const commonPath = path.join(gitDir, 'commondir');
      if (fs.existsSync(commonPath)) {
        visit(commonPath, '.git/commondir', true);
        dirs.add(path.resolve(gitDir, files.get('.git/commondir').bytes.toString('utf8').trim()));
      }
      let i = 0;
      for (const dir of dirs) {
        for (const name of ['config', 'HEAD', 'refs', 'hooks', 'packed-refs', 'index']) {
          const absolute = path.join(dir, name);
          if (fs.existsSync(absolute)) visit(absolute, `.git/metadata-${i}/${name}`, true);
        }
        i++;
      }
    } else { visit(gitPath, '.git', true); }
  }
  return files;
}

export function auditWorkspace(before, cwd, policy = {}, reportedPaths = []) {
  if (reportedPaths.length > SNAPSHOT_LIMITS.maxFiles || reportedPaths.some(p => typeof p !== 'string' || !p.trim())) throw new Error('Invalid or excessive reported fileChanges');
  reportedPaths = reportedPaths.map(p => path.relative(cwd, path.resolve(cwd, p)).replace(/\\/g, '/'));
  const reported = new Set(reportedPaths);
  const after = snapshotWorkspace(cwd);
  const changed = [...new Set([...before.keys(), ...after.keys(), ...before.index.keys(), ...after.index.keys(), ...reportedPaths])]
    .filter(p => reported.has(p) || before.get(p)?.hash !== after.get(p)?.hash || before.index.get(p) !== after.index.get(p));
  const violations = [...findOutOfScopeFiles(changed, cwd, policy.allowedPaths), ...(before.unsafe || []), ...(after.unsafe || [])];
  for (const p of changed) {
    if ((!before.has(p) && policy.allowNewFiles === false) || policy.sandbox === 'read-only') violations.push(p);
  }
  let addedLines = 0; let deletedLines = 0;
  const diffBudget = { remaining: 1000000 };
  if (policy.maxAddedLines != null || policy.maxDeletedLines != null) {
    for (const p of changed) {
      const counts = countLineChanges(before.get(p)?.bytes, after.get(p)?.bytes, diffBudget);
      addedLines += counts.added; deletedLines += counts.deleted;
    }
  }
  const exceeded = ['maxChangedFiles', 'maxAddedLines', 'maxDeletedLines'].filter((key) =>
    policy[key] != null && ({ maxChangedFiles: changed.length, maxAddedLines: addedLines, maxDeletedLines: deletedLines })[key] > policy[key]);
  return { changed, outOfScopeFiles: [...new Set(violations)], addedLines, deletedLines, exceeded,
    scopeStatus: violations.length || exceeded.length ? 'scope_violation' : 'within_scope' };
}

// Myers is bounded by both input size and work. When exact counting would be
// too expensive, conservatively count all lines as changed (never undercount).
export function countLineChanges(before, after, budget = { remaining: 200000 }) {
  if (before?.equals(after || Buffer.alloc(0))) return { added: 0, deleted: 0 };
  const lineCount = bytes => {
    if (!bytes?.length) return 0;
    let n = bytes[bytes.length - 1] === 10 ? 0 : 1;
    for (const byte of bytes) if (byte === 10) n++;
    return n;
  };
  const fallback = () => ({ added: lineCount(after), deleted: lineCount(before) });
  if ((before?.length || 0) + (after?.length || 0) > 512 * 1024) return fallback();
  const lines = bytes => (bytes?.toString('utf8') || '').match(/[^\n]*\n|[^\n]+$/g) || [];
  const a = lines(before); const b = lines(after);
  if (a.length + b.length > 20000) return fallback();
  const frontier = new Map([[1, 0]]);
  let work = 0;
  for (let d = 0; d <= a.length + b.length; d++) {
    for (let k = -d; k <= d; k += 2) {
      if (++work > 200000 || --budget.remaining < 0) return fallback();
      let x = k === -d || (k !== d && (frontier.get(k - 1) ?? -1) < (frontier.get(k + 1) ?? -1))
        ? (frontier.get(k + 1) ?? 0) : (frontier.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) { x++; y++; }
      frontier.set(k, x);
      if (x >= a.length && y >= b.length) return { added: (d + b.length - a.length) / 2, deleted: (d + a.length - b.length) / 2 };
    }
  }
  return fallback();
}

export function workerInstructions(policy) {
  return [
    'Antigravity is the primary orchestrator. You are a bounded Codex worker.',
    'Make only the minimal sufficient edits for the assigned task. Do not expand scope; return blockers to Antigravity.',
    'Do not add unrequested tests, dependencies, documentation, formatting, or refactors.',
    `Task and scope contract: ${JSON.stringify(policy)}`,
    policy.verifyCommand ? `The host will run verification: ${policy.verifyCommand}. Do not run it redundantly.` : '',
    `Verification owner: ${policy.verificationOwner}. Test policy: ${policy.testPolicy}.`,
    `New files allowed: ${policy.allowNewFiles}. Dependencies allowed: ${policy.allowDependencies}.`,
  ].filter(Boolean).join('\n');
}

export function normalizeModels(models) {
  const fallback = { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] };
  const normalized = (models || []).map(m => ({ ...m, id: m.id || m.model, model: m.model || m.id,
    displayName: m.displayName || m.model || m.id,
    supportedReasoningEfforts: m.supportedReasoningEfforts?.length ? m.supportedReasoningEfforts : fallback.supportedReasoningEfforts,
  })).filter(m => m.model);
  return normalized.length ? normalized : [fallback];
}

export function selectModelEffort(models, model = 'gpt-6.1-sol', effort = 'medium') {
  const selected = models.find(m => m.model === model || m.id === model) || models.find(m => m.model === 'gpt-6.1-sol') || models[0];
  const efforts = selected.supportedReasoningEfforts.map(e => typeof e === 'string' ? e : e.reasoningEffort);
  const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const nearest = [...efforts].sort((a, b) => Math.abs(order.indexOf(a) - order.indexOf(effort)) - Math.abs(order.indexOf(b) - order.indexOf(effort)))[0];
  return { model: selected.model, effort: efforts.includes(effort) ? effort : nearest };
}
