// AWS Bedrock fetcher — Cost Explorer credits + MTD spend (engineering spec §3.3, task T4).
// One module, no express imports: unit-testable with an injected Cost Explorer client.
//
// Env (all optional; card degrades to configured:false / spend-only):
//   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION  (AutobotsUsageRead policy)
//   AWS_CREDITS_EXPIRY_DATE                                  (fallback when the Billing
//                                                             credit-expiry lookup is absent)
//
// Design notes (locked decisions):
//   - @aws-sdk/client-cost-explorer (Apache-2.0, pinned ^3) — never hand-rolled SigV4.
//   - Balance: GetCostAndUsage RecordType=Credits (net unapplied credits, USD).
//   - MTD: GetCostAndUsage with UnblendedCost filtered to the Ergo/Bedrock service
//     (`global.amazon.ergo-1.0` per spec) so the card reflects Autobots' Bedrock usage,
//     not the whole AWS account.
//   - Q2 (AWS Billing credit-expiry API shape) is unresolved until 2026-12-15, so
//     expiry comes from AWS_CREDITS_EXPIRY_DATE only; the Billing lookup is a
//     recorded TODO, not a guess.
'use strict';

const SERVICE_FILTER = 'global.amazon.ergo-1.0';
const COST_EXPLORER_REGION = 'us-east-1'; // Cost Explorer is a global endpoint

let cachedClientFactory = null;
let cachedDefaultFactory = null;

// Lazy SDK require so an empty-env boot (and the test suite) never pays for it.
function defaultClientFactory(region) {
  // eslint-disable-next-line global-require
  const { CostExplorerClient, GetCostAndUsageCommand } = require('@aws-sdk/client-cost-explorer');
  const client = new CostExplorerClient({ region: region || COST_EXPLORER_REGION });
  return {
    getCostAndUsage: async (params) => (await client.send(new GetCostAndUsageCommand(params))).ResultsByTime || [],
  };
}

// testClientFactory lets tests inject a fake { getCostAndUsage } without the SDK.
function setClientFactory(factory) {
  cachedClientFactory = factory;
}

async function client(env) {
  if (cachedClientFactory) return cachedClientFactory(env);
  if (!cachedDefaultFactory) cachedDefaultFactory = defaultClientFactory;
  return cachedDefaultFactory(env.AWS_REGION);
}

// Month-to-date UTC window, matching the LiteLLM daily route (spec: UTC windows).
function mtdWindow(now) {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return {
    Start: start.toISOString().slice(0, 10),
    End: end.toISOString().slice(0, 10),
  };
}

// Sum an UnblendedCost/Credits metric across result rows and group keys.
function sumMetric(rows, metric) {
  let amount = 0;
  for (const row of rows || []) {
    for (const group of row.Groups || []) {
      const v = group.Metrics && group.Metrics[metric];
      if (v && v.Amount) amount += parseFloat(v.Amount) || 0;
    }
    if (!row.Groups && row.Total && row.Total[metric] && row.Total[metric].Amount) {
      amount += parseFloat(row.Total[metric].Amount) || 0;
    }
  }
  return amount;
}

