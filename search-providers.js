// Search-provider fetchers for the Autobots page (engineering spec §3.3, T5).
// No express imports: Exa, Linkup, Brave and TinyFish stay unit-testable with
// mocked fetch + a temp-dir Brave counter.
//
// Scope notes / locked decisions:
//   - Exa's credits endpoint reports remaining credit pools, not their original
//     totals. We expose exact remaining amounts but never invent used/total or
//     a percentage state. Each expiring grant stays a separate pool.
//   - Linkup's current documented GET /v1/credits/balance is read-only and free;
//     use it instead of making a paid search just to observe a balance header.
//   - Brave has no quota API: calls are counted in brave-usage.json under
//     AUTOBOTS_DATA_DIR (default /data), keyed by UTC month. Counts are local
//     observations, not provider-reported billing truth.
//   - TinyFish stays manual for MTD spend. A USD monthly budget can provide a
//     quota ratio; no FX conversion is ever attempted.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const EXA_CREDITS_URL = 'https://admin-api.exa.ai/team-management/credits';
const LINKUP_BALANCE_URL = 'https://api.linkup.so/v1/credits/balance';
const BRAVE_DEFAULT_MONTHLY_QUERIES = 2000;
const DEFAULT_DATA_DIR = '/data';
const BRAVE_USAGE_FILENAME = 'brave-usage.json';
const FETCH_TIMEOUT_MS = 10_000;

function notConfigured(message) {
  const error = new Error(message);
  error.code = 'NOT_CONFIGURED';
  return error;
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function numeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function round(value) {
  return Math.round((value + Number.EPSILON) * 1e6) / 1e6;
}

function isoOrNow(value, now) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return now.toISOString();
}

// Provider calls use a hard timeout so a hung upstream is our own JSON error,
// not a proxy 502. Never include request headers in errors (secrets).
async function timedFetch(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const cause = error && error.cause ? ` [${error.cause.code || error.cause}]` : '';
    throw new Error(`fetch ${url} failed: ${error.message}${cause}`);
  }
}

async function responseJson(response, providerLabel) {
  try {
    return await response.json();
  } catch {
    throw new Error(`${providerLabel}: unexpected response (invalid JSON)`);
  }
}

function authError(providerLabel, status) {
  if (status === 401 || status === 403) {
    return new Error(`${providerLabel} auth failed (${status})`);
  }
  return null;
}

// --- Exa ---------------------------------------------------------------------

function normalizeExa(data, now) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !isFiniteNumber(data.credits_usd)) {
    throw new Error('Exa credits: unexpected response (credits_usd missing)');
  }
  if (data.credits_usd < 0) {
    throw new Error('Exa credits: unexpected response (negative credits_usd)');
  }
  const entries = data.expiring_credits === undefined ? [] : data.expiring_credits;
  if (!Array.isArray(entries)) {
    throw new Error('Exa credits: unexpected response (expiring_credits not an array)');
  }

  const breakdown = [];
  let expiringTotal = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !isFiniteNumber(entry.amount_usd) || entry.amount_usd < 0) {
      throw new Error('Exa credits: unexpected response (malformed expiring credit)');
    }
    if (entry.amount_usd === 0) continue;
    const pool = {
      kind: 'recurring',
      total: null,
      used: null,
      remaining: entry.amount_usd,
    };
    if (typeof entry.expires_at === 'string' && Number.isFinite(Date.parse(entry.expires_at))) {
      pool.expiresAt = new Date(entry.expires_at).toISOString();
    }
    breakdown.push(pool);
    expiringTotal += entry.amount_usd;
  }

  // credits_usd includes all remaining prepaid credits. The part not covered by
// expiring grants is the non-expiring carryover pool. If the two views ever
// disagree (e.g. a malformed upstream response), fail closed rather than
// presenting an inconsistent balance as exact.
const rawCarryover = round(data.credits_usd - expiringTotal);
if (rawCarryover < 0) {
  throw new Error('Exa credits: unexpected response (expiring credits exceed balance)');
}
if (rawCarryover > 0 || breakdown.length === 0) {
  breakdown.push({ kind: 'carryover', total: null, used: null, remaining: rawCarryover });
}

  return {
    balance: {
      total: null,
      used: null,
      remaining: data.credits_usd,
      unit: 'usd',
      breakdown,
    },
    note: 'remaining only; pool totals unavailable — no usage percentage inferred',
    asOf: isoOrNow(data.metadata && data.metadata.generated_at, now),
  };
}

