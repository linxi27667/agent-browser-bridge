const fs = require('node:fs');
const path = require('node:path');
const { sleep } = require('./client');
const { isClickableRect } = require('./window');
const { isPlainCssSelector, buildFindElementsExpression } = require('./locator');
const { emitHudNonBlocking } = require('./hud');
const { updateTabIndicator } = require('./tabIndicator');

function requireGuard(guardExpression, action) {
  if (typeof guardExpression !== 'string' || !guardExpression.trim()) throw new Error(action + ' requires context guard');
}

function requireSelectorAndGuard(selector, guardExpression, action) {
  if (typeof selector !== 'string' || !selector.trim()) throw new Error(action + ' requires selector and context guard');
  requireGuard(guardExpression, action);
}

function selectorQuerySource(cdp, selector) {
  if (isPlainCssSelector(selector)) {
    return '(()=>{const raw=[...document.querySelectorAll(' + JSON.stringify(selector) + ')];if(raw.length<=1)return raw;const isVis=e=>{if(!e||!e.isConnected)return false;if(e.closest&&e.closest("[hidden],[inert],[aria-hidden=\\"true\\"]"))return false;const r=e.getBoundingClientRect();if(r.width<=0||r.height<=0)return false;const s=window.getComputedStyle?window.getComputedStyle(e):null;return !s||(s.display!=="none"&&s.visibility!=="hidden"&&Number(s.opacity)!==0)};const vis=raw.filter(isVis);return vis.length===1?vis:raw})()';
  }
  return buildFindElementsExpression(cdp, selector);
}

function visibleCountSource(cdp, selector) {
  const querySrc = isPlainCssSelector(selector)
    ? 'document.querySelectorAll(' + JSON.stringify(selector) + ')'
    : buildFindElementsExpression(cdp, selector);
  return `(() => [...${querySrc}].filter(element => {
    if (!element.isConnected || element.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
    const bounds = element.getBoundingClientRect();
    if (bounds.width < 8 || bounds.height < 8) return false;
    if (typeof element.checkVisibility === 'function') {
      return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const style = window.getComputedStyle(element);
    return style.visibility === 'visible' && Number(style.opacity) !== 0;
  }).length)()`;
}

async function inspectAuth(cdp, options = {}) {
  const { guardExpression, loginSelector, captchaSelector, readySelector } = options;
  requireGuard(guardExpression, 'Auth inspect');
  if (!loginSelector && !captchaSelector && !readySelector) throw new Error('Auth inspect requires login, captcha or ready selector');
  if (!await cdp.evalChecked(guardExpression)) throw new Error('Context guard failed before auth inspect');
  const login = loginSelector ? visibleCountSource(cdp, loginSelector) : '0';
  const captcha = captchaSelector ? visibleCountSource(cdp, captchaSelector) : '0';
  const ready = readySelector ? visibleCountSource(cdp, readySelector) : '0';
  return cdp.evalChecked('(()=>{if(!(' + guardExpression + '))throw Error("Context guard failed before auth inspect");const login=' + login + ';const captcha=' + captcha + ';const ready=' + ready + ';if(login>1||captcha>1||ready>1)throw Error("Auth selector must be unique");return {loginVisible:login===1,captchaVisible:captcha===1,ready:ready===1,blocked:login===1||captcha===1,businessWrites:0}})()');
}

async function waitForUserAuth(cdp, options = {}) {
  const { guardExpression, readySelector, timeoutMs = 120000, readyTimeoutMs = timeoutMs, intervalMs = 500, onWait } = options;
  requireGuard(guardExpression, 'User auth wait');
  if (typeof readySelector !== 'string' || !readySelector.trim()) throw new Error('User auth wait requires ready selector');
  const validTimeout = value => Number.isFinite(value) && value >= 1 && value <= 300000;
  if (!validTimeout(timeoutMs) || !validTimeout(readyTimeoutMs) || !Number.isFinite(intervalMs) || intervalMs < 1) {
    throw new Error('Invalid auth wait bounds');
  }
  let deadline = Date.now() + readyTimeoutMs;
  let notified = false;
  let state;
  do {
    state = await inspectAuth(cdp, options);
    if (state.ready && !state.blocked) {
      if (notified && cdp && cdp._tabIndicatorActive) {
        updateTabIndicator(cdp, { tone: 'ok', prefix: '[AI] ', label: cdp.ownerTag || 'AI' }).catch(() => {});
      }
      return state;
    }
    if (state.blocked && !notified) {
      notified = true;
      if (options.readyTimeoutMs !== undefined) deadline = Date.now() + timeoutMs;
      const message = '请在当前可见页签完成登录或验证码。完成后脚本会检查并恢复。';
      emitHudNonBlocking(cdp, { badge: '人工验证', tone: 'warn', text: message, durationMs: Math.min(timeoutMs, 15000) });
      if (cdp && cdp._tabIndicatorActive) {
        updateTabIndicator(cdp, { tone: 'warn', prefix: '[AI待验证] ', label: '等待人工验证' }).catch(() => {});
      }
      if (typeof onWait === 'function') onWait(message, state);
      else process.stderr.write(message + '\n');
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(intervalMs, remainingMs));
  } while (Date.now() < deadline);
  const error = new Error(state.blocked
    ? 'User auth timed out; login or captcha still blocking'
    : 'User auth timed out; business view not ready');
  error.code = state.blocked ? 'USER_AUTH_REQUIRED' : 'USER_AUTH_NOT_READY';
  throw error;
}

