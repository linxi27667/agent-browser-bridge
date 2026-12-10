const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const cdp = require('../lib/cdp');

test('auth inspect and image capture stop when the context guard fails', async () => {
  let sent = 0;
  const fake = { evalChecked: async () => false, send: async () => sent++ };
  await assert.rejects(cdp.inspectAuth(fake, { guardExpression: 'false', captchaSelector: '#c' }), /guard/);
  await assert.rejects(cdp.captureUniquePng(fake, '#c', 'false'), /guard/);
  await assert.rejects(cdp.waitForUserAuth(fake, { guardExpression: 'true' }), /ready selector/);
  assert.equal(sent, 0);
});

test('auth inspect reports a blocking unique captcha', async () => {
  const fake = {
    evalChecked: async expression => {
      if (expression === 'true') return true;
      assert.match(expression, /#captcha-box/);
      assert.match(expression, /#ready/);
      return { loginVisible: false, captchaVisible: true, ready: false, blocked: true, businessWrites: 0 };
    }
  };
  const state = await cdp.inspectAuth(fake, {
    guardExpression: 'true',
    captchaSelector: '#captcha-box',
    readySelector: '#ready'
  });
  assert.equal(state.blocked, true);
  assert.equal(state.captchaVisible, true);
});

test('user auth wait times out while still blocked', async () => {
  const fake = {
    evalChecked: async expression => expression === 'true'
      ? true
      : { loginVisible: false, captchaVisible: true, ready: false, blocked: true, businessWrites: 0 }
  };
  await assert.rejects(
    cdp.waitForUserAuth(fake, {
      guardExpression: 'true',
      captchaSelector: '#c',
      readySelector: '#ready',
      timeoutMs: 20,
      intervalMs: 5,
      onWait: () => {}
    }),
    { code: 'USER_AUTH_REQUIRED' }
  );
});

test('auth counts a visible blocker while hidden elements leave the business page ready', async () => {
  const element = (visible, hiddenAncestor = false) => ({
    isConnected: true,
    closest: () => hiddenAncestor ? {} : null,
    checkVisibility: () => visible,
    getBoundingClientRect: () => ({ width: 100, height: 50 })
  });
  const matches = { '#c': [element(false), element(true, true)], '#ready': [element(true)] };
  const fake = {
    evalChecked: async expression => vm.runInNewContext(expression, {
      document: { querySelectorAll: selector => matches[selector] }
    })
  };
  const auth = { guardExpression: 'true', captchaSelector: '#c', readySelector: '#ready' };
  let prompts = 0;
  const ready = await cdp.waitForUserAuth(fake, { ...auth, onWait: () => prompts++ });
  assert.equal(ready.ready, true);
  assert.equal(ready.blocked, false);
  assert.equal(prompts, 0);

  matches['#c'].push(element(true));
  const blocked = await cdp.inspectAuth(fake, auth);
  assert.equal(blocked.ready, true);
  assert.equal(blocked.blocked, true);
});

test('one handoff resumes on business readiness without prompting during loading', async () => {
  let attempts = 0;
  const fake = {
    evalChecked: async expression => {
      if (expression === 'true') return true;
      const blocked = ++attempts === 2 || attempts === 3;
      return { blocked, ready: attempts >= 3 };
    }
  };
  let prompts = 0;
  const state = await cdp.waitForUserAuth(fake, {
    guardExpression: 'true',
    readySelector: '#ready',
    captchaSelector: '#c',
    timeoutMs: 1000,
    readyTimeoutMs: 500,
    intervalMs: 5,
    onWait: () => { prompts++; }
  });
  assert.equal(attempts, 4);
  assert.equal(prompts, 1);
  assert.equal(state.ready, true);
  assert.equal(state.blocked, false);
});

test('a slow page without an auth blocker times out silently', async () => {
  const fake = {
    evalChecked: async expression => expression === 'true' ? true : { blocked: false, ready: false }
  };
  await assert.rejects(cdp.waitForUserAuth(fake, {
    guardExpression: 'true',
    readySelector: '#ready',
    timeoutMs: 1000,
    readyTimeoutMs: 15,
    intervalMs: 5,
    onWait: () => assert.fail('A slow page should not prompt the user')
  }), { code: 'USER_AUTH_NOT_READY' });
});
