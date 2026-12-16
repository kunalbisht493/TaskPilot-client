import test from 'node:test';
import assert from 'node:assert/strict';
import { purgeTaskpilotStorage, performLogout } from '../src/utils/authStorage.js';
import { isSafeHttpsUrl } from '../src/utils/urlSecurity.js';
import { apiClient, setUnauthorizedHandler, getFriendlyStatusMessage } from '../src/api/client.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test('purgeTaskpilotStorage removes all taskpilot_* keys and keeps unrelated keys', () => {
  const prevWindow = globalThis.window;
  const localStorage = createMemoryStorage({
    taskpilot_session_id: 'sess_1',
    taskpilot_conversation_id: 'conv_1',
    taskpilot_steps: '[]',
    taskpilot_custom_future_key: 'abc',
    other_app_key: 'keep',
  });
  const sessionStorage = createMemoryStorage({
    taskpilot_temp: 'xyz',
    unrelated: 'keep2',
  });
  globalThis.window = { localStorage, sessionStorage };

  try {
    purgeTaskpilotStorage();
    assert.equal(localStorage.getItem('taskpilot_session_id'), null);
    assert.equal(localStorage.getItem('taskpilot_conversation_id'), null);
    assert.equal(localStorage.getItem('taskpilot_steps'), null);
    assert.equal(localStorage.getItem('taskpilot_custom_future_key'), null);
    assert.equal(localStorage.getItem('other_app_key'), 'keep');
    assert.equal(sessionStorage.getItem('taskpilot_temp'), null);
    assert.equal(sessionStorage.getItem('unrelated'), 'keep2');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('performLogout purges taskpilot_* keys, clears user, and calls resetSession({ full: true }) even if logout request fails', async () => {
  const prevWindow = globalThis.window;
  const localStorage = createMemoryStorage({
    taskpilot_session_id: 'sess_1',
    taskpilot_conversation_id: 'conv_1',
    taskpilot_active_goal: 'test',
    unrelated: 'keep',
  });
  const sessionStorage = createMemoryStorage({ taskpilot_extra: '1' });
  globalThis.window = { localStorage, sessionStorage };

  let currentUser = { id: 'u1' };
  const resetCalls = [];

  try {
    await assert.rejects(() =>
      performLogout({
        logoutRequest: async () => {
          throw new Error('network error');
        },
        setUser: (u) => {
          currentUser = u;
        },
        resetSession: (opts) => {
          resetCalls.push(opts);
        },
      })
    );

    assert.equal(currentUser, null);
    assert.equal(localStorage.getItem('taskpilot_session_id'), null);
    assert.equal(localStorage.getItem('taskpilot_conversation_id'), null);
    assert.equal(localStorage.getItem('taskpilot_active_goal'), null);
    assert.equal(localStorage.getItem('unrelated'), 'keep');
    assert.equal(sessionStorage.getItem('taskpilot_extra'), null);
    assert.deepEqual(resetCalls, [{ full: true }]);
  } finally {
    globalThis.window = prevWindow;
  }
});

test('isSafeHttpsUrl allows only valid https:// URLs', () => {
  assert.equal(isSafeHttpsUrl('https://meet.google.com/abc-defg-hij'), true);
  assert.equal(isSafeHttpsUrl('https://example.com/path?a=1'), true);
  assert.equal(isSafeHttpsUrl('http://meet.google.com/abc-defg-hij'), false);
  assert.equal(isSafeHttpsUrl('http://example.com'), false);
  assert.equal(isSafeHttpsUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpsUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHttpsUrl(''), false);
  assert.equal(isSafeHttpsUrl(null), false);
});

test('apiClient handles 401 by triggering unauthorizedHandler and 403/404/413/429 without retry loops', async () => {
  const prevFetch = globalThis.fetch;
  let fetchCount = 0;
  let unauthorizedCount = 0;

  setUnauthorizedHandler(() => {
    unauthorizedCount += 1;
  });

  try {
    // 401 triggers unauthorized handler once and does not retry
    globalThis.fetch = async (url, options) => {
      fetchCount += 1;
      assert.equal(options.credentials, 'include');
      return new Response(JSON.stringify({ error: 'Authentication required.' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    await assert.rejects(
      () => apiClient('/api/tasks'),
      (err) => err.status === 401 && err.message === 'Authentication required.'
    );
    assert.equal(fetchCount, 1);
    assert.equal(unauthorizedCount, 1);

    // 429 includes Retry-After seconds and does not retry
    fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ error: 'Too many requests.' }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '42' },
      });
    };
    await assert.rejects(
      () => apiClient('/api/agent/task', { method: 'POST' }),
      (err) => err.status === 429 && err.retryAfter === '42' && err.message.includes('42s')
    );
    assert.equal(fetchCount, 1);

    // Friendly fallback messages when server body is absent
    assert.match(getFriendlyStatusMessage(403, null, null), /permission/i);
    assert.match(getFriendlyStatusMessage(404, null, null), /not found/i);
    assert.match(getFriendlyStatusMessage(413, null, null), /too large/i);
    assert.match(getFriendlyStatusMessage(429, null, '15'), /15s/);
  } finally {
    globalThis.fetch = prevFetch;
    setUnauthorizedHandler(null);
  }
});
