function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getToolStatusMeta(tool) {
  if (tool.status === 'running') return { cls: 'running', text: '运行中' };
  if (tool.status === 'error' || tool.isError) {
    const codeText = typeof tool.exitCode === 'number' ? `失败 (${tool.exitCode})` : '失败';
    return { cls: 'error', text: codeText };
  }
  const okCode = typeof tool.exitCode === 'number' && tool.exitCode === 0 ? '成功 (0)' : '已完成';
  return { cls: 'done', text: okCode };
}

/**
 * Renders tool execution groups (`运行了 N 个命令`) and per-turn file change cards.
 * Keeps command copy and output copy cleanly separated using exact raw payloads.
 */
export function createToolView({
  clipboard,
  expandedToolGroups,
  expandedToolCards,
  expandedEdits,
  onToggleRender,
}) {
  function renderToolGroupHtml(group, { isLive = false } = {}) {
    const tools = Array.isArray(group?.tools) ? group.tools : [];
    if (!tools.length) return '';

    const hasRunning = tools.some((t) => t.status === 'running');
    const hasError = tools.some((t) => t.status === 'error' || t.isError);
    const defaultOpen = isLive && hasRunning;
    const isGroupOpen = expandedToolGroups.has(group.id) || defaultOpen;

    const summaryLabel = tools.length === 1
      ? (hasRunning ? `正在运行: ${tools[0].title || tools[0].toolName}` : `运行了 1 个操作 · ${tools[0].title || tools[0].toolName}`)
      : (hasRunning ? `正在执行 ${tools.length} 个步骤...` : `运行了 ${tools.length} 个操作`);
    const groupStateText = hasRunning ? '进行中' : (hasError ? '含失败' : '已完成');
    const groupStateCls = hasRunning ? 'running' : (hasError ? 'error' : 'done');

    const rowsHtml = isGroupOpen
      ? `<div class="tool-group-body">${tools.map((tool, idx) => {
          const toolId = String(tool.toolCallId || `${group.id}_${idx}`);
          const status = getToolStatusMeta(tool);
          const cardOpen = tool.status === 'running' || expandedToolCards.has(toolId);
          const hasCmd = Boolean(tool.title);
          const hasOut = Boolean(tool.output);
          return `<details class="cmd-card ${status.cls}" data-tool-card="${esc(toolId)}"${cardOpen ? ' open' : ''}>
            <summary>
              <svg class="cmd-chevron" aria-hidden="true" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>
              <span class="cmd-name" title="${esc(tool.title || tool.toolName)}">${esc(tool.title || tool.toolName)}</span>
              <span class="cmd-summary-right">
                <span class="cmd-status ${status.cls}">${esc(status.text)}</span>
              </span>
            </summary>
            ${hasCmd || hasOut ? `<div class="cmd-detail-bar">
              ${hasCmd ? `<button type="button" class="cmd-copy-btn" data-copy-cmd="${esc(toolId)}">复制命令</button>` : ''}
              ${hasOut ? `<button type="button" class="cmd-copy-btn" data-copy-out="${esc(toolId)}">复制输出</button>` : ''}
            </div>` : ''}
            ${hasOut ? `<pre class="cmd-out" tabindex="0" role="region" aria-label="工具输出">${esc(tool.output)}</pre>` : '<div class="cmd-empty">暂无文本输出</div>'}
          </details>`;
        }).join('')}</div>`
      : '';

    return `<div class="tool-group ${isGroupOpen ? 'open' : ''}" data-tool-group="${esc(group.id)}">
      <button type="button" class="tool-group-toggle" data-toggle-tg="${esc(group.id)}" aria-expanded="${isGroupOpen ? 'true' : 'false'}">
        <svg class="tg-chevron" aria-hidden="true" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>
        <span class="tg-label">${esc(summaryLabel)}</span>
        <span class="cmd-status ${groupStateCls}">${esc(groupStateText)}</span>
      </button>
      ${rowsHtml}
    </div>`;
  }

  function wireToolGroupEvents(containerEl, group) {
    if (!containerEl || !group) return;
    const tools = group.tools || [];
    const tgBtn = containerEl.querySelector(`[data-toggle-tg="${CSS.escape(group.id)}"]`);
    if (tgBtn) {
      tgBtn.onclick = () => {
        if (expandedToolGroups.has(group.id)) expandedToolGroups.delete(group.id);
        else expandedToolGroups.add(group.id);
        onToggleRender?.();
      };
    }

    containerEl.querySelectorAll('.cmd-card').forEach((det) => {
      det.ontoggle = () => {
        const id = det.dataset.toolCard;
        if (!id) return;
        if (det.open) expandedToolCards.add(id);
        else expandedToolCards.delete(id);
      };
    });

    containerEl.querySelectorAll('[data-copy-cmd]').forEach((btn) => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = btn.dataset.copyCmd;
        const idx = tools.findIndex((t, i) => String(t.toolCallId || `${group.id}_${i}`) === id);
        const found = idx >= 0 ? tools[idx] : null;
        if (found) clipboard.copyForButton(found.title || found.toolName || '', btn);
      };
    });

    containerEl.querySelectorAll('[data-copy-out]').forEach((btn) => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = btn.dataset.copyOut;
        const idx = tools.findIndex((t, i) => String(t.toolCallId || `${group.id}_${i}`) === id);
        const found = idx >= 0 ? tools[idx] : null;
        if (found?.output) clipboard.copyForButton(found.output, btn);
      };
    });
  }

  function renderFileChangesHtml(editKey, files = []) {
    if (!Array.isArray(files) || !files.length) return '';
    const totalAdd = files.reduce((s, f) => s + (f.added || 0), 0);
    const totalDel = files.reduce((s, f) => s + (f.removed || 0), 0);
    const isOpen = expandedEdits.has(editKey);
    const rowsHtml = files.map((f) => `
      <div class="edits-file-row">
        <span class="edits-file-name" title="${esc(f.path)}">${esc(f.path)}</span>
        <span class="edits-stats"><span class="stat-add">+${f.added || 0}</span> <span class="stat-del">−${f.removed || 0}</span></span>
      </div>
    `).join('');
    const diffHtml = isOpen
      ? `<div class="edits-diff-box">${esc(files.map((f) => `=== ${f.path} ===\n${f.diff || ''}`).join('\n\n'))}</div>`
      : '';
    return `<div class="edits-card" data-edits-id="${esc(editKey)}">
      <div class="edits-head">
        <div class="edits-head-left">
          <span class="edits-icon-box">±</span>
          <div class="edits-title-group">
            <span class="edits-title">已编辑 ${files.length} 个文件</span>
            <span class="edits-stats"><span class="stat-add">+${totalAdd}</span> <span class="stat-del">−${totalDel}</span></span>
          </div>
        </div>
        <button type="button" class="edits-view-btn" data-toggle-edits="${esc(editKey)}" aria-expanded="${isOpen}">${isOpen ? '收起变更' : '查看变更'}</button>
      </div>
      <div class="edits-files">${rowsHtml}</div>
      ${diffHtml}
    </div>`;
  }

  function wireFileChangesEvents(containerEl, editKey) {
    const btn = containerEl?.querySelector(`[data-toggle-edits="${CSS.escape(editKey)}"]`);
    if (btn) {
      btn.onclick = () => {
        if (expandedEdits.has(editKey)) expandedEdits.delete(editKey);
        else expandedEdits.add(editKey);
        onToggleRender?.();
      };
    }
  }

  return {
    renderToolGroupHtml,
    wireToolGroupEvents,
    renderFileChangesHtml,
    wireFileChangesEvents,
  };
}
