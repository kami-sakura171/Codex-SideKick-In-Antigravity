import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { mergeRateLimitSnapshot, subscriptionFromClaims } from './account-state.mjs';
import {
  ADVERSARIAL_REVIEW_PREAMBLE,
  snapshotWorkspace, auditWorkspace, workerInstructions, normalizeModels, selectModelEffort,
  findOutOfScopeFiles, sanitizeJobRecord, validateAllowedPaths, canonicalWorkspace,
  redactSensitiveText,
  runVerifyCommand,
} from './headless-utils.mjs';

const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB per uploaded image
const MAX_PREVIEW_READ_BYTES = 15 * 1024 * 1024;
const MAX_MESSAGE_ATTACHMENTS = 4;
const ALLOWED_IMAGE_MIMES = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
]);

function detectImageMimeFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function inferImageMimeFromExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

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
function readCodexSubscriptionInfo(userId = null) {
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
    if (userId && claim?.chatgpt_user_id !== userId && claim?.user_id !== userId) return null;
    return subscriptionFromClaims(payload);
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

function findNpmCliPath() {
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
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function findDesktopBinaryPath(exeName) {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return findNewestCodexExeInDir(path.join(localAppData, 'OpenAI', 'Codex', 'bin'), exeName);
  }
  if (process.platform === 'darwin') {
    for (const macBin of [
      '/Applications/Codex.app/Contents/Resources/codex',
      path.join(os.homedir(), 'Applications', 'Codex.app', 'Contents/Resources/codex'),
    ]) {
      if (fs.existsSync(macBin)) return macBin;
    }
  }
  return null;
}

function findAnyExtensionBinary(exeName) {
  for (const extDir of [
    path.join(os.homedir(), '.vscode', 'extensions'),
    path.join(os.homedir(), '.antigravity', 'extensions'),
    path.join(os.homedir(), '.cursor', 'extensions'),
  ]) {
    const extExe = findExtensionCodexBinary(extDir, exeName);
    if (extExe) return extExe;
  }
  return null;
}

/**
 * Discover available local Codex runtimes for explicit selection & diagnostics.
 */
export function discoverAvailableRuntimes() {
  const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const found = [];
  if (process.env.CODEX_CLI_BIN && fs.existsSync(process.env.CODEX_CLI_BIN)) {
    found.push({ source: 'env-bin', label: '环境变量 CODEX_CLI_BIN', path: process.env.CODEX_CLI_BIN });
  }
  const npmJs = findNpmCliPath();
  if (npmJs) found.push({ source: 'npm-cli', label: 'npm CLI (@openai/codex)', path: npmJs });
  const desktopExe = findDesktopBinaryPath(exeName);
  if (desktopExe) found.push({ source: 'desktop-client', label: 'Codex 桌面客户端内置', path: desktopExe });
  const extExe = findAnyExtensionBinary(exeName);
  if (extExe) found.push({ source: 'ide-extension', label: 'VS Code / 编辑器扩展内置', path: extExe });
  return found;
}

/**
 * Locate local Codex runtime: preserves default auto-discovery priority while supporting
 * explicit runtime selection (`npm-cli`, `desktop-client`, `ide-extension`, or `custom`).
 */
export function resolveCodexLaunch(opts = {}) {
  const exeName = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const sourcePref = typeof opts === 'string' ? opts : (opts.runtimeSource || 'auto');
  const customPath = typeof opts === 'object' && typeof opts.customRuntimePath === 'string'
    ? opts.customRuntimePath.trim()
    : '';

  if (sourcePref === 'custom') {
    if (!customPath || !fs.existsSync(customPath)) {
      throw new Error(`指定的自定义运行时路径不存在: ${customPath || '(空)'}`);
    }
    if (customPath.toLowerCase().endsWith('.js')) {
      return { command: process.execPath, argsPrefix: [customPath], path: customPath, source: 'custom' };
    }
    return { command: customPath, argsPrefix: [], path: customPath, source: 'custom' };
  }

  if (sourcePref === 'npm-cli') {
    const npmJs = findNpmCliPath();
    if (!npmJs) throw new Error('未找到全局 npm CLI (@openai/codex/bin/codex.js)。');
    return { command: process.execPath, argsPrefix: [npmJs], path: npmJs, source: 'npm-cli' };
  }

  if (sourcePref === 'desktop-client') {
    const desktopExe = findDesktopBinaryPath(exeName);
    if (!desktopExe) throw new Error('未找到桌面客户端内置的 codex 运行时。');
    return { command: desktopExe, argsPrefix: [], path: desktopExe, source: 'desktop-client' };
  }

  if (sourcePref === 'ide-extension') {
    const extExe = findAnyExtensionBinary(exeName);
    if (!extExe) throw new Error('未找到 VS Code / 编辑器扩展内置的 codex 运行时。');
    return { command: extExe, argsPrefix: [], path: extExe, source: 'ide-extension' };
  }

  // Default auto-discovery order (preserved unchanged)
  if (process.env.CODEX_CLI_BIN && fs.existsSync(process.env.CODEX_CLI_BIN)) {
    return { command: process.env.CODEX_CLI_BIN, argsPrefix: [], path: process.env.CODEX_CLI_BIN, source: 'env-bin' };
  }
  const npmJs = findNpmCliPath();
  if (npmJs) {
    return { command: process.execPath, argsPrefix: [npmJs], path: npmJs, source: 'npm-cli' };
  }
  const desktopExe = findDesktopBinaryPath(exeName);
  if (desktopExe) {
    return { command: desktopExe, argsPrefix: [], path: desktopExe, source: 'desktop-client' };
  }
  const extExe = findAnyExtensionBinary(exeName);
  if (extExe) {
    return { command: extExe, argsPrefix: [], path: extExe, source: 'ide-extension' };
  }
  return null;
}

export function resolveCodexCliPath(opts) {
  const launch = resolveCodexLaunch(opts);
  if (!launch) return null;
  return launch.path || launch.argsPrefix[0] || launch.command;
}

function parseCodexVersion(userAgent = '') {
  const m = String(userAgent || '').match(/\/([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/);
  return m ? m[1] : '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isUnsupportedRpcError(err) {
  if (!err) return false;
  if (err.rpcCode === -32601 || err.rpcCode === -32602) return true;
  const msg = String(err.message || '');
  return /unknown field|unknown variant|invalid params|method not found|missing field/i.test(msg);
}

function isBusyWriterError(err) {
  const msg = String(err?.message || '');
  return /active writer|live local writer|already locked|locked by another|thread is busy|writer lock|in use/i.test(msg);
}

function isTerminalTurnStatus(status) {
  const s = String(status || '').toLowerCase();
  return s === 'completed' || s === 'failed' || s === 'interrupted' || s === 'cancelled' || s === 'canceled';
}

function isAmbiguousSendError(err) {
  const msg = String(err?.message || '');
  if (/超时|timeout|EPIPE|destroyed|已手动重启或停止|exited with code|connection closed/i.test(msg)) {
    return true;
  }
  return err?.rpcCode === undefined && /channel closed|stream ended|socket/i.test(msg);
}

function hasLoadedTurnItems(turn) {
  if (!turn || !Array.isArray(turn.items)) return false;
  if (turn.itemsView === 'notLoaded' || turn.itemsView === 'summary') return false;
  if (turn.itemsView === 'full') return true;
  return turn.items.length > 0;
}

function mergeTurn(existing, incoming) {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const useIncomingItems = hasLoadedTurnItems(incoming) || !hasLoadedTurnItems(existing);
  const items = useIncomingItems
    ? (Array.isArray(incoming.items) ? incoming.items : (existing.items || []))
    : (Array.isArray(existing.items) ? existing.items : []);
  const itemsView = hasLoadedTurnItems(incoming)
    ? (incoming.itemsView || 'full')
    : (existing.itemsView || incoming.itemsView);
  return {
    ...existing,
    ...incoming,
    items,
    ...(itemsView ? { itemsView } : {}),
  };
}

function mergeTurns(existing = [], incoming = []) {
  const result = [];
  const positions = new Map();
  for (const turn of existing || []) {
    if (!turn) continue;
    if (!turn.id) {
      result.push(turn);
      continue;
    }
    const idx = positions.get(turn.id);
    if (idx === undefined) {
      positions.set(turn.id, result.length);
      result.push(turn);
    } else {
      result[idx] = mergeTurn(result[idx], turn);
    }
  }
  for (const turn of incoming || []) {
    if (!turn) continue;
    if (!turn.id) {
      result.push(turn);
      continue;
    }
    const idx = positions.get(turn.id);
    if (idx === undefined) {
      positions.set(turn.id, result.length);
      result.push(turn);
    } else {
      result[idx] = mergeTurn(result[idx], turn);
    }
  }
  return result;
}

function isTransientClosingError(err) {
  const msg = String(err?.message || '');
  return /shutting down|closing|connection closed|channel closed|epipe|broken pipe|eof/i.test(msg);
}

/**
 * Extract structured text + image attachment metadata from a Codex UserInput content array.
 */
function parseUserMessageContent(content = [], registerImage = null) {
  if (!Array.isArray(content)) return { text: '', attachments: [] };
  const textParts = [];
  const attachments = [];

  for (let i = 0; i < content.length; i += 1) {
    const part = content[i];
    if (!part) continue;
    if (part.type === 'text') {
      if (part.text) textParts.push(part.text);
    } else if (part.type === 'mention') {
      textParts.push(`@${part.name || part.path || 'ref'}`);
    } else if (part.type === 'skill') {
      textParts.push(`$${part.name || 'skill'}`);
    } else if (part.type === 'localImage') {
      const imgPath = String(part.path || '');
      const name = path.basename(imgPath || `image-${i + 1}`);
      let exists = false;
      try {
        exists = Boolean(imgPath && fs.existsSync(imgPath) && fs.statSync(imgPath).isFile());
      } catch {
        exists = false;
      }
      const meta = registerImage
        ? registerImage({
            kind: 'localImage',
            path: imgPath,
            name,
            mimeType: inferImageMimeFromExt(imgPath),
            previewAvailable: exists,
          })
        : {
            id: `local_${i}`,
            kind: 'image',
            name,
            mimeType: inferImageMimeFromExt(imgPath),
            previewAvailable: exists,
          };
      attachments.push(meta);
    } else if (part.type === 'image') {
      const url = String(part.url || '');
      const dataMatch = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/i);
      const mimeType = dataMatch ? dataMatch[1].toLowerCase() : 'image/png';
      const ext = mimeType.split('/')[1] || 'png';
      const name = `image-${attachments.length + 1}.${ext === 'jpeg' ? 'jpg' : ext}`;
      const canPreview = url.startsWith('data:image/') || url.startsWith('https://') || url.startsWith('http://');
      const meta = registerImage
        ? registerImage({
            kind: 'image',
            url,
            name,
            mimeType,
            previewAvailable: canPreview,
          })
        : {
            id: `img_${i}`,
            kind: 'image',
            name,
            mimeType,
            previewAvailable: canPreview,
          };
      attachments.push(meta);
    }
  }

  return {
    text: textParts.join('\n'),
    attachments,
  };
}

function extractUserInputText(content = []) {
  return parseUserMessageContent(content).text;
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

function extractFileChanges(item) {
  if (!item || item.type !== 'fileChange' || !Array.isArray(item.changes)) return [];
  const files = [];
  for (const c of item.changes) {
    if (!c?.path) continue;
    const counts = countDiffLines(c.diff || '');
    files.push({
      path: c.path,
      added: counts.added,
      removed: counts.removed,
      diff: c.diff || '',
    });
  }
  return files;
}

/**
 * Convert an ordered array of Codex ThreadItems (or live stream items) into sequential UI blocks.
 * Only consecutive tools are grouped into a `toolGroup`; text breaks groups cleanly.
 */
function buildSequentialBlocks(rawItems = []) {
  const blocks = [];
  let groupSeq = 0;

  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (!item || item.type === 'userMessage') continue;

    if (item.type === 'reasoning') {
      const txt = typeof item.text === 'string'
        ? item.text
        : (Array.isArray(item.summary) && item.summary.length
          ? item.summary.join('\n\n')
          : (Array.isArray(item.content) ? item.content.join('\n') : ''));
      if (!txt) continue;
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'thinking') {
        prev.text = `${prev.text}\n\n${txt}`;
      } else {
        blocks.push({ id: item.id || `think_${i}`, kind: 'thinking', text: txt });
      }
      continue;
    }

    if (item.type === 'agentMessage') {
      const txt = String(item.text || '');
      if (!txt) continue;
      blocks.push({
        id: item.id || `msg_${i}`,
        kind: 'assistantText',
        text: txt,
        phase: item.phase || null,
      });
      continue;
    }

    if (item.type === 'plan') {
      const txt = String(item.text || '');
      if (!txt) continue;
      blocks.push({
        id: item.id || `plan_${i}`,
        kind: 'plan',
        text: txt,
      });
      continue;
    }

    if (item.type === 'fileChange') {
      const files = Array.isArray(item.files) ? item.files : extractFileChanges(item);
      if (files.length) {
        const prev = blocks[blocks.length - 1];
        if (prev && prev.kind === 'fileChanges') {
          for (const f of files) {
            const existing = prev.files.find((x) => x.path === f.path);
            if (existing) {
              existing.added += f.added || 0;
              existing.removed += f.removed || 0;
              existing.diff = existing.diff ? `${existing.diff}\n${f.diff || ''}` : (f.diff || '');
            } else {
              prev.files.push({ ...f });
            }
          }
        } else {
          blocks.push({
            id: item.id || `fc_${i}`,
            kind: 'fileChanges',
            files: files.map((f) => ({ ...f })),
          });
        }
      }
      continue;
    }

    const toolCard = item.kind === 'toolCard' && item.tool ? item.tool : normalizeToolItem(item);
    if (toolCard) {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'toolGroup') {
        prev.tools.push(toolCard);
      } else {
        blocks.push({
          id: `tg_${++groupSeq}_${toolCard.toolCallId || i}`,
          kind: 'toolGroup',
          tools: [toolCard],
        });
      }
    }
  }

  return blocks;
}

