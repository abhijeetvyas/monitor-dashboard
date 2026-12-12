'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const providers = require('../search-providers');
const autobots = require('../autobots');

const ENV_KEYS = [
  'EXA_SERVICE_KEY', 'LINKUP_API_KEY',
  'BRAVE_SEARCH_API_KEYS', 'BRAVE_MONTHLY_QUERIES',
  'TINYFISH_API_KEY', 'TINYFISH_MTD_SPEND_LAST_KNOWN',
  'TINYFISH_MTD_SPEND_AS_OF', 'TINYFISH_MTD_SPEND_CURRENCY',
  'TINYFISH_MONTHLY_BUDGET_USD', 'AUTOBOTS_DATA_DIR',
];
const savedEnv = { ...process.env };
const originalFetch = global.fetch;
const tempDirs = [];

function clearEnv() {
  for (const key of ENV_KEYS) delete process.env[key];
}

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-t5-'));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function mockFetch(handler) {
  global.fetch = handler;
}

function fresh() {
  autobots.resetForTests();
  clearEnv();
}

test.afterEach(() => {
  global.fetch = originalFetch;
  restoreEnv();
  autobots.resetForTests();
  while (tempDirs.length) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});

test('Exa maps remaining credits into recurring + carryover pools without inventing totals', async () => {
  fresh();
  process.env.EXA_SERVICE_KEY = 'exa-service-secret';
  let request;
  mockFetch(async (url, options) => {
    request = { url, options };
    return jsonResponse({
      credits_usd: 12.5,
      expiring_credits: [
        { amount_usd: 10, expires_at: '2026-12-31T00:00:00Z' },
      ],
      metadata: { generated_at: '2026-12-11T12:00:00Z' },
    });
  });

  const card = await providers.fetchExa({
    env: process.env,
    now: new Date('2026-12-12T00:00:00Z'),
  });

  assert.equal(request.url, 'https://admin-api.exa.ai/team-management/credits');
  assert.equal(request.options.headers['x-api-key'], 'exa-service-secret');
  assert.deepEqual(card.balance, {
    total: null,
    used: null,
    remaining: 12.5,
    unit: 'usd',
    breakdown: [
      {
        kind: 'recurring',
        total: null,
        used: null,
        remaining: 10,
        expiresAt: '2026-12-31T00:00:00.000Z',
      },
      { kind: 'carryover', total: null, used: null, remaining: 2.5 },
    ],
  });
  assert.equal(card.asOf, '2026-12-11T12:00:00.000Z');
  assert.match(card.note, /remaining only/i);
  assert.equal(Object.hasOwn(card, 'expiresAt'), false, 'credit expiry is not account expiry');
});

test('Exa overview card keeps state unknown because the API exposes no pool totals', async () => {
  fresh();
  process.env.EXA_SERVICE_KEY = 'exa-service-secret';
  mockFetch(async () => jsonResponse({
    credits_usd: 2,
    expiring_credits: [{ amount_usd: 2, expires_at: '2026-12-31T00:00:00Z' }],
    metadata: { generated_at: '2026-12-12T00:00:00Z' },
  }));
  providers.registerSearchFetchers(autobots);

  const cards = await autobots.getOverview({
    force: true,
    now: Date.parse('2026-12-12T00:00:00Z'),
  });
  const exa = cards.find((card) => card.id === 'exa');
  assert.equal(exa.configured, true);
  assert.equal(exa.balance.remaining, 2);
  assert.equal(exa.state, 'unknown');
});

test('Exa rejects malformed balances and maps auth failures without retrying', async () => {
  fresh();
  process.env.EXA_SERVICE_KEY = 'exa-service-secret';
  let calls = 0;
  mockFetch(async () => {
    calls += 1;
    return jsonResponse({ error: 'Unauthorized' }, 401);
  });
  await assert.rejects(
    () => providers.fetchExa({ env: process.env }),
    /auth failed \(401\)/,
  );
  assert.equal(calls, 1);

  mockFetch(async () => jsonResponse({ expiring_credits: [] }));
  await assert.rejects(
    () => providers.fetchExa({ env: process.env }),
    /unexpected response/i,
  );
});

test('Linkup uses the free balance endpoint and preserves zero and negative balances', async () => {
  fresh();
  process.env.LINKUP_API_KEY = 'linkup-secret';
  for (const balance of [123.456, 0, -1.25]) {
    let request;
    mockFetch(async (url, options) => {
      request = { url, options };
      return jsonResponse({ balance });
    });
    const card = await providers.fetchLinkup({
      env: process.env,
      now: new Date('2026-12-12T00:00:00Z'),
      probe: true,
    });
    assert.equal(request.url, 'https://api.linkup.so/v1/credits/balance');
    assert.equal(request.options.method, undefined, 'read-only GET; no paid search call');
    assert.equal(request.options.headers.Authorization, 'Bearer linkup-secret');
    assert.deepEqual(card.balance, {
      total: null,
      used: null,
      remaining: balance,
      unit: 'usd',
      breakdown: [],
    });
    assert.match(card.note, /top-up.*cap/i);
  }
});

