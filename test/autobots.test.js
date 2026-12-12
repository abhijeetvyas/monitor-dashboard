'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const ENV_KEYS = [
  'LLMAPI_API_KEY', 'SARVAM_API_KEY', 'SARVAM_CREDITS_LAST_KNOWN', 'SARVAM_CREDITS_AS_OF',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'AWS_CREDITS_EXPIRY_DATE',
  'EXA_SERVICE_KEY', 'LINKUP_API_KEY', 'BRAVE_SEARCH_API_KEYS', 'BRAVE_MONTHLY_QUERIES',
  'TINYFISH_API_KEY', 'TINYFISH_MTD_SPEND_LAST_KNOWN', 'TINYFISH_MTD_SPEND_AS_OF',
  'TINYFISH_MTD_SPEND_CURRENCY', 'TINYFISH_MONTHLY_BUDGET_USD',
  'LITELLM_ADMIN_KEY', 'LITELLM_BASE_URL', 'AUTOBOTS_DATA_DIR', 'AUTOBOTS_USAGE_TOKEN',
];
const savedEnv = { ...process.env };
function clearAutobotsEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}
function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

const autobots = require('../autobots');

function fresh() {
  autobots.resetForTests();
  clearAutobotsEnv();
}

test('registry exposes the 7 paid providers with spec metadata', () => {
  const byId = Object.fromEntries(autobots.PROVIDERS.map((p) => [p.id, p]));
  assert.deepEqual(Object.keys(byId).sort(), ['bedrock', 'brave', 'exa', 'linkup', 'llmapi', 'sarvam', 'tinyfish']);
  assert.equal(byId.llmapi.label, 'LLMAPI.ai');
  assert.equal(byId.llmapi.kind, 'credits');
  assert.equal(byId.sarvam.currency, 'INR');
  assert.equal(byId.bedrock.currency, 'USD');
  assert.equal(byId.exa.kind, 'quota');
  assert.equal(byId.brave.kind, 'quota');
  assert.equal(byId.tinyfish.kind, 'spend-only');
});

test('ratio state: normal below 80%, warning at 80%, over at 100%', () => {
  assert.equal(autobots.ratioState(0, 100), 'normal');
  assert.equal(autobots.ratioState(79.99, 100), 'normal');
  assert.equal(autobots.ratioState(80, 100), 'warning');
  assert.equal(autobots.ratioState(99.99, 100), 'warning');
  assert.equal(autobots.ratioState(100, 100), 'over');
  assert.equal(autobots.ratioState(150, 100), 'over');
  assert.equal(autobots.ratioState(null, 100), 'unknown');
  assert.equal(autobots.ratioState(10, 0), 'unknown');
  assert.equal(autobots.ratioState(10, null), 'unknown');
});

test('multi-pool state takes the worst pool, never an aggregate ratio', () => {
  const masked = {
    configured: true,
    kind: 'quota',
    balance: {
      total: 200,
      used: 90,
      remaining: 110,
      unit: 'usd',
      breakdown: [
        { kind: 'recurring', total: 100, used: 90, remaining: 10 },
        { kind: 'carryover', total: 100, used: 0, remaining: 100 },
      ],
    },
  };
  // 90/200 = 45% aggregate would be normal; recurring pool at 90% is the truth.
  assert.equal(autobots.evaluateState(masked), 'warning');
  masked.balance.breakdown[1].used = 100;
  assert.equal(autobots.evaluateState(masked), 'over');
  const allUnknown = {
    configured: true,
    kind: 'quota',
    balance: {
      breakdown: [{ kind: 'recurring', total: null, used: null, remaining: null }],
    },
  };
  assert.equal(autobots.evaluateState(allUnknown), 'unknown');
});

test('spend-only and unconfigured cards are unknown; expiry escalates AWS state', () => {
  assert.equal(autobots.evaluateState({ configured: false, kind: 'credits', balance: { total: 10, used: 9 } }), 'unknown');
  assert.equal(autobots.evaluateState({ configured: true, kind: 'spend-only', mtd: { spend: 3 } }), 'unknown');
  const base = { configured: true, kind: 'credits', balance: { total: 100, used: 10 } };
  const now = new Date('2026-12-11T00:00:00Z');
  assert.equal(autobots.evaluateState({ ...base, expiresAt: '2026-12-20T00:00:00Z' }, now), 'warning');
  assert.equal(autobots.evaluateState({ ...base, expiresAt: '2027-03-01T00:00:00Z' }, now), 'normal');
  assert.equal(autobots.evaluateState({ ...base, expiresAt: '2026-12-01T00:00:00Z' }, now), 'over');
});

