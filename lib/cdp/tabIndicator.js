// AgentBrowserBridge - 标签页被控视觉标识（Tab Strip AI Control Indicator）
// 在浏览器的标签栏直接区分「AI 正在控制的页签」与用户日常页签：
// 1. 注入高辨识度 SVG Favicon 徽章（绿色 AI 实时徽章 / 琥珀色待验证告警徽章），无损暂存原 <link rel="icon"> 并在结束时恢复
// 2. 在 document.title 前追加短前缀（默认 `[AI] ` / 人工介入时 `[AI待验证] `），SPA 改标题自动保活，快照与文本提取自动剥离该前缀
// 3. 在页面最顶部绘制 2px 细微指示线 (#__abb_tab_edge)，截图时自动隐藏，不污染截图证据与 DOM 快照
// 4. 所有操作带崩溃兜底自愈定时器（autoExpireMs），即使进程被强杀也会自动还原页签标题与图标

const DEFAULT_TAB_PREFIX = '[AI] ';
const WARN_TAB_PREFIX = '[AI待验证] ';
const TAB_PREFIX_RE = /^\[AI(?:待验证|[^\]]{0,16})?\]\s*/;

function stripTabIndicatorPrefix(title) {
  let text = String(title || '');
  while (TAB_PREFIX_RE.test(text)) {
    text = text.replace(TAB_PREFIX_RE, '');
  }
  return text;
}

function buildBadgeFaviconSvg({ tone = 'ok' } = {}) {
  const isWarn = tone === 'warn';
  const gradStart = isWarn ? '#f59e0b' : '#10b981';
  const gradEnd = isWarn ? '#ef4444' : '#06b6d4';
  const ring = isWarn ? '#fef3c7' : '#d1fae5';
  const glyph = isWarn ? '!' : 'AI';
  const fontSize = isWarn ? '18' : '14';
  const textY = isWarn ? '22.5' : '21';

  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">',
    '<defs>',
    `<linearGradient id="g" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0%" stop-color="${gradStart}"/>`,
    `<stop offset="100%" stop-color="${gradEnd}"/>`,
    '</linearGradient>',
    '</defs>',
    `<rect x="1.5" y="1.5" width="29" height="29" rx="8" fill="url(#g)" stroke="${ring}" stroke-width="2"/>`,
    `<text x="15.5" y="${textY}" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,Arial,sans-serif" font-size="${fontSize}" font-weight="800" letter-spacing="-0.6" fill="#ffffff">${glyph}</text>`,
    `<circle cx="26" cy="6" r="4" fill="#ecfdf5" stroke="${gradStart}" stroke-width="1.5"/>`,
    '</svg>',
  ].join('');
}

