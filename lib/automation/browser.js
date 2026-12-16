const { fail } = require('./errors');

function createBrowser(policy, dependency) {
  const load = () => dependency || require('../cdp');

  async function configured() {
    const cdp = load();
    const config = cdp.resolveConfig();
    if (!config.strict || !config.profile || !config.browser || !config.proxy) {
      throw fail('BROWSER_NOT_CONFIGURED', 'Configure a strict dedicated browser identity before browser operations');
    }
    if (config.attachExisting) throw fail('POLICY_DENIED', 'The unified entry only supports a dedicated browser profile');
    await cdp.identity.verify();
    return { cdp, config };
  }

  function wrap(page, cdp) {
    if (page && page.port && page.targetId && !page._refMap && cdp.scene && typeof cdp.scene.loadRefState === 'function') {
      try {
        const saved = cdp.scene.loadRefState(page.port, page.targetId);
        if (saved) saved.hydrate(page);
      } catch {}
    }
    const methods = {
      ...(page?.targetId ? { targetId: page.targetId } : {}),
      ...(page?.port ? { port: page.port } : {}),
    };
    const reads = ['snapshot', 'snapshotText', 'readUnique', 'waitForSelector'];
    // CDP keys address only the leased page; autoUiLock is disabled in cooperative mode.
    const semantic = ['fillNative', 'typeKeysSafe', 'clickNative', 'selectOption', 'pressKey'];
    const foreground = ['clickByBox', 'dragByBox', 'capturePagePng', 'captureUniquePng'];
    for (const name of [...reads, ...semantic, ...foreground]) {
      methods[name] = async (...args) => {
        policy.signal?.throwIfAborted();
        if (semantic.includes(name) || ['clickByBox', 'dragByBox', 'pressKey'].includes(name)) {
          if (policy.readOnly) throw fail('READ_ONLY_BLOCKED', 'This browser action requires an explicitly writable task');
        }
        if (foreground.includes(name) && policy.mode !== 'exclusive') {
          throw fail('FOREGROUND_REQUIRED', 'This browser action requires exclusive mode');
        }
        const invoke = async () => {
          const out = await cdp[name](page, ...args);
          if (name === 'snapshot' && page?.port && page?.targetId && page?._refMap && cdp.scene && typeof cdp.scene.saveRefState === 'function') {
            try { cdp.scene.saveRefState(page.port, page.targetId, out, page._refMap); } catch {}
          }
          return out;
        };
        if (semantic.includes(name) && policy.mode === 'cooperative') {
          return cdp.withUiLock(invoke, { port: page.port, timeoutMs: policy.timeoutMs });
        }
        return invoke();
      };
    }
    methods.hover = async (selector, guard) => {
      if (policy.readOnly) throw fail('READ_ONLY_BLOCKED', 'Page hover requires an explicitly writable task');
      if (typeof selector !== 'string' || !selector.trim() || typeof guard !== 'string' || !guard.trim()) {
        throw fail('INVALID_ARGS', 'Page hover requires a selector and context guard');
      }
      policy.signal?.throwIfAborted();
      return cdp.withUiLock(async () => {
        const query = cdp.buildFindElementsExpression(page, selector);
        const point = await page.evalChecked('(()=>{if(!(' + guard + '))throw Error("Context guard failed before hover");const es=' + query + ';if(es.length!==1)throw Error("Hover target must be unique; matched "+es.length);const r=es[0].getBoundingClientRect();if(r.width<1||r.height<1)throw Error("Hover target unavailable");return {x:r.x+r.width/2,y:r.y+r.height/2}})()');
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw fail('INVALID_TARGET', 'Page hover did not resolve a finite target point');
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none' });
        if (!await page.evalChecked(guard)) throw fail('CONTEXT_CHANGED', 'Page context changed after hover', { delivery: 'unknown', retry: 'unsafe' });
        return { hovered: true };
      }, { port: page.port, timeoutMs: policy.timeoutMs });
    };
    methods.hoverAndClick = async (hoverSelector, clickSelector, guard, options = {}) => {
      if (policy.readOnly) throw fail('READ_ONLY_BLOCKED', 'Page hoverAndClick requires an explicitly writable task');
      if (options?.box && policy.mode !== 'exclusive') throw fail('FOREGROUND_REQUIRED', 'Box hoverAndClick requires exclusive mode');
      if (typeof hoverSelector !== 'string' || !hoverSelector.trim() || typeof clickSelector !== 'string' || !clickSelector.trim() || typeof guard !== 'string' || !guard.trim()) {
        throw fail('INVALID_ARGS', 'Page hoverAndClick requires hoverSelector, clickSelector, and context guard');
      }
      policy.signal?.throwIfAborted();
      const invoke = () => {
        if (typeof cdp.hoverAndClick === 'function') return cdp.hoverAndClick(page, hoverSelector, clickSelector, guard, options);
        throw fail('INVALID_TARGET', 'Backend does not implement hoverAndClick');
      };
      return policy.mode === 'cooperative'
        ? cdp.withUiLock(invoke, { port: page.port, timeoutMs: policy.timeoutMs })
        : invoke();
    };
    return Object.freeze(methods);
  }

  async function lease(kind, criteria, callback) {
    if (!criteria || typeof criteria !== 'object' || Array.isArray(criteria) || typeof callback !== 'function') {
      throw fail('INVALID_ARGS', 'Browser lease requires explicit target options and a callback');
    }
    if (kind === 'withDedicatedTab' && (typeof criteria.url !== 'string' || !criteria.url.trim())) {
      throw fail('INVALID_ARGS', 'A dedicated tab requires an explicit URL');
    }
    for (const key of ['readOnly', 'autoUiLock', 'background', 'activate', 'keepOpen', 'closeOnExit', 'forceNavigate', 'heartbeat']) {
      if (Object.hasOwn(criteria, key)) throw fail('POLICY_DENIED', `Browser lease option ${key} is controlled by the task`);
    }
    if (criteria.newTab || criteria.newWindow || criteria.reuseExisting === false || criteria.onLeased === 'newTab') {
      throw fail('POLICY_DENIED', 'The task entry preserves same-site tab reuse and serial ownership');
    }
    for (const key of ['ttlMs', 'leaseWaitMs']) {
      if (criteria[key] !== undefined && (!Number.isInteger(criteria[key]) || criteria[key] < (key === 'ttlMs' ? 1000 : 0) || criteria[key] > 300000)) {
        throw fail('INVALID_ARGS', 'Browser lease timing must be a bounded integer');
      }
    }
    policy.signal?.throwIfAborted();
    const { cdp, config } = await configured();
    if (criteria.port !== undefined && criteria.port !== config.port) throw fail('POLICY_DENIED', 'Browser lease port must match the configured identity');
    const silent = Boolean(policy.noActivate) || policy.mode === 'cooperative';
    const options = {
      ...criteria,
      port: config.port,
      readOnly: policy.readOnly,
      autoUiLock: policy.mode === 'exclusive',
      background: silent,
      activate: policy.noActivate ? 'never' : (policy.mode === 'exclusive' ? 'on-demand' : false),
      onForeignAttach: 'fail',
      heartbeat: true,
      leaseWaitMs: Math.min(criteria.leaseWaitMs ?? policy.timeoutMs, policy.timeoutMs),
      ...(policy.tabIndicator !== undefined ? { tabIndicator: policy.tabIndicator } : {}),
      ...(policy.tabIndicatorHoldMs !== undefined ? { tabIndicatorHoldMs: policy.tabIndicatorHoldMs } : {}),
    };
    if (/^https?:/i.test(criteria.url || criteria.exactUrl || '')) {
      options.keepOpen = true;
      options.closeOnExit = false;
    }
    const run = async page => callback(wrap(page, cdp));
    return kind === 'withLeasedTarget'
      ? cdp.withLeasedTarget(criteria, options, run)
      : cdp.withDedicatedTab(options, run);
  }

  async function listActiveLeases(opts = {}) {
    policy.signal?.throwIfAborted();
    const { cdp, config } = await configured();
    return cdp.listActiveLeases({ port: config.port, includeStale: Boolean(opts?.includeStale) });
  }

  async function runConcurrentTabs(tasks, opts = {}) {
    if (!Array.isArray(tasks)) throw fail('INVALID_ARGS', 'runConcurrentTabs requires an array of tasks');
    if (opts && (typeof opts !== 'object' || Array.isArray(opts))) {
      throw fail('INVALID_ARGS', 'runConcurrentTabs options must be an object');
    }
    if (opts.allowSameOriginParallel === true && !policy.readOnly) {
      throw fail('POLICY_DENIED', 'Same-origin parallel tabs are only permitted in read-only mode');
    }
    for (const key of ['readOnly', 'autoUiLock', 'background', 'activate', 'heartbeat']) {
      if (Object.hasOwn(opts, key)) throw fail('POLICY_DENIED', `Concurrent tab option ${key} is controlled by the task`);
    }
    policy.signal?.throwIfAborted();
    const { cdp, config } = await configured();
    if (opts.port !== undefined && opts.port !== config.port) {
      throw fail('POLICY_DENIED', 'Browser lease port must match the configured identity');
    }
    const wrappedTasks = tasks.map((item, idx) => {
      const spec = typeof item === 'function' ? { fn: item } : item;
      if (!spec || typeof spec !== 'object' || typeof spec.fn !== 'function') {
        throw fail('INVALID_ARGS', `runConcurrentTabs task[${idx}] requires an fn callback`);
      }
      for (const key of ['readOnly', 'autoUiLock', 'background', 'activate', 'heartbeat']) {
        if (Object.hasOwn(spec, key)) throw fail('POLICY_DENIED', `Concurrent tab option ${key} is controlled by the task`);
      }
      return {
        ...spec,
        fn: async (page, meta) => spec.fn(wrap(page, cdp), meta),
      };
    });
    return cdp.runConcurrentTabs(wrappedTasks, {
      port: config.port,
      maxConcurrency: opts.maxConcurrency,
      allowSameOriginParallel: Boolean(opts.allowSameOriginParallel),
      keepOpen: opts.keepOpen,
      readOnly: policy.readOnly,
      autoUiLock: policy.mode === 'exclusive',
      background: Boolean(policy.noActivate) || policy.mode === 'cooperative',
      activate: policy.noActivate ? 'never' : (policy.mode === 'exclusive' ? 'on-demand' : 'never'),
      onForeignAttach: 'fail',
      signal: policy.signal,
      ttlMs: opts.ttlMs,
      leaseWaitMs: opts.leaseWaitMs,
      ...(policy.tabIndicator !== undefined ? { tabIndicator: policy.tabIndicator } : {}),
      ...(policy.tabIndicatorHoldMs !== undefined ? { tabIndicatorHoldMs: policy.tabIndicatorHoldMs } : {}),
    });
  }

  return Object.freeze({
    withDedicatedTab: (options, callback) => lease('withDedicatedTab', options, callback),
    withLeasedTarget: (options, callback) => lease('withLeasedTarget', options, callback),
    listActiveLeases,
    runConcurrentTabs,
  });
}

module.exports = { createBrowser };
