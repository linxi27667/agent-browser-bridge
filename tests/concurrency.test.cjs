const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sleep } = require('../lib/cdp/client');
const {
  resolveLockDir,
  verifyPort,
  isProcessAlive,
  createFileLock,
  acquireTargetLease,
  listActiveLeases,
  withUiLock,
  activateTarget,
  withDedicatedTab,
  withLeasedTarget,
  runConcurrentTabs,
} = require('../lib/cdp/concurrency');

const testLockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-browser-bridge-concurrency-'));
process.env.BROWSER_BRIDGE_LOCK_DIR = testLockDir;

test.after(() => {
  try {
    fs.rmSync(testLockDir, { recursive: true, force: true });
  } catch {}
});

test('resolveLockDir honors BROWSER_BRIDGE_LOCK_DIR', () => {
  assert.equal(resolveLockDir(), testLockDir);
});

test('isProcessAlive correctly detects current and dead PIDs', () => {
  assert.equal(isProcessAlive(process.pid), true);
  assert.equal(isProcessAlive(99999999), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive('invalid'), false);
});

test('acquireTargetLease requires non-empty targetId', () => {
  assert.throws(() => acquireTargetLease(''), /targetId/);
  assert.throws(() => acquireTargetLease({}), /targetId/);
  assert.throws(() => acquireTargetLease({ targetId: '   ' }), /targetId/);
});

