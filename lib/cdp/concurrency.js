// AgentBrowserBridge - 多任务并发与页面租约（无守护进程）
// Target Lease：同一 targetId 同时只允许一个任务绑定（带 Token 核验与自动心跳续期）
// UI Action Mutex：同一调试端口上前台点击/输入/截图自动排队
// 智能标签页生命周期保护：业务页面（http/https）默认复用已有未租用页签且绝不自动关闭，防止误关用户页面或导致浏览器退出。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { sleep, getJson, connectBrowser, attachTarget, mapTargetInfos } = require('./client');
const { resolveConfig } = require('./config');
const { requireTarget } = require('./interaction');
const {
  isTabIndicatorEnabled,
  installTabIndicator,
  scheduleTabIndicatorRelease,
  clearTabIndicator,
} = require('./tabIndicator');

const heldUiLocks = new AsyncLocalStorage();

function resolveLockDir() {
  const envLockDir = process.env.GCWEBAUTO_LOCK_DIR || process.env.BROWSER_BRIDGE_LOCK_DIR;
  if (envLockDir) {
    const custom = path.resolve(envLockDir);
    fs.mkdirSync(custom, { recursive: true });
    return custom;
  }
  let pkgName = '';
  try { pkgName = require('../../package.json').name; } catch {}
  const company = pkgName === 'gcwebauto';
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), company ? '.gcwebauto' : '.agent-browser-bridge');
  const lockDir = path.join(base, company ? 'GcWebAuto' : 'AgentBrowserBridge', 'locks');
  try {
    fs.mkdirSync(lockDir, { recursive: true });
    return lockDir;
  } catch {
    const fallback = path.join(os.tmpdir(), company ? 'gcwebauto-locks' : 'agent-browser-bridge-locks');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

function hasExplicitConfiguredPort(env = process.env) {
  return Boolean(
    env.CDP_HTTP
    || env.BROWSER_BRIDGE_EXPECT_PORT
    || env.GCWEBAUTO_EXPECT_PORT
    || env.BROWSER_BRIDGE_REQUIRE_INSTANCE
    || env.GCWEBAUTO_REQUIRE_INSTANCE
  );
}

function verifyPort(port) {
  const fallbackPort = resolvePort();
  if (!hasExplicitConfiguredPort()) {
    return port ? Number(port) : fallbackPort;
  }
  let configuredPort;
  try {
    configuredPort = resolveConfig().port;
  } catch {
    configuredPort = 9222;
  }
  if (port && Number(port) !== Number(configuredPort)) {
    const err = new Error(`Specified port ${port} does not match active CDP endpoint port ${configuredPort}`);
    err.code = 'CDP_PORT_MISMATCH';
    err.port = port;
    err.configuredPort = configuredPort;
    throw err;
  }
  return configuredPort;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(Number(pid)) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM：进程存在但无信号权限，仍视为存活
    return err.code === 'EPERM';
  }
}

