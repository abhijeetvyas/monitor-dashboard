'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENV_KEYS = [
  'EXA_SERVICE_KEY', 'LINKUP_API_KEY',
  'BRAVE_SEARCH_API_KEYS', 'BRAVE_MONTHLY_QUERIES',
  'TINYFISH_API_KEY', 'TINYFISH_MTD_SPEND_LAST_KNOWN',
  'TINYFISH_MTD_SPEND_AS_OF', 'TINYFISH_MTD_SPEND_CURRENCY',
  'TINYFISH_MONTHLY_BUDGET_USD', 'AUTOBOTS_DATA_DIR',
  'AUTOBOTS_USAGE_TOKEN',
];
const savedEnv = { ...process.env };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-t5-route-'));
const originalFetch = global.fetch;

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

test.after(async () => {
  restoreEnv();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('server registers T5 fetchers and exposes an authenticated Brave counter update', async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.AUTOBOTS_DATA_DIR = dataDir;
  process.env.BRAVE_SEARCH_API_KEYS = 'brave-test-key';
  process.env.BRAVE_MONTHLY_QUERIES = '2';
  process.env.AUTOBOTS_USAGE_TOKEN = 'usage-token-test-secret';
  process.env.LINKUP_API_KEY = 'linkup-test-key';
  process.env.EXA_SERVICE_KEY = 'exa-test-key';
  process.env.TINYFISH_MTD_SPEND_LAST_KNOWN = '2';

  // Keep provider calls local while the test server starts.
  global.fetch = async (url, options) => {
    if (String(url) === 'https://admin-api.exa.ai/team-management/credits') {
      return { ok: true, status: 200, json: async () => ({ credits_usd: 3, expiring_credits: [], metadata: {} }) };
    }
    if (String(url) === 'https://api.linkup.so/v1/credits/balance') {
      return { ok: true, status: 200, json: async () => ({ balance: 3 }) };
    }
    return originalFetch(url, options);
  };

  const app = require('../server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let cards = await (await fetch(`${base}/api/autobots/overview`)).json();
    assert.equal(cards.find((card) => card.id === 'exa').configured, true);
    assert.equal(cards.find((card) => card.id === 'linkup').configured, true);
    assert.equal(cards.find((card) => card.id === 'tinyfish').configured, true);
    assert.equal(cards.find((card) => card.id === 'brave').balance.used, 0);

    const rejected = await fetch(`${base}/api/autobots/brave/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ count: 1 }),
    });
    assert.equal(rejected.status, 401);

    const accepted = await fetch(`${base}/api/autobots/brave/usage`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer usage-token-test-secret',
      },
      body: JSON.stringify({ count: 2 }),
    });
    assert.equal(accepted.status, 200);
    const result = await accepted.json();
    const month = new Date().toISOString().slice(0, 7);
    assert.equal(result.month, month);
    assert.equal(result.used, 2);

    cards = await (await fetch(`${base}/api/autobots/overview`)).json();
    const brave = cards.find((card) => card.id === 'brave');
    assert.equal(brave.balance.used, 2);
    assert.equal(brave.state, 'over');

    const status = await (await fetch(`${base}/api/status`)).json();
    assert.equal(status.autobots.brave, true);
    assert.equal(JSON.stringify(status).includes('usage-token-test-secret'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    global.fetch = originalFetch;
  }
});

test('Brave counter route is unavailable when no usage token is configured', async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.BRAVE_SEARCH_API_KEYS = 'brave-test-key';
  process.env.AUTOBOTS_DATA_DIR = dataDir;
  const app = require('../server');
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/autobots/brave/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.match(body.error, /not configured/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});