test('acquireTargetLease locks target and rejects concurrent lease on same targetId', () => {
  const targetId = 'tab-alpha-001';
  const lease1 = acquireTargetLease({ port: 9224, targetId, ownerTag: 'task1' });
  assert.equal(lease1.targetId, targetId);
  assert.ok(fs.existsSync(lease1.leasePath));

  const owner = JSON.parse(fs.readFileSync(path.join(lease1.leasePath, 'owner.json'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.resource, 'target:' + targetId);

  assert.throws(
    () => acquireTargetLease({ port: 9224, targetId, ownerTag: 'task2' }),
    (err) => err.code === 'CDP_TARGET_LEASED' && err.targetId === targetId
  );

  const lease2 = acquireTargetLease({ port: 9224, targetId: 'tab-beta-002', ownerTag: 'task2' });
  assert.equal(lease2.targetId, 'tab-beta-002');
  lease2.release();

  lease1.release();
  assert.equal(fs.existsSync(lease1.leasePath), false);

  const lease1Again = acquireTargetLease({ port: 9224, targetId, ownerTag: 'task3' });
  assert.ok(lease1Again);
  lease1Again.release();
});

test('acquireTargetLease auto-heals stale locks from dead processes or expired TTL', () => {
  const targetId = 'tab-stale-003';
  const lockDir = resolveLockDir();
  const lockPath = path.join(lockDir, `target-9224-${targetId}.lock`);
  fs.mkdirSync(lockPath, { recursive: true });

  fs.writeFileSync(
    path.join(lockPath, 'owner.json'),
    JSON.stringify({
      pid: 99999999,
      port: 9224,
      resource: 'target:' + targetId,
      ownerTag: 'crashed-process',
      acquiredAt: Date.now() - 10000,
      expiresAt: Date.now() + 100000,
    })
  );

  const lease = acquireTargetLease({ port: 9224, targetId, ownerTag: 'recovery-task' });
  assert.ok(lease);
  const newOwner = JSON.parse(fs.readFileSync(path.join(lockPath, 'owner.json'), 'utf8'));
  assert.equal(newOwner.pid, process.pid);
  assert.equal(newOwner.ownerTag, 'recovery-task');
  lease.release();
});

test('withUiLock serializes executions without overlap', async () => {
  const runTask = (tag, durationMs) =>
    withUiLock(
      async () => {
        const start = Date.now();
        await sleep(durationMs);
        const end = Date.now();
        return { tag, start, end };
      },
      { port: 9224, pollMs: 20 }
    );

  const [resA, resB] = await Promise.all([runTask('taskA', 120), runTask('taskB', 120)]);
  const first = resA.start < resB.start ? resA : resB;
  const second = resA.start < resB.start ? resB : resA;

  assert.ok(
    second.start >= first.end - 10,
    `Critical sections must not overlap: first.end=${first.end}, second.start=${second.start}`
  );
});

test('withUiLock times out when lock cannot be obtained within timeoutMs', async () => {
  const lockDir = resolveLockDir();
  const lockPath = path.join(lockDir, 'ui-9224.lock');
  fs.mkdirSync(lockPath, { recursive: true });

  fs.writeFileSync(
    path.join(lockPath, 'owner.json'),
    JSON.stringify({
      pid: process.pid,
      port: 9224,
      resource: 'ui:9224',
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 100000,
    })
  );

  try {
    await assert.rejects(
      withUiLock(async () => 'never', { port: 9224, timeoutMs: 150, pollMs: 30 }),
      (err) => err.code === 'CDP_UI_LOCK_TIMEOUT' && err.port === 9224
    );
  } finally {
    fs.rmSync(lockPath, { recursive: true, force: true });
  }
});

test('withUiLock auto-recovers stale UI lock from dead process', async () => {
  const lockDir = resolveLockDir();
  const lockPath = path.join(lockDir, 'ui-9224.lock');
  fs.mkdirSync(lockPath, { recursive: true });

  fs.writeFileSync(
    path.join(lockPath, 'owner.json'),
    JSON.stringify({
      pid: 99999999,
      port: 9224,
      resource: 'ui:9224',
      acquiredAt: Date.now() - 5000,
      expiresAt: Date.now() + 10000,
    })
  );

  let ran = false;
  await withUiLock(
    async () => {
      ran = true;
    },
    { port: 9224, timeoutMs: 500, pollMs: 30 }
  );

  assert.equal(ran, true);
  assert.equal(fs.existsSync(lockPath), false);
});

test('activateTarget requires valid targetId', async () => {
  await assert.rejects(activateTarget(''), /targetId/);
  await assert.rejects(activateTarget('  '), /targetId/);
});

test('withDedicatedTab requires callback function', async () => {
  await assert.rejects(withDedicatedTab({}), /callback/);
});

test('createFileLock ownership token prevents stale lock release from deleting active new lock', async () => {
  const lockDir = resolveLockDir();
  const lockPath = path.join(lockDir, 'test-token-lock.lock');

  const oldLock = createFileLock(lockPath, { ttlMs: 100, ownerTag: 'old' });
  assert.ok(oldLock);
  await sleep(150);

  const newLock = createFileLock(lockPath, { ttlMs: 60000, ownerTag: 'new' });
  assert.ok(newLock);
  assert.notEqual(oldLock.token, newLock.token);

  assert.equal(oldLock.renew(), false);
  oldLock.release();
  assert.equal(fs.existsSync(lockPath), true);

  newLock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('withDedicatedTab preserves business http(s) tabs by default and reuses existing matching tab', async () => {
  const closedTargets = [];
  const createdTargets = [];
  const fakeBrowser = {
    send: async (method, params) => {
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 'existing-k3-tab', type: 'page', title: 'K3Cloud', url: 'http://k3cloud.example.internal/K3Cloud/html5/index.aspx' },
          ],
        };
      }
      if (method === 'Target.createTarget') {
        createdTargets.push(params);
        return { targetId: 'created-tab-1' };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'sess-k3-1' };
      }
      if (method === 'Target.activateTarget' || method === 'Target.detachFromTarget') {
        return {};
      }
      if (method === 'Target.closeTarget') {
        closedTargets.push(params.targetId);
        return {};
      }
      return {};
    },
    close: () => {},
    isDead: () => null,
    on: () => () => {},
    ready: Promise.resolve(),
  };

  let attachedTargetId = null;
  let wasReused = false;
  await withDedicatedTab(fakeBrowser, { port: 9224, url: 'http://k3cloud.example.internal/K3Cloud' }, async (page, meta) => {
    attachedTargetId = page.targetId;
    wasReused = meta.reusedExisting;
  });

  assert.equal(attachedTargetId, 'existing-k3-tab');
  assert.equal(wasReused, true);
  assert.equal(createdTargets.length, 0, 'Should reuse existing K3 tab instead of creating duplicate tab');
  assert.equal(closedTargets.length, 0, 'Should NEVER auto-close a business http(s) tab on exit');
});

test('withDedicatedTab protects the last remaining browser tab when closing about:blank', async () => {
  const calls = [];
  const fakeBrowser = {
    send: async (method, params) => {
      calls.push({ method, params });
      if (method === 'Target.createTarget') {
        return { targetId: calls.filter((c) => c.method === 'Target.createTarget').length === 1 ? 'scratch-1' : 'guard-blank' };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'sess-scratch-1' };
      }
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [{ targetId: 'scratch-1', type: 'page', title: 'blank', url: 'about:blank' }],
        };
      }
      return {};
    },
    close: () => {},
    isDead: () => null,
    on: () => () => {},
    ready: Promise.resolve(),
  };

  await withDedicatedTab(fakeBrowser, { port: 9224, url: 'about:blank' }, async () => {});

  const createCalls = calls.filter((c) => c.method === 'Target.createTarget');
  const closeCalls = calls.filter((c) => c.method === 'Target.closeTarget');
  assert.equal(createCalls.length, 2, 'Should create replacement blank tab before closing the last tab');
  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].params.targetId, 'scratch-1');
});

