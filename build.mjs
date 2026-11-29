import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, 'dist');
fs.mkdirSync(outDir, { recursive: true });

const jsResult = await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'app.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['es2022'],
  write: false,
});

const bundledJs = jsResult.outputFiles[0].text;
const css = fs.readFileSync(path.join(__dirname, 'src', 'styles.css'), 'utf-8');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Codex</title>
<style>${css}</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div id="topbarLeft" class="topbar-left">
      <span class="topbar-title">聊天</span>
    </div>
    <div class="topbar-actions">
      <button id="moreBtn" class="icon-btn hidden" title="更多操作">
        <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>
      </button>
      <button id="sessionsBtn" class="icon-btn" title="历史记录">
        <svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>
      </button>
      <button id="settingsBtn" class="icon-btn" title="设置">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.86 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>
      </button>
      <button id="newBtn" class="icon-btn" title="新对话">
        <svg viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
      </button>
    </div>
  </header>

  <div id="bannerBar" class="banner-bar hidden"></div>
  <div id="topMenuHost" class="top-menu-host hidden"></div>

  <main id="chatArea" class="chat-area">
    <div id="homeView" class="home-view">
      <div id="recentThreads" class="recent-threads"></div>
      <div class="home-center-mark" aria-hidden="true">
        <svg viewBox="0 0 64 64" fill="none">
          <path d="M22 46h22a11 11 0 0 0 1.9-21.84A14 14 0 0 0 19.2 21.5 10.5 10.5 0 0 0 22 46Z" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/>
          <path d="M24 31l4.5 3.5L24 38M31 38h6" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </div>
    </div>
    <div id="messages" class="messages hidden"></div>
  </main>

  <button id="scrollBottomBtn" class="scroll-bottom-btn hidden" title="回到底部">
    <svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12l7 7 7-7"/></svg>
  </button>

  <div id="approvalBar" class="approval-bar hidden"></div>

  <footer class="composer-wrap">
    <div id="autocompleteMenu" class="autocomplete-menu hidden"></div>
    <div id="floatingMenu" class="floating-menu hidden"></div>
    <div id="modeRow" class="mode-row hidden">
      <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M2 20h20"/></svg>
      <span>本地模式</span>
      <span id="rateInline" class="rate-inline"></span>
    </div>
    <div class="composer">
      <textarea id="promptInput" rows="1" placeholder="随心问点什么..."></textarea>
      <div class="composer-bar">
        <div class="composer-left">
          <button id="plusBtn" class="composer-icon-btn" title="插入引用或命令">
            <svg viewBox="0 0 24 24"><path d="M12 5v14"/><path d="M5 12h14"/></svg>
          </button>
          <button id="permBtn" class="perm-btn" title="应如何批准 Codex 操作?"></button>
        </div>
        <div class="composer-right">
          <button id="modelEffortBtn" class="model-effort-btn" title="选择模型和推理强度 (Ctrl+Shift+M 切换推理)"></button>
          <button id="stopBtn" class="circle-stop-btn hidden" title="中断当前生成">
            <svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.8" fill="currentColor" stroke="none"/></svg>
          </button>
          <button id="sendBtn" class="circle-send-btn" title="发送">
            <svg viewBox="0 0 24 24"><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/></svg>
          </button>
        </div>
      </div>
    </div>
  </footer>
</div>
<script>${bundledJs}</script>
</body>
</html>`;

const outPath = path.join(outDir, 'app.html');
fs.writeFileSync(outPath, html, 'utf-8');
console.log(`Built ${outPath} (${Buffer.byteLength(html, 'utf8')} bytes)`);
