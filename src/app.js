import { quotaWindows } from './quota-model.js';
import { App } from '@modelcontextprotocol/ext-apps';
import { createThemeController } from './theme.js';
import { createClipboardService } from './clipboard-service.js';
import { createMarkdownRenderer } from './markdown-renderer.js';
import { createLinkController } from './link-controller.js';
import { createToolView } from './tool-view.js';
import { createAttachmentController } from './attachment-controller.js';
import { createMessageView } from './message-view.js';

const SLASH_COMMANDS = [
  { label: '/new', desc: '开始新对话', action: 'new' },
  { label: '/compact', desc: '压缩上下文', action: 'compact' },
  { label: '/review', desc: '审查未提交改动', action: 'review' },
  { label: '/sessions', desc: '全部历史线程', action: 'sessions' },
  { label: '/settings', desc: '工作区设置', action: 'settings' },
];

const EFFORT_LABELS = {
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '极高',
  ultra: '极限',
};

const PERMISSION_PRESETS = [
  {
    key: 'ask',
    label: '请求批准',
    title: '请求批准',
    desc: '编辑外部文件和使用互联网时始终询问',
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    amber: false,
    icon: '<svg class="fmenu-opt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/></svg>',
  },
  {
    key: 'auto',
    label: '帮我批准',
    title: '帮我批准',
    desc: '仅对检测到的风险操作请求批准',
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    approvalsReviewer: 'auto_review',
    amber: false,
    icon: '<svg class="fmenu-opt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg>',
  },
  {
    key: 'full',
    label: '完全访问',
    title: '完全访问权限',
    desc: '可不受限制地访问互联网和你电脑上的任何文件',
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    amber: true,
    icon: '<svg class="fmenu-opt-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16.5" r="0.6" fill="currentColor"/></svg>',
  },
];

const $ = (id) => document.getElementById(id);
const app = new App({ name: 'Codex', version: '0.1.0' });
const themeController = createThemeController();

let uiState = {
  cwd: '',
  model: 'gpt-6.1-sol',
  effort: 'medium',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  sandbox: 'workspace-write',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  serviceTier: 'default',
  runtimeSource: 'auto',
  customRuntimePath: '',
  resumeTimeoutMs: 15000,
  runtimeInfo: null,
  availableRuntimes: [],
  diagnostics: { duplicates: null, errors: [], notes: [] },
  threadId: '',
  threadName: '',
  threadCwd: '',
  resumeStatus: { state: 'none', threadCwd: '', error: '' },
  threadsHasMore: false,
  turnsPagination: { threadId: '', nextCursor: null, hasMore: false },
  account: null,
  rateLimits: null,
  tokenUsage: null,
  models: [],
  threads: [],
  messages: [],
  live: {
    isSubmitting: false,
    confirmingSend: false,
    sendUncertain: false,
    isStreaming: false,
    activeTurnId: '',
    startedAtMs: 0,
    thinking: '',
    text: '',
    toolExecutions: [],
    items: [],
    blocks: [],
    pendingApproval: null,
    lastError: '',
  },
};

let activeTopMenu = null; // 'history' | 'settings' | 'more' | null
let settingsTab = 'common'; // 'common' | 'advanced'
let historyQuery = '';
let activeFloatMenu = null; // 'perm' | 'model' | 'plus' | null
let modelPickerView = 'slider'; // 'slider' | 'models'
let sliderPreviewEffort = '';
let uiErrorBanner = '';
let uiStatusFeedback = '';
let loadingThreadId = '';
let loadingOlderTurns = false;
let loadingMoreThreads = false;
let localSubmitting = false;
let switchRequestSeq = 0;
let lastMenuTriggerEl = null;
let lastApprovalSig = '';
let manualCopyRestoreEl = null;

let acItems = [];
let acIndex = 0;
let acMode = '';
let pollTimer = null;
let pollInFlight = false;
let statusTimer = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showStatusFeedback(msg) {
  uiStatusFeedback = String(msg || '').trim();
  if (statusTimer) clearTimeout(statusTimer);
  if (uiStatusFeedback) {
    statusTimer = setTimeout(() => {
      uiStatusFeedback = '';
      renderBannerBar();
    }, 2200);
  }
  renderBannerBar();
}

