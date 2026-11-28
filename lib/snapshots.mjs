import { buildDashboard, mondayUTC, requestJSON, validateQuery } from '../data.mjs';
import { advanceWeekly, emptyState, weeklyResult } from './weekly-state.mjs';

const CHAINS = [4217, 8453];
const RANGES = ['7d', '30d', '90d', 'all'];
const READ = { type: 'json', consistency: 'strong' };
const snapshotKey = (chain, range) => `snapshot:${chain}:${range}`;
const errorText = cause => cause instanceof Error ? cause.message : String(cause);
class VersionConflict extends Error {}
const withStale = (snapshot, reason) => ({ ...snapshot, coverage: { ...snapshot.coverage,
  cache: { ...snapshot.coverage.cache, stale: true, reason } } });

function usableSnapshot(value, chainId, range, now) {
  const object = item => item !== null && typeof item === 'object' && !Array.isArray(item);
  if (value?.chainId !== chainId || value.range !== range || typeof value.asOf !== 'string' ||
      !Number.isFinite(Date.parse(value.asOf)) || Date.parse(value.asOf) > now || !object(value.stats)) return false;
  const { breakdowns, timeSeries, heatmap, activityFeed, weeklyPosters, posterCohorts, coverage } = value;
  if (![breakdowns?.status, breakdowns?.mode, breakdowns?.actorType, timeSeries, heatmap?.rowKeys,
    heatmap?.colKeys, heatmap?.cells, activityFeed?.items, weeklyPosters].every(Array.isArray) ||
    !object(coverage?.upstream) || !object(coverage.token) || typeof coverage.cache?.stale !== 'boolean') return false;
  const weekly = coverage.weeklyPosters;
  if (typeof weekly?.complete !== 'boolean' || weekly.to !== value.asOf) return false;
  if (!weekly.complete && (weeklyPosters.length || typeof weekly.reason !== 'string' || !weekly.reason)) return false;
  if (!weeklyPosters.every(row => typeof row?.week === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.week) &&
    Number.isSafeInteger(row.count) && row.count > 0)) return false;
  // Snapshots written before cohorts were added only know weekly totals.
  if (posterCohorts === undefined) return true;
  const currentMonday = mondayUTC(new Date(value.asOf));
  return Array.isArray(posterCohorts) && posterCohorts.length === weeklyPosters.length &&
    posterCohorts.every((row, index) => {
      const posters = weeklyPosters[index];
      if (!object(row) || Object.keys(row).length !== 6 || row.week !== posters.week || row.total !== posters.count) return false;
      const monday = Date.parse(row.week);
      return new Date(monday).getUTCDay() === 1 && monday <= currentMonday &&
        (!index || posterCohorts[index - 1].week < row.week) && row.partial === (monday === currentMonday) &&
        [row.new, row.retained, row.returning].every(count => Number.isSafeInteger(count) && count >= 0) &&
        row.new + row.retained + row.returning === row.total;
    });
}

function before(deadline, clock, operation) {
  const remaining = deadline - clock();
  if (remaining <= 0) return Promise.reject(Error('Refresh time budget exhausted'));
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Error('Refresh time budget exhausted'));
    }, remaining);
  });
  return Promise.race([Promise.resolve().then(() => operation(controller.signal)), expired])
    .then(value => {
      if (clock() >= deadline) throw Error('Refresh time budget exhausted');
      return value;
    }).finally(() => clearTimeout(timer));
}

function checkAttempt(record, asOf) {
  if (Date.parse(record?.metadata?.attemptedAt) > Date.parse(asOf) || Date.parse(record?.data?.asOf) > Date.parse(asOf)) {
    throw new VersionConflict('A later scheduled invocation already wrote this Blob');
  }
}

async function writeVersion(store, key, record, value, asOf) {
  // A timed-out Blob request may finish later. Matching the read version also
  // prevents a late write from overwriting a newer scheduled invocation.
  const options = record ? { onlyIfMatch: record.etag } : { onlyIfNew: true };
  checkAttempt(record, asOf);
  const reply = await store.setJSON(key, value, { ...options, metadata: { attemptedAt: asOf } });
  if (reply?.modified === false) throw new VersionConflict('Blob version changed during refresh');
}