function sanitizeTargetId(targetId) {
  return String(targetId || '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'unknown';
}

function resolvePort(options = {}) {
  if (options.port) return Number(options.port);
  try {
    return resolveConfig().port;
  } catch {
    return 9222;
  }
}

/**
 * 健壮的文件系统原子锁原语（支持防死锁自愈、Token 所有权核验、5s 初始宽限期、原子接管与心跳）
 */
function createFileLock(lockPath, options = {}) {
  const ttlMs = Math.max(50, Number(options.ttlMs) || 30000);
  const resource = options.resource || path.basename(lockPath);
  const ownerTag = options.ownerTag || '';
  const port = options.port || 9222;
  const token = crypto.randomUUID();
  const ownerFile = path.join(lockPath, 'owner.json');

  function tryCreate() {
    try {
      fs.mkdirSync(lockPath);
      const owner = {
        pid: process.pid,
        port,
        resource,
        token,
        ownerTag,
        acquiredAt: Date.now(),
        expiresAt: Date.now() + ttlMs,
      };
      const tmpFile = path.join(lockPath, `owner.${token}.tmp`);
      fs.writeFileSync(tmpFile, JSON.stringify(owner), 'utf8');
      fs.renameSync(tmpFile, ownerFile);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      return false;
    }
  }

  function readOwnerData() {
    try {
      return JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    } catch {
      return null;
    }
  }

  function checkStale() {
    const data = readOwnerData();
    if (!data) {
      try {
        const stat = fs.statSync(lockPath);
        const graceMs = Math.max(50, Math.min(1000, Number(options.emptyDirGraceMs) || 250));
        if (Date.now() - stat.mtimeMs < graceMs) {
          return { stale: false, data: null };
        }
      } catch {
        return { stale: true, data: null };
      }
      return { stale: true, data: null };
    }
    if (!isProcessAlive(data.pid) || Date.now() > data.expiresAt) {
      return { stale: true, data };
    }
    return { stale: false, data };
  }

  function tryAtomicTakeover() {
    const staleRenamed = lockPath + `.stale-${Date.now()}-${crypto.randomUUID()}`;
    try {
      fs.renameSync(lockPath, staleRenamed);
    } catch {
      return false;
    }
    try {
      fs.rmSync(staleRenamed, { recursive: true, force: true });
    } catch {}
    return tryCreate();
  }

  if (!tryCreate()) {
    const { stale } = checkStale();
    if (stale) {
      if (!tryAtomicTakeover()) {
        return null;
      }
    } else {
      return null;
    }
  }

  let active = true;
  let lost = false;

  return {
    token,
    lockPath,
    get active() { return active; },
    get lost() { return lost; },
    assertHeld() {
      if (!active || lost) {
        const err = new Error(`Lock on ${resource} has been lost or expired`);
        err.code = 'CDP_LEASE_LOST';
        err.resource = resource;
        throw err;
      }
      const data = readOwnerData();
      if (!data || data.token !== token) {
        lost = true;
        active = false;
        const err = new Error(`Lock on ${resource} ownership mismatch (token lost)`);
        err.code = 'CDP_LEASE_LOST';
        err.resource = resource;
        throw err;
      }
    },
    renew(extraTtlMs = ttlMs) {
      if (!active || lost) return false;
      const data = readOwnerData();
      if (!data || data.token !== token) {
        lost = true;
        active = false;
        return false;
      }
      try {
        data.expiresAt = Date.now() + Math.max(500, extraTtlMs);
        const tmpFile = path.join(lockPath, `owner.${token}.tmp`);
        fs.writeFileSync(tmpFile, JSON.stringify(data), 'utf8');
        fs.renameSync(tmpFile, ownerFile);
        return true;
      } catch {
        lost = true;
        active = false;
        return false;
      }
    },
    release() {
      if (!active) return;
      active = false;
      const data = readOwnerData();
      if (!data || !data.token || data.token === token) {
        const releasingPath = `${lockPath}.releasing-${process.pid}-${token}`;
        let renamed = false;
        try {
          fs.renameSync(lockPath, releasingPath);
          renamed = true;
        } catch (err) {
          if (err && err.code === 'ENOENT') return;
        }
        if (renamed) {
          try {
            fs.rmSync(releasingPath, { recursive: true, force: true });
          } catch {}
          return;
        }
        const recheck = readOwnerData();
        if (recheck && recheck.token === token) {
          try {
            fs.rmSync(lockPath, { recursive: true, force: true });
          } catch {}
        }
      }
    },
  };
}

function acquireTargetLease(options = {}) {
  const opts = typeof options === 'string' ? { targetId: options } : options;
  const targetId = opts.targetId;
  if (typeof targetId !== 'string' || !targetId.trim()) {
    throw new Error('Target lease requires explicit targetId');
  }
  const port = Object.prototype.hasOwnProperty.call(opts, 'port') ? verifyPort(opts.port) : resolvePort(opts);
  const ttlMs = Math.max(1000, Number(opts.ttlMs) || 300000);
  const lockDir = resolveLockDir();
  const lockPath = path.join(lockDir, `target-${port}-${sanitizeTargetId(targetId)}.lock`);

  const handle = createFileLock(lockPath, {
    ttlMs,
    port,
    resource: 'target:' + targetId,
    ownerTag: opts.ownerTag || '',
  });

  if (!handle) {
    const error = new Error(`Target is leased by another active task: ${targetId}`);
    error.code = 'CDP_TARGET_LEASED';
    error.targetId = targetId;
    throw error;
  }

  let heartbeatTimer = null;
  if (opts.heartbeat !== false) {
    const intervalMs = Math.max(500, Math.floor(ttlMs / 3));
    heartbeatTimer = setInterval(() => {
      if (!handle.renew(ttlMs)) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }, intervalMs);
    if (heartbeatTimer.unref) heartbeatTimer.unref();
  }

  return {
    port,
    targetId,
    token: handle.token,
    leasePath: lockPath,
    assertHeld: () => handle.assertHeld(),
    renew: (extra) => handle.renew(extra),
    release: () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      handle.release();
    },
  };
}

async function withUiLock(fn, options = {}) {
  const port = resolvePort(options);
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 15000);
  const leaseMs = Math.max(500, Number(options.leaseMs) || 30000);
  const pollMs = Math.max(20, Math.min(500, Number(options.pollMs) || 50));
  const lockDir = resolveLockDir();
  const lockKey = `${path.resolve(lockDir).toLowerCase()}::${port}`;
  const currentHeld = heldUiLocks.getStore();
  if (currentHeld && currentHeld.has(lockKey)) {
    return fn();
  }
  const lockPath = path.join(lockDir, `ui-${port}.lock`);
  const deadline = Date.now() + timeoutMs;

  let handle = null;
  while (!handle && Date.now() < deadline) {
    handle = createFileLock(lockPath, {
      ttlMs: leaseMs,
      port,
      resource: 'ui:' + port,
      ownerTag: options.ownerTag || 'ui-lock',
    });
    if (!handle) {
      await sleep(pollMs);
    }
  }

  if (!handle) {
    const error = new Error(`Timed out waiting for browser UI lock on port ${port}`);
    error.code = 'CDP_UI_LOCK_TIMEOUT';
    error.port = port;
    throw error;
  }

  let heartbeatTimer = null;
  const intervalMs = Math.max(100, Math.floor(leaseMs / 3));
  heartbeatTimer = setInterval(() => {
    if (!handle.renew(leaseMs)) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }, intervalMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();

  const nextHeld = new Set(currentHeld || []);
  nextHeld.add(lockKey);
  try {
    return await heldUiLocks.run(nextHeld, fn);
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    handle.release();
  }
}

