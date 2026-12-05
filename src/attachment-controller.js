function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsDataUrlAndDims(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const probe = new Image();
      probe.onload = () => resolve({ dataUrl, width: probe.naturalWidth || 0, height: probe.naturalHeight || 0 });
      probe.onerror = () => resolve({ dataUrl, width: 0, height: 0 });
      probe.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export const MAX_ATTACHMENTS = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const SUPPORTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * Manages per-thread composer image drafts, upload lifecycle, controlled historical
 * preview caching, and lightbox viewing.
 */
export function createAttachmentController({
  callTool,
  getInputEl,
  getDraftBoxEl,
  getLightboxEls,
  onErrorBanner,
  onDraftChanged,
  onPreviewLoaded,
  autoResizeInput,
}) {
  const draftsByThread = new Map();
  const attachmentPreviewCache = new Map(); // attachmentId -> { status, dataUrl, reason, name }
  const inflightPreviewRequests = new Map();

  let currentDraftKey = '__new__';
  let draftAttachments = [];
  let localCounter = 0;
  let lightboxRestoreEl = null;

  function getKey(threadId) {
    return String(threadId || '').trim() || '__new__';
  }

  function revokePreview(att) {
    if (att?.previewUrl && att.previewUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(att.previewUrl);
      } catch {}
    }
  }

  function saveActiveDraft(key = currentDraftKey) {
    const input = getInputEl();
    draftsByThread.set(key, {
      text: input ? input.value : '',
      attachments: draftAttachments.map((a) => ({ ...a })),
    });
  }

  function switchThread(nextThreadId) {
    const nextKey = getKey(nextThreadId);
    if (nextKey === currentDraftKey) return;
    saveActiveDraft(currentDraftKey);
    currentDraftKey = nextKey;
    const saved = draftsByThread.get(nextKey);
    const input = getInputEl();
    if (input) {
      input.value = saved ? saved.text : '';
      autoResizeInput?.();
    }
    draftAttachments = saved ? saved.attachments.map((a) => ({ ...a })) : [];
    renderDraftBar();
    onDraftChanged?.();
  }

  function updateKeyOnNewThreadCreated(newThreadId) {
    currentDraftKey = getKey(newThreadId);
  }

  function renderDraftBar() {
    const box = getDraftBoxEl();
    if (!box) return;
    if (!draftAttachments.length) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = draftAttachments.map((att) => {
      const dimText = att.width && att.height ? `${att.width}×${att.height}` : formatBytes(att.sizeBytes);
      const subText = att.status === 'processing'
        ? '处理中...'
        : (att.status === 'error' ? (att.error || '上传失败') : dimText);
      const statusCls = att.status === 'processing' ? 'processing' : (att.status === 'error' ? 'error' : '');
      return `
        <div class="attach-chip ${statusCls}" data-draft-id="${esc(att.localId)}" title="${esc(att.error ? `${att.name}: ${att.error}` : att.name)}">
          ${att.previewUrl ? `<img class="attach-thumb" src="${esc(att.previewUrl)}" alt="${esc(att.name)}" data-preview-draft="${esc(att.localId)}" />` : ''}
          <div class="attach-meta">
            <span class="attach-name">${esc(att.name)}</span>
            <span class="attach-sub">${esc(subText)}</span>
          </div>
          <button type="button" class="attach-remove" data-remove-draft="${esc(att.localId)}" title="移除图片" aria-label="移除图片">✕</button>
        </div>
      `;
    }).join('');

    box.querySelectorAll('[data-preview-draft]').forEach((img) => {
      img.onclick = (e) => {
        e.stopPropagation();
        const att = draftAttachments.find((a) => a.localId === img.dataset.previewDraft);
        if (att?.previewUrl) openLightbox(att.previewUrl, att.name, img);
      };
    });
    box.querySelectorAll('[data-remove-draft]').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        removeAttachment(btn.dataset.removeDraft);
      };
    });
  }

  function removeAttachment(localId) {
    const idx = draftAttachments.findIndex((a) => a.localId === localId);
    if (idx === -1) return;
    const [removed] = draftAttachments.splice(idx, 1);
    revokePreview(removed);
    saveActiveDraft(currentDraftKey);
    renderDraftBar();
    onDraftChanged?.();
  }

  function mutateAttachment(targetKey, localId, updater) {
    if (targetKey === currentDraftKey) {
      const item = draftAttachments.find((a) => a.localId === localId);
      if (!item) return;
      updater(item);
      saveActiveDraft(targetKey);
      renderDraftBar();
      onDraftChanged?.();
      return;
    }
    const saved = draftsByThread.get(targetKey);
    const item = saved?.attachments?.find((a) => a.localId === localId);
    if (item) updater(item);
  }

  async function addImageFiles(fileList) {
    const files = Array.from(fileList || []).filter(Boolean);
    if (!files.length) return;
    const targetKey = currentDraftKey;
    const skipped = [];

    for (const file of files) {
      const mime = String(file.type || '').toLowerCase();
      const extAllowed = /\.(png|jpe?g|webp)$/i.test(file.name || '');
      const isSupported = SUPPORTED_IMAGE_MIMES.has(mime) || (!mime && extAllowed);
      if (!isSupported) {
        skipped.push(`${file.name || '文件'}（仅支持 PNG / JPEG / WebP）`);
        continue;
      }
      if (draftAttachments.length >= MAX_ATTACHMENTS) {
        skipped.push(`单条消息最多 ${MAX_ATTACHMENTS} 张图片`);
        break;
      }
      if (file.size > MAX_IMAGE_BYTES) {
        skipped.push(`${file.name || '图片'} 超过 5 MB 上限`);
        continue;
      }

      const localId = `draft_${++localCounter}`;
      let previewUrl = '';
      try {
        previewUrl = URL.createObjectURL(file);
      } catch {
        previewUrl = '';
      }

      const draftItem = {
        localId,
        attachmentId: '',
        name: file.name || `screenshot-${localCounter}.png`,
        mimeType: mime || (/\.jpe?g$/i.test(file.name) ? 'image/jpeg' : /\.webp$/i.test(file.name) ? 'image/webp' : 'image/png'),
        sizeBytes: file.size || 0,
        width: 0,
        height: 0,
        previewUrl,
        status: 'processing',
        error: '',
      };
      draftAttachments.push(draftItem);
      saveActiveDraft(targetKey);
      renderDraftBar();
      onDraftChanged?.();

      (async () => {
        try {
          const { dataUrl, width, height } = await readFileAsDataUrlAndDims(file);
          const uploaded = await callTool(
            'app_codex_upload_image',
            {
              name: draftItem.name,
              mimeType: draftItem.mimeType,
              dataBase64: dataUrl,
              width,
              height,
            },
            { manualApply: true, silent: true },
          );
          mutateAttachment(targetKey, localId, (item) => {
            item.attachmentId = uploaded.attachmentId;
            item.mimeType = uploaded.mimeType || item.mimeType;
            item.sizeBytes = uploaded.sizeBytes || item.sizeBytes;
            item.width = width;
            item.height = height;
            item.status = 'ready';
            item.error = '';
          });
          if (uploaded?.attachmentId && dataUrl) {
            attachmentPreviewCache.set(uploaded.attachmentId, {
              status: 'ready',
              dataUrl,
              name: draftItem.name,
              reason: '',
            });
          }
        } catch (err) {
          mutateAttachment(targetKey, localId, (item) => {
            item.status = 'error';
            item.error = err?.message || '处理失败';
          });
        }
      })();
    }

    if (skipped.length) {
      onErrorBanner?.(`已跳过部分附件: ${skipped.join('；')}`);
    }
  }

  function snapshotAndClear() {
    const snap = {
      key: currentDraftKey,
      attachments: draftAttachments.map((a) => ({ ...a })),
    };
    draftAttachments = [];
    draftsByThread.delete(currentDraftKey);
    renderDraftBar();
    onDraftChanged?.();
    return snap;
  }

  function restoreSnapshot(snap, { keepRevoking = false } = {}) {
    if (!snap) return;
    if (keepRevoking) {
      for (const a of snap.attachments) revokePreview(a);
      return;
    }
    if (snap.attachments.length > 0 && draftAttachments.length === 0) {
      draftAttachments = snap.attachments;
      saveActiveDraft(currentDraftKey);
      renderDraftBar();
      onDraftChanged?.();
    }
  }

  function releaseSnapshot(snap) {
    for (const a of snap?.attachments || []) revokePreview(a);
  }

  function getStatusSummary() {
    const hasProcessing = draftAttachments.some((a) => a.status === 'processing');
    const hasError = draftAttachments.some((a) => a.status === 'error');
    const readyList = draftAttachments.filter((a) => a.status === 'ready' && a.attachmentId);
    return {
      hasProcessing,
      hasError,
      readyList,
      readyIds: readyList.map((a) => a.attachmentId),
      totalCount: draftAttachments.length,
    };
  }

  function ensurePreview(att) {
    if (!att?.id || !att.previewAvailable) return;
    if (attachmentPreviewCache.has(att.id) || inflightPreviewRequests.has(att.id)) return;
    attachmentPreviewCache.set(att.id, { status: 'loading', dataUrl: '', reason: '', name: att.name });
    const req = callTool(
      'app_codex_get_attachment_preview',
      { attachmentId: att.id },
      { manualApply: true, silent: true },
    )
      .then((res) => {
        if (res?.available && res?.dataUrl) {
          attachmentPreviewCache.set(att.id, {
            status: 'ready',
            dataUrl: res.dataUrl,
            name: res.name || att.name,
            reason: '',
          });
        } else {
          attachmentPreviewCache.set(att.id, {
            status: 'unavailable',
            dataUrl: '',
            name: att.name,
            reason: res?.reason || '图片不可用',
          });
        }
        onPreviewLoaded?.();
      })
      .catch((err) => {
        attachmentPreviewCache.set(att.id, {
          status: 'unavailable',
          dataUrl: '',
          name: att.name,
          reason: err?.message || '加载失败',
        });
        onPreviewLoaded?.();
      })
      .finally(() => {
        inflightPreviewRequests.delete(att.id);
      });
    inflightPreviewRequests.set(att.id, req);
  }

  function getCachedPreview(attachmentId) {
    return attachmentPreviewCache.get(attachmentId) || null;
  }

  function openLightbox(src, title = '图片预览', triggerEl = null) {
    const { box, stage, titleEl, closeBtn } = getLightboxEls();
    if (!box || !stage || !src) return;
    lightboxRestoreEl = triggerEl || document.activeElement;
    if (titleEl) titleEl.textContent = title || '图片预览';
    stage.innerHTML = `<img src="${esc(src)}" alt="${esc(title || '预览图片')}" />`;
    box.classList.remove('hidden');
    requestAnimationFrame(() => closeBtn?.focus?.());
  }

  function closeLightbox() {
    const { box, stage } = getLightboxEls();
    if (!box || box.classList.contains('hidden')) return;
    box.classList.add('hidden');
    if (stage) stage.innerHTML = '';
    if (lightboxRestoreEl && typeof lightboxRestoreEl.focus === 'function' && lightboxRestoreEl.isConnected) {
      lightboxRestoreEl.focus();
    }
    lightboxRestoreEl = null;
  }

  function isLightboxOpen() {
    const { box } = getLightboxEls();
    return Boolean(box && !box.classList.contains('hidden'));
  }

  return {
    getCurrentDraftKey: () => currentDraftKey,
    saveActiveDraft,
    switchThread,
    updateKeyOnNewThreadCreated,
    renderDraftBar,
    addImageFiles,
    removeAttachment,
    snapshotAndClear,
    restoreSnapshot,
    releaseSnapshot,
    getStatusSummary,
    ensurePreview,
    getCachedPreview,
    openLightbox,
    closeLightbox,
    isLightboxOpen,
  };
}