test('withLeasedTarget attaches to existing tab by urlIncludes and never closes it', async () => {
  const closedTargets = [];
  const fakeBrowser = {
    send: async (method, params) => {
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 'k3-main-tab', type: 'page', title: '金蝶云星空', url: 'http://k3cloud.example.internal/K3Cloud/html5/' },
          ],
        };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: 'sess-leased' };
      }
      if (method === 'Target.closeTarget') {
        closedTargets.push(params.targetId);
      }
      return {};
    },
    close: () => {},
    isDead: () => null,
    on: () => () => {},
    ready: Promise.resolve(),
  };

  let gotId = null;
  await withLeasedTarget(fakeBrowser, { urlIncludes: 'k3cloud.example.internal' }, { port: 9224 }, async (page) => {
    gotId = page.targetId;
  });
  assert.equal(gotId, 'k3-main-tab');
  assert.equal(closedTargets.length, 0);
});

test('verifyPort allows explicit port when env is unconfigured and rejects mismatch when CDP_HTTP is set', () => {
  const prevCdpHttp = process.env.CDP_HTTP;
  const prevReq = process.env.BROWSER_BRIDGE_REQUIRE_INSTANCE;
  delete process.env.CDP_HTTP;
  delete process.env.BROWSER_BRIDGE_REQUIRE_INSTANCE;
  try {
    assert.equal(verifyPort(19996), 19996);
    process.env.CDP_HTTP = 'http://127.0.0.1:9224';
    assert.equal(verifyPort(9224), 9224);
    assert.throws(() => verifyPort(9222), (err) => err.code === 'CDP_PORT_MISMATCH' && err.port === 9222 && err.configuredPort === 9224);
  } finally {
    if (prevCdpHttp === undefined) delete process.env.CDP_HTTP;
    else process.env.CDP_HTTP = prevCdpHttp;
    if (prevReq === undefined) delete process.env.BROWSER_BRIDGE_REQUIRE_INSTANCE;
    else process.env.BROWSER_BRIDGE_REQUIRE_INSTANCE = prevReq;
  }
});

test('withDedicatedTab and withLeasedTarget do not activate target on attach in default on-demand mode and toggle focus emulation', async () => {
  const calls = [];
  const fakeBrowser = {
    send: async (method, params, sessionId) => {
      calls.push({ method, params, sessionId });
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 'tab-ondemand-1', type: 'page', title: 'App', url: 'https://app.example.test/' },
          ],
        };
      }
      if (method === 'Target.attachToTarget') return { sessionId: 'sess-od-1' };
      return {};
    },
    close: () => {},
    isDead: () => null,
    on: () => () => {},
    ready: Promise.resolve(),
  };

  await withLeasedTarget(fakeBrowser, { id: 'tab-ondemand-1' }, { port: 9224 }, async (page) => {
    assert.equal(page.activateMode, 'on-demand');
  });

  assert.equal(calls.filter((c) => c.method === 'Target.activateTarget').length, 0);
  const focusCalls = calls.filter((c) => c.method === 'Emulation.setFocusEmulationEnabled');
  assert.deepEqual(focusCalls.map((c) => c.params.enabled), [true, false]);
});

test('listActiveLeases reports live target leases and UI lock while filtering stale locks by default', () => {
  const lease = acquireTargetLease({ port: 9240, targetId: 'tab-live-1', ownerTag: 'agent-a' });
  const stalePath = path.join(resolveLockDir(), 'target-9240-tab-dead-1.lock');
  fs.mkdirSync(stalePath, { recursive: true });
  fs.writeFileSync(path.join(stalePath, 'owner.json'), JSON.stringify({
    pid: 99999999,
    port: 9240,
    resource: 'target:tab-dead-1',
    token: 'dead-tok',
    ownerTag: 'dead-agent',
    acquiredAt: Date.now() - 5000,
    expiresAt: Date.now() + 60000,
  }));

  try {
    const activeOnly = listActiveLeases({ port: 9240 });
    assert.equal(activeOnly.targetLeases.length, 1);
    assert.equal(activeOnly.targetLeases[0].targetId, 'tab-live-1');
    assert.equal(activeOnly.targetLeases[0].ownerTag, 'agent-a');
    assert.equal(activeOnly.targetLeases[0].stale, false);

    const withStale = listActiveLeases({ port: 9240, includeStale: true });
    assert.equal(withStale.targetLeases.length, 2);
    const dead = withStale.targetLeases.find((l) => l.targetId === 'tab-dead-1');
    assert.ok(dead && dead.stale === true);
  } finally {
    lease.release();
    try { fs.rmSync(stalePath, { recursive: true, force: true }); } catch {}
  }
});