test('Linkup overview keeps state unknown instead of assuming a $20 monthly total', async () => {
  fresh();
  process.env.LINKUP_API_KEY = 'linkup-secret';
  mockFetch(async () => jsonResponse({ balance: 3 }));
  providers.registerSearchFetchers(autobots);
  const cards = await autobots.getOverview({
    force: true,
    now: Date.parse('2026-12-12T00:00:00Z'),
  });
  const linkup = cards.find((card) => card.id === 'linkup');
  assert.equal(linkup.balance.total, null);
  assert.equal(linkup.balance.remaining, 3);
  assert.equal(linkup.state, 'unknown');
});

test('Linkup malformed balances fail closed instead of becoming zero', async () => {
  fresh();
  process.env.LINKUP_API_KEY = 'linkup-secret';
  for (const body of [{}, { balance: '3' }, { balance: null }, []]) {
    mockFetch(async () => jsonResponse(body));
    await assert.rejects(
      () => providers.fetchLinkup({ env: process.env }),
      /unexpected response/i,
    );
  }
});

test('Brave count persists across store instances and reads do not increment it', async () => {
  fresh();
  const filePath = path.join(tempDir(), 'brave-usage.json');
  const first = new providers.BraveUsageStore({ filePath });
  const december = new Date('2026-12-11T12:00:00Z');

  assert.equal(first.count('2026-12'), 0);
  assert.equal(first.record('2026-12', 2), 2);
  assert.equal(first.record('2026-12'), 3);

  const afterRestart = new providers.BraveUsageStore({ filePath });
  assert.equal(afterRestart.count('2026-12'), 3);
  assert.equal(afterRestart.count('2026-11'), 0);
  assert.equal(afterRestart.count('2026-12'), 3, 'read must not mutate the count');
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { '2026-12': 3 });
  assert.equal(providers.monthKey(december), '2026-12');
});

test('Brave UTC month rollover starts a fresh quota count and preserves prior months', async () => {
  fresh();
  const filePath = path.join(tempDir(), 'brave-usage.json');
  const store = new providers.BraveUsageStore({ filePath });
  const env = {
    BRAVE_SEARCH_API_KEYS: 'brave-key-one,brave-key-two',
    BRAVE_MONTHLY_QUERIES: '2000',
    AUTOBOTS_DATA_DIR: path.dirname(filePath),
  };

  await providers.recordBraveCall({
    env,
    now: new Date('2026-12-31T23:59:59Z'),
    count: 7,
    store,
  });
  const december = await providers.fetchBrave({
    env,
    now: new Date('2026-12-31T23:59:59Z'),
    store,
  });
  const january = await providers.fetchBrave({
    env,
    now: new Date('2027-01-01T00:00:00Z'),
    store,
  });

  assert.equal(december.balance.used, 7);
  assert.equal(january.balance.used, 0);
  assert.equal(store.count('2026-12'), 7);
  assert.equal(store.count('2027-01'), 0);
});

test('Brave defaults to 2000 queries and honors BRAVE_MONTHLY_QUERIES thresholds', async () => {
  fresh();
  const dir = tempDir();
  process.env.AUTOBOTS_DATA_DIR = dir;
  process.env.BRAVE_SEARCH_API_KEYS = 'brave-key-one';
  const now = new Date('2026-12-12T12:00:00Z');

  providers.registerSearchFetchers(autobots);
  let cards = await autobots.getOverview({ force: true, now: now.getTime() });
  let brave = cards.find((card) => card.id === 'brave');
  assert.equal(brave.balance.total, 2000);
  assert.equal(brave.balance.used, 0);
  assert.equal(brave.balance.remaining, 2000);
  assert.equal(brave.balance.unit, 'queries');
  assert.equal(brave.state, 'normal');

  process.env.BRAVE_MONTHLY_QUERIES = '10';
  await providers.recordBraveCall({ env: process.env, now, count: 8 });
  providers.registerSearchFetchers(autobots);
  cards = await autobots.getOverview({ force: true, now: now.getTime() });
  brave = cards.find((card) => card.id === 'brave');
  assert.equal(brave.balance.total, 10);
  assert.equal(brave.balance.used, 8);
  assert.equal(brave.balance.remaining, 2);
  assert.equal(brave.state, 'warning');

  await providers.recordBraveCall({ env: process.env, now, count: 2 });
  providers.registerSearchFetchers(autobots);
  cards = await autobots.getOverview({ force: true, now: now.getTime() });
  brave = cards.find((card) => card.id === 'brave');
  assert.equal(brave.balance.used, 10);
  assert.equal(brave.balance.remaining, 0);
  assert.equal(brave.state, 'over');
});

