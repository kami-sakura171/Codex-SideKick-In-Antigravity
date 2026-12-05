import path from 'node:path';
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
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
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
export function runVerifyCommand(command, cwd, timeoutMs = 45000) {
  const cmd = String(command || '').trim();
  if (!cmd) {
    return Promise.resolve(null);
  }
  if (isDangerousVerifyCommand(cmd)) {
    return Promise.resolve({
      ok: false,
      exitCode: -1,
      timedOut: false,
      command: cmd,
      output: 'Blocked potentially destructive verifyCommand.',
    });
  }

  return new Promise((resolve) => {
    const startMs = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const proc = spawn(cmd, {
      cwd,
      shell: true,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc);
    }, Math.max(2000, timeoutMs));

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
      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code ?? -1,
        timedOut,
        durationMs: Date.now() - startMs,
        command: cmd,
        output: redactSensitiveText(combined || (timedOut ? 'Verification command timed out.' : '')),
      });
    };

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
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) return [];
  const regexes = allowedPaths.map(globToRegex).filter(Boolean);
  if (regexes.length === 0) return [];

  const resolvedCwd = path.resolve(String(cwd || '.'));
  const violations = [];
  for (const raw of filePaths || []) {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(resolvedCwd, raw);
    const rel = normalizeRelPath(path.relative(resolvedCwd, abs));
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      violations.push(String(raw));
      continue;
    }
    if (!regexes.some((re) => re.test(rel))) {
      violations.push(rel);
    }
  }
  return [...new Set(violations)];
}