async function activateTarget(targetId, options = {}) {
  if (typeof targetId !== 'string' || !targetId.trim()) {
    throw new Error('activateTarget requires explicit targetId');
  }
  if (options.browser) {
    await options.browser.send('Target.activateTarget', { targetId });
    return { activated: true, targetId, via: 'cdp' };
  }
  const config = resolveConfig();
  if (config.attachExisting) {
    const browser = await connectBrowser({ quiet: true });
    try {
      await browser.send('Target.activateTarget', { targetId });
      return { activated: true, targetId, via: 'cdp' };
    } finally {
      browser.close();
    }
  }
  const response = await getJson('/json/activate/' + encodeURIComponent(targetId), options);
  return { activated: true, targetId, response, via: 'http' };
}

function isBusinessUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

function resolveActivateMode(opts = {}, env = process.env) {
  if (typeof opts.activate === 'string') return opts.activate;
  if (opts.activate === true) return 'always';
  if (opts.activate === false || opts.background === true) return 'never';
  if (env.BROWSER_BRIDGE_NO_ACTIVATE === '1' || env.BROWSER_BRIDGE_NO_ACTIVATE === 'true') return 'never';
  const envMode = env.BROWSER_BRIDGE_ACTIVATE_MODE;
  if (typeof envMode === 'string' && ['always', 'on-demand', 'never'].includes(envMode)) {
    return envMode;
  }
  return 'on-demand';
}

function extractOrigin(url) {
  try {
    return new URL(String(url)).origin;
  } catch {
    return '';
  }
}

async function getBrowserPageTargets(browser) {
  try {
    const res = await browser.send('Target.getTargets');
    return mapTargetInfos(res.targetInfos).filter((t) => t.type === 'page');
  } catch {
    return [];
  }
}

/**
 * 分配或复用独占租约标签页：
 * - 支持 (fn)、(options, fn) 以及 (browser, options, fn) 三种调用签名
 * - 当 url 为 http(s):// 业务网址时：
 *   1. 默认优先复用同源未上锁的已有标签页（除非设置 reuseExisting: false 或 newTab: true），避免重复开页与丢登录态
 *   2. 默认 keepOpen = true（退出或异常时绝不自动关闭业务页签，除非显式传 keepOpen: false 或 closeOnExit: true）
 * - 当 url 为 about:blank（测试/隔离沙箱）时：默认新建空白页并在退出时关闭；若关闭前它是最后一个页面，先补一个空白页防止浏览器进程退出。
 */
