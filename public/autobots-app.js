'use strict';

// Autobots page UI (engineering spec §3.5, task T6). Pure formatting/model
// functions stay importable by node --test; the browser shell wires them to
// the existing overview/daily APIs with a single-flight 60s refresh.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AutobotsUI = api;
  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => api.init());
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PROVIDERS = [
    { id: 'llmapi', label: 'LLMAPI.ai', color: '#e4e4e7' },
    { id: 'sarvam', label: 'Sarvam', color: '#a1a1aa' },
    { id: 'bedrock', label: 'AWS Bedrock (Ergo)', color: '#6a6a72' },
  ];
  const STATE_LABELS = {
    warning: 'Warning · 80%+ used',
    over: 'Limit reached',
    normal: 'Within limits',
    unknown: 'Status unknown',
  };

  function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function currencySymbol(currency) {
    if (currency === 'USD') return '$';
    if (currency === 'INR') return '₹';
    return '';
  }

  function formatMoney(value, currency) {
    if (!finite(value)) return '—';
    const code = String(currency || '').toUpperCase();
    try {
      return new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
        style: 'currency',
        currency: code,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(value);
    } catch {
      return `${code ? code + ' ' : ''}${value.toFixed(2)}`;
    }
  }

  function formatNumber(value) {
    if (!finite(value)) return '—';
    return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value);
  }

  function formatAmount(value, unit, currency) {
    if (!finite(value)) return '—';
    if (unit === 'queries') return `${formatNumber(value)} ${value === 1 ? 'query' : 'queries'}`;
    return formatMoney(value, currency);
  }

  function usagePercent(balance) {
    if (!balance || !finite(balance.used) || !finite(balance.total) || balance.total <= 0) return null;
    return Math.round((balance.used / balance.total) * 1000) / 10;
  }

  function stateLabel(card) {
    if (!card || !card.configured) return 'Not configured';
    if (card.state === 'over') return STATE_LABELS.over;
    if (card.state === 'warning') return STATE_LABELS.warning;
    if (card.state === 'normal') return STATE_LABELS.normal;
    if (card.kind === 'spend-only') return 'Spend only';
    return STATE_LABELS.unknown;
  }

  // Totals are deliberately per-currency. Query quotas and manual non-USD
  // amounts are excluded rather than being converted or mislabeled as money.
  function summarizeCards(cards) {
    const totals = {
      USD: { mtd: 0, remaining: 0, mtdCount: 0, remainingCount: 0 },
      INR: { mtd: 0, remaining: 0, mtdCount: 0, remainingCount: 0 },
      nearLimit: 0,
      nearLimitIds: [],
    };
    for (const card of cards || []) {
      if (!card || !card.configured) continue;
      if (card.state === 'warning' || card.state === 'over') {
        totals.nearLimit += 1;
        totals.nearLimitIds.push(card.id);
      }
      const mtd = card.mtd || {};
      const mtdCurrency = String(mtd.unit || card.currency || '').toUpperCase();
      const bucket = totals[mtdCurrency];
      if (bucket && finite(mtd.spend)) {
        bucket.mtd += mtd.spend;
        bucket.mtdCount += 1;
      }
      const balance = card.balance || {};
      const balanceCurrency = String(card.currency || '').toUpperCase();
      const balanceBucket = totals[balanceCurrency];
      if (
        balanceBucket &&
        finite(balance.remaining) &&
        String(balance.unit || '').toLowerCase() === balanceCurrency.toLowerCase()
      ) {
        balanceBucket.remaining += balance.remaining;
        balanceBucket.remainingCount += 1;
      }
    }
    return totals;
  }

  function dateLabel(isoDate) {
    const [year, month, day] = String(isoDate).split('-').map(Number);
    if (!year || !month || !day) return String(isoDate);
    return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-GB', {
      day: '2-digit', month: 'short', timeZone: 'UTC',
    });
  }

  function fullDateLabel(isoDate) {
    const [year, month, day] = String(isoDate).split('-').map(Number);
    if (!year || !month || !day) return String(isoDate);
    return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-GB', {
      day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC',
    });
  }

  function dailyChartModel(daily, metric) {
    const days = (daily && daily.days) || [];
    const labels = days.map((day) => dateLabel(day.date));
    const datasets = [];
    for (const provider of PROVIDERS) {
      const meta = daily && daily.providers && daily.providers[provider.id];
      if (!meta || !meta.available) continue;
      if (metric === 'tokens') {
        // Cost Explorer has spend but no token metrics; never invent tokens.
        if (meta.tokensAvailable === false || provider.id === 'bedrock') continue;
        datasets.push({
          id: provider.id,
          label: provider.label,
          data: days.map((day) => finite(day[provider.id] && day[provider.id].totalTokens) ? day[provider.id].totalTokens : 0),
          backgroundColor: provider.color,
          stack: 'tokens',
          yAxisID: 'tokens',
        });
      } else {
        datasets.push({
          id: provider.id,
          label: provider.label,
          data: days.map((day) => finite(day[provider.id] && day[provider.id].spend) ? day[provider.id].spend : 0),
          backgroundColor: provider.color,
          stack: String(meta.currency || 'USD').toLowerCase(),
          yAxisID: String(meta.currency || 'USD').toLowerCase(),
          currency: meta.currency,
        });
      }
    }
    return { labels, datasets };
  }

  function dailySummaryLines(daily, metric) {
    const lines = [];
    for (const day of (daily && daily.days) || []) {
      const parts = [];
      for (const provider of PROVIDERS) {
        const meta = daily.providers && daily.providers[provider.id];
        if (!meta || !meta.available) continue;
        if (metric === 'tokens') {
          if (meta.tokensAvailable === false || provider.id === 'bedrock') continue;
          parts.push(`${provider.label} ${formatNumber(day[provider.id].totalTokens)} tokens`);
        } else {
          parts.push(`${provider.label} ${formatMoney(day[provider.id].spend, meta.currency)}`);
        }
      }
      lines.push(`${fullDateLabel(day.date)}: ${parts.join(' · ') || 'no spend recorded'}`);
    }
    return lines;
  }

  // --- browser wiring (only when a DOM is present) -------------------------

  function el(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function text(id, value) {
    const node = el(id);
    if (node) node.textContent = value;
  }

  function formatAsOf(iso) {
    if (!iso) return '—';
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed)) return String(iso);
    return new Date(parsed).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  }

  function sourceNote(card) {
    const notes = [];
    if (card.expiresAt) notes.push(`Credits expire ${formatAsOf(card.expiresAt)}`);
    if (card.note) notes.push(card.note);
    return notes.join(' · ');
  }

  function makeProviderCard(card) {
    const article = document.createElement('article');
    article.className = `card provider-card state-${card.state || 'unknown'}${card.configured ? '' : ' is-unconfigured'}`;
    article.setAttribute('aria-labelledby', `provider-${card.id}-name`);

    const head = document.createElement('div');
    head.className = 'provider-head';
    const headingWrap = document.createElement('div');
    const heading = document.createElement('h2');
    heading.id = `provider-${card.id}-name`;
    heading.textContent = card.label;
    const kind = document.createElement('span');
    kind.className = 'provider-kind';
    kind.textContent = (card.kind || 'provider').replace('-', ' ');
    headingWrap.append(heading, kind);
    const badge = document.createElement('span');
    badge.className = `status-badge state-${card.state || 'unknown'}`;
    badge.textContent = stateLabel(card);
    head.append(headingWrap, badge);
    article.append(head);

    if (!card.configured) {
      const empty = document.createElement('p');
      empty.className = 'provider-empty';
      empty.textContent = 'Not configured. Add its credentials in Coolify to enable this card.';
      article.append(empty);
      return article;
    }

    const balance = card.balance || {};
    const mtd = card.mtd || {};
    const ratio = usagePercent(balance);
    const primary = document.createElement('div');
    primary.className = 'provider-primary';
    let primaryValue;
    let primaryLabel;
    if (finite(balance.remaining)) {
      primaryValue = formatAmount(balance.remaining, balance.unit, card.currency);
      primaryLabel = 'remaining';
    } else if (finite(mtd.spend)) {
      primaryValue = formatMoney(mtd.spend, card.currency);
      primaryLabel = 'month-to-date spend';
    } else if (finite(balance.used)) {
      primaryValue = formatAmount(balance.used, balance.unit, card.currency);
      primaryLabel = 'used this month';
    } else {
      primaryValue = '—';
      primaryLabel = 'no balance reported';
    }
    const value = document.createElement('strong');
    value.textContent = primaryValue;
    const label = document.createElement('span');
    label.textContent = primaryLabel;
    primary.append(value, label);
    article.append(primary);

    if (ratio !== null) {
      const usage = document.createElement('div');
      usage.className = 'usage';
      const usageLabels = document.createElement('div');
      usageLabels.className = 'usage-labels';
      const amounts = document.createElement('span');
      amounts.textContent = `${formatAmount(balance.used, balance.unit, card.currency)} used of ${formatAmount(balance.total, balance.unit, card.currency)}`;
      const pct = document.createElement('span');
      pct.textContent = `${ratio}%`;
      usageLabels.append(amounts, pct);
      const bar = document.createElement('div');
      bar.className = 'usage-bar';
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', `${card.label} usage`);
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(Math.min(100, ratio)));
      bar.setAttribute('aria-valuetext', `${ratio}% used, ${stateLabel(card)}`);
      const fill = document.createElement('div');
      fill.className = `usage-fill state-${card.state || 'unknown'}`;
      fill.style.width = `${Math.max(0, Math.min(100, ratio))}%`;
      bar.append(fill);
      usage.append(usageLabels, bar);
      article.append(usage);
    } else {
      const noRatio = document.createElement('p');
      noRatio.className = 'provider-note';
      noRatio.textContent = 'Remaining balance only; usage percentage unavailable.';
      article.append(noRatio);
    }

    const meta = document.createElement('dl');
    meta.className = 'provider-meta';
    const mtdWrap = document.createElement('div');
    const mtdLabel = document.createElement('dt');
    mtdLabel.textContent = 'MTD spend';
    const mtdValue = document.createElement('dd');
    mtdValue.textContent = formatMoney(mtd.spend, card.currency);
    mtdWrap.append(mtdLabel, mtdValue);
    const asOfWrap = document.createElement('div');
    const asOfLabel = document.createElement('dt');
    asOfLabel.textContent = 'As of';
    const asOfValue = document.createElement('dd');
    asOfValue.textContent = formatAsOf(card.asOf);
    asOfWrap.append(asOfLabel, asOfValue);
    meta.append(mtdWrap, asOfWrap);
    article.append(meta);

    const noteText = sourceNote(card);
    if (noteText) {
      const note = document.createElement('p');
      note.className = 'provider-note';
      note.textContent = noteText;
      article.append(note);
    }
    return article;
  }

  function renderProviders(cards) {
    const grid = el('provider-grid');
    if (!grid) return;
    grid.replaceChildren();
    for (const card of cards || []) grid.append(makeProviderCard(card));
  }

  function renderTotals(cards) {
    const totals = summarizeCards(cards);
    text('stat-usd-mtd', formatMoney(totals.USD.mtd, 'USD'));
    text('stat-usd-remaining', formatMoney(totals.USD.remaining, 'USD'));
    text('stat-inr-mtd', formatMoney(totals.INR.mtd, 'INR'));
    text('stat-inr-remaining', formatMoney(totals.INR.remaining, 'INR'));
    text('stat-near-limit', String(totals.nearLimit));
    text('stat-usd-mtd-note', totals.USD.mtdCount ? `${totals.USD.mtdCount} sources` : 'no USD spend reported');
    text('stat-usd-remaining-note', totals.USD.remainingCount ? `${totals.USD.remainingCount} balances · excl. query quotas` : 'no USD balances reported');
    text('stat-inr-mtd-note', totals.INR.mtdCount ? `${totals.INR.mtdCount} sources` : 'no INR spend reported');
    text('stat-inr-remaining-note', totals.INR.remainingCount ? `${totals.INR.remainingCount} balances` : 'no INR balances reported');
    text('stat-near-note', totals.nearLimit ? totals.nearLimitIds.join(', ') : 'none at 80% or above');
  }

  let dailyState = null;
  let metric = 'spend';
  let chart = null;
  let refreshing = false;
  const sourceState = { overview: 'connecting', daily: 'connecting' };

  function renderLive() {
    const node = el('live');
    if (!node) return;
    const statuses = Object.values(sourceState);
    const failed = statuses.filter((s) => s === 'error').length;
    const state = failed === statuses.length ? 'down' : failed ? 'degraded' : 'ok';
    node.className = `live ${state}`;
    const label = failed === statuses.length ? 'offline' : failed ? 'partial' : 'live';
    text('live-text', `${label} · ${new Date().toLocaleTimeString()}`);
  }

  function renderSourceBanner() {
    const banner = el('source-banner');
    if (!banner || !dailyState) return;
    const unavailable = [];
    for (const provider of PROVIDERS) {
      const meta = dailyState.providers && dailyState.providers[provider.id];
      if (!meta || !meta.available) {
        unavailable.push(`${provider.label}: ${(meta && meta.note) || 'daily data unavailable'}`);
      }
    }
    if (!unavailable.length) {
      banner.hidden = true;
      banner.textContent = '';
      return;
    }
    banner.hidden = false;
    banner.textContent = `Daily series unavailable — ${unavailable.join(' · ')}`;
  }

  function chartConfig(model) {
    const spend = metric === 'spend';
    const scales = {
      x: {
        stacked: true,
        grid: { display: false },
        border: { display: false },
        ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 12, padding: 6 },
      },
      tokens: {
        display: !spend,
        position: 'left',
        stacked: true,
        beginAtZero: true,
        border: { display: false },
        grid: { color: 'rgba(255,255,255,.045)' },
        ticks: { maxTicksLimit: 5, callback: (v) => formatNumber(v) },
      },
      usd: {
        display: spend,
        position: 'left',
        stacked: true,
        beginAtZero: true,
        border: { display: false },
        grid: { color: 'rgba(255,255,255,.045)' },
        ticks: { maxTicksLimit: 5, callback: (v) => '$' + v },
      },
      inr: {
        display: spend,
        position: 'right',
        stacked: true,
        beginAtZero: true,
        border: { display: false },
        grid: { drawOnChartArea: false },
        ticks: { maxTicksLimit: 5, callback: (v) => '₹' + v },
      },
    };
    return {
      type: 'bar',
      data: {
        labels: model.labels,
        datasets: model.datasets.map((dataset) => ({
          ...dataset,
          borderWidth: 0,
          borderRadius: 2,
          maxBarThickness: 18,
        })),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { usePointStyle: true, boxWidth: 8, boxHeight: 8 } },
          tooltip: {
            backgroundColor: '#1a1a1d',
            borderColor: 'rgba(255,255,255,.12)',
            borderWidth: 1,
            titleColor: '#f4f4f5',
            bodyColor: '#c9c9cf',
            padding: 10,
            boxWidth: 8,
            boxHeight: 8,
            usePointStyle: true,
            callbacks: {
              title(items) {
                if (!items.length) return '';
                const day = dailyState && dailyState.days[items[0].dataIndex];
                return day ? fullDateLabel(day.date) : '';
              },
              label(item) {
                if (spend) return ` ${item.dataset.label}: ${formatMoney(item.parsed.y, item.dataset.currency)}`;
                return ` ${item.dataset.label}: ${formatNumber(item.parsed.y)} tokens`;
              },
            },
          },
        },
        scales,
      },
    };
  }

  function renderChart() {
    if (!dailyState) return;
    const model = dailyChartModel(dailyState, metric);
    const canvas = el('daily-chart');
    if (canvas && typeof Chart !== 'undefined') {
      if (chart) chart.destroy();
      chart = new Chart(canvas, chartConfig(model));
    }
    const lines = dailySummaryLines(dailyState, metric);
    const summary = el('daily-summary');
    if (summary) {
      summary.replaceChildren();
      for (const line of lines) {
        const item = document.createElement('li');
        item.textContent = line;
        summary.append(item);
      }
    }
    text('chart-month', dailyState.month || '');
    text('chart-mode-note', metric === 'spend'
      ? 'Stacked native-currency spend. USD on the left axis; INR on the right axis.'
      : 'Daily LLM tokens. Bedrock Cost Explorer does not expose a token series.');
    renderSourceBanner();
  }

  async function fetchJson(url) {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
    return response.json();
  }

  async function refresh({ force = false } = {}) {
    if (refreshing) return;
    refreshing = true;
    try {
      const query = force ? '?force=1' : '';
      const [overviewResult, dailyResult] = await Promise.allSettled([
        fetchJson(`/api/autobots/overview${query}`),
        fetchJson(`/api/autobots/daily${query}`),
      ]);
      if (overviewResult.status === 'fulfilled' && Array.isArray(overviewResult.value)) {
        renderProviders(overviewResult.value);
        renderTotals(overviewResult.value);
        sourceState.overview = 'ok';
      } else {
        sourceState.overview = 'error';
      }
      if (dailyResult.status === 'fulfilled' && dailyResult.value && Array.isArray(dailyResult.value.days)) {
        dailyState = dailyResult.value;
        renderChart();
        sourceState.daily = 'ok';
      } else {
        sourceState.daily = 'error';
      }
      if (overviewResult.status === 'rejected' || dailyResult.status === 'rejected') {
        const banner = el('source-banner');
        if (banner) {
          banner.hidden = false;
          banner.textContent = 'Some data could not be refreshed. Showing the last successful response where available.';
        }
      }
      renderLive();
    } finally {
      refreshing = false;
    }
  }

  function setMetric(next) {
    metric = next;
    for (const button of document.querySelectorAll('[data-metric]')) {
      button.setAttribute('aria-pressed', String(button.dataset.metric === next));
      button.classList.toggle('active', button.dataset.metric === next);
    }
    renderChart();
  }

  function init() {
    if (typeof document === 'undefined' || !el('provider-grid')) return;
    if (typeof Chart !== 'undefined') {
      Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
      Chart.defaults.font.size = 11;
      Chart.defaults.color = '#8e8e96';
      Chart.defaults.animation = false;
    }
    for (const button of document.querySelectorAll('[data-metric]')) {
      button.addEventListener('click', () => setMetric(button.dataset.metric));
    }
    const refreshButton = el('refresh-now');
    if (refreshButton) refreshButton.addEventListener('click', () => refresh({ force: true }));
    refresh();
    setInterval(() => refresh(), 60_000);
  }

  return {
    formatMoney,
    formatNumber,
    formatAmount,
    usagePercent,
    stateLabel,
    summarizeCards,
    dailyChartModel,
    dailySummaryLines,
    dateLabel,
    fullDateLabel,
    init,
    refresh,
  };
});