test('runConcurrentTabs runs cross-origin tabs in parallel over one browser WS, serializes same-origin by default, and supports allowSameOriginParallel', async () => {
  let seq = 0;
  const targets = new Map();
  const createdUrls = [];
  const closedIds = [];
  const fakeBrowser = {
    send: async (method, params) => {
      if (method === 'Target.getTargets') {
        return { targetInfos: [...targets.values()] };
      }
      if (method === 'Target.createTarget') {
        const id = `conc-tab-${++seq}`;
        createdUrls.push(params.url);
        targets.set(id, { targetId: id, type: 'page', title: id, url: params.url });
        return { targetId: id };
      }
      if (method === 'Target.attachToTarget') {
        return { sessionId: `sess-${params.targetId}` };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { href: 'https://loaded.test/', ready: 'complete' } } };
      }
      if (method === 'Target.closeTarget') {
        closedIds.push(params.targetId);
        targets.delete(params.targetId);
        return {};
      }
      return {};
    },
    close: () => {},
    isDead: () => null,
    on: () => () => {},
    ready: Promise.resolve(),
  };

  // 1. Cross-origin tasks run concurrently (overlap in time) and isolate errors
  const timeline = [];
  const crossResults = await runConcurrentTabs([
    {
      id: 'site-a',
      url: 'https://alpha.example.test/page',
      keepOpen: false,
      fn: async (page) => {
        const start = Date.now();
        await sleep(80);
        const end = Date.now();
        timeline.push({ id: 'site-a', start, end, targetId: page.targetId });
        return 'ok-a';
      },
    },
    {
      id: 'site-b',
      url: 'https://beta.example.test/page',
      keepOpen: false,
      fn: async (page) => {
        const start = Date.now();
        await sleep(80);
        const end = Date.now();
        timeline.push({ id: 'site-b', start, end, targetId: page.targetId });
        return 'ok-b';
      },
    },
    {
      id: 'site-err',
      url: 'https://gamma.example.test/page',
      keepOpen: false,
      fn: async () => {
        const err = new Error('tab boom');
        err.code = 'BOOM';
        throw err;
      },
    },
  ], { browser: fakeBrowser, port: 9241, maxConcurrency: 3 });

  assert.equal(crossResults.length, 3);
  assert.equal(crossResults[0].ok, true);
  assert.equal(crossResults[0].value, 'ok-a');
  assert.equal(crossResults[1].ok, true);
  assert.equal(crossResults[1].value, 'ok-b');
  assert.equal(crossResults[2].ok, false);
  assert.equal(crossResults[2].error.code, 'BOOM');
  assert.notEqual(crossResults[0].targetId, crossResults[1].targetId);
  const tA = timeline.find((x) => x.id === 'site-a');
  const tB = timeline.find((x) => x.id === 'site-b');
  assert.ok(Math.max(tA.start, tB.start) < Math.min(tA.end, tB.end), 'Cross-origin tabs should overlap in execution');

  // 2. Same-origin tasks serialize by default (allowSameOriginParallel: false)
  const sameOriginSerial = [];
  await runConcurrentTabs([
    {
      id: 'same-1',
      url: 'https://same.example.test/1',
      fn: async () => {
        const start = Date.now();
        await sleep(60);
        sameOriginSerial.push({ id: 'same-1', start, end: Date.now() });
      },
    },
    {
      id: 'same-2',
      url: 'https://same.example.test/2',
      fn: async () => {
        const start = Date.now();
        await sleep(60);
        sameOriginSerial.push({ id: 'same-2', start, end: Date.now() });
      },
    },
  ], { browser: fakeBrowser, port: 9241, maxConcurrency: 4, allowSameOriginParallel: false });
  assert.ok(sameOriginSerial[1].start >= sameOriginSerial[0].end - 10, 'Same-origin tasks must serialize by default');

  // 3. Same-origin tasks run in parallel on distinct tabs when allowSameOriginParallel: true
  const sameOriginParallel = [];
  const parallelRes = await runConcurrentTabs([
    {
      id: 'par-1',
      url: 'https://parallel.example.test/1',
      fn: async () => {
        const start = Date.now();
        await sleep(80);
        sameOriginParallel.push({ id: 'par-1', start, end: Date.now() });
        return 1;
      },
    },
    {
      id: 'par-2',
      url: 'https://parallel.example.test/2',
      fn: async () => {
        const start = Date.now();
        await sleep(80);
        sameOriginParallel.push({ id: 'par-2', start, end: Date.now() });
        return 2;
      },
    },
  ], { browser: fakeBrowser, port: 9241, maxConcurrency: 4, allowSameOriginParallel: true });
  assert.notEqual(parallelRes[0].targetId, parallelRes[1].targetId);
  assert.ok(
    Math.max(sameOriginParallel[0].start, sameOriginParallel[1].start) < Math.min(sameOriginParallel[0].end, sameOriginParallel[1].end),
    'allowSameOriginParallel should run same-origin tabs concurrently'
  );
  assert.ok(closedIds.length >= 2, 'Parallel temporary tabs should close cleanly when keepOpen=false');
});
