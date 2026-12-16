// 焦点按需激活与后台零打扰回归：
// 1. on-demand 模式下 clickNative/fillNative/typeKeysSafe/hover/hoverAndClick(CSS)/pressKey 均不抢焦点
// 2. never 模式下连 saveScreenshot/capturePagePng/modal fillNative/clickByBox 也全部零激活
// 3. automation.browser 正确映射 exclusive(on-demand) 与 exclusive + noActivate(never/background)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-focus-policy-'));
process.env.GCWEBAUTO_LOCK_DIR = lockDir;
process.env.BROWSER_BRIDGE_LOCK_DIR = lockDir;

const cdp = require('../lib/cdp');
const { createAutomation } = require('../lib/automation');

test.after(() => {
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
});

function makeMockPage(activateMode, opts = {}) {
  const browserCalls = [];
  const mouseCalls = [];
  const pageCalls = [];
  let currentValue = '';
  const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

  const page = {
    targetId: 'tab-focus-1',
    port: 9222,
    autoUiLock: opts.autoUiLock !== undefined ? opts.autoUiLock : true,
    activateMode,
    _backgroundCooperative: activateMode === 'never',
    browser: {
      async send(method, params) {
        browserCalls.push({ method, params });
        return {};
      },
    },
    async evalChecked(expr) {
      if (expr.includes('__abb_hud_host') && expr.includes('"hidden"')) return { hud: '', edge: '' };
      if (expr.includes('__abb_hud_host')) return true;
      if (expr.includes('Input unavailable')) {
        currentValue = '';
        return { ok: true, inModal: Boolean(opts.inModal), x: 30, y: 40, w: 120, h: 28 };
      }
      if (expr.includes('Input focus changed before insertion')) return true;
      if (expr.includes('Input changed before readback')) return currentValue;
      if (expr.includes('Hover target must be unique')) return { x: 15, y: 25, rect: { x: 5, y: 15, width: 20, height: 20 } };
      if (expr.includes('e.click()')) return { x: 10, y: 10, rect: { x: 0, y: 0, width: 20, height: 20 } };
      if (expr.includes('getBoundingClientRect')) return { x: 10, y: 10, width: 20, height: 20 };
      return true;
    },
    async eval() {
      return { result: { value: true } };
    },
    async send(method, params) {
      pageCalls.push({ method, params });
      if (method === 'Input.dispatchMouseEvent') mouseCalls.push(params);
      if (method === 'Input.insertText') currentValue += String(params?.text || '');
      if (method === 'Runtime.evaluate') return { result: { objectId: 'obj-focus-1' } };
      if (method === 'DOM.requestNode') return { nodeId: 12 };
      if (method === 'Runtime.callFunctionOn') return { result: { value: { x: 15, y: 25 } } };
      if (method === 'Page.captureScreenshot') {
        if (opts.screenshotTimeout) {
          const err = new Error('CDP command timed out; result unknown: Page.captureScreenshot');
          err.code = 'CDP_COMMAND_TIMEOUT';
          throw err;
        }
        return { data: pngBase64 };
      }
      return {};
    },
  };
  return { page, browserCalls, mouseCalls, pageCalls };
}

function activateCount(browserCalls) {
  return browserCalls.filter((c) => c.method === 'Target.activateTarget').length;
}

test('clickNative does not steal focus in default on-demand mode, while always mode activates', async () => {
  const onDemand = makeMockPage('on-demand');
  await cdp.clickNative(onDemand.page, '#btn', 'true');
  assert.equal(activateCount(onDemand.browserCalls), 0, 'clickNative must not activate in on-demand mode');

  const always = makeMockPage('always');
  await cdp.clickNative(always.page, '#btn', 'true');
  assert.equal(activateCount(always.browserCalls), 1, 'clickNative should activate when activateMode is always');

  const never = makeMockPage('never');
  await cdp.clickByBox(never.page, '#btn', 'true');
  assert.equal(activateCount(never.browserCalls), 0, 'never mode must suppress activation even for clickByBox');
});

