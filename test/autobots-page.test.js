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

test('page shell exposes T8 regions and drops removed stat cards', () => {
  const html = fs.readFileSync(path.join(root, 'public/autobots.html'), 'utf8');
  assert.match(html, /<meta name="robots" content="noindex"/);
  assert.match(html, /href="\/theme\.css"/);
  assert.match(html, /id="provider-grid"/);
  assert.match(html, /id="provider-filter"/);
  assert.match(html, /id="daily-chart"/);
  assert.match(html, /id="daily-summary"/);
  assert.match(html, /id="stat-usd-mtd"/);
  assert.match(html, /id="stat-inr-mtd"/);
  assert.match(html, /id="stat-inr-remaining"/);
  assert.doesNotMatch(html, /id="stat-usd-remaining"/);
  assert.doesNotMatch(html, /id="stat-near-limit"/);
  assert.doesNotMatch(html, /id="stat-near-note"/);
  assert.doesNotMatch(html, />Near limit</);
  assert.doesNotMatch(html, />USD remaining</);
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
  assert.ok(Math.abs(totals.USD.mtd - (14.5 + 13 / 90)) < 1e-12);
  assert.equal(totals.USD.remaining, 15);
  assert.equal(totals.INR.mtd, 13);
  assert.equal(totals.INR.remaining, 499.5);
  assert.equal(totals.inrPerUsd, 90);
  assert.equal(totals.sarvamConverted, true);
  assert.ok(Math.abs(totals.sarvamMtdInr - 13) < 1e-12);
  assert.ok(Math.abs(totals.sarvamMtdUsd - 13 / 90) < 1e-12);
  assert.equal(totals.nearLimit, 2);
  assert.deepEqual(totals.nearLimitIds.sort(), ['brave', 'llmapi']);
});

test('summarizeCards only converts Sarvam INR MTD, not its remaining balance', () => {
  const totals = ui.summarizeCards([
    card({ id: 'sarvam', currency: 'INR', mtd: { spend: 900, unit: 'inr' }, balance: { total: null, used: null, remaining: 450, unit: 'inr' }, state: 'unknown' }),
    card({ id: 'llmapi', mtd: { spend: 10, unit: 'usd' }, balance: { remaining: 5, unit: 'usd' } }),
  ]);
  assert.equal(totals.sarvamMtdUsd, 10);
  assert.equal(totals.INR.remaining, 450);
  assert.equal(totals.INR.mtd, 900);
  assert.equal(totals.USD.mtd, 20);
});

test('provider groups use user ordering, exclude Brave from web subtotal, and keep Other', () => {
  const cards = [
    card({ id: 'brave', label: 'Brave', mtd: { spend: 99, unit: 'usd' }, balance: { remaining: 2000, unit: 'queries' } }),
    card({ id: 'exa', label: 'Exa', mtd: { spend: 5, unit: 'usd' } }),
    card({ id: 'sarvam', label: 'Sarvam', currency: 'INR', mtd: { spend: 90, unit: 'inr' }, balance: { remaining: 100, unit: 'inr' } }),
    card({ id: 'llmapi', label: 'LLMAPI.ai', mtd: { spend: 10, unit: 'usd' } }),
    card({ id: 'future', label: 'Future', mtd: { spend: 1000, unit: 'usd' } }),
    card({ id: 'bedrock', label: 'AWS Bedrock (Ergo)', mtd: { spend: 2, unit: 'usd' } }),
    card({ id: 'linkup', label: 'Linkup', mtd: { spend: 3, unit: 'usd' } }),
    card({ id: 'tinyfish', label: 'TinyFish', mtd: { spend: 4, unit: 'usd' } }),
  ];
  const groups = ui.groupProviders(cards);
  assert.deepEqual(groups.map((g) => g.id), ['inference', 'web-search', 'other']);
  assert.deepEqual(groups[0].cards.map((c) => c.id), ['llmapi', 'bedrock', 'sarvam']);
  assert.deepEqual(groups[1].cards.map((c) => c.id), ['exa', 'linkup', 'brave', 'tinyfish']);
  assert.deepEqual(groups[2].cards.map((c) => c.id), ['future']);
  assert.ok(Math.abs(groups[0].subtotal.amount - 13) < 1e-12);
  assert.equal(groups[0].subtotal.sarvamConverted, true);
  assert.equal(groups[0].subtotal.inrPerUsd, 90);
  assert.equal(groups[1].subtotal.amount, 12, 'Exa + Linkup + TinyFish, never Brave');
  assert.equal(groups[1].subtotal.sarvamConverted, false);
  assert.equal(groups[2].subtotal.amount, null);
});

test('groupProviders omits empty Other and keeps the two known sections', () => {
  const groups = ui.groupProviders([card({ id: 'llmapi' })]);
  assert.deepEqual(groups.map((g) => g.id), ['inference', 'web-search']);
  assert.equal(groups[0].cards.length, 1);
  assert.equal(groups[1].cards.length, 0);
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
  assert.ok(tokens.datasets.every((d) => d.segment === 'total'));
});