async function refreshChain(chainId, { store, fetcher, clock, pageLimit, chainBudgetMs }) {
  const start = clock();
  const asOf = new Date(start).toISOString();
  const deadline = start + chainBudgetMs;
  // Reserve time for one state write and the range writes, including stale fallback.
  const upstreamEnd = deadline - Math.ceil(chainBudgetMs * 0.20);
  const stateEnd = deadline - Math.ceil(chainBudgetMs * 0.10);
  const read = key => before(upstreamEnd, clock, () => store.getWithMetadata(key, READ));
  const oldRecords = Promise.allSettled(RANGES.map(range => read(snapshotKey(chainId, range))));
  const requestCache = new Map();
  const get = (path, params) => {
    const call = () => before(upstreamEnd, clock, signal => requestJSON(path, params, fetcher, signal));
    if (path === 'tasks') return call();
    const key = JSON.stringify([path, params]);
    if (!requestCache.has(key)) requestCache.set(key, call());
    return requestCache.get(key);
  };

  const stateKey = `state:${chainId}`;
  const weekly = (async () => {
    const record = await read(stateKey);
    checkAttempt(record, asOf);
    const state = record?.data ?? emptyState();
    const result = await advanceWeekly(state, { chainId, asOf, get, pageLimit, shouldYield: () => clock() >= upstreamEnd });
    await before(stateEnd, clock, () => writeVersion(store, stateKey, record, result.state, asOf));
    return result;
  })();
  const dashboards = await Promise.allSettled(RANGES.map(range => buildDashboard(chainId, range, {
    get, now: () => new Date(start), getWeekly: async () => weeklyResult(await weekly, range, asOf)
  })));
  const [weeklyStatus] = await Promise.allSettled([weekly]);
  const previous = await oldRecords;
  if (weeklyStatus.status === 'rejected' && weeklyStatus.reason instanceof VersionConflict) {
    return RANGES.map(range => ({ range, status: 'superseded' }));
  }
  return Promise.all(RANGES.map(async (range, index) => {
    const old = previous[index];
    if (old.status === 'rejected') return { range, status: 'error', reason: errorText(old.reason) };
    const record = old.value;
    const dashboard = dashboards[index];
    const reason = dashboard.status === 'rejected' ? errorText(dashboard.reason) :
      weeklyStatus.status === 'fulfilled' ? weeklyStatus.value.error : errorText(weeklyStatus.reason);
    let value;
    if (reason && usableSnapshot(record?.data, chainId, range, clock())) value = withStale(record.data, reason);
    else if (dashboard.status === 'fulfilled') value = dashboard.value;
    else return { range, status: 'error', reason };
    try {
      await before(deadline, clock, () => writeVersion(store, snapshotKey(chainId, range), record, value, asOf));
      return { range, status: value.coverage.cache.stale ? 'stale' : 'saved' };
    } catch (cause) {
      return { range, status: cause instanceof VersionConflict ? 'superseded' : 'error', reason: errorText(cause) };
    }
  }));
}

export async function refreshSnapshots({ store, fetcher = fetch, clock = Date.now, pageLimit = 24, chainBudgetMs = 9500 }) {
  // Two independent 9.5 s budgets run concurrently. Overdue operations cannot
  // block the other chain, even if a Blob adapter or upstream ignores abort.
  return Object.fromEntries(await Promise.all(CHAINS.map(async chainId =>
    [chainId, await refreshChain(chainId, { store, fetcher, clock, pageLimit, chainBudgetMs })])));
}

function json(status, body) {
  return Response.json(body, { status, headers: {
    'Cache-Control': status === 200 ? 'public, max-age=60' : 'no-store',
    'X-Content-Type-Options': 'nosniff'
  } });
}

export async function dashboardResponse(request, getStore, clock = Date.now) {
  if (request.method !== 'GET') return json(405, { error: 'Method not allowed' });
  let query;
  try { query = validateQuery(new URL(request.url).searchParams); }
  catch (cause) { return json(400, { error: errorText(cause) }); }
  try {
    const value = await before(clock() + 3000, clock, () => getStore().get(snapshotKey(query.chainId, query.range), READ));
    if (!value) return json(503, { error: 'Snapshot unavailable; awaiting scheduled refresh' });
    const age = clock() - Date.parse(value.asOf);
    if (!usableSnapshot(value, query.chainId, query.range, clock())) {
      return json(503, { error: 'Stored snapshot is incomplete or invalid' });
    }
    if (age > 3_600_000) return json(503, { error: 'Stored snapshot is more than one hour old', asOf: value.asOf });
    const missed = age > 31 * 60_000 && !value.coverage.cache.stale;
    return json(200, missed ? withStale(value, 'Scheduled refresh overdue') : value);
  } catch { return json(503, { error: 'Snapshot storage unavailable' }); }
}