async function withDedicatedTab(arg1, arg2, arg3) {
  let externalBrowser = null;
  let opts = {};
  let callback = null;

  if (arg1 && typeof arg1.send === 'function' && typeof arg1.close === 'function') {
    externalBrowser = arg1;
    if (typeof arg2 === 'function') {
      callback = arg2;
    } else {
      opts = typeof arg2 === 'object' && arg2 !== null ? arg2 : {};
      callback = arg3;
    }
  } else if (typeof arg1 === 'function') {
    callback = arg1;
  } else {
    opts = typeof arg1 === 'object' && arg1 !== null ? arg1 : {};
    callback = arg2;
  }

  if (typeof callback !== 'function') {
    throw new Error('withDedicatedTab requires an execution callback function');
  }

  const url = opts.url || 'about:blank';
  const port = resolvePort(opts);
  const businessUrl = isBusinessUrl(url);
  const targetOrigin = businessUrl ? extractOrigin(url) : '';
  const allowReuse = businessUrl && opts.reuseExisting !== false && !opts.newTab && !opts.newWindow;

  const browser = externalBrowser || await connectBrowser({ quiet: true });
  let targetId = null;
  let reusedExisting = false;
  let foreignAttached = false;
  let pageCdp = null;
  let lease = null;
  let holdMs = 0;

  try {
    if (allowReuse && targetOrigin) {
      // 同站点同账号必须串行：同源标签页都被其他任务占用时，默认等待释放，而不是另开新标签页并行操作
      const onLeased = opts.onLeased || 'wait';
      const leaseWaitMs = Number.isFinite(Number(opts.leaseWaitMs)) ? Math.max(0, Number(opts.leaseWaitMs)) : 60000;
      const leaseDeadline = Date.now() + leaseWaitMs;
      for (;;) {
        const pages = await getBrowserPageTargets(browser);
        const candidates = pages.filter((p) => extractOrigin(p.url) === targetOrigin);
        let sawLeased = false;
        for (const candidate of candidates) {
          // 第 2 件轻量版：标签页已被不走本库的程序（或 F12 开发者工具）连着时，默认警告；可设 onForeignAttach: 'skip' | 'fail' | 'ignore'
          if (candidate.attached && opts.onForeignAttach === 'skip') continue;
          // 'wait'：外部调试器连着就当作被占用，和租约一样排队等它断开（受 leaseWaitMs 限制）
          if (candidate.attached && opts.onForeignAttach === 'wait') { sawLeased = true; continue; }
          try {
            lease = acquireTargetLease({
              port,
              targetId: candidate.id,
              ownerTag: opts.ownerTag || 'dedicated-tab',
              ttlMs: opts.ttlMs,
            });
            if (candidate.attached) {
              if (opts.onForeignAttach === 'fail') {
                lease.release();
                lease = null;
                const foreign = new Error(`Tab ${candidate.id} is already driven by a debugger outside this library`);
                foreign.code = 'CDP_FOREIGN_ATTACHED';
                foreign.targetId = candidate.id;
                throw foreign;
              }
              if (opts.onForeignAttach !== 'ignore') {
                process.stderr.write(`[bridge] 警告：标签页 ${candidate.id} 已被本库之外的调试器连接（其他自动化工具或 F12），操作可能互相干扰\n`);
              }
              foreignAttached = true;
            }
            targetId = candidate.id;
            reusedExisting = true;
            break;
          } catch (err) {
            if (err && err.code === 'CDP_TARGET_LEASED') { sawLeased = true; continue; }
            throw err;
          }
        }
        if (targetId || !sawLeased || onLeased === 'newTab') break;
        if (onLeased === 'fail' || Date.now() >= leaseDeadline) {
          const busy = new Error(`All ${targetOrigin} tabs are leased by other tasks; same-site work must stay serial`);
          busy.code = 'CDP_TARGET_LEASED';
          busy.origin = targetOrigin;
          throw busy;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    const resolvedActivateMode = resolveActivateMode(opts);
    const createBackground = opts.background !== undefined
      ? Boolean(opts.background)
      : (resolvedActivateMode !== 'always');

    if (!targetId) {
      const created = await browser.send('Target.createTarget', {
        url,
        newWindow: Boolean(opts.newWindow),
        background: createBackground,
      });
      targetId = created.targetId;
      lease = acquireTargetLease({
        port,
        targetId,
        ownerTag: opts.ownerTag || 'dedicated-tab',
        ttlMs: opts.ttlMs,
      });
    }

    pageCdp = await attachTarget(browser, targetId);
    pageCdp.targetId = targetId;
    pageCdp.port = port;
    pageCdp.browser = browser;
    pageCdp.ownerTag = opts.ownerTag || 'dedicated-tab';
    pageCdp.autoUiLock = opts.autoUiLock !== false;
    pageCdp.activateMode = resolvedActivateMode;
    pageCdp.lease = lease;
    if (opts.readOnly) pageCdp.readOnly = opts.readOnly;
    if (opts.tabIndicator !== undefined) pageCdp.tabIndicator = opts.tabIndicator;

    if (pageCdp.activateMode === 'always' && opts.background !== true) {
      try {
        await browser.send('Target.activateTarget', { targetId });
      } catch {}
    } else {
      pageCdp._backgroundCooperative = pageCdp.activateMode === 'never';
      if (typeof pageCdp.send === 'function') {
        try {
          await pageCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
          pageCdp._focusEmulated = true;
        } catch {}
      }
    }

    if (reusedExisting && opts.forceNavigate) {
      await pageCdp.send('Page.navigate', { url });
    } else if (!reusedExisting && businessUrl && typeof pageCdp.evalChecked === 'function') {
      const navDeadline = Date.now() + Math.min(10000, Number(opts.initialNavWaitMs) || 5000);
      while (Date.now() < navDeadline) {
        const navState = await pageCdp.evalChecked(
          'typeof location !== "undefined" && typeof document !== "undefined" ? { href: String(location.href || ""), ready: String(document.readyState || "") } : null'
        ).catch(() => null);
        if (!navState || (navState.href && navState.href !== 'about:blank' && navState.ready === 'complete')) {
          break;
        }
        await sleep(35);
      }
    }

    holdMs = Number.isFinite(Number(opts.tabIndicatorHoldMs)) ? Math.max(0, Number(opts.tabIndicatorHoldMs)) : 0;
    if (isTabIndicatorEnabled(pageCdp, opts)) {
      const allowBlank = opts.tabIndicator === true || opts.tabIndicator === 'always'
        || process.env.BROWSER_BRIDGE_TAB_INDICATOR === '1' || process.env.BROWSER_BRIDGE_TAB_INDICATOR === 'true';
      await installTabIndicator(pageCdp, {
        label: opts.tabIndicatorLabel || pageCdp.ownerTag || 'AI',
        prefix: opts.tabIndicatorPrefix,
        tone: opts.tabIndicatorTone || 'ok',
        allowBlank,
        autoExpireMs: Math.max(holdMs, Number(opts.ttlMs) || 180000),
        persistAcrossNavigation: holdMs === 0,
      });
    }

    return await callback(pageCdp, {
      targetId,
      reusedExisting,
      foreignAttached,
      activate: () => activateTarget(targetId, { browser }),
      lease,
    });
  } finally {
    let navigatedToBusiness = false;
    if (targetId && !businessUrl && opts.keepOpen === undefined && opts.closeOnExit === undefined) {
      const currentPages = await getBrowserPageTargets(browser);
      const cur = currentPages.find((p) => p.id === targetId);
      if (cur && isBusinessUrl(cur.url)) {
        navigatedToBusiness = true;
      }
    }

    let shouldClose;
    if (opts.keepOpen === true || opts.closeOnExit === false) {
      shouldClose = false;
    } else if (opts.keepOpen === false || opts.closeOnExit === true) {
      shouldClose = true;
    } else {
      shouldClose = !(businessUrl || reusedExisting || navigatedToBusiness);
    }

    if (pageCdp) {
      if (pageCdp._tabIndicatorActive && !shouldClose) {
        if (holdMs > 0) {
          await scheduleTabIndicatorRelease(pageCdp, holdMs).catch(() => {});
        } else {
          await clearTabIndicator(pageCdp).catch(() => {});
        }
      }
      if (pageCdp._focusEmulated && !shouldClose && typeof pageCdp.send === 'function') {
        try { await pageCdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }); } catch {}
      }
      try {
        if (typeof pageCdp.closeAsync === 'function') await pageCdp.closeAsync();
        else pageCdp.close();
      } catch {}
    }
    if (lease) {
      lease.release();
    }

    if (targetId && shouldClose) {
      try {
        const remainingPages = await getBrowserPageTargets(browser);
        if (remainingPages.length <= 1) {
          await browser.send('Target.createTarget', { url: 'about:blank', background: true }).catch(() => {});
        }
        await browser.send('Target.closeTarget', { targetId });
      } catch {}
    }
    if (!externalBrowser) {
      browser.close();
    }
  }
}

function selectTargetForLease(targets, criteria) {
  if (typeof criteria === 'string') {
    return requireTarget(targets, { id: criteria });
  }
  if (!criteria || typeof criteria !== 'object') {
    throw new Error('Explicit target ID, exact URL, or URL/title filter required');
  }
  if (Object.hasOwn(criteria, 'id') || Object.hasOwn(criteria, 'exactUrl')) {
    return requireTarget(targets, criteria);
  }
  const { urlIncludes, origin, titleIncludes } = criteria;
  if (!urlIncludes && !origin && !titleIncludes) {
    return requireTarget(targets, criteria);
  }
  const pages = targets.filter((t) => {
    if (t.type !== 'page') return false;
    if (urlIncludes && !String(t.url || '').includes(urlIncludes)) return false;
    if (origin && extractOrigin(t.url) !== origin) return false;
    if (titleIncludes && !String(t.title || '').includes(titleIncludes)) return false;
    return true;
  });
  if (pages.length === 0) throw new Error('Target missing or ambiguous');
  return pages;
}

/**
 * 复用已有页签的一体化租约入口（查找 Target、绑定租约、挂载 autoUiLock 与心跳，finally 中只释放租约绝不关页面）
 */
async function withLeasedTarget(arg1, arg2, arg3, arg4) {
  let externalBrowser = null;
  let rawCriteria = null;
  let opts = {};
  let callback = null;

  if (arg1 && typeof arg1.send === 'function' && typeof arg1.close === 'function') {
    externalBrowser = arg1;
    rawCriteria = arg2;
    if (typeof arg3 === 'function') {
      callback = arg3;
    } else {
      opts = arg3 || {};
      callback = arg4;
    }
  } else {
    rawCriteria = arg1;
    if (typeof arg2 === 'function') {
      callback = arg2;
    } else {
      opts = arg2 || {};
      callback = arg3;
    }
  }

  if (typeof callback !== 'function') {
    throw new Error('withLeasedTarget requires an execution callback function');
  }

  const port = resolvePort(opts);
  const browser = externalBrowser || await connectBrowser({ quiet: true });

  let lease = null;
  let pageCdp = null;
  let selectedTarget = null;
  let holdMs = 0;

  try {
    const targets = await getBrowserPageTargets(browser);
    const matched = selectTargetForLease(targets, rawCriteria);
    const candidates = Array.isArray(matched) ? matched : [matched];

    for (const candidate of candidates) {
      try {
        lease = acquireTargetLease({
          port,
          targetId: candidate.id,
          ownerTag: opts.ownerTag || 'leased-target',
          ttlMs: opts.ttlMs,
          heartbeat: opts.heartbeat !== false,
        });
        selectedTarget = candidate;
        break;
      } catch (err) {
        if (candidates.length > 1 && err && err.code === 'CDP_TARGET_LEASED') continue;
        throw err;
      }
    }

    if (!lease || !selectedTarget) {
      const error = new Error(`Target is leased by another active task: ${candidates[0].id}`);
      error.code = 'CDP_TARGET_LEASED';
      error.targetId = candidates[0].id;
      throw error;
    }

    const targetId = selectedTarget.id;
    pageCdp = await attachTarget(browser, targetId);
    pageCdp.targetId = targetId;
    pageCdp.port = port;
    pageCdp.browser = browser;
    pageCdp.ownerTag = opts.ownerTag || 'leased-target';
    pageCdp.autoUiLock = opts.autoUiLock !== false;
    pageCdp.activateMode = resolveActivateMode(opts);
    pageCdp.lease = lease;
    if (opts.readOnly) pageCdp.readOnly = opts.readOnly;
    if (opts.tabIndicator !== undefined) pageCdp.tabIndicator = opts.tabIndicator;

    if (pageCdp.activateMode === 'always' && opts.background !== true) {
      try {
        await browser.send('Target.activateTarget', { targetId });
      } catch {}
    } else {
      pageCdp._backgroundCooperative = pageCdp.activateMode === 'never';
      if (typeof pageCdp.send === 'function') {
        try {
          await pageCdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
          pageCdp._focusEmulated = true;
        } catch {}
      }
    }

    holdMs = Number.isFinite(Number(opts.tabIndicatorHoldMs)) ? Math.max(0, Number(opts.tabIndicatorHoldMs)) : 0;
    if (isTabIndicatorEnabled(pageCdp, opts)) {
      const allowBlank = opts.tabIndicator === true || opts.tabIndicator === 'always'
        || process.env.BROWSER_BRIDGE_TAB_INDICATOR === '1' || process.env.BROWSER_BRIDGE_TAB_INDICATOR === 'true';
      await installTabIndicator(pageCdp, {
        label: opts.tabIndicatorLabel || pageCdp.ownerTag || 'AI',
        prefix: opts.tabIndicatorPrefix,
        tone: opts.tabIndicatorTone || 'ok',
        allowBlank,
        autoExpireMs: Math.max(holdMs, Number(opts.ttlMs) || 180000),
        persistAcrossNavigation: holdMs === 0,
      });
    }

    return await callback(pageCdp, {
      targetId,
      target: selectedTarget,
      activate: () => activateTarget(targetId, { browser }),
      lease,
    });
  } finally {
    if (pageCdp) {
      if (pageCdp._tabIndicatorActive) {
        if (holdMs > 0) {
          await scheduleTabIndicatorRelease(pageCdp, holdMs).catch(() => {});
        } else {
          await clearTabIndicator(pageCdp).catch(() => {});
        }
      }
      if (pageCdp._focusEmulated && typeof pageCdp.send === 'function') {
        try { await pageCdp.send('Emulation.setFocusEmulationEnabled', { enabled: false }); } catch {}
      }
      try {
        if (typeof pageCdp.closeAsync === 'function') await pageCdp.closeAsync();
        else pageCdp.close();
      } catch {}
    }
    if (lease) {
      lease.release();
    }
    if (!externalBrowser) {
      browser.close();
    }
  }
}

function assertNotLeasedByOtherProcess(targetId, options = {}) {
  if (typeof targetId !== 'string' || !targetId.trim()) return;
  const port = resolvePort(options);
  const lockDir = resolveLockDir();
  const lockPath = path.join(lockDir, `target-${port}-${sanitizeTargetId(targetId)}.lock`);
  const ownerFile = path.join(lockPath, 'owner.json');
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
  } catch {
    return;
  }
  if (!data || !data.pid || data.pid === process.pid) return;
  const now = Date.now();
  const expired = Number.isFinite(data.expiresAt) && now > data.expiresAt;
  if (!expired && isProcessAlive(data.pid)) {
    const error = new Error(`Target is leased by another active process (PID ${data.pid}): ${targetId}`);
    error.code = 'CDP_TARGET_LEASED';
    error.targetId = targetId;
    throw error;
  }
}