test('empty env: overview returns all 7 cards configured:false and unknown, no fetches', async () => {
  fresh();
  let calls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => { calls += 1; throw new Error('network should not be touched'); };
  try {
    const cards = await autobots.getOverview();
    assert.equal(cards.length, 7);
    for (const card of cards) {
      assert.equal(card.configured, false, card.id);
      assert.equal(card.state, 'unknown', card.id);
      for (const key of ['id', 'label', 'configured', 'kind', 'currency', 'balance', 'mtd', 'state', 'note', 'asOf']) {
        assert.ok(Object.hasOwn(card, key), `${card.id} missing ${key}`);
      }
    }
    assert.equal(calls, 0);
  } finally {
    global.fetch = originalFetch;
    restoreEnv();
  }
});

test('overview uses allSettled: one fetcher failure does not blank other cards', async () => {
  fresh();
  process.env.LLMAPI_API_KEY = 'llmapi-test-key';
  process.env.EXA_SERVICE_KEY = 'exa-test-key';
  autobots.registerFetcher('llmapi', async () => ({
    balance: { total: 100, used: 90, remaining: 10, unit: 'usd' },
    mtd: { spend: 90, unit: 'usd' },
  }));
  autobots.registerFetcher('exa', async () => { throw new Error('auth failed'); });
  try {
    const cards = await autobots.getOverview({ force: true });
    const llmapi = cards.find((c) => c.id === 'llmapi');
    const exa = cards.find((c) => c.id === 'exa');
    assert.equal(llmapi.state, 'warning');
    assert.equal(llmapi.configured, true);
    assert.equal(exa.configured, true);
    assert.equal(exa.state, 'unknown');
    assert.match(exa.note, /auth failed/);
  } finally {
    restoreEnv();
  }
});

test('overview cache is 5 minutes and force bypasses it', async () => {
  fresh();
  process.env.LINKUP_API_KEY = 'linkup-test-key';
  let calls = 0;
  autobots.registerFetcher('linkup', async () => {
    calls += 1;
    return { balance: { total: 10, used: 1, remaining: 9, unit: 'usd' } };
  });
  try {
    const t0 = Date.parse('2026-12-11T00:00:00Z');
    await autobots.getOverview({ now: t0 });
    await autobots.getOverview({ now: t0 + 4 * 60_000 });
    assert.equal(calls, 1, 'cache should be reused inside 5 minutes');
    await autobots.getOverview({ now: t0 + 5 * 60_000 + 1 });
    assert.equal(calls, 2, 'cache should expire after 5 minutes');
    await autobots.getOverview({ now: t0 + 5 * 60_000 + 2, force: true });
    assert.equal(calls, 3, 'force should bypass cache');
  } finally {
    restoreEnv();
  }
});

test('debug reports reachability and key shape only — never key values', async () => {
  fresh();
  const secret = 'sk-super-secret-value-123';
  process.env.LLMAPI_API_KEY = secret;
  try {
    const debug = await autobots.debugAutobots();
    const json = JSON.stringify(debug);
    assert.equal(json.includes(secret), false);
    assert.equal(json.includes('LLMAPI_API_KEY'), false, 'env var names should not be echoed either');
    const llmapi = debug.providers.find((p) => p.id === 'llmapi');
    assert.equal(llmapi.configured, true);
    assert.deepEqual(llmapi.keyShape, {
      present: true,
      length: secret.length,
      hasWhitespace: false,
      printableAsciiOnly: true,
    });
    const brave = debug.providers.find((p) => p.id === 'brave');
    assert.equal(brave.configured, false);
    assert.equal(brave.keyShape.present, false);
  } finally {
    restoreEnv();
  }
});

// --- T3: LLMAPI + Sarvam + LiteLLM daily ---------------------------------

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockFetch(handler) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    return handler(String(url), opts || {}, calls.length);
  };
  return { calls, restore: () => { global.fetch = original; }, nativeFetch: original };
}

const LITELLM_ENV = {
  LITELLM_ADMIN_KEY: 'litellm-admin-test',
  LITELLM_BASE_URL: 'https://litellm.test',
};