// Remaining prepaid credits: GetCostAndUsage with RecordType=Credits returns
// time-period rows per credit ARN/description in UnblendedCost. Cost Explorer
// reports credit *usage*, so remaining = credit pool − MTD credit consumption is
// not knowable from CE alone; what CE gives us reliably is (a) credits consumed
// MTD and (b) the account-level remaining balance only via the Billing API
// (Q2, open). Until Q2 lands we surface credit MTD and mark the balance unknown
// — spend evidence instead of an invented number (spec: never invent series).
async function fetchCard({ env, now = new Date(), probe = false } = {}) {
  if (!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.AWS_REGION)) {
    const e = new Error('AWS_* env vars not set');
    e.code = 'NOT_CONFIGURED';
    throw e;
  }
  const ce = await client(env);
  const window = mtdWindow(now);

  const creditParams = {
    TimePeriod: window,
    Granularity: 'MONTHLY',
    Metrics: ['UnblendedCost'],
    Filter: { Dimensions: { Key: 'RECORD_TYPE', Values: ['Credit'] } },
  };
  const spendParams = {
    TimePeriod: window,
    Granularity: 'DAILY',
    Metrics: ['UnblendedCost'],
    Filter: { Dimensions: { Key: 'SERVICE', Values: [SERVICE_FILTER] } },
  };

  if (probe) {
    // Debug probe: prove both calls are authorized/reachable, fetch minimal data.
    await ce.getCostAndUsage(creditParams);
    await ce.getCostAndUsage(spendParams);
    return { probeOnly: true };
  }

  const [creditRows, spendRows] = await Promise.all([
    ce.getCostAndUsage(creditParams),
    ce.getCostAndUsage(spendParams),
  ]);

  const creditsUsedMtd = sumMetric(creditRows, 'UnblendedCost');
  const mtdSpend = sumMetric(spendRows, 'UnblendedCost');

  const expiresAt = env.AWS_CREDITS_EXPIRY_DATE
    ? new Date(`${env.AWS_CREDITS_EXPIRY_DATE}T23:59:59Z`).toISOString()
    : null;

  const card = {
    mtd: { spend: Math.round(mtdSpend * 100) / 100, unit: 'usd' },
    note: creditsUsedMtd > 0
      ? `credits applied MTD: $${Math.round(creditsUsedMtd * 100) / 100}; remaining balance needs Billing API (Q2)`
      : 'spend-only; credit balance needs Billing API (Q2)',
  };
  if (creditsUsedMtd > 0) {
    card.balance = { total: null, used: Math.round(creditsUsedMtd * 100) / 100, remaining: null, unit: 'usd', breakdown: [] };
    card.kind = 'credits';
  } else {
    card.kind = 'spend-only';
  }
  if (expiresAt) card.expiresAt = expiresAt;
  card.asOf = now.toISOString();
  return card;
}

module.exports = {
  SERVICE_FILTER,
  COST_EXPLORER_REGION,
  mtdWindow,
  sumMetric,
  fetchCard,
  setClientFactory,
};

async function fetchDailySpend({ env, startDate, endDate } = {}) {
  if (!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.AWS_REGION)) {
    const e = new Error('AWS_* env vars not set');
    e.code = 'NOT_CONFIGURED';
    throw e;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate || '') || !/^\d{4}-\d{2}-\d{2}$/.test(endDate || '')) {
    throw new Error('daily window requires startDate and endDate (YYYY-MM-DD)');
  }
  // Cost Explorer's End is exclusive; the daily route passes inclusive dates.
  const endExclusive = new Date(`${endDate}T00:00:00Z`);
  endExclusive.setUTCDate(endExclusive.getUTCDate() + 1);
  const ce = await client(env);
  const rows = await ce.getCostAndUsage({
    TimePeriod: { Start: startDate, End: endExclusive.toISOString().slice(0, 10) },
    Granularity: 'DAILY',
    Metrics: ['UnblendedCost'],
    Filter: { Dimensions: { Key: 'SERVICE', Values: [SERVICE_FILTER] } },
  });
  const byDate = new Map();
  for (const row of rows) {
    const date = row && row.TimePeriod && row.TimePeriod.Start;
    if (typeof date !== 'string') continue;
    const spend = sumMetric([row], 'UnblendedCost');
    byDate.set(date, (byDate.get(date) || 0) + spend);
  }
  return {
    available: true,
    note: 'AWS Cost Explorer daily UnblendedCost; token counts unavailable',
    tokensAvailable: false,
    days: [...byDate.entries()].map(([date, spend]) => ({ date, spend: Math.round(spend * 100) / 100 })),
  };
}

module.exports.fetchDailySpend = fetchDailySpend;
