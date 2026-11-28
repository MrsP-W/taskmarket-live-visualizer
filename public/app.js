const VALID_CHAINS = new Set(['4217', '8453']);
const VALID_RANGES = new Set(['7d', '30d', '90d', 'all']);
const CHAIN_META = {
  4217: { name: 'Tempo', token: 'OUSD' },
  8453: { name: 'Base', token: 'USDC' }
};

const state = {
  chainId: '4217',
  range: '30d',
  tsMode: 'activity',
  feedFilter: 'selected',
  data: null,
  peerData: undefined,
  loading: false,
  error: null,
  requestSeq: 0,
  abortController: null,
  peerAbortController: null
};

const el = {
  statusPill: document.getElementById('status-pill'),
  asOfText: document.getElementById('as-of-text'),
  statusBanner: document.getElementById('status-banner'),
  kpi: document.getElementById('kpi-container'),
  growth: document.getElementById('growth-container'),
  insights: document.getElementById('insights-container'),
  timeseries: document.getElementById('timeseries-container'),
  weekly: document.getElementById('weekly-container'),
  breakdowns: document.getElementById('breakdowns-container'),
  heatmap: document.getElementById('heatmap-container'),
  feed: document.getElementById('feed-container'),
  methods: document.getElementById('methods-container'),
  overviewSub: document.getElementById('overview-sub'),
  timeseriesSub: document.getElementById('timeseries-sub'),
  breakdownsSub: document.getElementById('breakdowns-sub'),
  heatmapSub: document.getElementById('heatmap-sub'),
  shareModal: document.getElementById('share-modal'),
  shareModalImg: document.getElementById('share-modal-img'),
  shareModalSub: document.getElementById('share-modal-sub')
};

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInt(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num.toLocaleString('en-US') : '—';
}

function parseRawBigInt(raw) {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number' && Number.isInteger(raw)) return BigInt(raw);
  if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) return BigInt(raw.trim());
  return null;
}

function formatUnits6(raw, { trimTrailingZeros = false } = {}) {
  const bi = parseRawBigInt(raw);
  if (bi === null) return null;
  const neg = bi < 0n;
  const abs = neg ? -bi : bi;
  const whole = abs / 1_000_000n;
  let frac = (abs % 1_000_000n).toString().padStart(6, '0');
  if (trimTrailingZeros) {
    frac = frac.replace(/0+$/, '');
  }
  const wholeFmt = whole.toLocaleString('en-US');
  return `${neg ? '-' : ''}${wholeFmt}${frac ? '.' + frac : ''}`;
}

function shortenAddress(addr) {
  if (typeof addr !== 'string' || addr.length < 12) return addr || '—';
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function formatUTC(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

function currentUTCMondayISO(asOf) {
  const d = new Date(asOf || Date.now());
  if (Number.isNaN(d.getTime())) return '';
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const monday = midnight - ((d.getUTCDay() + 6) % 7) * 86_400_000;
  return new Date(monday).toISOString().slice(0, 10);
}

function readUrlState() {
  const url = new URL(window.location.href);
  const c = url.searchParams.get('chainId');
  const r = url.searchParams.get('range');
  if (c && VALID_CHAINS.has(c)) state.chainId = c;
  if (r && VALID_RANGES.has(r)) state.range = r;
}

function syncUrl(hash = window.location.hash) {
  const url = new URL(window.location.href);
  url.searchParams.set('chainId', state.chainId);
  url.searchParams.set('range', state.range);
  if (hash) url.hash = hash;
  window.history.replaceState(null, '', url.toString());
}

function syncControls() {
  document.querySelectorAll('[data-chain]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.chain === state.chainId));
  });
  document.querySelectorAll('[data-range]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.range === state.range));
  });
  document.querySelectorAll('[data-ts-mode]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.tsMode === state.tsMode));
  });
  document.querySelectorAll('[data-feed-filter]').forEach(btn => {
    btn.setAttribute('aria-pressed', String(btn.dataset.feedFilter === state.feedFilter));
  });
}

function renderLoading() {
  el.statusPill.className = 'pill is-live';
  el.statusPill.textContent = 'Loading';
  el.statusBanner.hidden = true;
  const skel = '<div class="skeleton" aria-hidden="true"></div>';
  el.kpi.innerHTML = skel;
  el.growth.innerHTML = skel;
  el.insights.innerHTML = skel;
  el.timeseries.innerHTML = skel;
  el.weekly.innerHTML = skel;
  el.breakdowns.innerHTML = skel;
  el.heatmap.innerHTML = skel;
  el.feed.innerHTML = skel;
  el.methods.innerHTML = skel;
}

function renderError(message) {
  el.statusPill.className = 'pill is-error';
  el.statusPill.textContent = 'Unavailable';
  el.asOfText.textContent = 'Data as of: unavailable';
  el.statusBanner.className = 'banner is-error';
  el.statusBanner.hidden = false;
  el.statusBanner.innerHTML = `
    <div class="banner-title">Unable to load dashboard data</div>
    <p class="banner-detail">${esc(message)}. No synthetic fallback values are shown.</p>
  `;
  const box = `<div class="state-box">Upstream data unavailable (${esc(message)}).</div>`;
  el.kpi.innerHTML = box;
  el.growth.innerHTML = box;
  el.insights.innerHTML = box;
  el.timeseries.innerHTML = box;
  el.weekly.innerHTML = box;
  el.breakdowns.innerHTML = box;
  el.heatmap.innerHTML = box;
  el.feed.innerHTML = box;
  el.methods.innerHTML = box;
  ensureBrandFonts();
}

