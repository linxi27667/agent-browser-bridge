// 焦点按需激活回归：clickNative 默认 on-demand 不抢前台；always 会激活；never 全静默。
// 本仓 activateTarget 优先走 CDP Target.activateTarget（有 browser 句柄时），与 GcWebAuto 的 /json/activate HTTP 路径不同。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-focus-policy-'));
process.env.GCWEBAUTO_LOCK_DIR = lockDir;
process.env.BROWSER_BRIDGE_LOCK_DIR = lockDir;

const cdp = require('../lib/cdp');

test.after(() => {
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
});

function makeMockPage(activateMode) {
  const browserCalls = [];
  const mouseCalls = [];
  const page = {
    targetId: 'tab-focus-1',
    port: 9222,
    autoUiLock: true,
    activateMode,
    browser: {
      async send(method, params) {
        browserCalls.push({ method, params });
        return {};
      },
    },
    async evalChecked(expr) {
      if (expr.includes('e.click()')) return { x: 10, y: 10, rect: { x: 0, y: 0, width: 20, height: 20 } };
      if (expr.includes('getBoundingClientRect')) return { x: 10, y: 10, width: 20, height: 20 };
      return true;
    },
    async eval() {
      return { result: { value: true } };
    },
    async send(method, params) {
      if (method === 'Input.dispatchMouseEvent') mouseCalls.push(params);
      return {};
    },
  };
  return { page, browserCalls, mouseCalls };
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