test('daily token chart stacks one bar per provider with progressive input/cached/output segments', () => {
  const daily = dailyFixture();
  daily.days[0].llmapi = { spend: 1.25, inputTokens: 1200000, cachedTokens: 400000, outputTokens: 900000, totalTokens: 2500000 };
  daily.days[0].sarvam = { spend: 10.5, inputTokens: 1000, cachedTokens: 0, outputTokens: 500, totalTokens: 1500 };
  const model = ui.dailyChartModel(daily, 'tokens');
  const llmapi = model.datasets.filter((d) => d.providerId === 'llmapi');
  assert.deepEqual(llmapi.map((d) => d.segment), ['input', 'cached', 'output']);
  assert.deepEqual(llmapi.map((d) => d.id), ['llmapi:input', 'llmapi:cached', 'llmapi:output']);
  assert.deepEqual(llmapi.map((d) => d.data), [[1200000, 0], [400000, 0], [900000, 0]]);
  assert.ok(llmapi.every((d) => d.stack === 'tokens-llmapi'));
  assert.ok(llmapi.every((d) => d.baseColor && d.backgroundColor));
  const sarvam = model.datasets.filter((d) => d.providerId === 'sarvam');
  assert.deepEqual(sarvam.map((d) => d.data), [[1000, 0], [0, 0], [500, 0]]);
  assert.ok(sarvam.every((d) => d.stack === 'tokens-sarvam'));
});

test('token breakdown falls back to total if any real component is missing', () => {
  assert.deepEqual(ui.tokenBreakdown({ inputTokens: 10, outputTokens: 5, totalTokens: 15 }), {
    available: false, total: 15,
  });
  assert.deepEqual(ui.tokenBreakdown({ inputTokens: 10, cachedTokens: 2, outputTokens: 5, totalTokens: 17 }), {
    available: true, input: 10, cached: 2, output: 5,
  });
  assert.deepEqual(ui.tokenBreakdown({ promptTokens: 10, cachedTokens: 2, completionTokens: 5, totalTokens: 17 }), {
    available: true, input: 10, cached: 2, output: 5,
  });
});

test('token chart and summary use total fallback only on days lacking split fields', () => {
  const daily = dailyFixture();
  daily.days[0].llmapi = { inputTokens: 100, cachedTokens: 40, outputTokens: 50, totalTokens: 190 };
  daily.days[1].llmapi = { promptTokens: 80, completionTokens: 20, totalTokens: 100 };
  daily.days[0].sarvam = { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 };
  daily.days[1].sarvam = { inputTokens: 8, cachedTokens: 2, outputTokens: 5, totalTokens: 15 };
  const model = ui.dailyChartModel(daily, 'tokens');
  const llmapi = model.datasets.filter((d) => d.providerId === 'llmapi');
  assert.deepEqual(llmapi.map((d) => d.segment), ['input', 'cached', 'output', 'total']);
  assert.deepEqual(llmapi.map((d) => d.data), [[100, 0], [40, 0], [50, 0], [0, 100]]);
  assert.ok(llmapi.every((d) => d.stack === 'tokens-llmapi'));
  const sarvam = model.datasets.filter((d) => d.providerId === 'sarvam');
  assert.deepEqual(sarvam.map((d) => d.segment), ['input', 'cached', 'output', 'total']);
  assert.deepEqual(sarvam.map((d) => d.data), [[0, 8], [0, 2], [0, 5], [1500, 0]]);
  const lines = ui.dailySummaryLines(daily, 'tokens');
  assert.match(lines[0], /LLMAPI\.ai 100 in · 40 cached · 50 out/);
  assert.match(lines[1], /LLMAPI\.ai 100 tokens/);
  assert.match(lines[0], /Sarvam 1\.5K tokens/);
  assert.match(lines[1], /Sarvam 8 in · 2 cached · 5 out/);
});

test('token filter and summary agree without mutating daily data', () => {
  const daily = dailyFixture();
  daily.days[0].llmapi = { inputTokens: 100, cachedTokens: 40, outputTokens: 50, totalTokens: 190 };
  const before = JSON.stringify(daily);
  const model = ui.dailyChartModel(daily, 'tokens', ['llmapi']);
  assert.deepEqual([...new Set(model.datasets.map((d) => d.providerId))], ['llmapi']);
  const lines = ui.dailySummaryLines(daily, 'tokens', ['llmapi']);
  assert.ok(lines.every((line) => !/Sarvam/.test(line)));
  assert.match(lines[0], /LLMAPI\.ai 100 in · 40 cached · 50 out/);
  assert.equal(JSON.stringify(daily), before);
});

