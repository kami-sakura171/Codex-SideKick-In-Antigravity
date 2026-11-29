import { App } from '@modelcontextprotocol/ext-apps';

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

let uiState = {
  cwd: '',
  model: 'gpt-6.1-sol',
  effort: 'medium',
  supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  sandbox: 'workspace-write',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
  serviceTier: 'default',
  threadId: '',
  threadName: '',
  account: null,
  rateLimits: null,
  tokenUsage: null,
  models: [],
  threads: [],
  messages: [],
  live: { isStreaming: false, startedAtMs: 0, thinking: '', text: '', toolExecutions: [], pendingApproval: null, lastError: '' },
};

let activeTopMenu = null; // 'history' | 'settings' | 'more' | null
let historyQuery = '';
let activeFloatMenu = null; // 'perm' | 'model' | 'plus' | null
let modelPickerView = 'slider'; // 'slider' | 'models'
let sliderPreviewEffort = '';
const expandedSteps = new Set();
const expandedEdits = new Set();
let acItems = [];
let acIndex = 0;
let acMode = '';
let pollTimer = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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

function formatDuration(ms) {
  if (!ms || ms < 0) return '';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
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

function renderInlineMd(line) {
  let out = esc(line);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return out;
}

function renderMarkdown(raw) {
  const src = String(raw || '');
  if (!src) return '';
  const blocks = src.split(/(```[\s\S]*?```)/g);
  return blocks
    .map((block) => {
      if (block.startsWith('```') && block.endsWith('```')) {
        const inner = block.slice(3, -3).replace(/^[a-zA-Z0-9_+-]+\n/, '');
        return `<pre><code>${esc(inner)}</code></pre>`;
      }
      const lines = block.split('\n');
      const parts = [];
      let listTag = '';
      for (const line of lines) {
        const ul = line.match(/^\s*[-*]\s+(.*)$/);
        const ol = line.match(/^\s*\d+\.\s+(.*)$/);
        if (ul || ol) {
          const nextTag = ul ? 'ul' : 'ol';
          if (listTag !== nextTag) {
            if (listTag) parts.push(`</${listTag}>`);
            parts.push(`<${nextTag}>`);
            listTag = nextTag;
          }
          parts.push(`<li>${renderInlineMd((ul || ol)[1])}</li>`);
        } else {
          if (listTag) {
            parts.push(`</${listTag}>`);
            listTag = '';
          }
          if (line.trim()) {
            parts.push(`<p>${renderInlineMd(line)}</p>`);
          }
        }
      }
      if (listTag) parts.push(`</${listTag}>`);
      return parts.join('');
    })
    .join('');
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  const sc = res?.structuredContent;
  if (sc && sc.backend === 'codex-app-server') {
    applyFullState(sc);
  } else if (sc && 'live' in sc) {
    uiState.live = sc.live;
    if (sc.rateLimits !== undefined) uiState.rateLimits = sc.rateLimits;
    if (sc.tokenUsage !== undefined) uiState.tokenUsage = sc.tokenUsage;
    renderAll();
  }
  return sc;
}

function applyFullState(sc) {
  if (!sc) return;
  uiState = { ...uiState, ...sc, live: sc.live || uiState.live };
  if (sc.prefillPrompt) {
    const input = $('promptInput');
    if (input && !input.value.trim()) {
      input.value = sc.prefillPrompt;
      autoResize();
    }
  }
  renderAll();
  ensurePolling();
}

function ensurePolling() {
  const needsPoll = Boolean(uiState.live?.isStreaming || uiState.live?.pendingApproval);
  if (needsPoll && !pollTimer) {
    pollTimer = setInterval(async () => {
      try {
        await callTool('app_codex_poll', {});
        if (!uiState.live?.isStreaming && !uiState.live?.pendingApproval) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      } catch {
        // ignore transient poll error
      }
    }, 350);
  } else if (!needsPoll && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function renderCmdCard(tool) {
  const openAttr = tool.status === 'running' ? ' open' : '';
  const exitText = typeof tool.exitCode === 'number' ? `exit ${tool.exitCode}` : tool.status;
  return `<details class="cmd-card"${openAttr}>
    <summary>
      <span class="cmd-name">${esc(tool.title || tool.toolName)}</span>
      <span class="cmd-status ${esc(tool.status)}">${esc(exitText)}</span>
    </summary>
    ${tool.output ? `<pre class="cmd-out">${esc(tool.output)}</pre>` : ''}
  </details>`;
}

function renderEditsCard(msgId, fileEdits) {
  if (!Array.isArray(fileEdits) || !fileEdits.length) return '';
  const totalAdd = fileEdits.reduce((s, f) => s + (f.added || 0), 0);
  const totalDel = fileEdits.reduce((s, f) => s + (f.removed || 0), 0);
  const isOpen = expandedEdits.has(msgId);
  const rowsHtml = fileEdits.map((f) => `
    <div class="edits-file-row">
      <span class="edits-file-name">${esc(f.path)}</span>
      <span class="edits-stats"><span class="stat-add">+${f.added || 0}</span> <span class="stat-del">-${f.removed || 0}</span></span>
    </div>
  `).join('');
  const diffHtml = isOpen
    ? `<div class="edits-diff-box">${esc(fileEdits.map((f) => `=== ${f.path} ===\n${f.diff || ''}`).join('\n\n'))}</div>`
    : '';
  return `<div class="edits-card" data-edits-id="${esc(msgId)}">
    <div class="edits-head">
      <div class="edits-head-left">
        <span class="edits-icon-box">±</span>
        <div class="edits-title-group">
          <span class="edits-title">已编辑 ${fileEdits.length} 个文件</span>
          <span class="edits-stats"><span class="stat-add">+${totalAdd}</span> <span class="stat-del">-${totalDel}</span></span>
        </div>
      </div>
      <button class="edits-view-btn" data-toggle-edits="${esc(msgId)}">${isOpen ? '收起变更' : '查看变更'}</button>
    </div>
    <div class="edits-files">${rowsHtml}</div>
    ${diffHtml}
  </div>`;
}

function renderAll() {
  const hasThread = Boolean(uiState.threadId || (uiState.messages && uiState.messages.length > 0) || uiState.live?.isStreaming);

  // Top bar
  const topLeft = $('topbarLeft');
  const moreBtn = $('moreBtn');
  if (hasThread) {
    moreBtn.classList.remove('hidden');
    topLeft.innerHTML = `
      <button id="backHomeBtn" class="back-btn" title="返回聊天首页">
        <svg viewBox="0 0 24 24"><path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/></svg>
      </button>
      <span class="topbar-thread-title">${esc(uiState.threadName || '新对话')}</span>
    `;
    $('backHomeBtn').onclick = () => callTool('app_codex_new_thread', {});
  } else {
    moreBtn.classList.add('hidden');
    topLeft.innerHTML = '<span class="topbar-title">聊天</span>';
  }

  // Banner errors
  const banner = $('bannerBar');
  const errMsg = uiState.initError || uiState.live?.lastError || '';
  if (errMsg) {
    banner.textContent = errMsg;
    banner.classList.remove('hidden');
  } else {
    banner.classList.add('hidden');
  }

  // Home view vs Conversation view
  $('homeView').classList.toggle('hidden', hasThread);
  $('messages').classList.toggle('hidden', !hasThread);
  $('modeRow').classList.toggle('hidden', !hasThread);
  $('promptInput').placeholder = hasThread ? '提出后续变更要求' : '随心问点什么...';

  if (!hasThread) {
    const recentEl = $('recentThreads');
    const recent = (uiState.threads || []).slice(0, 3);
    const total = (uiState.threads || []).length;
    const archiveIcon = '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>';
    recentEl.innerHTML = recent.map((t) => `
      <div class="task-row" data-thread="${esc(t.id)}">
        <span class="task-row-title">${esc(t.name || t.preview || '(无标题)')}</span>
        <span class="task-row-trail">
          <span class="task-row-time">${esc(formatRelativeTime(t.updatedAt))}</span>
          <button class="task-row-archive" data-archive="${esc(t.id)}" title="归档">${archiveIcon}</button>
        </span>
      </div>
    `).join('') + (total > 0 ? `<button id="viewAllThreadsBtn" class="view-all-btn">查看全部（${total} 个）</button>` : '');

    recentEl.querySelectorAll('.task-row').forEach((row) => {
      row.onclick = () => callTool('app_codex_switch_thread', { threadId: row.dataset.thread });
    });
    recentEl.querySelectorAll('[data-archive]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        callTool('app_codex_archive_thread', { threadId: btn.dataset.archive });
      };
    });
    const viewAll = $('viewAllThreadsBtn');
    if (viewAll) viewAll.onclick = (e) => { e.stopPropagation(); toggleTopMenu('history'); };
  }

  // Messages
  const msgEl = $('messages');
  const chunks = [];
  for (const m of uiState.messages || []) {
    if (m.role === 'user') {
      chunks.push(`<div class="msg-user-wrap"><div class="msg-user">${esc(m.text)}</div></div>`);
      continue;
    }
    const nonEditTools = (m.toolExecutions || []).filter((t) => t.toolName !== 'file_change');
    const hasSteps = Boolean(m.thinking || nonEditTools.length);
    const durLabel = formatDuration(m.durationMs);
    const stepText = durLabel ? `用时 ${durLabel}` : (hasSteps ? '思考与步骤' : '');
    const isStepOpen = expandedSteps.has(m.id);

    const stepHeaderHtml = stepText
      ? `<button class="duration-toggle ${isStepOpen ? 'open' : ''}" data-toggle-steps="${esc(m.id)}">
          <span>${esc(stepText)}</span>
          <svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>
        </button>`
      : '';
    const stepsPanelHtml = isStepOpen && hasSteps
      ? `<div class="steps-panel">
          ${m.thinking ? `<div class="thinking-text">${esc(m.thinking)}</div>` : ''}
          ${nonEditTools.map(renderCmdCard).join('')}
        </div>`
      : '';
    const textHtml = m.text ? `<div class="md-body">${renderMarkdown(m.text)}</div>` : '';
    const editsHtml = renderEditsCard(m.id, m.fileEdits);
    const errHtml = m.error ? `<div class="banner-bar" style="margin:0">${esc(m.error)}</div>` : '';

    chunks.push(`<div class="msg-assistant">
      ${stepHeaderHtml}
      ${stepsPanelHtml}
      ${textHtml}
      ${editsHtml}
      ${errHtml}
    </div>`);
  }

  if (uiState.live?.isStreaming) {
    const elapsed = uiState.live.startedAtMs ? formatDuration(Date.now() - uiState.live.startedAtMs) : '';
    const liveTools = (uiState.live.toolExecutions || []).filter((t) => t.toolName !== 'file_change');
    const liveStepsHtml = (uiState.live.thinking || liveTools.length)
      ? `<div class="steps-panel">
          ${uiState.live.thinking ? `<div class="thinking-text">${esc(uiState.live.thinking)}</div>` : ''}
          ${liveTools.map(renderCmdCard).join('')}
        </div>`
      : '';
    const liveTextHtml = uiState.live.text
      ? `<div class="md-body">${renderMarkdown(uiState.live.text)}</div>`
      : '';
    chunks.push(`<div class="msg-assistant">
      <div class="duration-toggle"><span class="streaming-dot"></span><span>思考与执行中 ${esc(elapsed)}</span></div>
      ${liveStepsHtml}
      ${liveTextHtml}
    </div>`);
  }

  const area = $('chatArea');
  const nearBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 90;
  msgEl.innerHTML = chunks.join('');
  msgEl.querySelectorAll('[data-toggle-steps]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.toggleSteps;
      if (expandedSteps.has(id)) expandedSteps.delete(id);
      else expandedSteps.add(id);
      renderAll();
    };
  });
  msgEl.querySelectorAll('[data-toggle-edits]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.toggleEdits;
      if (expandedEdits.has(id)) expandedEdits.delete(id);
      else expandedEdits.add(id);
      renderAll();
    };
  });
  if (nearBottom) {
    area.scrollTop = area.scrollHeight;
  }
  updateScrollBottomBtn();

  // Rate limits inline in mode row
  const rl = uiState.rateLimits;
  if (rl?.primary || rl?.secondary) {
    const p = rl.primary ? `5h ${rl.primary.usedPercent}%` : '';
    const s = rl.secondary ? `7d ${rl.secondary.usedPercent}%` : '';
    $('rateInline').textContent = [p, s].filter(Boolean).join(' · ');
  } else {
    $('rateInline').textContent = '';
  }

  // Pending approval bar
  renderApprovalBar();

  // Permission pill button
  const preset = getPermissionPreset();
  const permBtn = $('permBtn');
  permBtn.className = `perm-btn ${preset.amber ? '' : 'standard'}`;
  permBtn.innerHTML = `${preset.icon.replace('fmenu-opt-icon', 'perm-svg')}<span>${esc(preset.label)}</span>`;
  const svg = permBtn.querySelector('svg');
  if (svg) { svg.style.width = '13px'; svg.style.height = '13px'; }

  // Model + Effort combined button (e.g. "GPT-6.1 Sol 中")
  const modelObj = (uiState.models || []).find((m) => m.id === uiState.model);
  const modelLabel = modelObj?.displayName || uiState.model || 'GPT-6.1-Sol';
  const effortLabel = EFFORT_LABELS[uiState.effort] || uiState.effort || '中';
  const fastPrefix = uiState.serviceTier === 'fast' ? '⚡ ' : '';
  const meBtn = $('modelEffortBtn');
  meBtn.textContent = `${fastPrefix}${modelLabel} ${effortLabel}`;
  meBtn.classList.toggle('open', activeFloatMenu === 'model');

  // Streaming & send button state
  const streaming = Boolean(uiState.live?.isStreaming);
  $('stopBtn').classList.toggle('hidden', !streaming);
  $('sendBtn').title = streaming ? '引导当前任务 (Steer)' : '发送';
  updateSendReady();

  if (activeTopMenu) renderTopMenu();
  if (activeFloatMenu) renderFloatMenu();
}