test('Brave fetch uses the first key only for configuration, never as a counter value', async () => {
  fresh();
  const store = new providers.BraveUsageStore({ filePath: path.join(tempDir(), 'brave-usage.json') });
  const env = { BRAVE_SEARCH_API_KEYS: ' first-key , second-key ' };
  await assert.rejects(
    () => providers.fetchBrave({ env: {}, store }),
    (error) => error.code === 'NOT_CONFIGURED',
  );
  const card = await providers.fetchBrave({
    env,
    now: new Date('2026-12-12T00:00:00Z'),
    store,
  });
  assert.equal(card.balance.total, 2000);
  assert.equal(JSON.stringify(card).includes('first-key'), false);
});

test('TinyFish manual MTD spend is spend-only without a budget', async () => {
  fresh();
  process.env.TINYFISH_MTD_SPEND_LAST_KNOWN = '4.25';
  process.env.TINYFISH_MTD_SPEND_AS_OF = '2026-12-11';
  providers.registerSearchFetchers(autobots);

  const cards = await autobots.getOverview({
    force: true,
    now: Date.parse('2026-12-12T00:00:00Z'),
  });
  const tinyfish = cards.find((card) => card.id === 'tinyfish');
  assert.equal(tinyfish.configured, true, 'manual spend configures the card without an API key');
  assert.equal(tinyfish.kind, 'spend-only');
  assert.equal(tinyfish.currency, 'USD');
  assert.deepEqual(tinyfish.mtd, { spend: 4.25, unit: 'usd' });
  assert.equal(tinyfish.state, 'unknown');
  assert.match(tinyfish.note, /manual/i);
  assert.match(tinyfish.note, /2026-12-11/);
});

test('TinyFish monthly budget turns manual spend into a quota card', async () => {
  fresh();
  process.env.TINYFISH_API_KEY = 'tinyfish-secret';
  process.env.TINYFISH_MTD_SPEND_LAST_KNOWN = '8';
  process.env.TINYFISH_MONTHLY_BUDGET_USD = '10';
  providers.registerSearchFetchers(autobots);

  let cards = await autobots.getOverview({
    force: true,
    now: Date.parse('2026-12-12T00:00:00Z'),
  });
  let tinyfish = cards.find((card) => card.id === 'tinyfish');
  assert.equal(tinyfish.kind, 'quota');
  assert.deepEqual(tinyfish.balance, {
    total: 10,
    used: 8,
    remaining: 2,
    unit: 'usd',
    breakdown: [],
  });
  assert.equal(tinyfish.state, 'warning');

  process.env.TINYFISH_MTD_SPEND_LAST_KNOWN = '12';
  providers.registerSearchFetchers(autobots);
  cards = await autobots.getOverview({ force: true });
  tinyfish = cards.find((card) => card.id === 'tinyfish');
  assert.equal(tinyfish.balance.remaining, -2);
  assert.equal(tinyfish.state, 'over');
});

test('TinyFish non-USD manual spend never mixes currencies in a budget ratio', async () => {
  fresh();
  process.env.TINYFISH_API_KEY = 'tinyfish-secret';
  process.env.TINYFISH_MTD_SPEND_LAST_KNOWN = '500';
  process.env.TINYFISH_MTD_SPEND_CURRENCY = 'inr';
  process.env.TINYFISH_MONTHLY_BUDGET_USD = '10';
  const card = await providers.fetchTinyFish({
    env: process.env,
    now: new Date('2026-12-12T00:00:00Z'),
  });
  assert.equal(card.currency, 'INR');
  assert.deepEqual(card.mtd, { spend: 500, unit: 'inr' });
  assert.equal(card.kind, 'spend-only');
  assert.match(card.note, /budget.*USD/i);
});