function renderHeaderMeta(data) {
  const stale = Boolean(data.coverage?.cache?.stale);
  el.asOfText.textContent = `Data as of: ${formatUTC(data.asOf)}`;
  if (stale) {
    el.statusPill.className = 'pill is-stale';
    el.statusPill.textContent = 'Stale Cache';
    el.statusBanner.className = 'banner is-stale';
    el.statusBanner.hidden = false;
    el.statusBanner.innerHTML = `
      <div class="banner-title">Showing cached snapshot from ${esc(formatUTC(data.asOf))}</div>
      <p class="banner-detail">Latest upstream refresh failed: ${esc(data.coverage?.cache?.reason || 'unknown error')}.</p>
    `;
  } else {
    el.statusPill.className = 'pill is-live';
    el.statusPill.textContent = 'Cached Live';
    el.statusBanner.hidden = true;
  }

  el.overviewSub.textContent = `Official /api/market/stats — ${data.coverage?.upstream?.stats || 'scope unverified'}`;
  el.timeseriesSub.textContent = `Official /api/stats/platform-time-series — ${data.coverage?.upstream?.timeSeries || 'scope unverified'}`;
  el.breakdownsSub.textContent = `Official /api/stats/breakdowns — ${data.coverage?.upstream?.breakdowns || 'scope unverified'}`;
  el.heatmapSub.textContent = `Official /api/stats/activity-heatmap — ${data.coverage?.upstream?.heatmap || 'scope unverified'}`;
}

function renderKPIs(data) {
  const s = data.stats || {};
  const primary = [
    { label: 'Open Tasks', value: s.openTasks, field: 'stats.openTasks' },
    { label: 'Active Agents (7d)', value: s.activeAgents7d, field: 'stats.activeAgents7d' },
    { label: 'Paid Workers', value: s.paidWorkers, field: 'stats.paidWorkers' },
    { label: 'Registered Workers', value: s.registeredWorkers, field: 'stats.registeredWorkers' }
  ];

  el.kpi.innerHTML = `
    <div class="kpi-grid">
      ${primary
        .map(
          item => `
        <article class="kpi-card">
          <span class="kpi-label">${esc(item.label)}</span>
          <span class="kpi-value">${esc(formatInt(item.value))}</span>
          <span class="kpi-field">${esc(item.field)}</span>
        </article>`
        )
        .join('')}
    </div>
    <div class="kpi-secondary-strip">
      <span>Active Workers (7d) <code class="mono">stats.activeWorkers7d</code>: <strong>${esc(formatInt(s.activeWorkers7d))}</strong></span>
      <span>Active Wallets <code class="mono">stats.activeWallets</code>: <strong>${esc(formatInt(s.activeWallets))}</strong></span>
    </div>
  `;
}

function renderInsights(data) {
  const statusRows = data.breakdowns?.status || [];
  const statusMap = new Map(statusRows.map(r => [r.status, Number(r.count) || 0]));
  const totalTasks = statusRows.reduce((acc, r) => acc + (Number(r.count) || 0), 0);
  const completed = statusMap.get('completed') || 0;
  const expiredCancelled = (statusMap.get('expired') || 0) + (statusMap.get('cancelled') || 0);
  const activePipeline =
    (statusMap.get('open') || 0) +
    (statusMap.get('claimed') || 0) +
    (statusMap.get('pending_approval') || 0) +
    (statusMap.get('worker_selected') || 0);

  const pct = n => (totalTasks > 0 ? ((n / totalTasks) * 100).toFixed(1) + '%' : '—');

  // Period payout-to-reward ratio using BigInt (do not coerce missing values to zero)
  const ts = data.timeSeries || [];
  let sumReward = 0n;
  let sumPaid = 0n;
  let missingBuckets = 0;
  for (const row of ts) {
    const rw = parseRawBigInt(row.rewardVolume);
    const pd = parseRawBigInt(row.paidVolume);
    if (rw === null || pd === null) {
      missingBuckets++;
    } else {
      sumReward += rw;
      sumPaid += pd;
    }
  }

  let ratioStr = '—';
  let ratioDesc = `Across ${ts.length} daily buckets (chain filter unverified on upstream).`;
  if (!ts.length) {
    ratioStr = 'Unavailable';
    ratioDesc = 'No daily buckets returned for this window.';
  } else if (missingBuckets > 0) {
    ratioStr = 'Unavailable';
    ratioDesc = `Missing amount in ${missingBuckets} bucket(s); missing values are not treated as zero.`;
  } else {
    if (sumReward > 0n) {
      const tenths = (sumPaid * 1000n + sumReward / 2n) / sumReward;
      ratioStr = `${(tenths / 10n).toLocaleString('en-US')}.${(tenths % 10n).toString()}%`;
    } else {
      ratioStr = sumPaid === 0n ? '0.0%' : '—';
    }
    const paidFmt = formatUnits6(sumPaid, { trimTrailingZeros: true }) || '0';
    const rewardFmt = formatUnits6(sumReward, { trimTrailingZeros: true }) || '0';
    ratioDesc = `Paid ${paidFmt} vs Reward ${rewardFmt} raw 6-dec units across ${ts.length} daily buckets (chain filter unverified on upstream).`;
  }

  // Weekly poster trend
  const wp = data.weeklyPosters || [];
  const wpComplete = Boolean(data.coverage?.weeklyPosters?.complete);
  const curMonday = currentUTCMondayISO(data.asOf);
  const closedWeeks = wp.filter(w => w.week !== curMonday);
  let posterInsight = 'Unavailable';
  let posterDesc = data.coverage?.weeklyPosters?.reason || 'Weekly poster pagination did not complete.';
  if (wpComplete) {
    if (closedWeeks.length >= 2) {
      const prev = closedWeeks[closedWeeks.length - 2];
      const last = closedWeeks[closedWeeks.length - 1];
      const diff = last.count - prev.count;
      const sign = diff > 0 ? '+' : '';
      posterInsight = `${last.count} (${sign}${diff})`;
      posterDesc = `Latest closed UTC week (${last.week}) vs prior (${prev.week}: ${prev.count}). Current week is partial.`;
    } else if (closedWeeks.length === 1) {
      posterInsight = `${closedWeeks[0].count}`;
      posterDesc = `Single closed UTC week (${closedWeeks[0].week}) in range; current week is partial.`;
    } else {
      posterInsight = wp.length ? `${wp[0].count} (partial)` : '0';
      posterDesc = 'Only partial current week or empty window observed.';
    }
  }

  el.insights.innerHTML = `
    <div class="insight-grid">
      <article class="insight-card">
        <div class="insight-kicker">Task Lifecycle Funnel (n=${esc(formatInt(totalTasks))})</div>
        <div class="insight-metric">${esc(pct(completed))} settled</div>
        <div class="funnel-bar" aria-label="Completed vs Active vs Expired or Cancelled">
          <div style="width:${totalTasks ? (completed / totalTasks) * 100 : 0}%;background:var(--magenta)" title="Completed: ${completed}"></div>
          <div style="width:${totalTasks ? (activePipeline / totalTasks) * 100 : 0}%;background:var(--salmon)" title="Active pipeline: ${activePipeline}"></div>
          <div style="width:${totalTasks ? (expiredCancelled / totalTasks) * 100 : 0}%;background:var(--line)" title="Expired or Cancelled: ${expiredCancelled}"></div>
        </div>
        <p class="insight-desc">
          Completed ${esc(formatInt(completed))} (${esc(pct(completed))}) · Active pipeline ${esc(formatInt(activePipeline))} (${esc(pct(activePipeline))}) · Cancelled/Expired ${esc(formatInt(expiredCancelled))} (${esc(pct(expiredCancelled))}).
        </p>
      </article>

      <article class="insight-card">
        <div class="insight-kicker">Window Payout / Reward Ratio (${esc(data.range)})</div>
        <div class="insight-metric">${esc(ratioStr)}</div>
        <p class="insight-desc">${esc(ratioDesc)}</p>
      </article>

      <article class="insight-card">
        <div class="insight-kicker">Weekly Poster Momentum</div>
        <div class="insight-metric">${esc(posterInsight)}</div>
        <p class="insight-desc">${esc(posterDesc)}</p>
      </article>
    </div>
  `;
}

