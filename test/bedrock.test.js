'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const bedrock = require('../bedrock');
const autobots = require('../autobots');

const ENV_KEYS = [
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'AWS_CREDITS_EXPIRY_DATE',
];
const savedEnv = { ...process.env };
function clearBedrockEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}
function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
}

function fakeClient({ creditsUsed = 0, ergoSpendByDay = [] } = {}) {
  const calls = [];
  return {
    calls,
    factory: () => ({
      getCostAndUsage: async (params) => {
        calls.push(params);
        const isCredit = params.Filter && params.Filter.Dimensions && params.Filter.Dimensions.Key === 'RECORD_TYPE';
        if (isCredit) {
          return [{
            TimePeriod: params.TimePeriod,
            Groups: [{
              Keys: ['credit-arn-1'],
              Metrics: { UnblendedCost: { Amount: String(creditsUsed), Unit: 'USD' } },
            }],
          }];
        }
        return ergoSpendByDay.map(([start, amount]) => ({
          TimePeriod: { Start: start },
          Groups: [{
            Keys: [bedrock.SERVICE_FILTER],
            Metrics: { UnblendedCost: { Amount: String(amount), Unit: 'USD' } },
          }],
        }));
      },
    }),
  };
}

function withEnv(fn) {
  return async () => {
    clearBedrockEnv();
    try {
      process.env.AWS_ACCESS_KEY_ID = 'AKIA-test-id';
      process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
      process.env.AWS_REGION = 'us-east-1';
      await fn();
    } finally {
      restoreEnv();
      bedrock.setClientFactory(null);
      autobots.resetForTests();
    }
  };
}

test('mtdWindow is UTC month-to-date, [first, tomorrow) so Cost Explorer end is exclusive-inclusive', () => {
  const w = bedrock.mtdWindow(new Date('2026-12-11T10:30:00Z'));
  assert.equal(w.Start, '2026-12-01');
  assert.equal(w.End, '2026-12-12');
  const y = bedrock.mtdWindow(new Date('2026-01-01T00:00:00Z'));
  assert.equal(y.Start, '2026-01-01');
  assert.equal(y.End, '2026-01-02');
});

test('sumMetric adds UnblendedCost across rows and groups, tolerating empty results', () => {
  assert.equal(bedrock.sumMetric([], 'UnblendedCost'), 0);
  assert.equal(
    bedrock.sumMetric([
      { Groups: [{ Metrics: { UnblendedCost: { Amount: '1.25' } } }, { Metrics: { UnblendedCost: { Amount: '2.00' } } }] },
      { Groups: [{ Metrics: { UnblendedCost: { Amount: '0.75' } } }] },
    ], 'UnblendedCost'),
    4,
  );
});

test('fetchCard: credits applied MTD -> credits kind with credit usage; MTD spend summed per day', withEnv(async () => {
  const { factory } = fakeClient({
    creditsUsed: 12.34,
    ergoSpendByDay: [['2026-12-01', 1.1], ['2026-12-02', 0.9]],
  });
  bedrock.setClientFactory(factory);
  const now = new Date('2026-12-02T12:00:00Z');
  const card = await bedrock.fetchCard({ env: process.env, now });
  assert.equal(card.kind, 'credits');
  assert.equal(card.mtd.spend, 2);
  assert.equal(card.mtd.unit, 'usd');
  assert.equal(card.balance.used, 12.34);
  assert.equal(card.balance.total, null, 'CE cannot know remaining balance (Q2 open) — never invent it');
  assert.match(card.note, /Billing API \(Q2\)/);
  assert.equal(card.asOf, now.toISOString());
}));

test('fetchCard: no credits -> spend-only card, MTD still reported', withEnv(async () => {
  const { factory } = fakeClient({ creditsUsed: 0, ergoSpendByDay: [['2026-12-01', 0.5]] });
  bedrock.setClientFactory(factory);
  const card = await bedrock.fetchCard({ env: process.env, now: new Date('2026-12-02T12:00:00Z') });
  assert.equal(card.kind, 'spend-only');
  assert.equal(card.mtd.spend, 0.5);
  assert.equal(card.balance, undefined);
}));

