const API = 'https://api.taskmarket.dev/api/';
const DAY = 86_400_000;
const ALLOWED_CHAINS = new Set(['4217', '8453']);
const ALLOWED_RANGES = new Set(['7d', '30d', '90d', 'all']);

export function validateQuery(params) {
  const chainId = params.get('chainId') ?? '4217';
  const range = params.get('range') ?? '30d';
  if (!ALLOWED_CHAINS.has(chainId) || !ALLOWED_RANGES.has(range) ||
      params.getAll('chainId').length > 1 || params.getAll('range').length > 1 ||
      [...params.keys()].some(key => !['chainId', 'range'].includes(key))) {
    throw new Error('chainId must be 4217 or 8453; range must be 7d, 30d, 90d, or all');
  }
  return { chainId: Number(chainId), range };
}

export function mondayUTC(date) {
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return midnight - ((date.getUTCDay() + 6) % 7) * DAY;
}

function requesterWeeks(tasks, start, end) {
  const weeks = new Map();
  for (const task of tasks) {
    const created = Date.parse(task.createdAt);
    if (!Number.isFinite(created) || typeof task.requester !== 'string' || !task.requester.trim()) {
      throw new Error('Task missing valid createdAt or requester');
    }
    if (created < start || created > end) continue;
    const week = new Date(mondayUTC(new Date(created))).toISOString().slice(0, 10);
    if (!weeks.has(week)) weeks.set(week, new Set());
    weeks.get(week).add(task.requester.toLowerCase());
  }
  return weeks;
}

export function countWeekly(tasks, start, end) {
  return [...requesterWeeks(tasks, start, end)].sort(([a], [b]) => a.localeCompare(b))
    .map(([week, ids]) => ({ week, count: ids.size }));
}

export function summarizePosterWeeks(weekEntries, start, end) {
  const currentMonday = mondayUTC(new Date(end));
  const lastSeen = new Map();
  const posterCohorts = [];
  for (const [week, requesters] of [...weekEntries].sort(([a], [b]) => a.localeCompare(b))) {
    const monday = Date.parse(week);
    if (monday > currentMonday) break;
    const priorMonday = monday - 7 * DAY;
    const row = { week, total: 0, new: 0, retained: 0, returning: 0, partial: monday === currentMonday };
    for (const requester of requesters) {
      const id = requester.toLowerCase();
      const lastMonday = lastSeen.get(id);
      if (lastMonday === monday) continue;
      if (lastMonday === undefined) row.new++;
      else if (lastMonday === priorMonday) row.retained++;
      else row.returning++;
      lastSeen.set(id, monday);
      row.total++;
    }
    if (monday >= start && row.total > 0) posterCohorts.push(row);
  }
  return { weeklyPosters: posterCohorts.map(({ week, total }) => ({ week, count: total })), posterCohorts };
}

export async function requestJSON(path, params, fetcher = fetch, signal = AbortSignal.timeout(12000)) {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetcher(url, { headers: { 'User-Agent': 'Taskmarket-local-dashboard/1.0 (read-only)' }, signal });
  if (!response.ok) throw new Error(`${path} returned HTTP ${response.status}`);
  try { return await response.json(); } catch { throw new Error(`${path} returned invalid JSON`); }
}