test('on-demand mode keeps fillNative, typeKeysSafe, hover, hoverAndClick(CSS), and pressKey zero-activation', async () => {
  const fillMock = makeMockPage('on-demand', { inModal: false });
  const fillRes = await cdp.fillNative(fillMock.page, '#field', 'hello', 'true');
  assert.equal(fillRes.inputVerified, true);
  assert.equal(activateCount(fillMock.browserCalls), 0, 'non-modal fillNative must not activate in on-demand mode');

  const typeMock = makeMockPage('on-demand', { inModal: false });
  const typeRes = await cdp.typeKeysSafe(typeMock.page, '#field', 'ab', 'true');
  assert.equal(typeRes.inputVerified, true);
  assert.equal(activateCount(typeMock.browserCalls), 0, 'non-modal typeKeysSafe must not activate in on-demand mode');

  const hoverMock = makeMockPage('on-demand');
  const hoverRes = await cdp.hover(hoverMock.page, '.row', 'true');
  assert.equal(hoverRes.hovered, true);
  assert.equal(activateCount(hoverMock.browserCalls), 0, 'hover must not activate in on-demand mode');

  const hcMock = makeMockPage('on-demand');
  const hcRes = await cdp.hoverAndClick(hcMock.page, '.row', '.btn', 'true');
  assert.equal(hcRes.clicked, true);
  assert.equal(activateCount(hcMock.browserCalls), 0, 'CSS hoverAndClick must not activate in on-demand mode');

  const keyMock = makeMockPage('on-demand');
  const keyRes = await cdp.pressKey(keyMock.page, 'Enter', 'true');
  assert.equal(keyRes.pressed, true);
  assert.equal(activateCount(keyMock.browserCalls), 0, 'pressKey must not activate in on-demand mode');
});

test('never mode suppresses Target.activateTarget across screenshots and modal inputs and explains timeout cleanly', async () => {
  const modalFill = makeMockPage('never', { inModal: true });
  await cdp.fillNative(modalFill.page, '#modal-field', 'ok', 'true');
  assert.equal(activateCount(modalFill.browserCalls), 0, 'never mode must skip activation even inside modal');
  assert.equal(modalFill.mouseCalls.length, 0, 'never mode must skip physical mouse focus in modal');

  const shotMock = makeMockPage('never');
  const outSave = path.join(lockDir, 'silent-save.png');
  await cdp.saveScreenshot(shotMock.page, 'silent', { dir: lockDir });
  await cdp.capturePagePng(shotMock.page, outSave, 'true');
  assert.equal(activateCount(shotMock.browserCalls), 0, 'never mode must not activate during saveScreenshot/capturePagePng');
  assert.equal(fs.existsSync(outSave), true);

  const timeoutMock = makeMockPage('never', { screenshotTimeout: true });
  await assert.rejects(
    cdp.capturePagePng(timeoutMock.page, path.join(lockDir, 'fail.png'), 'true'),
    (err) => err.code === 'CDP_COMMAND_TIMEOUT' && err.message.includes('--new-window --background')
  );
  await assert.rejects(
    cdp.saveScreenshot(timeoutMock.page, 'fail-save', { dir: lockDir }),
    (err) => err.code === 'CDP_COMMAND_TIMEOUT' && err.message.includes('--new-window --background')
  );
});

test('automation.browser maps exclusive to on-demand and exclusive + noActivate to silent never/background', async () => {
  const captured = [];
  const deps = {
    cdp: {
      resolveConfig: () => ({ strict: true, profile: lockDir, browser: 'edge', proxy: 'none', port: 9229 }),
      identity: { verify: async () => {} },
      withLeasedTarget: async (criteria, options, run) => {
        captured.push({ criteria, options });
        return run({ port: 9229, autoUiLock: options.autoUiLock, activateMode: options.activate, readOnly: options.readOnly });
      },
      withDedicatedTab: async (options, run) => {
        captured.push({ kind: 'dedicated', options });
        return run({ port: 9229, autoUiLock: options.autoUiLock, activateMode: options.activate, readOnly: options.readOnly });
      },
      capturePagePng: async () => ({ outPath: 'ok.png' }),
    },
    createDesktopClient: () => ({}),
  };

  const excl = createAutomation({ mode: 'exclusive', readOnly: false }, deps);
  await excl.browser.withLeasedTarget({ id: 't1' }, async () => {});
  assert.equal(captured[0].options.activate, 'on-demand');
  assert.equal(captured[0].options.background, false);
  assert.equal(captured[0].options.autoUiLock, true);

  const silentExcl = createAutomation({ mode: 'exclusive', noActivate: true, readOnly: false }, deps);
  await silentExcl.browser.withLeasedTarget({ id: 't2' }, async (page) => {
    const res = await page.capturePagePng('out.png', 'true');
    assert.equal(res.outPath, 'ok.png');
  });
  assert.equal(captured[1].options.activate, 'never');
  assert.equal(captured[1].options.background, true);
  assert.equal(captured[1].options.autoUiLock, true);
});