test('fetchCard: AWS_CREDITS_EXPIRY_DATE becomes expiresAt (evaluateState escalates near expiry)', withEnv(async () => {
  const { factory } = fakeClient({ creditsUsed: 5 });
  bedrock.setClientFactory(factory);
  process.env.AWS_CREDITS_EXPIRY_DATE = '2027-01-05';
  const card = await bedrock.fetchCard({ env: process.env, now: new Date('2026-12-11T00:00:00Z') });
  assert.equal(card.expiresAt, '2027-01-05T23:59:59.000Z');
  // Within 30 days of expiry -> warning even though usage ratio is unknowable.
  const soon = { ...card, configured: true, balance: { total: 100, used: 10, remaining: 90, unit: 'usd', breakdown: [] } };
  assert.equal(autobots.evaluateState(soon, new Date('2026-12-11T00:00:00Z')), 'warning');
  assert.equal(autobots.evaluateState(soon, new Date('2027-04-01T00:00:00Z')), 'over', 'expired -> over');
}));

test('fetchCard: client errors propagate (allSettled leaves only this card unknown)', withEnv(async () => {
  bedrock.setClientFactory(() => ({
    getCostAndUsage: async () => { throw new Error('AccessDenied'); },
  }));
  await assert.rejects(
    () => bedrock.fetchCard({ env: process.env, now: new Date() }),
    /AccessDenied/,
  );
}));

test('fetchCard without AWS env throws NOT_CONFIGURED (card stays configured:false)', async () => {
  clearBedrockEnv();
  await assert.rejects(
    () => bedrock.fetchCard({ env: process.env, now: new Date() }),
    (e) => e.code === 'NOT_CONFIGURED',
  );
});

test('registered bedrock fetcher: overview card honors spend-only/credits result end-to-end', async () => {
  process.env.AWS_ACCESS_KEY_ID = 'AKIA-test-id';
  process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
  process.env.AWS_REGION = 'us-east-1';
  const { factory } = fakeClient({ creditsUsed: 0, ergoSpendByDay: [['2026-12-01', 3.25]] });
  bedrock.setClientFactory(factory);
  autobots.registerFetcher('bedrock', ({ env, now, probe }) => bedrock.fetchCard({ env, now, probe }));
  const cards = await autobots.getOverview({ force: true, now: Date.parse('2026-12-02T12:00:00Z') });
  const bedrockCard = cards.find((c) => c.id === 'bedrock');
  assert.equal(bedrockCard.configured, true);
  assert.equal(bedrockCard.kind, 'spend-only');
  assert.equal(bedrockCard.mtd.spend, 3.25);
  assert.equal(bedrockCard.state, 'unknown', 'spend-only -> unknown state per spec');
  assert.match(bedrockCard.note, /spend-only/);
});

test('probe mode issues both CE calls and returns probeOnly (debug reachability)', async () => {
  const { calls, factory } = fakeClient({ creditsUsed: 1 });
  bedrock.setClientFactory(factory);
  const result = await bedrock.fetchCard({ env: process.env, now: new Date(), probe: true });
  assert.deepEqual(result, { probeOnly: true });
  assert.equal(calls.length, 2);
});

test('fetchDailySpend returns Bedrock daily UnblendedCost and no token series', withEnv(async () => {
  const { factory, calls } = fakeClient({
    ergoSpendByDay: [['2026-12-01', 1.25], ['2026-12-02', 0.75]],
  });
  bedrock.setClientFactory(factory);
  const daily = await bedrock.fetchDailySpend({
    env: process.env,
    startDate: '2026-12-01',
    endDate: '2026-12-02',
  });
  assert.equal(daily.available, true);
  assert.equal(daily.tokensAvailable, false);
  assert.deepEqual(daily.days, [
    { date: '2026-12-01', spend: 1.25 },
    { date: '2026-12-02', spend: 0.75 },
  ]);
  const spendCall = calls.find((call) => call.Granularity === 'DAILY');
  assert.ok(spendCall, 'daily must be a DAILY CE request');
  assert.equal(spendCall.TimePeriod.Start, '2026-12-01');
  assert.equal(spendCall.TimePeriod.End, '2026-12-03', 'CE end is exclusive');
  assert.deepEqual(spendCall.Filter.Dimensions.Values, [bedrock.SERVICE_FILTER]);
  assert.equal(JSON.stringify(daily).includes('test-secret'), false);
}));