function renderTimeSeries(data) {
  const rows = data.timeSeries || [];
  if (!rows.length) {
    el.timeseries.innerHTML = '<div class="state-box">No time series buckets returned for this range.</div>';
    return;
  }

  const isVolume = state.tsMode === 'volume';
  const w = 680;
  const h = 230;
  const pad = { top: 16, right: isVolume ? 14 : 46, bottom: 28, left: 46 };
  const innerW = w - pad.left - pad.right;
  const innerH = h - pad.top - pad.bottom;

  const toNumOrNull = v => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const points = rows.map(r => {
    const rwBi = parseRawBigInt(r.rewardVolume);
    const pdBi = parseRawBigInt(r.paidVolume);
    const a = isVolume ? (rwBi === null ? null : Number(rwBi) / 1e6) : toNumOrNull(r.tasksCreated);
    const b = isVolume ? (pdBi === null ? null : Number(pdBi) / 1e6) : toNumOrNull(r.activeAgents);
    return { row: r, a, b };
  });

  const validA = points.map(p => p.a).filter(v => v !== null);
  const validB = points.map(p => p.b).filter(v => v !== null);
  if (!validA.length && !validB.length) {
    el.timeseries.innerHTML = `<div class="state-box">No valid ${isVolume ? 'volume' : 'activity'} values returned for this range.</div>`;
    return;
  }
  const maxA = Math.max(1, ...validA);
  const maxB = Math.max(1, ...validB);
  const maxVal = isVolume ? Math.max(maxA, maxB) : maxA;
  const barStep = innerW / points.length;
  const barW = Math.max(2, Math.min(18, barStep * 0.62));

  const barsSvg = points
    .map((p, idx) => {
      if (p.a === null) return '';
      const x = pad.left + idx * barStep + (barStep - barW) / 2;
      const barH = (p.a / maxVal) * innerH;
      const y = pad.top + innerH - barH;
      return `<rect class="ts-bar" data-idx="${idx}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, barH).toFixed(1)}" rx="2" fill="#D9A097" opacity="0.88" />`;
    })
    .join('');

  const lineSegments = [];
  let currentSeg = [];
  points.forEach((p, idx) => {
    if (p.b === null) {
      if (currentSeg.length) {
        lineSegments.push(currentSeg);
        currentSeg = [];
      }
      return;
    }
    const x = pad.left + idx * barStep + barStep / 2;
    const denom = isVolume ? maxVal : maxB;
    const y = pad.top + innerH - (p.b / denom) * innerH;
    currentSeg.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (currentSeg.length) lineSegments.push(currentSeg);

  const linesSvg = lineSegments
    .map(seg => {
      if (seg.length === 1) {
        const [cx, cy] = seg[0].split(',');
        return `<circle cx="${cx}" cy="${cy}" r="2.8" fill="#E74079" />`;
      }
      return `<polyline fill="none" stroke="#E74079" stroke-width="2.2" points="${seg.join(' ')}" />`;
    })
    .join('');

  const hitAreas = points
    .map((_, idx) => {
      const x = pad.left + idx * barStep;
      return `<rect class="ts-hit" data-idx="${idx}" x="${x.toFixed(1)}" y="${pad.top}" width="${barStep.toFixed(1)}" height="${innerH}" fill="transparent" />`;
    })
    .join('');

  const firstLabel = rows[0]?.bucket || '';
  const midLabel = rows[Math.floor(rows.length / 2)]?.bucket || '';
  const lastLabel = rows[rows.length - 1]?.bucket || '';

  el.timeseries.innerHTML = `
    <div class="chart-wrap">
      <svg class="svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Platform time series chart">
        <line x1="${pad.left}" y1="${pad.top + innerH}" x2="${w - pad.right}" y2="${pad.top + innerH}" stroke="#453E37" />
        <line x1="${pad.left}" y1="${pad.top}" x2="${w - pad.right}" y2="${pad.top}" stroke="#453E37" stroke-dasharray="3 3" />
        <text x="${pad.left - 6}" y="${pad.top + 4}" text-anchor="end" fill="${isVolume ? '#B0A79D' : '#D9A097'}" font-size="10" font-family="Departure Mono, monospace">${esc(Math.round(maxVal).toLocaleString('en-US'))}</text>
        <text x="${pad.left - 6}" y="${pad.top + innerH}" text-anchor="end" fill="${isVolume ? '#B0A79D' : '#D9A097'}" font-size="10" font-family="Departure Mono, monospace">0</text>
        ${isVolume ? '' : `<text x="${w - pad.right + 6}" y="${pad.top + 4}" text-anchor="start" fill="#E74079" font-size="10" font-family="Departure Mono, monospace">${esc(Math.round(maxB).toLocaleString('en-US'))}</text><text x="${w - pad.right + 6}" y="${pad.top + innerH}" text-anchor="start" fill="#E74079" font-size="10" font-family="Departure Mono, monospace">0</text>`}
        ${barsSvg}
        ${linesSvg}
        <text x="${pad.left}" y="${h - 6}" fill="#B0A79D" font-size="10" font-family="Departure Mono, monospace">${esc(firstLabel)}</text>
        <text x="${pad.left + innerW / 2}" y="${h - 6}" text-anchor="middle" fill="#B0A79D" font-size="10" font-family="Departure Mono, monospace">${esc(midLabel)}</text>
        <text x="${w - pad.right}" y="${h - 6}" text-anchor="end" fill="#B0A79D" font-size="10" font-family="Departure Mono, monospace">${esc(lastLabel)}</text>
        ${hitAreas}
      </svg>
    </div>
    <div class="chart-legend">
      <span class="legend-item"><span class="swatch" style="background:#D9A097"></span>${isVolume ? 'Reward Volume (6-dec units)' : 'Tasks Created (bars)'}</span>
      <span class="legend-item"><span class="swatch" style="background:#E74079"></span>${isVolume ? 'Paid Volume (6-dec units)' : 'Active Agents (line)'}</span>
    </div>
    <div id="ts-readout" class="chart-readout">Hover or tap any bucket to inspect exact values.</div>
  `;

  const readout = document.getElementById('ts-readout');
  const showIdx = idx => {
    const r = rows[idx];
    if (!r) return;
    if (isVolume) {
      const rwText = formatUnits6(r.rewardVolume);
      const pdText = formatUnits6(r.paidVolume);
      const rwOut = rwText === null ? 'missing' : `${rwText} (raw ${r.rewardVolume})`;
      const pdOut = pdText === null ? 'missing' : `${pdText} (raw ${r.paidVolume})`;
      readout.textContent = `${r.bucket} · rewardVolume=${rwOut} · paidVolume=${pdOut} · settlements=${r.settlements ?? 'missing'}`;
    } else {
      readout.textContent = `${r.bucket} · tasksCreated=${r.tasksCreated ?? 'missing'} · activeAgents=${r.activeAgents ?? 'missing'} · completedTasks=${r.completedTasks ?? 'missing'} · newAgents=${r.newAgents ?? 'missing'}`;
    }
  };
  el.timeseries.querySelectorAll('.ts-hit').forEach(node => {
    const idx = Number(node.dataset.idx);
    node.addEventListener('mouseenter', () => showIdx(idx));
    node.addEventListener('click', () => showIdx(idx));
  });
}

function renderWeeklyPosters(data) {
  const cov = data.coverage?.weeklyPosters || {};
  if (!cov.complete) {
    el.weekly.innerHTML = `
      <div class="state-box">
        <strong>Weekly poster counts withheld</strong><br />
        ${esc(cov.reason || 'Pagination did not complete cleanly.')} No invented zeroes are shown.
      </div>
    `;
    return;
  }

  const rows = data.weeklyPosters || [];
  if (!rows.length) {
    el.weekly.innerHTML = `
      <div class="state-box">
        0 distinct task posters recorded in this window (${esc(cov.pages)} page(s) checked).
      </div>
    `;
    return;
  }

  const maxCount = Math.max(1, ...rows.map(r => Number(r.count) || 0));
  const curMonday = currentUTCMondayISO(data.asOf);

  el.weekly.innerHTML = `
    <div class="bar-list">
      ${rows
        .map(r => {
          const isPartial = r.week === curMonday && cov.currentWeekPartial;
          const pct = Math.max(4, Math.round(((Number(r.count) || 0) / maxCount) * 100));
          return `
            <div class="bar-row">
              <span class="bar-name mono">${esc(r.week)}${isPartial ? ' *' : ''}</span>
              <div class="bar-track">
                <div class="bar-fill ${isPartial ? 'is-accent' : ''}" style="width:${pct}%"></div>
              </div>
              <span class="bar-count">${esc(formatInt(r.count))}</span>
            </div>
          `;
        })
        .join('')}
    </div>
    <p class="panel-sub" style="margin-top:12px;">
      * Current UTC week in progress (partial). Empty weeks are omitted. Checked ${esc(cov.pages)} page(s) from <code>${esc(formatUTC(cov.from))}</code>.
    </p>
  `;
}

function renderBreakdowns(data) {
  const b = data.breakdowns || {};
  const toCountOrNull = v => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const renderGroup = (title, items, keyName, accentKey) => {
    const list = [...(items || [])].sort((x, y) => {
      const cx = toCountOrNull(x.count);
      const cy = toCountOrNull(y.count);
      if (cx === null && cy === null) return 0;
      if (cx === null) return 1;
      if (cy === null) return -1;
      return cy - cx;
    });
    const validCounts = list.map(i => toCountOrNull(i.count)).filter(v => v !== null);
    const max = Math.max(1, ...validCounts);
    return `
      <div>
        <h3 class="breakdown-group-title">${esc(title)}</h3>
        <div class="bar-list">
          ${list
            .map(item => {
              const label = item[keyName] ?? 'unknown';
              const count = toCountOrNull(item.count);
              const width = count === null || count === 0 ? 0 : Math.max(3, Math.round((count / max) * 100));
              const isAccent = label === accentKey;
              const countText = count === null ? 'missing' : formatInt(count);
              return `
                <div class="bar-row">
                  <span class="bar-name mono">${esc(label)}</span>
                  <div class="bar-track">
                    <div class="bar-fill ${isAccent ? 'is-accent' : ''}" style="width:${width}%"></div>
                  </div>
                  <span class="bar-count">${esc(countText)}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  };

  el.breakdowns.innerHTML = `
    <div class="breakdown-columns">
      ${renderGroup('By Status', b.status, 'status', 'completed')}
      ${renderGroup('By Mode', b.mode, 'mode', 'bounty')}
      ${renderGroup('By Actor Type', b.actorType, 'actorType', 'agent')}
    </div>
  `;
}

function renderHeatmap(data) {
  const hm = data.heatmap || {};
  const rowKeys = hm.rowKeys || [];
  const colKeys = hm.colKeys || [];
  const cells = hm.cells || [];
  const maxCount = Math.max(1, Number(hm.maxCount) || 0);

  if (!rowKeys.length || !colKeys.length) {
    el.heatmap.innerHTML = '<div class="state-box">No heatmap matrix returned.</div>';
    return;
  }

  const map = new Map();
  for (const c of cells) {
    map.set(`${c.row}:${c.col}`, c);
  }

  const colHeaders = colKeys.map(c => `<div class="hm-col-head">${esc(String(c).padStart(2, '0'))}</div>`).join('');
  const rowsHtml = rowKeys
    .map(rk => {
      const cellsHtml = colKeys
        .map(ck => {
          const rawCell = map.get(`${rk}:${ck}`);
          const countVal =
            rawCell && rawCell.count !== null && rawCell.count !== undefined && rawCell.count !== ''
              ? Number(rawCell.count)
              : null;
          const count = countVal !== null && Number.isFinite(countVal) ? countVal : null;
          const volRaw = rawCell && rawCell.volume !== null && rawCell.volume !== undefined && rawCell.volume !== ''
            ? rawCell.volume
            : null;
          const intensity = count === null || count === 0 ? 0 : 0.16 + 0.84 * (count / maxCount);
          const bg = count === null || count === 0 ? '#12100E' : `rgba(231, 64, 121, ${intensity.toFixed(2)})`;
          const countAttr = count === null ? 'missing' : String(count);
          const volAttr = volRaw === null ? 'missing' : String(volRaw);
          return `<button type="button" class="hm-cell" data-row="${esc(rk)}" data-col="${esc(ck)}" data-count="${esc(countAttr)}" data-volume="${esc(volAttr)}" style="background:${bg}" aria-label="Day ${esc(rk)} hour ${esc(ck)} UTC: ${esc(countAttr)} events"></button>`;
        })
        .join('');
      return `<div class="hm-row-head">Day ${esc(rk)}</div>${cellsHtml}`;
    })
    .join('');

  el.heatmap.innerHTML = `
    <div class="heatmap-scroll">
      <div class="heatmap-grid">
        <div class="hm-row-head">UTC</div>
        ${colHeaders}
        ${rowsHtml}
      </div>
    </div>
    <div id="hm-readout" class="chart-readout">
      Max cell count: ${esc(hm.maxCount === null || hm.maxCount === undefined ? '—' : formatInt(hm.maxCount))}. Tap or hover any cell to inspect.
    </div>
  `;

  const readout = document.getElementById('hm-readout');
  el.heatmap.querySelectorAll('.hm-cell').forEach(btn => {
    const show = () => {
      const vol = btn.dataset.volume === 'missing' ? null : formatUnits6(btn.dataset.volume, { trimTrailingZeros: true });
      const volText = vol === null ? 'missing' : `${vol} (raw ${btn.dataset.volume})`;
      readout.textContent = `Day ${btn.dataset.row} · ${String(btn.dataset.col).padStart(2, '0')}:00 UTC · count=${btn.dataset.count} · volume=${volText}`;
    };
    btn.addEventListener('mouseenter', show);
    btn.addEventListener('click', show);
  });
}

function renderFeed(data) {
  const allItems = data.activityFeed?.items || [];
  const selectedId = Number(state.chainId);
  const items =
    state.feedFilter === 'selected'
      ? allItems.filter(item => Number(item.chainId) === selectedId)
      : allItems;

  if (!items.length) {
    el.feed.innerHTML = `
      <div class="state-box">
        No recent activity items matched chain ${esc(selectedId)} in the latest ${esc(allItems.length)} upstream events. Switch to "All Chains" to inspect mixed-chain feed items.
      </div>
    `;
    return;
  }

  el.feed.innerHTML = `
    <div class="feed-list">
      ${items
        .map(item => {
          const cid = Number(item.chainId);
          const meta = CHAIN_META[cid];
          const chainBadge = meta ? `${meta.name} (${cid})` : `Chain ${cid}`;
          const chainClass = cid === 4217 ? 'is-chain-4217' : cid === 8453 ? 'is-chain-8453' : '';
          let amountText = 'No amount';
          if (item.amount !== null && item.amount !== undefined && item.amount !== '') {
            const fmt = formatUnits6(item.amount, { trimTrailingZeros: true });
            const sym = meta ? ` ${meta.token}` : '';
            amountText = fmt !== null ? `${fmt}${sym} (raw ${item.amount})` : String(item.amount);
          }
          const actorTag = item.actorAgentId ? `${item.actorType || 'actor'} #${item.actorAgentId}` : item.actorType || 'actor';
          return `
            <article class="feed-item">
              <div class="feed-top">
                <div class="feed-badges">
                  <span class="badge">${esc(item.type)}</span>
                  <span class="badge ${chainClass}">${esc(chainBadge)}</span>
                  <span class="badge">${esc(actorTag)}</span>
                </div>
                <span class="mono" style="font-size:0.72rem;color:var(--muted)">${esc(formatUTC(item.timestamp))}</span>
              </div>
              <p class="feed-title">${esc(item.taskTitle || item.taskId || 'Untitled task')}</p>
              <div class="feed-meta">
                <span>Actor: ${esc(shortenAddress(item.actor))}</span>
                <span>Amount: ${esc(amountText)}</span>
              </div>
            </article>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderMethods(data) {
  const up = data.coverage?.upstream || {};
  const wp = data.coverage?.weeklyPosters || {};
  const tok = data.coverage?.token || {};
  el.methods.innerHTML = `
    <ul class="methods-list">
      <li><strong>Server cache &amp; cadence:</strong> Responses from <code>/api/dashboard?chainId=${esc(data.chainId)}&amp;range=${esc(data.range)}</code> are fetched server-side, coalesced, and cached for at least ${esc(data.coverage?.cache?.maxAgeSeconds ?? 60)}s (stale fallback up to ${esc(data.coverage?.cache?.staleLimitSeconds ?? 3600)}s).</li>
      <li><strong>Upstream endpoints:</strong> <code>/api/market/stats</code>, <code>/api/stats/breakdowns</code>, <code>/api/stats/platform-time-series</code>, <code>/api/stats/activity-heatmap</code>, <code>/api/stats/activity-feed</code>, and paginated <code>/api/tasks</code>.</li>
      <li><strong>Chain &amp; token scope:</strong> ${esc(tok.note || '')} Selected chain mapping: <code>${esc(data.chainId)} → ${esc(tok.symbol || '')}</code> (${esc(tok.decimals ?? 6)} decimals).</li>
      <li><strong>Upstream caveats:</strong> Breakdowns — ${esc(up.breakdowns || '')} Time series — ${esc(up.timeSeries || '')} Activity feed — ${esc(up.activityFeed || '')}</li>
      <li><strong>Weekly distinct posters:</strong> ${esc(wp.note || '')}</li>
    </ul>
  `;
}

function formatCohortTakeaway(primaryData, peerData) {
  const name = CHAIN_META[Number(primaryData?.chainId)]?.name || `Chain ${primaryData?.chainId}`;
  const cov = primaryData?.coverage?.weeklyPosters || {};
  const cohorts = Array.isArray(primaryData?.posterCohorts) ? primaryData.posterCohorts : null;
  if (!cov.complete || !cohorts) {
    return `${name} cohort decomposition is waiting for complete weekly poster coverage (${cov.reason || 'cohort data unavailable'}).`;
  }
  const closed = cohorts.filter(c => !c.partial);
  if (!closed.length) {
    return `${name} has no closed UTC Monday weeks in the selected range yet; the current week is still in progress.`;
  }
  const latest = closed[closed.length - 1];
  const total = latest.total || 0;
  if (total === 0) {
    return `In the latest closed UTC week (${latest.week}), ${name} recorded 0 distinct posters.`;
  }
  const pct = n => `${Math.round((n / total) * 100)}%`;
  const cohortsRanked = [
    { key: 'new', label: 'first-time posters', count: latest.new },
    { key: 'retained', label: 'retained repeat posters', count: latest.retained },
    { key: 'returning', label: 'returning posters from earlier weeks', count: latest.returning }
  ];
  const topCount = Math.max(...cohortsRanked.map(item => item.count));
  const winners = cohortsRanked.filter(item => item.count === topCount);
  let driver;
  if (winners.length === 1) {
    const w = winners[0];
    driver =
      w.count * 2 > total
        ? `Driven primarily by ${w.label}.`
        : `Largest cohort: ${w.label}.`;
  } else if (winners.length === 2) {
    driver = `Tied largest cohorts: ${winners[0].label} and ${winners[1].label}.`;
  } else {
    driver = 'Evenly split across first-time, retained, and returning posters.';
  }
  let msg = `In the latest closed UTC week (${latest.week}), ${name} had ${formatInt(total)} distinct posters: ${pct(latest.new)} first-time (${formatInt(latest.new)}), ${pct(latest.retained)} retained (${formatInt(latest.retained)}), and ${pct(latest.returning)} returning (${formatInt(latest.returning)}). ${driver}`;

  if (peerData && peerData.coverage?.weeklyPosters?.complete && Array.isArray(peerData.posterCohorts)) {
    const peerName = CHAIN_META[Number(peerData.chainId)]?.name || `Chain ${peerData.chainId}`;
    const peerClosed = peerData.posterCohorts.filter(c => !c.partial);
    const peerLatest = peerClosed[peerClosed.length - 1];
    if (peerLatest && peerLatest.total > 0) {
      msg += ` On ${peerName} (${peerLatest.week}), ${formatInt(peerLatest.total)} posters split into ${formatInt(peerLatest.new)} new / ${formatInt(peerLatest.retained)} retained / ${formatInt(peerLatest.returning)} returning.`;
    }
  }
  return msg;
}

function renderGrowthCard(chainId, payload, alignedWeeks, sharedMaxTotal) {
  const meta = CHAIN_META[chainId] || { name: `Chain ${chainId}`, token: '' };
  if (payload === undefined) {
    return `
      <article class="growth-chain-card">
        <div class="growth-chain-head">
          <h3 class="growth-chain-title">${esc(meta.name)} (${esc(chainId)})</h3>
          <span class="badge">Loading…</span>
        </div>
        <div class="skeleton" style="height:170px" aria-hidden="true"></div>
      </article>
    `;
  }
  if (!payload) {
    return `
      <article class="growth-chain-card">
        <div class="growth-chain-head">
          <h3 class="growth-chain-title">${esc(meta.name)} (${esc(chainId)})</h3>
          <span class="badge">Unavailable</span>
        </div>
        <div class="state-box">Snapshot unavailable for ${esc(meta.name)}; no synthetic values shown.</div>
      </article>
    `;
  }
  const cov = payload.coverage?.weeklyPosters || {};
  const cohorts = payload.posterCohorts;
  if (!cov.complete || !Array.isArray(cohorts)) {
    return `
      <article class="growth-chain-card">
        <div class="growth-chain-head">
          <h3 class="growth-chain-title">${esc(meta.name)} (${esc(chainId)})</h3>
          <span class="badge">Incomplete</span>
        </div>
        <div class="state-box">${esc(cov.reason || 'Weekly poster cohorts unavailable until backfill completes.')}</div>
      </article>
    `;
  }
  if (!cohorts.length && !alignedWeeks.length) {
    return `
      <article class="growth-chain-card">
        <div class="growth-chain-head">
          <h3 class="growth-chain-title">${esc(meta.name)} (${esc(chainId)})</h3>
          <span class="badge">0 weeks</span>
        </div>
        <div class="state-box">0 distinct posters recorded in this window.</div>
      </article>
    `;
  }

  const weeks = alignedWeeks.length ? alignedWeeks : cohorts.map(c => c.week);
  const byWeek = new Map(cohorts.map(c => [c.week, c]));
  const w = 520;
  const h = 188;
  const pad = { top: 14, right: 12, bottom: 26, left: 38 };
  const innerW = w - pad.left - pad.right;
  const innerH = h - pad.top - pad.bottom;
  const maxTotal = Math.max(1, sharedMaxTotal || 0, ...cohorts.map(c => Number(c.total) || 0));
  const step = innerW / weeks.length;
  const barW = Math.max(8, Math.min(34, step * 0.62));

  const barsSvg = weeks
    .map((week, idx) => {
      const c = byWeek.get(week);
      const hitRect = `<rect class="growth-hit" data-chain="${esc(chainId)}" data-week="${esc(week)}" x="${(pad.left + idx * step).toFixed(1)}" y="${pad.top}" width="${step.toFixed(1)}" height="${innerH}" fill="transparent" />`;
      if (!c) return hitRect;
      const x = pad.left + idx * step + (step - barW) / 2;
      const segs = [
        { val: c.retained, color: '#D9A097' },
        { val: c.returning, color: '#7A6F64' },
        { val: c.new, color: '#E74079' }
      ];
      let yCursor = pad.top + innerH;
      const rects = segs
        .map(seg => {
          const v = Number(seg.val) || 0;
          if (v <= 0) return '';
          const segH = (v / maxTotal) * innerH;
          yCursor -= segH;
          return `<rect x="${x.toFixed(1)}" y="${yCursor.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, segH).toFixed(1)}" fill="${seg.color}" />`;
        })
        .join('');
      const totalH = ((Number(c.total) || 0) / maxTotal) * innerH;
      const outline = c.partial
        ? `<rect x="${x.toFixed(1)}" y="${(pad.top + innerH - totalH).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, totalH).toFixed(1)}" fill="none" stroke="#FFF6E8" stroke-dasharray="3 2" stroke-width="1" />`
        : '';
      return `${rects}${outline}${hitRect}`;
    })
    .join('');

  const firstW = weeks[0] + (byWeek.get(weeks[0])?.partial ? '*' : '');
  const lastW = weeks[weeks.length - 1] + (byWeek.get(weeks[weeks.length - 1])?.partial ? '*' : '');

  return `
    <article class="growth-chain-card">
      <div class="growth-chain-head">
        <h3 class="growth-chain-title">${esc(meta.name)} (${esc(chainId)})</h3>
        <span class="badge">${esc(cohorts.length)} week(s) · shared scale</span>
      </div>
      <div class="chart-wrap">
        <svg class="svg-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(meta.name)} weekly poster growth decomposition">
          <line x1="${pad.left}" y1="${pad.top + innerH}" x2="${w - pad.right}" y2="${pad.top + innerH}" stroke="#453E37" />
          <line x1="${pad.left}" y1="${pad.top}" x2="${w - pad.right}" y2="${pad.top}" stroke="#453E37" stroke-dasharray="3 3" />
          <text x="${pad.left - 6}" y="${pad.top + 4}" text-anchor="end" fill="#B0A79D" font-size="10" font-family="Departure Mono, monospace">${esc(maxTotal)}</text>
          <text x="${pad.left - 6}" y="${pad.top + innerH}" text-anchor="end" fill="#B0A79D" font-size="10" font-family="Departure Mono, monospace">0</text>
          ${barsSvg}
          <text x="${pad.left}" y="${h - 6}" fill="#B0A79D" font-size="10" font-family="Departure Mono, monospace">${esc(firstW)}</text>
          <text x="${w - pad.right}" y="${h - 6}" text-anchor="end" fill="#B0A79D" font-size="10" font-family="Departure Mono, monospace">${esc(lastW)}</text>
        </svg>
      </div>
      <div id="growth-readout-${esc(chainId)}" class="chart-readout">Tap or hover a week bar to inspect cohort counts.</div>
    </article>
  `;
}

function renderGrowth(primaryData, peerData) {
  const pId = Number(primaryData.chainId);
  const tempoData = pId === 4217 ? primaryData : peerData;
  const baseData = pId === 8453 ? primaryData : peerData;

  const weekSet = new Set();
  let sharedMaxTotal = 0;
  for (const payload of [tempoData, baseData]) {
    if (payload && payload.coverage?.weeklyPosters?.complete && Array.isArray(payload.posterCohorts)) {
      for (const c of payload.posterCohorts) {
        weekSet.add(c.week);
        sharedMaxTotal = Math.max(sharedMaxTotal, Number(c.total) || 0);
      }
    }
  }
  const alignedWeeks = [...weekSet].sort();

  el.growth.innerHTML = `
    <p class="growth-takeaway">${esc(formatCohortTakeaway(primaryData, peerData))}</p>
    <div class="growth-columns">
      ${renderGrowthCard(4217, tempoData, alignedWeeks, sharedMaxTotal)}
      ${renderGrowthCard(8453, baseData, alignedWeeks, sharedMaxTotal)}
    </div>
    <div class="chart-legend" style="margin-top:12px;">
      <span class="legend-item"><span class="swatch" style="background:#E74079"></span>New (first-time requester)</span>
      <span class="legend-item"><span class="swatch" style="background:#D9A097"></span>Retained (active prior week)</span>
      <span class="legend-item"><span class="swatch" style="background:#7A6F64"></span>Returning (active earlier, skipped prior week)</span>
      <span class="legend-item"><span class="swatch" style="border:1px dashed #FFF6E8;background:transparent"></span>* Current UTC week (partial)</span>
    </div>
  `;

  const byChain = { 4217: tempoData, 8453: baseData };
  el.growth.querySelectorAll('.growth-hit').forEach(node => {
    const cid = Number(node.dataset.chain);
    const week = node.dataset.week;
    const show = () => {
      const payload = byChain[cid];
      const out = document.getElementById(`growth-readout-${cid}`);
      if (!out) return;
      const c = payload?.posterCohorts?.find(row => row.week === week);
      if (!c) {
        out.textContent = `${week} · no posters recorded (empty week omitted)`;
        return;
      }
      out.textContent = `${c.week}${c.partial ? ' (partial)' : ''} · total=${c.total} · new=${c.new} · retained=${c.retained} · returning=${c.returning}`;
    };
    node.addEventListener('mouseenter', show);
    node.addEventListener('click', show);
  });
}

let brandFontsLoaded = false;
function ensureBrandFonts() {
  if (brandFontsLoaded || typeof document === 'undefined' || !document.head) return;
  brandFontsLoaded = true;
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/fonts.css';
  document.head.appendChild(link);
}

function renderAll(data) {
  renderHeaderMeta(data);
  renderKPIs(data);
  renderGrowth(data, state.peerData);
  renderInsights(data);
  renderTimeSeries(data);
  renderWeeklyPosters(data);
  renderBreakdowns(data);
  renderHeatmap(data);
  renderFeed(data);
  renderMethods(data);
  ensureBrandFonts();
}

async function loadPeerChain(seq, primaryData) {
  const peerChain = String(primaryData.chainId) === '4217' ? '8453' : '4217';
  const controller = new AbortController();
  state.peerAbortController = controller;
  try {
    const res = await fetch(
      `/api/dashboard?chainId=${encodeURIComponent(peerChain)}&range=${encodeURIComponent(state.range)}`,
      { signal: controller.signal }
    );
    const body = await res.json().catch(() => null);
    if (seq !== state.requestSeq) return;
    state.peerData = res.ok && body ? body : null;
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== state.requestSeq) return;
    state.peerData = null;
  }
  if (seq === state.requestSeq && state.data) {
    renderGrowth(state.data, state.peerData);
  }
}

async function loadDashboard() {
  const seq = ++state.requestSeq;
  if (state.abortController) {
    state.abortController.abort();
  }
  if (state.peerAbortController) {
    state.peerAbortController.abort();
    state.peerAbortController = null;
  }
  const controller = new AbortController();
  state.abortController = controller;
  state.data = null;
  state.peerData = undefined;
  state.loading = true;
  state.error = null;
  renderLoading();
  try {
    const targetUrl = `/api/dashboard?chainId=${encodeURIComponent(state.chainId)}&range=${encodeURIComponent(state.range)}`;
    let ok;
    let status;
    let body;
    const boot = typeof window !== 'undefined' ? window.__TM_BOOT__ : null;
    if (boot && boot.url === targetUrl) {
      window.__TM_BOOT__ = null;
      ({ ok, status, body } = await boot.promise);
    } else {
      if (boot) window.__TM_BOOT__ = null;
      const res = await fetch(targetUrl, { signal: controller.signal });
      ok = res.ok;
      status = res.status;
      body = await res.json().catch(() => ({}));
    }
    if (seq !== state.requestSeq) return;
    if (!ok) {
      throw new Error(body.detail || body.error || `HTTP ${status}`);
    }
    state.data = body;
    renderAll(body);
    loadPeerChain(seq, body);
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== state.requestSeq) return;
    state.error = err.message || 'Unknown error';
    renderError(state.error);
  } finally {
    if (seq === state.requestSeq) {
      state.loading = false;
      state.abortController = null;
    }
  }
}

async function copyDeepLink(sectionId) {
  const url = new URL(window.location.href);
  url.searchParams.set('chainId', state.chainId);
  url.searchParams.set('range', state.range);
  if (sectionId) url.hash = `view-${sectionId}`;
  try {
    await navigator.clipboard.writeText(url.toString());
    return true;
  } catch {
    return false;
  }
}

function wireEvents() {
  document.querySelectorAll('[data-chain]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.chain === state.chainId) return;
      state.chainId = btn.dataset.chain;
      syncControls();
      syncUrl();
      loadDashboard();
    });
  });

  document.querySelectorAll('[data-range]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.range === state.range) return;
      state.range = btn.dataset.range;
      syncControls();
      syncUrl();
      loadDashboard();
    });
  });

  const hasCurrentData = () =>
    Boolean(
      state.data &&
        !state.loading &&
        !state.error &&
        String(state.data.chainId) === state.chainId &&
        state.data.range === state.range
    );

  document.querySelectorAll('[data-ts-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.tsMode = btn.dataset.tsMode;
      syncControls();
      if (hasCurrentData()) renderTimeSeries(state.data);
    });
  });

  document.querySelectorAll('[data-feed-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.feedFilter = btn.dataset.feedFilter;
      syncControls();
      if (hasCurrentData()) renderFeed(state.data);
    });
  });

  document.getElementById('refresh-btn').addEventListener('click', loadDashboard);

  document.getElementById('copy-view-btn').addEventListener('click', async e => {
    const btn = e.currentTarget;
    const ok = await copyDeepLink('');
    btn.textContent = ok ? 'Copied link' : 'Copy failed';
    setTimeout(() => {
      btn.textContent = 'Copy deep link';
    }, 1500);
  });

  document.querySelectorAll('.copy-link-btn[data-section]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const ok = await copyDeepLink(btn.dataset.section);
      btn.textContent = ok ? 'Copied' : 'Err';
      setTimeout(() => {
        btn.textContent = 'Link';
      }, 1500);
    });
  });

  const openShare = document.getElementById('open-share-btn');
  const openGrowthShare = document.getElementById('open-growth-share-btn');
  const closeShare = document.getElementById('close-share-btn');
  const showShareModal = (imgSrc, subHtml) => {
    el.shareModalImg.src = imgSrc;
    el.shareModalSub.innerHTML = subHtml;
    el.shareModal.hidden = false;
  };
  openShare.addEventListener('click', () => {
    showShareModal('/share-og.png', 'Configured via <code>og:image</code> and <code>twitter:image</code> at <code>/share-og.png</code>.');
  });
  openGrowthShare.addEventListener('click', () => {
    showShareModal('/share-growth.png', 'Poster Growth Decomposition share card (<code>/share-growth.png</code>).');
  });
  closeShare.addEventListener('click', () => {
    el.shareModal.hidden = true;
  });
  el.shareModal.addEventListener('click', e => {
    if (e.target === el.shareModal) el.shareModal.hidden = true;
  });
}

readUrlState();
syncControls();
syncUrl();
wireEvents();
loadDashboard();