function litellmResults() {
  return [
    {
      date: '2026-12-01',
      metrics: { spend: 64.75, prompt_tokens: 999, completion_tokens: 999, total_tokens: 1998, api_requests: 9 },
      breakdown: {
        models: {
          'sarvam-105b': { metrics: { spend: 10.5, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, api_requests: 1 } },
          'kimi-k2': { metrics: { spend: 1.25, prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, api_requests: 1 } },
          'global.amazon.ergo-1.0': { metrics: { spend: 2, prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, api_requests: 1 } },
          'unrelated-model': { metrics: { spend: 50, prompt_tokens: 800, completion_tokens: 900, total_tokens: 1700, api_requests: 6 } },
        },
      },
    },
    {
      date: '2026-12-03',
      metrics: { spend: 2.5, prompt_tokens: 30, completion_tokens: 20, total_tokens: 50, api_requests: 1 },
      breakdown: {
        models: {
          'glm-5.3': { metrics: { spend: 2.5, prompt_tokens: 30, completion_tokens: 20, total_tokens: 50, api_requests: 1 } },
        },
      },
    },
  ];
}

test('LLMAPI fetcher normalizes credits + bonus and /v1/me identity', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  process.env.LLMAPI_API_KEY = 'llmapi-test-key';
  const mock = mockFetch((url) => {
    if (url === 'https://api.llmapi.ai/v1/credits') {
      return jsonResponse({ credits: 10.5, credits_bonus: 2, currency: 'USD', mode: 'prepaid', gated_on_balance: true });
    }
    if (url === 'https://api.llmapi.ai/v1/me') {
      return jsonResponse({ user: { email: 'a@example.com' }, organization: { name: 'Autobots' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    const cards = await autobots.getOverview({ force: true });
    const card = cards.find((c) => c.id === 'llmapi');
    assert.equal(card.configured, true);
    assert.equal(card.balance.remaining, 12.5);
    assert.equal(card.balance.total, null);
    assert.equal(card.balance.unit, 'usd');
    assert.equal(card.state, 'unknown');
    assert.match(card.note, /prepaid/);
    assert.match(card.note, /Autobots/);
    assert.equal(card.mtd.spend, null);
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('LLMAPI monthly_cap supplies a real used/total ratio', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  process.env.LLMAPI_API_KEY = 'llmapi-test-key';
  const mock = mockFetch((url) => {
    if (url.endsWith('/v1/credits')) {
      return jsonResponse({ credits: 5, credits_bonus: 0, mode: 'prepaid', monthly_cap: { limit: 100, used: 85, remaining: 15 } });
    }
    return jsonResponse({}, 404);
  });
  try {
    const cards = await autobots.getOverview({ force: true });
    const card = cards.find((c) => c.id === 'llmapi');
    assert.equal(card.balance.total, 100);
    assert.equal(card.balance.used, 85);
    assert.equal(card.balance.remaining, 15);
    assert.equal(card.state, 'warning');
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('LLMAPI non-prepaid mode is informational only, even with a monthly cap', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  process.env.LLMAPI_API_KEY = 'llmapi-test-key';
  const mock = mockFetch((url) => {
    if (url.endsWith('/v1/credits')) {
      return jsonResponse({ credits: 100, mode: 'payg', monthly_cap: { limit: 100, used: 95, remaining: 5 } });
    }
    return jsonResponse({}, 404);
  });
  try {
    const cards = await autobots.getOverview({ force: true });
    const card = cards.find((c) => c.id === 'llmapi');
    assert.equal(card.informational, true);
    assert.equal(card.state, 'unknown');
    assert.match(card.note, /payg/);
    assert.match(card.note, /informational/);
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('LLMAPI retries a 503 once, then succeeds', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  process.env.LLMAPI_API_KEY = 'llmapi-test-key';
  let creditsCalls = 0;
  const mock = mockFetch((url) => {
    if (url.endsWith('/v1/credits')) {
      creditsCalls += 1;
      if (creditsCalls === 1) return jsonResponse({ error: 'temporarily unavailable' }, 503);
      return jsonResponse({ credits: 7, credits_bonus: 1, mode: 'prepaid' });
    }
    return jsonResponse({}, 404);
  });
  try {
    const cards = await autobots.getOverview({ force: true });
    const card = cards.find((c) => c.id === 'llmapi');
    assert.equal(creditsCalls, 2);
    assert.equal(card.balance.remaining, 8);
    assert.equal(card.state, 'unknown');
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('LLMAPI persistent 503 leaves the card unknown after exactly two attempts', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  process.env.LLMAPI_API_KEY = 'llmapi-test-key';
  let creditsCalls = 0;
  const mock = mockFetch((url) => {
    if (url.endsWith('/v1/credits')) {
      creditsCalls += 1;
      return jsonResponse({ error: 'down' }, 503);
    }
    return jsonResponse({}, 404);
  });
  try {
    const cards = await autobots.getOverview({ force: true });
    const card = cards.find((c) => c.id === 'llmapi');
    assert.equal(creditsCalls, 2);
    assert.equal(card.state, 'unknown');
    assert.match(card.note, /503/);
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('Sarvam manual balance + LiteLLM MTD in INR, state stays unknown', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  Object.assign(process.env, LITELLM_ENV);
  process.env.SARVAM_CREDITS_LAST_KNOWN = '499.5';
  process.env.SARVAM_CREDITS_AS_OF = '2026-12-01';
  const mock = mockFetch((url) => {
    if (url.startsWith('https://litellm.test/user/daily/activity')) {
      return jsonResponse({ results: litellmResults() });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const cards = await autobots.getOverview({ force: true, now });
    const card = cards.find((c) => c.id === 'sarvam');
    assert.equal(card.balance.remaining, 499.5);
    assert.equal(card.balance.unit, 'inr');
    assert.equal(card.balance.total, null);
    assert.equal(card.state, 'unknown');
    assert.match(card.note, /manual balance/);
    assert.match(card.note, /2026-12-01/);
    assert.equal(card.mtd.spend, 13);
    assert.equal(card.mtd.unit, 'inr');
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('daily: LiteLLM model breakdown maps to LLM providers, missing days are zero', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  Object.assign(process.env, LITELLM_ENV);
  const mock = mockFetch((url) => {
    if (url.startsWith('https://litellm.test/user/daily/activity')) {
      return jsonResponse({ results: litellmResults() });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    const now = Date.parse('2026-12-12T12:00:00Z');
    const daily = await autobots.getDaily({ month: '2026-12', now, force: true });
    assert.equal(daily.month, '2026-12');
    assert.equal(daily.days.length, 31);
    assert.equal(daily.providers.llmapi.currency, 'USD');
    assert.equal(daily.providers.sarvam.currency, 'INR');
    assert.equal(daily.providers.llmapi.available, true);
    assert.equal(daily.providers.sarvam.available, true);
    assert.equal(daily.providers.bedrock.available, false);

    const day1 = daily.days.find((d) => d.date === '2026-12-01');
    assert.equal(day1.llmapi.spend, 1.25);
    assert.equal(day1.llmapi.totalTokens, 15);
    assert.equal(day1.sarvam.spend, 10.5);
    assert.equal(day1.sarvam.promptTokens, 100);
    assert.equal(day1.bedrock.spend, 0);
    const day2 = daily.days.find((d) => d.date === '2026-12-02');
    assert.deepEqual(day2.llmapi, { spend: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    const day3 = daily.days.find((d) => d.date === '2026-12-03');
    assert.equal(day3.sarvam.spend, 2.5);
    assert.equal(daily.providers.llmapi.totals.spend, 1.25);
    assert.equal(daily.providers.sarvam.totals.spend, 13);

    const call = mock.calls.find((c) => c.url.startsWith('https://litellm.test/user/daily/activity'));
    assert.ok(call, 'LiteLLM daily endpoint should be called');
    assert.match(call.url, /start_date=2026-12-01/);
    assert.match(call.url, /end_date=2026-12-12/);
    assert.equal(call.opts.headers.Authorization, 'Bearer litellm-admin-test');
    assert.equal(JSON.stringify(daily).includes('litellm-admin-test'), false);
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('daily: LiteLLM cache-read metrics become a real token breakdown when supplied', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  Object.assign(process.env, LITELLM_ENV);
  const mock = mockFetch((url) => {
    if (url.startsWith('https://litellm.test/user/daily/activity')) {
      return jsonResponse({
        results: [{
          date: '2026-12-01',
          metrics: { spend: 1, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cache_read_input_tokens: 40 },
          breakdown: {
            models: {
              'sarvam-105b': {
                metrics: { spend: 1, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cache_read_input_tokens: 40 },
              },
            },
          },
        }],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    const daily = await autobots.getDaily({ month: '2026-12', now: Date.parse('2026-12-12T12:00:00Z'), force: true });
    const point = daily.days.find((d) => d.date === '2026-12-01').sarvam;
    // LiteLLM prompt_tokens includes cache-hit input; split it once, not twice.
    assert.equal(point.inputTokens, 60);
    assert.equal(point.cachedTokens, 40);
    assert.equal(point.outputTokens, 50);
    assert.equal(point.totalTokens, 150);
    assert.equal(daily.providers.sarvam.totals.inputTokens, 60);
    assert.equal(daily.providers.sarvam.totals.cachedTokens, 40);
    assert.equal(daily.providers.sarvam.totals.outputTokens, 50);
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('daily: unmatched models and split-less rows do not create fake provider activity or block splits', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  Object.assign(process.env, LITELLM_ENV);
  const mock = mockFetch((url) => {
    if (url.startsWith('https://litellm.test/user/daily/activity')) {
      return jsonResponse({
        results: [
          {
            date: '2026-12-01',
            metrics: { spend: 0 },
            breakdown: { models: { 'unrelated-model': { metrics: { spend: 9, prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } } },
          },
          {
            date: '2026-12-02',
            metrics: { spend: 1 },
            breakdown: {
              models: {
                'sarvam-105b': { metrics: { spend: 1, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cache_read_input_tokens: 40 } },
              },
            },
          },
        ],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  try {
    const daily = await autobots.getDaily({ month: '2026-12', now: Date.parse('2026-12-12T12:00:00Z'), force: true });
    const day1 = daily.days.find((d) => d.date === '2026-12-01');
    assert.deepEqual(day1.sarvam, { spend: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    assert.equal(day1.sarvam.inputTokens, undefined);
    const day2 = daily.days.find((d) => d.date === '2026-12-02');
    assert.equal(day2.sarvam.inputTokens, 60);
    assert.equal(day2.sarvam.cachedTokens, 40);
    assert.equal(day2.sarvam.outputTokens, 50);
    assert.equal(daily.providers.sarvam.totals.inputTokens, 60);
    assert.equal(daily.providers.sarvam.totals.cachedTokens, 40);
    assert.equal(daily.providers.sarvam.totals.outputTokens, 50);
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('daily: LiteLLM unconfigured returns zeros and 200-style payload', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  process.env.SARVAM_CREDITS_LAST_KNOWN = '10';
  let calls = 0;
  const mock = mockFetch(() => { calls += 1; throw new Error('network should not be touched'); });
  try {
    const daily = await autobots.getDaily({ month: '2026-12', now: Date.parse('2026-12-12T00:00:00Z'), force: true });
    assert.equal(calls, 0);
    assert.equal(daily.providers.llmapi.available, false);
    assert.match(daily.providers.llmapi.note, /not configured/);
    assert.equal(daily.days.length, 31);
    assert.ok(daily.days.every((d) => d.sarvam.spend === 0));
  } finally {
    mock.restore();
    restoreEnv();
  }
});

test('daily rejects malformed month', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  await assert.rejects(() => autobots.getDaily({ month: '2026-13' }), /month/);
  await assert.rejects(() => autobots.getDaily({ month: 'nope' }), /month/);
});

test('routes: /api/autobots/daily validates month and returns provider series', async () => {
  fresh();
  autobots.registerDefaultFetchers();
  Object.assign(process.env, LITELLM_ENV);
  const mock = mockFetch((url) => {
    if (url.startsWith('https://litellm.test/user/daily/activity')) {
      return jsonResponse({ results: litellmResults() });
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const app = require('../server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await mock.nativeFetch(`${base}/api/autobots/daily?month=2026-12`);
    assert.equal(res.status, 200);
    const daily = await res.json();
    assert.equal(daily.month, '2026-12');
    assert.equal(daily.days.length, 31);
    assert.deepEqual(Object.keys(daily.providers).sort(), ['bedrock', 'llmapi', 'sarvam']);
    assert.equal(JSON.stringify(daily).includes('litellm-admin-test'), false);

    const bad = await mock.nativeFetch(`${base}/api/autobots/daily?month=2026-13`);
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.match(badBody.error, /month/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    mock.restore();
    restoreEnv();
  }
});

test('routes: overview, debug, and status autobots booleans', async () => {
  fresh();
  const app = require('../server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const overviewRes = await fetch(`${base}/api/autobots/overview`);
    assert.equal(overviewRes.status, 200);
    const cards = await overviewRes.json();
    assert.equal(cards.length, 7);
    assert.ok(cards.every((c) => c.configured === false));

    const debugRes = await fetch(`${base}/api/debug/autobots`);
    assert.equal(debugRes.status, 200);
    assert.equal(JSON.stringify(await debugRes.json()).includes('LLMAPI_API_KEY'), false);

    const statusRes = await fetch(`${base}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.deepEqual(Object.keys(status.autobots).sort(), [
      'bedrock', 'brave', 'exa', 'linkup', 'litellm', 'llmapi', 'sarvam', 'tinyfish',
    ]);
    assert.ok(Object.values(status.autobots).every((v) => v === false));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    restoreEnv();
  }
});