import MarkdownIt from 'markdown-it';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugifyHeading(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '') || 'section';
}

/**
 * Classify link hrefs into: web (http/https/mailto), anchor (#...), file (workspace paths), or unsafe.
 */
export function classifyHref(rawHref) {
  const href = String(rawHref || '').trim();
  if (!href) return { kind: 'unsafe', href: '' };

  // Block dangerous schemes explicitly
  if (/^(javascript|vbscript|data):/i.test(href)) {
    return { kind: 'unsafe', href };
  }
  if (href.startsWith('#')) {
    return { kind: 'anchor', href, anchor: href.slice(1) };
  }
  if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
    return { kind: 'web', href };
  }

  // Workspace/local file paths (Windows C:\..., file:///..., relative ./..., or file.ext:line)
  let cleanPath = href;
  if (/^file:\/\//i.test(cleanPath)) {
    try {
      const url = new URL(cleanPath);
      const localPath = decodeURIComponent(url.pathname) + url.hash;
      cleanPath = url.hostname && url.hostname !== 'localhost'
        ? `//${url.hostname}${localPath}`
        : localPath.replace(/^\/([a-zA-Z]:[\/])/, '$1');
    } catch {
      // Keep malformed URLs inspectable without throwing during Markdown rendering.
      cleanPath = cleanPath.replace(/^file:\/\//i, '');
    }
  }
  let line = '';
  let col = '';
  const lineHashMatch = cleanPath.match(/^(.*?)#L(\d+)(?:-L?\d+)?$/i);
  const lineColonMatch = !lineHashMatch ? cleanPath.match(/^(.*?):(\d+)(?::(\d+))?$/) : null;
  if (lineHashMatch) {
    cleanPath = lineHashMatch[1];
    line = lineHashMatch[2];
  } else if (lineColonMatch) {
    cleanPath = lineColonMatch[1];
    line = lineColonMatch[2];
    col = lineColonMatch[3] || '';
  }

  const looksLikeFile =
    /^file:\/\//i.test(href) ||
    /^[a-zA-Z]:[\\/]/.test(cleanPath) ||
    cleanPath.startsWith('./') ||
    cleanPath.startsWith('../') ||
    cleanPath.startsWith('/') ||
    /[\\/]/.test(cleanPath) ||
    /\.[a-zA-Z0-9]{1,8}$/.test(cleanPath);

  if (looksLikeFile) {
    return { kind: 'file', href, filePath: cleanPath, line, col };
  }
  return { kind: 'unsafe', href };
}

/**
 * Fix unclosed fenced code blocks temporarily while streaming so Markdown renders cleanly.
 */
function normalizeStreamingMarkdown(src) {
  const text = String(src || '');
  const fenceMatches = text.match(/^(`{3,}|~{3,})/gm);
  if (!fenceMatches || fenceMatches.length % 2 === 0) return text;
  const lastFence = fenceMatches[fenceMatches.length - 1];
  const fenceChar = lastFence[0];
  return `${text}\n${fenceChar.repeat(Math.max(3, lastFence.length))}`;
}

function sanitizeScopeId(scopeId) {
  const raw = String(scopeId || 'msg').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return raw || 'msg';
}

export function createMarkdownRenderer() {
  let activeScopeId = 'msg';
  let activeCodeCounter = 0;
  let activeCodeStore = null;
  let activeHeadingCounts = null;
  const headingSlugCounts = new Map();

  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: true,
    typographer: false,
  });

  // Enable GFM tables and strikethrough (enabled by default in markdown-it, keep explicit)
  md.enable(['table', 'strikethrough', 'linkify']);

  // Allow file/relative links through validateLink so our renderer handles classification safely
  const defaultValidateLink = md.validateLink.bind(md);
  md.validateLink = (url) => {
    const info = classifyHref(url);
    if (info.kind === 'unsafe') return false;
    if (info.kind === 'file' || info.kind === 'anchor') return true;
    return defaultValidateLink(url);
  };

  // Heading anchor slugs scoped per block & deduplicated across answer
  md.core.ruler.after('inline', 'sk_heading_anchors', (state) => {
    const counts = activeHeadingCounts || headingSlugCounts;
    const domScope = sanitizeScopeId(activeScopeId);
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i].type === 'heading_open' && tokens[i + 1]?.type === 'inline') {
        const rawText = tokens[i + 1].content || '';
        const base = slugifyHeading(rawText);
        const count = (counts.get(base) || 0) + 1;
        counts.set(base, count);
        const slug = count === 1 ? base : `${base}-${count}`;
        tokens[i].attrSet('id', `md-h-${domScope}-${slug}`);
        tokens[i].attrSet('data-md-anchor', slug);
        tokens[i].attrSet('data-md-anchor-base', base);
      }
    }
  });

  // Task list checkboxes (`- [ ] ...`, `- [x] ...`) without raw HTML
  md.core.ruler.after('inline', 'sk_task_lists', (state) => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i += 1) {
      const openTok = tokens[i - 2];
      const paraTok = tokens[i - 1];
      const inlineTok = tokens[i];
      if (
        openTok?.type === 'list_item_open' &&
        paraTok?.type === 'paragraph_open' &&
        inlineTok?.type === 'inline' &&
        Array.isArray(inlineTok.children) &&
        inlineTok.children.length > 0
      ) {
        const first = inlineTok.children[0];
        if (first?.type === 'text') {
          const m = first.content.match(/^\[([ xX])\]\s+/);
          if (m) {
            const checked = m[1].toLowerCase() === 'x';
            first.content = first.content.slice(m[0].length);
            openTok.attrJoin('class', 'md-task-item');
            const cbToken = new state.Token('html_inline', '', 0);
            // Safe fixed markup generated by our own token rule, never user HTML
            cbToken.content = `<input type="checkbox" class="md-task-cb" disabled${checked ? ' checked' : ''} />`;
            inlineTok.children.unshift(cbToken);
          }
        }
      }
    }
  });

  // Wrap tables in horizontal scroll container so wide tables never blow out the panel
  md.renderer.rules.table_open = () => '<div class="md-table-wrap" tabindex="0" role="region" aria-label="表格"><table>';
  md.renderer.rules.table_close = () => '</table></div>';

  // Link metadata attributes for LinkController
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const rawHref = token.attrGet('href') || '';
    const info = classifyHref(rawHref);
    if (info.kind === 'unsafe') {
      token.attrSet('href', '#');
      token.attrSet('data-link-kind', 'unsafe');
    } else if (info.kind === 'web') {
      token.attrSet('href', info.href);
      token.attrSet('data-link-kind', 'web');
      token.attrSet('data-href', info.href);
    } else if (info.kind === 'anchor') {
      token.attrSet('href', info.href);
      token.attrSet('data-link-kind', 'anchor');
      token.attrSet('data-anchor', info.anchor);
    } else if (info.kind === 'file') {
      token.attrSet('href', '#');
      token.attrSet('data-link-kind', 'file');
      token.attrSet('data-file-path', info.filePath);
      if (info.line) token.attrSet('data-file-line', info.line);
      if (info.col) token.attrSet('data-file-col', info.col);
    }
    token.attrJoin('class', 'md-link');
    return self.renderToken(tokens, idx, options);
  };

  function renderCodeBlockHtml(codeText, langLabel) {
    const codeId = `${activeScopeId}_c_${++activeCodeCounter}`;
    if (activeCodeStore) {
      activeCodeStore.set(codeId, codeText);
    }
    const cleanLang = escapeHtml(String(langLabel || '').trim().split(/\s+/)[0] || '');
    return `<div class="md-code-block">
      <div class="md-code-head">
        <span class="md-code-lang">${cleanLang || 'text'}</span>
        <button type="button" class="md-code-copy" data-copy-code="${escapeHtml(codeId)}">复制代码</button>
      </div>
      <pre class="md-code-pre" tabindex="0" role="region" aria-label="代码"><code>${escapeHtml(codeText)}</code></pre>
    </div>`;
  }

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx];
    return renderCodeBlockHtml(token.content || '', token.info || '');
  };

  md.renderer.rules.code_block = (tokens, idx) => {
    const token = tokens[idx];
    return renderCodeBlockHtml(token.content || '', '');
  };

  function render(
    rawMarkdown,
    { scopeId = 'msg', headingCounts = null, isStreaming = false, codeStore = null } = {},
  ) {
    const raw = String(rawMarkdown || '');
    if (!raw) return '';
    activeScopeId = scopeId;
    activeCodeCounter = 0;
    activeCodeStore = codeStore;
    activeHeadingCounts = headingCounts instanceof Map ? headingCounts : null;
    if (!activeHeadingCounts) headingSlugCounts.clear();

    const input = isStreaming ? normalizeStreamingMarkdown(raw) : raw;
    try {
      return md.render(input);
    } catch {
      return `<pre class="md-code-pre"><code>${escapeHtml(raw)}</code></pre>`;
    } finally {
      activeCodeStore = null;
      activeHeadingCounts = null;
    }
  }

  return {
    render,
    classifyHref,
  };
}
