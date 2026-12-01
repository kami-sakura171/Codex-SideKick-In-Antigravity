import {
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

/**
 * Compute perceived relative luminance (0..1) from hex or rgb/rgba color strings.
 * Returns null if the color string cannot be parsed.
 */
function parseRelativeLuminance(colorStr) {
  const s = String(colorStr || '').trim();
  if (!s) return null;

  let r;
  let g;
  let b;
  const hexMatch = s.match(/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
  if (hexMatch) {
    let hex = hexMatch[1];
    if (hex.length === 3 || hex.length === 4) {
      hex = hex
        .slice(0, 3)
        .split('')
        .map((c) => c + c)
        .join('');
    }
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
  } else {
    const rgbMatch = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
    if (!rgbMatch) return null;
    r = Number(rgbMatch[1]);
    g = Number(rgbMatch[2]);
    b = Number(rgbMatch[3]);
  }

  if (![r, g, b].every(Number.isFinite)) return null;
  const toLinear = (v) => {
    const n = Math.max(0, Math.min(255, v)) / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * Inspect whether VS Code host CSS variables / classes are already present on document.
 */
export function detectVscodeDomTheme(doc = document, win = window) {
  const root = doc?.documentElement;
  const body = doc?.body;
  if (!root || !win?.getComputedStyle) return null;

  const bodyCls = body?.classList;
  const themeKind = root.getAttribute('data-vscode-theme-kind') || body?.getAttribute('data-vscode-theme-kind') || '';
  const highContrast = Boolean(
    bodyCls?.contains('vscode-high-contrast') ||
    bodyCls?.contains('vscode-high-contrast-light') ||
    /high-contrast/i.test(themeKind),
  );

  if (bodyCls?.contains('vscode-light') || /vscode-light/i.test(themeKind) || bodyCls?.contains('vscode-high-contrast-light')) {
    return { theme: 'light', highContrast };
  }
  if (bodyCls?.contains('vscode-dark') || bodyCls?.contains('vscode-high-contrast') || /vscode-dark|vscode-high-contrast/i.test(themeKind)) {
    return { theme: 'dark', highContrast };
  }

  const cs = win.getComputedStyle(root);
  const vsBg =
    cs.getPropertyValue('--vscode-sideBar-background').trim() ||
    cs.getPropertyValue('--vscode-editor-background').trim();
  const lum = parseRelativeLuminance(vsBg);
  if (lum !== null) {
    return { theme: lum > 0.5 ? 'light' : 'dark', highContrast };
  }
  return null;
}

/**
 * Resolve theme preference in priority order:
 * 1. HostContext styles background luminance / explicit HostContext theme
 * 2. VS Code DOM variables / classes if injected
 * 3. System `prefers-color-scheme` fallback
 */
export function resolveThemeDecision(hostContext, { doc = document, win = window } = {}) {
  const ctx = hostContext && typeof hostContext === 'object' ? hostContext : {};
  const vars = ctx.styles?.variables && typeof ctx.styles.variables === 'object' ? ctx.styles.variables : {};
  const domVscode = detectVscodeDomTheme(doc, win);

  let theme = null;
  if (ctx.theme === 'light' || ctx.theme === 'dark') {
    theme = ctx.theme;
  } else {
    const hostBgLum = parseRelativeLuminance(vars['--color-background-primary']);
    if (hostBgLum !== null) {
      theme = hostBgLum > 0.5 ? 'light' : 'dark';
    }
  }

  if (!theme && domVscode?.theme) {
    theme = domVscode.theme;
  }

  if (!theme && typeof win?.matchMedia === 'function') {
    try {
      theme = win.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch {
      theme = 'dark';
    }
  }

  const resolvedTheme = theme === 'light' ? 'light' : 'dark';
  const highContrast = Boolean(
    domVscode?.highContrast ||
    ctx.highContrast === true ||
    /high-contrast/i.test(String(ctx.themeName || ctx.colorTheme || '')),
  );

  return {
    theme: resolvedTheme,
    highContrast,
    hasHostTheme: ctx.theme === 'light' || ctx.theme === 'dark',
    variables: vars,
    fontCss: typeof ctx.styles?.css?.fonts === 'string' ? ctx.styles.css.fonts : '',
  };
}

/**
 * Create a self-contained host theme controller that tracks applied variables so
 * switching themes removes stale host overrides cleanly without resetting UI state.
 */
export function createThemeController({ doc = document, win = window } = {}) {
  const root = doc.documentElement;
  const appliedVarKeys = new Set();
  let lastFullContext = {};
  let lastAppliedFontCss = '';
  let lastTheme = '';

  function syncHostVariables(nextVars = {}) {
    const cleanEntries = {};
    for (const [key, val] of Object.entries(nextVars)) {
      if (typeof key === 'string' && key.startsWith('--') && val !== undefined && val !== null && String(val).trim() !== '') {
        cleanEntries[key] = String(val);
      }
    }

    // Remove previously set variables no longer present in the new theme
    for (const oldKey of Array.from(appliedVarKeys)) {
      if (!Object.prototype.hasOwnProperty.call(cleanEntries, oldKey)) {
        root.style.removeProperty(oldKey);
        appliedVarKeys.delete(oldKey);
      }
    }

    if (Object.keys(cleanEntries).length > 0) {
      applyHostStyleVariables(cleanEntries, root);
      for (const key of Object.keys(cleanEntries)) {
        appliedVarKeys.add(key);
      }
    }
  }

  function applyContext(partialOrFullCtx, app = null) {
    const sdkCtx = typeof app?.getHostContext === 'function' ? app.getHostContext() : null;
    const nextVariables =
      partialOrFullCtx?.styles?.variables ??
      sdkCtx?.styles?.variables ??
      lastFullContext.styles?.variables ??
      {};
    const nextFontCss =
      partialOrFullCtx?.styles?.css?.fonts ??
      sdkCtx?.styles?.css?.fonts ??
      lastFullContext.styles?.css?.fonts ??
      '';
    const mergedCtx = {
      ...lastFullContext,
      ...(sdkCtx || {}),
      ...(partialOrFullCtx || {}),
      styles: {
        ...(lastFullContext.styles || {}),
        ...(sdkCtx?.styles || {}),
        ...(partialOrFullCtx?.styles || {}),
        variables: { ...nextVariables },
        css: {
          ...(lastFullContext.styles?.css || {}),
          ...(sdkCtx?.styles?.css || {}),
          ...(partialOrFullCtx?.styles?.css || {}),
          ...(nextFontCss ? { fonts: nextFontCss } : {}),
        },
      },
    };
    lastFullContext = mergedCtx;

    const decision = resolveThemeDecision(mergedCtx, { doc, win });
    if (decision.theme !== lastTheme) {
      applyDocumentTheme(decision.theme);
      lastTheme = decision.theme;
    } else if (root.getAttribute('data-theme') !== decision.theme) {
      applyDocumentTheme(decision.theme);
    }
    root.style.colorScheme = decision.theme;
    if (decision.highContrast) {
      root.setAttribute('data-high-contrast', 'true');
    } else {
      root.removeAttribute('data-high-contrast');
    }

    // Always re-sync variables even if light/dark polarity didn't change
    syncHostVariables(decision.variables);

    if (decision.fontCss && decision.fontCss !== lastAppliedFontCss) {
      applyHostFonts(decision.fontCss);
      lastAppliedFontCss = decision.fontCss;
    }

    return {
      ...decision,
      appliedVariableCount: appliedVarKeys.size,
    };
  }

  function attach(app) {
    // 1. Register host context change listener BEFORE connect()
    if (app) {
      const prevHandler = app.onhostcontextchanged;
      app.onhostcontextchanged = (ctx) => {
        applyContext(ctx, app);
        if (typeof prevHandler === 'function') prevHandler(ctx);
      };
    }

    // 2. Listen for OS theme changes ONLY as fallback when host does not specify theme
    let mql = null;
    const onSystemChange = () => {
      const current = resolveThemeDecision(lastFullContext, { doc, win });
      if (!current.hasHostTheme) {
        applyContext({}, app);
      }
    };
    if (typeof win?.matchMedia === 'function') {
      try {
        mql = win.matchMedia('(prefers-color-scheme: dark)');
        mql.addEventListener?.('change', onSystemChange);
      } catch {
        // ignore older environments
      }
    }

    // Apply initial fallback immediately so root already has valid theme attributes
    applyContext({}, app);

    return {
      applyInitialFromApp: () => applyContext(app?.getHostContext?.() || {}, app),
      applyContext: (ctx) => applyContext(ctx, app),
      getAppliedKeys: () => Array.from(appliedVarKeys),
      dispose: () => {
        mql?.removeEventListener?.('change', onSystemChange);
      },
    };
  }

  return {
    attach,
    applyContext,
    getAppliedKeys: () => Array.from(appliedVarKeys),
  };
}