function formatRelativeTime(sec) {
  if (!sec) return '';
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000 - sec));
  if (diffSec < 60) return '刚刚';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} 小时前`;
  const days = Math.floor(hrs / 24);
  return `${days} 天前`;
}

function getPermissionPreset() {
  if (uiState.sandbox === 'danger-full-access' && uiState.approvalPolicy === 'never') {
    return PERMISSION_PRESETS[2];
  }
  if (uiState.approvalsReviewer === 'auto_review') {
    return PERMISSION_PRESETS[1];
  }
  return PERMISSION_PRESETS[0];
}

function dedupThreadsById(threads = []) {
  const seen = new Set();
  const out = [];
  for (const t of threads) {
    if (!t || !t.id || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
}

function shortDirName(dirPath) {
  const raw = String(dirPath || '').trim().replace(/[\\/]+$/, '');
  if (!raw) return '';
  const parts = raw.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || raw;
}

function extractMcpErrorText(res, err) {
  if (res?.isError) {
    const text = Array.isArray(res.content)
      ? res.content.map((c) => c?.text).filter(Boolean).join('\n').trim()
      : '';
    return text || res?.structuredContent?.error || '请求执行失败';
  }
  return err?.message || String(err || '未知错误');
}

function openManualCopyModal(text, reason = '') {
  const modal = $('manualCopyModal');
  const ta = $('manualCopyText');
  const reasonEl = $('manualCopyReason');
  if (!modal || !ta) return;
  manualCopyRestoreEl = document.activeElement;
  if (reasonEl) reasonEl.textContent = reason || '无法访问系统剪贴板，请全选后按 Ctrl+C 手动复制。';
  ta.value = String(text ?? '');
  modal.classList.remove('hidden');
  requestAnimationFrame(() => {
    ta.focus();
    ta.select();
  });
}

function closeManualCopyModal() {
  const modal = $('manualCopyModal');
  if (!modal || modal.classList.contains('hidden')) return;
  modal.classList.add('hidden');
  if (manualCopyRestoreEl && typeof manualCopyRestoreEl.focus === 'function' && manualCopyRestoreEl.isConnected) {
    manualCopyRestoreEl.focus();
  }
  manualCopyRestoreEl = null;
}

function autoResize() {
  const el = $('promptInput');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
}

async function callTool(name, args = {}, opts = {}) {
  const requestSwitchSeq = switchRequestSeq;
  let res;
  try {
    res = await app.callServerTool({ name, arguments: args });
  } catch (err) {
    const msg = extractMcpErrorText(null, err);
    if (!opts.silent) {
      uiErrorBanner = msg;
      renderAll();
    }
    throw new Error(msg);
  }

  if (res?.isError) {
    const msg = extractMcpErrorText(res, null);
    if (!opts.silent) {
      uiErrorBanner = msg;
      renderAll();
    }
    throw new Error(msg);
  }

  if (!opts.silent && !opts.keepBanner) {
    uiErrorBanner = '';
  }

  const sc = res?.structuredContent;
  if (!opts.manualApply && requestSwitchSeq === switchRequestSeq) {
    if (sc && sc.backend === 'codex-app-server') {
      applyFullState(sc, { fromPoll: Boolean(opts.fromPoll) });
    } else if (sc && 'live' in sc) {
      uiState = { ...uiState, ...sc };
      renderAll({ fromPoll: Boolean(opts.fromPoll) });
    }
  }
  return sc;
}

// Assemble specialized UI service modules
const clipboardService = createClipboardService({
  callLocalBridge: (text) => callTool('app_codex_copy_text', { text }, { manualApply: true, silent: true }),
  onManualFallback: openManualCopyModal,
});

const markdownRenderer = createMarkdownRenderer();

const linkController = createLinkController({
  app,
  clipboard: clipboardService,
  hoverCardEl: $('linkHoverCard'),
  onStatusError: (msg) => {
    uiErrorBanner = msg;
    renderBannerBar();
  },
  onStatusFeedback: showStatusFeedback,
});

const attachmentController = createAttachmentController({
  callTool,
  getInputEl: () => $('promptInput'),
  getDraftBoxEl: () => $('draftAttachments'),
  getLightboxEls: () => ({
    box: $('imageLightbox'),
    stage: $('lightboxStage'),
    titleEl: $('lightboxTitle'),
    closeBtn: $('lightboxCloseBtn'),
  }),
  onErrorBanner: (msg) => {
    uiErrorBanner = msg;
    renderBannerBar();
  },
  onDraftChanged: () => updateSendReady(),
  onPreviewLoaded: () => messageView.renderLastKnown(),
  autoResizeInput: autoResize,
});

let messageView = null;
const expandedToolGroups = new Set();
const expandedToolCards = new Set();
const expandedEdits = new Set();

const toolView = createToolView({
  clipboard: clipboardService,
  expandedToolGroups,
  expandedToolCards,
  expandedEdits,
  onToggleRender: () => messageView?.renderLastKnown(),
});

messageView = createMessageView({
  markdownRenderer,
  toolView,
  attachmentController,
  clipboard: clipboardService,
  getChatAreaEl: () => $('chatArea'),
  getListEl: () => $('messagesList'),
  getLiveEl: () => $('liveStreamBlock'),
  getLoadOlderEl: () => $('loadOlderWrap'),
  onLoadOlder: loadOlderTurns,
  onScrollChanged: updateScrollBottomBtn,
  expandedToolGroups,
  expandedToolCards,
  expandedEdits,
});

async function selectThread(threadId, opts = {}) {
  const targetId = String(threadId || '').trim();
  if (!targetId) return;
  const seq = ++switchRequestSeq;
  localSubmitting = false;
  uiErrorBanner = '';

  const isResumeOnly = Boolean(opts.resumeOnly && uiState.threadId === targetId);
  let activeSeq = null;

  if (!isResumeOnly) {
    loadingThreadId = targetId;
    renderAll();
    if (activeTopMenu === 'history') renderHistoryRowsInto($('historyScroll'));

    try {
      const readSc = await callTool(
        'app_codex_read_thread',
        { threadId: targetId },
        { manualApply: true, silent: true },
      );
      if (seq !== switchRequestSeq || readSc?.stale) return;
      loadingThreadId = '';
      closeMenus({ restoreFocus: false });
      if (readSc && readSc.backend === 'codex-app-server') {
        applyFullState(readSc);
      }
      activeSeq = readSc?.switchSeq;
      if (readSc?.resumeStatus?.state === 'cwd_invalid' && !opts.cwdOverride) {
        return;
      }
    } catch (err) {
      if (seq !== switchRequestSeq) return;
      loadingThreadId = '';
      uiErrorBanner = `读取会话历史失败: ${err?.message || err}`;
      renderAll();
      if (activeTopMenu === 'history' && $('historyScroll')) {
        renderHistoryRowsInto($('historyScroll'));
      }
      return;
    }
  } else {
    uiState.resumeStatus = {
      ...(uiState.resumeStatus || {}),
      state: 'resuming',
      error: '',
    };
    renderAll();
  }

  if (opts.skipResume) return;

  try {
    const resumeSc = await callTool(
      'app_codex_resume_thread',
      {
        threadId: targetId,
        ...(opts.cwdOverride ? { cwdOverride: opts.cwdOverride } : {}),
        ...(typeof activeSeq === 'number' ? { expectedSeq: activeSeq } : {}),
      },
      { manualApply: true, silent: true },
    );
    if (seq !== switchRequestSeq || resumeSc?.stale) return;
    if (resumeSc && resumeSc.backend === 'codex-app-server') {
      applyFullState(resumeSc);
    }
  } catch (err) {
    if (seq !== switchRequestSeq) return;
    uiState.resumeStatus = {
      state: 'failed',
      threadCwd: uiState.resumeStatus?.threadCwd || uiState.threadCwd || '',
      error: err?.message || String(err),
    };
    renderAll();
  }
}

async function archiveThread(threadId) {
  if (!threadId) return;
  try {
    await callTool('app_codex_archive_thread', { threadId });
    showStatusFeedback('已归档会话');
  } catch {
    // error banner shown by callTool
  }
}

async function loadMoreThreads() {
  if (loadingMoreThreads || !uiState.threadsHasMore) return;
  loadingMoreThreads = true;
  if (activeTopMenu === 'history' && $('historyScroll')) {
    renderHistoryRowsInto($('historyScroll'));
  }
  try {
    const sc = await callTool('app_codex_load_more_threads', {}, { manualApply: true });
    loadingMoreThreads = false;
    if (sc && sc.backend === 'codex-app-server') {
      applyFullState(sc);
      if (activeTopMenu === 'history' && $('historyScroll')) {
        renderHistoryRowsInto($('historyScroll'));
      }
    }
  } catch {
    loadingMoreThreads = false;
    if (activeTopMenu === 'history' && $('historyScroll')) {
      renderHistoryRowsInto($('historyScroll'));
    }
  }
}

async function loadOlderTurns() {
  if (loadingOlderTurns || !uiState.threadId || !uiState.turnsPagination?.hasMore) return;
  const area = $('chatArea');
  const prevScrollHeight = area.scrollHeight;
  const prevScrollTop = area.scrollTop;
  loadingOlderTurns = true;
  messageView.renderLoadOlderWrap(uiState, true);
  try {
    const sc = await callTool(
      'app_codex_load_older_turns',
      { threadId: uiState.threadId },
      { manualApply: true },
    );
    loadingOlderTurns = false;
    if (sc && sc.backend === 'codex-app-server') {
      applyFullState(sc, { preserveScrollOnPrepend: { prevScrollHeight, prevScrollTop } });
    } else {
      messageView.renderLoadOlderWrap(uiState, false);
    }
  } catch {
    loadingOlderTurns = false;
    messageView.renderLoadOlderWrap(uiState, false);
  }
}

function applyFullState(sc, opts = {}) {
  const prevThreadId = uiState.threadId || '';
  uiState = { ...uiState, ...sc };
  const nextThreadId = uiState.threadId || '';
  if (prevThreadId !== nextThreadId && !opts.keepDraftOnNewThread) {
    attachmentController.switchThread(nextThreadId);
  } else {
    attachmentController.updateKeyOnNewThreadCreated(nextThreadId);
  }
  if (sc?.initError && !uiErrorBanner) {
    uiErrorBanner = sc.initError;
  }
  renderAll({
    fromPoll: Boolean(opts.fromPoll),
    preserveScrollOnPrepend: opts.preserveScrollOnPrepend || null,
  });
  ensurePolling();
}

function ensurePolling() {
  if (pollTimer) return;
  // Keep account/quota data fresh while idle; serialize polls to avoid stale responses.
  let lastIdlePoll = 0;
  pollTimer = setInterval(async () => {
    const busy = uiState.live?.isStreaming || uiState.live?.isSubmitting ||
      uiState.live?.confirmingSend || uiState.live?.pendingApproval;
    if (pollInFlight || document.hidden || (!busy && Date.now() - lastIdlePoll < 30000)) return;
    pollInFlight = true;
    lastIdlePoll = Date.now();
    const seq = switchRequestSeq;
    const threadId = uiState.threadId;
    try {
      const sc = await callTool('app_codex_poll', {}, { manualApply: true, silent: true });
      if (seq !== switchRequestSeq || threadId !== uiState.threadId || loadingThreadId || localSubmitting) return;
      if (sc?.backend === 'codex-app-server') applyFullState(sc, { fromPoll: true });
      else if (sc?.live && sc.threadId === uiState.threadId) {
        uiState = { ...uiState, ...sc };
        renderAll({ fromPoll: true });
      }
    } catch { /* Retry on the next scheduled poll. */ }
    finally { pollInFlight = false; }
  }, 350);
}

function renderBannerBar() {
  const banner = $('bannerBar');
  const uncertain = Boolean(uiState.live?.sendUncertain);
  const submitting = Boolean(localSubmitting || uiState.live?.isSubmitting);
  const confirming = Boolean(uiState.live?.confirmingSend);
  const streaming = Boolean(uiState.live?.isStreaming);
  const hasThread = Boolean(
    uiState.threadId ||
    (uiState.messages && uiState.messages.length > 0) ||
    streaming ||
    submitting ||
    confirming
  );
  const resumeState = uiState.resumeStatus?.state || 'none';
  const errMsg = uiErrorBanner || uiState.initError || uiState.live?.lastError || '';

  if (errMsg) {
    banner.className = 'banner-bar';
    const showReconcile = Boolean(uiState.threadId && uncertain);
    banner.innerHTML = `
      <div class="banner-head">
        <span class="banner-text">${esc(errMsg)}</span>
        <button id="dismissBannerBtn" class="icon-btn" style="width:20px;height:20px;" title="关闭提示" aria-label="关闭提示">✕</button>
      </div>
      ${showReconcile ? `<div class="banner-actions"><button id="bannerReconcileBtn" class="btn-sm primary">重读确认状态</button></div>` : ''}
    `;
    if (showReconcile) {
      $('bannerReconcileBtn').onclick = () => selectThread(uiState.threadId);
    }
    $('dismissBannerBtn').onclick = () => {
      uiErrorBanner = '';
      if (uiState.live) uiState.live.lastError = '';
      uiState.initError = '';
      renderBannerBar();
    };
  } else if (hasThread && uncertain) {
    banner.className = 'banner-bar warn';
    banner.innerHTML = `
      <div class="banner-head">
        <span class="banner-text">上一条发送结果尚未确认，请先重读确认当前状态后再决定是否重发。</span>
      </div>
      ${uiState.threadId ? `<div class="banner-actions"><button id="bannerReconcileBtn" class="btn-sm primary">重读确认状态</button></div>` : ''}
    `;
    if (uiState.threadId) {
      $('bannerReconcileBtn').onclick = () => selectThread(uiState.threadId);
    }
  } else if (hasThread && resumeState === 'cwd_invalid') {
    banner.className = 'banner-bar warn';
    banner.innerHTML = `
      <div class="banner-head">
        <span class="banner-text">${esc(uiState.resumeStatus.error || '原会话工作目录失效')}</span>
      </div>
      <div class="banner-actions">
        <input id="bannerCwdInput" class="banner-cwd-input" type="text" value="${esc(uiState.cwd || '')}" placeholder="输入新的工作目录后恢复..." />
        <button id="bannerCwdResumeBtn" class="btn-sm primary">更改目录并恢复</button>
      </div>
    `;
    $('bannerCwdResumeBtn').onclick = () => {
      const nextCwd = $('bannerCwdInput').value.trim();
      if (nextCwd) selectThread(uiState.threadId, { cwdOverride: nextCwd, resumeOnly: true });
    };
  } else if (hasThread && resumeState === 'resuming') {
    banner.className = 'banner-bar info';
    banner.innerHTML = `
      <div class="banner-head">
        <span class="banner-text">已载入历史记录，正在恢复可写会话...</span>
      </div>
    `;
  } else if (hasThread && (resumeState === 'busy_writer' || resumeState === 'failed')) {
    banner.className = 'banner-bar warn';
    banner.innerHTML = `
      <div class="banner-head">
        <span class="banner-text">${esc(uiState.resumeStatus.error || '当前处于只读历史模式')}</span>
      </div>
      <div class="banner-actions">
        <button id="bannerRetryResumeBtn" class="btn-sm primary">重试恢复</button>
      </div>
    `;
    $('bannerRetryResumeBtn').onclick = () => selectThread(uiState.threadId, { resumeOnly: true });
  } else if (uiStatusFeedback) {
    banner.className = 'banner-bar info';
    banner.innerHTML = `<div class="banner-head"><span class="banner-text">${esc(uiStatusFeedback)}</span></div>`;
  } else {
    banner.className = 'banner-bar hidden';
    banner.innerHTML = '';
  }
}

function renderAll(opts = {}) {
  const submitting = Boolean(localSubmitting || uiState.live?.isSubmitting);
  const confirming = Boolean(uiState.live?.confirmingSend);
  const uncertain = Boolean(uiState.live?.sendUncertain);
  const streaming = Boolean(uiState.live?.isStreaming);
  const hasThread = Boolean(
    uiState.threadId ||
    (uiState.messages && uiState.messages.length > 0) ||
    streaming ||
    submitting ||
    confirming
  );
  const resumeState = uiState.resumeStatus?.state || 'none';

  // Top bar
  const topLeft = $('topbarLeft');
  const loadingIndicator = loadingThreadId
    ? '<span class="streaming-dot" title="正在加载会话..." style="flex-shrink:0;"></span>'
    : '';
  if (hasThread) {
    const tName = uiState.threadName || '聊天';
    topLeft.innerHTML = `
      <button id="backHomeBtn" class="back-btn" title="返回聊天首页" aria-label="返回聊天首页">
        <svg viewBox="0 0 24 24"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>
      </button>
      <span class="topbar-thread-title" title="${esc(tName)}">${esc(tName)}</span>
      ${loadingIndicator}
    `;
    $('backHomeBtn').onclick = () => {
      switchRequestSeq += 1;
      localSubmitting = false;
      loadingThreadId = '';
      callTool('app_codex_new_thread', {}).catch(() => {});
    };
  } else {
    topLeft.innerHTML = `<span class="topbar-title" title="${esc(loadingThreadId ? '正在加载会话...' : '聊天')}">${loadingThreadId ? '正在加载会话...' : '聊天'}</span>${loadingIndicator}`;
  }

  renderBannerBar();

  // Home view vs Conversation view
  $('homeView').classList.toggle('hidden', hasThread);
  $('messages').classList.toggle('hidden', !hasThread);
  $('modeRow').classList.toggle('hidden', !hasThread);
  const readOnlyBlocked = Boolean(hasThread && resumeState && resumeState !== 'none' && resumeState !== 'resumed');
  $('promptInput').disabled = readOnlyBlocked;
  $('promptInput').placeholder = readOnlyBlocked
    ? (resumeState === 'resuming'
      ? '已载入历史记录，正在恢复可写会话...'
      : '只读历史模式：请先修复目录或重试恢复，或新建对话')
    : (hasThread ? '提出后续变更要求' : '随心问点什么...');

  if (!hasThread) {
    renderHomeRecentThreads();
  }

  messageView.render(uiState, {
    localSubmitting,
    loadingOlderTurns,
    preserveScrollOnPrepend: opts.preserveScrollOnPrepend || null,
  });

  // Rate limits inline in mode row
  const rl = uiState.rateLimits;
  $('rateInline').textContent = quotaWindows(rl).map(w => `${w.label} 已用 ${w.used}%`).join(' · ');

  renderApprovalBar();

  const preset = getPermissionPreset();
  const permBtn = $('permBtn');
  permBtn.className = `perm-btn ${preset.amber ? '' : 'standard'}`;
  permBtn.innerHTML = `${preset.icon.replace('fmenu-opt-icon', 'perm-svg')}<span>${esc(preset.label)}</span>`;
  const svg = permBtn.querySelector('svg');
  if (svg) { svg.style.width = '13px'; svg.style.height = '13px'; }

  const modelObj = (uiState.models || []).find((m) => m.id === uiState.model);
  const modelLabel = modelObj?.displayName || uiState.model || 'GPT-6.1-Sol';
  const effortLabel = EFFORT_LABELS[uiState.effort] || uiState.effort || '中';
  const meBtn = $('modelEffortBtn');
  meBtn.innerHTML = `${uiState.serviceTier === 'fast' ? '<span class="fast-badge">Fast</span>' : ''}<span>${esc(`${modelLabel} · ${effortLabel}`)}</span>`;
  meBtn.classList.toggle('open', activeFloatMenu === 'model');

  const activeTurnId = Boolean(uiState.live?.activeTurnId);
  const attStatus = attachmentController.getStatusSummary();
  $('stopBtn').classList.toggle('hidden', !(streaming && activeTurnId));
  $('sendBtn').disabled = submitting || confirming || uncertain || attStatus.hasProcessing || attStatus.hasError;
  $('sendBtn').title = confirming
    ? '正在确认发送结果...'
    : (submitting
      ? '正在发送...'
      : (uncertain
        ? '发送结果未确认，请先重读确认'
        : (attStatus.hasProcessing
          ? '图片处理中，请稍候...'
          : (attStatus.hasError
            ? '请先移除处理失败的图片'
            : (streaming ? '引导当前任务 (Steer)' : '发送')))));
  updateSendReady();

  // Preserve open menus and search focus across updates
  if (!opts.fromPoll) {
    if (activeTopMenu === 'history' && $('recentTasksSearch') && $('historyScroll')) {
      const scrollEl = $('historyScroll');
      const prevTop = scrollEl.scrollTop;
      renderHistoryRowsInto(scrollEl);
      scrollEl.scrollTop = prevTop;
    } else if (activeTopMenu) {
      renderTopMenu();
    }
    if (activeFloatMenu) renderFloatMenu();
  } else if (activeTopMenu === 'settings' && $('settingsAccountState')) {
    const accountEl = $('settingsAccountState');
    const html = renderAccountSettingsHtml();
    if (accountEl.innerHTML !== html) accountEl.innerHTML = html;
  } else if (activeTopMenu === 'history' && $('historyScroll')) {
    const scrollEl = $('historyScroll');
    const prevTop = scrollEl.scrollTop;
    renderHistoryRowsInto(scrollEl);
    scrollEl.scrollTop = prevTop;
  }
}

function renderHomeRecentThreads() {
  const dedupedThreads = dedupThreadsById(uiState.threads || []);
  const recentEl = $('recentThreads');
  const recent = dedupedThreads.slice(0, 3);
  const total = dedupedThreads.length;
  const titleCounts = new Map();
  for (const t of recent) {
    const lbl = t.name || t.preview || '(无标题)';
    titleCounts.set(lbl, (titleCounts.get(lbl) || 0) + 1);
  }
  const archiveIcon = '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>';

  recentEl.innerHTML = recent.map((t) => {
    const label = t.name || t.preview || '(无标题)';
    const dirName = shortDirName(t.cwd);
    const showDir = Boolean(dirName);
    const isLoading = loadingThreadId === t.id;
    const isDuplicateTitle = titleCounts.get(label) > 1;
    return `
    <div class="task-row ${isLoading ? 'loading' : ''}" tabindex="0" role="button" data-thread="${esc(t.id)}" title="${esc(t.cwd ? `${label}\n${t.cwd}` : label)}">
      <div class="task-row-main">
        <span class="task-row-title">${esc(label)}</span>
        ${(showDir || isDuplicateTitle) ? `<div class="task-row-sub">${showDir ? `<span class="task-dir-tag">${esc(dirName)}</span>` : ''}</div>` : ''}
      </div>
      <span class="task-row-trail">
        <span class="task-row-time">${esc(isLoading ? '加载中...' : formatRelativeTime(t.updatedAt))}</span>
        <button type="button" class="task-row-archive" data-archive="${esc(t.id)}" title="归档" aria-label="归档会话">${archiveIcon}</button>
      </span>
    </div>`;
  }).join('') + (total > 0 ? `<button id="viewAllThreadsBtn" class="view-all-btn">查看全部（${total}${uiState.threadsHasMore ? '+' : ''} 个）</button>` : '');

  recentEl.querySelectorAll('.task-row').forEach((row) => {
    row.onclick = () => selectThread(row.dataset.thread);
    row.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectThread(row.dataset.thread);
      }
    };
  });
  recentEl.querySelectorAll('[data-archive]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      archiveThread(btn.dataset.archive);
    };
  });
  const viewAll = $('viewAllThreadsBtn');
  if (viewAll) viewAll.onclick = (e) => {
    e.stopPropagation();
    toggleTopMenu('history', viewAll);
  };
}

function updateSendReady() {
  const input = $('promptInput');
  const sendBtn = $('sendBtn');
  if (input && sendBtn) {
    const attStatus = attachmentController.getStatusSummary();
    const hasContent = input.value.trim().length > 0 || attStatus.readyIds.length > 0;
    const blocked =
      Boolean(localSubmitting || uiState.live?.isSubmitting || uiState.live?.confirmingSend || uiState.live?.sendUncertain) ||
      attStatus.hasProcessing ||
      attStatus.hasError;
    sendBtn.disabled = blocked;
    sendBtn.classList.toggle('ready', !blocked && hasContent);
  }
}

function updateScrollBottomBtn() {
  const area = $('chatArea');
  const dist = area.scrollHeight - area.scrollTop - area.clientHeight;
  const show = Boolean(uiState.threadId || uiState.messages?.length) && dist > 100;
  $('scrollBottomBtn').classList.toggle('hidden', !show);
}

function renderApprovalBar() {
  const bar = $('approvalBar');
  const pa = uiState.live?.pendingApproval;
  const sig = pa ? `${pa.id}:${pa.kind}:${pa.command || pa.reason || ''}` : 'none';
  if (sig === lastApprovalSig) return;
  lastApprovalSig = sig;

  if (!pa) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');
  if (pa.kind === 'command' || pa.kind === 'file') {
    const detail = pa.command
      ? `$ ${pa.command}${pa.cwd ? `\ncwd: ${pa.cwd}` : ''}${pa.reason ? `\nreason: ${pa.reason}` : ''}`
      : (pa.reason || pa.grantRoot || 'Codex 请求修改工作区文件');
    bar.innerHTML = `
      <div class="approval-title">${esc(pa.title || '需要审批')}</div>
      <div class="approval-detail">${esc(detail)}</div>
      <div class="approval-actions">
        <button class="btn-sm primary" data-dec="accept">允许一次</button>
        <button class="btn-sm" data-dec="acceptForSession">本会话允许</button>
        <button class="btn-sm danger" data-dec="decline">拒绝</button>
      </div>
    `;
    bar.querySelectorAll('button[data-dec]').forEach((btn) => {
      btn.onclick = () => callTool('app_codex_respond_approval', { requestId: pa.id, decision: btn.dataset.dec });
    });
  } else if (pa.kind === 'input') {
    const firstQ = (pa.questions || [])[0] || {};
    bar.innerHTML = `
      <div class="approval-title">${esc(pa.title || 'Codex 提问')}</div>
      <div class="approval-detail">${esc(firstQ.question || firstQ.header || '请输入回复')}</div>
      <div class="approval-actions">
        <input id="approvalInput" class="approval-input" type="text" placeholder="输入答复..." />
        <button id="approvalSendBtn" class="btn-sm primary">提交</button>
      </div>
    `;
    $('approvalSendBtn').onclick = () => {
      const val = $('approvalInput').value.trim();
      const answers = firstQ.id ? { [firstQ.id]: { answers: [val] } } : {};
      callTool('app_codex_respond_approval', { requestId: pa.id, answers });
    };
  }
}

function syncMenuAriaExpanded() {
  $('sessionsBtn')?.setAttribute('aria-expanded', activeTopMenu === 'history' ? 'true' : 'false');
  $('moreBtn')?.setAttribute('aria-expanded', activeTopMenu === 'more' || activeTopMenu === 'settings' ? 'true' : 'false');
  $('plusBtn')?.setAttribute('aria-expanded', activeFloatMenu === 'plus' ? 'true' : 'false');
  $('permBtn')?.setAttribute('aria-expanded', activeFloatMenu === 'perm' ? 'true' : 'false');
  $('modelEffortBtn')?.setAttribute('aria-expanded', activeFloatMenu === 'model' ? 'true' : 'false');
}

function fitMenuToViewport(menuEl) {
  if (!menuEl || menuEl.classList.contains('hidden')) return;
  menuEl.style.maxHeight = '';
  const rect = menuEl.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight || 600;
  if (rect.top < 8) {
    menuEl.style.maxHeight = `${Math.max(140, rect.bottom - 8)}px`;
  } else if (rect.bottom > vh - 8) {
    menuEl.style.maxHeight = `${Math.max(140, vh - rect.top - 8)}px`;
  }
}

function closeMenus({ restoreFocus = false } = {}) {
  const hadMenu = Boolean(activeTopMenu || activeFloatMenu);
  activeTopMenu = null;
  activeFloatMenu = null;
  renderTopMenu();
  renderFloatMenu();
  syncMenuAriaExpanded();
  $('modelEffortBtn')?.classList.remove('open');
  if (hadMenu && restoreFocus && lastMenuTriggerEl && typeof lastMenuTriggerEl.focus === 'function') {
    lastMenuTriggerEl.focus();
  }
  if (!hadMenu || restoreFocus) {
    lastMenuTriggerEl = null;
  }
}

function toggleFloatMenu(kind, triggerEl = null) {
  activeTopMenu = null;
  if (activeFloatMenu === kind) {
    closeMenus({ restoreFocus: false });
    return;
  }
  lastMenuTriggerEl = triggerEl || document.activeElement;
  activeFloatMenu = kind;
  if (kind === 'model') {
    modelPickerView = 'slider';
    sliderPreviewEffort = '';
  }
  renderTopMenu();
  renderFloatMenu();
  syncMenuAriaExpanded();
  $('modelEffortBtn')?.classList.toggle('open', activeFloatMenu === 'model');
  requestAnimationFrame(() => {
    fitMenuToViewport($('floatingMenu'));
    $('floatingMenu')?.querySelector('button, [tabindex="0"]')?.focus?.();
  });
}

function renderFloatMenu() {
  const el = $('floatingMenu');
  if (!activeFloatMenu) {
    el.classList.add('hidden');
    el.classList.remove('power-popover');
    el.innerHTML = '';
    return;
  }
  el.classList.remove('hidden');
  el.classList.toggle('align-right', activeFloatMenu === 'model' || activeFloatMenu === 'more');
  el.classList.toggle('power-popover', activeFloatMenu === 'model' && modelPickerView === 'slider');

  const checkSvg = '<svg class="fmenu-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M20 6L9 17l-5-5"/></svg>';

  if (activeFloatMenu === 'perm') {
    const activeKey = getPermissionPreset().key;
    el.innerHTML = `<div class="fmenu-head"><span>应如何批准 Codex 操作?</span></div>` +
      PERMISSION_PRESETS.map((p) => {
        const isAct = p.key === activeKey;
        return `<button class="fmenu-opt ${p.amber ? 'amber' : ''} ${isAct ? 'active' : ''}" role="menuitemradio" aria-checked="${isAct ? 'true' : 'false'}" data-perm="${p.key}">
          ${p.icon}
          <div class="fmenu-opt-body">
            <div class="fmenu-opt-title">${esc(p.title)}</div>
            <div class="fmenu-opt-desc">${esc(p.desc)}</div>
          </div>
          ${isAct ? checkSvg : ''}
        </button>`;
      }).join('');
    el.querySelectorAll('[data-perm]').forEach((btn) => {
      btn.onclick = async () => {
        const chosen = PERMISSION_PRESETS.find((x) => x.key === btn.dataset.perm);
        closeMenus({ restoreFocus: true });
        if (chosen) {
          await callTool('app_codex_set_config', {
            sandbox: chosen.sandbox,
            approvalPolicy: chosen.approvalPolicy,
            approvalsReviewer: chosen.approvalsReviewer,
          });
        }
      };
    });
    return;
  }

  if (activeFloatMenu === 'model') {
    const efforts = uiState.supportedEfforts?.length ? uiState.supportedEfforts : ['low', 'medium', 'high', 'xhigh'];
    const modelObj = (uiState.models || []).find((m) => m.id === uiState.model);
    const modelLabel = modelObj?.displayName || uiState.model || 'GPT-6.1 Sol';
    const isFast = uiState.serviceTier === 'fast';

    if (modelPickerView === 'models') {
      const modelRows = (uiState.models || []).map((m) => {
        const isAct = m.id === uiState.model;
        return `<button class="fmenu-opt ${isAct ? 'active' : ''}" role="menuitemradio" aria-checked="${isAct ? 'true' : 'false'}" data-mdl="${esc(m.id)}">
          <div class="fmenu-opt-body">
            <div class="fmenu-opt-title">${esc(m.displayName || m.id)}</div>
            <div class="fmenu-opt-desc">${esc(m.description || m.id)}</div>
          </div>
          ${isAct ? checkSvg : ''}
        </button>`;
      }).join('');
      el.innerHTML = `
        <div class="model-list-head">
          <button id="backSliderBtn" class="back-btn" title="返回推理强度" aria-label="返回推理强度">
            <svg viewBox="0 0 24 24"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>
          </button>
          <span style="font-size:13px;font-weight:500;">选择模型</span>
        </div>
        <div class="model-list-scroll">${modelRows}</div>
      `;
      $('backSliderBtn').onclick = (e) => {
        e.stopPropagation();
        modelPickerView = 'slider';
        renderFloatMenu();
        requestAnimationFrame(() => $('powerSliderRoot')?.focus?.());
      };
      el.querySelectorAll('[data-mdl]').forEach((btn) => {
        btn.onclick = async (e) => {
          e.stopPropagation();
          const chosenId = btn.dataset.mdl;
          const m = (uiState.models || []).find((x) => x.id === chosenId);
          const nextEffort = m?.supportedEfforts?.includes(uiState.effort)
            ? uiState.effort
            : (m?.defaultEffort || 'medium');
          modelPickerView = 'slider';
          await callTool('app_codex_set_model', { model: chosenId, effort: nextEffort });
        };
      });
      return;
    }

    const activeEffort = sliderPreviewEffort || uiState.effort || 'medium';
    const idx = Math.max(0, efforts.indexOf(activeEffort));
    const maxIdx = Math.max(1, efforts.length - 1);
    const ratio = idx / maxIdx;
    const thumbLeftExpr = `calc(13px + ${ratio} * (100% - 26px))`;
    const activeEffortText = EFFORT_LABELS[activeEffort] || activeEffort;

    const ticksHtml = efforts.map((e, i) => {
      const r = i / maxIdx;
      const leftExpr = `calc(13px + ${r} * (100% - 26px))`;
      const covered = i <= idx ? 'covered' : '';
      return `<span class="power-tick ${covered}" data-tick-idx="${i}" data-tick-effort="${esc(e)}" style="left:${leftExpr}" title="${esc(EFFORT_LABELS[e] || e)}"></span>`;
    }).join('');

    el.innerHTML = `
      <div class="power-top-row">
        <button id="fastModeBtn" class="power-top-btn ${isFast ? 'fast-on' : ''}" title="${isFast ? '快速模式已开启 (Fast)' : '开启快速模式 (Fast)'}" aria-pressed="${isFast ? 'true' : 'false'}">
          <svg viewBox="0 0 24 24"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/></svg>
        </button>
        <button id="switchToModelsBtn" class="power-center-btn" title="切换模型">
          <span id="powerEffortText" class="power-effort-label ${isFast ? 'fast' : ''}">${esc(activeEffortText)}${isFast ? ' · Fast' : ''}</span>
          <span class="power-model-label">${esc(modelLabel)} <svg style="width:12px;height:12px;stroke:currentColor;fill:none;stroke-width:2;" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg></span>
        </button>
        <button id="resetPowerBtn" class="power-top-btn" title="恢复默认设置" aria-label="恢复默认设置">
          <svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
        </button>
      </div>
      <div class="power-slider-wrap">
        <div id="powerSliderRoot" class="power-slider-root" role="slider" aria-label="推理强度" aria-valuemin="0" aria-valuemax="${maxIdx}" aria-valuenow="${idx}" aria-valuetext="${esc(activeEffortText)}" tabindex="0">
          <div class="power-slider-track">
            <div id="powerSliderRange" class="power-slider-range ${isFast ? 'fast' : ''}" style="width:${thumbLeftExpr}"></div>
            <div class="power-tick-rail">${ticksHtml}</div>
          </div>
          <div class="power-thumb-rail">
            <div id="powerThumbPos" class="power-thumb-pos" style="left:${thumbLeftExpr}">
              <span class="power-thumb"></span>
            </div>
          </div>
        </div>
      </div>
    `;

    $('fastModeBtn').onclick = async (e) => {
      e.stopPropagation();
      await callTool('app_codex_set_config', { serviceTier: isFast ? 'default' : 'fast' });
    };

    $('switchToModelsBtn').onclick = (e) => {
      e.stopPropagation();
      modelPickerView = 'models';
      renderFloatMenu();
    };

    $('resetPowerBtn').onclick = async (e) => {
      e.stopPropagation();
      sliderPreviewEffort = '';
      await callTool('app_codex_set_config', { serviceTier: 'default' });
      await callTool('app_codex_set_model', { model: 'gpt-6.1-sol', effort: 'medium' });
    };

    const sliderRoot = $('powerSliderRoot');
    const sliderRange = $('powerSliderRange');
    const thumbPos = $('powerThumbPos');
    const effortTextEl = $('powerEffortText');

    const updateVisualByIdx = (nextIdx) => {
      const clamped = Math.max(0, Math.min(maxIdx, nextIdx));
      const r = clamped / maxIdx;
      const leftExpr = `calc(13px + ${r} * (100% - 26px))`;
      sliderRange.style.width = leftExpr;
      thumbPos.style.left = leftExpr;
      const lbl = EFFORT_LABELS[efforts[clamped]] || efforts[clamped];
      effortTextEl.textContent = `${lbl}${isFast ? ' · Fast' : ''}`;
      sliderRoot.setAttribute('aria-valuenow', String(clamped));
      sliderRoot.setAttribute('aria-valuetext', lbl);
      sliderRoot.querySelectorAll('.power-tick').forEach((t, ti) => {
        t.classList.toggle('covered', ti <= clamped);
      });
      return efforts[clamped];
    };

    const idxFromClientX = (clientX) => {
      const rect = sliderRoot.getBoundingClientRect();
      const usableW = Math.max(1, rect.width - 26);
      const rel = Math.max(0, Math.min(1, (clientX - rect.left - 13) / usableW));
      return Math.round(rel * maxIdx);
    };

    sliderRoot.addEventListener('keydown', async (e) => {
      const curIdx = Math.max(0, efforts.indexOf(sliderPreviewEffort || uiState.effort || 'medium'));
      let nextIdx = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nextIdx = Math.min(maxIdx, curIdx + 1);
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nextIdx = Math.max(0, curIdx - 1);
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = maxIdx;
      if (nextIdx === null) return;
      e.preventDefault();
      e.stopPropagation();
      const chosen = updateVisualByIdx(nextIdx);
      if (chosen && chosen !== uiState.effort) {
        await callTool('app_codex_set_model', { effort: chosen });
      }
    });

    sliderRoot.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      sliderRoot.classList.add('dragging');
      sliderRoot.setPointerCapture?.(e.pointerId);
      let latestEffort = updateVisualByIdx(idxFromClientX(e.clientX));
      sliderPreviewEffort = latestEffort;

      const onMove = (mv) => {
        latestEffort = updateVisualByIdx(idxFromClientX(mv.clientX));
        sliderPreviewEffort = latestEffort;
      };
      const onUp = async () => {
        sliderRoot.classList.remove('dragging');
        sliderRoot.removeEventListener('pointermove', onMove);
        sliderRoot.removeEventListener('pointerup', onUp);
        sliderRoot.removeEventListener('pointercancel', onUp);
        const commit = sliderPreviewEffort || latestEffort;
        sliderPreviewEffort = '';
        if (commit && commit !== uiState.effort) {
          await callTool('app_codex_set_model', { effort: commit });
        }
      };
      sliderRoot.addEventListener('pointermove', onMove);
      sliderRoot.addEventListener('pointerup', onUp);
      sliderRoot.addEventListener('pointercancel', onUp);
    });
    return;
  }

  if (activeFloatMenu === 'plus') {
    el.innerHTML = `
      <button class="fmenu-opt" role="menuitem" data-plus="image"><div class="fmenu-opt-body"><div class="fmenu-opt-title">添加图片</div><div class="fmenu-opt-desc">选择 PNG / JPEG / WebP（最多 4 张）</div></div></button>
      <button class="fmenu-opt" role="menuitem" data-plus="file"><div class="fmenu-opt-body"><div class="fmenu-opt-title">@ 引用工作区文件</div><div class="fmenu-opt-desc">插入当前项目文件路径</div></div></button>
      <button class="fmenu-opt" role="menuitem" data-plus="review"><div class="fmenu-opt-body"><div class="fmenu-opt-title">审查未提交改动</div><div class="fmenu-opt-desc">运行 Codex inline code review</div></div></button>
      <button class="fmenu-opt" role="menuitem" data-plus="compact"><div class="fmenu-opt-body"><div class="fmenu-opt-title">压缩上下文</div><div class="fmenu-opt-desc">释放较早轮次上下文</div></div></button>
    `;
    el.querySelectorAll('[data-plus]').forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.dataset.plus;
        closeMenus({ restoreFocus: act !== 'file' && act !== 'image' });
        if (act === 'image') {
          $('imageFileInput')?.click();
        } else if (act === 'file') {
          const input = $('promptInput');
          input.value = (input.value ? `${input.value} @` : '@');
          input.focus();
          checkAutocomplete();
        } else if (act === 'review') {
          await callTool('app_codex_review', {});
        } else if (act === 'compact') {
          await callTool('app_codex_compact', {});
        }
      };
    });
  }
}

function toggleTopMenu(kind, triggerEl = null) {
  activeFloatMenu = null;
  if (activeTopMenu === kind) {
    closeMenus({ restoreFocus: false });
    return;
  }
  lastMenuTriggerEl = triggerEl || document.activeElement;
  activeTopMenu = kind;
  if (kind === 'settings') {
    callTool('app_codex_state', { refreshAccount: true }, { silent: true, fromPoll: true }).catch(() => {});
  }
  if (kind === 'history') {
    historyQuery = '';
    callTool('app_codex_state', { refreshThreads: true }, { silent: true, fromPoll: true }).catch(() => {});
  }
  renderFloatMenu();
  renderTopMenu();
  syncMenuAriaExpanded();
  requestAnimationFrame(() => fitMenuToViewport($('topMenuHost')));
}

function renderHistoryRowsInto(scrollEl) {
  if (!scrollEl) return;
  const q = historyQuery.trim().toLowerCase();
  const all = dedupThreadsById(uiState.threads || []);
  const scopeNoteEl = $('historyScopeNote');
  if (scopeNoteEl) {
    if (q && uiState.threadsHasMore) {
      scopeNoteEl.classList.remove('hidden');
      scopeNoteEl.innerHTML = `<span>仅搜索已加载的 ${all.length} 条会话</span><button type="button" class="btn-sm" id="scopeLoadMoreBtn">加载更多</button>`;
      $('scopeLoadMoreBtn').onclick = (e) => {
        e.stopPropagation();
        loadMoreThreads();
      };
    } else {
      scopeNoteEl.classList.add('hidden');
      scopeNoteEl.innerHTML = '';
    }
  }

  const titleCounts = new Map();
  for (const t of all) {
    const lbl = t.name || t.preview || '(无标题)';
    titleCounts.set(lbl, (titleCounts.get(lbl) || 0) + 1);
  }
  const filtered = q
    ? all.filter((t) => `${t.name || ''} ${t.preview || ''} ${t.cwd || ''}`.toLowerCase().includes(q))
    : all;

  if (!filtered.length) {
    scrollEl.innerHTML = `<div class="history-empty">${q ? '在已加载会话中未找到匹配项' : '暂无聊天'}</div>` +
      (uiState.threadsHasMore
        ? `<div class="history-load-more-wrap"><button id="loadMoreThreadsBtn" class="load-older-btn" ${loadingMoreThreads ? 'disabled' : ''}>${loadingMoreThreads ? '正在加载更多历史...' : '加载更多历史'}</button></div>`
        : '');
  } else {
    const archiveIcon = '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>';
    scrollEl.innerHTML = filtered.map((t) => {
      const label = t.name || t.preview || '(无标题)';
      const dirName = shortDirName(t.cwd);
      const mustShowDir = Boolean(dirName && (titleCounts.get(label) > 1 || q));
      const isLoading = loadingThreadId === t.id;
      const isActive = t.id === uiState.threadId;
      return `
      <div class="history-row ${isActive ? 'active' : ''} ${isLoading ? 'loading' : ''}" tabindex="0" role="menuitem" data-thread="${esc(t.id)}" title="${esc(t.cwd ? `${label}\n${t.cwd}` : label)}">
        <div class="task-row-main">
          <span class="task-row-title">${esc(label)}</span>
          ${(mustShowDir || dirName) ? `<div class="task-row-sub">${dirName ? `<span class="task-dir-tag">${esc(dirName)}</span>` : ''}</div>` : ''}
        </div>
        <span class="task-row-trail">
          <span class="task-row-time">${esc(isLoading ? '加载中...' : formatRelativeTime(t.updatedAt))}</span>
          <button type="button" class="task-row-archive" data-archive="${esc(t.id)}" title="归档" aria-label="归档">${archiveIcon}</button>
        </span>
      </div>`;
    }).join('') + (uiState.threadsHasMore
      ? `<div class="history-load-more-wrap"><button id="loadMoreThreadsBtn" class="load-older-btn" ${loadingMoreThreads ? 'disabled' : ''}>${loadingMoreThreads ? '正在加载更多历史...' : '加载更多历史'}</button></div>`
      : '');
  }

  scrollEl.querySelectorAll('.history-row').forEach((row) => {
    row.onclick = () => selectThread(row.dataset.thread);
    row.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectThread(row.dataset.thread);
      }
    };
  });
  scrollEl.querySelectorAll('[data-archive]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      archiveThread(btn.dataset.archive);
    };
  });
  const loadMoreBtn = $('loadMoreThreadsBtn');
  if (loadMoreBtn) {
    loadMoreBtn.onclick = (e) => {
      e.stopPropagation();
      loadMoreThreads();
    };
  }
}

function renderAccountSettingsHtml() {
    const acctText = uiState.account?.email || '本地 Codex';
    const planText = uiState.account?.planType || '未知方案';
    const sub = uiState.subscription;
    let subBadge = planText;
    let subDetailHtml = '';
    if (sub?.activeUntil && Number.isFinite(Date.parse(sub.activeUntil))) {
      const untilDate = new Date(sub.activeUntil);
      subDetailHtml = `<div class="sub-detail-row"><span>本地登录凭据记录的订阅截止时间</span><span>${esc(untilDate.toLocaleString('zh-CN'))}</span></div>
        <div class="sub-detail-row"><span>此缓存不代表实时到期或续费状态</span><span>${esc(sub.lastChecked ? `检查于 ${new Date(sub.lastChecked).toLocaleString('zh-CN')}` : '检查时间未知')}</span></div>`;
    }
    const buckets = Object.entries(uiState.rateLimitsByLimitId || {});
    if (!buckets.length && uiState.rateLimits) buckets.push([uiState.rateLimits.limitId || 'codex', uiState.rateLimits]);
    const resetCnt = uiState.resetCreditsCount ?? 0;
    const quotaHtml = `<div class="quota-bars">${buckets.map(([id, snapshot]) => `
      <div class="sub-detail-row"><span>${esc(snapshot.limitName || id)}</span><span>${esc(snapshot.normalModelSlug || '')}</span></div>
      ${quotaWindows(snapshot).map(w => `<div class="quota-item"><div class="quota-item-row"><span>${esc(w.label)}</span><span>已用 ${w.used}% · 剩余 ${w.remaining}%</span></div><div class="quota-track"><div class="quota-fill" style="width:${w.used}%"></div></div><div class="sub-detail-row">${esc(w.resetLabel)}</div></div>`).join('')}
    `).join('')}
      ${!buckets.length ? '<div class="sub-detail-row">额度数据不可用</div>' : ''}
      ${resetCnt > 0 ? `<div class="sub-detail-row"><span>可用额度重置</span><span>${esc(resetCnt)} 次</span></div>` : ''}
      <div class="sub-detail-row">${esc(uiState.accountUpdatedAt ? `额度读取于 ${new Date(uiState.accountUpdatedAt).toLocaleString('zh-CN')}` : '尚无成功的额度读取')}</div>
      ${uiState.accountRefreshError ? `<div class="sub-detail-row">刷新失败，缓存可能已过时：${esc(uiState.accountRefreshError)}</div>` : ''}
    </div>`;

    return `<div class="acct-row">
      <span class="acct-email" title="${esc(acctText)}">${esc(acctText)}</span>
      <span class="plan-badge">${esc(subBadge)}</span>
    </div>${subDetailHtml}${quotaHtml}`;
}

function renderTopMenu() {
  const host = $('topMenuHost');
  if (!activeTopMenu) {
    host.classList.add('hidden');
    host.classList.remove('compact-menu', 'settings-menu');
    host.innerHTML = '';
    return;
  }
  host.classList.remove('hidden');
  host.classList.toggle('compact-menu', activeTopMenu === 'more');
  host.classList.toggle('settings-menu', activeTopMenu === 'settings');

  if (activeTopMenu === 'history') {
    host.innerHTML = `
      <div class="history-search-wrap">
        <input id="recentTasksSearch" class="history-search-input" type="text" value="${esc(historyQuery)}" placeholder="搜索已加载会话..." autocomplete="off" />
        <button id="historyClearBtn" class="history-clear-btn ${historyQuery ? '' : 'hidden'}" title="清空搜索" aria-label="清空搜索">✕</button>
      </div>
      <div id="historyScopeNote" class="history-scope-note hidden"></div>
      <div class="menu-divider"></div>
      <div id="historyScroll" class="history-scroll" role="menu"></div>
    `;
    const searchEl = $('recentTasksSearch');
    const clearBtn = $('historyClearBtn');
    const scrollEl = $('historyScroll');
    renderHistoryRowsInto(scrollEl);

    searchEl.oninput = () => {
      historyQuery = searchEl.value;
      clearBtn.classList.toggle('hidden', !historyQuery);
      renderHistoryRowsInto(scrollEl);
    };
    clearBtn.onclick = (e) => {
      e.stopPropagation();
      historyQuery = '';
      searchEl.value = '';
      clearBtn.classList.add('hidden');
      renderHistoryRowsInto(scrollEl);
      searchEl.focus();
    };
    setTimeout(() => searchEl?.focus(), 0);
    return;
  }

  if (activeTopMenu === 'settings') {
    const rtInfo = uiState.runtimeInfo || {};
    const rtAvail = uiState.availableRuntimes || [];
    const rtLabelMap = {
      auto: '自动发现（优先 CLI > 客户端 > 扩展）',
      'npm-cli': 'npm CLI (@openai/codex)',
      'desktop-client': 'Codex 桌面客户端内置',
      'ide-extension': 'VS Code / 编辑器扩展内置',
      custom: '自定义可执行路径',
    };
    const rtOptions = ['auto', ...rtAvail.map((r) => r.source).filter((s) => s !== 'env-bin'), 'custom'];
    const uniqueRtOptions = Array.from(new Set(rtOptions));
    const currentRtSource = uiState.runtimeSource || 'auto';
    const diag = uiState.diagnostics || {};
    const diagSummary = [
      `运行时来源: ${rtInfo.source || '-'} (${rtInfo.version || '未知版本'})`,
      `实际路径: ${rtInfo.path || '-'}`,
      diag.duplicates
        ? `列表去重: 原始 ${diag.duplicates.rawCount} -> ${diag.duplicates.uniqueCount}` +
          (diag.duplicates.duplicateIds?.length ? ` | 重复ID: ${diag.duplicates.duplicateIds.join(', ')}` : '')
        : '',
      ...(diag.notes || []).map((n) => `[兼容] ${n.note}`),
      ...(diag.errors || []).slice(0, 5).map((e) => `[错误] ${e.method}${e.threadId ? `(${e.threadId.slice(0, 8)})` : ''}: ${e.message}`),
    ].filter(Boolean).join('\n');

    host.innerHTML = `
      <div class="settings-head">
        <span class="settings-head-title">设置</span>
        <button id="closeSettingsBtn" class="icon-btn" style="width:24px;height:24px;" title="关闭设置" aria-label="关闭设置">✕</button>
      </div>
      <div class="settings-tabs" role="tablist">
        <button id="settingsTabCommon" class="settings-tab ${settingsTab === 'common' ? 'active' : ''}" role="tab" aria-selected="${settingsTab === 'common' ? 'true' : 'false'}">常用</button>
        <button id="settingsTabAdvanced" class="settings-tab ${settingsTab === 'advanced' ? 'active' : ''}" role="tab" aria-selected="${settingsTab === 'advanced' ? 'true' : 'false'}">高级</button>
      </div>
      <div class="settings-card-body">
        <div id="settingsCommonPane" class="field-group ${settingsTab === 'common' ? '' : 'hidden'}" style="gap:12px;">
          <div id="settingsAccountState">${renderAccountSettingsHtml()}</div>
          <div class="field-group">
            <label for="cfgCwd">默认工作目录 (cwd)</label>
            <input id="cfgCwd" type="text" value="${esc(uiState.cwd || '')}" />
          </div>
          <button id="saveCommonCfgBtn" class="btn-sm primary" style="align-self:flex-start;">保存工作目录</button>
        </div>

        <div id="settingsAdvancedPane" class="field-group ${settingsTab === 'advanced' ? '' : 'hidden'}" style="gap:12px;">
          <div class="field-group">
            <label for="cfgRuntimeSource">Codex 运行时选择</label>
            <select id="cfgRuntimeSource">
              ${uniqueRtOptions.map((src) => `<option value="${esc(src)}" ${src === currentRtSource ? 'selected' : ''}>${esc(rtLabelMap[src] || src)}</option>`).join('')}
            </select>
          </div>
          <div id="customRtWrap" class="field-group ${currentRtSource === 'custom' ? '' : 'hidden'}">
            <label for="cfgCustomRt">自定义 Codex 路径 (codex.exe / codex.js)</label>
            <input id="cfgCustomRt" type="text" value="${esc(uiState.customRuntimePath || '')}" placeholder="输入 codex 可执行文件或 codex.js 路径" />
          </div>
          <div class="field-group">
            <label for="cfgResumeTimeout">恢复超时 (ms)</label>
            <input id="cfgResumeTimeout" type="number" min="3000" max="120000" step="1000" value="${esc(uiState.resumeTimeoutMs || 15000)}" />
          </div>
          <div class="runtime-meta-note">
            当前: ${esc(rtInfo.source || '-')} · ${esc(rtInfo.version || '-')} · ${esc(rtInfo.path || '-')}
          </div>
          <button id="saveAdvCfgBtn" class="btn-sm primary" style="align-self:flex-start;">应用运行时设置</button>
          <details class="diag-box">
            <summary>诊断信息 (${(diag.errors || []).length} 条错误)</summary>
            <pre class="diag-pre">${esc(diagSummary || '暂无异常')}</pre>
          </details>
        </div>
      </div>
    `;

    $('closeSettingsBtn').onclick = () => closeMenus({ restoreFocus: true });
    $('settingsTabCommon').onclick = (e) => {
      e.stopPropagation();
      settingsTab = 'common';
      renderTopMenu();
    };
    $('settingsTabAdvanced').onclick = (e) => {
      e.stopPropagation();
      settingsTab = 'advanced';
      renderTopMenu();
    };
    $('cfgRuntimeSource').onchange = () => {
      $('customRtWrap').classList.toggle('hidden', $('cfgRuntimeSource').value !== 'custom');
    };
    $('saveCommonCfgBtn').onclick = async () => {
      const patch = { cwd: $('cfgCwd').value.trim() };
      closeMenus({ restoreFocus: false });
      await callTool('app_codex_set_config', patch).then(() => showStatusFeedback('已保存工作目录')).catch(() => {});
    };
    $('saveAdvCfgBtn').onclick = async () => {
      const patch = {
        runtimeSource: $('cfgRuntimeSource').value,
        customRuntimePath: $('cfgCustomRt').value.trim(),
        resumeTimeoutMs: Number($('cfgResumeTimeout').value) || 15000,
      };
      closeMenus({ restoreFocus: false });
      await callTool('app_codex_set_config', patch).then(() => showStatusFeedback('已更新运行时设置')).catch(() => {});
    };
    requestAnimationFrame(() => $('settingsTabCommon')?.focus?.());
    return;
  }

  if (activeTopMenu === 'more') {
    host.innerHTML = `
      <button class="fmenu-opt" role="menuitem" data-more="settings"><div class="fmenu-opt-body"><div class="fmenu-opt-title">设置</div><div class="fmenu-opt-desc">账户、额度、工作目录与运行时</div></div></button>
      <div class="menu-divider"></div>
      <button class="fmenu-opt" role="menuitem" data-more="review"><div class="fmenu-opt-body"><div class="fmenu-opt-title">审查未提交改动</div></div></button>
      <button class="fmenu-opt" role="menuitem" data-more="compact"><div class="fmenu-opt-body"><div class="fmenu-opt-title">压缩上下文</div></div></button>
      ${uiState.threadId ? '<button class="fmenu-opt" role="menuitem" data-more="archive"><div class="fmenu-opt-body"><div class="fmenu-opt-title">归档聊天</div></div></button>' : ''}
      <button class="fmenu-opt" role="menuitem" data-more="new"><div class="fmenu-opt-body"><div class="fmenu-opt-title">新聊天</div></div></button>
    `;
    host.querySelectorAll('[data-more]').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const act = btn.dataset.more;
        if (act === 'settings') {
          activeTopMenu = 'settings';
          renderTopMenu();
          syncMenuAriaExpanded();
          requestAnimationFrame(() => fitMenuToViewport(host));
          return;
        }
        closeMenus({ restoreFocus: true });
        if (act === 'review') await callTool('app_codex_review', {}).catch(() => {});
        else if (act === 'compact') await callTool('app_codex_compact', {}).catch(() => {});
        else if (act === 'archive' && uiState.threadId) await archiveThread(uiState.threadId);
        else if (act === 'new') {
          switchRequestSeq += 1;
          localSubmitting = false;
          loadingThreadId = '';
          await callTool('app_codex_new_thread', {}).catch(() => {});
        }
      };
    });
    requestAnimationFrame(() => host.querySelector('[data-more]')?.focus?.());
  }
}

function hideAc() {
  acItems = [];
  acMode = '';
  $('autocompleteMenu').classList.add('hidden');
}

function renderAc() {
  const menu = $('autocompleteMenu');
  if (!acItems.length) {
    menu.classList.add('hidden');
    return;
  }
  menu.classList.remove('hidden');
  menu.innerHTML = acItems.map((item, i) => `
    <button class="ac-item ${i === acIndex ? 'selected' : ''}" role="option" aria-selected="${i === acIndex ? 'true' : 'false'}" data-i="${i}">
      <span>${esc(item.label)}</span>
      <span class="ac-desc">${esc(item.desc || '')}</span>
    </button>
  `).join('');
  menu.querySelectorAll('.ac-item').forEach((btn) => {
    btn.onclick = () => selectAc(Number(btn.dataset.i));
  });
}

async function handleSlashAction(action) {
  hideAc();
  if (action === 'new') {
    switchRequestSeq += 1;
    localSubmitting = false;
    loadingThreadId = '';
    await callTool('app_codex_new_thread', {});
  }
  else if (action === 'compact') await callTool('app_codex_compact', {});
  else if (action === 'review') await callTool('app_codex_review', {});
  else if (action === 'sessions') toggleTopMenu('history', $('sessionsBtn'));
  else if (action === 'settings') toggleTopMenu('settings', $('moreBtn'));
}

function selectAc(idx) {
  const item = acItems[idx];
  if (!item) return;
  const input = $('promptInput');
  if (acMode === 'slash') {
    input.value = '';
    autoResize();
    handleSlashAction(item.action);
  } else if (acMode === 'file') {
    input.value = input.value.replace(/@[^\s]*$/, `@${item.label} `);
    hideAc();
    input.focus();
  }
}

async function checkAutocomplete() {
  const val = $('promptInput').value;
  if (val.startsWith('/') && !val.includes(' ')) {
    const q = val.slice(1).toLowerCase();
    acItems = SLASH_COMMANDS.filter((c) => c.label.slice(1).includes(q));
    acMode = 'slash';
    acIndex = 0;
    renderAc();
    return;
  }
  const atMatch = val.match(/@([^\s]*)$/);
  if (atMatch) {
    acMode = 'file';
    try {
      const sc = await callTool('app_codex_list_files', { query: atMatch[1] || '' }, { silent: true, manualApply: true });
      acItems = (sc?.files || []).slice(0, 12).map((f) => ({ label: f, desc: 'file' }));
      acIndex = 0;
      renderAc();
    } catch {
      hideAc();
    }
    return;
  }
  hideAc();
}

async function submitPrompt() {
  const input = $('promptInput');
  const raw = input.value.trim();
  const attStatus = attachmentController.getStatusSummary();
  if (attStatus.hasProcessing) {
    uiErrorBanner = '图片正在处理中，请稍候后再发送。';
    renderBannerBar();
    return;
  }
  if (attStatus.hasError) {
    uiErrorBanner = '存在处理失败的图片附件，请先移除后再发送。';
    renderBannerBar();
    return;
  }
  if (!raw && attStatus.readyIds.length === 0) return;
  if (localSubmitting || uiState.live?.isSubmitting || uiState.live?.confirmingSend || uiState.live?.sendUncertain) {
    return;
  }

  if (raw.startsWith('/') && attStatus.readyIds.length === 0) {
    const cmd = SLASH_COMMANDS.find((c) => c.label === raw.toLowerCase());
    if (cmd) {
      input.value = '';
      autoResize();
      await handleSlashAction(cmd.action);
      return;
    }
  }

  const mode = uiState.live?.isStreaming ? 'steer' : 'send';
  if (mode === 'steer' && attStatus.readyIds.length > 0) {
    uiErrorBanner = '正在生成回答，暂不支持在引导中附带图片，请等待当前任务完成后再发送。';
    renderBannerBar();
    return;
  }

  const submitSeq = switchRequestSeq;
  const snapshotText = raw;
  const attSnap = attachmentController.snapshotAndClear();
  const attachmentIds = attStatus.readyIds;

  input.value = '';
  autoResize();
  updateSendReady();
  hideAc();

  localSubmitting = true;
  renderAll();
  try {
    const sc = await callTool(
      'app_codex_send',
      { message: raw, attachmentIds, mode },
      { manualApply: true },
    );
    if (submitSeq !== switchRequestSeq) {
      attachmentController.releaseSnapshot(attSnap);
      localSubmitting = false;
      renderAll();
      return;
    }
    localSubmitting = false;
    attachmentController.releaseSnapshot(attSnap);
    if (sc && !sc.stale && sc.backend === 'codex-app-server') {
      applyFullState(sc, { keepDraftOnNewThread: true });
    } else {
      renderAll();
    }
  } catch {
    if (submitSeq !== switchRequestSeq) {
      attachmentController.releaseSnapshot(attSnap);
      localSubmitting = false;
      renderAll();
      return;
    }
    localSubmitting = false;
    try {
      const synced = await callTool('app_codex_state', {}, { manualApply: true, silent: true });
      if (submitSeq === switchRequestSeq && synced && synced.backend === 'codex-app-server') {
        applyFullState(synced);
      }
    } catch {
      // keep existing error banner
    }
    if (submitSeq === switchRequestSeq) {
      if (uiState.live?.isStreaming) {
        attachmentController.releaseSnapshot(attSnap);
      } else {
        if (!input.value && snapshotText && !uiState.live?.sendUncertain) {
          input.value = snapshotText;
          autoResize();
        }
        attachmentController.restoreSnapshot(attSnap);
        updateSendReady();
      }
    }
    renderAll();
  }
}

function cycleEffort() {
  const list = uiState.supportedEfforts || ['low', 'medium', 'high', 'xhigh'];
  const idx = list.indexOf(uiState.effort);
  const next = list[(idx + 1) % list.length];
  callTool('app_codex_set_model', { effort: next }).catch(() => {});
}

function handleMenuKeyboardNav(e, containerEl) {
  if (!containerEl || containerEl.classList.contains('hidden')) return false;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return false;
  if (document.activeElement?.id === 'powerSliderRoot') return false;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && document.activeElement?.id !== 'recentTasksSearch') {
    return false;
  }

  const items = Array.from(
    containerEl.querySelectorAll('button:not([disabled]):not(.hidden), .history-row[tabindex="0"], [role="slider"]'),
  ).filter((el) => el.offsetParent !== null);
  if (!items.length) return false;

  const curIdx = items.indexOf(document.activeElement);
  let nextIdx = 0;
  if (e.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0;
  else if (e.key === 'ArrowUp') nextIdx = curIdx >= 0 ? (curIdx - 1 + items.length) % items.length : items.length - 1;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = items.length - 1;

  e.preventDefault();
  items[nextIdx].focus();
  return true;
}

function isEventInside(e, el) {
  if (!el) return false;
  if (typeof e?.composedPath === 'function') {
    return e.composedPath().includes(el);
  }
  return Boolean(e?.target && el.contains(e.target));
}

function bindEvents() {
  $('sessionsBtn').onclick = (e) => { e.stopPropagation(); toggleTopMenu('history', $('sessionsBtn')); };
  $('newBtn').onclick = () => {
    switchRequestSeq += 1;
    localSubmitting = false;
    loadingThreadId = '';
    closeMenus({ restoreFocus: false });
    callTool('app_codex_new_thread', {}).catch(() => {});
  };
  $('moreBtn').onclick = (e) => { e.stopPropagation(); toggleTopMenu('more', $('moreBtn')); };
  $('plusBtn').onclick = (e) => { e.stopPropagation(); toggleFloatMenu('plus', $('plusBtn')); };
  $('permBtn').onclick = (e) => { e.stopPropagation(); toggleFloatMenu('perm', $('permBtn')); };
  $('modelEffortBtn').onclick = (e) => { e.stopPropagation(); toggleFloatMenu('model', $('modelEffortBtn')); };
  $('stopBtn').onclick = () => callTool('app_codex_abort', {}).catch(() => {});
  $('sendBtn').onclick = () => submitPrompt();
  $('scrollBottomBtn').onclick = () => {
    const area = $('chatArea');
    area.scrollTo({ top: area.scrollHeight, behavior: 'smooth' });
  };
  $('chatArea').addEventListener('scroll', () => {
    updateScrollBottomBtn();
    linkController.hideCard();
  });

  linkController.attach($('messages'));
  $('messages').setAttribute('role', 'region');
  $('messages').setAttribute('aria-label', '对话消息');

  document.addEventListener('click', (e) => {
    if (activeFloatMenu && !isEventInside(e, $('floatingMenu'))) {
      closeMenus({ restoreFocus: false });
    }
    if (activeTopMenu && !isEventInside(e, $('topMenuHost'))) {
      closeMenus({ restoreFocus: false });
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('manualCopyModal') && !$('manualCopyModal').classList.contains('hidden')) {
        e.preventDefault();
        closeManualCopyModal();
        return;
      }
      if (attachmentController.isLightboxOpen()) {
        e.preventDefault();
        attachmentController.closeLightbox();
        return;
      }
      if (linkController.isOpen()) {
        e.preventDefault();
        linkController.hideCard({ restoreFocus: true });
        return;
      }
      if (acItems.length) {
        hideAc();
        return;
      }
      if (activeFloatMenu || activeTopMenu) {
        e.preventDefault();
        closeMenus({ restoreFocus: true });
        return;
      }
    }
    if (activeFloatMenu && handleMenuKeyboardNav(e, $('floatingMenu'))) return;
    if (activeTopMenu && handleMenuKeyboardNav(e, $('topMenuHost'))) return;

    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'm') {
      e.preventDefault();
      cycleEffort();
    }
  });

  // Manual copy fallback controls
  $('manualCopyCloseBtn')?.addEventListener('click', closeManualCopyModal);
  $('manualCopyDismissBtn')?.addEventListener('click', closeManualCopyModal);
  $('manualCopySelectBtn')?.addEventListener('click', () => {
    const ta = $('manualCopyText');
    if (ta) {
      ta.focus();
      ta.select();
    }
  });
  $('manualCopyModal')?.addEventListener('click', (e) => {
    if (e.target === $('manualCopyModal')) closeManualCopyModal();
  });

  // Image input channel 1: Hidden file picker
  const fileInput = $('imageFileInput');
  if (fileInput) {
    fileInput.addEventListener('change', () => {
      if (fileInput.files?.length) attachmentController.addImageFiles(fileInput.files);
      fileInput.value = '';
    });
  }

  // Image lightbox dismiss
  $('lightboxCloseBtn')?.addEventListener('click', () => attachmentController.closeLightbox());
  $('imageLightbox')?.addEventListener('click', (e) => {
    if (e.target === $('imageLightbox') || e.target === $('lightboxStage')) {
      attachmentController.closeLightbox();
    }
  });

  // Image input channel 2: Paste (preserve text-only and mixed text+image paste)
  const input = $('promptInput');
  input.addEventListener('paste', (e) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const imgFiles = [];
    for (const item of Array.from(dt.items || [])) {
      if (item.kind === 'file' && String(item.type || '').startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (!imgFiles.length && dt.files?.length) {
      for (const f of Array.from(dt.files)) {
        if (String(f.type || '').startsWith('image/')) imgFiles.push(f);
      }
    }
    if (!imgFiles.length) return;

    const plainText = dt.getData('text/plain') || '';
    if (!plainText) {
      e.preventDefault();
    }
    attachmentController.addImageFiles(imgFiles);
  });

  // Image input channel 3: Drag & drop files (only intercept file drags, leave text selection drag alone)
  const composerBox = $('composerBox');
  const dropHint = $('dropHint');
  let dragDepth = 0;
  const hasFilePayload = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  if (composerBox) {
    composerBox.addEventListener('dragenter', (e) => {
      if (!hasFilePayload(e)) return;
      e.preventDefault();
      dragDepth += 1;
      composerBox.classList.add('drag-active');
      dropHint?.classList.remove('hidden');
    });
    composerBox.addEventListener('dragover', (e) => {
      if (!hasFilePayload(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    composerBox.addEventListener('dragleave', (e) => {
      if (!hasFilePayload(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        composerBox.classList.remove('drag-active');
        dropHint?.classList.add('hidden');
      }
    });
    composerBox.addEventListener('drop', (e) => {
      if (!hasFilePayload(e)) return;
      e.preventDefault();
      dragDepth = 0;
      composerBox.classList.remove('drag-active');
      dropHint?.classList.add('hidden');
      if (e.dataTransfer?.files?.length) {
        attachmentController.addImageFiles(e.dataTransfer.files);
      }
    });
  }

  input.addEventListener('input', () => {
    attachmentController.saveActiveDraft(attachmentController.getCurrentDraftKey());
    autoResize();
    updateSendReady();
    checkAutocomplete();
  });
  input.addEventListener('keydown', (e) => {
    if (acItems.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); acIndex = (acIndex + 1) % acItems.length; renderAc(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); acIndex = (acIndex - 1 + acItems.length) % acItems.length; renderAc(); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); selectAc(acIndex); return; }
      if (e.key === 'Escape') { hideAc(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitPrompt();
    }
  });

  window.addEventListener('resize', () => {
    fitMenuToViewport($('floatingMenu'));
    fitMenuToViewport($('topMenuHost'));
    linkController.hideCard();
  });
}

app.ontoolresult = (result) => {
  if (result?.structuredContent?.backend === 'codex-app-server') {
    applyFullState(result.structuredContent);
  }
};

bindEvents();

(async () => {
  const themeHandle = themeController.attach(app);
  try {
    await app.connect();
    themeHandle.applyInitialFromApp();
    $('appShell')?.classList.remove('app-booting');
    await callTool('app_codex_state', {});
  } catch (err) {
    $('appShell')?.classList.remove('app-booting');
    uiErrorBanner = `连接 Codex 失败: ${err?.message || err}`;
    renderAll();
  }
})();
