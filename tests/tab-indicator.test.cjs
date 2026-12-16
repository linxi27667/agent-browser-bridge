const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'abb-tab-indicator-'));
process.env.BROWSER_BRIDGE_LOCK_DIR = path.join(tempRoot, 'locks');

test.after(() => {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
});

const cdp = require('../lib/cdp');

function createMockDom({ title = '原页面标题', protocol = 'https:', withOriginalIcon = true } = {}) {
  const timers = new Map();
  let nextTimerId = 1;
  let observerCallback = null;

  function makeElement(tagName) {
    const attrs = new Map();
    const children = [];
    const el = {
      tagName: tagName.toUpperCase(),
      id: '',
      parentNode: null,
      children,
      style: { cssText: '' },
      rel: '',
      href: '',
      type: '',
      onerror: null,
      get lastElementChild() {
        return children.length ? children[children.length - 1] : null;
      },
      setAttribute(name, val) {
        const key = String(name);
        attrs.set(key, String(val));
        if (key === 'rel') el.rel = String(val);
        if (key === 'href') el.href = String(val);
        if (key === 'type') el.type = String(val);
        if (key === 'id') el.id = String(val);
      },
      getAttribute(name) {
        const key = String(name);
        if (attrs.has(key)) return attrs.get(key);
        if (key === 'rel' && el.rel) return el.rel;
        if (key === 'href' && el.href) return el.href;
        if (key === 'id' && el.id) return el.id;
        return null;
      },
      hasAttribute(name) {
        return attrs.has(String(name));
      },
      removeAttribute(name) {
        attrs.delete(String(name));
      },
      appendChild(child) {
        if (child.parentNode && child.parentNode !== el) {
          const idx = child.parentNode.children.indexOf(child);
          if (idx >= 0) child.parentNode.children.splice(idx, 1);
        } else if (child.parentNode === el) {
          const idx = children.indexOf(child);
          if (idx >= 0) children.splice(idx, 1);
        }
        child.parentNode = el;
        children.push(child);
        return child;
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.children.indexOf(el);
        if (idx >= 0) el.parentNode.children.splice(idx, 1);
        el.parentNode = null;
      },
    };
    return el;
  }

  const head = makeElement('head');
  const body = makeElement('body');
  const html = makeElement('html');
  html.appendChild(head);
  html.appendChild(body);

  let origIcon = null;
  if (withOriginalIcon) {
    origIcon = makeElement('link');
    origIcon.setAttribute('rel', 'icon');
    origIcon.setAttribute('href', '/orig.ico');
    head.appendChild(origIcon);
  }

  function allElements(node = html, out = []) {
    for (const c of node.children) {
      out.push(c);
      allElements(c, out);
    }
    return out;
  }

  function matchesSelector(el, sel) {
    if (sel === 'link') return el.tagName === 'LINK';
    if (sel === 'link[data-abb-tab-badge="1"]') return el.tagName === 'LINK' && el.getAttribute('data-abb-tab-badge') === '1';
    if (sel === 'link[data-abb-tab-restore="1"]') return el.tagName === 'LINK' && el.getAttribute('data-abb-tab-restore') === '1';
    if (sel === '[data-abb-orig-rel]') return el.hasAttribute('data-abb-orig-rel');
    return false;
  }

  const document = {
    head,
    body,
    documentElement: html,
    title,
    readyState: 'complete',
    createElement: makeElement,
    querySelectorAll(sel) {
      return allElements().filter((el) => matchesSelector(el, sel));
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    getElementById(id) {
      return allElements().find((el) => el.id === id) || null;
    },
    addEventListener() {},
  };

  class MockMutationObserver {
    constructor(cb) {
      observerCallback = cb;
    }
    observe() {}
    disconnect() {
      observerCallback = null;
    }
  }

  const sandbox = {
    document,
    location: { protocol, href: `${protocol}//example.test/` },
    MutationObserver: MockMutationObserver,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  sandbox.window = sandbox;

  return {
    sandbox,
    document,
    head,
    origIcon,
    timers,
    run(code) {
      return vm.runInNewContext(code, sandbox);
    },
    triggerMutation(mutations = []) {
      if (observerCallback) observerCallback(mutations);
    },
    flushTimers() {
      for (const [id, entry] of [...timers.entries()]) {
        timers.delete(id);
        entry.fn();
      }
    },
  };
}

test('SVG favicon builder and prefix stripper emit distinct ok/warn badges and strip cleanly', () => {
  const okSvg = cdp.buildBadgeFaviconSvg({ tone: 'ok' });
  const warnSvg = cdp.buildBadgeFaviconSvg({ tone: 'warn' });
  assert.match(okSvg, /#10b981/);
  assert.match(okSvg, />AI</);
  assert.match(warnSvg, /#f59e0b/);
  assert.match(warnSvg, />!</);

  const okUrl = cdp.buildBadgeFaviconDataUrl({ tone: 'ok' });
  assert.ok(okUrl.startsWith('data:image/svg+xml;charset=utf-8,'));

  assert.equal(cdp.stripTabIndicatorPrefix('[AI] 金蝶云星空'), '金蝶云星空');
  assert.equal(cdp.stripTabIndicatorPrefix('[AI待验证] [AI] 电子税务局'), '电子税务局');
  assert.equal(cdp.stripTabIndicatorPrefix('普通页面'), '普通页面');
});

test('isTabIndicatorEnabled suppresses auto-injection under NODE_TEST_CONTEXT unless explicitly enabled', () => {
  const prevEnv = process.env.BROWSER_BRIDGE_TAB_INDICATOR;
  delete process.env.BROWSER_BRIDGE_TAB_INDICATOR;
  try {
    assert.equal(cdp.isTabIndicatorEnabled({}), false, 'auto mode is off under NODE_TEST_CONTEXT');
    assert.equal(cdp.isTabIndicatorEnabled({}, { tabIndicator: true }), true);
    assert.equal(cdp.isTabIndicatorEnabled({ tabIndicator: true }), true);
    assert.equal(cdp.isTabIndicatorEnabled({ tabIndicator: true }, { tabIndicator: false }), false);

    process.env.BROWSER_BRIDGE_TAB_INDICATOR = '1';
    assert.equal(cdp.isTabIndicatorEnabled({}), true);
    assert.equal(cdp.isTabIndicatorEnabled({}, { tabIndicator: false }), false);
  } finally {
    if (prevEnv === undefined) delete process.env.BROWSER_BRIDGE_TAB_INDICATOR;
    else process.env.BROWSER_BRIDGE_TAB_INDICATOR = prevEnv;
  }
});

test('tab indicator installs idempotently, defends against SPA title/icon overrides, and restores cleanly', () => {
  const dom = createMockDom({ title: '采购订单列表', withOriginalIcon: true });

  const res1 = dom.run(cdp.buildInstallTabIndicatorScript({ tone: 'ok', label: 'agent-A', autoExpireMs: 60000 }));
  assert.equal(res1.active, true);
  assert.equal(dom.document.title, '[AI] 采购订单列表');
  assert.equal(dom.origIcon.rel, 'abb-stashed-icon');
  assert.equal(dom.origIcon.getAttribute('data-abb-orig-rel'), 'icon');
  assert.ok(dom.document.querySelector('link[data-abb-tab-badge="1"]'));
  assert.ok(dom.document.getElementById('__abb_tab_edge'));

  // Re-install with warn tone must NOT stack [AI] [AI待验证]
  const res2 = dom.run(cdp.buildInstallTabIndicatorScript({ tone: 'warn', label: '人工验证' }));
  assert.equal(res2.active, true);
  assert.equal(dom.document.title, '[AI待验证] 采购订单列表');
  assert.equal(dom.sandbox.__abbTabIndicator.origTitle, '采购订单列表');

  // Simulate SPA overwriting title and injecting a new favicon link
  dom.document.title = '采购订单详情';
  const spaIcon = dom.document.createElement('link');
  spaIcon.setAttribute('rel', 'shortcut icon');
  spaIcon.setAttribute('href', '/spa.png');
  dom.head.appendChild(spaIcon);
  dom.triggerMutation([{ addedNodes: [spaIcon] }]);

  assert.equal(dom.sandbox.__abbTabIndicator.origTitle, '采购订单详情');
  assert.equal(dom.document.title, '[AI待验证] 采购订单详情');
  assert.equal(spaIcon.rel, 'abb-stashed-icon');

  // Clear restores original icons, removes top edge and badge, restores clean title
  const cleared = dom.run(cdp.buildClearTabIndicatorScript());
  assert.equal(cleared.restored, true);
  assert.equal(dom.document.title, '采购订单详情');
  assert.equal(dom.origIcon.rel, 'icon');
  assert.equal(spaIcon.rel, 'shortcut icon');
  assert.equal(dom.document.querySelector('link[data-abb-tab-badge="1"]'), null);
  assert.equal(dom.document.getElementById('__abb_tab_edge'), null);
  assert.equal(dom.sandbox.__abbTabIndicator, undefined);
});

test('tab indicator scheduleRelease expires automatically and handles pages without initial icon link', () => {
  const dom = createMockDom({ title: '无图标站点', withOriginalIcon: false });
  dom.run(cdp.buildInstallTabIndicatorScript({ tone: 'ok' }));
  assert.equal(dom.document.title, '[AI] 无图标站点');

  const sched = dom.run(cdp.buildScheduleReleaseScript(15000));
  assert.equal(sched.scheduled, true);
  assert.equal(sched.holdMs, 15000);

  dom.flushTimers();
  assert.equal(dom.document.title, '无图标站点');
  assert.equal(dom.document.querySelector('link[data-abb-tab-badge="1"]'), null);
  const restoreLink = dom.document.querySelector('link[data-abb-tab-restore="1"]');
  assert.ok(restoreLink, 'should insert fallback /favicon.ico restore link when page had no original icon');
  restoreLink.onerror();
  assert.equal(dom.document.querySelector('link[data-abb-tab-restore="1"]'), null);
});

test('withDedicatedTab and withLeasedTarget manage tab indicator persistence, immediate clear, and scheduled hold', async () => {
  const commands = [];
  const fakeBrowser = {
    send: async (method, params) => {
      commands.push({ method, params });
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 't-ind-1', type: 'page', title: 'K3', url: 'https://k3.example.test/app' },
          ],
        };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'sess-ind-1' };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'new-doc-id-1' };
      if (method === 'Runtime.evaluate') {
        if (String(params.expression || '').includes('__abbTabIndicator')) {
          return { result: { value: { active: true, restored: true, scheduled: true } } };
        }
        return { result: { value: { href: 'https://k3.example.test/app', ready: 'complete' } } };
      }
      return {};
    },
    close: () => {},
    isDead: () => null,
    on: () => () => {},
    ready: Promise.resolve(),
  };

  // Case 1: long-lived script (holdMs = 0) registers new-doc script and removes + restores in finally
  await cdp.withLeasedTarget(fakeBrowser, { id: 't-ind-1' }, { port: 9244, tabIndicator: true }, async (page) => {
    assert.equal(page._tabIndicatorActive, true);
  });
  assert.ok(commands.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'));
  assert.ok(commands.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument' && c.params?.identifier === 'new-doc-id-1'));
  assert.ok(commands.some((c) => c.method === 'Runtime.evaluate' && (String(c.params?.expression || '').includes('restoreTabIndicator') || String(c.params?.expression || '').includes('window.__abbTabIndicator.restore'))));

  // Case 2: short CLI step (tabIndicatorHoldMs > 0) schedules hold timer instead of immediate clear
  commands.length = 0;
  await cdp.withDedicatedTab(fakeBrowser, { port: 9244, url: 'https://k3.example.test/app', tabIndicator: true, tabIndicatorHoldMs: 15000 }, async () => {});
  assert.equal(commands.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'), false);
  assert.ok(commands.some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('scheduleRelease(15000)')));
});

test('waitForUserAuth switches tab indicator to warn while blocked and back to ok upon readiness', async () => {
  let attempt = 0;
  const evals = [];
  const fakeCdp = {
    ownerTag: 'k3-task',
    _tabIndicatorActive: true,
    async evalChecked(expr) {
      if (expr === 'true') return true;
      attempt += 1;
      if (attempt === 1) return { loginVisible: false, captchaVisible: true, ready: false, blocked: true };
      return { loginVisible: false, captchaVisible: false, ready: true, blocked: false };
    },
    async eval(expr) {
      evals.push(String(expr));
      return { result: { value: { active: true } } };
    },
    async send() { return {}; },
  };

  const state = await cdp.waitForUserAuth(fakeCdp, {
    guardExpression: 'true',
    captchaSelector: '#captcha',
    readySelector: '#ready',
    timeoutMs: 1000,
    intervalMs: 5,
    onWait: () => {},
  });
  assert.equal(state.ready, true);
  assert.ok(evals.some((e) => e.includes('[AI待验证] ')), 'should set warn prefix while blocked');
  assert.ok(evals.some((e) => e.includes('[AI] ')), 'should restore ok prefix after auth succeeds');
});

test('evaluatePageText reads clean origTitle when tab indicator is active', async () => {
  const dom = createMockDom({ title: '真实业务标题' });
  dom.run(cdp.buildInstallTabIndicatorScript({ tone: 'ok' }));
  assert.equal(dom.document.title, '[AI] 真实业务标题');
  dom.document.body.innerText = '页面正文';

  const fakeCdp = {
    async eval(expr) {
      return { result: { value: dom.run(expr) } };
    },
  };
  const pageData = await cdp.evaluatePageText(fakeCdp);
  assert.equal(pageData.title, '真实业务标题');
  assert.equal(pageData.text, '页面正文');
});

test('cli/agent.cjs exposes --no-activate, --no-tab-indicator, --new-window, mark, and unmark and validates args', () => {
  const env = { ...process.env, LOCALAPPDATA: path.join(tempRoot, 'cli-appdata') };
  const runAgent = (args) => spawnSync(process.execPath, [path.join(root, 'cli/agent.cjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
    env,
  });

  const help = runAgent(['--help']);
  assert.equal(help.status, 0);
  for (const token of ['--no-activate', '--no-tab-indicator', '--new-window', 'browser mark', 'browser unmark']) {
    assert.ok(help.stdout.includes(token), `Missing help token: ${token}`);
  }

  const badTone = runAgent(['--scene', 'smoke', 'browser', 'mark', '--tone', 'purple']);
  assert.equal(badTone.status, 1);
  assert.equal(JSON.parse(badTone.stdout).error.code, 'INVALID_ARGS');

  const badHold = runAgent(['--scene', 'smoke', 'browser', 'mark', '--hold-ms', '50']);
  assert.equal(badHold.status, 1);
  assert.equal(JSON.parse(badHold.stdout).error.code, 'INVALID_ARGS');

  const extraPos = runAgent(['--scene', 'smoke', 'browser', 'unmark', 'extra']);
  assert.equal(extraPos.status, 1);
  assert.equal(JSON.parse(extraPos.stdout).error.code, 'INVALID_ARGS');
});
