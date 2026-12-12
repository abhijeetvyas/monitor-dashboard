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