test('token provider activity accepts real split data even without a total field', () => {
  const daily = dailyFixture();
  daily.days[0].llmapi = { inputTokens: 10, cachedTokens: 2, outputTokens: 5 };
  daily.days[1].llmapi = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
  assert.equal(ui.hasTokenActivity(daily.days, 'llmapi'), true);
  assert.equal(ui.hasTokenActivity(daily.days, 'sarvam'), true, 'positive total-only data stays available');
  assert.equal(ui.hasTokenActivity(daily.days, 'bedrock'), false, 'zero-token days are not activity');
});

test('provider filter hides bars without changing the underlying daily data', () => {
  const daily = dailyFixture();
  const model = ui.dailyChartModel(daily, 'tokens', ['llmapi']);
  assert.deepEqual(model.datasets.map((d) => d.providerId), ['llmapi']);
  assert.equal(daily.days[0].sarvam.totalTokens, 1500);
  const none = ui.dailyChartModel(daily, 'tokens', []);
  assert.deepEqual(none.datasets, []);
});

test('segment highlight keeps the hovered component across providers and dims the rest', () => {
  const daily = dailyFixture();
  daily.days[0].llmapi = { inputTokens: 1, cachedTokens: 2, outputTokens: 3, totalTokens: 6 };
  daily.days[0].sarvam = { inputTokens: 4, cachedTokens: 5, outputTokens: 6, totalTokens: 15 };
  const model = ui.dailyChartModel(daily, 'tokens');
  const highlighted = ui.applySegmentHighlight(model.datasets, 'input');
  for (const dataset of highlighted) {
    const base = model.datasets.find((d) => d.id === dataset.id).baseColor;
    if (dataset.segment === 'input') {
      assert.equal(dataset.backgroundColor, base);
    } else {
      assert.notEqual(dataset.backgroundColor, base);
      assert.match(dataset.backgroundColor, /rgba/);
    }
  }
  const reset = ui.applySegmentHighlight(highlighted, null);
  assert.deepEqual(reset.map((d) => d.backgroundColor), model.datasets.map((d) => d.backgroundColor));
});

test('segment reset restores base colors when Chart.js applies an update', () => {
  const daily = dailyFixture();
  daily.days[0].llmapi = { inputTokens: 1, cachedTokens: 2, outputTokens: 3, totalTokens: 6 };
  daily.days[0].sarvam = { inputTokens: 4, cachedTokens: 5, outputTokens: 6, totalTokens: 15 };
  const model = ui.dailyChartModel(daily, 'tokens');
  const highlighted = ui.applySegmentHighlight(model.datasets, 'input');
  assert.ok(highlighted.every((dataset) => dataset.segment === 'input' || /rgba/.test(dataset.backgroundColor)));
  const reset = ui.applySegmentHighlight(highlighted, null);
  assert.ok(reset.every((dataset) => dataset.backgroundColor === dataset.baseColor));
});

test('daily summary uses real breakdown when present and compacts large counts', () => {
  const daily = dailyFixture();
  daily.days[0].llmapi = { spend: 1.25, inputTokens: 1200000, cachedTokens: 400000, outputTokens: 900000, totalTokens: 2500000 };
  const line = ui.dailySummaryLines(daily, 'tokens')[0];
  assert.match(line, /LLMAPI\.ai 1\.2M in · 400K cached · 900K out/);
  assert.doesNotMatch(line, /LLMAPI\.ai 2\.5M tokens/);
  assert.match(ui.dailySummaryLines(daily, 'tokens')[1], /LLMAPI\.ai 0 in · 0 cached · 0 out/);
});

test('daily summary includes real values in text, not only in the canvas', () => {
  const spendLines = ui.dailySummaryLines(dailyFixture(), 'spend');
  assert.equal(spendLines.length, 2);
  assert.match(spendLines[0], /01 Dec 2026/);
  assert.match(spendLines[0], /LLMAPI\.ai \$1\.25/);
  assert.match(spendLines[0], /Sarvam ₹10\.50/);
  assert.match(spendLines[0], /AWS Bedrock \(Ergo\) \$2\.00/);
  const tokenLines = ui.dailySummaryLines(dailyFixture(), 'tokens');
  assert.match(tokenLines[0], /LLMAPI\.ai 150 tokens/);
  assert.match(tokenLines[0], /Sarvam 1\.5K tokens/);
});

test('T8 removes As-of rows and progress bars from card rendering and CSS', () => {
  const js = fs.readFileSync(path.join(root, 'public/autobots-app.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'public/autobots.css'), 'utf8');
  assert.doesNotMatch(js, /asOfLabel/);
  assert.doesNotMatch(js, /usage-bar|usage-fill/);
  assert.doesNotMatch(css, /usage-bar|usage-fill/);
  assert.doesNotMatch(js, /stat-near-limit|stat-near-note|stat-usd-remaining/);
  assert.match(js, /remaining.*% left/);
  assert.match(js, /label\.className = `state-\$\{card\.state \|\| 'unknown'\}`/);
  assert.match(js, /assumed @ ₹90\/\$/);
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