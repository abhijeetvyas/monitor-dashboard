// Autobots provider registry + normalization (engineering spec §3.1–3.4).
// One module, no express imports: provider fetchers + card schema + state rule,
// unit-testable with mocked fetch. T3/T4/T5 fill in the real fetchers.
'use strict';

// Key shape diagnostics only — never values (spec §3.4/§5).
const KEY_ENV = {
  llmapi: 'LLMAPI_API_KEY',
  sarvam: 'SARVAM_API_KEY',
  bedrock: 'AWS_ACCESS_KEY_ID',
  exa: 'EXA_SERVICE_KEY',
  linkup: 'LINKUP_API_KEY',
  brave: 'BRAVE_SEARCH_API_KEYS',
  tinyfish: 'TINYFISH_API_KEY',
};

const PROVIDERS = [
  { id: 'llmapi', label: 'LLMAPI.ai', kind: 'credits', currency: 'USD' },
  { id: 'sarvam', label: 'Sarvam', kind: 'credits', currency: 'INR' },
  { id: 'bedrock', label: 'AWS Bedrock (Ergo)', kind: 'credits', currency: 'USD' },
  { id: 'exa', label: 'Exa', kind: 'quota', currency: 'USD' },
  { id: 'linkup', label: 'Linkup', kind: 'quota', currency: 'USD' },
  { id: 'brave', label: 'Brave', kind: 'quota', currency: 'USD' },
  { id: 'tinyfish', label: 'TinyFish', kind: 'spend-only', currency: 'USD' },
];

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

// used/total -> normal|warning|over; missing data -> unknown (spec §3.2).
function ratioState(used, total) {
  if (!isFiniteNumber(used) || !isFiniteNumber(total) || total <= 0) return 'unknown';
  const ratio = used / total;
  if (ratio >= 1) return 'over';
  if (ratio >= 0.8) return 'warning';
  return 'normal';
}

// Worst state across pools, never an aggregate ratio: an exhausted recurring
// pool must not be masked by a full carryover pool (Exa).
function poolState(balance) {
  const pools = balance && Array.isArray(balance.breakdown) ? balance.breakdown : [];
  if (pools.length) {
    let worst = 'normal';
    let sawUnknown = false;
    for (const pool of pools) {
      const s = ratioState(pool.used, pool.total);
      if (s === 'over') return 'over';
      if (s === 'warning') worst = 'warning';
      if (s === 'unknown') sawUnknown = true;
    }
    if (worst === 'normal' && sawUnknown) return 'unknown';
    return worst;
  }
  if (!balance) return 'unknown';
  return ratioState(balance.used, balance.total);
}

function evaluateState(card, now = new Date()) {
  if (!card || !card.configured) return 'unknown';
  if (card.kind === 'spend-only') return 'unknown';
  let state = poolState(card.balance);
  if (card.expiresAt) {
    const expiresMs = Date.parse(card.expiresAt);
    if (Number.isFinite(expiresMs)) {
      if (expiresMs <= now.getTime()) return 'over';
      if (expiresMs - now.getTime() <= 30 * 24 * 3600 * 1000 && state === 'normal') state = 'warning';
    }
  }
  return state;
}

// True when every env var the provider needs is absent (not merely falsy-but-set).
function providerConfigured(id) {
  const env = process.env;
  switch (id) {
    case 'llmapi': return Boolean(env.LLMAPI_API_KEY);
    case 'sarvam': return Boolean(env.SARVAM_API_KEY || env.SARVAM_CREDITS_LAST_KNOWN);
    case 'bedrock': return Boolean(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY && env.AWS_REGION);
    case 'exa': return Boolean(env.EXA_SERVICE_KEY);
    case 'linkup': return Boolean(env.LINKUP_API_KEY);
    case 'brave': return Boolean((env.BRAVE_SEARCH_API_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean).length);
    case 'tinyfish': return Boolean(env.TINYFISH_API_KEY || env.TINYFISH_MTD_SPEND_LAST_KNOWN);
    default: return false;
  }
}

function statusFlags() {
  return {
    llmapi: providerConfigured('llmapi'),
    sarvam: providerConfigured('sarvam'),
    bedrock: providerConfigured('bedrock'),
    litellm: Boolean(process.env.LITELLM_ADMIN_KEY && process.env.LITELLM_BASE_URL),
    exa: providerConfigured('exa'),
    linkup: providerConfigured('linkup'),
    brave: providerConfigured('brave'),
    tinyfish: providerConfigured('tinyfish'),
  };
}

