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

test('no secret values in card output', withEnv(async () => {
  const { factory } = fakeClient({ creditsUsed: 1 });
  bedrock.setClientFactory(factory);
  const card = await bedrock.fetchCard({ env: process.env, now: new Date() });
  const json = JSON.stringify(card);
  assert.equal(json.includes('test-secret'), false);
  assert.equal(json.includes('AKIA-test-id'), false);
}));
