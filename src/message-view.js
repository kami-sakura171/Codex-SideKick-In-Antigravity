import {
  buildLiveBlocks,
  computeBlockSignature,
  extractRawMarkdownFromBlocks,
  normalizeAssistantBlocks,
} from './message-model.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDuration(ms) {
  if (!ms || ms < 0) return '';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

const ASSISTANT_MARK = `<span class="assistant-mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m8 8-4 4 4 4m8-8 4 4-4 4m-3-11-2 14"/></svg></span>`;
const ASSISTANT_HEAD = `<div class="assistant-head">${ASSISTANT_MARK}<span class="assistant-label">Codex</span></div>`;

/**
 * Coordinates incremental message rendering across user bubbles, ordered assistant
 * blocks (thinking, markdown text, grouped tool executions, per-turn file changes),
 * and live streaming indicators while preserving focus, selections, and scroll position.
 */
export function createMessageView({
  markdownRenderer,
  toolView,
  attachmentController,
  clipboard,
  getChatAreaEl,
  getListEl,
  getLiveEl,
  getLoadOlderEl,
  onLoadOlder,
  onScrollChanged,
  expandedToolGroups = new Set(),
  expandedToolCards = new Set(),
  expandedEdits = new Set(),
}) {
  const expandedUserTexts = new Set();
  const expandedThinking = new Set();

  const renderedMsgNodes = new Map(); // msgKey -> { sig, el }
  const codeBlockStore = new Map(); // codeId -> rawCodeText
  let lastLoadOlderSig = '';
  let lastLiveSig = '';
  let lastLiveStreamKey = '';
  let liveBlockNodes = new Map(); // blockId -> { sig, el }

  function renderUserMessageElement(m) {
    const wrapper = document.createElement('div');
    wrapper.className = 'msg-user-wrap';
    wrapper.dataset.msgId = m.id;

    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    for (const att of atts) {
      if (att.previewAvailable) attachmentController.ensurePreview(att);
    }

    const attsHtml = atts.length
      ? `<div class="msg-user-attachments">${atts.map((att) => {
          const cached = attachmentController.getCachedPreview(att.id);
          if (att.previewAvailable && cached?.status === 'ready' && cached.dataUrl) {
            return `<button type="button" class="msg-att-thumb-btn" data-open-att="${esc(att.id)}" title="${esc(att.name || '点击查看大图')}">
              <img class="msg-att-thumb-img" src="${esc(cached.dataUrl)}" alt="${esc(att.name || '图片附件')}" />
              <span class="msg-att-name">${esc(att.name || '图片')}</span>
            </button>`;
          }
          const isUnavailable = !att.previewAvailable || cached?.status === 'unavailable';
          const statusLabel = isUnavailable ? '图片不可用' : '加载预览...';
          return `<div class="msg-att-placeholder" title="${esc(cached?.reason || att.name || statusLabel)}">
            <span>${esc(statusLabel)}</span>
            <span class="msg-att-name">${esc(att.name || '图片')}</span>
          </div>`;
        }).join('')}</div>`
      : '';

    const textStr = String(m.text || '');
    const isLong = textStr.length > 420 || textStr.split('\n').length > 10;
    const isExpanded = expandedUserTexts.has(m.id);
    const bubbleHtml = textStr
      ? `<div class="msg-user-bubble">
          <div class="msg-user-text ${isLong && !isExpanded ? 'clamped' : ''}">${esc(textStr)}</div>
          ${isLong ? `<button type="button" class="msg-expand-btn" data-toggle-user-text="${esc(m.id)}" aria-expanded="${isExpanded}">${isExpanded ? '收起' : '展开全文'}</button>` : ''}
        </div>`
      : '';

    const actionsHtml = textStr
      ? `<div class="msg-actions"><button type="button" class="msg-action-btn" data-copy-user="${esc(m.id)}">复制</button></div>`
      : '';

    wrapper.innerHTML = `${attsHtml}${bubbleHtml}${actionsHtml}`;

    wrapper.querySelectorAll('[data-open-att]').forEach((btn) => {
      btn.onclick = () => {
        const cached = attachmentController.getCachedPreview(btn.dataset.openAtt);
        if (cached?.dataUrl) {
          attachmentController.openLightbox(cached.dataUrl, cached.name || '图片预览', btn);
        }
      };
    });
    const expBtn = wrapper.querySelector('[data-toggle-user-text]');
    if (expBtn) {
      expBtn.onclick = () => {
        if (expandedUserTexts.has(m.id)) expandedUserTexts.delete(m.id);
        else expandedUserTexts.add(m.id);
        renderLastKnown();
      };
    }
    const copyBtn = wrapper.querySelector('[data-copy-user]');
    if (copyBtn) {
      copyBtn.onclick = () => clipboard.copyForButton(textStr, copyBtn);
    }
    return wrapper;
  }

  function renderBlockElement(block, { msgId, isStreaming = false, headingCounts = null } = {}) {
    const el = document.createElement('div');
    el.dataset.blockId = block.id;

    if (block.kind === 'thinking') {
      el.className = 'thinking-block';
      const isOpen = expandedThinking.has(block.id) || isStreaming;
      const excerpt = String(block.text || '').trim().split('\n')[0];
      el.innerHTML = `
        <button type="button" class="duration-toggle ${isOpen ? 'open' : ''}" data-toggle-think="${esc(block.id)}" aria-expanded="${isOpen ? 'true' : 'false'}">
          <span>思考过程</span>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>
        </button>
        ${!isOpen && excerpt ? `<span class="thinking-excerpt" aria-hidden="true">${esc(excerpt.slice(0, 120))}</span>` : ''}
        ${isOpen ? `<div class="steps-panel"><div class="thinking-text" tabindex="0" role="region" aria-label="思考过程">${esc(block.text)}</div></div>` : ''}
      `;
      el.querySelector('[data-toggle-think]').onclick = () => {
        if (expandedThinking.has(block.id)) expandedThinking.delete(block.id);
        else expandedThinking.add(block.id);
        renderLastKnown();
      };
      return el;
    }

    if (block.kind === 'assistantText' || block.kind === 'plan') {
      el.className = 'md-body';
      if (block.phase === 'commentary') el.classList.add('phase-commentary');
      const mdSource = block.kind === 'plan' ? `**计划**\n\n${block.text}` : block.text;
      el.innerHTML = markdownRenderer.render(mdSource, {
        scopeId: `${msgId}_${block.id}`,
        headingCounts,
        isStreaming,
        codeStore: codeBlockStore,
      });
      el.querySelectorAll('[data-copy-code]').forEach((btn) => {
        btn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          const codeId = btn.dataset.copyCode;
          const rawCode = codeBlockStore.get(codeId);
          if (rawCode !== undefined) clipboard.copyForButton(rawCode, btn);
        };
      });
      return el;
    }

    if (block.kind === 'toolGroup') {
      el.className = 'tool-group-wrap';
      el.innerHTML = toolView.renderToolGroupHtml(block, { isLive: isStreaming });
      toolView.wireToolGroupEvents(el, block);
      return el;
    }

    if (block.kind === 'fileChanges') {
      el.className = 'file-changes-wrap';
      const editKey = `${msgId}_${block.id}`;
      el.innerHTML = toolView.renderFileChangesHtml(editKey, block.files);
      toolView.wireFileChangesEvents(el, editKey);
      return el;
    }

    return el;
  }

  function renderAssistantMessageElement(m) {
    const wrapper = document.createElement('div');
    wrapper.className = 'msg-assistant';
    wrapper.dataset.msgId = m.id;
    wrapper.innerHTML = ASSISTANT_HEAD;

    const blocks = normalizeAssistantBlocks(m);
    const headingCounts = new Map();
    for (const b of blocks) {
      wrapper.appendChild(renderBlockElement(b, { msgId: m.id, isStreaming: false, headingCounts }));
    }

    if (m.error) {
      const errDiv = document.createElement('div');
      errDiv.className = 'banner-bar';
      errDiv.style.margin = '0';
      errDiv.style.width = '100%';
      errDiv.textContent = m.error;
      wrapper.appendChild(errDiv);
    }

    const rawMd = typeof m.rawMarkdown === 'string' && m.rawMarkdown.length
      ? m.rawMarkdown
      : extractRawMarkdownFromBlocks(blocks);
    const durLabel = formatDuration(m.durationMs);

    if (rawMd || durLabel) {
      const footer = document.createElement('div');
      footer.className = 'msg-assistant-footer';
      footer.innerHTML = `
        ${durLabel ? `<span class="msg-dur-meta">用时 ${esc(durLabel)}</span>` : ''}
        ${rawMd ? `<div class="msg-actions"><button type="button" class="msg-action-btn" data-copy-ans="${esc(m.id)}">复制回答</button></div>` : ''}
      `;
      const copyAnsBtn = footer.querySelector('[data-copy-ans]');
      if (copyAnsBtn) {
        copyAnsBtn.onclick = () => clipboard.copyForButton(rawMd, copyAnsBtn);
      }
      wrapper.appendChild(footer);
    }

    return wrapper;
  }

  function computeMessageSignature(m) {
    if (m.role === 'user') {
      const attsSig = (m.attachments || [])
        .map((a) => {
          const p = attachmentController.getCachedPreview(a.id);
          return `${a.id}:${a.previewAvailable ? 1 : 0}:${p ? p.status : 'none'}`;
        })
        .join('|');
      return `u:${m.id}:${(m.text || '').length}:${m.text || ''}:${expandedUserTexts.has(m.id) ? 1 : 0}:${attsSig}`;
    }
    const blocks = normalizeAssistantBlocks(m);
    const blockSigs = blocks
      .map((b) => computeBlockSignature(b, {
        expandedToolGroups,
        expandedToolCards,
        expandedEdits,
        expandedThinking,
        msgId: m.id,
      }))
      .join('##');
    return `a:${m.id}:${m.durationMs || 0}:${m.error || ''}:${blockSigs}`;
  }

  let lastRenderState = null;

  function renderLoadOlderWrap(uiState, loadingOlderTurns) {
    const wrap = getLoadOlderEl();
    if (!wrap) return;
    const hasOlder = Boolean((uiState.threadId || uiState.messages?.length) && uiState.turnsPagination?.hasMore);
    const sig = `${hasOlder ? 1 : 0}:${loadingOlderTurns ? 1 : 0}`;
    if (sig === lastLoadOlderSig) return;
    lastLoadOlderSig = sig;
    if (!hasOlder) {
      wrap.classList.add('hidden');
      wrap.innerHTML = '';
      return;
    }
    wrap.classList.remove('hidden');
    wrap.innerHTML = `<button id="loadOlderBtn" class="load-older-btn" ${loadingOlderTurns ? 'disabled' : ''}>${loadingOlderTurns ? '正在加载更早历史...' : '加载更早历史'}</button>`;
    wrap.querySelector('#loadOlderBtn').onclick = () => onLoadOlder?.();
  }

  function renderLiveStream(uiState, localSubmitting) {
    const liveEl = getLiveEl();
    if (!liveEl) return;
    const submitting = Boolean(localSubmitting || uiState.live?.isSubmitting);
    const confirming = Boolean(uiState.live?.confirmingSend);
    const streaming = Boolean(uiState.live?.isStreaming);

    if (!submitting && !confirming && !streaming) {
      if (lastLiveSig !== 'idle') {
        lastLiveSig = 'idle';
        liveBlockNodes.clear();
        liveEl.classList.add('hidden');
        liveEl.innerHTML = '';
      }
      return;
    }

    if (confirming) {
      if (lastLiveSig !== 'confirming') {
        lastLiveSig = 'confirming';
        liveEl.classList.remove('hidden');
        liveEl.innerHTML = `<div class="msg-assistant">${ASSISTANT_HEAD}<div class="live-status-row" role="status"><span class="streaming-dot" aria-hidden="true"></span><span>正在确认发送结果...</span></div></div>`;
      }
      return;
    }

    if (submitting) {
      if (lastLiveSig !== 'submitting') {
        lastLiveSig = 'submitting';
        liveEl.classList.remove('hidden');
        liveEl.innerHTML = `<div class="msg-assistant">${ASSISTANT_HEAD}<div class="live-status-row" role="status"><span class="streaming-dot" aria-hidden="true"></span><span>正在发送...</span></div></div>`;
      }
      return;
    }

    // Streaming with ordered blocks: only re-render the blocks whose signature changed!
    const liveMsgId = `live_${uiState.live?.activeTurnId || 'turn'}`;
    if (lastLiveStreamKey !== liveMsgId || lastLiveSig === 'idle' || lastLiveSig === 'confirming' || lastLiveSig === 'submitting') {
      lastLiveStreamKey = liveMsgId;
      liveBlockNodes.clear();
      liveEl.classList.remove('hidden');
      liveEl.innerHTML = `<div class="msg-assistant" data-live-root="${esc(liveMsgId)}">
        ${ASSISTANT_HEAD}
        <div class="live-status-row"><span class="streaming-dot" aria-hidden="true"></span><span class="live-elapsed-text">思考与执行中</span></div>
        <div class="live-blocks-host"></div>
      </div>`;
    }

    const elapsed = uiState.live?.startedAtMs ? formatDuration(Date.now() - uiState.live.startedAtMs) : '';
    const elapsedEl = liveEl.querySelector('.live-elapsed-text');
    if (elapsedEl) {
      const nextText = elapsed ? `思考与执行中 · ${elapsed}` : '思考与执行中';
      if (elapsedEl.textContent !== nextText) elapsedEl.textContent = nextText;
    }

    const blocksHost = liveEl.querySelector('.live-blocks-host');
    if (!blocksHost) return;
    const blocks = buildLiveBlocks(uiState.live);
    const nextIds = new Set();
    const orderedNodes = [];
    const liveHeadingCounts = new Map();
    let upstreamTextChanged = false;

    for (const block of blocks) {
      nextIds.add(block.id);
      const isTextBlock = block.kind === 'assistantText' || block.kind === 'plan';
      const sig = computeBlockSignature(block, {
        expandedToolGroups,
        expandedToolCards,
        expandedEdits,
        expandedThinking,
        msgId: liveMsgId,
      });
      const cached = liveBlockNodes.get(block.id);
      if (cached && cached.sig === sig && !(isTextBlock && upstreamTextChanged)) {
        if (isTextBlock && typeof cached.el?.querySelectorAll === 'function') {
          cached.el.querySelectorAll('[data-md-anchor-base]').forEach((h) => {
            const base = h.getAttribute?.('data-md-anchor-base');
            if (base) liveHeadingCounts.set(base, (liveHeadingCounts.get(base) || 0) + 1);
          });
        }
        orderedNodes.push(cached.el);
      } else {
        if (isTextBlock) upstreamTextChanged = true;
        const el = renderBlockElement(block, {
          msgId: liveMsgId,
          isStreaming: true,
          headingCounts: liveHeadingCounts,
        });
        liveBlockNodes.set(block.id, { sig, el });
        orderedNodes.push(el);
      }
    }
    for (const oldId of Array.from(liveBlockNodes.keys())) {
      if (!nextIds.has(oldId)) liveBlockNodes.delete(oldId);
    }

    // Move the visual caret without changing cached signatures or replacing nodes.
    orderedNodes.forEach((el, i) => {
      el.classList.toggle('is-streaming', i === orderedNodes.length - 1 && el.classList.contains('md-body'));
    });

    const curChildren = Array.from(blocksHost.children);
    const sameOrder =
      curChildren.length === orderedNodes.length &&
      curChildren.every((n, i) => n === orderedNodes[i]);
    if (!sameOrder) {
      blocksHost.replaceChildren(...orderedNodes);
    }
    lastLiveSig = 'streaming';
  }

  function render(uiState, opts = {}) {
    lastRenderState = { uiState, opts };
    const area = getChatAreaEl();
    const nearBottom = area ? (area.scrollHeight - area.scrollTop - area.clientHeight < 90) : true;

    renderLoadOlderWrap(uiState, Boolean(opts.loadingOlderTurns));

    const listEl = getListEl();
    if (listEl) {
      const messages = uiState.messages || [];
      const nextKeys = new Set();
      const orderedEls = [];

      for (let i = 0; i < messages.length; i += 1) {
        const m = messages[i];
        const key = m.id || `idx:${i}:${m.role}`;
        nextKeys.add(key);
        const sig = computeMessageSignature(m);
        const cached = renderedMsgNodes.get(key);
        if (cached && cached.sig === sig) {
          orderedEls.push(cached.el);
        } else {
          const el = m.role === 'user'
            ? renderUserMessageElement(m)
            : renderAssistantMessageElement(m);
          renderedMsgNodes.set(key, { sig, el });
          orderedEls.push(el);
        }
      }

      for (const oldKey of Array.from(renderedMsgNodes.keys())) {
        if (!nextKeys.has(oldKey)) renderedMsgNodes.delete(oldKey);
      }

      const currentChildren = Array.from(listEl.children);
      const sameOrder =
        currentChildren.length === orderedEls.length &&
        currentChildren.every((n, idx) => n === orderedEls[idx]);
      if (!sameOrder) {
        listEl.replaceChildren(...orderedEls);
      }
    }

    renderLiveStream(uiState, Boolean(opts.localSubmitting));

    if (area) {
      if (opts.preserveScrollOnPrepend) {
        const { prevScrollHeight, prevScrollTop } = opts.preserveScrollOnPrepend;
        const delta = area.scrollHeight - prevScrollHeight;
        if (delta > 0) area.scrollTop = prevScrollTop + delta;
      } else if (nearBottom && !opts.skipAutoScroll) {
        area.scrollTop = area.scrollHeight;
      }
    }
    onScrollChanged?.();
  }

  function renderLastKnown() {
    if (lastRenderState) {
      render(lastRenderState.uiState, { ...lastRenderState.opts, skipAutoScroll: true });
    }
  }

  return {
    render,
    renderLastKnown,
    renderLoadOlderWrap,
    expandedToolGroups,
    expandedToolCards,
    expandedEdits,
    getCodeText: (codeId) => codeBlockStore.get(codeId),
  };
}