function updateSendReady() {
  const input = $('promptInput');
  const sendBtn = $('sendBtn');
  if (input && sendBtn) {
    sendBtn.classList.toggle('ready', input.value.trim().length > 0);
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
        <input id="approvalInput" type="text" style="flex:1;padding:5px 8px;border-radius:7px;border:1px solid var(--border-strong);background:var(--surface);" placeholder="输入答复..." />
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

function toggleFloatMenu(kind) {
  activeTopMenu = null;
  if (activeFloatMenu === kind) {
    activeFloatMenu = null;
  } else {
    activeFloatMenu = kind;
    if (kind === 'model') {
      modelPickerView = 'slider';
      sliderPreviewEffort = '';
    }
  }
  renderTopMenu();
  renderFloatMenu();
  const meBtn = $('modelEffortBtn');
  if (meBtn) meBtn.classList.toggle('open', activeFloatMenu === 'model');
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
        return `<button class="fmenu-opt ${p.amber ? 'amber' : ''} ${isAct ? 'active' : ''}" data-perm="${p.key}">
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
        activeFloatMenu = null;
        renderFloatMenu();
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
        return `<button class="fmenu-opt ${isAct ? 'active' : ''}" data-mdl="${esc(m.id)}">
          <div class="fmenu-opt-body">
            <div class="fmenu-opt-title">${esc(m.displayName || m.id)}</div>
            <div class="fmenu-opt-desc">${esc(m.description || m.id)}</div>
          </div>
          ${isAct ? checkSvg : ''}
        </button>`;
      }).join('');
      el.innerHTML = `
        <div class="model-list-head">
          <button id="backSliderBtn" class="back-btn" title="返回推理强度">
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
    const thumbLeftExpr = `calc(14px + ${ratio} * (100% - 28px))`;
    const activeEffortText = EFFORT_LABELS[activeEffort] || activeEffort;

    const ticksHtml = efforts.map((e, i) => {
      const r = i / maxIdx;
      const leftExpr = `calc(14px + ${r} * (100% - 28px))`;
      const covered = i <= idx ? 'covered' : '';
      return `<span class="power-tick ${covered}" data-tick-idx="${i}" data-tick-effort="${esc(e)}" style="left:${leftExpr}" title="${esc(EFFORT_LABELS[e] || e)}"></span>`;
    }).join('');

    el.innerHTML = `
      <div class="power-top-row">
        <button id="fastModeBtn" class="power-top-btn ${isFast ? 'fast-on' : ''}" title="${isFast ? '快速模式已开启' : '开启快速模式 (Fast)'}">
          <svg viewBox="0 0 24 24"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/></svg>
        </button>
        <button id="switchToModelsBtn" class="power-center-btn" title="切换模型">
          <span id="powerEffortText" class="power-effort-label ${isFast ? 'fast' : ''}">${esc(activeEffortText)}</span>
          <span class="power-model-label">${esc(modelLabel)} <svg style="width:12px;height:12px;stroke:currentColor;fill:none;stroke-width:2;" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg></span>
        </button>
        <button id="resetPowerBtn" class="power-top-btn" title="恢复默认设置">
          <svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>
        </button>
      </div>
      <div class="power-slider-wrap">
        <div id="powerSliderRoot" class="power-slider-root" role="slider" aria-valuemin="0" aria-valuemax="${maxIdx}" aria-valuenow="${idx}" tabindex="0">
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
      const leftExpr = `calc(14px + ${r} * (100% - 28px))`;
      sliderRange.style.width = leftExpr;
      thumbPos.style.left = leftExpr;
      effortTextEl.textContent = EFFORT_LABELS[efforts[clamped]] || efforts[clamped];
      sliderRoot.querySelectorAll('.power-tick').forEach((t, ti) => {
        t.classList.toggle('covered', ti <= clamped);
      });
      return efforts[clamped];
    };

    const idxFromClientX = (clientX) => {
      const rect = sliderRoot.getBoundingClientRect();
      const usableW = Math.max(1, rect.width - 28);
      const rel = Math.max(0, Math.min(1, (clientX - rect.left - 14) / usableW));
      return Math.round(rel * maxIdx);
    };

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
      <button class="fmenu-opt" data-plus="file"><div class="fmenu-opt-body"><div class="fmenu-opt-title">@ 引用工作区文件</div><div class="fmenu-opt-desc">插入当前项目文件路径</div></div></button>
      <button class="fmenu-opt" data-plus="review"><div class="fmenu-opt-body"><div class="fmenu-opt-title">审查未提交改动</div><div class="fmenu-opt-desc">运行 Codex inline code review</div></div></button>
      <button class="fmenu-opt" data-plus="compact"><div class="fmenu-opt-body"><div class="fmenu-opt-title">压缩上下文</div><div class="fmenu-opt-desc">释放较早轮次上下文</div></div></button>
    `;
    el.querySelectorAll('[data-plus]').forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.dataset.plus;
        activeFloatMenu = null;
        renderFloatMenu();
        if (act === 'file') {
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
    return;
  }
}

function toggleTopMenu(kind) {
  activeFloatMenu = null;
  if (activeTopMenu === kind) {
    activeTopMenu = null;
  } else {
    activeTopMenu = kind;
    if (kind === 'history') historyQuery = '';
  }
  renderFloatMenu();
  renderTopMenu();
}

function renderHistoryRowsInto(scrollEl) {
  const q = historyQuery.trim().toLowerCase();
  const all = uiState.threads || [];
  const filtered = q
    ? all.filter((t) => `${t.name || ''} ${t.preview || ''}`.toLowerCase().includes(q))
    : all;

  if (!filtered.length) {
    scrollEl.innerHTML = `<div class="history-empty">${q ? '未找到聊天' : '暂无聊天'}</div>`;
    return;
  }

  const archiveIcon = '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>';
  scrollEl.innerHTML = filtered.map((t) => `
    <div class="history-row ${t.id === uiState.threadId ? 'active' : ''}" data-thread="${esc(t.id)}">
      <span class="task-row-title">${esc(t.name || t.preview || '(无标题)')}</span>
      <span class="task-row-trail">
        <span class="task-row-time">${esc(formatRelativeTime(t.updatedAt))}</span>
        <button class="task-row-archive" data-archive="${esc(t.id)}" title="归档">${archiveIcon}</button>
      </span>
    </div>
  `).join('');

  scrollEl.querySelectorAll('.history-row').forEach((row) => {
    row.onclick = async () => {
      activeTopMenu = null;
      renderTopMenu();
      await callTool('app_codex_switch_thread', { threadId: row.dataset.thread });
    };
  });
  scrollEl.querySelectorAll('[data-archive]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      await callTool('app_codex_archive_thread', { threadId: btn.dataset.archive });
    };
  });
}