/**
 * Convert Codex Turn list from `thread/resume` or `thread/read` into chat messages
 * while preserving the exact sequential order of user messages, assistant text, tool groups, and file changes.
 */
function turnsToMessages(turns = [], activeTurnId = '', registerImage = null) {
  const messages = [];
  for (const turn of turns) {
    if (!turn || turn.id === activeTurnId) continue;
    const items = Array.isArray(turn.items) ? turn.items : [];
    const assistantItems = [];

    for (const item of items) {
      if (!item) continue;
      if (item.type === 'userMessage') {
        const parsed = parseUserMessageContent(item.content, registerImage);
        if (parsed.text || parsed.attachments.length > 0) {
          messages.push({
            id: item.id || `${turn.id}_user`,
            turnId: turn.id,
            role: 'user',
            text: parsed.text,
            attachments: parsed.attachments,
            timestamp: turn.startedAt ? turn.startedAt * 1000 : Date.now(),
          });
        }
        continue;
      }
      assistantItems.push(item);
    }

    const blocks = buildSequentialBlocks(assistantItems);
    const thinkingParts = blocks.filter((b) => b.kind === 'thinking').map((b) => b.text);
    const toolExecutions = blocks.filter((b) => b.kind === 'toolGroup').flatMap((b) => b.tools);
    const fileEdits = blocks.filter((b) => b.kind === 'fileChanges').flatMap((b) => b.files);
    const rawMarkdown = blocks
      .filter((b) => b.kind === 'assistantText' || b.kind === 'plan')
      .map((b) => (b.kind === 'plan' ? `**Plan**\n${b.text}` : b.text))
      .filter(Boolean)
      .join('\n\n');

    const computedDurationMs = typeof turn.durationMs === 'number'
      ? turn.durationMs
      : (turn.startedAt && turn.completedAt ? Math.max(0, (turn.completedAt - turn.startedAt) * 1000) : null);

    if (blocks.length > 0 || turn.error?.message) {
      messages.push({
        id: `${turn.id}_assistant`,
        turnId: turn.id,
        role: 'assistant',
        blocks,
        rawMarkdown,
        // Backwards-compatible summary fields
        thinking: thinkingParts.join('\n\n'),
        toolExecutions,
        fileEdits,
        text: rawMarkdown,
        error: turn.error?.message || '',
        durationMs: computedDurationMs,
        timestamp: turn.completedAt ? turn.completedAt * 1000 : Date.now(),
      });
    }
  }
  return messages;
}