function listActiveLeases(options = {}) {
  const lockDir = resolveLockDir();
  const portFilter = options.port !== undefined && options.port !== null ? Number(options.port) : null;
  const includeStale = Boolean(options.includeStale);
  const targetLeases = [];
  let uiLock = null;

  let entries = [];
  try {
    entries = fs.readdirSync(lockDir, { withFileTypes: true });
  } catch {
    return { lockDir, port: portFilter, uiLock: null, targetLeases: [] };
  }

  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name.includes('.stale-') || name.includes('.releasing-')) continue;
    const targetMatch = /^target-(\d+)-(.+)\.lock$/.exec(name);
    const uiMatch = /^ui-(\d+)\.lock$/.exec(name);
    if (!targetMatch && !uiMatch) continue;

    const lockPath = path.join(lockDir, name);
    const ownerFile = path.join(lockPath, 'owner.json');
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    } catch {
      data = null;
    }

    const lockPort = data && Number.isFinite(Number(data.port))
      ? Number(data.port)
      : Number(targetMatch ? targetMatch[1] : uiMatch[1]);
    if (portFilter !== null && lockPort !== portFilter) continue;

    const pid = data && Number.isInteger(Number(data.pid)) ? Number(data.pid) : null;
    const alive = pid !== null ? isProcessAlive(pid) : false;
    const expired = data && Number.isFinite(data.expiresAt) ? now > data.expiresAt : false;
    const stale = !data || !alive || expired;
    if (stale && !includeStale) continue;

    if (uiMatch) {
      const record = {
        port: lockPort,
        pid,
        ownerTag: data?.ownerTag || '',
        token: data?.token || null,
        acquiredAt: data?.acquiredAt || null,
        expiresAt: data?.expiresAt || null,
        alive,
        expired,
        stale,
        lockPath,
      };
      if (!uiLock || (!stale && uiLock.stale)) uiLock = record;
    } else if (targetMatch) {
      const targetId = (data && typeof data.resource === 'string' && data.resource.startsWith('target:'))
        ? data.resource.slice('target:'.length)
        : targetMatch[2];
      targetLeases.push({
        targetId,
        port: lockPort,
        pid,
        ownerTag: data?.ownerTag || '',
        token: data?.token || null,
        acquiredAt: data?.acquiredAt || null,
        expiresAt: data?.expiresAt || null,
        alive,
        expired,
        stale,
        lockPath,
      });
    }
  }

  targetLeases.sort((a, b) => (a.port - b.port) || String(a.targetId).localeCompare(String(b.targetId)));
  return { lockDir, port: portFilter, uiLock, targetLeases };
}