async function fetchExa({ env = process.env, now = new Date() } = {}) {
  if (!env.EXA_SERVICE_KEY) throw notConfigured('EXA_SERVICE_KEY not set');
  const response = await timedFetch(EXA_CREDITS_URL, {
    headers: { 'x-api-key': env.EXA_SERVICE_KEY, Accept: 'application/json' },
  });
  const auth = authError('Exa', response.status);
  if (auth) throw auth;
  if (!response.ok) throw new Error(`Exa /team-management/credits ${response.status}`);
  return normalizeExa(await responseJson(response, 'Exa credits'), now);
}

// --- Linkup ------------------------------------------------------------------

function normalizeLinkup(data, now) {
  if (
    !data || typeof data !== 'object' || Array.isArray(data) ||
    !isFiniteNumber(data.balance)
  ) {
    throw new Error('Linkup balance: unexpected response (numeric balance missing)');
  }
  return {
    balance: {
      total: null,
      used: null,
      remaining: data.balance,
      unit: 'usd',
      breakdown: [],
    },
    // Eligible accounts are topped *up to* this cap; purchased funds can put
    // the balance above it. Neither usage nor reset date is inferable.
    note: 'balance only; eligible monthly top-up to a $20 cap (not a usage total)',
    asOf: now.toISOString(),
  };
}

async function fetchLinkup({ env = process.env, now = new Date() } = {}) {
  if (!env.LINKUP_API_KEY) throw notConfigured('LINKUP_API_KEY not set');
  const response = await timedFetch(LINKUP_BALANCE_URL, {
    headers: { Authorization: `Bearer ${env.LINKUP_API_KEY}`, Accept: 'application/json' },
  });
  const auth = authError('Linkup', response.status);
  if (auth) throw auth;
  if (!response.ok) throw new Error(`Linkup /v1/credits/balance ${response.status}`);
  return normalizeLinkup(await responseJson(response, 'Linkup balance'), now);
}

// --- Brave -------------------------------------------------------------------

function monthKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function braveQuota(env) {
  const configured = numeric(env.BRAVE_MONTHLY_QUERIES);
  if (env.BRAVE_MONTHLY_QUERIES !== undefined && env.BRAVE_MONTHLY_QUERIES !== '' &&
      (configured === null || configured <= 0)) {
    throw new Error('BRAVE_MONTHLY_QUERIES must be a positive number');
  }
  return configured === null ? BRAVE_DEFAULT_MONTHLY_QUERIES : configured;
}

function braveKey(env) {
  return String(env.BRAVE_SEARCH_API_KEYS || '')
    .split(',')
    .map((key) => key.trim())
    .find(Boolean) || null;
}

function defaultBraveFile(env = process.env) {
  return path.join(env.AUTOBOTS_DATA_DIR || DEFAULT_DATA_DIR, BRAVE_USAGE_FILENAME);
}

// Small synchronous JSON counter: one process, tiny file. Mutation is a
// read-modify-atomic-write sequence; the synchronous section prevents
// interleaving within this process. A shared multi-process writer would need
// locking and is intentionally out of scope for this single-process dashboard.
class BraveUsageStore {
  constructor({ filePath, dataDir } = {}) {
    this.filePath = filePath || path.join(dataDir || DEFAULT_DATA_DIR, BRAVE_USAGE_FILENAME);
  }

  read() {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') return {};
      // A corrupt counter must never look like unused quota. Fail closed so the
      // overview marks Brave unknown rather than silently resetting the count.
      const wrapped = new Error('Brave usage counter unreadable (invalid JSON or file access)');
      wrapped.code = 'COUNTER_UNREADABLE';
      wrapped.cause = error;
      throw wrapped;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      const error = new Error('Brave usage counter unreadable (expected month counts)');
      error.code = 'COUNTER_UNREADABLE';
      throw error;
    }
    const counts = {};
    for (const [key, value] of Object.entries(data)) {
      if (!/^\d{4}-\d{2}$/.test(key) || !Number.isInteger(value) || value < 0) {
        const error = new Error('Brave usage counter unreadable (invalid month count)');
        error.code = 'COUNTER_UNREADABLE';
        throw error;
      }
      counts[key] = value;
    }
    return counts;
  }

  count(month) {
    return this.read()[month] || 0;
  }

  record(month, increment = 1) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('Brave usage month must be YYYY-MM');
    const amount = Number.isInteger(increment) && increment > 0 ? increment : 1;
    const counts = this.read();
    counts[month] = (counts[month] || 0) + amount;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(counts)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
    return counts[month];
  }
}

const stores = new Map();
function sharedStore(env = process.env) {
  const filePath = defaultBraveFile(env);
  if (!stores.has(filePath)) stores.set(filePath, new BraveUsageStore({ filePath }));
  return stores.get(filePath);
}