export async function writeLocalClipboard(text, opts = {}) {
  const str = String(text ?? '');
  if (
    process.env.SSH_CONNECTION ||
    process.env.SSH_TTY ||
    process.env.REMOTE_CONTAINERS ||
    process.env.CODESPACES
  ) {
    throw new Error('当前处于远程会话环境，无法安全写入本地剪贴板，请使用手动复制。');
  }

  let cmd = '';
  let args = [];
  if (process.platform === 'win32') {
    cmd = 'powershell.exe';
    args = [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-Command',
      [
        "$ErrorActionPreference = 'Stop'",
        'try {',
        '  [Console]::InputEncoding = [System.Text.Encoding]::UTF8',
        '  Set-Clipboard -Value ([Console]::In.ReadToEnd()) -ErrorAction Stop',
        '  exit 0',
        '} catch {',
        '  [Console]::Error.WriteLine($_.Exception.Message)',
        '  exit 1',
        '}',
      ].join('\n'),
    ];
  } else if (process.platform === 'darwin') {
    cmd = 'pbcopy';
    args = [];
  } else {
    cmd = process.env.WAYLAND_DISPLAY ? 'wl-copy' : 'xclip';
    args = process.env.WAYLAND_DISPLAY ? [] : ['-selection', 'clipboard'];
  }

  const spawnFn = opts._spawn || spawn;
  await new Promise((resolve, reject) => {
    const child = spawnFn(cmd, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr?.on('data', (d) => {
      stderr = `${stderr}${d.toString('utf8')}`.slice(-500);
    });
    child.on('error', (err) => reject(new Error(`剪贴板命令启动失败: ${err.message}`)));
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `剪贴板写入失败 (exit ${code})`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(str, 'utf8');
  });

  return { copied: true };
}

/**
 * Manages the local `codex app-server --stdio` JSON-RPC 2.0 daemon and UI state.
 */
export class CodexRuntimeManager {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'codex-config.json');
    this.attachmentsDir = path.join(dataDir, 'attachments');
    this.attachmentStore = new Map(); // attachmentId -> { id, kind, filePath?, url?, name, mimeType, sizeBytes, width?, height? }
    this.proc = null;
    this.initialized = false;
    this.startPromise = null;
    this.nextRpcId = 1;
    this.pendingRequests = new Map();
    this.turnWaiters = new Map(); // turnId -> { resolve, reject, timer, items }
    this.fileCache = { cwd: '', at: 0, files: [] };

    // Cached state from Codex app-server
    this.models = [];
    this.threads = [];
    this.threadsNextCursor = null;
    this.threadsHasMore = false;
    this.activeThread = null;
    this.activeThreadCwd = '';
    this.switchSeq = 0;
    this.sendSeq = 0;
    this.pendingSend = null;
    this.turnsPagination = { threadId: '', nextCursor: null, hasMore: false, hasPagedOlder: false };
    this.resumeStatus = { state: 'none', threadCwd: '', error: '' };
    this.accountInfo = null;
    this.rateLimits = null;
    this.rateLimitsByLimitId = {};
    this.accountUpdatedAt = 0;
    this.accountRefreshAttemptAt = 0;
    this.accountRefreshPromise = null;
    this.accountRefreshError = "";
    this.rateLimitsRevision = 0;
    this.rateLimitResetCredits = null;
    this.tokenUsage = null;
    this.pendingHeadlessStarts = new Map();
    this.headlessTurns = new Set(); // turnIds initiated by headless ask_codex / review_with_codex
    this.headlessJobsPath = path.join(dataDir, 'headless-jobs.json');
    this.jobRuntime = new Map();
    this.threadLocks = new Map();
    this.workspaceLocks = new Map();
    this.headlessJobs = new Map(); // jobId -> job record
    this.turnToJobId = new Map(); // turnId -> jobId
    this.#loadHeadlessJobs();
    this.supportsStateDbList = true;
    this.supportsPaginatedTurns = true;

    this.runtimeInfo = {
      source: '',
      path: '',
      command: '',
      version: '',
      userAgent: '',
      startedAt: '',
    };
    this.diagnostics = {
      duplicates: null,
      errors: [],
      notes: [],
    };

    this.live = this.#freshLiveState();
  }

  #recordDiagError(method, err, threadId = '') {
    this.diagnostics.errors.unshift({
      at: new Date().toISOString(),
      method,
      threadId: threadId || '',
      code: err?.rpcCode ?? null,
      message: String(err?.message || err || 'Unknown error').slice(0, 300),
    });
    if (this.diagnostics.errors.length > 20) {
      this.diagnostics.errors.length = 20;
    }
  }

  #recordDiagNote(note) {
    this.diagnostics.notes.unshift({ at: new Date().toISOString(), note: String(note).slice(0, 200) });
    if (this.diagnostics.notes.length > 10) {
      this.diagnostics.notes.length = 10;
    }
  }

  #freshLiveState() {
    return {
      isSubmitting: false,
      confirmingSend: false,
      sendUncertain: false,
      isStreaming: false,
      activeTurnId: '',
      startedAtMs: 0,
      thinking: '',
      text: '',
      planText: '',
      turnDiff: '',
      toolExecutions: [],
      items: [], // Ordered live ThreadItem/stream entries by itemId
      pendingApproval: null, // { id, method, params, summary }
      lastError: '',
      notifications: [],
    };
  }

  #invalidatePendingSend() {
    this.sendSeq += 1;
    this.pendingSend = null;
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
      runtimeSource: ['auto', 'npm-cli', 'desktop-client', 'ide-extension', 'custom'].includes(saved.runtimeSource)
        ? saved.runtimeSource
        : 'auto',
      customRuntimePath: typeof saved.customRuntimePath === 'string' ? saved.customRuntimePath.trim() : '',
      resumeTimeoutMs: Number.isFinite(Number(saved.resumeTimeoutMs))
        ? Math.max(3000, Math.min(120000, Number(saved.resumeTimeoutMs)))
        : 15000,
      lastThreadId: typeof saved.lastThreadId === 'string' ? saved.lastThreadId.trim() : '',
    };
  }

  updateConfig(patch = {}) {
    const current = readJsonSafe(this.configPath, {});
    const next = { ...current };
    let needsRestart = false;

    if (typeof patch.cwd === 'string' && patch.cwd.trim()) {
      const target = patch.cwd.trim();
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        throw new Error(`工作目录不存在: ${target}`);
      }
      if (target !== current.cwd) {
        this.fileCache = { cwd: '', at: 0, files: [] };
        if (this.activeThread?.id) {
          this.activeThreadCwd = target;
          if (this.resumeStatus?.state === 'resumed' || this.resumeStatus?.state === 'cwd_invalid') {
            this.resumeStatus = {
              ...this.resumeStatus,
              threadCwd: target,
            };
          }
        }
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
    if (['auto', 'npm-cli', 'desktop-client', 'ide-extension', 'custom'].includes(patch.runtimeSource)) {
      if (patch.runtimeSource !== (current.runtimeSource || 'auto')) needsRestart = true;
      next.runtimeSource = patch.runtimeSource;
    }
    if (typeof patch.customRuntimePath === 'string') {
      const trimmed = patch.customRuntimePath.trim();
      if (trimmed !== (current.customRuntimePath || '')) needsRestart = true;
      next.customRuntimePath = trimmed;
    }
    if (patch.resumeTimeoutMs !== undefined) {
      const ms = Number(patch.resumeTimeoutMs);
      if (Number.isFinite(ms)) {
        next.resumeTimeoutMs = Math.max(3000, Math.min(120000, Math.round(ms)));
      }
    }
    if (typeof patch.lastThreadId === 'string') {
      next.lastThreadId = patch.lastThreadId;
    }

    writeJsonSafe(this.configPath, next);
    if (needsRestart) {
      this.stop();
    }
    return this.getConfig();
  }

  stop() {
    const oldProc = this.proc;
    this.proc = null;
    this.initialized = false;
    this.startPromise = null;
    this.#invalidatePendingSend();
    this.live.isSubmitting = false;
    this.live.confirmingSend = false;
    this.live.isStreaming = false;
    this.live.activeTurnId = '';
    this.live.pendingApproval = null;
    this.accountInfo = null;
    this.rateLimits = null;
    this.rateLimitsByLimitId = {};
    this.rateLimitResetCredits = null;
    this.accountUpdatedAt = 0;
    this.accountRefreshAttemptAt = 0;
    this.accountRefreshPromise = null;
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Codex 运行时已手动重启或停止'));
    }
    this.pendingRequests.clear();
    for (const [, waiter] of this.turnWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Codex 运行时已手动重启或停止'));
    }
    this.turnWaiters.clear();
    for (const [jobId, runtime] of this.jobRuntime) {
      const job = this.headlessJobs.get(jobId);
      if (job && ['running', 'awaiting_confirmation', 'stopping'].includes(job.status)) {
        runtime.controller.abort();
        this.#failHeadlessJob(job, new Error('Codex runtime stopped'));
        if (!runtime.started) this.#releaseHeadlessJob(job);
      }
    }
    if (oldProc && !oldProc.killed) {
      try {
        oldProc.kill();
      } catch {}
    }
  }

  async ensureRunning() {
    if (this.proc && !this.proc.killed && this.initialized) return;
    if (this.startPromise) return this.startPromise;

    const starting = this.#spawnAppServer();
    this.startPromise = starting;
    try {
      await starting;
    } finally {
      if (this.startPromise === starting) this.startPromise = null;
    }
  }

  async #spawnAppServer() {
    const cfg = this.getConfig();
    const launch = resolveCodexLaunch({
      runtimeSource: cfg.runtimeSource,
      customRuntimePath: cfg.customRuntimePath,
    });
    if (!launch) {
      throw new Error('未在本机找到 Codex CLI、Codex 桌面客户端或 VS Code Codex 扩展的 codex 运行时。');
    }

    const proc = spawn(launch.command, [...launch.argsPrefix, 'app-server', '--stdio'], {
      cwd: cfg.cwd,
      env: { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc = proc;
    this.initialized = false;
    this.live = this.#freshLiveState();
    this.supportsStateDbList = true;
    this.supportsPaginatedTurns = true;
    this.runtimeInfo = {
      source: launch.source,
      path: launch.path || launch.argsPrefix[0] || launch.command,
      command: launch.command,
      version: '',
      userAgent: '',
      startedAt: new Date().toISOString(),
    };

    const decoder = new StringDecoder('utf8');
    let buffer = '';
    proc.stdout.on('data', (chunk) => {
      if (this.proc !== proc) return;
      buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      while (true) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line.trim()) continue;
        try {
          this.#handleJsonRpcLine(JSON.parse(line), proc);
        } catch {
          // ignore malformed line
        }
      }
    });

    let stderrTail = '';
    proc.stderr.on('data', (chunk) => {
      if (this.proc !== proc) return;
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });

    // Failed executable launches emit error without exit. Pipes may fail independently.
    proc.on('error', (err) => {
      if (this.proc !== proc) return;
      this.live.lastError = `Codex app-server 启动失败: ${err.message}`;
      this.stop();
    });
    proc.stdin.on('error', (err) => {
      if (this.proc !== proc) return;
      this.live.lastError = `Codex app-server 写入失败: ${err.message}`;
      this.stop();
    });

    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.initialized = false;
      this.live.pendingApproval = null;
      this.#invalidatePendingSend();
      this.live.isSubmitting = false;
      this.live.confirmingSend = false;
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

    let initRes;
    try {
      initRes = await this.request(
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
    } catch (err) {
      if (this.proc === proc) this.stop();
      throw err;
    }
    if (this.proc !== proc) throw new Error('Codex 启动已取消');
    this.runtimeInfo.userAgent = initRes?.userAgent || '';
    this.runtimeInfo.version = parseCodexVersion(initRes?.userAgent || '');
    this.notify('initialized');
    this.initialized = true;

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
      const fail = (err) => {
        if (!err || !this.pendingRequests.has(id)) return;
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err);
      };
      try {
        this.proc.stdin.write(JSON.stringify(payload) + '\n', fail);
      } catch (err) { fail(err); }
    });
  }

  #sendServerResponse(id, result, error) {
    if (!this.proc || !this.proc.stdin.writable) return;
    const payload = error
      ? { jsonrpc: '2.0', id, error }
      : { jsonrpc: '2.0', id, result };
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  #handleJsonRpcLine(msg, proc = this.proc) {
    if (proc && this.proc !== proc) return;
    // 1. Response to client request
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const pending = this.pendingRequests.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || JSON.stringify(msg.error));
          err.rpcCode = msg.error.code;
          err.rpcData = msg.error.data;
          pending.reject(err);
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
    const startingJob = this.pendingHeadlessStarts.get(params.threadId)?.job;
    const headlessJob = startingJob || this.headlessJobs.get(this.turnToJobId.get(turnId));

    // If initiated by headless ask_codex, auto-resolve according to sandbox
    if (startingJob || (turnId && this.headlessTurns.has(turnId))) {
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        const allow = headlessJob?.sandbox !== 'read-only' && headlessJob?.status === 'running';
        this.#sendServerResponse(id, { decision: allow ? 'accept' : 'decline' });
        return;
      }
      if (method === 'item/tool/requestUserInput') {
        this.#sendServerResponse(id, { answers: {} });
        return;
      }
    }

    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'item/tool/requestUserInput') {
      if (params.threadId && params.threadId !== this.activeThread?.id) {
        this.#sendServerResponse(id, method === 'item/tool/requestUserInput'
          ? { answers: {} } : { decision: 'decline' });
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

  #upsertLiveStreamItem(itemId, type, updater) {
    const id = String(itemId || `${type}_default`);
    let entry = this.live.items.find((x) => x.id === id);
    if (!entry) {
      entry = { id, type };
      this.live.items.push(entry);
    }
    updater(entry);
    return entry;
  }

  #isActivePanelTurn(params) {
    if (!this.activeThread?.id) return false;
    if (params?.threadId && params.threadId !== this.activeThread.id) return false;
    if (!this.live.activeTurnId || params?.turnId !== this.live.activeTurnId) return false;
    if (this.headlessTurns.has(params.turnId)) return false;
    return true;
  }

  #handleNotification(method, params) {
    const starting = this.pendingHeadlessStarts.get(params.threadId);
    if (starting) {
      if (method === 'turn/started' && params.turn?.id) {
        starting.turnId = params.turn.id;
        this.headlessTurns.add(params.turn.id);
      }
      if (method === 'item/completed' && params.item) starting.items.push(params.item);
      if (method === 'turn/completed') {
        if (params.turn?.id) this.headlessTurns.add(params.turn.id);
        starting.completed = { turn: params.turn, items: starting.items };
      }
    }
    if (method === 'account/rateLimits/updated') {
      const incoming = params.rateLimits || params;
      const limitId = incoming.limitId || 'codex';
      this.rateLimitsByLimitId[limitId] = mergeRateLimitSnapshot(this.rateLimitsByLimitId[limitId], incoming);
      if (!this.rateLimits || (this.rateLimits.limitId || 'codex') === limitId) {
        this.rateLimits = mergeRateLimitSnapshot(this.rateLimits, incoming);
      }
      this.rateLimitsRevision += 1;
      return;
    }

    if (method === 'account/updated') {
      this.accountInfo = null;
      this.rateLimits = null;
      this.rateLimitsByLimitId = {};
      this.rateLimitResetCredits = null;
      this.accountUpdatedAt = 0;
      this.accountRefreshAttemptAt = 0;
      this.rateLimitsRevision += 1;
      this.refreshAccount().catch(() => {});
      return;
    }

    if (method === 'thread/started' && params.thread) {
      // Never replace loaded history with a metadata-only thread/started payload,
      // and never attach unrelated background/ask_codex threads to the panel.
      if (this.activeThread && this.activeThread.id === params.thread.id) {
        this.activeThread = {
          ...this.activeThread,
          ...params.thread,
          turns: mergeTurns(this.activeThread.turns || [], params.thread.turns || []),
        };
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
      if (this.activeThread && params.threadId === this.activeThread.id) {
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
      if (!this.headlessTurns.has(turn.id) && this.activeThread?.id && params.threadId === this.activeThread.id) {
        if (
          this.pendingSend &&
          this.pendingSend.threadId === params.threadId &&
          this.pendingSend.switchSeq === this.switchSeq
        ) {
          this.pendingSend.turnStartedConfirmed = true;
          this.pendingSend.confirmedTurnId = turn.id || '';
        }
        const alreadySameTurn = Boolean(this.live.activeTurnId && this.live.activeTurnId === turn.id);
        this.live.isSubmitting = false;
        this.live.confirmingSend = false;
        this.live.sendUncertain = false;
        this.live.isStreaming = true;
        this.live.activeTurnId = turn.id || '';
        this.live.startedAtMs = this.live.startedAtMs || Date.now();
        if (!alreadySameTurn) {
          this.live.thinking = '';
          this.live.text = '';
          this.live.planText = '';
          this.live.turnDiff = '';
          this.live.toolExecutions = [];
          this.live.items = [];
          this.live.lastError = '';
        }
      }
      return;
    }

    if (method === 'item/reasoning/summaryPartAdded') {
      if (this.#isActivePanelTurn(params)) {
        if (this.live.thinking) this.live.thinking += '\n\n';
        this.#upsertLiveStreamItem(params.itemId || 'live_reasoning', 'reasoning', (entry) => {
          if (entry.text) entry.text += '\n\n';
        });
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      if (this.#isActivePanelTurn(params) && params.delta) {
        this.live.thinking += params.delta;
        this.#upsertLiveStreamItem(params.itemId || 'live_reasoning', 'reasoning', (entry) => {
          entry.text = `${entry.text || ''}${params.delta}`;
        });
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      if (params.turnId && this.turnToJobId.has(params.turnId)) {
        const job = this.headlessJobs.get(this.turnToJobId.get(params.turnId));
        if (job && params.delta) {
          job.streamPreview = `${job.streamPreview || ''}${params.delta}`.slice(-1500);
          job.currentAction = '正在生成回复...';
          job.updatedAt = Date.now();
          job.elapsedMs = Date.now() - job.createdAt;
        }
      }
      if (this.#isActivePanelTurn(params) && params.delta) {
        this.live.text += params.delta;
        this.#upsertLiveStreamItem(params.itemId || 'live_agent', 'agentMessage', (entry) => {
          entry.text = `${entry.text || ''}${params.delta}`;
          if (params.phase) entry.phase = params.phase;
        });
      }
      return;
    }

    if (method === 'item/plan/delta') {
      if (this.#isActivePanelTurn(params) && params.delta) {
        this.live.planText += params.delta;
        this.#upsertLiveStreamItem(params.itemId || 'live_plan', 'plan', (entry) => {
          entry.text = `${entry.text || ''}${params.delta}`;
        });
      }
      return;
    }

    if (method === 'turn/diff/updated') {
      if (this.#isActivePanelTurn(params)) {
        this.live.turnDiff = params.diff || '';
      }
      return;
    }

    if (method === 'item/started') {
      const item = params.item;
      if (!item) return;
      if (params.turnId && this.turnToJobId.has(params.turnId)) {
        const job = this.headlessJobs.get(this.turnToJobId.get(params.turnId));
        if (job) {
          job.updatedAt = Date.now();
          job.elapsedMs = Date.now() - job.createdAt;
          if (item.type === 'commandExecution') {
            job.currentAction = `执行命令: ${String(item.command || '').slice(0, 80)}`;
          } else if (item.type === 'fileChange') {
            job.currentAction = '修改工作区文件...';
          } else if (item.type === 'reasoning') {
            job.currentAction = '推理分析中...';
          } else if (item.type === 'enteredReviewMode') {
            job.currentAction = '正在进行只读代码审查...';
          } else if (item.type === 'agentMessage') {
            job.currentAction = '整理输出结论...';
          }
        }
      }
      if (this.#isActivePanelTurn(params)) {
        if (item.type === 'agentMessage') {
          this.#upsertLiveStreamItem(item.id || 'live_agent', 'agentMessage', (entry) => {
            if (item.text) entry.text = item.text;
            if (item.phase) entry.phase = item.phase;
          });
        } else if (item.type === 'reasoning') {
          this.#upsertLiveStreamItem(item.id || 'live_reasoning', 'reasoning', (entry) => {
            const t = Array.isArray(item.summary) && item.summary.length ? item.summary.join('\n\n') : (Array.isArray(item.content) ? item.content.join('\n') : '');
            if (t) entry.text = t;
          });
        } else if (item.type === 'plan') {
          this.#upsertLiveStreamItem(item.id || 'live_plan', 'plan', (entry) => {
            if (item.text) entry.text = item.text;
          });
        } else if (item.type === 'fileChange') {
          const files = extractFileChanges(item);
          if (files.length) {
            this.#upsertLiveStreamItem(item.id, 'fileChange', (entry) => { entry.files = files; });
          }
        } else {
          const card = normalizeToolItem(item);
          if (card) {
            if (!this.#findLiveTool(card.toolCallId)) {
              this.live.toolExecutions.push(card);
            }
            this.#upsertLiveStreamItem(card.toolCallId || item.id, 'tool', (entry) => {
              entry.kind = 'toolCard';
              entry.tool = card;
            });
          }
        }
      }
      return;
    }

    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      if (this.#isActivePanelTurn(params) && params.delta) {
        const card = this.#findLiveTool(params.itemId);
        if (card) {
          card.output = `${card.output || ''}${params.delta}`.slice(-12000);
        }
        const liveEntry = this.live.items.find((x) => x.id === params.itemId && x.tool);
        if (liveEntry && liveEntry.tool !== card) {
          liveEntry.tool.output = `${liveEntry.tool.output || ''}${params.delta}`.slice(-12000);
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
      if (params.turnId && this.turnToJobId.has(params.turnId)) {
        const job = this.headlessJobs.get(this.turnToJobId.get(params.turnId));
        if (job) {
          job.updatedAt = Date.now();
          job.elapsedMs = Date.now() - job.createdAt;
          if (item.type === 'commandExecution') {
            job.commandsCount += 1;
            job.commands.push({
              command: redactSensitiveText(item.command || ''),
              exitCode: item.exitCode,
              status: item.status,
            });
          } else if (item.type === 'fileChange') {
            const changes = (item.changes || []).map((c) => ({ path: c.path, kind: c.kind }));
            job.fileChangesCount += changes.length;
            job.fileChanges.push(...changes);
          }
        }
      }
      if (this.#isActivePanelTurn(params)) {
        if (item.type === 'agentMessage') {
          this.#upsertLiveStreamItem(item.id || 'live_agent', 'agentMessage', (entry) => {
            if (item.text) entry.text = item.text;
            if (item.phase) entry.phase = item.phase;
          });
        } else if (item.type === 'reasoning') {
          this.#upsertLiveStreamItem(item.id || 'live_reasoning', 'reasoning', (entry) => {
            const t = Array.isArray(item.summary) && item.summary.length ? item.summary.join('\n\n') : (Array.isArray(item.content) ? item.content.join('\n') : '');
            if (t) entry.text = t;
          });
        } else if (item.type === 'plan') {
          this.#upsertLiveStreamItem(item.id || 'live_plan', 'plan', (entry) => {
            if (item.text) entry.text = item.text;
          });
        } else if (item.type === 'fileChange') {
          const files = extractFileChanges(item);
          if (files.length) {
            this.#upsertLiveStreamItem(item.id, 'fileChange', (entry) => { entry.files = files; });
          }
        } else {
          const card = normalizeToolItem(item);
          if (card) {
            const existing = this.#findLiveTool(card.toolCallId);
            if (existing) Object.assign(existing, card);
            else this.live.toolExecutions.push(card);
            this.#upsertLiveStreamItem(card.toolCallId || item.id, 'tool', (entry) => {
              entry.kind = 'toolCard';
              entry.tool = existing || card;
            });
          }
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
      const job = this.headlessJobs.get(this.turnToJobId.get(turn.id));
      const runtime = job && this.jobRuntime.get(job.jobId);
      if (runtime?.finishedUncertain) {
        runtime.interruptUncertain = false;
        runtime.turnActive = false;
        job.status = runtime.cancelStatus || 'failed';
        job.phase = 'done'; job.currentAction = job.status;
        try { this.#auditHeadlessJob(job); } catch (err) { job.status = 'failed'; job.error = redactSensitiveText(err.message); }
        job.updatedAt = Date.now(); job.elapsedMs = Date.now() - job.createdAt;
        this.#releaseHeadlessJob(job);
        this.turnToJobId.delete(turn.id); this.headlessTurns.delete(turn.id);
        return;
      }
      const isHeadlessTurn = this.headlessTurns.has(turn.id);
      const waiter = this.turnWaiters.get(turn.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.turnWaiters.delete(turn.id);
        this.headlessTurns.delete(turn.id);
        waiter.resolve({ turn, items: waiter.items });
      }
      const matchesActiveThread = Boolean(this.activeThread?.id && params.threadId && params.threadId === this.activeThread.id);
      const matchesActiveTurn = Boolean(!params.threadId && this.activeThread?.id && turn.id && this.live.activeTurnId === turn.id);
      const matchesPendingSend = Boolean(
        !isHeadlessTurn &&
        this.pendingSend &&
        this.pendingSend.switchSeq === this.switchSeq &&
        this.pendingSend.threadId &&
        (!params.threadId || params.threadId === this.pendingSend.threadId) &&
        (!this.pendingSend.confirmedTurnId || !turn.id || turn.id === this.pendingSend.confirmedTurnId)
      );
      if (matchesPendingSend) {
        this.pendingSend.turnCompletedConfirmed = true;
        this.pendingSend.turnCompletedObj = turn;
      }
      if (!isHeadlessTurn && (matchesActiveThread || matchesActiveTurn)) {
        if (!this.live.activeTurnId || !turn.id || this.live.activeTurnId === turn.id) {
          this.live.isStreaming = false;
          this.live.isSubmitting = false;
          this.live.confirmingSend = false;
          this.live.activeTurnId = '';
          this.live.pendingApproval = null;
        }
        if (turn.error?.message) {
          this.live.lastError = turn.error.message;
        }
        // Synchronize active thread turns by merging with existing loaded/paginated history
        if (this.activeThread?.id) {
          const syncSeq = this.switchSeq;
          const syncThreadId = this.activeThread.id;
          this.#readThreadHistory(syncThreadId)
            .then(({ thread, pagination }) => {
              if (!thread || this.switchSeq !== syncSeq || this.activeThread?.id !== syncThreadId) {
                return;
              }
              this.activeThread = {
                ...this.activeThread,
                ...thread,
                turns: mergeTurns(this.activeThread?.turns || [], thread.turns || []),
              };
              const keepOlderCursor =
                this.turnsPagination?.threadId === syncThreadId && this.turnsPagination?.hasPagedOlder;
              if (!keepOlderCursor) {
                this.turnsPagination = pagination;
              }
            })
            .catch(() => {});
          this.refreshThreads().catch(() => {});
        }
      }
      this.headlessTurns.delete(turn.id);
      return;
    }

    if (method === 'error') {
      const errMsg = params.error?.message || params.message || '';
      const wrongThread = Boolean(params.threadId && params.threadId !== this.activeThread?.id);
      const isHeadless = Boolean(params.turnId && this.headlessTurns.has(params.turnId));
      if (errMsg && !params.willRetry && !wrongThread && !isHeadless) {
        this.live.lastError = errMsg;
      }
    }
  }

  async refreshModels() {
    const res = await this.request('model/list', { includeHidden: false, limit: 100 }, 10000);
    this.models = Array.isArray(res?.data) ? res.data : [];
    return this.models;
  }

  async refreshAccount({ force = false } = {}) {
    if (this.accountRefreshPromise) return this.accountRefreshPromise;
    if (!force && Date.now() - this.accountRefreshAttemptAt < 30000) return;
    this.accountRefreshAttemptAt = Date.now();
    const proc = this.proc;
    const revision = this.rateLimitsRevision;
    const refresh = (async () => {
      const [acctRes, rlRes] = await Promise.allSettled([
        this.request('account/read', { refreshToken: false }, 8000),
        this.request('account/rateLimits/read', {}, 8000),
      ]);
      if (this.proc !== proc) return;
      // A notification received after the read began is newer than this response.
      if (revision !== this.rateLimitsRevision) {
        this.accountRefreshAttemptAt = 0;
        return;
      }
      if (acctRes.status === 'fulfilled') this.accountInfo = acctRes.value;
      if (rlRes.status === 'fulfilled') {
        const value = rlRes.value;
        this.rateLimits = value?.rateLimits ?? null;
        this.rateLimitsByLimitId = value?.rateLimitsByLimitId || {};
        if (this.rateLimits) {
          this.rateLimitsByLimitId[this.rateLimits.limitId || 'codex'] = this.rateLimits;
        }
        this.rateLimitResetCredits = value?.rateLimitResetCredits ?? null;
        this.accountUpdatedAt = Date.now();
      }
      this.accountRefreshError = [acctRes, rlRes].filter(r => r.status === 'rejected')
        .map(r => redactSensitiveText(r.reason?.message || String(r.reason))).join('; ');
    })();
    this.accountRefreshPromise = refresh;
    try { await refresh; }
    finally { if (this.accountRefreshPromise === refresh) this.accountRefreshPromise = null; }
  }

  async #fetchThreadListPage(cursor = null) {
    if (this.supportsStateDbList) {
      try {
        const params = {
          limit: 50,
          sortKey: 'updated_at',
          archived: false,
          useStateDbOnly: true,
          ...(cursor ? { cursor } : {}),
        };
        return await this.request('thread/list', params, 12000);
      } catch (err) {
        if (isUnsupportedRpcError(err)) {
          this.supportsStateDbList = false;
          this.#recordDiagNote(`thread/list 不支持 useStateDbOnly/archived，回退为兼容参数 (${err.message})`);
        } else {
          this.#recordDiagError('thread/list', err);
          throw err;
        }
      }
    }
    try {
      return await this.request(
        'thread/list',
        { limit: 50, sortKey: 'updated_at', ...(cursor ? { cursor } : {}) },
        12000,
      );
    } catch (err) {
      this.#recordDiagError('thread/list', err);
      throw err;
    }
  }

  #mergeDedupThreads(list, { append = false } = {}) {
    const dedupMap = new Map();
    const duplicateIds = new Set();
    let rawCount = 0;

    const source = append ? [...this.threads, ...list] : list;
    for (const t of source) {
      if (!t || !t.id) continue;
      if (t.archived === true || t.ephemeral === true) continue;
      rawCount += 1;
      const existing = dedupMap.get(t.id);
      if (!existing) {
        dedupMap.set(t.id, t);
      } else {
        duplicateIds.add(t.id);
        const existingTs = Number(existing.recencyAt ?? existing.updatedAt ?? existing.createdAt ?? 0);
        const candidateTs = Number(t.recencyAt ?? t.updatedAt ?? t.createdAt ?? 0);
        if (candidateTs >= existingTs) {
          dedupMap.set(t.id, {
            ...existing,
            ...t,
            name: t.name || existing.name || '',
            preview: t.preview || existing.preview || '',
            cwd: t.cwd || existing.cwd || '',
          });
        }
      }
    }

    const merged = Array.from(dedupMap.values()).sort((a, b) => {
      const ta = Number(a.recencyAt ?? a.updatedAt ?? a.createdAt ?? 0);
      const tb = Number(b.recencyAt ?? b.updatedAt ?? b.createdAt ?? 0);
      return tb - ta;
    });

    this.diagnostics.duplicates = {
      at: new Date().toISOString(),
      rawCount,
      uniqueCount: merged.length,
      duplicateIds: Array.from(duplicateIds).slice(0, 30),
    };
    this.threads = merged;
    return this.threads;
  }

  async refreshThreads() {
    await this.ensureRunning();
    const collected = [];
    let cursor = null;
    const seenCursors = new Set();
    let nextCursor = null;

    for (let page = 0; page < 5; page += 1) {
      const res = await this.#fetchThreadListPage(cursor);
      const batch = Array.isArray(res?.data) ? res.data : [];
      collected.push(...batch);
      if (!res?.nextCursor || seenCursors.has(res.nextCursor)) {
        nextCursor = null;
        break;
      }
      nextCursor = res.nextCursor;
      seenCursors.add(res.nextCursor);
      cursor = res.nextCursor;
      if (collected.length >= 200) {
        break;
      }
    }

    this.threadsNextCursor = nextCursor || null;
    this.threadsHasMore = Boolean(this.threadsNextCursor);
    return this.#mergeDedupThreads(collected, { append: false });
  }

  async loadMoreThreads() {
    await this.ensureRunning();
    if (!this.threadsHasMore || !this.threadsNextCursor) {
      return this.getFullUiState();
    }
    const collected = [];
    let cursor = this.threadsNextCursor;
    const seenCursors = new Set([cursor]);
    let nextCursor = null;

    for (let page = 0; page < 3 && cursor; page += 1) {
      const res = await this.#fetchThreadListPage(cursor);
      const batch = Array.isArray(res?.data) ? res.data : [];
      collected.push(...batch);
      if (!res?.nextCursor || seenCursors.has(res.nextCursor)) {
        nextCursor = null;
        break;
      }
      nextCursor = res.nextCursor;
      seenCursors.add(res.nextCursor);
      cursor = res.nextCursor;
      if (collected.length >= 150) {
        break;
      }
    }

    this.threadsNextCursor = nextCursor || null;
    this.threadsHasMore = Boolean(this.threadsNextCursor);
    this.#mergeDedupThreads(collected, { append: true });
    return this.getFullUiState();
  }

  async #hydrateTurnItems(threadId, turn) {
    if (!turn || (turn.itemsView === 'full' && Array.isArray(turn.items))) {
      return turn;
    }
    if (Array.isArray(turn.items) && turn.items.length > 0 && turn.itemsView !== 'notLoaded') {
      return turn;
    }
    try {
      const items = [];
      let cursor = null;
      const seen = new Set();
      for (let p = 0; p < 5; p += 1) {
        const res = await this.request(
          'thread/items/list',
          { threadId, turnId: turn.id, limit: 100, ...(cursor ? { cursor } : {}) },
          10000,
        );
        const entries = Array.isArray(res?.data) ? res.data : [];
        for (const entry of entries) {
          if (entry?.item) items.push(entry.item);
        }
        if (!res?.nextCursor || seen.has(res.nextCursor)) break;
        seen.add(res.nextCursor);
        cursor = res.nextCursor;
      }
      return { ...turn, items: items.length ? items : (turn.items || []), itemsView: 'full' };
    } catch (err) {
      this.#recordDiagError('thread/items/list', err, threadId);
      return turn;
    }
  }

  async #readThreadHistory(threadId) {
    let threadMeta = null;
    try {
      const readRes = await this.request('thread/read', { threadId, includeTurns: false }, 12000);
      threadMeta = readRes?.thread || null;
    } catch (err) {
      if (isUnsupportedRpcError(err)) {
        this.#recordDiagNote(`thread/read 不支持 includeTurns 参数，尝试完整读取 (${err.message})`);
        try {
          const legacyRes = await this.request('thread/read', { threadId, includeTurns: true }, 15000);
          threadMeta = legacyRes?.thread || null;
        } catch (err2) {
          this.#recordDiagError('thread/read', err2, threadId);
          throw err2;
        }
      } else {
        this.#recordDiagError('thread/read', err, threadId);
        throw err;
      }
    }

    if (!threadMeta) {
      throw new Error(`未找到会话记录: ${threadId}`);
    }

    const usePaginated =
      this.supportsPaginatedTurns &&
      (threadMeta.historyMode === 'paginated' || !Array.isArray(threadMeta.turns) || threadMeta.turns.length === 0);

    if (usePaginated) {
      try {
        const pageRes = await this.request(
          'thread/turns/list',
          { threadId, limit: 20, sortDirection: 'desc', itemsView: 'full' },
          12000,
        );
        const rawTurns = Array.isArray(pageRes?.data) ? pageRes.data : [];
        const chronological = [...rawTurns].reverse();
        const hydrated = await Promise.all(
          chronological.map((turn) => this.#hydrateTurnItems(threadId, turn)),
        );
        return {
          thread: { ...threadMeta, turns: hydrated },
          pagination: {
            threadId,
            nextCursor: pageRes?.nextCursor || null,
            hasMore: Boolean(pageRes?.nextCursor),
            hasPagedOlder: false,
          },
        };
      } catch (err) {
        if (isUnsupportedRpcError(err)) {
          this.supportsPaginatedTurns = false;
          this.#recordDiagNote(`运行时不支持 thread/turns/list，回退为 thread/read(includeTurns: true) (${err.message})`);
        } else {
          this.#recordDiagError('thread/turns/list', err, threadId);
          throw err;
        }
      }
    }

    // Legacy or fallback full-history read
    if (!Array.isArray(threadMeta.turns) || threadMeta.turns.length === 0) {
      try {
        const fullRes = await this.request('thread/read', { threadId, includeTurns: true }, 15000);
        if (fullRes?.thread) threadMeta = fullRes.thread;
      } catch (err) {
        this.#recordDiagError('thread/read', err, threadId);
        throw err;
      }
    }

    return {
      thread: threadMeta,
      pagination: { threadId, nextCursor: null, hasMore: false, hasPagedOlder: false },
    };
  }

  async newThread() {
    await this.ensureRunning();
    this.switchSeq += 1;
    this.#invalidatePendingSend();
    this.activeThread = null;
    this.activeThreadCwd = '';
    this.turnsPagination = { threadId: '', nextCursor: null, hasMore: false, hasPagedOlder: false };
    this.resumeStatus = { state: 'none', threadCwd: '', error: '' };
    this.tokenUsage = null;
    this.live = this.#freshLiveState();
    this.updateConfig({ lastThreadId: '' });
    return this.getFullUiState();
  }

  async loadOlderTurns(threadId) {
    await this.ensureRunning();
    const targetId = String(threadId || this.activeThread?.id || '').trim();
    const seq = this.switchSeq;
    if (!targetId || this.turnsPagination?.threadId !== targetId || !this.turnsPagination?.nextCursor) {
      return this.getFullUiState();
    }
    const pageRes = await this.request(
      'thread/turns/list',
      {
        threadId: targetId,
        cursor: this.turnsPagination.nextCursor,
        limit: 20,
        sortDirection: 'desc',
        itemsView: 'full',
      },
      12000,
    ).catch((err) => {
      this.#recordDiagError('thread/turns/list', err, targetId);
      throw err;
    });

    if (seq !== this.switchSeq || this.activeThread?.id !== targetId) {
      return this.getFullUiState({ stale: true });
    }

    const olderDesc = Array.isArray(pageRes?.data) ? pageRes.data : [];
    const olderAsc = await Promise.all([...olderDesc].reverse().map((t) => this.#hydrateTurnItems(targetId, t)));
    if (seq !== this.switchSeq || this.activeThread?.id !== targetId) {
      return this.getFullUiState({ stale: true });
    }

    const existingTurns = Array.isArray(this.activeThread?.turns) ? this.activeThread.turns : [];
    this.activeThread = {
      ...this.activeThread,
      turns: mergeTurns(olderAsc, existingTurns),
    };
    this.turnsPagination = {
      threadId: targetId,
      nextCursor: pageRes?.nextCursor || null,
      hasMore: Boolean(pageRes?.nextCursor),
      hasPagedOlder: true,
    };
    return this.getFullUiState();
  }

  /**
   * Phase 1 of opening a thread: read metadata + history immediately and publish
   * it to UI state before `thread/resume` completes. Protected by `this.switchSeq`.
   */
  async readThread(threadId) {
    await this.ensureRunning();
    const targetId = String(threadId || '').trim();
    if (!targetId) throw new Error('缺少会话 ID');
    const seq = ++this.switchSeq;
    this.#invalidatePendingSend();

    let readResult;
    try {
      readResult = await this.#readThreadHistory(targetId);
    } catch (err) {
      if (seq !== this.switchSeq) {
        return this.getFullUiState({ stale: true, switchSeq: seq });
      }
      throw err;
    }

    if (seq !== this.switchSeq) {
      return this.getFullUiState({ stale: true, switchSeq: seq });
    }

    const { thread: readThread, pagination } = readResult;
    const listEntry = this.threads.find((t) => t.id === targetId);
    const threadCwd = String(readThread.cwd || listEntry?.cwd || '').trim();
    const cwdValid = Boolean(threadCwd && fs.existsSync(threadCwd) && fs.statSync(threadCwd).isDirectory());

    this.activeThread = readThread;
    this.activeThreadCwd = cwdValid ? threadCwd : '';
    this.turnsPagination = pagination;
    this.tokenUsage = null;
    this.live = this.#freshLiveState();
    this.updateConfig({ lastThreadId: targetId });

    if (!cwdValid) {
      this.resumeStatus = {
        state: 'cwd_invalid',
        threadCwd,
        error: threadCwd
          ? `原会话工作目录不存在或已移动: ${threadCwd}`
          : '该历史会话未记录有效工作目录，请指定工作目录后再恢复对话。',
      };
    } else {
      this.resumeStatus = {
        state: 'resuming',
        threadCwd,
        error: '',
      };
    }

    return this.getFullUiState({ stale: false, switchSeq: seq });
  }

  /**
   * Phase 2 of opening a thread: attach writable session via `thread/resume`
   * while preserving readable history if resume fails or hits another live writer.
   */
  async resumeActiveThread(threadId, { cwdOverride, skipResume, expectedSeq } = {}) {
    if (this.threadLocks.has(threadId)) throw new Error('Thread is locked by a delegated job');
    await this.ensureRunning();
    const cfg = this.getConfig();
    const targetId = String(threadId || this.activeThread?.id || '').trim();
    if (!targetId) throw new Error('缺少会话 ID');

    const seq = expectedSeq !== undefined ? expectedSeq : this.switchSeq;
    const isStale = () => seq !== this.switchSeq || this.activeThread?.id !== targetId;
    if (isStale()) {
      return this.getFullUiState({ stale: true, switchSeq: seq });
    }

    const listEntry = this.threads.find((t) => t.id === targetId);
    const fallbackCwd = String(this.activeThreadCwd || this.activeThread?.cwd || listEntry?.cwd || '').trim();
    const chosenCwd = typeof cwdOverride === 'string' && cwdOverride.trim()
      ? cwdOverride.trim()
      : fallbackCwd;

    const dirValid = Boolean(chosenCwd && fs.existsSync(chosenCwd) && fs.statSync(chosenCwd).isDirectory());
    if (!dirValid) {
      this.activeThreadCwd = '';
      this.resumeStatus = {
        state: 'cwd_invalid',
        threadCwd: chosenCwd,
        error: chosenCwd
          ? `原会话工作目录不存在或已移动: ${chosenCwd}`
          : '该历史会话未记录有效工作目录，请指定工作目录后再恢复对话。',
      };
      return this.getFullUiState({ stale: false, switchSeq: seq });
    }

    this.activeThreadCwd = chosenCwd;
    if (skipResume) {
      this.resumeStatus = {
        state: 'readonly_history',
        threadCwd: chosenCwd,
        error: '',
      };
      return this.getFullUiState({ stale: false, switchSeq: seq });
    }

    this.resumeStatus = {
      state: 'resuming',
      threadCwd: chosenCwd,
      error: '',
    };

    const resumeParams = {
      threadId: targetId,
      cwd: chosenCwd,
      approvalPolicy: cfg.approvalPolicy,
      approvalsReviewer: cfg.approvalsReviewer,
      sandbox: cfg.sandbox,
    };

    let resumeRes = null;
    let resumeErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (isStale()) {
        return this.getFullUiState({ stale: true, switchSeq: seq });
      }
      try {
        resumeRes = await this.request('thread/resume', resumeParams, cfg.resumeTimeoutMs);
        resumeErr = null;
        break;
      } catch (err) {
        resumeErr = err;
        if (attempt === 0 && !isStale() && isTransientClosingError(err)) {
          this.#recordDiagNote(`thread/resume 遇到临时关闭状态，350ms 后重试一次 (${err.message})`);
          await sleep(350);
          if (isStale()) {
            return this.getFullUiState({ stale: true, switchSeq: seq });
          }
          await this.ensureRunning();
          continue;
        }
        break;
      }
    }

    if (isStale()) {
      return this.getFullUiState({ stale: true, switchSeq: seq });
    }

    if (resumeErr || !resumeRes?.thread) {
      const errObj = resumeErr || new Error(`未找到或无法恢复会话: ${targetId}`);
      this.#recordDiagError('thread/resume', errObj, targetId);
      const state = isBusyWriterError(errObj) ? 'busy_writer' : 'failed';
      const errMsg = state === 'busy_writer'
        ? `该会话正在其他客户端使用中，已保留只读历史记录，未强行接管 (${errObj.message})`
        : errObj.message;
      this.resumeStatus = {
        state,
        threadCwd: chosenCwd,
        error: errMsg,
      };
      return this.getFullUiState({ stale: false, switchSeq: seq });
    }

    // Merge resume response turns with already-loaded/paginated history instead of replacing
    const resolvedCwd = String(resumeRes.thread.cwd || chosenCwd).trim();
    this.activeThread = {
      ...this.activeThread,
      ...resumeRes.thread,
      turns: mergeTurns(this.activeThread?.turns || [], resumeRes.thread.turns || []),
    };
    this.activeThreadCwd = resolvedCwd;
    this.resumeStatus = {
      state: 'resumed',
      threadCwd: resolvedCwd,
      error: '',
    };
    this.updateConfig({ lastThreadId: resumeRes.thread.id });
    if (resumeRes.model) this.updateConfig({ model: resumeRes.model });
    if (resumeRes.reasoningEffort) this.updateConfig({ effort: resumeRes.reasoningEffort });
    return this.getFullUiState({ stale: false, switchSeq: seq });
  }

  async switchThread(threadId, { cwdOverride, skipResume } = {}) {
    const readState = await this.readThread(threadId);
    if (readState?.stale) return readState;
    if (!cwdOverride && this.resumeStatus?.state === 'cwd_invalid') {
      return readState;
    }
    return this.resumeActiveThread(threadId, {
      cwdOverride,
      skipResume,
      expectedSeq: readState.switchSeq,
    });
  }

  async #reconcileUncertainSend(operation) {
    const isStillSameContext = () =>
      this.switchSeq === operation.switchSeq &&
      this.activeThread?.id === operation.threadId;
    if (!operation.threadId || !isStillSameContext()) {
      return { status: 'stale' };
    }
    try {
      const { thread } = await this.#readThreadHistory(operation.threadId);
      if (!isStillSameContext()) {
        return { status: 'stale' };
      }
      if (thread) {
        this.activeThread = {
          ...this.activeThread,
          ...thread,
          turns: mergeTurns(this.activeThread?.turns || [], thread.turns || []),
        };
      }
      const freshTurns = Array.isArray(thread?.turns) ? thread.turns : [];
      const mergedTurns = Array.isArray(this.activeThread?.turns) ? this.activeThread.turns : [];
      const isTurnActive = (t) => {
        const s = String(t?.status || '').toLowerCase();
        return Boolean(t?.id && (s === 'inprogress' || s === 'in_progress' || s === 'running'));
      };
      const runningTurn = [...freshTurns].reverse().find(isTurnActive) || [...mergedTurns].reverse().find(isTurnActive);
      if (runningTurn) {
        return { status: 'running', turn: runningTurn };
      }
      const latestTurn = freshTurns.length
        ? freshTurns[freshTurns.length - 1]
        : (mergedTurns.length ? mergedTurns[mergedTurns.length - 1] : null);
      return { status: 'idle', turn: latestTurn };
    } catch (err) {
      if (!isStillSameContext()) {
        return { status: 'stale' };
      }
      this.#recordDiagError('reconcileUncertainSend', err, operation.threadId);
      return { status: 'unknown', error: err };
    }
  }

  #registerHistoryAttachment(desc) {
    const key = desc.kind === 'localImage' ? `local:${desc.path}` : `url:${desc.url}`;
    const digest = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
    const id = `hist_${digest}`;
    if (!this.attachmentStore.has(id)) {
      this.attachmentStore.set(id, {
        id,
        kind: desc.kind,
        filePath: desc.kind === 'localImage' ? desc.path : '',
        url: desc.kind === 'image' ? desc.url : '',
        name: desc.name,
        mimeType: desc.mimeType,
      });
    }
    return {
      id,
      kind: 'image',
      name: desc.name,
      mimeType: desc.mimeType,
      previewAvailable: Boolean(desc.previewAvailable),
    };
  }

  uploadImageAttachment({ name = 'image.png', mimeType = '', dataBase64 = '', width = 0, height = 0 } = {}) {
    const rawStr = String(dataBase64 || '').trim();
    const stripped = rawStr.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, '');
    if (!stripped) {
      throw new Error('图片内容为空');
    }
    const buf = Buffer.from(stripped, 'base64');
    if (!buf.length) {
      throw new Error('无法解码图片数据');
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      throw new Error(`单张图片不能超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB`);
    }

    const detectedMime = detectImageMimeFromBuffer(buf);
    if (!detectedMime || !ALLOWED_IMAGE_MIMES.has(detectedMime)) {
      throw new Error('暂仅支持 PNG、JPEG、WebP 格式图片');
    }
    if (mimeType && ALLOWED_IMAGE_MIMES.has(String(mimeType).toLowerCase()) && String(mimeType).toLowerCase() !== detectedMime) {
      // Trust actual magic bytes while ensuring claimed type wasn't an unsupported spoofed type
    }

    const ext = ALLOWED_IMAGE_MIMES.get(detectedMime);
    const safeBase = path.basename(String(name || `image.${ext}`)).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || `image.${ext}`;
    const id = `att_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    fs.mkdirSync(this.attachmentsDir, { recursive: true });
    const filePath = path.join(this.attachmentsDir, `${id}.${ext}`);
    const metaPath = path.join(this.attachmentsDir, `${id}.meta.json`);
    fs.writeFileSync(filePath, buf);
    const meta = {
      id,
      kind: 'uploaded',
      filePath,
      name: safeBase,
      mimeType: detectedMime,
      sizeBytes: buf.length,
      width: Number(width) || 0,
      height: Number(height) || 0,
      createdAt: Date.now(),
    };
    writeJsonSafe(metaPath, meta);
    this.attachmentStore.set(id, meta);
    return {
      attachmentId: id,
      name: safeBase,
      mimeType: detectedMime,
      sizeBytes: buf.length,
      width: meta.width,
      height: meta.height,
    };
  }

  getAttachmentPreview(attachmentId) {
    const id = String(attachmentId || '').trim();
    if (!id) {
      return { attachmentId: id, available: false, reason: '缺少附件 ID' };
    }
    let meta = this.attachmentStore.get(id);
    if (!meta && /^[a-zA-Z0-9_-]+$/.test(id)) {
      const metaPath = path.join(this.attachmentsDir, `${id}.meta.json`);
      meta = readJsonSafe(metaPath, null);
      if (meta) this.attachmentStore.set(id, meta);
    }
    if (!meta) {
      return { attachmentId: id, available: false, reason: '图片记录已过期或不存在' };
    }
    if (meta.url) {
      if (meta.url.startsWith('data:image/') || meta.url.startsWith('http://') || meta.url.startsWith('https://')) {
        return {
          attachmentId: id,
          available: true,
          dataUrl: meta.url,
          mimeType: meta.mimeType || 'image/png',
          name: meta.name || 'image',
        };
      }
      return { attachmentId: id, available: false, reason: '不支持的图片来源' };
    }
    if (!meta.filePath || !fs.existsSync(meta.filePath)) {
      return { attachmentId: id, available: false, reason: '原图片文件不存在或已移动' };
    }
    try {
      const stat = fs.statSync(meta.filePath);
      if (!stat.isFile() || stat.size > MAX_PREVIEW_READ_BYTES) {
        return { attachmentId: id, available: false, reason: '图片文件过大或不可读' };
      }
      const buf = fs.readFileSync(meta.filePath);
      const detected = detectImageMimeFromBuffer(buf);
      const mime = detected || meta.mimeType || inferImageMimeFromExt(meta.filePath);
      return {
        attachmentId: id,
        available: true,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        mimeType: mime,
        name: meta.name || path.basename(meta.filePath),
      };
    } catch {
      return { attachmentId: id, available: false, reason: '读取图片文件失败' };
    }
  }

  #resolveAttachmentInputs(attachmentIds = []) {
    const ids = Array.isArray(attachmentIds) ? attachmentIds.filter(Boolean) : [];
    if (ids.length > MAX_MESSAGE_ATTACHMENTS) {
      throw new Error(`单条消息最多支持 ${MAX_MESSAGE_ATTACHMENTS} 张图片`);
    }
    const inputs = [];
    for (const id of ids) {
      const preview = this.getAttachmentPreview(id);
      if (!preview.available || !preview.dataUrl) {
        throw new Error(`附件不可用 (${id}): ${preview.reason || '未找到图片'}`);
      }
      inputs.push({ type: 'image', url: preview.dataUrl });
    }
    return inputs;
  }

  async sendMessage({ message = '', attachmentIds = [], mode = 'send' }) {
    if (this.threadLocks.has(this.activeThread?.id)) throw new Error('Thread is locked by a delegated job');
    await this.ensureRunning();
    const text = String(message || '').trim();
    const cleanIds = Array.isArray(attachmentIds) ? attachmentIds.map((x) => String(x || '').trim()).filter(Boolean) : [];
    if (!text && cleanIds.length === 0) {
      throw new Error('请输入内容或至少添加一张图片');
    }

    if (this.activeThread?.id && this.resumeStatus?.state !== 'resumed') {
      throw new Error(this.resumeStatus?.error || '当前会话处于只读历史状态，请等待恢复完成、处理目录或重试恢复，或新建对话。');
    }

    const cfg = this.getConfig();

    if (this.live.isStreaming && this.live.activeTurnId && this.activeThread?.id && mode === 'steer') {
      if (cleanIds.length > 0) {
        throw new Error('当前正在生成回答，暂不支持在引导中附带图片，请等待当前任务完成后再发送。');
      }
      const steerSeq = this.switchSeq;
      const steerThreadId = this.activeThread.id;
      const steerInput = [{ type: 'text', text, text_elements: [] }];
      await this.request(
        'turn/steer',
        {
          threadId: steerThreadId,
          expectedTurnId: this.live.activeTurnId,
          input: steerInput,
        },
        10000,
      );
      if (this.switchSeq !== steerSeq || this.activeThread?.id !== steerThreadId) {
        return this.getFullUiState({ stale: true });
      }
      return this.getFullUiState();
    }

    if (this.live.isStreaming) {
      throw new Error('Codex 正在生成中，请先等待完成、中断或使用引导 (Steer)。');
    }
    if (this.live.isSubmitting || this.live.confirmingSend || this.live.sendUncertain || this.pendingSend) {
      throw new Error(
        this.live.sendUncertain
          ? '上一条消息发送结果尚未确认，请先重读确认当前会话状态后再决定是否重发。'
          : '上一条消息仍在提交或确认结果中，请稍候...',
      );
    }

    const imageInputs = this.#resolveAttachmentInputs(cleanIds);
    const input = [];
    if (text) input.push({ type: 'text', text, text_elements: [] });
    input.push(...imageInputs);

    const operation = {
      id: ++this.sendSeq,
      switchSeq: this.switchSeq,
      threadId: this.activeThread?.id || '',
      cwd: this.activeThread?.id ? this.#getActiveTurnCwd(cfg) : cfg.cwd,
      turnStartedConfirmed: false,
      confirmedTurnId: '',
      turnCompletedConfirmed: false,
      turnCompletedObj: null,
    };
    this.pendingSend = operation;

    const isCurrent = () =>
      this.pendingSend === operation &&
      this.switchSeq === operation.switchSeq &&
      (operation.threadId ? this.activeThread?.id === operation.threadId : !this.activeThread?.id);

    this.live.isSubmitting = true;
    this.live.confirmingSend = false;
    this.live.sendUncertain = false;
    this.live.lastError = '';

    try {
      if (!operation.threadId) {
        const startRes = await this.request(
          'thread/start',
          {
            model: cfg.model,
            cwd: operation.cwd,
            approvalPolicy: cfg.approvalPolicy,
            approvalsReviewer: cfg.approvalsReviewer,
            sandbox: cfg.sandbox,
          },
          15000,
        );
        if (!isCurrent()) {
          return this.getFullUiState({ stale: true });
        }
        const createdThread = startRes?.thread || null;
        if (!createdThread?.id) {
          throw new Error('未能创建 Codex 会话线程');
        }
        const startedCwd = String(createdThread.cwd || operation.cwd).trim();
        this.activeThread = createdThread;
        operation.threadId = createdThread.id;
        operation.cwd = startedCwd;
        this.activeThreadCwd = startedCwd;
        this.turnsPagination = { threadId: createdThread.id, nextCursor: null, hasMore: false, hasPagedOlder: false };
        this.resumeStatus = { state: 'resumed', threadCwd: startedCwd, error: '' };
        this.updateConfig({ lastThreadId: createdThread.id });
      }

      if (!isCurrent()) {
        return this.getFullUiState({ stale: true });
      }

      const turnRes = await this.request(
        'turn/start',
        {
          threadId: operation.threadId,
          input,
          cwd: operation.cwd,
          approvalPolicy: cfg.approvalPolicy,
          approvalsReviewer: cfg.approvalsReviewer,
          serviceTierForTurn: cfg.serviceTier === 'fast' ? 'fast' : 'default',
          model: cfg.model,
          effort: cfg.effort,
        },
        15000,
      );

      if (!isCurrent()) {
        return this.getFullUiState({ stale: true });
      }
      if (!turnRes?.turn?.id) {
        throw new Error('Codex turn/start 未返回 turn ID');
      }

      const turnId = turnRes.turn.id;
      const completedMatch = Boolean(
        operation.turnCompletedConfirmed &&
        (!operation.turnCompletedObj?.id || operation.turnCompletedObj.id === turnId)
      );
      const alreadyFinished = completedMatch || isTerminalTurnStatus(turnRes.turn.status);

      this.live.isSubmitting = false;
      this.live.confirmingSend = false;
      this.live.sendUncertain = false;

      if (alreadyFinished) {
        if (!this.live.activeTurnId || this.live.activeTurnId === turnId) {
          this.live.isStreaming = false;
          this.live.activeTurnId = '';
        }
        if (operation.turnCompletedObj?.error?.message && !this.live.lastError) {
          this.live.lastError = operation.turnCompletedObj.error.message;
        }
      } else {
        this.live.isStreaming = true;
        this.live.activeTurnId = turnId;
        this.live.startedAtMs = this.live.startedAtMs || Date.now();
        if (!operation.turnStartedConfirmed) {
          this.live.thinking = '';
          this.live.text = '';
          this.live.planText = '';
          this.live.turnDiff = '';
          this.live.toolExecutions = [];
          this.live.items = [];
          this.live.lastError = '';
        }
      }

      const terminalStatus = alreadyFinished
        ? (operation.turnCompletedObj?.status || (isTerminalTurnStatus(turnRes.turn.status) ? turnRes.turn.status : 'completed'))
        : (turnRes.turn.status || 'inProgress');
      const optimisticTurn = {
        ...turnRes.turn,
        ...(completedMatch && operation.turnCompletedObj ? operation.turnCompletedObj : {}),
        id: turnId,
        status: terminalStatus,
        items: Array.isArray(turnRes.turn.items) && turnRes.turn.items.length
          ? turnRes.turn.items
          : [{ type: 'userMessage', id: `${turnId}_u`, clientId: null, content: input }],
        itemsView: Array.isArray(turnRes.turn.items) && turnRes.turn.items.length
          ? (turnRes.turn.itemsView || 'full')
          : 'summary',
        startedAt: turnRes.turn.startedAt || Math.floor(Date.now() / 1000),
      };
      this.activeThread = {
        ...this.activeThread,
        turns: mergeTurns(this.activeThread?.turns || [], [optimisticTurn]),
      };

      return this.getFullUiState();
    } catch (err) {
      if (!isCurrent()) {
        return this.getFullUiState({ stale: true });
      }

      this.live.isSubmitting = false;

      // If turn already completed before turn/start errored/timed out, stay idle rather than streaming.
      if (operation.turnCompletedConfirmed) {
        this.live.confirmingSend = false;
        this.live.sendUncertain = false;
        if (!this.live.activeTurnId || this.live.activeTurnId === operation.confirmedTurnId) {
          this.live.isStreaming = false;
          this.live.activeTurnId = '';
        }
        return this.getFullUiState();
      }

      // If `turn/started` notification already arrived before `turn/start` timed out/failed,
      // keep the real active streaming turn rather than resetting to idle.
      if (operation.turnStartedConfirmed || (this.live.isStreaming && this.live.activeTurnId)) {
        this.#recordDiagNote(`turn/start 请求异常但已收到 turn/started，保留进行中的轮次 (${err.message})`);
        return this.getFullUiState();
      }

      if (operation.threadId && isAmbiguousSendError(err)) {
        this.live.confirmingSend = true;
        this.live.lastError = '正在确认发送结果...';
        const outcome = await this.#reconcileUncertainSend(operation);
        if (this.switchSeq !== operation.switchSeq || this.activeThread?.id !== operation.threadId) {
          return this.getFullUiState({ stale: true });
        }
        this.live.confirmingSend = false;

        if (outcome.status === 'running') {
          this.live.sendUncertain = false;
          this.live.isStreaming = true;
          this.live.activeTurnId = outcome.turn.id;
          this.live.startedAtMs = this.live.startedAtMs || Date.now();
          this.live.lastError = '';
          return this.getFullUiState();
        }
        if (outcome.status === 'idle') {
          this.live.sendUncertain = false;
          this.live.isStreaming = false;
          this.live.activeTurnId = '';
          this.live.lastError = err.message;
          throw err;
        }
        // Still unknown: block blind duplicate submit and surface re-read confirmation entry
        this.live.isStreaming = false;
        this.live.activeTurnId = '';
        this.live.sendUncertain = true;
        this.live.lastError = `发送结果未确认（${err.message}），请点击“重读确认”查看会话最新状态后再决定是否重发。`;
        throw new Error(this.live.lastError);
      }

      // Explicit RPC rejection: restore cleanly to idle so user can edit and resend
      this.live.confirmingSend = false;
      this.live.sendUncertain = false;
      this.live.isStreaming = false;
      this.live.activeTurnId = '';
      this.live.lastError = err.message;
      throw err;
    } finally {
      if (this.pendingSend === operation) {
        this.pendingSend = null;
      }
    }
  }

  async abort() {
    if (this.threadLocks.has(this.activeThread?.id)) throw new Error('Thread is locked by a delegated job');
    const targetThreadId = this.activeThread?.id || '';
    const targetTurnId = this.live.activeTurnId || '';
    if (!targetThreadId || !targetTurnId) return this.getFullUiState();
    const seq = this.switchSeq;
    await this.request(
      'turn/interrupt',
      {
        threadId: targetThreadId,
        turnId: targetTurnId,
      },
      10000,
    );
    if (seq === this.switchSeq && this.activeThread?.id === targetThreadId) {
      if (this.live.activeTurnId === targetTurnId) {
        this.live.isStreaming = false;
        this.live.activeTurnId = '';
        this.live.pendingApproval = null;
      }
    }
    return this.getFullUiState();
  }

  async compactThread() {
    if (this.threadLocks.has(this.activeThread?.id)) throw new Error('Thread is locked by a delegated job');
    await this.ensureRunning();
    if (!this.activeThread?.id) {
      throw new Error('当前没有活跃会话可压缩');
    }
    await this.request('thread/compact/start', { threadId: this.activeThread.id }, 15000);
    return this.getFullUiState();
  }

  async archiveThread(threadId) {
    if (this.threadLocks.has(threadId)) throw new Error('Thread is locked by a delegated job');
    await this.ensureRunning();
    const targetId = String(threadId || '').trim();
    if (!targetId) throw new Error('缺少会话 ID');
    await this.request('thread/archive', { threadId: targetId }, 15000);
    if (this.activeThread?.id === targetId) {
      this.switchSeq += 1;
      this.#invalidatePendingSend();
      this.activeThread = null;
      this.activeThreadCwd = '';
      this.turnsPagination = { threadId: '', nextCursor: null, hasMore: false, hasPagedOlder: false };
      this.resumeStatus = { state: 'none', threadCwd: '', error: '' };
      this.tokenUsage = null;
      this.live = this.#freshLiveState();
      this.updateConfig({ lastThreadId: '' });
    }
    await this.refreshThreads().catch(() => {});
    return this.getFullUiState();
  }

  async startReview({ instructions } = {}) {
    if (this.threadLocks.has(this.activeThread?.id)) throw new Error('Thread is locked by a delegated job');
    await this.ensureRunning();
    if (this.activeThread?.id && this.resumeStatus?.state !== 'resumed') {
      throw new Error(this.resumeStatus?.error || '当前会话处于只读历史状态，请等待恢复完成、处理目录或重试恢复，或新建对话。');
    }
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
      if (this.activeThread?.id) {
        this.switchSeq += 1;
        const startedCwd = String(this.activeThread.cwd || cfg.cwd).trim();
        this.activeThreadCwd = startedCwd;
        this.turnsPagination = { threadId: this.activeThread.id, nextCursor: null, hasMore: false };
        this.resumeStatus = { state: 'resumed', threadCwd: startedCwd, error: '' };
        this.updateConfig({ lastThreadId: this.activeThread.id });
      }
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

  #getActiveTurnCwd(cfg = this.getConfig()) {
    return String(this.activeThreadCwd || this.activeThread?.cwd || cfg.cwd || '').trim() || cfg.cwd;
  }

  listFiles(query = '', limit = 40) {
    const cfg = this.getConfig();
    const cwd = this.#getActiveTurnCwd(cfg);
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

  #loadHeadlessJobs() {
    try {
      const saved = readJsonSafe(this.headlessJobsPath, []);
      if (!Array.isArray(saved)) return;
      for (const job of saved.slice(0, 30)) {
        if (!job || !job.jobId) continue;
        if (['running', 'awaiting_confirmation', 'stopping'].includes(job.status)) {
          job.status = 'failed';
          job.error = job.error || 'Codex Sidekick 进程已重启，未完成的后台任务已终止';
          job.currentAction = '已中断';
        }
        this.headlessJobs.set(job.jobId, job);
      }
    } catch {}
  }

  #saveHeadlessJobs() {
    try {
      const list = [...this.headlessJobs.values()]
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .filter((job, index) => index < 30 || ['running', 'awaiting_confirmation', 'stopping'].includes(job.status));
      this.headlessJobs.clear();
      for (const j of list) this.headlessJobs.set(j.jobId, j);
      writeJsonSafe(this.headlessJobsPath, list.map(sanitizeJobRecord));
    } catch {}
  }

  #createHeadlessJob({ kind, prompt, cwd, model, effort, sandbox, threadId }) {
    const jobId = `${kind === 'review' ? 'rev' : 'codex'}_${crypto.randomBytes(4).toString('hex')}`;
    const now = Date.now();
    const job = {
      jobId,
      kind,
      status: 'running',
      revision: 1,
      scopeStatus: 'pending',
      phase: 'initializing',
      threadId: threadId || '',
      turnId: '',
      cwd,
      model,
      effort,
      sandbox,
      promptPreview: redactSensitiveText(prompt).replace(/\s+/g, ' ').trim().slice(0, 160),
      createdAt: now,
      updatedAt: now,
      elapsedMs: 0,
      currentAction: '初始化 Codex 线程...',
      commandsCount: 0,
      fileChangesCount: 0,
      streamPreview: '',
      commands: [],
      fileChanges: [],
      outOfScopeFiles: [],
      verifyResult: null,
      fixRoundsUsed: 0,
      text: '',
      error: '',
    };
    this.headlessJobs.set(jobId, job);
    this.#saveHeadlessJobs();
    return job;
  }

  #failHeadlessJob(job, err) {
    if (!['running', 'awaiting_confirmation', 'stopping'].includes(job.status)) return;
    job.status = 'failed';
    job.error = redactSensitiveText(err?.message || String(err));
    job.currentAction = '执行失败';
    job.updatedAt = Date.now();
    job.elapsedMs = Date.now() - job.createdAt;
    this.#saveHeadlessJobs();
  }

  #serializeJob(job) {
    if (!job) return null;
    const signature = JSON.stringify([job.status, job.phase, job.currentAction, job.updatedAt, job.text, job.streamPreview, job.scopeStatus, job.commandsCount, job.fileChangesCount]);
    if (job.serializationSignature !== signature) { job.serializationSignature = signature; job.revision = (job.revision || 0) + 1; }
    const elapsedMs = ['running', 'awaiting_confirmation', 'stopping'].includes(job.status) ? Date.now() - (job.createdAt || Date.now()) : job.elapsedMs;
    const { serializationSignature, ...record } = job;
    return sanitizeJobRecord({ ...record, elapsedMs });
  }

  getHeadlessJob(jobId) {
    const job = this.headlessJobs.get(jobId);
    return this.#serializeJob(job);
  }

  listHeadlessJobs(limit = 10) {
    return [...this.headlessJobs.values()]
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, Math.max(1, Math.min(30, limit)))
      .map((j) => this.#serializeJob(j));
  }

  async #interruptHeadlessJob(job) {
    const runtime = this.jobRuntime.get(job.jobId);
    if (!runtime || !job.turnId || !runtime.turnActive) return;
    if (!runtime.interruptPromise) {
      job.status = 'stopping'; job.phase = 'stopping';
      runtime.interruptPromise = this.request('turn/interrupt', { threadId: job.threadId, turnId: job.turnId }, 5000)
        .then(() => { runtime.interruptUncertain = false; }, err => {
          runtime.interruptUncertain = true;
          job.error = redactSensitiveText(`Interrupt uncertain: ${err.message || err}`);
          job.currentAction = 'Interrupt uncertain; workspace remains locked';
        });
    }
    await runtime.interruptPromise;
    const waiter = this.turnWaiters.get(job.turnId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.turnWaiters.delete(job.turnId);
      if (runtime.interruptUncertain) waiter.reject(new Error(job.error));
      else waiter.resolve({ turn: { status: 'interrupted' }, items: waiter.items });
    }
    if (!runtime.interruptUncertain) {
      runtime.turnActive = false;
      job.status = runtime.cancelStatus || 'cancelled';
    }
  }

  async cancelHeadlessJob(jobId, timedOut = false) {
    const job = this.headlessJobs.get(jobId);
    if (!job) throw new Error(`未找到任务: ${jobId}`);
    const runtime = this.jobRuntime.get(jobId);
    if (!runtime || (!timedOut && !['running', 'awaiting_confirmation', 'stopping'].includes(job.status))) return this.#serializeJob(job);
    runtime.cancelStatus = timedOut ? 'failed' : 'cancelled';
    runtime.controller.abort();
    job.status = runtime.cancelStatus;
    job.currentAction = timedOut ? 'Job deadline exceeded' : '已手动取消';
    if (timedOut) job.error = 'Job deadline exceeded';
    await this.#interruptHeadlessJob(job);
    if (!runtime.started) this.#releaseHeadlessJob(job);
    job.updatedAt = Date.now(); job.elapsedMs = Date.now() - job.createdAt;
    this.#saveHeadlessJobs();
    return this.#serializeJob(job);
  }

  async #ensureHeadlessThread({ threadId, model, cwd, sandbox, effort, developerInstructions }) {
    if (!threadId) {
      const started = await this.request(
        'thread/start',
        {
          model,
          cwd,
          approvalPolicy: 'never',
          sandbox,
          ephemeral: false,
          developerInstructions,
          config: { model_reasoning_effort: effort, review_model: model },
        },
        15000,
      );
      return started?.thread?.id || '';
    }
    await this.request(
      'thread/resume',
      {
        threadId,
        model,
        developerInstructions,
        config: { model_reasoning_effort: effort, review_model: model },
        cwd,
        approvalPolicy: 'never',
        sandbox,
      },
      15000,
    );
    return threadId;
  }

  async #executeHeadlessTurn({
    job,
    threadId,
    prompt,
    cwd,
    model,
    effort,
    timeoutMs,
    reviewTarget = null,
  }) {
    if (this.pendingHeadlessStarts.has(threadId)) throw new Error('该线程已有正在启动的后台任务');
    const starting = { job, items: [], completed: null, turnId: '' };
    this.pendingHeadlessStarts.set(threadId, starting);
    const runtime = this.jobRuntime.get(job.jobId);
    runtime.turnActive = true;
    let turnRes;
    try {
      turnRes = reviewTarget
      ? await this.request(
          'review/start',
          {
            threadId,
            target: reviewTarget,
            delivery: 'inline',
          },
          15000,
        )
      : await this.request(
          'turn/start',
          {
            threadId,
            input: [{ type: 'text', text: String(prompt || ''), text_elements: [] }],
            cwd,
            approvalPolicy: 'never',
            model,
            effort,
          },
          15000,
        );

    } catch (err) {
      if (starting.turnId && !starting.completed) {
        job.turnId = starting.turnId;
        await this.#interruptHeadlessJob(job);
      } else if (!starting.completed && /超时|timeout/i.test(err.message)) {
        runtime.interruptUncertain = true;
        job.status = 'stopping'; job.phase = 'stopping';
        job.error = 'Turn start uncertain; workspace remains locked';
      } else { runtime.turnActive = false; }
      throw err;
    } finally {
      this.pendingHeadlessStarts.delete(threadId);
    }
    const turnId = turnRes?.turn?.id;
    if (!turnId) {
      throw new Error(reviewTarget ? 'Codex review/start 未返回 turn ID' : 'Codex turn/start 未返回 turn ID');
    }
    job.turnId = turnId;
    job.threadId = threadId;
    if (job.status !== 'running') {
      await this.#interruptHeadlessJob(job);
      if (runtime.interruptUncertain) throw new Error(job.error);
      return { status: 'interrupted', error: '', text: '', commands: [], fileChanges: [] };
    }
    job.currentAction = reviewTarget ? '正在进行代码审查...' : 'Codex 执行中...';
    this.headlessTurns.add(turnId);
    this.turnToJobId.set(turnId, job.jobId);

    const completed = starting.completed || await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cancelHeadlessJob(job.jobId, true).catch(reject);
      }, timeoutMs);
      this.turnWaiters.set(turnId, { resolve, reject, timer, items: starting.items });
    });
    if (runtime.interruptPromise) await runtime.interruptPromise;
    if (runtime.interruptUncertain) throw new Error(job.error);
    runtime.turnActive = false;
    this.turnToJobId.delete(turnId);
    this.headlessTurns.delete(turnId);

    const items = completed.items || [];
    const finalMessages = items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer' && i.text);
    const agentText = (finalMessages.length ? finalMessages : items)
      .filter((i) => i.type === 'agentMessage' && i.text)
      .map((i) => i.text)
      .join('\n\n');
    const reviewFallback = items
      .filter((i) => i.type === 'exitedReviewMode' && i.review)
      .map((i) => i.review)
      .join('\n\n');
    const text = redactSensitiveText(agentText || reviewFallback);
    const commands = items
      .filter((i) => i.type === 'commandExecution')
      .map((i) => ({
        command: redactSensitiveText(i.command || ''),
        exitCode: i.exitCode,
        status: i.status,
      }));
    const fileChanges = items
      .filter((i) => i.type === 'fileChange')
      .flatMap((i) => (i.changes || []).map((c) => ({ path: c.path, kind: c.kind })));

    return {
      status: completed.turn?.status || 'completed',
      error: redactSensitiveText(completed.turn?.error?.message || ''),
      text,
      commands,
      fileChanges,
    };
  }

  #releaseHeadlessJob(job) {
    const runtime = this.jobRuntime.get(job.jobId);
    if (runtime?.interruptUncertain) return; // Keep isolation until observed turn completion.
    if (runtime) clearTimeout(runtime.timer);
    if (this.threadLocks.get(job.threadId) === job.jobId) this.threadLocks.delete(job.threadId);
    if (this.workspaceLocks.get(runtime?.workspaceKey) === job.jobId) this.workspaceLocks.delete(runtime.workspaceKey);
    this.jobRuntime.delete(job.jobId);
    this.#saveHeadlessJobs();
  }

  #auditHeadlessJob(job) {
    const runtime = this.jobRuntime.get(job.jobId);
    let audit;
    try {
      audit = auditWorkspace(runtime.baseline, job.cwd, runtime.policy, job.fileChanges.map(change => change.path));
    } catch (err) {
      job.scopeStatus = 'audit_failed'; job.status = 'failed';
      job.error = redactSensitiveText(`Workspace audit failed: ${err.message}`);
      throw err;
    }
    Object.assign(job, audit, { fileChangesCount: audit.changed.length });
    if (audit.scopeStatus === 'scope_violation') {
      const error = new Error(`Scope violation: ${[...audit.outOfScopeFiles, ...audit.exceeded].join(', ')}`);
      this.#failHeadlessJob(job, error);
      throw error;
    }
  }

  async #runHeadlessJob(job) {
    const runtime = this.jobRuntime.get(job.jobId);
    const { args, policy } = runtime;
    runtime.started = true;
    job.status = 'running'; job.phase = 'initializing';
    const remaining = () => {
      if (runtime.controller.signal.aborted || job.status !== 'running') throw new Error('Job cancelled or timed out');
      const ms = runtime.deadline - Date.now();
      if (ms <= 0) throw new Error('Job deadline exceeded');
      return ms;
    };
    try {
      remaining();
      runtime.baseline = snapshotWorkspace(job.cwd);
      this.#auditHeadlessJob(job);
      remaining();
      const threadId = await this.#ensureHeadlessThread({ ...job, developerInstructions: workerInstructions(policy) });
      remaining();
      if (!threadId) throw new Error('Unable to create Codex thread');
      if (this.threadLocks.has(threadId) && this.threadLocks.get(threadId) !== job.jobId) throw new Error('Thread is locked by another job');
      job.threadId = threadId; this.threadLocks.set(threadId, job.jobId);
      job.phase = args.reviewTarget ? 'review' : 'worker';
      const completedCommands = []; const completedFileChanges = [];
      let result = await this.#executeHeadlessTurn({ job, ...job, prompt: workerInstructions(policy), timeoutMs: remaining(), reviewTarget: args.reviewTarget });
      const record = (res) => {
        job.text = res.text || job.text; job.error = res.error || job.error;
        completedCommands.push(...res.commands); completedFileChanges.push(...res.fileChanges);
        job.commands = [...completedCommands]; job.fileChanges = [...completedFileChanges];
        job.commandsCount = job.commands.length;
        this.#auditHeadlessJob(job);
      };
      record(result);
      if (job.status !== 'running') return this.#serializeJob(job);
      remaining();
      if (result.status === 'failed') { job.status = 'failed'; job.error = result.error || 'Worker turn failed'; return this.#serializeJob(job); }
      if (result.status === 'interrupted') { job.status = 'cancelled'; return this.#serializeJob(job); }
      if (args.verifyCommand && !job.error) {
        for (let round = 0; ; round++) {
          remaining(); job.phase = 'verification'; job.currentAction = `Host verification: ${args.verifyCommand}`;
          job.verifyResult = await runVerifyCommand(args.verifyCommand, job.cwd, Math.min(45000, remaining()), runtime.controller.signal);
          this.#auditHeadlessJob(job);
          if (job.status !== 'running') return this.#serializeJob(job);
          remaining();
          if (job.verifyResult.ok || round >= (args.maxFixRounds ?? 0)) break;
          job.fixRoundsUsed = round + 1; job.phase = 'repair';
          result = await this.#executeHeadlessTurn({ job, ...job, timeoutMs: remaining(),
            prompt: `${workerInstructions(policy)}\nRepair only the assigned task within the original contract. Host verification failed:\n${job.verifyResult.output.slice(0, 6000)}` });
          record(result);
          if (result.status !== 'completed' || result.error) throw new Error(result.error || 'Repair failed');
        }
      }
      if (job.status === 'running') {
        remaining();
        job.status = job.error || job.verifyResult?.ok === false ? 'failed' : 'completed';
        job.phase = 'done'; job.currentAction = job.status;
      }
    } catch (err) {
      // Even failed/aborted turns may have edited files through shell commands.
      if (runtime.interruptPromise) await runtime.interruptPromise;
      if (runtime.baseline && !runtime.interruptUncertain) {
        try { this.#auditHeadlessJob(job); } catch (auditError) { err = auditError; }
      }
      if (!runtime.interruptUncertain) this.#failHeadlessJob(job, err);
      else { job.status = 'stopping'; job.phase = 'stopping'; clearTimeout(runtime.timer); }
      if (!args.background && args.confirmDispatch === false && job.scopeStatus !== 'scope_violation') throw err;
    } finally {
      if (runtime.interruptPromise) await runtime.interruptPromise;
      if (!runtime.interruptUncertain) { job.phase = 'done'; job.currentAction = job.status; }
      job.updatedAt = Date.now(); job.elapsedMs = Date.now() - job.createdAt;
      if (runtime.interruptUncertain) runtime.finishedUncertain = true;
      this.#releaseHeadlessJob(job);
    }
    return this.#serializeJob(job);
  }

  async #dispatchHeadless(args, kind) {
    args = { ...args, allowedPaths: validateAllowedPaths(args.allowedPaths) };
    await this.ensureRunning();
    if (!this.models?.length) await this.refreshModels().catch(() => {});
    const availableModels = normalizeModels(this.models);
    this.models = availableModels;
    const selection = selectModelEffort(availableModels, args.model, args.effort);
    const cwd = fs.realpathSync(args.cwd || this.getConfig().cwd);
    const workspaceKey = canonicalWorkspace(cwd);
    if (this.workspaceLocks.has(workspaceKey)) throw new Error('Workspace is locked by another job');
    const sandbox = kind === 'review' ? 'read-only' : (args.sandbox || 'workspace-write');
    if (args.threadId && this.activeThread?.id === args.threadId && this.live.isStreaming) throw new Error('Thread is busy in the interactive panel');
    if (args.threadId && this.threadLocks.has(args.threadId)) throw new Error('Thread is locked by another job');
    const timeoutMs = args.timeoutMs ?? (args.background ? 900000 : 300000);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) throw new Error('timeoutMs must be positive and at most 2147483647');
    const job = this.#createHeadlessJob({ kind, prompt: args.prompt || args.instructions, cwd, sandbox, threadId: args.threadId, ...selection });
    const confirmDispatch = args.confirmDispatch !== false;
    const policy = { task: args.prompt || args.instructions || '', allowedPaths: args.allowedPaths,
      sandbox, allowNewFiles: args.allowNewFiles ?? false, testPolicy: args.testPolicy || 'requested-only',
      allowDependencies: args.allowDependencies ?? false, verificationOwner: args.verificationOwner || 'host',
      verifyCommand: args.verifyCommand, maxChangedFiles: args.maxChangedFiles, maxAddedLines: args.maxAddedLines, maxDeletedLines: args.maxDeletedLines };
    const runtime = { workspaceKey, args: { ...args, confirmDispatch }, policy, controller: new AbortController(), deadline: Date.now() + timeoutMs };
    this.jobRuntime.set(job.jobId, runtime);
    this.workspaceLocks.set(workspaceKey, job.jobId);
    if (job.threadId) this.threadLocks.set(job.threadId, job.jobId);
    runtime.timer = setTimeout(() => {
      const error = new Error('Job deadline exceeded');
      this.#failHeadlessJob(job, error);
      this.cancelHeadlessJob(job.jobId, true).catch(() => {});
      if (!runtime.started) this.#releaseHeadlessJob(job);
    }, Math.min(timeoutMs, 2147483647));
    job.availableModels = availableModels;
    if (confirmDispatch) {
      job.status = 'awaiting_confirmation'; job.phase = 'confirmation'; job.currentAction = '请选择模型以及思考强度';
      this.#saveHeadlessJobs();
      return this.#serializeJob(job);
    }
    const promise = this.#runHeadlessJob(job);
    if (args.background) { promise.catch(() => {}); return this.#serializeJob(job); }
    return promise;
  }

  async confirmHeadlessDispatch({ jobId, model, effort }) {
    const job = this.headlessJobs.get(jobId);
    if (job?.status !== 'awaiting_confirmation') throw new Error('Job is not awaiting confirmation');
    const selection = selectModelEffort(job.availableModels, model || job.model, effort || job.effort);
    if ((model && selection.model !== model) || (effort && selection.effort !== effort)) throw new Error('Unsupported model or reasoning effort');
    Object.assign(job, selection);
    this.#runHeadlessJob(job).catch(() => {});
    return this.#serializeJob(job);
  }

  async headlessJobStatus(jobId, { detail = 'summary', sinceRevision, waitMs = 0 } = {}) {
    let job = this.getHeadlessJob(jobId);
    const revision = sinceRevision ?? job?.revision;
    const deadline = Date.now() + Math.max(0, Math.min(30000, Number(waitMs) || 0));
    while (job && ['running', 'awaiting_confirmation', 'stopping'].includes(job.status) && job.revision === revision && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(50, deadline - Date.now())));
      job = this.getHeadlessJob(jobId);
    }
    if (!job || detail === 'full') return job;
    const summary = { jobId: job.jobId, status: job.status, phase: job.phase, revision: job.revision, elapsedMs: job.elapsedMs,
      counts: { commands: job.commandsCount, files: job.fileChangesCount, repairs: job.fixRoundsUsed }, currentAction: job.currentAction, scopeStatus: job.scopeStatus };
    return detail === 'result' ? { ...summary, text: job.text, error: job.error, verifyResult: job.verifyResult, outOfScopeFiles: job.outOfScopeFiles } : summary;
  }

  async askCodex(args) { return this.#dispatchHeadless(args, 'task'); }

  async reviewWithCodex(args = {}) {
    const { target = 'uncommitted', baseRef = '', instructions = '', adversarial = false } = args;
    if (!['uncommitted', 'baseBranch', 'custom'].includes(target)) throw new Error('Unsupported review target');
    if (target === 'baseBranch' && (!baseRef.trim() || !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/.test(baseRef) || baseRef.includes('..'))) throw new Error('Invalid baseRef');
    if (target === 'custom' && !instructions.trim()) throw new Error('Custom review requires instructions');
    const scope = target === 'baseBranch' ? `Review branch diff against ${baseRef}.` : target === 'uncommitted' ? 'Review all uncommitted changes, including staged, unstaged and untracked files.' : '';
    const focus = [adversarial ? ADVERSARIAL_REVIEW_PREAMBLE : '', scope, instructions].filter(Boolean).join('\n\n');
    const reviewTarget = adversarial || target === 'custom'
      ? { type: 'custom', instructions: focus }
      : target === 'baseBranch' ? { type: 'baseBranch', branch: baseRef.trim() } : { type: 'uncommittedChanges' };
    return this.#dispatchHeadless({ ...args, instructions: focus, reviewTarget }, 'review');
  }

  async getFullUiState(extra = {}) {
    await this.ensureRunning();
    await this.refreshAccount();
    const cfg = this.getConfig();

    const activeTurnId = this.live.isStreaming ? this.live.activeTurnId : '';
    const registerImg = (desc) => this.#registerHistoryAttachment(desc);
    const messages = this.activeThread
      ? turnsToMessages(this.activeThread.turns || [], activeTurnId, registerImg)
      : [];

    // Include optimistic streaming user prompt if active turn exists
    if (this.live.isStreaming && this.activeThread?.turns) {
      const activeTurn = this.activeThread.turns.find((t) => t.id === activeTurnId);
      if (activeTurn) {
        const userItem = (activeTurn.items || []).find((i) => i.type === 'userMessage');
        if (userItem) {
          const parsed = parseUserMessageContent(userItem.content, registerImg);
          if (parsed.text || parsed.attachments.length > 0) {
            messages.push({
              id: userItem.id || `${activeTurnId}_user`,
              role: 'user',
              text: parsed.text,
              attachments: parsed.attachments,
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
      runtimeSource: cfg.runtimeSource,
      customRuntimePath: cfg.customRuntimePath,
      resumeTimeoutMs: cfg.resumeTimeoutMs,
      runtimeInfo: { ...this.runtimeInfo },
      availableRuntimes: discoverAvailableRuntimes(),
      diagnostics: {
        duplicates: this.diagnostics.duplicates,
        errors: [...this.diagnostics.errors],
        notes: [...this.diagnostics.notes],
      },
      threadId: this.activeThread?.id || '',
      threadName: this.activeThread?.name || this.activeThread?.preview || '',
      threadCwd: this.activeThreadCwd || this.activeThread?.cwd || this.resumeStatus.threadCwd || '',
      activeThreadCwd: this.activeThreadCwd || '',
      switchSeq: this.switchSeq,
      threadsHasMore: Boolean(this.threadsHasMore),
      resumeStatus: { ...this.resumeStatus },
      turnsPagination: { ...this.turnsPagination },
      account: this.accountInfo?.account || null,
      subscription: this.accountInfo?.account?.type === 'chatgpt' ? readCodexSubscriptionInfo(this.accountInfo.userId) : null,
      rateLimits: this.rateLimits,
      rateLimitsByLimitId: { ...this.rateLimitsByLimitId },
      accountUpdatedAt: this.accountUpdatedAt,
      accountRefreshError: this.accountRefreshError,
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
      live: {
        ...this.live,
        toolExecutions: [...this.live.toolExecutions],
        blocks: this.live.isStreaming ? buildSequentialBlocks(this.live.items || []) : [],
      },
      ...extra,
    };
  }
}