function renderTopMenu() {
  const host = $('topMenuHost');
  if (!activeTopMenu) {
    host.classList.add('hidden');
    host.classList.remove('compact-menu');
    host.innerHTML = '';
    return;
  }
  host.classList.remove('hidden');
  host.classList.toggle('compact-menu', activeTopMenu === 'more');

  if (activeTopMenu === 'history') {
    host.innerHTML = `
      <div class="history-search-wrap">
        <input id="recentTasksSearch" class="history-search-input" type="text" value="${esc(historyQuery)}" placeholder="搜索最近聊天" autocomplete="off" />
        <button id="historyClearBtn" class="history-clear-btn ${historyQuery ? '' : 'hidden'}" title="清空搜索">✕</button>
      </div>
      <div class="menu-divider"></div>
      <div id="historyScroll" class="history-scroll"></div>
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
    const acctText = uiState.account?.email || '本地 Codex';
    const planText = uiState.account?.planType || uiState.subscription?.planType || 'plus';
    const sub = uiState.subscription;
    let subBadge = planText;
    let subDetailHtml = '';
    if (sub?.activeUntil) {
      const untilDate = new Date(sub.activeUntil);
      const msLeft = Math.max(0, untilDate.getTime() - Date.now());
      const days = Math.floor(msLeft / 86400000);
      const hrs = Math.floor((msLeft % 86400000) / 3600000);
      const remainLabel = msLeft <= 0 ? '已到期' : (days > 0 ? `剩 ${days} 天 ${hrs} 小时` : `剩 ${hrs} 小时`);
      subBadge = `${planText} · ${days > 0 ? `剩${days}天` : remainLabel}`;
      const dateFmt = untilDate.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
      subDetailHtml = `<div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-dim);">
        <span>订阅${msLeft <= 0 ? '已到期' : remainLabel}</span>
        <span>${esc(dateFmt)} 到期</span>
      </div>`;
    }
    const pUsed = uiState.rateLimits?.primary?.usedPercent ?? null;
    const sUsed = uiState.rateLimits?.secondary?.usedPercent ?? null;
    const resetCnt = uiState.resetCreditsCount ?? 0;
    const quotaHtml = (pUsed !== null || sUsed !== null || resetCnt > 0)
      ? `<div class="quota-bars">
          ${pUsed !== null ? `<div class="quota-item"><div style="display:flex;justify-content:space-between;"><span>5 小时窗口</span><span>${pUsed}%</span></div><div class="quota-track"><div class="quota-fill" style="width:${Math.min(100, pUsed)}%"></div></div></div>` : ''}
          ${sUsed !== null ? `<div class="quota-item"><div style="display:flex;justify-content:space-between;"><span>7 天窗口</span><span>${sUsed}%</span></div><div class="quota-track"><div class="quota-fill" style="width:${Math.min(100, sUsed)}%"></div></div></div>` : ''}
          ${resetCnt > 0 ? `<div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-dim);"><span>免费 Full Reset 额度重置</span><span>可用 ${resetCnt} 次</span></div>` : ''}
        </div>`
      : '';
    host.innerHTML = `
      <div class="settings-card-body">
        <div class="acct-row">
          <span style="overflow:hidden;text-overflow:ellipsis;">${esc(acctText)}</span>
          <span style="background:rgba(58,148,197,0.18);color:#6bc0ea;padding:1px 8px;border-radius:999px;font-size:11px;white-space:nowrap;">${esc(subBadge)}</span>
        </div>
        ${subDetailHtml}
        ${quotaHtml}
        <div class="field-group">
          <label>工作目录 (cwd)</label>
          <input id="cfgCwd" type="text" value="${esc(uiState.cwd || '')}" />
        </div>
        <button id="saveCfgBtn" class="btn-sm primary" style="align-self:flex-start;">保存工作目录</button>
      </div>
    `;
    $('saveCfgBtn').onclick = async () => {
      activeTopMenu = null;
      renderTopMenu();
      await callTool('app_codex_set_config', { cwd: $('cfgCwd').value.trim() });
    };
    return;
  }

  if (activeTopMenu === 'more') {
    host.innerHTML = `
      <button class="fmenu-opt" data-more="review"><div class="fmenu-opt-body"><div class="fmenu-opt-title">审查未提交改动</div></div></button>
      <button class="fmenu-opt" data-more="compact"><div class="fmenu-opt-body"><div class="fmenu-opt-title">压缩上下文</div></div></button>
      ${uiState.threadId ? '<button class="fmenu-opt" data-more="archive"><div class="fmenu-opt-body"><div class="fmenu-opt-title">归档聊天</div></div></button>' : ''}
      <button class="fmenu-opt" data-more="new"><div class="fmenu-opt-body"><div class="fmenu-opt-title">新聊天</div></div></button>
    `;
    host.querySelectorAll('[data-more]').forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.dataset.more;
        activeTopMenu = null;
        renderTopMenu();
        if (act === 'review') await callTool('app_codex_review', {});
        else if (act === 'compact') await callTool('app_codex_compact', {});
        else if (act === 'archive' && uiState.threadId) await callTool('app_codex_archive_thread', { threadId: uiState.threadId });
        else if (act === 'new') await callTool('app_codex_new_thread', {});
      };
    });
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
    <button class="ac-item ${i === acIndex ? 'selected' : ''}" data-i="${i}">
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
  if (action === 'new') await callTool('app_codex_new_thread', {});
  else if (action === 'compact') await callTool('app_codex_compact', {});
  else if (action === 'review') await callTool('app_codex_review', {});
  else if (action === 'sessions') toggleTopMenu('history');
  else if (action === 'settings') toggleTopMenu('settings');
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
      const sc = await callTool('app_codex_list_files', { query: atMatch[1] || '' });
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

function autoResize() {
  const el = $('promptInput');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
}

async function submitPrompt() {
  const input = $('promptInput');
  const raw = input.value.trim();
  if (!raw) return;

  if (raw.startsWith('/')) {
    const cmd = SLASH_COMMANDS.find((c) => c.label === raw.toLowerCase());
    if (cmd) {
      input.value = '';
      autoResize();
      await handleSlashAction(cmd.action);
      return;
    }
  }

  input.value = '';
  autoResize();
  updateSendReady();
  hideAc();
  const mode = uiState.live?.isStreaming ? 'steer' : 'send';
  await callTool('app_codex_send', { message: raw, mode });
}

function cycleEffort() {
  const list = uiState.supportedEfforts || ['low', 'medium', 'high', 'xhigh'];
  const idx = list.indexOf(uiState.effort);
  const next = list[(idx + 1) % list.length];
  callTool('app_codex_set_model', { effort: next });
}

function bindEvents() {
  $('sessionsBtn').onclick = (e) => { e.stopPropagation(); toggleTopMenu('history'); };
  $('settingsBtn').onclick = (e) => { e.stopPropagation(); toggleTopMenu('settings'); };
  $('newBtn').onclick = () => {
    activeTopMenu = null;
    activeFloatMenu = null;
    renderTopMenu();
    renderFloatMenu();
    callTool('app_codex_new_thread', {});
  };
  $('moreBtn').onclick = (e) => { e.stopPropagation(); toggleTopMenu('more'); };
  $('plusBtn').onclick = (e) => { e.stopPropagation(); toggleFloatMenu('plus'); };
  $('permBtn').onclick = (e) => { e.stopPropagation(); toggleFloatMenu('perm'); };
  $('modelEffortBtn').onclick = (e) => { e.stopPropagation(); toggleFloatMenu('model'); };
  $('stopBtn').onclick = () => callTool('app_codex_abort', {});
  $('sendBtn').onclick = () => submitPrompt();
  $('scrollBottomBtn').onclick = () => {
    const area = $('chatArea');
    area.scrollTo({ top: area.scrollHeight, behavior: 'smooth' });
  };
  $('chatArea').addEventListener('scroll', updateScrollBottomBtn);

  document.addEventListener('click', (e) => {
    if (activeFloatMenu && !$('floatingMenu').contains(e.target)) {
      activeFloatMenu = null;
      renderFloatMenu();
      $('modelEffortBtn')?.classList.remove('open');
    }
    if (activeTopMenu && !$('topMenuHost').contains(e.target)) {
      activeTopMenu = null;
      renderTopMenu();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'm') {
      e.preventDefault();
      cycleEffort();
    }
  });

  const input = $('promptInput');
  input.addEventListener('input', () => {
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
}

app.ontoolresult = (result) => {
  if (result?.structuredContent?.backend === 'codex-app-server') {
    applyFullState(result.structuredContent);
  }
};

bindEvents();

(async () => {
  try {
    await app.connect();
    await callTool('app_codex_state', {});
  } catch (err) {
    $('bannerBar').textContent = `连接 Codex 失败: ${err?.message || err}`;
    $('bannerBar').classList.remove('hidden');
  }
})();