/**
 * 单浏览器端口多标签并发执行器：
 * - 整个批次仅建立一条浏览器级 CDP WebSocket（或复用外部传入 browser），通过平铺 sessionId 多路复用并发操作多个页面
 * - 不同域名 / about:blank / 显式绑定不同 targetId 的任务按 maxConcurrency 真正并行
 * - 默认同源串联（allowSameOriginParallel=false），避免同站账号写入互相覆盖；显式开启 allowSameOriginParallel=true 时同源任务也会新开独立标签并发（建议仅用于只读查询）
 */
async function runConcurrentTabs(tasks, options = {}) {
  if (!Array.isArray(tasks)) {
    throw new Error('runConcurrentTabs requires an array of tasks');
  }
  if (tasks.length === 0) return [];

  const normalized = tasks.map((item, index) => {
    const spec = typeof item === 'function' ? { fn: item } : item;
    if (!spec || typeof spec !== 'object' || typeof spec.fn !== 'function') {
      throw new Error(`runConcurrentTabs task[${index}] must provide an async fn(page, meta) callback`);
    }
    return {
      index,
      id: spec.id !== undefined ? String(spec.id) : `tab-${index + 1}`,
      spec,
    };
  });

  const maxConcurrency = Math.min(16, Math.max(1, Number.isInteger(options.maxConcurrency)
    ? options.maxConcurrency
    : (Number(options.maxConcurrency) || 4)));
  const allowSameOriginParallel = Boolean(options.allowSameOriginParallel);
  const port = resolvePort(options);
  const defaultActivate = typeof options.activate === 'string'
    ? options.activate
    : (options.activate === true ? 'always' : (options.background === false ? 'on-demand' : 'never'));
  const defaultBackground = options.background !== undefined
    ? Boolean(options.background)
    : (defaultActivate !== 'always');

  const externalBrowser = options.browser && typeof options.browser.send === 'function' && typeof options.browser.close === 'function'
    ? options.browser
    : null;
  const browser = externalBrowser || await connectBrowser({ quiet: true, timeoutMs: options.connectTimeoutMs });

  const results = new Array(normalized.length);
  const originChains = new Map();
  let nextIndex = 0;

  const runSingleTask = async ({ index, id, spec }) => {
    const started = Date.now();
    if (options.signal && options.signal.aborted) {
      results[index] = {
        index,
        id,
        ok: false,
        error: { message: 'Aborted', code: 'ABORT_ERR' },
        targetId: spec.targetId || spec.criteria?.id || null,
        url: spec.url || null,
        durationMs: 0,
      };
      return;
    }

    const tabUrl = spec.url || 'about:blank';
    const hasExplicitTarget = Boolean(spec.targetId || spec.criteria);
    const baseOpts = {
      port,
      ownerTag: spec.ownerTag || `concurrent:${id}`,
      readOnly: spec.readOnly !== undefined ? spec.readOnly : options.readOnly,
      autoUiLock: spec.autoUiLock !== undefined ? spec.autoUiLock : options.autoUiLock,
      activate: spec.activate !== undefined ? spec.activate : defaultActivate,
      background: spec.background !== undefined ? spec.background : defaultBackground,
      ttlMs: spec.ttlMs !== undefined ? spec.ttlMs : options.ttlMs,
      leaseWaitMs: spec.leaseWaitMs !== undefined ? spec.leaseWaitMs : options.leaseWaitMs,
      initialNavWaitMs: spec.initialNavWaitMs !== undefined ? spec.initialNavWaitMs : options.initialNavWaitMs,
      onForeignAttach: spec.onForeignAttach || options.onForeignAttach || 'fail',
      ...( (spec.tabIndicator ?? options.tabIndicator) !== undefined ? { tabIndicator: spec.tabIndicator ?? options.tabIndicator } : {} ),
      ...( (spec.tabIndicatorHoldMs ?? options.tabIndicatorHoldMs) !== undefined ? { tabIndicatorHoldMs: spec.tabIndicatorHoldMs ?? options.tabIndicatorHoldMs } : {} ),
      ...( (spec.tabIndicatorLabel ?? options.tabIndicatorLabel) !== undefined ? { tabIndicatorLabel: spec.tabIndicatorLabel ?? options.tabIndicatorLabel } : {} ),
      ...( (spec.tabIndicatorPrefix ?? options.tabIndicatorPrefix) !== undefined ? { tabIndicatorPrefix: spec.tabIndicatorPrefix ?? options.tabIndicatorPrefix } : {} ),
      ...( (spec.tabIndicatorTone ?? options.tabIndicatorTone) !== undefined ? { tabIndicatorTone: spec.tabIndicatorTone ?? options.tabIndicatorTone } : {} ),
    };

    let boundTargetId = spec.targetId || spec.criteria?.id || null;
    let boundUrl = spec.url || null;
    try {
      let value;
      if (hasExplicitTarget) {
        const criteria = spec.criteria || { id: spec.targetId };
        value = await withLeasedTarget(browser, criteria, baseOpts, async (page, meta) => {
          boundTargetId = meta.targetId;
          boundUrl = meta.target?.url || boundUrl;
          return spec.fn(page, meta);
        });
      } else {
        const dedicatedOpts = {
          ...baseOpts,
          url: tabUrl,
          reuseExisting: spec.reuseExisting !== undefined
            ? spec.reuseExisting
            : (allowSameOriginParallel ? false : options.reuseExisting),
          newTab: spec.newTab !== undefined
            ? spec.newTab
            : (allowSameOriginParallel ? true : Boolean(options.newTab)),
          onLeased: spec.onLeased || (allowSameOriginParallel ? 'newTab' : (options.onLeased || 'wait')),
          forceNavigate: spec.forceNavigate !== undefined ? spec.forceNavigate : options.forceNavigate,
        };
        if (spec.keepOpen !== undefined) dedicatedOpts.keepOpen = spec.keepOpen;
        else if (allowSameOriginParallel && options.keepOpen === undefined && isBusinessUrl(tabUrl)) dedicatedOpts.keepOpen = false;
        else if (options.keepOpen !== undefined) dedicatedOpts.keepOpen = options.keepOpen;
        if (spec.closeOnExit !== undefined) dedicatedOpts.closeOnExit = spec.closeOnExit;

        value = await withDedicatedTab(browser, dedicatedOpts, async (page, meta) => {
          boundTargetId = meta.targetId;
          return spec.fn(page, meta);
        });
      }
      results[index] = {
        index,
        id,
        ok: true,
        value,
        targetId: boundTargetId,
        url: boundUrl,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      results[index] = {
        index,
        id,
        ok: false,
        error: {
          message: err && err.message ? err.message : String(err),
          ...(err && err.code ? { code: err.code } : {}),
        },
        targetId: boundTargetId,
        url: boundUrl,
        durationMs: Date.now() - started,
      };
    }
  };

  const enqueueOriginAware = (entry) => {
    const spec = entry.spec;
    let originKey = '';
    if (!allowSameOriginParallel) {
      if (spec.criteria && spec.criteria.origin) {
        originKey = String(spec.criteria.origin);
      } else if (!spec.targetId && !spec.criteria && isBusinessUrl(spec.url)) {
        originKey = extractOrigin(spec.url);
      }
    }
    if (!originKey) return runSingleTask(entry);
    const prev = originChains.get(originKey) || Promise.resolve();
    const next = prev.then(() => runSingleTask(entry), () => runSingleTask(entry));
    originChains.set(originKey, next);
    return next;
  };

  try {
    const workerCount = Math.min(maxConcurrency, normalized.length);
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        const current = nextIndex++;
        if (current >= normalized.length) break;
        await enqueueOriginAware(normalized[current]);
      }
    });
    await Promise.all(workers);
    return results;
  } finally {
    if (!externalBrowser) {
      try { browser.close(); } catch {}
    }
  }
}

module.exports = {
  resolveLockDir,
  verifyPort,
  isProcessAlive,
  createFileLock,
  acquireTargetLease,
  assertNotLeasedByOtherProcess,
  listActiveLeases,
  withUiLock,
  activateTarget,
  withDedicatedTab,
  withLeasedTarget,
  runConcurrentTabs,
};