async function recordBraveCall({ env = process.env, now = new Date(), count = 1, store } = {}) {
  if (!braveKey(env)) throw notConfigured('BRAVE_SEARCH_API_KEYS not set');
  const counter = store || sharedStore(env);
  return counter.record(monthKey(now), count);
}

async function fetchBrave({ env = process.env, now = new Date(), store } = {}) {
  if (!braveKey(env)) throw notConfigured('BRAVE_SEARCH_API_KEYS not set');
  const total = braveQuota(env);
  const used = (store || sharedStore(env)).count(monthKey(now));
  return {
    balance: {
      total,
      used,
      remaining: total - used,
      unit: 'queries',
      breakdown: [],
    },
    note: `self-counted Brave calls for ${monthKey(now)} UTC; quota ${total}/month (local counter, not provider billing)`,
    asOf: now.toISOString(),
  };
}

// --- TinyFish ----------------------------------------------------------------

function manualAmount(env) {
  const raw = env.TINYFISH_MTD_SPEND_LAST_KNOWN;
  if (raw === undefined || raw === '') return null;
  const value = numeric(raw);
  if (value === null || value < 0) throw new Error('TINYFISH_MTD_SPEND_LAST_KNOWN must be a non-negative number');
  return value;
}

function manualAsOf(env) {
  const raw = env.TINYFISH_MTD_SPEND_AS_OF;
  if (!raw) return null;
  const parsed = Date.parse(raw.length === 10 ? `${raw}T00:00:00Z` : raw);
  if (!Number.isFinite(parsed)) {
    throw new Error('TINYFISH_MTD_SPEND_AS_OF must be an ISO date or timestamp');
  }
  return new Date(parsed).toISOString();
}

async function fetchTinyFish({ env = process.env, now = new Date() } = {}) {
  if (!env.TINYFISH_API_KEY && !env.TINYFISH_MTD_SPEND_LAST_KNOWN) {
    throw notConfigured('TinyFish API key or manual MTD spend not set');
  }
  const spend = manualAmount(env);
  const currency = String(env.TINYFISH_MTD_SPEND_CURRENCY || 'USD').trim().toUpperCase() || 'USD';
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new Error('TINYFISH_MTD_SPEND_CURRENCY must be a 3-letter currency code');
  }
  const unit = currency.toLowerCase();
  const asOf = manualAsOf(env);
  const notes = [];
  if (spend === null) notes.push('manual MTD spend not set');
  else notes.push(`manual MTD spend${asOf ? ` as of ${asOf.slice(0, 10)}` : ''}`);
  if (env.TINYFISH_API_KEY) notes.push('API key configured; live balance awaits a verified read-only probe (Q3)');

  const budget = numeric(env.TINYFISH_MONTHLY_BUDGET_USD);
  const budgetConfigured = env.TINYFISH_MONTHLY_BUDGET_USD !== undefined &&
    env.TINYFISH_MONTHLY_BUDGET_USD !== '';
  const hasBudget = budget !== null && budget > 0;
  if (budgetConfigured && !hasBudget) {
    throw new Error('TINYFISH_MONTHLY_BUDGET_USD must be a positive number');
  }
  let kind = 'spend-only';
  let balance;

  if (hasBudget && currency === 'USD') {
    kind = 'quota';
    balance = {
      total: budget,
      used: spend,
      remaining: spend === null ? null : round(budget - spend),
      unit: 'usd',
      breakdown: [],
    };
    notes.push('manual monthly budget in USD');
  } else {
    if (hasBudget && currency !== 'USD') {
      notes.push(`budget is USD; manual spend is ${currency} — no FX conversion, quota state not computed`);
    } else {
      notes.push('no monthly budget; spend only');
    }
  }

  return {
    kind,
    currency,
    balance,
    mtd: { spend, unit },
    note: notes.join('; '),
    asOf: asOf || now.toISOString(),
  };
}

function registerSearchFetchers(registry) {
  registry.registerFetcher('exa', ({ env, now, probe }) => fetchExa({ env, now, probe }));
  registry.registerFetcher('linkup', ({ env, now, probe }) => fetchLinkup({ env, now, probe }));
  registry.registerFetcher('brave', ({ env, now, probe }) => fetchBrave({ env, now, probe }));
  registry.registerFetcher('tinyfish', ({ env, now, probe }) => fetchTinyFish({ env, now, probe }));
}

module.exports = {
  EXA_CREDITS_URL,
  LINKUP_BALANCE_URL,
  BRAVE_DEFAULT_MONTHLY_QUERIES,
  BRAVE_USAGE_FILENAME,
  BraveUsageStore,
  monthKey,
  normalizeExa,
  fetchExa,
  fetchLinkup,
  fetchBrave,
  recordBraveCall,
  braveQuota,
  fetchTinyFish,
  registerSearchFetchers,
};