test('Brave recording invalidates only the cached overview', async () => {
  fresh();
  process.env.BRAVE_SEARCH_API_KEYS = 'brave-key';
  let fetchCount = 0;
  autobots.registerFetcher('brave', async () => {
    fetchCount += 1;
    return {
      balance: { total: 100, used: fetchCount, remaining: 100 - fetchCount, unit: 'queries', breakdown: [] },
    };
  });
  const now = Date.parse('2026-12-12T00:00:00Z');
  await autobots.getOverview({ now });
  const cached = await autobots.getOverview({ now: now + 1000 });
  assert.equal(cached.find((card) => card.id === 'brave').balance.used, 1);
  assert.equal(fetchCount, 1);

  assert.equal(autobots.invalidateOverviewCache(), true);
  const refreshed = await autobots.getOverview({ now: now + 2000 });
  assert.equal(refreshed.find((card) => card.id === 'brave').balance.used, 2);
  assert.equal(fetchCount, 2);
});

test('Brave corrupt counter fails closed as unknown instead of reporting zero', async () => {
  fresh();
  const filePath = path.join(tempDir(), 'brave-usage.json');
  fs.writeFileSync(filePath, '{broken json');
  const store = new providers.BraveUsageStore({ filePath });
  const env = {
    BRAVE_SEARCH_API_KEYS: 'brave-key',
    AUTOBOTS_DATA_DIR: path.dirname(filePath),
  };
  await assert.rejects(
    () => providers.fetchBrave({ env, now: new Date('2026-12-12T00:00:00Z'), store }),
    /counter.*unreadable/i,
  );
});

test('Brave rejects invalid quota configuration instead of silently defaulting', async () => {
  fresh();
  const store = new providers.BraveUsageStore({ filePath: path.join(tempDir(), 'brave-usage.json') });
  for (const quota of ['abc', '0', '-5']) {
    await assert.rejects(
      () => providers.fetchBrave({
        env: { BRAVE_SEARCH_API_KEYS: 'brave-key', BRAVE_MONTHLY_QUERIES: quota },
        store,
      }),
      /BRAVE_MONTHLY_QUERIES/,
    );
  }
});

test('Exa rejects inconsistent pool totals instead of clamping the difference', async () => {
  fresh();
  mockFetch(async () => jsonResponse({
    credits_usd: 1,
    expiring_credits: [{ amount_usd: 2, expires_at: '2026-12-31T00:00:00Z' }],
  }));
  await assert.rejects(
    () => providers.fetchExa({ env: { EXA_SERVICE_KEY: 'exa-key' } }),
    /expiring credits exceed balance/,
  );
});

test('TinyFish rejects invalid monthly budget values rather than treating them as absent', async () => {
  fresh();
  for (const budget of ['abc', '0', '-1']) {
    await assert.rejects(
      () => providers.fetchTinyFish({
        env: {
          TINYFISH_MTD_SPEND_LAST_KNOWN: '1',
          TINYFISH_MONTHLY_BUDGET_USD: budget,
        },
      }),
      /TINYFISH_MONTHLY_BUDGET_USD/,
    );
  }
});

test('TinyFish rejects malformed manual metadata rather than hiding it', async () => {
  fresh();
  await assert.rejects(
    () => providers.fetchTinyFish({
      env: { TINYFISH_MTD_SPEND_LAST_KNOWN: '1', TINYFISH_MTD_SPEND_AS_OF: 'not-a-date' },
    }),
    /TINYFISH_MTD_SPEND_AS_OF/,
  );
  await assert.rejects(
    () => providers.fetchTinyFish({
      env: { TINYFISH_MTD_SPEND_LAST_KNOWN: '1', TINYFISH_MTD_SPEND_CURRENCY: 'dollars' },
    }),
    /TINYFISH_MTD_SPEND_CURRENCY/,
  );
});

test('T5 cards never contain provider keys or manual secrets', async () => {
  fresh();
  const secrets = {
    EXA_SERVICE_KEY: 'exa-very-secret',
    LINKUP_API_KEY: 'linkup-very-secret',
    BRAVE_SEARCH_API_KEYS: 'brave-very-secret',
    TINYFISH_API_KEY: 'tinyfish-very-secret',
  };
  Object.assign(process.env, secrets, {
    TINYFISH_MTD_SPEND_LAST_KNOWN: '1',
    TINYFISH_MONTHLY_BUDGET_USD: '10',
  });
  mockFetch(async (url) => {
    if (String(url).includes('exa')) return jsonResponse({ credits_usd: 5, expiring_credits: [] });
    return jsonResponse({ balance: 5 });
  });
  const store = new providers.BraveUsageStore({ filePath: path.join(tempDir(), 'brave-usage.json') });
  const cards = await Promise.all([
    providers.fetchExa({ env: process.env }),
    providers.fetchLinkup({ env: process.env }),
    providers.fetchBrave({ env: process.env, store }),
    providers.fetchTinyFish({ env: process.env }),
  ]);
  const json = JSON.stringify(cards);
  for (const secret of Object.values(secrets)) {
    assert.equal(json.includes(secret), false);
  }
});