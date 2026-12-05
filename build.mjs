import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, 'dist');
fs.mkdirSync(outDir, { recursive: true });

// A separately bundled file supports hosts that prohibit Node child processes.
const bundleArg = process.argv.find(arg => arg.startsWith('--bundle-file='));
const jsResult = bundleArg ? null : await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'app.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022'],
  write: false,
});

const bundledJs = bundleArg
  ? fs.readFileSync(path.resolve(bundleArg.slice('--bundle-file='.length)), 'utf8')
  : jsResult.outputFiles[0].text;
const css = fs.readFileSync(path.join(__dirname, 'src', 'styles.css'), 'utf-8');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Codex</title>
<script>
(function(){
  try {
    var root = document.documentElement;
    var existing = root.getAttribute('data-theme');
    if (existing !== 'light' && existing !== 'dark') {
      var dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      existing = dark ? 'dark' : 'light';
      root.setAttribute('data-theme', existing);
    }
    root.style.colorScheme = existing;
  } catch (e) {}
})();
</script>
<style>${css}</style>
</head>
<body>
<div id="appShell" class="shell app-booting">
  <header class="topbar">
    <div class="topbar-inner">
      <div id="topbarLeft" class="topbar-left">
        <span class="topbar-title">聊天</span>
      </div>
      <div class="topbar-actions" role="toolbar" aria-label="会话操作">
        <button id="sessionsBtn" class="icon-btn" title="历史记录" aria-haspopup="menu" aria-expanded="false">
          <svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
        </button>
        <button id="newBtn" class="icon-btn" title="新对话">
          <svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
        </button>
        <button id="moreBtn" class="icon-btn" title="更多操作与设置" aria-haspopup="menu" aria-expanded="false">
          <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>
        </button>
      </div>
    </div>
  </header>

  <div id="bannerBar" class="banner-bar hidden" role="status" aria-live="polite"></div>
  <div id="topMenuHost" class="top-menu-host hidden" role="dialog" aria-modal="false"></div>

  <main id="chatArea" class="chat-area">
    <div class="content-column">
      <div id="homeView" class="home-view">
        <div id="recentThreads" class="recent-threads"></div>
        <div class="home-center-mark" aria-hidden="true">
          <svg viewBox="0 0 64 64" fill="none">
            <path d="M22 46h22a11 11 0 0 0 1.9-21.84A14 14 0 0 0 19.2 21.5 10.5 10.5 0 0 0 22 46Z" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/>
            <path d="M24 31l4.5 3.5L24 38M31 38h6" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </div>
      </div>
      <div id="messages" class="messages hidden">
        <div id="loadOlderWrap" class="load-older-wrap hidden"></div>
        <div id="messagesList" class="messages-list"></div>
        <div id="liveStreamBlock" class="live-stream-block hidden"></div>
      </div>
    </div>
  </main>

  <button id="scrollBottomBtn" class="scroll-bottom-btn hidden" title="回到底部" aria-label="回到底部">
    <svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12l7 7 7-7"/></svg>
  </button>

  <div id="approvalBar" class="approval-bar hidden"></div>

  <footer class="composer-wrap">
    <div class="composer-column">
      <div id="autocompleteMenu" class="autocomplete-menu hidden" role="listbox"></div>
      <div id="floatingMenu" class="floating-menu hidden" role="menu"></div>
      <div id="modeRow" class="mode-row hidden">
        <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20"/></svg>
        <span>本地模式</span>
        <span id="rateInline" class="rate-inline"></span>
      </div>
      <div class="composer" id="composerBox">
        <div id="dropHint" class="drop-hint hidden">松开以上传图片 (PNG / JPEG / WebP)</div>
        <div id="draftAttachments" class="draft-attachments hidden"></div>
        <textarea id="promptInput" rows="1" placeholder="随心问点什么..."></textarea>
        <input id="imageFileInput" type="file" accept="image/png,image/jpeg,image/webp" multiple class="hidden" />
        <div class="composer-bar">
          <div class="composer-left">
            <button id="plusBtn" class="composer-icon-btn" title="插入引用或命令" aria-haspopup="menu" aria-expanded="false">
              <svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
            </button>
            <button id="permBtn" class="perm-btn" title="应如何批准 Codex 操作?" aria-haspopup="menu" aria-expanded="false"></button>
          </div>
          <div class="composer-right">
            <button id="modelEffortBtn" class="model-effort-btn" title="选择模型和推理强度 (Ctrl+Shift+M 切换推理)" aria-haspopup="menu" aria-expanded="false"></button>
            <button id="stopBtn" class="circle-stop-btn hidden" title="中断当前生成" aria-label="中断当前生成">
              <svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.8" fill="currentColor" stroke="none"/></svg>
            </button>
            <button id="sendBtn" class="circle-send-btn" title="发送" aria-label="发送">
              <svg viewBox="0 0 24 24"><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/></svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  </footer>
  <div id="imageLightbox" class="lightbox-overlay hidden" role="dialog" aria-modal="true" aria-label="图片预览">
    <div class="lightbox-head">
      <span id="lightboxTitle" class="lightbox-title"></span>
      <button id="lightboxCloseBtn" class="icon-btn" title="关闭预览 (Esc)" aria-label="关闭预览">✕</button>
    </div>
    <div id="lightboxStage" class="lightbox-stage"></div>
  </div>
  <div id="linkHoverCard" class="link-hover-card hidden" role="dialog" aria-label="链接详情"></div>
  <div id="manualCopyModal" class="manual-copy-modal hidden" role="dialog" aria-modal="true" aria-label="手动复制内容">
    <div class="manual-copy-card">
      <div class="manual-copy-head">
        <span class="manual-copy-title">剪贴板写入受限，请手动复制</span>
        <button id="manualCopyCloseBtn" class="icon-btn" title="关闭 (Esc)" aria-label="关闭">✕</button>
      </div>
      <div id="manualCopyReason" class="manual-copy-reason"></div>
      <textarea id="manualCopyText" class="manual-copy-textarea" readonly rows="6"></textarea>
      <div class="manual-copy-actions">
        <button id="manualCopySelectBtn" type="button" class="btn-sm primary">全选文本</button>
        <button id="manualCopyDismissBtn" type="button" class="btn-sm">关闭</button>
      </div>
    </div>
  </div>
</div>
<script>${bundledJs}</script>
</body>
</html>`;

const outPath = path.join(outDir, 'app.html');
fs.writeFileSync(outPath, html, 'utf-8');
console.log(`Built ${outPath} (${Buffer.byteLength(html, 'utf8')} bytes)`);
