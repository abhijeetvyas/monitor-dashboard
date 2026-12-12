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
  const INR_PER_USD = 90;
  const GROUPS = [
    { id: 'inference', label: 'Inference', providerIds: ['llmapi', 'bedrock', 'sarvam'] },
    { id: 'web-search', label: 'Web search', providerIds: ['exa', 'linkup', 'brave', 'tinyfish'] },
  ];
  const TOKEN_SEGMENT_COLORS = {
    input: '#e4e4e7',
    cached: '#8e8e96',
    output: '#52525b',
  };
  const TOKEN_SEGMENT_LABELS = { input: 'input', cached: 'cached input', output: 'output' };
  const STATE_LABELS = {
    warning: 'Warning · 80%+ used',
    over: 'Limit reached',
    normal: 'Within limits',
    unknown: 'Status unknown',
  };

  function finite(value) {
    return typeof value === 'number' && Number.isFinite(value);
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

  // Totals stay native per currency, with one deliberate T8 exception: Sarvam
  // MTD is also shown in USD at the user-confirmed fixed ₹90/$ assumption.
  // Remaining balances are NEVER converted. Query quotas are excluded.
  function summarizeCards(cards) {
    const totals = {
      USD: { mtd: 0, remaining: 0, mtdCount: 0, remainingCount: 0 },
      INR: { mtd: 0, remaining: 0, mtdCount: 0, remainingCount: 0 },
      nearLimit: 0,
      nearLimitIds: [],
      inrPerUsd: INR_PER_USD,
      sarvamMtdInr: 0,
      sarvamMtdUsd: 0,
      sarvamConverted: false,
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
      if (card.id === 'sarvam' && mtdCurrency === 'INR' && finite(mtd.spend)) {
        const usd = mtd.spend / INR_PER_USD;
        totals.sarvamMtdInr += mtd.spend;
        totals.sarvamMtdUsd += usd;
        totals.sarvamConverted = true;
        totals.USD.mtd += usd;
        totals.USD.mtdCount += 1;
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

  function groupSubtotal(groupId, cards) {
    if (groupId === 'other') {
      return { currency: 'USD', amount: null, count: 0, sarvamConverted: false, inrPerUsd: INR_PER_USD };
    }
    const eligible = groupId === 'inference'
      ? cards.filter((card) => card.id === 'llmapi' || card.id === 'bedrock' || card.id === 'sarvam')
      : cards.filter((card) => card.id === 'exa' || card.id === 'linkup' || card.id === 'tinyfish');
    let amount = 0;
    let count = 0;
    let sarvamConverted = false;
    for (const card of eligible) {
      if (!card.configured) continue;
      const spend = card.mtd && card.mtd.spend;
      if (!finite(spend)) continue;
      const currency = String(card.mtd.unit || card.currency || '').toUpperCase();
      if (currency === 'USD') {
        amount += spend;
        count += 1;
      } else if (groupId === 'inference' && card.id === 'sarvam' && currency === 'INR') {
        amount += spend / INR_PER_USD;
        count += 1;
        sarvamConverted = true;
      }
    }
    return {
      currency: 'USD',
      amount: count ? amount : null,
      count,
      sarvamConverted,
      inrPerUsd: INR_PER_USD,
    };
  }

  function groupProviders(cards) {
    const byId = new Map((cards || []).map((card) => [card.id, card]));
    const groups = GROUPS.map((group) => {
      const members = group.providerIds.map((id) => byId.get(id)).filter(Boolean);
      return { ...group, cards: members, subtotal: groupSubtotal(group.id, members) };
    });
    const known = new Set(GROUPS.flatMap((group) => group.providerIds));
    const otherCards = (cards || []).filter((card) => card && !known.has(card.id));
    if (otherCards.length) {
      groups.push({
        id: 'other',
        label: 'Other',
        providerIds: [],
        cards: otherCards,
        subtotal: groupSubtotal('other', otherCards),
      });
    }
    return groups;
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

  function tokenValue(point, names) {
    if (!point) return null;
    for (const name of names) {
      if (finite(point[name])) return point[name];
    }
    return null;
  }

  // Progressive token split: all three components must be real numbers. The
  // prompt/completion aliases keep the T6 fixture/backend contract compatible.
  function tokenBreakdown(point) {
    const input = tokenValue(point, ['inputTokens', 'promptTokens']);
    const cached = tokenValue(point, ['cachedTokens', 'cacheReadInputTokens']);
    const output = tokenValue(point, ['outputTokens', 'completionTokens']);
    const total = tokenValue(point, ['totalTokens']);
    if (finite(input) && finite(cached) && finite(output)) {
      return { available: true, input, cached, output };
    }
    return { available: false, total: finite(total) ? total : null };
  }

  function hasTokenActivity(days, providerId) {
    return days.some((day) => {
      const point = day && day[providerId];
      if (!point) return false;
      if (finite(point.totalTokens) && point.totalTokens > 0) return true;
      const split = tokenBreakdown(point);
      return split.available && (split.input > 0 || split.cached > 0 || split.output > 0);
    });
  }

  function hasTokenBreakdown(days, providerId) {
    return days.some((day) => tokenBreakdown(day && day[providerId]).available);
  }

  function compactNumber(value) {
    if (!finite(value)) return '—';
    const abs = Math.abs(value);
    if (abs >= 1e9) return `${Number((value / 1e9).toFixed(1))}B`;
    if (abs >= 1e6) return `${Number((value / 1e6).toFixed(1))}M`;
    if (abs >= 1e3) return `${Number((value / 1e3).toFixed(1))}K`;
    return formatNumber(value);
  }

  function colorWithAlpha(hex, alpha) {
    const normalized = String(hex || '#888888').replace('#', '');
    const full = normalized.length === 3
      ? normalized.split('').map((char) => char + char).join('')
      : normalized.padStart(6, '0').slice(0, 6);
    const value = Number.parseInt(full, 16);
    if (!Number.isFinite(value)) return `rgba(136,136,136,${alpha})`;
    return `rgba(${(value >> 16) & 255},${(value >> 8) & 255},${value & 255},${alpha})`;
  }

  function applySegmentHighlight(datasets, segment) {
    return (datasets || []).map((dataset) => {
      const base = dataset.baseColor || dataset.backgroundColor;
      if (!segment) return { ...dataset, baseColor: base, backgroundColor: base };
      if (dataset.segment !== segment) {
        return { ...dataset, baseColor: base, backgroundColor: colorWithAlpha(base, 0.2) };
      }
      return { ...dataset, baseColor: base, backgroundColor: base };
    });
  }

  function dailyChartModel(daily, metric, selectedProviderIds) {
    const days = (daily && daily.days) || [];
    const labels = days.map((day) => dateLabel(day.date));
    const selected = selectedProviderIds === undefined ? null : new Set(selectedProviderIds);
    const datasets = [];
    for (const provider of PROVIDERS) {
      const meta = daily && daily.providers && daily.providers[provider.id];
      if (!meta || !meta.available) continue;
      if (selected && !selected.has(provider.id)) continue;
      if (metric === 'tokens') {
        // Cost Explorer has spend but no token metrics; never invent tokens.
        if (meta.tokensAvailable === false || provider.id === 'bedrock') continue;
        if (hasTokenBreakdown(days, provider.id)) {
          const splits = days.map((day) => tokenBreakdown(day[provider.id]));
          const hasTotalFallback = splits.some((split) => (
            !split.available && finite(split.total) && split.total > 0
          ));
          for (const segment of ['input', 'cached', 'output']) {
            const color = TOKEN_SEGMENT_COLORS[segment];
            datasets.push({
              id: `${provider.id}:${segment}`,
              providerId: provider.id,
              segment,
              label: `${provider.label} · ${TOKEN_SEGMENT_LABELS[segment]}`,
              data: splits.map((split) => (split.available ? split[segment] : 0)),
              backgroundColor: color,
              baseColor: color,
              stack: `tokens-${provider.id}`,
              yAxisID: 'tokens',
            });
          }
          // A provider/day with an active total but no complete split gets a
          // total-only slice in the same stack; other days keep their real split.
          if (hasTotalFallback) {
            datasets.push({
              id: `${provider.id}:total`,
              providerId: provider.id,
              segment: 'total',
              label: `${provider.label} · total (split unavailable)`,
              data: splits.map((split) => (
                !split.available && finite(split.total) && split.total > 0 ? split.total : 0
              )),
              backgroundColor: provider.color,
              baseColor: provider.color,
              stack: `tokens-${provider.id}`,
              yAxisID: 'tokens',
            });
          }
        } else {
          datasets.push({
            id: provider.id,
            providerId: provider.id,
            segment: 'total',
            label: provider.label,
            data: days.map((day) => (
              finite(day[provider.id] && day[provider.id].totalTokens)
                ? day[provider.id].totalTokens
                : 0
            )),
            backgroundColor: provider.color,
            baseColor: provider.color,
            stack: `tokens-${provider.id}`,
            yAxisID: 'tokens',
          });
        }
      } else {
        datasets.push({
          id: provider.id,
          providerId: provider.id,
          label: provider.label,
          data: days.map((day) => finite(day[provider.id] && day[provider.id].spend) ? day[provider.id].spend : 0),
          backgroundColor: provider.color,
          baseColor: provider.color,
          stack: String(meta.currency || 'USD').toLowerCase(),
          yAxisID: String(meta.currency || 'USD').toLowerCase(),
          currency: meta.currency,
        });
      }
    }
    return { labels, datasets };
  }

  function dailySummaryLines(daily, metric, selectedProviderIds) {
    const lines = [];
    const selected = selectedProviderIds === undefined ? null : new Set(selectedProviderIds);
    const days = (daily && daily.days) || [];
    const splitProviders = new Set();
    if (metric === 'tokens') {
      for (const provider of PROVIDERS) {
        const meta = daily && daily.providers && daily.providers[provider.id];
        if (!meta || !meta.available || meta.tokensAvailable === false || provider.id === 'bedrock') continue;
        if (hasTokenBreakdown(days, provider.id)) splitProviders.add(provider.id);
      }
    }
    for (const day of days) {
      const parts = [];
      for (const provider of PROVIDERS) {
        const meta = daily.providers && daily.providers[provider.id];
        if (!meta || !meta.available) continue;
        if (selected && !selected.has(provider.id)) continue;
        if (metric === 'tokens') {
          if (meta.tokensAvailable === false || provider.id === 'bedrock') continue;
          const split = tokenBreakdown(day[provider.id]);
          if (splitProviders.has(provider.id) && split.available) {
            parts.push(`${provider.label} ${compactNumber(split.input)} in · ${compactNumber(split.cached)} cached · ${compactNumber(split.output)} out`);
          } else if (splitProviders.has(provider.id) && split.total === 0) {
            // The chart renders this zero-activity day as zero in each segment.
            parts.push(`${provider.label} 0 in · 0 cached · 0 out`);
          } else {
            parts.push(`${provider.label} ${compactNumber(split.total)} tokens`);
          }
        } else {
          parts.push(`${provider.label} ${formatMoney(day[provider.id].spend, meta.currency)}`);
        }
      }
      lines.push(`${fullDateLabel(day.date)}: ${parts.join(' · ') || (metric === 'tokens' ? 'no token activity' : 'no spend recorded')}`);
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
    article.dataset.providerId = card.id;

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
    const remaining = finite(balance.remaining) ? formatAmount(balance.remaining, balance.unit, card.currency) : null;
    const remainingRatio = finite(balance.remaining) && finite(balance.total) && balance.total > 0
      ? Math.max(0, Math.round((balance.remaining / balance.total) * 1000) / 10)
      : null;
    const primary = document.createElement('div');
    primary.className = 'provider-primary';
    let primaryValue;
    let primaryLabel;
    if (remaining !== null) {
      primaryValue = remaining;
      primaryLabel = remainingRatio === null ? 'remaining' : `${remainingRatio}% left`;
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
    if (remainingRatio !== null) label.className = `state-${card.state || 'unknown'}`;
    primary.append(value, label);
    article.append(primary);

    if (ratio === null) {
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
    meta.append(mtdWrap);
    article.append(meta);

    const noteText = sourceNote(card);
    if (card.id === 'sarvam') {
      const fxNote = document.createElement('p');
      fxNote.className = 'provider-note';
      fxNote.textContent = 'MTD stays ₹ here; USD roll-ups assumed @ ₹90/$.';
      article.append(fxNote);
    }
    if (noteText) {
      const note = document.createElement('p');
      note.className = 'provider-note';
      note.textContent = noteText;
      article.append(note);
    }
    return article;
  }

  function renderGroupSubtotal(subtotal, groupId) {
    const node = document.createElement('p');
    node.className = 'group-subtotal';
    if (groupId === 'other' || subtotal.amount === null) {
      node.textContent = 'MTD subtotal unavailable';
      return node;
    }
    const parts = [`${formatMoney(subtotal.amount, 'USD')} MTD`];
    if (subtotal.sarvamConverted) {
      parts.push(`Sarvam assumed @ ₹${subtotal.inrPerUsd}/$`);
    }
    if (groupId === 'web-search') parts.push('Brave query quota excluded');
    node.textContent = parts.join(' · ');
    return node;
  }

  function renderProviders(cards) {
    const grid = el('provider-grid');
    if (!grid) return;
    grid.replaceChildren();
    for (const group of groupProviders(cards)) {
      const section = document.createElement('section');
      section.className = `provider-group${group.id === 'other' ? ' provider-group-other' : ''}`;
      section.dataset.groupId = group.id;
      section.setAttribute('aria-labelledby', `provider-group-${group.id}-heading`);

      const head = document.createElement('div');
      head.className = 'provider-group-head';
      const heading = document.createElement('h3');
      heading.id = `provider-group-${group.id}-heading`;
      heading.textContent = group.label;
      head.append(heading, renderGroupSubtotal(group.subtotal, group.id));
      section.append(head);

      const cardsGrid = document.createElement('div');
      cardsGrid.className = 'provider-grid';
      for (const card of group.cards) cardsGrid.append(makeProviderCard(card));
      section.append(cardsGrid);
      grid.append(section);
    }
  }

  function renderTotals(cards) {
    const totals = summarizeCards(cards);
    text('stat-usd-mtd', formatMoney(totals.USD.mtd, 'USD'));
    text('stat-inr-mtd', formatMoney(totals.INR.mtd, 'INR'));
    text('stat-inr-remaining', formatMoney(totals.INR.remaining, 'INR'));
    const usdNote = totals.USD.mtdCount ? `${totals.USD.mtdCount} sources` : 'no USD spend reported';
    text(
      'stat-usd-mtd-note',
      totals.sarvamConverted ? `${usdNote} · incl. Sarvam assumed @ ₹90/$` : usdNote,
    );
    text('stat-inr-mtd-note', totals.INR.mtdCount ? `${totals.INR.mtdCount} sources` : 'no INR spend reported');
    text('stat-inr-remaining-note', totals.INR.remainingCount ? `${totals.INR.remainingCount} balances` : 'no INR balances reported');
  }

  let dailyState = null;
  let metric = 'spend';
  let chart = null;
  let refreshing = false;
  let providerFilterKey = '';
  let hoverSegment = null;
  const deselectedProviders = new Set();
  const sourceState = { overview: 'connecting', daily: 'connecting' };

  function currentFilterProviderIds() {
    if (!dailyState) return [];
    return PROVIDERS.filter((provider) => {
      const meta = dailyState.providers && dailyState.providers[provider.id];
      if (!meta || !meta.available) return false;
      if (metric === 'tokens') {
        if (meta.tokensAvailable === false || provider.id === 'bedrock') return false;
        return hasTokenActivity(dailyState.days || [], provider.id);
      }
      return true;
    }).map((provider) => provider.id);
  }

  function selectedProviderIds() {
    const available = currentFilterProviderIds();
    return available.filter((id) => !deselectedProviders.has(id));
  }

  function reconcileProviderFilter() {
    const available = currentFilterProviderIds();
    const key = `${metric}:${available.join(',')}`;
    const keyChanged = key !== providerFilterKey;
    providerFilterKey = key;
    return { available, keyChanged };
  }

  function setProviderSelected(id, selected) {
    if (selected) deselectedProviders.delete(id);
    else deselectedProviders.add(id);
    renderProviderFilter();
    renderChart();
  }

  function renderProviderFilter() {
    const container = el('provider-filter-options');
    if (!container) return;
    const { available, keyChanged } = reconcileProviderFilter();
    const existingInputs = [...container.querySelectorAll('input[data-provider-filter]')];
    if (!keyChanged && existingInputs.length === available.length) {
      for (const input of existingInputs) input.checked = !deselectedProviders.has(input.value);
      const all = el('provider-filter-all');
      const none = el('provider-filter-none');
      if (all) all.disabled = available.length === 0;
      if (none) none.disabled = available.length === 0;
      return;
    }
    container.replaceChildren();
    const all = document.createElement('button');
    all.className = 'ghost-button';
    all.id = 'provider-filter-all';
    all.type = 'button';
    all.textContent = 'All';
    all.disabled = available.length === 0;
    all.addEventListener('click', () => {
      deselectedProviders.clear();
      renderProviderFilter();
      renderChart();
    });
    const none = document.createElement('button');
    none.className = 'ghost-button';
    none.id = 'provider-filter-none';
    none.type = 'button';
    none.textContent = 'None';
    none.disabled = available.length === 0;
    none.addEventListener('click', () => {
      for (const id of available) deselectedProviders.add(id);
      renderProviderFilter();
      renderChart();
    });
    container.append(all, none);
    for (const id of available) {
      const provider = PROVIDERS.find((entry) => entry.id === id);
      const label = document.createElement('label');
      label.className = 'provider-filter-option';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = id;
      input.dataset.providerFilter = id;
      input.checked = !deselectedProviders.has(id);
      input.addEventListener('change', () => setProviderSelected(id, input.checked));
      const dot = document.createElement('span');
      dot.className = 'provider-filter-dot';
      dot.style.backgroundColor = provider.color;
      dot.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.textContent = provider.label;
      label.append(input, dot, name);
      container.append(label);
    }
    if (!available.length) {
      const empty = document.createElement('span');
      empty.className = 'loading-note';
      empty.textContent = metric === 'tokens' ? 'No token series available.' : 'No daily series available.';
      container.append(empty);
    }
  }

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
    const segmentColor = (dataset) => {
      const base = dataset.baseColor || dataset.backgroundColor || '#8e8e96';
      return (context) => {
        if (spend) return base;
        const active = hoverSegment;
        if (!active || (context.dataset && context.dataset.segment === active)) return base;
        return colorWithAlpha(base, 0.2);
      };
    };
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
          backgroundColor: segmentColor(dataset),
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
          legend: {
            labels: {
              usePointStyle: true,
              boxWidth: 8,
              boxHeight: 8,
              ...(spend ? {} : {
                generateLabels(activeChart) {
                  const seen = new Set();
                  const items = [];
                  activeChart.data.datasets.forEach((dataset, datasetIndex) => {
                    if (seen.has(dataset.segment)) return;
                    seen.add(dataset.segment);
                    items.push({
                      text: dataset.segment === 'total'
                        ? 'Total tokens (split unavailable)'
                        : TOKEN_SEGMENT_LABELS[dataset.segment],
                      fillStyle: dataset.baseColor || dataset.backgroundColor,
                      strokeStyle: 'transparent',
                      lineWidth: 0,
                      hidden: !activeChart.isDatasetVisible(datasetIndex),
                      datasetIndex,
                      segment: dataset.segment,
                      pointStyle: 'rect',
                    });
                  });
                  return items;
                },
              }),
            },
            onClick(_event, legendItem, legend) {
              if (spend) {
                const index = legendItem.datasetIndex;
                legend.chart.setDatasetVisibility(index, !legend.chart.isDatasetVisible(index));
                legend.chart.update();
                return;
              }
              const segment = legend.chart.data.datasets[legendItem.datasetIndex]?.segment;
              const indices = legend.chart.data.datasets
                .map((dataset, index) => (dataset.segment === segment ? index : -1))
                .filter((index) => index >= 0);
              const show = !indices.some((index) => legend.chart.isDatasetVisible(index));
              for (const index of indices) legend.chart.setDatasetVisibility(index, show);
              legend.chart.update();
            },
          },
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
            filter(item) {
              return spend || Math.abs(item.parsed.y) > 0;
            },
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
        onHover(event, _active, activeChart) {
          if (spend) return;
          const elements = activeChart.getElementsAtEventForMode(
            event,
            'nearest',
            { intersect: true },
            false,
          );
          const dataset = elements.length
            ? activeChart.data.datasets[elements[0].datasetIndex]
            : null;
          setHoverSegment(dataset && dataset.segment ? dataset.segment : null);
        },
        scales,
      },
    };
  }

  function setHoverSegment(segment) {
    if (!chart || hoverSegment === segment) return;
    hoverSegment = segment;
    // Chart.js clones dataset objects on update; re-render through a color
    // callback so both highlight and reset always use the live hover state.
    chart.update();
  }

  function renderChart() {
    if (!dailyState) return;
    const selected = selectedProviderIds();
    hoverSegment = null;
    const model = dailyChartModel(dailyState, metric, selected);
    const canvas = el('daily-chart');
    if (canvas && typeof Chart !== 'undefined') {
      if (chart) chart.destroy();
      chart = new Chart(canvas, chartConfig(model));
      canvas.onmouseleave = () => setHoverSegment(null);
    } else {
      chart = null;
    }
    const lines = dailySummaryLines(dailyState, metric, selected);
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
    renderProviderFilter();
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
    groupProviders,
    tokenBreakdown,
    hasTokenActivity,
    applySegmentHighlight,
    dailyChartModel,
    dailySummaryLines,
    dateLabel,
    fullDateLabel,
    init,
    refresh,
  };
});