// 证据截图不应带上桥接自己的 HUD 提示与顶部指示条；截图期间临时隐藏，截完恢复（cdp.captureIncludeHud = true 可保留）
async function withHudHidden(cdp, fn) {
  if (!cdp || cdp.captureIncludeHud || typeof cdp.evalChecked !== 'function') return fn();
  let prev = null;
  try {
    prev = await cdp.evalChecked('(()=>{const h=document.getElementById("__abb_hud_host");const e=document.getElementById("__abb_tab_edge");if(!h&&!e)return null;const res={};if(h){res.hud=h.style.visibility||"";h.style.visibility="hidden"}if(e){res.edge=e.style.visibility||"";e.style.visibility="hidden"}return res})()');
  } catch { prev = null; }
  try {
    return await fn();
  } finally {
    if (typeof prev === 'string' || (prev && typeof prev === 'object')) {
      const hudPrev = typeof prev === 'string' ? prev : prev.hud;
      const edgePrev = prev && typeof prev === 'object' ? prev.edge : undefined;
      try {
        await cdp.evalChecked('(()=>{const h=document.getElementById("__abb_hud_host");if(h&&' + JSON.stringify(typeof hudPrev === 'string') + ')h.style.visibility=' + JSON.stringify(hudPrev || '') + ';const e=document.getElementById("__abb_tab_edge");if(e&&' + JSON.stringify(typeof edgePrev === 'string') + ')e.style.visibility=' + JSON.stringify(edgePrev || '') + ';return true})()');
      } catch {}
    }
  }
}

function isSilentCapture(cdp, options = {}) {
  return Boolean(!cdp || cdp.activateMode === 'never' || cdp._backgroundCooperative || options.activate === false);
}

async function activateBeforeCapture(cdp, options = {}) {
  if (!cdp || !cdp.targetId || isSilentCapture(cdp, options)) return;
  try {
    if (cdp.browser && typeof cdp.browser.send === 'function') {
      await cdp.browser.send('Target.activateTarget', { targetId: cdp.targetId });
    } else {
      await require('./concurrency').activateTarget(cdp.targetId, { port: cdp.port });
    }
  } catch {}
}

function enrichSilentScreenshotError(err, cdp, options = {}) {
  if (err && err.code === 'CDP_COMMAND_TIMEOUT' && isSilentCapture(cdp, options)) {
    err.message += ' (background screenshot timed out: Chromium suspends compositor frames on occluded/inactive same-window tabs; use a dedicated non-minimized background window via "browser open --new-window --background" or omit --no-activate)';
  }
  return err;
}

async function capturePagePng(cdp, outPath, guardExpression, options = {}) {
  if (typeof guardExpression === 'string' && guardExpression.trim()) {
    if (!await cdp.evalChecked(guardExpression)) throw new Error('Context guard failed before image capture');
  }
  await activateBeforeCapture(cdp, options);
  let shot;
  try {
    shot = await withHudHidden(cdp, () => cdp.send('Page.captureScreenshot', { format: 'png' }));
  } catch (err) {
    throw enrichSilentScreenshotError(err, cdp, options);
  }
  if (!shot || typeof shot.data !== 'string') throw new Error('Screenshot capture failed');
  const png = Buffer.from(shot.data, 'base64');
  if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50) throw new Error('Capture did not return PNG');
  if (typeof outPath === 'string' && outPath.trim()) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, png);
  }
  return { png, outPath: outPath || undefined };
}

async function captureUniquePng(cdp, selector, guardExpression, outPath, options = {}) {
  requireSelectorAndGuard(selector, guardExpression, 'Unique image capture');
  if (!await cdp.evalChecked(guardExpression)) throw new Error('Context guard failed before image capture');
  // 兼容 3 参数全页截图调用：captureUniquePng(page, destPngPath, guardExpression)
  if (outPath === undefined && /\.png$/i.test(selector.trim()) && (selector.includes('/') || selector.includes('\\'))) {
    return capturePagePng(cdp, selector, guardExpression, options);
  }
  await activateBeforeCapture(cdp, options);
  const querySrc = selectorQuerySource(cdp, selector);
  const rect = await cdp.evalChecked('(()=>{const es=' + querySrc + ';if(es.length!==1)throw Error("Capture target must be unique");const r=es[0].getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()');
  if (!isClickableRect(rect)) throw new Error('Capture target rect is not clickable');
  let shot;
  try {
    shot = await withHudHidden(cdp, () => cdp.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }
    }));
  } catch (err) {
    throw enrichSilentScreenshotError(err, cdp, options);
  }
  if (!shot || typeof shot.data !== 'string') throw new Error('Screenshot capture failed');
  const png = Buffer.from(shot.data, 'base64');
  if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50) throw new Error('Capture did not return PNG');
  if (typeof outPath === 'string' && outPath.trim()) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, png);
  }
  return { png, width: rect.width, height: rect.height, outPath: outPath || undefined };
}

module.exports = { inspectAuth, waitForUserAuth, captureUniquePng, capturePagePng, withHudHidden };
