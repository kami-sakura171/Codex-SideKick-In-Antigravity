/**
 * Multi-channel clipboard copy service that NEVER fakes success:
 * 1) navigator.clipboard.writeText
 * 2) document.execCommand('copy') with boolean verification & focus/selection restoration
 * 3) Controlled local host bridge (`app_codex_copy_text`) via stdin
 * 4) Manual copy modal fallback with selectable text
 */
export function createClipboardService({
  callLocalBridge,
  onManualFallback,
} = {}) {
  let opCounter = 0;

  function tryLegacyExecCommand(text) {
    if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
      return { ok: false, reason: '当前环境不支持 execCommand' };
    }
    const prevActive = document.activeElement;
    const prevRange = (() => {
      try {
        const sel = window.getSelection?.();
        return sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
      } catch {
        return null;
      }
    })();
    const prevInputSel =
      prevActive && (prevActive.tagName === 'TEXTAREA' || prevActive.tagName === 'INPUT')
        ? {
            start: prevActive.selectionStart,
            end: prevActive.selectionEnd,
            dir: prevActive.selectionDirection,
          }
        : null;

    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    ta.style.top = '-9999px';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);

    let ok = false;
    let errMsg = '';
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand('copy') === true;
      if (!ok) errMsg = 'execCommand("copy") 返回 false';
    } catch (err) {
      ok = false;
      errMsg = err?.message || 'execCommand 异常';
    } finally {
      ta.remove();
      try {
        if (prevActive && typeof prevActive.focus === 'function' && prevActive.isConnected) {
          prevActive.focus({ preventScroll: true });
        }
        if (prevInputSel && prevActive?.setSelectionRange) {
          prevActive.setSelectionRange(prevInputSel.start, prevInputSel.end, prevInputSel.dir);
        } else if (prevRange && window.getSelection) {
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(prevRange);
        }
      } catch {
        // Ignore selection restore failure
      }
    }
    return { ok, reason: errMsg };
  }

  async function copyText(rawText) {
    const text = String(rawText ?? '');
    if (!text) {
      return { ok: false, channel: 'none', reason: '无可复制内容' };
    }
    const errors = [];

    // Channel 1: Browser Clipboard API
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return { ok: true, channel: 'clipboard-api' };
      } catch (err) {
        errors.push(`Clipboard API: ${err?.message || '权限被拒绝或不可用'}`);
      }
    } else {
      errors.push('Clipboard API 不可用');
    }

    // Channel 2: execCommand('copy') fallback with strict boolean check
    const legacy = tryLegacyExecCommand(text);
    if (legacy.ok) {
      return { ok: true, channel: 'execCommand' };
    }
    if (legacy.reason) errors.push(legacy.reason);

    // Channel 3: Verified local host clipboard bridge (stdin only, no shell interpolation)
    if (typeof callLocalBridge === 'function') {
      try {
        const res = await callLocalBridge(text);
        if (res && res.copied === true) {
          return { ok: true, channel: 'local-bridge' };
        }
        errors.push(res?.reason || '本机剪贴板桥接未返回成功确认');
      } catch (err) {
        errors.push(`本机桥接: ${err?.message || '调用失败'}`);
      }
    }

    // Channel 4: No automatic channel succeeded -> trigger manual selectable text modal
    const reason = errors.join('；') || '剪贴板写入不可用';
    if (typeof onManualFallback === 'function') {
      onManualFallback(text, reason);
    }
    return { ok: false, channel: 'manual', reason };
  }

  async function copyForButton(rawText, btnEl, { copiedLabel = '已复制', failedLabel = '复制失败' } = {}) {
    const token = String(++opCounter);
    const origLabel = btnEl ? (btnEl.dataset.origLabel || btnEl.textContent || '') : '';
    if (btnEl) {
      btnEl.dataset.origLabel = origLabel;
      btnEl.dataset.copyToken = token;
    }

    const result = await copyText(rawText);

    if (btnEl && btnEl.isConnected && btnEl.dataset.copyToken === token) {
      btnEl.textContent = result.ok ? copiedLabel : failedLabel;
      btnEl.classList.toggle('copy-ok', result.ok);
      btnEl.classList.toggle('copy-fail', !result.ok);
      setTimeout(() => {
        if (btnEl.isConnected && btnEl.dataset.copyToken === token) {
          btnEl.textContent = origLabel;
          btnEl.classList.remove('copy-ok', 'copy-fail');
        }
      }, result.ok ? 1300 : 2000);
    }
    return result;
  }

  return {
    copyText,
    copyForButton,
  };
}
