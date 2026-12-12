'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const ui = require('../public/autobots-app.js');

function card(overrides = {}) {
  return {
    id: 'llmapi',
    label: 'LLMAPI.ai',
    configured: true,
    kind: 'credits',
    currency: 'USD',
    balance: { total: 100, used: 85, remaining: 15, unit: 'usd', breakdown: [] },
    mtd: { spend: 12.5, unit: 'usd' },
    state: 'warning',
    note: 'prepaid',
    asOf: '2026-12-12T10:00:00.000Z',
    ...overrides,
  };
}

function dailyFixture() {
  return {
    month: '2026-12',
    days: [
      {
        date: '2026-12-01',
        llmapi: { spend: 1.25, promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        sarvam: { spend: 10.5, promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
        bedrock: { spend: 2, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
      {
        date: '2026-12-02',
        llmapi: { spend: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        sarvam: { spend: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        bedrock: { spend: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      },
    ],
    providers: {
      llmapi: { currency: 'USD', unit: 'usd', available: true, note: '', totals: {} },
      sarvam: { currency: 'INR', unit: 'inr', available: true, note: '', totals: {} },
      bedrock: { currency: 'USD', unit: 'usd', available: true, note: '', tokensAvailable: false, totals: {} },
    },
  };
}

test('page shell exists, is noindex, links shared theme, and exposes required regions', () => {
  const html = fs.readFileSync(path.join(root, 'public/autobots.html'), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex"/);
  assert.match(html, /href="\/theme\.css"/);
  assert.match(html, /id="provider-grid"/);
  assert.match(html, /id="daily-chart"/);
  assert.match(html, /id="daily-summary"/);
  assert.match(html, /id="stat-usd-mtd"/);
  assert.match(html, /id="stat-usd-remaining"/);
  assert.match(html, /id="stat-inr-mtd"/);
  assert.match(html, /id="stat-inr-remaining"/);
  assert.match(html, /id="stat-near-limit"/);
  assert.match(html, /aria-label="Chart metric"/);
  assert.match(html, /src="\/autobots-app\.js"/);
});

test('formatMoney keeps USD and INR native and never invents missing values', () => {
  assert.equal(ui.formatMoney(12.5, 'USD'), '$12.50');
  assert.equal(ui.formatMoney(499.5, 'INR'), '₹499.50');
  assert.equal(ui.formatMoney(null, 'USD'), '—');
  assert.equal(ui.formatMoney(undefined, 'INR'), '—');
});

test('usagePercent and state labels expose text equivalents for 80/100 thresholds', () => {
  assert.equal(ui.usagePercent({ used: 80, total: 100 }), 80);
  assert.equal(ui.usagePercent({ used: 100, total: 100 }), 100);
  assert.equal(ui.usagePercent({ used: null, total: 100 }), null);
  assert.equal(ui.stateLabel(card()), 'Warning · 80%+ used');
  assert.equal(ui.stateLabel(card({ state: 'over' })), 'Limit reached');
  assert.equal(ui.stateLabel(card({ configured: false, state: 'unknown' })), 'Not configured');
});

test('summarizeCards keeps currency totals separate and counts near-limit providers', () => {
  const totals = ui.summarizeCards([
    card(),
    card({ id: 'bedrock', label: 'AWS Bedrock (Ergo)', mtd: { spend: 2, unit: 'usd' }, balance: { total: null, used: 5, remaining: null }, state: 'unknown' }),
    card({ id: 'sarvam', currency: 'INR', mtd: { spend: 13, unit: 'inr' }, balance: { total: null, used: null, remaining: 499.5, unit: 'inr' }, state: 'unknown' }),
    card({ id: 'brave', currency: 'USD', mtd: { spend: null }, balance: { total: 2000, used: 2000, remaining: 0 }, state: 'over' }),
    card({ id: 'exa', configured: false, state: 'unknown', mtd: { spend: 999 }, balance: { remaining: 999 } }),
  ]);
  assert.equal(totals.USD.mtd, 14.5);
  assert.equal(totals.USD.remaining, 15);
  assert.equal(totals.INR.mtd, 13);
  assert.equal(totals.INR.remaining, 499.5);
  assert.equal(totals.nearLimit, 2);
  assert.deepEqual(totals.nearLimitIds.sort(), ['brave', 'llmapi']);
});

test('daily chart model separates currency axes and switches to token data', () => {
  const spend = ui.dailyChartModel(dailyFixture(), 'spend');
  assert.deepEqual(spend.labels, ['01 Dec', '02 Dec']);
  const llmapi = spend.datasets.find((d) => d.id === 'llmapi');
  const sarvam = spend.datasets.find((d) => d.id === 'sarvam');
  assert.deepEqual(llmapi.data, [1.25, 0]);
  assert.equal(llmapi.yAxisID, 'usd');
  assert.equal(llmapi.stack, 'usd');
  assert.equal(sarvam.yAxisID, 'inr');
  assert.equal(sarvam.stack, 'inr');

  const tokens = ui.dailyChartModel(dailyFixture(), 'tokens');
  assert.deepEqual(tokens.labels, ['01 Dec', '02 Dec']);
  assert.deepEqual(tokens.datasets.find((d) => d.id === 'llmapi').data, [150, 0]);
  assert.deepEqual(tokens.datasets.find((d) => d.id === 'sarvam').data, [1500, 0]);
  assert.equal(tokens.datasets.some((d) => d.id === 'bedrock'), false, 'Bedrock CE has no token series');
  assert.ok(tokens.datasets.every((d) => d.yAxisID === 'tokens'));
});

test('daily summary includes real values in text, not only in the canvas', () => {
  const spendLines = ui.dailySummaryLines(dailyFixture(), 'spend');
  assert.equal(spendLines.length, 2);
  assert.match(spendLines[0], /01 Dec 2026/);
  assert.match(spendLines[0], /LLMAPI\.ai \$1\.25/);
  assert.match(spendLines[0], /Sarvam ₹10\.50/);
  assert.match(spendLines[0], /AWS Bedrock \(Ergo\) \$2\.00/);
  const tokenLines = ui.dailySummaryLines(dailyFixture(), 'tokens');
  assert.match(tokenLines[0], /LLMAPI\.ai 150/);
  assert.match(tokenLines[0], /Sarvam 1,500/);
});

test('server exposes /autobots and /api/autobots/daily', async () => {
  const app = require('../server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/autobots`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(await page.text(), /Autobots/);

    const daily = await fetch(`${base}/api/autobots/daily?month=2026-12`);
    assert.equal(daily.status, 200);
    const body = await daily.json();
    assert.equal(body.month, '2026-12');
    assert.deepEqual(Object.keys(body.providers).sort(), ['bedrock', 'llmapi', 'sarvam']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('manual refresh bypasses overview and daily caches only when force=1', async () => {
  const autobots = require('../autobots');
  autobots.resetForTests();
  const oldLinkup = process.env.LINKUP_API_KEY;
  process.env.LINKUP_API_KEY = 'linkup-test';
  let overviewCalls = 0;
  autobots.registerFetcher('linkup', async () => {
    overviewCalls += 1;
    return { balance: { remaining: 3, unit: 'usd' } };
  });
  const app = require('../server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fetch(`${base}/api/autobots/overview`);
    await fetch(`${base}/api/autobots/overview`);
    assert.equal(overviewCalls, 1, 'normal refreshes use the 5-minute cache');
    await fetch(`${base}/api/autobots/overview?force=1`);
    assert.equal(overviewCalls, 2, 'manual refresh forces fresh data');

    let dailyCalls = 0;
    let lastArgs;
    const original = autobots.getDaily;
    autobots.getDaily = async (args) => {
      dailyCalls += 1;
      lastArgs = args;
      return { month: '2026-12', days: [], providers: {} };
    };
    try {
      await fetch(`${base}/api/autobots/daily?month=2026-12`);
      assert.equal(lastArgs.force, false);
      await fetch(`${base}/api/autobots/daily?month=2026-12&force=1`);
      assert.equal(lastArgs.force, true);
      assert.equal(dailyCalls, 2);
    } finally {
      autobots.getDaily = original;
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (oldLinkup === undefined) delete process.env.LINKUP_API_KEY;
    else process.env.LINKUP_API_KEY = oldLinkup;
    autobots.resetForTests();
  }
});