function keyShape(value) {
  const present = Boolean(value);
  return {
    present,
    length: present ? value.length : 0,
    hasWhitespace: present ? /\s/.test(value) : false,
    printableAsciiOnly: present ? /^[\x21-\x7e]+$/.test(value) : false,
  };
}

// Fetcher registry: T3–T5 register per-provider fetchers. A missing fetcher
// leaves the card at its configured/unconfigured skeleton state.
const fetchers = new Map();
function registerFetcher(id, fn) {
  fetchers.set(id, fn);
}
function clearFetchers() {
  fetchers.clear();
}

function baseCard(provider) {
  return {
    id: provider.id,
    label: provider.label,
    configured: false,
    kind: provider.kind,
    currency: provider.currency,
    balance: { total: null, used: null, remaining: null, unit: provider.currency === 'INR' ? 'inr' : 'usd', breakdown: [] },
    mtd: { spend: null, unit: provider.currency === 'INR' ? 'inr' : 'usd' },
    state: 'unknown',
    note: 'not configured',
    asOf: null,
  };
}

const OVERVIEW_TTL_MS = 5 * 60_000;
let overviewCache = { t: 0, data: null };

function resetForTests() {
  clearFetchers();
  overviewCache = { t: 0, data: null };
}

async function getOverview({ force = false, now = Date.now() } = {}) {
  if (!force && overviewCache.data && now - overviewCache.t < OVERVIEW_TTL_MS) return overviewCache.data;

  const cards = await Promise.all(
    PROVIDERS.map(async (provider) => {
      const card = baseCard(provider);
      card.configured = providerConfigured(provider.id);
      if (!card.configured) return card;
      const fetcher = fetchers.get(provider.id);
      if (!fetcher) {
        card.note = 'awaiting provider fetcher';
        return card;
      }
      try {
        const result = await fetcher({ env: process.env, now: new Date(now) });
        if (result && result.balance) card.balance = { ...card.balance, ...result.balance };
        if (result && result.mtd) card.mtd = { ...card.mtd, ...result.mtd };
        if (result && result.kind) card.kind = result.kind;
        if (result && result.currency) card.currency = result.currency;
        if (result && result.note) card.note = result.note;
        if (result && result.expiresAt) card.expiresAt = result.expiresAt;
        card.asOf = (result && result.asOf) || new Date(now).toISOString();
      } catch (e) {
        // allSettled semantics: one failure leaves only this card unknown.
        card.state = 'unknown';
        card.asOf = new Date(now).toISOString();
        card.note = e && e.message ? e.message : 'provider fetch failed';
        return card;
      }
      card.state = evaluateState(card, new Date(now));
      return card;
    })
  );

  overviewCache = { t: now, data: cards };
  return cards;
}

// Force the next overview request to fetch fresh provider data (used after a
// Brave call is recorded, so the visible counter is not stale for 5 minutes).
function invalidateOverviewCache() {
  const hadData = Boolean(overviewCache.data);
  overviewCache = { t: 0, data: null };
  return hadData;
}

async function debugAutobots({ now = Date.now() } = {}) {
  const entries = await Promise.all(
    PROVIDERS.map(async (provider) => {
      const t0 = Date.now();
      const configured = providerConfigured(provider.id);
      const fetcher = fetchers.get(provider.id);
      const entry = {
        id: provider.id,
        configured,
        keyShape: keyShape(process.env[KEY_ENV[provider.id]]),
        reachable: null,
        ms: null,
      };
      if (!configured) return entry;
      if (!fetcher) {
        entry.reachable = false;
        entry.ms = 0;
        return entry;
      }
      try {
        await fetcher({ env: process.env, now: new Date(now), probe: true });
        entry.reachable = true;
      } catch (e) {
        entry.reachable = false;
        entry.error = e && e.message ? e.message : 'provider fetch failed';
      }
      entry.ms = Date.now() - t0;
      return entry;
    })
  );
  return { asOf: new Date(now).toISOString(), providers: entries };
}

module.exports = {
  PROVIDERS,
  ratioState,
  evaluateState,
  providerConfigured,
  statusFlags,
  keyShape,
  registerFetcher,
  clearFetchers,
  getOverview,
  debugAutobots,
  resetForTests,
  invalidateOverviewCache,
};