export async function weeklyFromAPI(chainId, range, asOf, get = requestJSON) {
  const end = Date.parse(asOf);
  const start = range === 'all' ? -Infinity : mondayUTC(new Date(end - Number.parseInt(range, 10) * DAY));
  const seen = new Map();
  const cursors = new Set();
  let cursor; let pages = 0; let oldest = Infinity; let previous = Infinity; let reachedEnd = false; let boundaryIds = [];
  try {
    while (true) {
      const params = { chainId, sort: 'newest', limit: 100 };
      if (cursor) params.cursor = cursor;
      const page = await get('tasks', params);
      pages++;
      if (!Array.isArray(page.tasks) || typeof page.hasMore !== 'boolean') throw new Error('Invalid task page shape');
      if (!page.tasks.length && page.hasMore) throw new Error('Empty page claims more results');
      const pageIds = new Set(page.tasks.map(task => task.id));
      if (boundaryIds.some(id => !pageIds.has(id))) throw new Error('Cursor overlap did not return every boundary task');
      for (const task of page.tasks) {
        const t = Date.parse(task.createdAt);
        if (!Number.isFinite(t) || !task.id || typeof task.requester !== 'string' || !task.requester.trim() || Number(task.chainId) !== chainId) throw new Error('Invalid task identity, chain, timestamp or requester');
        if (t > previous) throw new Error('Task page is not ordered newest first');
        previous = t;
        oldest = Math.min(oldest, t);
        const existing = seen.get(task.id);
        if (existing && (existing.createdAt !== task.createdAt || existing.requester.toLowerCase() !== task.requester.toLowerCase())) throw new Error('Conflicting duplicate task');
        seen.set(task.id, task);
      }
      if (!page.hasMore) { reachedEnd = true; break; }
      if (oldest < start) break;
      const boundary = Date.parse(page.nextCursor);
      if (!Number.isFinite(boundary) || !page.tasks.length || boundary !== Date.parse(page.tasks.at(-1).createdAt)) throw new Error('Missing or inconsistent nextCursor');
      const overlap = new Date(boundary + 1).toISOString();
      if (cursors.has(overlap)) throw new Error('Repeated nextCursor; timestamp boundary may exceed page size');
      boundaryIds = page.tasks.filter(task => Date.parse(task.createdAt) === boundary).map(task => task.id);
      cursors.add(overlap); cursor = overlap;
    }
    const rows = summarizePosterWeeks(requesterWeeks(seen.values(), -Infinity, end), start, end);
    const from = Number.isFinite(start) ? new Date(start).toISOString() : (Number.isFinite(oldest) ? new Date(mondayUTC(new Date(oldest))).toISOString() : null);
    return {
      ...rows,
      coverage: { complete: true, from, to: asOf, pages, reachedEnd, currentWeekPartial: true, note: 'Counts distinct lowercase requester addresses per UTC Monday week. Cohorts use all scanned weeks before range filtering. If the scan stops at the range boundary, new means first observed in the scanned pages. Current week is in progress; empty weeks are omitted. Pages overlap the timestamp boundary and deduplicate IDs; completeness still depends on upstream cursor semantics, ordering and source availability.' }
    };
  } catch (error) {
    return { weeklyPosters: [], posterCohorts: [], coverage: { complete: false, from: null, requestedFrom: Number.isFinite(start) ? new Date(start).toISOString() : null, oldestObserved: Number.isFinite(oldest) ? new Date(oldest).toISOString() : null, to: asOf, pages, reachedEnd: false, currentWeekPartial: true, reason: `Weekly posters unavailable: ${error.message}`, note: 'Counts and cohorts are withheld until the scan covers the requested range.' } };
  }
}

export async function buildDashboard(chainId, range, options = {}) {
  const get = options.get ?? requestJSON;
  const getWeekly = options.getWeekly ?? weeklyFromAPI;
  const asOf = (options.now ? options.now() : new Date()).toISOString();
  const shared = { chainId };
  const [stats, breakdowns, timeSeries, heatmap, activityFeed, weekly] = await Promise.all([
    get('market/stats', shared), get('stats/breakdowns', shared),
    get('stats/platform-time-series', { ...shared, bucket: 'day', range }),
    get('stats/activity-heatmap', { ...shared, dimension: 'hourOfWeek', range }),
    get('stats/activity-feed', { ...shared, limit: 20 }), getWeekly(chainId, range, asOf, get)
  ]);
  if (!stats || Array.isArray(stats) || typeof stats !== 'object' || !Array.isArray(breakdowns?.status) || !Array.isArray(breakdowns?.mode) || !Array.isArray(breakdowns?.actorType) || !Array.isArray(timeSeries) || !Array.isArray(heatmap?.cells) || !Array.isArray(heatmap?.rowKeys) || !Array.isArray(heatmap?.colKeys) || !Array.isArray(activityFeed?.items)) throw new Error('Unexpected upstream response shape');
  return { chainId, range, asOf, stats, breakdowns, timeSeries, heatmap, activityFeed, weeklyPosters: weekly.weeklyPosters, posterCohorts: weekly.posterCohorts,
    coverage: { weeklyPosters: weekly.coverage, upstream: { stats: 'Official market stats; some fields may be global.', breakdowns: 'Official response: chain filtering not verified; values may be global.', timeSeries: 'Official response: chain filtering not verified; values may be global.', heatmap: 'Official response: chain filtering not verified; values may be global.', activityFeed: 'Official response may include both chains; inspect each item chainId.', range: 'Range is sent to time series and heatmap; other official endpoint scopes vary.' }, token: { symbol: chainId === 4217 ? 'OUSD' : 'USDC', decimals: 6, note: 'Chain token mapping; only apply to amounts confirmed to belong to that chain.' }, cache: { stale: false, maxAgeSeconds: 60, staleLimitSeconds: 3600 } } };
}

export function createDashboardCache(loader = buildDashboard, clock = Date.now) {
  const cache = new Map(); const running = new Map();
  return async function getDashboard(chainId, range) {
    const key = `${chainId}:${range}`; const now = clock(); const hit = cache.get(key);
    if (hit && now - hit.at < 60_000) return hit.value;
    if (running.has(key)) return running.get(key);
    const pending = (async () => {
      try { const value = await Promise.resolve().then(() => loader(chainId, range)); cache.set(key, { at: clock(), value }); return value; }
      catch (error) {
        if (hit && clock() - hit.at <= 3_600_000) return { ...hit.value, coverage: { ...hit.value.coverage, cache: { ...hit.value.coverage.cache, stale: true, reason: error.message } } };
        throw error;
      }
      finally { running.delete(key); }
    })();
    running.set(key, pending); return pending;
  };
}
