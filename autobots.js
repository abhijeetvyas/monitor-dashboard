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
  if (card.informational) return 'unknown';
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
function providerConfigured(id, env = process.env) {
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

function registerDefaultFetchers() {
  // Test-registered fetchers win over defaults for a given provider.
  for (const [id, fn] of Object.entries(DEFAULT_FETCHERS)) {
    if (!fetchers.has(id)) registerFetcher(id, fn);
  }
}

// --- shared helpers -------------------------------------------------------

async function fetchJson(url, { headers = {}, method = 'GET', body, timeoutMs = 10000 } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const cause = e && e.cause ? ` [${e.cause.code || e.cause}]` : '';
    throw new Error(`fetch ${url} failed: ${e.message}${cause}`);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  return { res, data, text };
}

function num(value) {
  const n = typeof value === 'string' ? Number(value) : value;
  return isFiniteNumber(n) ? n : null;
}

function utcMonthStart(now) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

function isoDay(date) {
  return date.toISOString().slice(0, 10);
}

function daysInMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

// --- LiteLLM daily activity (HTTP API only, never direct DB) ---------------

const LITELLM_DAILY_PATH = '/user/daily/activity';

function litellmConfigured(env) {
  return Boolean(env.LITELLM_ADMIN_KEY && env.LITELLM_BASE_URL);
}

function litellmBase(env) {
  return String(env.LITELLM_BASE_URL || '').replace(/\/+$/, '');
}

async function fetchLiteLlmDaily(env, { startDate, endDate }) {
  if (!litellmConfigured(env)) return null;
  const url = `${litellmBase(env)}${LITELLM_DAILY_PATH}?start_date=${encodeURIComponent(startDate)}&end_date=${encodeURIComponent(endDate)}`;
  const { res, data } = await fetchJson(url, {
    headers: { Authorization: `Bearer ${env.LITELLM_ADMIN_KEY}` },
  });
  if (!res.ok) throw new Error(`LiteLLM daily activity ${res.status}`);
  if (!data || !Array.isArray(data.results)) throw new Error('LiteLLM daily activity: unexpected response shape');
  return data.results;
}

// Model-name routing for the shared LiteLLM gateway. LiteLLM's daily activity
// is grouped by gateway model name; match the provider families we route.
const DAILY_MODEL_MATCHERS = {
  llmapi: /llmapi|kimi|qwen|codex/i,
  sarvam: /sarvam|glm|gemma|deepseek/i,
};

function emptyDailyPoint() {
  return { spend: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function hasMetric(metrics, key) {
  return Boolean(metrics) && Object.prototype.hasOwnProperty.call(metrics, key) && num(metrics[key]) !== null;
}

function addMetrics(target, metrics) {
  const spend = num(metrics && metrics.spend);
  const prompt = num(metrics && metrics.prompt_tokens);
  const completion = num(metrics && metrics.completion_tokens);
  const total = num(metrics && metrics.total_tokens);
  const cacheRead = num(metrics && metrics.cache_read_input_tokens);
  target.spend += spend || 0;
  target.promptTokens += prompt || 0;
  target.completionTokens += completion || 0;
  target.totalTokens += total || 0;

  target._sawModel = true;
  const hasSplit = hasMetric(metrics, 'prompt_tokens')
    && hasMetric(metrics, 'completion_tokens')
    && hasMetric(metrics, 'cache_read_input_tokens');
  if (hasSplit) {
    // LiteLLM's prompt_tokens includes cache-hit input. Expose uncached input
    // separately so input + cached + output never double-counts the cache.
    target._cachedTokens = (target._cachedTokens || 0) + (cacheRead || 0);
  } else {
    target._splitComplete = false;
  }
}

function finalizeDailyPoint(point) {
  const split = point._sawModel && point._splitComplete !== false;
  const cachedTokens = Math.min(point._cachedTokens || 0, point.promptTokens);
  delete point._sawModel;
  delete point._splitComplete;
  delete point._cachedTokens;
  if (split) {
    // The API supplied all three components for every matched model; expose
    // them as a progressive enhancement. Otherwise leave the total-only shape.
    point.inputTokens = Math.max(0, point.promptTokens - cachedTokens);
    point.cachedTokens = cachedTokens;
    point.outputTokens = point.completionTokens;
  }
  return point;
}

function providerDailyFromResults(results, providerId) {
  const matcher = DAILY_MODEL_MATCHERS[providerId];
  if (!matcher) return new Map();
  const byDate = new Map();
  for (const row of results || []) {
    if (!row || typeof row.date !== 'string') continue;
    const models = row.breakdown && row.breakdown.models ? row.breakdown.models : {};
    let point = byDate.get(row.date);
    for (const [modelName, entry] of Object.entries(models)) {
      if (!matcher.test(modelName)) continue;
      if (!point) {
        point = emptyDailyPoint();
        byDate.set(row.date, point);
      }
      addMetrics(point, entry && entry.metrics);
    }
  }
  for (const point of byDate.values()) finalizeDailyPoint(point);
  return byDate;
}

function mtdFromDaily(results, providerId) {
  let spend = 0;
  for (const point of providerDailyFromResults(results, providerId).values()) spend += point.spend;
  return spend;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function addPoint(target, point) {
  target.spend += point.spend;
  target.promptTokens += point.promptTokens;
  target.completionTokens += point.completionTokens;
  target.totalTokens += point.totalTokens;
  target._pointCount = (target._pointCount || 0) + 1;
  if (finite(point.inputTokens) && finite(point.cachedTokens) && finite(point.outputTokens)) {
    target._splitCount = (target._splitCount || 0) + 1;
    target._inputTokens = (target._inputTokens || 0) + point.inputTokens;
    target._cachedTokens = (target._cachedTokens || 0) + point.cachedTokens;
    target._outputTokens = (target._outputTokens || 0) + point.outputTokens;
  }
}

function finalizeTotals(target) {
  const split = target._pointCount > 0 && target._splitCount === target._pointCount;
  const inputTokens = target._inputTokens || 0;
  const cachedTokens = target._cachedTokens || 0;
  const outputTokens = target._outputTokens || 0;
  delete target._pointCount;
  delete target._splitCount;
  delete target._inputTokens;
  delete target._cachedTokens;
  delete target._outputTokens;
  if (split) {
    target.inputTokens = inputTokens;
    target.cachedTokens = cachedTokens;
    target.outputTokens = outputTokens;
  }
  return target;
}

// --- LLMAPI.ai fetcher -----------------------------------------------------

async function fetchLlmApi({ env, now }) {
  const headers = { Authorization: `Bearer ${env.LLMAPI_API_KEY}` };
  let creditsResult;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    creditsResult = await fetchJson('https://api.llmapi.ai/v1/credits', { headers });
    if (creditsResult.res.status !== 503) break;
  }
  const { res, data } = creditsResult;
  if (res.status === 401 || res.status === 403) throw new Error(`LLMAPI auth failed (${res.status})`);
  if (!res.ok) throw new Error(`LLMAPI /v1/credits ${res.status}`);
  if (!data || typeof data !== 'object') throw new Error('LLMAPI /v1/credits: unexpected response shape');

  const mode = typeof data.mode === 'string' ? data.mode : 'unknown';
  const credit = num(data.credits) || 0;
  const bonus = num(data.credits_bonus) || 0;
  const balance = { total: null, used: null, remaining: credit + bonus, unit: 'usd', breakdown: [] };
  const noteParts = [];

  const cap = data.monthly_cap;
  if (cap && num(cap.limit) !== null && num(cap.limit) > 0) {
    balance.total = num(cap.limit);
    balance.used = num(cap.used);
    balance.remaining = num(cap.remaining);
    noteParts.push('monthly cap');
  }

  const informational = mode !== 'prepaid';
  if (informational) noteParts.push(`mode ${mode} (informational only)`);
  else noteParts.push('prepaid, non-expiring');

  // Identity is best-effort context; /v1/credits remains the required source.
  try {
    const me = await fetchJson('https://api.llmapi.ai/v1/me', { headers });
    if (me.res.ok && me.data) {
      const org = me.data.organization && (me.data.organization.name || me.data.organization.slug);
      if (org) noteParts.push(String(org));
    }
  } catch { /* identity is optional */ }

  let mtd = null;
  if (litellmConfigured(env)) {
    try {
      const results = await fetchLiteLlmDaily(env, {
        startDate: isoDay(utcMonthStart(now)),
        endDate: isoDay(now),
      });
      mtd = { spend: mtdFromDaily(results, 'llmapi'), unit: 'usd' };
    } catch (e) {
      noteParts.push(`spend logs unavailable: ${e.message}`);
    }
  } else {
    noteParts.push('LiteLLM not configured for MTD');
  }

  return {
    balance,
    mtd: mtd || { spend: null, unit: 'usd' },
    informational,
    note: noteParts.join('; '),
  };
}

// --- Sarvam manual card ----------------------------------------------------

async function fetchSarvam({ env, now }) {
  const raw = env.SARVAM_CREDITS_LAST_KNOWN;
  const balanceValue = raw === undefined || raw === '' ? null : num(raw);
  const balance = {
    total: null,
    used: null,
    remaining: balanceValue,
    unit: 'inr',
    breakdown: [],
  };
  const noteParts = [];
  if (balanceValue === null) noteParts.push('manual balance not set');
  else noteParts.push(`manual balance ₹${balanceValue} as of ${env.SARVAM_CREDITS_AS_OF || 'unknown'}`);

  let mtd = null;
  if (litellmConfigured(env)) {
    try {
      const results = await fetchLiteLlmDaily(env, {
        startDate: isoDay(utcMonthStart(now)),
        endDate: isoDay(now),
      });
      mtd = { spend: mtdFromDaily(results, 'sarvam'), unit: 'inr' };
    } catch (e) {
      noteParts.push(`spend logs unavailable: ${e.message}`);
    }
  } else {
    noteParts.push('LiteLLM not configured for MTD');
  }

  return {
    balance,
    mtd: mtd || { spend: null, unit: 'inr' },
    note: noteParts.join('; '),
  };
}

const DEFAULT_FETCHERS = {
  llmapi: fetchLlmApi,
  sarvam: fetchSarvam,
};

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
  dailyCache.clear();
  bedrockDailyFetcher = null;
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
        if (result && result.informational) card.informational = true;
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

// --- daily spend route -----------------------------------------------------

const DAILY_PROVIDERS = [
  { id: 'llmapi', currency: 'USD', unit: 'usd' },
  { id: 'sarvam', currency: 'INR', unit: 'inr' },
  { id: 'bedrock', currency: 'USD', unit: 'usd' },
];
const DAILY_TTL_MS = 5 * 60_000;
const dailyCache = new Map(); // month -> { t, data }
let bedrockDailyFetcher = null;

function setBedrockDailyFetcher(fn) {
  bedrockDailyFetcher = typeof fn === 'function' ? fn : null;
}

function normalizeMonth(month, now) {
  const fallback = isoDay(utcMonthStart(now)).slice(0, 7);
  const value = month || fallback;
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) throw new Error('month must be YYYY-MM');
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  if (monthIndex < 0 || monthIndex > 11) throw new Error('month must be YYYY-MM');
  return { year, monthIndex, month: `${match[1]}-${match[2]}` };
}

async function getDaily({ month, now = Date.now(), force = false, env = process.env } = {}) {
  const current = new Date(now);
  const normalized = normalizeMonth(month, current);
  const cacheKey = normalized.month;
  const cached = dailyCache.get(cacheKey);
  if (!force && cached && now - cached.t < DAILY_TTL_MS) return cached.data;

  const days = [];
  const count = daysInMonth(normalized.year, normalized.monthIndex);
  for (let day = 1; day <= count; day += 1) {
    days.push({
      date: `${normalized.month}-${String(day).padStart(2, '0')}`,
      llmapi: emptyDailyPoint(),
      sarvam: emptyDailyPoint(),
      bedrock: emptyDailyPoint(),
    });
  }
  const byDate = new Map(days.map((d) => [d.date, d]));
  const providers = {};
  for (const provider of DAILY_PROVIDERS) {
    providers[provider.id] = {
      currency: provider.currency,
      unit: provider.unit,
      available: false,
      note: 'not configured',
      totals: emptyDailyPoint(),
    };
  }

  let results = null;
  let litellmError = null;
  if (litellmConfigured(env)) {
    try {
      const endDate = normalized.month === isoDay(current).slice(0, 7)
        ? isoDay(current)
        : `${normalized.month}-${String(count).padStart(2, '0')}`;
      results = await fetchLiteLlmDaily(env, {
        startDate: `${normalized.month}-01`,
        endDate,
      });
    } catch (e) {
      litellmError = e.message;
    }
  }

  // Bedrock spend comes from Cost Explorer, not the LiteLLM model breakdown:
  // the gateway view is not the billing source of truth for Bedrock.
  let bedrockDaily = null;
  let bedrockError = null;
  if (providerConfigured('bedrock', env)) {
    try {
      const endDate = normalized.month === isoDay(current).slice(0, 7)
        ? isoDay(current)
        : `${normalized.month}-${String(count).padStart(2, '0')}`;
      const fetcher = bedrockDailyFetcher || require('./bedrock').fetchDailySpend;
      bedrockDaily = await fetcher({
        env,
        startDate: `${normalized.month}-01`,
        endDate,
      });
    } catch (e) {
      bedrockError = e;
    }
  }

  for (const provider of DAILY_PROVIDERS) {
    if (provider.id === 'bedrock') {
      if (!providerConfigured('bedrock', env)) continue;
      if (bedrockError) {
        providers[provider.id].note = `Bedrock daily spend unavailable: ${bedrockError.message}`;
        continue;
      }
      providers[provider.id].available = true;
      providers[provider.id].note = bedrockDaily.note || 'AWS Cost Explorer daily spend';
      providers[provider.id].tokensAvailable = false;
      for (const point of bedrockDaily.days || []) {
        const day = byDate.get(point.date);
        if (!day) continue;
        day.bedrock.spend = point.spend;
        providers[provider.id].totals.spend += point.spend;
      }
      continue;
    }
    if (!litellmConfigured(env)) continue;
    if (litellmError) {
      providers[provider.id].note = `spend logs unavailable: ${litellmError}`;
      continue;
    }
    providers[provider.id].available = true;
    providers[provider.id].note = 'LiteLLM daily activity';
    for (const [date, point] of providerDailyFromResults(results, provider.id)) {
      const day = byDate.get(date);
      if (!day) continue; // ignore rows outside the requested month
      day[provider.id] = point;
      addPoint(providers[provider.id].totals, point);
    }
  }

  for (const provider of DAILY_PROVIDERS) finalizeTotals(providers[provider.id].totals);

  const payload = { month: normalized.month, days, providers };
  dailyCache.set(cacheKey, { t: now, data: payload });
  return payload;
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
  registerDefaultFetchers,
  getOverview,
  getDaily,
  debugAutobots,
  resetForTests,
  invalidateOverviewCache,
  setBedrockDailyFetcher,
};
