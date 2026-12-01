function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Manages interactive link behavior (web open via app.openLink, workspace file inspection/copy,
 * in-message heading anchors) plus an accessible theme-aware hover/focus preview card.
 */
export function createLinkController({
  app,
  clipboard,
  hoverCardEl,
  onStatusError,
  onStatusFeedback,
} = {}) {
  let activeAnchorEl = null;
  let showTimer = null;
  let hideTimer = null;
  let isCardHovered = false;

  function clearTimers() {
    if (showTimer) { clearTimeout(showTimer); showTimer = null; }
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
  }

  function hideCard({ restoreFocus = false } = {}) {
    clearTimers();
    const prevAnchor = activeAnchorEl;
    activeAnchorEl = null;
    isCardHovered = false;
    if (hoverCardEl) {
      hoverCardEl.classList.add('hidden');
      hoverCardEl.innerHTML = '';
    }
    if (restoreFocus && prevAnchor && typeof prevAnchor.focus === 'function' && prevAnchor.isConnected) {
      prevAnchor.focus({ preventScroll: true });
    }
  }

  function extractLinkInfo(linkEl) {
    if (!linkEl) return null;
    const kind = linkEl.dataset.linkKind || 'unsafe';
    const label = (linkEl.textContent || '').trim();
    if (kind === 'web') {
      const url = linkEl.dataset.href || linkEl.getAttribute('href') || '';
      let host = '';
      try {
        host = new URL(url).hostname || '';
      } catch {
        host = '';
      }
      return { kind: 'web', url, host, label };
    }
    if (kind === 'file') {
      const filePath = linkEl.dataset.filePath || '';
      const line = linkEl.dataset.fileLine || '';
      const col = linkEl.dataset.fileCol || '';
      const fullTarget = `${filePath}${line ? `:${line}${col ? `:${col}` : ''}` : ''}`;
      return { kind: 'file', filePath, line, col, fullTarget, label };
    }
    if (kind === 'anchor') {
      const anchor = linkEl.dataset.anchor || '';
      return { kind: 'anchor', anchor, label };
    }
    return null;
  }

  function scrollToAnchor(linkEl, anchorId) {
    let rawAnchor = String(anchorId || '').trim().replace(/^#/, '');
    try {
      rawAnchor = decodeURIComponent(rawAnchor);
    } catch {
      // Keep raw anchor string if not valid percent-encoding
    }
    const clean = rawAnchor.toLowerCase();
    if (!clean) return;
    const scope = linkEl.closest('.msg-assistant');
    if (!scope) {
      if (typeof onStatusFeedback === 'function') {
        onStatusFeedback(`未在当前回答中找到锚点 #${anchorId}`);
      }
      return;
    }
    const candidates = [
      ...scope.querySelectorAll('[data-md-anchor], [id]'),
    ];
    const target = candidates.find((el) => {
      const a = (el.getAttribute('data-md-anchor') || '').toLowerCase();
      const id = (el.getAttribute('id') || '').toLowerCase();
      return a === clean || id === clean || (a && `md-h-${a}` === clean);
    });
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      target.classList.add('md-anchor-flash');
      setTimeout(() => target.classList.remove('md-anchor-flash'), 1200);
    } else if (typeof onStatusFeedback === 'function') {
      onStatusFeedback(`未在当前回答中找到锚点 #${anchorId}`);
    }
  }

  async function openExternalUrl(url) {
    if (!url) return;
    try {
      if (typeof app?.openLink === 'function') {
        const res = await app.openLink({ url });
        if (res?.isError) {
          throw new Error('宿主拒绝或无法打开该链接');
        }
        return;
      }
      throw new Error('当前宿主环境未提供链接打开接口');
    } catch (err) {
      if (typeof onStatusError === 'function') {
        onStatusError(`打开链接失败: ${err?.message || err}`);
      }
    }
  }

  function positionCard(anchorEl) {
    if (!hoverCardEl || !anchorEl) return;
    const rect = anchorEl.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 400;
    const vh = window.innerHeight || document.documentElement.clientHeight || 600;
    const cardRect = hoverCardEl.getBoundingClientRect();
    const cardW = Math.min(cardRect.width || 280, vw - 16);
    const cardH = cardRect.height || 100;

    let left = Math.max(8, Math.min(rect.left, vw - cardW - 8));
    let top = rect.bottom + 6;
    if (top + cardH > vh - 8 && rect.top - cardH - 6 >= 8) {
      top = rect.top - cardH - 6;
    } else if (top + cardH > vh - 8) {
      top = Math.max(8, vh - cardH - 8);
    }
    hoverCardEl.style.left = `${Math.round(left)}px`;
    hoverCardEl.style.top = `${Math.round(top)}px`;
    hoverCardEl.style.maxWidth = `${Math.max(200, vw - 16)}px`;
  }

  function showCardFor(linkEl) {
    if (!hoverCardEl || !linkEl?.isConnected) return;
    const info = extractLinkInfo(linkEl);
    if (!info) return;
    activeAnchorEl = linkEl;

    if (info.kind === 'web') {
      hoverCardEl.innerHTML = `
        <div class="link-card-head">
          <span class="link-card-domain">${esc(info.host || '外部网页')}</span>
          <button type="button" class="btn-sm primary" data-lc-open="1">打开 ↗</button>
        </div>
        ${info.label && info.label !== info.url ? `<div class="link-card-title">${esc(info.label)}</div>` : ''}
        <div class="link-card-url" title="${esc(info.url)}">${esc(info.url)}</div>
        <div class="link-card-actions">
          <button type="button" class="btn-sm" data-lc-copy="1">复制链接</button>
        </div>
      `;
      hoverCardEl.querySelector('[data-lc-open]').onclick = () => {
        hideCard();
        openExternalUrl(info.url);
      };
      hoverCardEl.querySelector('[data-lc-copy]').onclick = (e) => {
        clipboard?.copyForButton(info.url, e.currentTarget, { copiedLabel: '已复制', failedLabel: '失败' });
      };
    } else if (info.kind === 'file') {
      hoverCardEl.innerHTML = `
        <div class="link-card-head">
          <span class="link-card-domain">工作区文件</span>
          <button type="button" class="btn-sm" data-lc-copy="1">复制路径</button>
        </div>
        <div class="link-card-url">${esc(info.fullTarget)}</div>
        <div class="link-card-note">当前面板暂不支持直接跳转编辑器，请复制路径定位</div>
      `;
      hoverCardEl.querySelector('[data-lc-copy]').onclick = (e) => {
        clipboard?.copyForButton(info.fullTarget, e.currentTarget, { copiedLabel: '已复制', failedLabel: '失败' });
      };
    } else if (info.kind === 'anchor') {
      hoverCardEl.innerHTML = `
        <div class="link-card-head">
          <span class="link-card-domain">消息内定位</span>
          <button type="button" class="btn-sm" data-lc-jump="1">跳转</button>
        </div>
        <div class="link-card-title">${esc(info.label || `#${info.anchor}`)}</div>
      `;
      hoverCardEl.querySelector('[data-lc-jump]').onclick = () => {
        scrollToAnchor(linkEl, info.anchor);
        hideCard();
      };
    }

    hoverCardEl.classList.remove('hidden');
    requestAnimationFrame(() => positionCard(linkEl));
  }

  function scheduleShow(linkEl, delayMs = 220) {
    clearTimers();
    showTimer = setTimeout(() => showCardFor(linkEl), delayMs);
  }

  function scheduleHide(delayMs = 180) {
    if (showTimer) { clearTimeout(showTimer); showTimer = null; }
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!isCardHovered) hideCard();
    }, delayMs);
  }

  function attach(containerEl) {
    if (!containerEl) return;

    containerEl.addEventListener('click', (e) => {
      const linkEl = e.target?.closest?.('a.md-link');
      if (!linkEl || !containerEl.contains(linkEl)) return;
      e.preventDefault();
      const info = extractLinkInfo(linkEl);
      if (!info) return;
      if (info.kind === 'web') {
        openExternalUrl(info.url);
      } else if (info.kind === 'anchor') {
        scrollToAnchor(linkEl, info.anchor);
      } else if (info.kind === 'file') {
        showCardFor(linkEl);
      }
    });

    containerEl.addEventListener('mouseover', (e) => {
      const linkEl = e.target?.closest?.('a.md-link');
      if (!linkEl || !containerEl.contains(linkEl)) return;
      if (activeAnchorEl === linkEl && !hoverCardEl?.classList.contains('hidden')) {
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
        return;
      }
      scheduleShow(linkEl, 220);
    });

    containerEl.addEventListener('mouseout', (e) => {
      const linkEl = e.target?.closest?.('a.md-link');
      if (!linkEl) return;
      const toEl = e.relatedTarget;
      if (toEl && (linkEl.contains(toEl) || hoverCardEl?.contains(toEl))) return;
      scheduleHide(180);
    });

    containerEl.addEventListener('focusin', (e) => {
      const linkEl = e.target?.closest?.('a.md-link');
      if (!linkEl || !containerEl.contains(linkEl)) return;
      scheduleShow(linkEl, 120);
    });

    containerEl.addEventListener('focusout', (e) => {
      const linkEl = e.target?.closest?.('a.md-link');
      if (!linkEl) return;
      const nextFocus = e.relatedTarget;
      if (nextFocus && hoverCardEl?.contains(nextFocus)) return;
      scheduleHide(150);
    });

    if (hoverCardEl) {
      hoverCardEl.addEventListener('mouseenter', () => {
        isCardHovered = true;
        if (hideTimer) { clearTimeout(hideTimer); hideTimer = null; }
      });
      hoverCardEl.addEventListener('mouseleave', () => {
        isCardHovered = false;
        scheduleHide(160);
      });
    }
  }

  function isOpen() {
    return Boolean(hoverCardEl && !hoverCardEl.classList.contains('hidden'));
  }

  return {
    attach,
    hideCard,
    isOpen,
  };
}