function buildBadgeFaviconDataUrl({ tone = 'ok' } = {}) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(buildBadgeFaviconSvg({ tone }))}`;
}

function isTabIndicatorEnabled(cdp, options = {}) {
  const envVal = process.env.BROWSER_BRIDGE_TAB_INDICATOR;
  if (
    options.tabIndicator === false
    || cdp?.tabIndicator === false
    || envVal === '0'
    || envVal === 'false'
  ) {
    return false;
  }
  if (
    options.tabIndicator === true
    || options.tabIndicator === 'always'
    || cdp?.tabIndicator === true
    || envVal === '1'
    || envVal === 'true'
  ) {
    return true;
  }
  return !process.env.NODE_TEST_CONTEXT;
}

function buildInstallTabIndicatorScript(options = {}) {
  const tone = options.tone || 'ok';
  const prefix = typeof options.prefix === 'string' && options.prefix
    ? options.prefix
    : (tone === 'warn' ? WARN_TAB_PREFIX : DEFAULT_TAB_PREFIX);
  const label = typeof options.label === 'string' && options.label.trim()
    ? options.label.trim().slice(0, 48)
    : 'AI';
  const faviconUrl = options.faviconUrl || buildBadgeFaviconDataUrl({ tone });
  const allowBlank = Boolean(options.allowBlank);
  const autoExpireMs = Math.max(1000, Number(options.autoExpireMs) || 180000);

  const cfg = {
    tone,
    prefix,
    label,
    faviconUrl,
    allowBlank,
    autoExpireMs,
  };

  return `(() => {
    const cfg = ${JSON.stringify(cfg)};
    const PREFIX_RE = /^\\[AI(?:待验证|[^\\]]{0,16})?\\]\\s*/;
    function stripPrefix(t) {
      let s = String(t || '');
      while (PREFIX_RE.test(s)) s = s.replace(PREFIX_RE, '');
      return s;
    }
    function isIconLink(el) {
      if (!el || el.tagName !== 'LINK') return false;
      if (el.getAttribute('data-abb-tab-badge') === '1') return false;
      if (el.getAttribute('data-abb-tab-restore') === '1') return false;
      const rel = String(el.getAttribute('rel') || el.rel || '').toLowerCase();
      return /\\bicon\\b/.test(rel);
    }
    function ensureInstall() {
      if (typeof document === 'undefined') return { active: false, reason: 'no-document' };
      if (!cfg.allowBlank && typeof location !== 'undefined' && location.protocol && location.protocol !== 'http:' && location.protocol !== 'https:') {
        return { active: false, reason: 'non-http' };
      }
      const root = document.head || document.documentElement || document.body;
      if (!root) {
        if (typeof document.addEventListener === 'function' && !window.__abbTabIndicatorWaitReady) {
          window.__abbTabIndicatorWaitReady = true;
          document.addEventListener('DOMContentLoaded', () => {
            delete window.__abbTabIndicatorWaitReady;
            ensureInstall();
          }, { once: true });
        }
        return { active: false, reason: 'waiting-dom' };
      }

      let state = window.__abbTabIndicator;
      if (!state || !state.active) {
        state = {
          active: true,
          origTitle: stripPrefix(document.title || ''),
          stashedLinks: [],
          applying: false,
          expireTimer: null,
          observer: null,
          badgeLink: null,
          edgeEl: null,
          prefix: cfg.prefix,
          tone: cfg.tone,
          label: cfg.label,
          faviconUrl: cfg.faviconUrl,
        };
        window.__abbTabIndicator = state;
      } else {
        if (state.expireTimer) {
          clearTimeout(state.expireTimer);
          state.expireTimer = null;
        }
        state.prefix = cfg.prefix;
        state.tone = cfg.tone;
        state.label = cfg.label;
        state.faviconUrl = cfg.faviconUrl;
      }

      function stashExistingIcons(parent) {
        const links = parent.querySelectorAll ? [...parent.querySelectorAll('link')] : [];
        for (const el of links) {
          if (!isIconLink(el)) continue;
          if (!el.getAttribute('data-abb-orig-rel')) {
            el.setAttribute('data-abb-orig-rel', String(el.getAttribute('rel') || el.rel || 'icon'));
          }
          el.setAttribute('rel', 'abb-stashed-icon');
          try { el.rel = 'abb-stashed-icon'; } catch {}
          if (!state.stashedLinks.includes(el)) state.stashedLinks.push(el);
        }
        if (parent.querySelectorAll) {
          for (const oldRestore of [...parent.querySelectorAll('link[data-abb-tab-restore="1"]')]) {
            try { oldRestore.remove(); } catch {}
          }
        }
      }

      function applyBadgeAndTitle() {
        if (!state.active) return;
        const head = document.head || document.documentElement;
        if (!head) return;
        state.applying = true;
        try {
          stashExistingIcons(document);
          let badge = (document.querySelector && document.querySelector('link[data-abb-tab-badge="1"]')) || state.badgeLink;
          if (!badge) {
            badge = document.createElement('link');
            badge.setAttribute('rel', 'icon');
            badge.setAttribute('type', 'image/svg+xml');
            badge.setAttribute('data-abb-tab-badge', '1');
            try { badge.rel = 'icon'; badge.type = 'image/svg+xml'; } catch {}
          }
          badge.setAttribute('href', state.faviconUrl);
          try { badge.href = state.faviconUrl; } catch {}
          if (badge.parentNode !== head || head.lastElementChild !== badge) {
            head.appendChild(badge);
          }
          state.badgeLink = badge;

          const desiredTitle = state.origTitle ? (state.prefix + state.origTitle) : state.prefix.trim();
          if (String(document.title || '') !== desiredTitle) {
            document.title = desiredTitle;
          }

          const edgeHost = document.body || document.documentElement;
          if (edgeHost) {
            let edge = (document.getElementById && document.getElementById('__abb_tab_edge')) || state.edgeEl;
            if (!edge) {
              edge = document.createElement('div');
              edge.id = '__abb_tab_edge';
              edge.setAttribute('data-abb-ignore', 'true');
              edge.setAttribute('aria-hidden', 'true');
              edgeHost.appendChild(edge);
            } else if (!edge.parentNode) {
              edgeHost.appendChild(edge);
            }
            const grad = state.tone === 'warn'
              ? 'linear-gradient(90deg, #f59e0b 0%, #ef4444 100%)'
              : 'linear-gradient(90deg, #10b981 0%, #06b6d4 100%)';
            const glow = state.tone === 'warn'
              ? '0 0 8px rgba(245, 158, 11, 0.55)'
              : '0 0 8px rgba(16, 185, 129, 0.5)';
            edge.setAttribute('data-abb-tone', state.tone);
            edge.setAttribute('data-abb-label', state.label);
            edge.style.cssText = 'position:fixed;top:0;left:0;right:0;height:2px;pointer-events:none;z-index:2147483646;background:' + grad + ';box-shadow:' + glow + ';';
            state.edgeEl = edge;
          }
        } finally {
          state.applying = false;
        }
      }

      state.restore = function restoreTabIndicator() {
        if (!state.active && !window.__abbTabIndicator) return { restored: false };
        state.active = false;
        if (state.expireTimer) {
          clearTimeout(state.expireTimer);
          state.expireTimer = null;
        }
        if (state.observer) {
          try { state.observer.disconnect(); } catch {}
          state.observer = null;
        }
        if (document.querySelectorAll) {
          for (const badge of [...document.querySelectorAll('link[data-abb-tab-badge="1"]')]) {
            try { badge.remove(); } catch {}
          }
          for (const stashed of [...document.querySelectorAll('[data-abb-orig-rel]')]) {
            const origRel = stashed.getAttribute('data-abb-orig-rel') || 'icon';
            stashed.setAttribute('rel', origRel);
            try { stashed.rel = origRel; } catch {}
            stashed.removeAttribute('data-abb-orig-rel');
          }
        }
        for (const el of state.stashedLinks || []) {
          try {
            const origRel = el.getAttribute && el.getAttribute('data-abb-orig-rel');
            if (origRel) {
              el.setAttribute('rel', origRel);
              try { el.rel = origRel; } catch {}
              el.removeAttribute('data-abb-orig-rel');
            }
          } catch {}
        }
        const hadStashed = Array.isArray(state.stashedLinks) && state.stashedLinks.length > 0;
        if (!hadStashed && typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:')) {
          const head = document.head || document.documentElement;
          if (head && document.createElement) {
            try {
              const rLink = document.createElement('link');
              rLink.setAttribute('rel', 'icon');
              rLink.setAttribute('href', '/favicon.ico');
              rLink.setAttribute('data-abb-tab-restore', '1');
              rLink.onerror = () => { try { rLink.remove(); } catch {} };
              head.appendChild(rLink);
            } catch {}
          }
        }
        const edge = (document.getElementById && document.getElementById('__abb_tab_edge')) || state.edgeEl;
        if (edge) {
          try { edge.remove(); } catch {}
        }
        const cleanTitle = typeof state.origTitle === 'string' ? state.origTitle : stripPrefix(document.title || '');
        if (String(document.title || '') !== cleanTitle) {
          document.title = cleanTitle;
        }
        try { delete window.__abbTabIndicator; } catch { window.__abbTabIndicator = undefined; }
        return { restored: true, title: cleanTitle };
      };

      state.scheduleRelease = function scheduleRelease(ms) {
        if (!state.active) return { scheduled: false };
        if (state.expireTimer) {
          clearTimeout(state.expireTimer);
          state.expireTimer = null;
        }
        const delay = Math.max(50, Number(ms) || 1000);
        state.expireTimer = setTimeout(() => {
          try { state.restore(); } catch {}
        }, delay);
        return { scheduled: true, holdMs: delay };
      };

      applyBadgeAndTitle();

      if (!state.observer && typeof MutationObserver === 'function') {
        const watchTarget = document.head || document.documentElement;
        if (watchTarget) {
          state.observer = new MutationObserver((mutations) => {
            if (!state.active || state.applying) return;
            const cur = String(document.title || '');
            const expected = state.origTitle ? (state.prefix + state.origTitle) : state.prefix.trim();
            let needsReapply = cur !== expected;
            if (cur !== expected) {
              state.origTitle = stripPrefix(cur);
            }
            if (!needsReapply && mutations) {
              for (const m of mutations) {
                for (const n of m.addedNodes || []) {
                  if (isIconLink(n)) {
                    needsReapply = true;
                    break;
                  }
                }
                if (needsReapply) break;
              }
            }
            if (!needsReapply && document.querySelector && !document.querySelector('link[data-abb-tab-badge="1"]')) {
              needsReapply = true;
            }
            if (needsReapply) {
              applyBadgeAndTitle();
            }
          });
          try {
            state.observer.observe(watchTarget, { childList: true, subtree: true, characterData: true });
          } catch {}
        }
      }

      if (typeof document.addEventListener === 'function' && !state.domListenerAdded && document.readyState === 'loading') {
        state.domListenerAdded = true;
        document.addEventListener('DOMContentLoaded', () => {
          if (state.active) applyBadgeAndTitle();
        }, { once: true });
      }

      state.expireTimer = setTimeout(() => {
        try { state.restore(); } catch {}
      }, cfg.autoExpireMs);

      return {
        active: true,
        title: String(document.title || ''),
        origTitle: state.origTitle,
        tone: state.tone,
        prefix: state.prefix,
      };
    }
    return ensureInstall();
  })()`;
}

function buildClearTabIndicatorScript() {
  return `(() => {
    if (typeof document === 'undefined') return { restored: false };
    if (window.__abbTabIndicator && typeof window.__abbTabIndicator.restore === 'function') {
      return window.__abbTabIndicator.restore();
    }
    if (document.querySelectorAll) {
      for (const badge of [...document.querySelectorAll('link[data-abb-tab-badge="1"]')]) {
        try { badge.remove(); } catch {}
      }
      for (const stashed of [...document.querySelectorAll('[data-abb-orig-rel]')]) {
        const origRel = stashed.getAttribute('data-abb-orig-rel') || 'icon';
        stashed.setAttribute('rel', origRel);
        try { stashed.rel = origRel; } catch {}
        stashed.removeAttribute('data-abb-orig-rel');
      }
    }
    const edge = document.getElementById && document.getElementById('__abb_tab_edge');
    if (edge) {
      try { edge.remove(); } catch {}
    }
    const PREFIX_RE = /^\\[AI(?:待验证|[^\\]]{0,16})?\\]\\s*/;
    let cleanTitle = String(document.title || '');
    while (PREFIX_RE.test(cleanTitle)) cleanTitle = cleanTitle.replace(PREFIX_RE, '');
    if (String(document.title || '') !== cleanTitle) {
      document.title = cleanTitle;
    }
    return { restored: true, title: cleanTitle };
  })()`;
}

function buildScheduleReleaseScript(holdMs) {
  const delay = Math.max(50, Number(holdMs) || 1000);
  return `(() => {
    if (typeof window !== 'undefined' && window.__abbTabIndicator && typeof window.__abbTabIndicator.scheduleRelease === 'function') {
      return window.__abbTabIndicator.scheduleRelease(${delay});
    }
    return { scheduled: false };
  })()`;
}

async function removePersistedNewDocScript(cdp) {
  if (!cdp || !cdp._tabIndicatorScriptId || typeof cdp.send !== 'function') return;
  const identifier = cdp._tabIndicatorScriptId;
  cdp._tabIndicatorScriptId = null;
  try {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  } catch {}
}

async function installTabIndicator(cdp, options = {}) {
  if (!cdp || typeof cdp.eval !== 'function') return { active: false, reason: 'no-cdp' };
  try {
    const source = buildInstallTabIndicatorScript(options);
    const evalRes = await cdp.eval(source);
    const value = evalRes && evalRes.result ? evalRes.result.value : null;
    if (options.persistAcrossNavigation !== false && typeof cdp.send === 'function') {
      await removePersistedNewDocScript(cdp);
      try {
        const added = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source });
        if (added && added.identifier) {
          cdp._tabIndicatorScriptId = added.identifier;
        }
      } catch {}
    }
    cdp._tabIndicatorActive = Boolean(value && value.active) || Boolean(cdp._tabIndicatorScriptId);
    return value || { active: Boolean(cdp._tabIndicatorActive) };
  } catch (err) {
    return { active: false, error: err && err.message ? err.message : String(err) };
  }
}

async function updateTabIndicator(cdp, options = {}) {
  return installTabIndicator(cdp, options);
}

async function scheduleTabIndicatorRelease(cdp, holdMs = 15000) {
  if (!cdp) return { scheduled: false };
  await removePersistedNewDocScript(cdp);
  cdp._tabIndicatorActive = false;
  if (typeof cdp.eval !== 'function') return { scheduled: false };
  try {
    const res = await cdp.eval(buildScheduleReleaseScript(holdMs));
    return (res && res.result && res.result.value) || { scheduled: false };
  } catch {
    return { scheduled: false };
  }
}

async function clearTabIndicator(cdp) {
  if (!cdp) return { restored: false };
  await removePersistedNewDocScript(cdp);
  cdp._tabIndicatorActive = false;
  if (typeof cdp.eval !== 'function') return { restored: false };
  try {
    const res = await cdp.eval(buildClearTabIndicatorScript());
    return (res && res.result && res.result.value) || { restored: false };
  } catch {
    return { restored: false };
  }
}

module.exports = {
  DEFAULT_TAB_PREFIX,
  WARN_TAB_PREFIX,
  TAB_PREFIX_RE,
  stripTabIndicatorPrefix,
  buildBadgeFaviconSvg,
  buildBadgeFaviconDataUrl,
  isTabIndicatorEnabled,
  buildInstallTabIndicatorScript,
  buildClearTabIndicatorScript,
  buildScheduleReleaseScript,
  installTabIndicator,
  updateTabIndicator,
  scheduleTabIndicatorRelease,
  clearTabIndicator,
};
