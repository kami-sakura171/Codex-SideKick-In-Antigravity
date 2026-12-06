import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/ext-apps';

export function buildInlineRunCardHtml({
  title = 'Sidekick Run Card',
  accentColor = '#38bdf8',
  statusToolName,
  initialSnapshot = {},
}) {
  const scriptJson = (value) => JSON.stringify(value ?? '').replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const safeTitle = String(title).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const initJson = JSON.stringify(initialSnapshot ?? {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${safeTitle}</title>
<style>
  :root {
    --bg: transparent;
    --card: #111827;
    --card-2: #1f2937;
    --border: rgba(148, 163, 184, 0.22);
    --text: #f3f4f6;
    --muted: #9ca3af;
    --accent: ${/^#[0-9a-f]{3,8}$/i.test(accentColor) ? accentColor : '#38bdf8'};
    --ok: #34d399;
    --warn: #fbbf24;
    --err: #f87171;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --card: #f8fafc;
      --card-2: #eef2f7;
      --border: rgba(15, 23, 42, 0.12);
      --text: #0f172a;
      --muted: #64748b;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 6px 2px;
    background: var(--bg);
    color: var(--text);
    font: 12.5px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 12px;
  }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .between { justify-content: space-between; }
  .title { font-weight: 600; font-size: 13px; }
  .badge {
    display: inline-flex; align-items: center; gap: 5px;
    padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: rgba(56, 189, 248, 0.14); color: var(--accent);
    border: 1px solid rgba(56, 189, 248, 0.3);
  }
  .badge.ok { background: rgba(52, 211, 153, 0.14); color: var(--ok); border-color: rgba(52, 211, 153, 0.32); }
  .badge.warn { background: rgba(251, 191, 36, 0.14); color: var(--warn); border-color: rgba(251, 191, 36, 0.32); }
  .badge.err { background: rgba(248, 113, 113, 0.14); color: var(--err); border-color: rgba(248, 113, 113, 0.32); }
  .dot { width: 6.5px; height: 6.5px; border-radius: 50%; background: currentColor; }
  .pulse { animation: pulse 1.2s ease-in-out infinite; }
  @keyframes pulse { 0%,100% { opacity: 1; transform: scale(1); } 50% { opacity: .4; transform: scale(.8); } }
  .meta { font-size: 11.5px; color: var(--muted); margin-top: 4px; }
  .action {
    margin-top: 7px; padding: 5px 8px; border-radius: 7px;
    background: var(--card-2); border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .preview {
    margin-top: 7px; padding: 7px 9px; border-radius: 7px;
    background: var(--card-2); border: 1px solid var(--border);
    font-size: 11.5px; white-space: pre-wrap; max-height: 150px; overflow-y: auto;
  }
</style>
</head>
<body>
<div id="app" class="card"></div>
<script>
(() => {
  let rpcId = 1;
  const pending = new Map();
  let state = ${initJson};
  let targetJobId = state?.jobId || '';
  let toolDone = false;
  let refreshing = false;
  let initialized = false;
  let selection = null;
  let dispatching = false;
  let pickerError = "";

  function sendRpc(method, params) {
    const id = rpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('RPC timeout')); }, 6000);
      pending.set(id, { resolve, reject, timer });
      window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  }

  async function callStatus(jobId) {
    const res = await sendRpc('tools/call', {
      name: ${scriptJson(statusToolName)},
      arguments: jobId ? { jobId } : {},
    });
    if (res && res.structuredContent) return res.structuredContent;
    const txt = res && res.content && res.content[0] && res.content[0].text;
    return txt ? JSON.parse(txt) : res;
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  function fmtDuration(ms) {
    const sec = Math.max(0, Math.round((Number(ms) || 0) / 100) / 10);
    return sec < 60 ? sec.toFixed(1) + 's' : Math.floor(sec / 60) + 'm ' + Math.round(sec % 60) + 's';
  }

  function statusMeta(st) {
    if (st === 'awaiting_confirmation') return { cls: 'warn', label: '等待确认', pulse: false };
    if (st === 'running') return { cls: '', label: '执行中', pulse: true };
    if (st === 'completed') return { cls: 'ok', label: '已完成', pulse: false };
    if (st === 'cancelled') return { cls: 'warn', label: '已取消', pulse: false };
    return { cls: 'err', label: '执行失败', pulse: false };
  }

  function pickJob(payload) {
    if (!payload) return null;
    if (payload.job) return payload.job;
    if (payload.jobId && payload.status) return payload;
    const jobs = payload.jobs;
    if (!Array.isArray(jobs) || !jobs.length) return null;
    if (targetJobId) {
      const hit = jobs.find((j) => j.jobId === targetJobId);
      if (hit) return hit;
    }
    if (targetJobId) return null;
    return jobs.find((j) => ['running', 'awaiting_confirmation'].includes(j.status)) || jobs[0];
  }

  function renderPicker(job, el) {
    const models = job.availableModels || [];
    if (!selection || selection.jobId !== job.jobId) selection = { jobId: job.jobId, model: job.model || 'gpt-6.1-sol', effort: job.effort || 'medium' };
    const model = models.find(m => m.model === selection.model || m.id === selection.model) || models[0];
    if (model) selection.model = model.model || model.id;
    const efforts = (model?.supportedReasoningEfforts || ['medium']).map(e => typeof e === 'string' ? e : e.reasoningEffort);
    if (!efforts.includes(selection.effort)) {
      const order = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
      selection.effort = [...efforts].sort((a, b) => Math.abs(order.indexOf(a) - order.indexOf('medium')) - Math.abs(order.indexOf(b) - order.indexOf('medium')))[0];
    }
    el.innerHTML = '<div class="title">请选择模型以及思考强度</div>' +
      '<div class="row meta"><label>模型 <select id="dispatch-model">' + models.map(m => '<option value="' + esc(m.model || m.id) + '"' + ((m.model || m.id) === selection.model ? ' selected' : '') + '>' + esc(m.displayName || m.model || m.id) + '</option>').join('') + '</select></label>' +
      '<label>思考强度 <select id="dispatch-effort">' + efforts.map(e => '<option' + (e === selection.effort ? ' selected' : '') + '>' + esc(e) + '</option>').join('') + '</select></label></div>' +
      '<div class="row meta"><button id="dispatch-confirm">确定（开始分派）</button><button id="dispatch-cancel">取消</button></div>' +
      (pickerError ? '<div class="meta">' + esc(pickerError) + '</div>' : '');
    document.getElementById('dispatch-model').onchange = ev => { selection.model = ev.target.value; selection.effort = 'medium'; render(job); };
    document.getElementById('dispatch-effort').onchange = ev => { selection.effort = ev.target.value; };
    const action = async (confirm) => {
      if (dispatching) return;
      dispatching = true; pickerError = '';
      try {
        const response = await sendRpc('tools/call', { name: confirm ? 'app_codex_confirm_dispatch' : 'app_codex_cancel_dispatch',
          arguments: confirm ? { jobId: job.jobId, model: selection.model, effort: selection.effort } : { jobId: job.jobId } });
        if (response.isError) throw new Error(response.content?.[0]?.text || 'Dispatch failed');
        const next = pickJob(response.structuredContent);
        if (next) { toolDone = !['running', 'awaiting_confirmation'].includes(next.status); render(next); }
        refresh();
      } catch (error) { pickerError = error.message; render(job); }
      finally { dispatching = false; }
    };
    document.getElementById('dispatch-confirm').onclick = () => action(true);
    document.getElementById('dispatch-cancel').onclick = () => action(false);
  }

  function render(job) {
    const el = document.getElementById('app');
    if (!job) {
      el.innerHTML = '<div class="row between"><span class="title">' + esc(${scriptJson(title)}) + '</span><span class="badge">等待任务</span></div><div class="meta">暂无进行中的委派任务</div>';
      return;
    }
    if (job.status === 'awaiting_confirmation') { renderPicker(job, el); return; }
    const sm = statusMeta(job.status);
    const kindLabel = job.kind === 'review' ? ' · 代码审查' : '';
    const modelInfo = [job.model || '', job.effort || job.thinkingLevel || ''].filter(Boolean).join(' · ');
    const verifyBadge = job.verifyResult
      ? (job.verifyResult.ok ? '<span class="badge ok">✓ 自检通过</span>' : '<span class="badge err">✗ 自检失败</span>')
      : '';
    const statsParts = [];
    if (job.commandsCount) statsParts.push('命令 ' + job.commandsCount);
    if (job.fileChangesCount) statsParts.push('改文件 ' + job.fileChangesCount);
    if (job.elapsedMs !== undefined) statsParts.push('耗时 ' + fmtDuration(job.elapsedMs));
    const preview = job.text || job.streamPreview || job.error || '';

    el.innerHTML =
      '<div class="row between">' +
        '<span class="title">' + esc(${scriptJson(title)} + kindLabel) + '</span>' +
        '<div class="row">' +
          verifyBadge +
          '<span class="badge ' + sm.cls + '"><span class="dot ' + (sm.pulse ? 'pulse' : '') + '"></span>' + sm.label + '</span>' +
        '</div>' +
      '</div>' +
      '<div class="row between meta">' +
        '<span>' + esc(modelInfo || '默认模型') + (job.jobId ? ' · ' + esc(job.jobId) : '') + '</span>' +
        '<span>' + esc(statsParts.join(' · ')) + '</span>' +
      '</div>' +
      (job.promptPreview ? '<div class="meta">任务：' + esc(job.promptPreview.slice(0, 90)) + '</div>' : '') +
      (job.currentAction ? '<div class="action">▶ ' + esc(job.currentAction) + '</div>' : '') +
      (preview ? '<div class="preview">' + esc(preview.slice(0, 650)) + '</div>' : '');
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    const msg = ev.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'RPC error'));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'ui/notifications/tool-result') {
      const sc = msg.params?.structuredContent;
      if (sc?.jobId) {
        if (targetJobId !== sc.jobId) toolDone = false;
        targetJobId = sc.jobId;
      }
      if (sc && sc.status && !['running', 'awaiting_confirmation'].includes(sc.status)) {
        toolDone = true;
      }
      if (sc) render(pickJob(sc));
      refresh();
    }
  });

  async function refresh() {
    if (refreshing || !initialized) return;
    refreshing = true;
    try {
      const data = await callStatus(targetJobId);
      const job = pickJob(data);
      if (job && !targetJobId && job.status === 'running') targetJobId = job.jobId;
      if (job && job.status && !['running', 'awaiting_confirmation'].includes(job.status)) toolDone = true;
      if (job && !(job.status === 'awaiting_confirmation' && document.activeElement?.tagName === 'SELECT')) render(job);
    } catch {}
    finally { refreshing = false; }
  }

  render(pickJob(state));
  sendRpc('ui/initialize', {
    protocolVersion: ${JSON.stringify(LATEST_PROTOCOL_VERSION)},
    appCapabilities: {},
    appInfo: { name: 'sidekick-run-card', version: '1.0.0' },
  })
    .then(() => {
      initialized = true;
      window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
      refresh();
    })
    .catch(() => {});

  setInterval(() => {
    if (!toolDone) refresh();
  }, 1500);
})();
</script>
</body>
</html>`;
}