test('daily route merges Bedrock daily spend alongside LiteLLM providers', withEnv(async () => {
  autobots.registerDefaultFetchers();
  const { factory } = fakeClient({
    ergoSpendByDay: [['2026-12-01', 2.5]],
  });
  bedrock.setClientFactory(factory);
  process.env.LITELLM_ADMIN_KEY = 'litellm-test';
  process.env.LITELLM_BASE_URL = 'https://litellm.test';
  process.env.SARVAM_CREDITS_LAST_KNOWN = '100';
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).startsWith('https://litellm.test/user/daily/activity')) {
      return new Response(JSON.stringify({ results: [{
        date: '2026-12-01',
        breakdown: { models: {
          'global.amazon.ergo-1.0': { metrics: { spend: 2, prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } },
          'sarvam-105b': { metrics: { spend: 10.5, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } },
        } },
      }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const daily = await autobots.getDaily({
      month: '2026-12',
      now: Date.parse('2026-12-02T12:00:00Z'),
      force: true,
    });
    const day = daily.days.find((d) => d.date === '2026-12-01');
    assert.equal(day.bedrock.spend, 2.5, 'CE is authoritative for Bedrock; LiteLLM model rows are not mixed in');
    assert.equal(daily.providers.bedrock.available, true);
    assert.equal(daily.providers.bedrock.tokensAvailable, false);
    assert.equal(daily.providers.bedrock.totals.spend, 2.5);
    assert.deepEqual(day.bedrock.totalTokens, 0);
  } finally {
    global.fetch = originalFetch;
  }
}));

test('daily env injection controls Bedrock configuration and fetch window', async () => {
  let calls = 0;
  const awsEnv = {
    AWS_ACCESS_KEY_ID: 'injected-id',
    AWS_SECRET_ACCESS_KEY: 'injected-secret',
    AWS_REGION: 'us-east-1',
  };
  autobots.setBedrockDailyFetcher(async ({ env, startDate, endDate }) => {
    calls += 1;
    assert.equal(env, awsEnv);
    assert.equal(startDate, '2026-12-01');
    assert.equal(endDate, '2026-12-02');
    return {
      available: true,
      note: 'injected daily fixture',
      tokensAvailable: false,
      days: [{ date: '2026-12-01', spend: 1.25 }],
    };
  });
  try {
    const configured = await autobots.getDaily({
      month: '2026-12',
      now: Date.parse('2026-12-02T12:00:00Z'),
      force: true,
      env: awsEnv,
    });
    assert.equal(calls, 1);
    assert.equal(configured.providers.bedrock.available, true);
    assert.equal(configured.providers.bedrock.note, 'injected daily fixture');
    assert.equal(configured.days.find((d) => d.date === '2026-12-01').bedrock.spend, 1.25);

    const unconfigured = await autobots.getDaily({
      month: '2026-12',
      now: Date.parse('2026-12-02T12:00:00Z'),
      force: true,
      env: {},
    });
    assert.equal(calls, 1, 'empty injected env must not call the Bedrock daily fetcher');
    assert.equal(unconfigured.providers.bedrock.available, false);
    assert.equal(unconfigured.providers.bedrock.note, 'not configured');
  } finally {
    autobots.setBedrockDailyFetcher(null);
  }
});

test('no secret values in card output', withEnv(async () => {
  const { factory } = fakeClient({ creditsUsed: 1 });
  bedrock.setClientFactory(factory);
  const card = await bedrock.fetchCard({ env: process.env, now: new Date() });
  const json = JSON.stringify(card);
  assert.equal(json.includes('test-secret'), false);
  assert.equal(json.includes('AKIA-test-id'), false);
}));
