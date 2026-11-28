import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardResponse, refreshSnapshots } from './lib/snapshots.mjs';
import { advanceWeekly, emptyState, weeklyResult } from './lib/weekly-state.mjs';

const initialTime = Date.parse('2026-11-28T12:00:00Z');
const ranges = ['7d', '30d', '90d', 'all'];
const key = (chain, range = 'all') => `snapshot:${chain}:${range}`;
const task = (id, date, requester = id) => ({ id, requester, createdAt: date + 'T00:00:00.000Z', chainId: 4217 });

class MockStore {
  records = new Map();
  reads = [];
  async getWithMetadata(key) { return structuredClone(this.records.get(key) ?? null); }
  async get(key) {
    this.reads.push(key);
    return structuredClone(this.records.get(key)?.data ?? null);
  }
  async setJSON(key, data, options) {
    const current = this.records.get(key);
    if (options.onlyIfNew ? current : options.onlyIfMatch !== current?.etag) return { modified: false };
    this.records.set(key, { data: structuredClone(data), metadata: structuredClone(options.metadata ?? {}), etag: String(Number(current?.etag ?? 0) + 1) });
    return { modified: true };
  }
}

function fixture(tasks = [], pageSize = 3) {
  const store = new MockStore();
  const calls = [];
  let now = initialTime;
  let intercept = () => undefined;
  const clock = () => now;
  const fetcher = async (url, { signal }) => {
    const path = url.pathname.slice('/api/'.length);
    const params = Object.fromEntries(url.searchParams);
    calls.push({ path, ...params });
    const override = intercept(path, params, signal);
    if (override !== undefined) return override;
    const chain = Number(params.chainId);
    let body;
    switch (path) {
      case 'tasks': {
        const ordered = tasks.filter(item => item.chainId === chain && (!params.cursor || Date.parse(item.createdAt) < Date.parse(params.cursor)))
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const page = ordered.slice(0, pageSize);
        body = { tasks: page, hasMore: ordered.length > page.length, nextCursor: page.at(-1)?.createdAt };
        break;
      }
      case 'market/stats': body = { openTasks: chain, rewardAmount: '12345678909876543210' }; break;
      case 'stats/breakdowns': body = { status: [], mode: [], actorType: [] }; break;
      case 'stats/platform-time-series': body = [{ bucket: params.range }]; break;
      case 'stats/activity-heatmap': body = { rowKeys: [], colKeys: [], cells: [] }; break;
      case 'stats/activity-feed': body = { items: [] }; break;
      default: throw Error('Unexpected upstream path ' + path);
    }
    return Response.json(body);
  };
  return { store, calls, clock, tasks, source: fn => { intercept = fn; }, tick: ms => { now += ms; },
    run: options => refreshSnapshots({ store, fetcher, clock, ...options }),
    snapshot: (chain, range) => store.get(key(chain, range)), state: () => store.get('state:4217') };
}

test('cold restarts resume bounded backfill, verify new heads and reconnect to the verified head of the prior UTC week', async () => {
  const f = fixture([task('a','2026-11-25','ALICE'), task('b','2026-11-24','alice'), task('c','2026-11-20'),
    task('d','2026-11-19'), task('e','2026-10-01'), task('f','2026-08-01'), task('g','2026-01-01')]);
  await f.run({ pageLimit: 1 });
  const pending = await f.snapshot(4217);
  assert.equal(pending.coverage.weeklyPosters.complete, false);
  assert.deepEqual(pending.weeklyPosters, []);
  assert.deepEqual(pending.posterCohorts, []);
  assert.match(pending.coverage.weeklyPosters.reason, /progress/);
  assert.equal((await f.state()).backfillCursor, '2026-11-20T00:00:00.001Z');
  assert.equal((await f.state()).backfillComplete, false);
  f.tasks.push(task('new','2026-11-27','BOB'));
  for (let i = 0; i < 12; i++) {
    await f.run({ pageLimit: 1 });
    const state = await f.state();
    if (state.scan?.phase === 'head' && state.backfillCursor) f.tasks.push(task('later','2026-11-28','CLIFF'));
    if ((await f.snapshot(4217)).coverage.weeklyPosters.complete) break;
  }
  const all = await f.snapshot(4217);
  assert.equal(all.coverage.weeklyPosters.complete, true);
  assert.deepEqual(all.weeklyPosters.at(-1), { week: '2026-11-23', count: 3 });
  assert.deepEqual((await f.snapshot(4217,'7d')).weeklyPosters.map(row => row.count), [2, 3]);
  assert.equal((await f.snapshot(4217,'90d')).weeklyPosters.length, 3);
  assert.equal(all.weeklyPosters.length, 5);
  assert.equal((await f.state()).newestTaskAt, '2026-11-28T00:00:00.000Z');
  assert.equal((await f.state()).backfillComplete, true);
  f.tick(10 * 86400_000);
  f.tasks.push(task('dec','2026-12-07','A'), task('dec2','2026-12-06','B'));
  f.calls.length = 0;
  await f.run();
  const cursors = f.calls.filter(x => x.chainId === '4217' && x.path === 'tasks').map(x => x.cursor);
  assert.equal(cursors[0], new Date(f.clock() + 1).toISOString());
  assert.ok(cursors.length > 1 && cursors.length < 6);
  assert.ok(cursors.slice(1).every(cursor => cursor >= '2026-11-23'));
  assert.equal((await f.snapshot(4217)).weeklyPosters.at(-1).week, '2026-12-07');
});

test('four ranges share chain-level requests; complete empty source is distinct from missing data', async () => {
  const f = fixture();
  const result = await f.run();
  for (const chain of [4217, 8453]) {
    assert.deepEqual(result[chain].map(x => x.status), Array(4).fill('saved'));
    const calls = f.calls.filter(call => Number(call.chainId) === chain);
    for (const path of ['tasks','market/stats','stats/breakdowns','stats/activity-feed']) {
      assert.equal(calls.filter(call => call.path === path).length, 1);
    }
    for (const path of ['stats/platform-time-series','stats/activity-heatmap']) {
      assert.deepEqual(calls.filter(call => call.path === path).map(x => x.range), ranges);
    }
    for (const range of ranges) {
      const snapshot = await f.snapshot(chain, range);
      assert.deepEqual(Object.keys(snapshot), ['chainId','range','asOf','stats','breakdowns','timeSeries','heatmap','activityFeed','weeklyPosters','posterCohorts','coverage']);
      assert.equal(snapshot.stats.rewardAmount, '12345678909876543210');
      assert.equal(snapshot.coverage.weeklyPosters.complete, true);
      assert.deepEqual(snapshot.weeklyPosters, []);
      assert.deepEqual(snapshot.posterCohorts, []);
      assert.equal(snapshot.timeSeries[0].bucket, range);
    }
  }
});

test('weeklyResult classifies against earlier UTC calendar weeks before filtering any range', () => {
  const asOf = '2026-11-23T00:00:00.000Z';
  const result = { state: { weeks: {
    '2026-11-23': ['0xAlice', '0xBob', '0xBOB', '0xFirst'],
    '2026-10-26': ['0xBob'], '2026-11-16': ['0xALICE'], '2026-11-09': ['0xBOB', '0xAlice']
  } }, complete: true, reachedEnd: true, pages: 3 };
  const expected = [
    { week: '2026-10-26', total: 1, new: 1, retained: 0, returning: 0, partial: false },
    { week: '2026-11-09', total: 2, new: 1, retained: 0, returning: 1, partial: false },
    { week: '2026-11-16', total: 1, new: 0, retained: 1, returning: 0, partial: false },
    { week: '2026-11-23', total: 3, new: 1, retained: 1, returning: 1, partial: true }
  ];
  for (const range of ranges) {
    const { weeklyPosters, posterCohorts, coverage } = weeklyResult(result, range, asOf);
    assert.deepEqual(posterCohorts, range === '7d' ? expected.slice(-2) : expected);
    assert.deepEqual(weeklyPosters, posterCohorts.map(({ week, total }) => ({ week, count: total })));
    assert.ok(posterCohorts.every(row => row.new + row.retained + row.returning === row.total));
    assert.match(coverage.note, /full verified history/i);
  }
  const later = weeklyResult(result, 'all', '2026-11-30T00:00:00.000Z');
  assert.ok(later.posterCohorts.every(row => !row.partial));
});

test('snapshot API preserves legacy totals through stale fallback and serves cohorts after refresh', async () => {
  const f = fixture([task('now', '2026-11-25', '0xALICE'), task('before', '2026-11-17', '0xalice')]);
  const route = () => dashboardResponse(new Request('http://test/api/dashboard?range=all'), () => f.store, f.clock);
  await f.run();
  const fresh = await (await route()).json();
  assert.deepEqual(fresh.posterCohorts, [
    { week: '2026-11-16', total: 1, new: 1, retained: 0, returning: 0, partial: false },
    { week: '2026-11-23', total: 1, new: 0, retained: 1, returning: 0, partial: true }
  ]);
  delete f.store.records.get(key(4217)).data.posterCohorts;
  const old = await route();
  assert.equal(old.status, 200);
  const legacy = await old.json();
  assert.equal(Object.hasOwn(legacy, 'posterCohorts'), false);
  assert.deepEqual(legacy.weeklyPosters, fresh.weeklyPosters);
  f.tick(1000);
  f.source((path, params) => path === 'tasks' && params.chainId === '4217' ? new Response(null, { status: 503 }) : undefined);
  await f.run();
  const stale = await (await route()).json();
  assert.equal(stale.coverage.cache.stale, true);
  assert.equal(stale.asOf, legacy.asOf);
  assert.equal(Object.hasOwn(stale, 'posterCohorts'), false);
  assert.deepEqual(stale.weeklyPosters, legacy.weeklyPosters);
  f.source(() => undefined);
  await f.run();
  const upgraded = await (await route()).json();
  assert.equal(upgraded.coverage.cache.stale, false);
  assert.deepEqual(upgraded.posterCohorts, fresh.posterCohorts);
});

test('refresh error preserves only affected snapshots and their original timestamp', async () => {
  const f = fixture([task('a','2026-11-25')]);
  await f.run();
  f.tick(1800000);
  f.source((path, p) => {
    if ((p.chainId === '4217' && path === 'tasks') ||
        (p.chainId === '8453' && path === 'stats/activity-heatmap' && p.range === '7d')) return new Response(null, { status: 503 });
  });
  await f.run();
  for (const chain of [4217, 8453]) for (const range of ranges) {
    const expected = chain === 4217 || range === '7d';
    const snapshot = await f.snapshot(chain, range);
    assert.equal(snapshot.coverage.cache.stale, expected);
    assert.equal(Date.parse(snapshot.asOf), expected ? initialTime : f.clock());
    if (expected) assert.match(snapshot.coverage.cache.reason, /503/);
  }
  f.source(() => undefined);
  await f.run();
  assert.equal((await f.snapshot(4217)).coverage.cache.stale, false);
  assert.equal(Date.parse((await f.snapshot(8453,'7d')).asOf), f.clock());
});

test('malformed, out-of-order, repeated cursor and lost/changed boundary produce no partial counts', async () => {
  const a = task('a','2026-11-25');
  const b = task('b','2026-11-24');
  const first = { tasks: [a,b], hasMore: true, nextCursor: b.createdAt };
  for (const [pages, error] of [
    [[{ tasks: [], hasMore: true }], /empty/],
    [[{ tasks: [b,a], hasMore: false }], /order/],
    [[{ tasks: [a], hasMore: true, nextCursor: b.createdAt }], /nextCursor/],
    [[first, { tasks: [b], hasMore: true, nextCursor: b.createdAt }], /Repeated/],
    [[first, { tasks: [], hasMore: false }], /boundary/],
    [[first, { tasks: [{ ...b, requester: 'changed' }], hasMore: false }], /boundary/],
    [[{ tasks: [{ ...a, chainId: 8453 }], hasMore: false }], /chain/],
    [[{ tasks: [a, { ...a, requester: 'changed' }], hasMore: false }], /duplicate/],
    [[{ tasks: [a], hasMore: false }, { tasks: [], hasMore: false }], /regressed/]
  ]) {
    const asOf = new Date(initialTime).toISOString();
    const result = await advanceWeekly(emptyState(), { chainId: 4217, asOf, get: () => pages.shift(), pageLimit: 10 });
    const output = weeklyResult(result, 'all', asOf);
    assert.deepEqual(output.weeklyPosters, []);
    assert.deepEqual(output.posterCohorts, []);
    assert.equal(output.coverage.complete, false);
    assert.match(output.coverage.reason, error);
  }
});

test('deadline aborts slow fetch without waiting for cooperation; other chain publishes and verified cursor survives', async () => {
  const f = fixture([task('a','2026-11-25'),task('b','2026-11-24'),task('c','2026-11-23')], 2);
  let stalled;
  f.source((path, params, signal) => {
    if (path === 'tasks' && params.chainId === '4217' && Date.parse(params.cursor) <= f.clock()) {
      stalled = signal;
      return new Promise(() => {});
    }
  });
  const started = Date.now();
  await f.run({ chainBudgetMs: 180 });
  assert.ok(Date.now() - started < 1500);
  assert.equal(stalled.aborted, true);
  assert.equal((await f.snapshot(8453)).coverage.weeklyPosters.complete, true);
  const snapshot = await f.snapshot(4217);
  assert.deepEqual(snapshot.weeklyPosters, []);
  assert.match(snapshot.coverage.weeklyPosters.reason, /budget/);
  assert.equal((await f.state()).backfillCursor, '2026-11-24T00:00:00.001Z');
  f.source(() => undefined);
  await f.run();
  assert.equal((await f.snapshot(4217)).coverage.weeklyPosters.complete, true);
});

test('uncancellable store read cannot hold a refresh open or overwrite an unread snapshot', async () => {
  const f = fixture();
  const read = f.store.getWithMetadata.bind(f.store);
  f.store.getWithMetadata = k => k === key(4217,'7d') ? new Promise(() => {}) : read(k);
  const started = Date.now();
  const result = await f.run({ chainBudgetMs: 120 });
  assert.ok(Date.now() - started < 1500);
  assert.equal(result[4217][0].status, 'error');
  assert.equal(await f.snapshot(4217,'7d'), null);
  assert.equal((await f.snapshot(8453,'7d')).coverage.weeklyPosters.complete, true);
});

test('snapshot API validates before single-key reads, reports empty, stale and expired snapshots', async () => {
  const f = fixture();
  const api = (query, method = 'GET') => dashboardResponse(new Request('http://test/api/dashboard?' + query, { method }), () => f.store, f.clock);
  for (const query of ['x=1','chainId=1','range=7d&range=30d']) assert.equal((await api(query)).status, 400);
  assert.equal((await api('', 'POST')).status, 405);
  assert.deepEqual(f.store.reads, []);
  assert.equal((await api('')).status, 503);
  assert.deepEqual(f.store.reads, [key(4217,'30d')]);
  await f.run();
  for (const chain of [4217, 8453]) for (const range of ranges) {
    const response = await api('range=' + range + '&chainId=' + chain);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=60');
    assert.equal((await response.json()).chainId, chain);
    assert.equal(f.store.reads.at(-1), key(chain, range));
  }
  f.tick(32 * 60_000);
  const stale = await (await api('')).json();
  assert.equal(stale.coverage.cache.stale, true);
  assert.equal(Date.parse(stale.asOf), initialTime);
  assert.match(stale.coverage.cache.reason, /overdue/);
  f.tick(29 * 60_000);
  const expired = await api('');
  assert.equal(expired.status, 503);
  assert.equal(expired.headers.get('Cache-Control'), 'no-store');
});

test('invalid persisted state rebuilds from the real first page and is checkpointed', async () => {
  for (const corrupt of [
    { weeks: { bad: ['A','a'] }, backfillComplete: false, scan: null, newestTaskAt: '2026-11-25' },
    { ...emptyState(), backfillCursor: 'not-a-date' },
    { ...emptyState(), backfillComplete: false, scan: null },
    { ...emptyState(), weeks: { '2026-11-23': ['A','a'] } }
  ]) {
    const f = fixture([task('a','2026-11-25'),task('b','2026-11-24'),task('c','2026-11-23')], 2);
    await f.store.setJSON('state:4217', corrupt, { onlyIfNew: true });
    await f.run({ pageLimit: 1 });
    assert.equal((await f.snapshot(4217)).coverage.weeklyPosters.complete, false);
    assert.deepEqual((await f.snapshot(4217)).weeklyPosters, []);
    assert.equal(f.calls.find(x => x.path === 'tasks' && x.chainId === '4217').cursor, new Date(f.clock() + 1).toISOString());
    assert.equal((await f.state()).backfillCursor, '2026-11-24T00:00:00.001Z');
    await f.run();
    assert.deepEqual((await f.snapshot(4217)).weeklyPosters, [{ week: '2026-11-23', count: 3 }]);
  }
});

test('a busy week continues beyond 24 pages, drains head arrivals and avoids a full-history scan', async () => {
  const base = Date.parse('2026-11-24T00:00:00Z');
  const timed = i => ({ ...task(String(i),'2026-11-24'), createdAt: new Date(base + i * 1000).toISOString() });
  const f = fixture(Array.from({ length: 100 }, (_, i) => timed(i)), 3);
  f.tasks.push(task('older','2026-09-01'),task('archive','2020-01-01'));
  for (let round = 0; round < 12; round++) {
    f.tasks.push(timed(100 + round));
    f.calls.length = 0;
    await f.run();
    assert.ok(f.calls.filter(x => x.path === 'tasks' && x.chainId === '4217').length <= 24);
    if ((await f.snapshot(4217)).coverage.weeklyPosters.complete) break;
  }
  const snapshot = await f.snapshot(4217);
  assert.equal(snapshot.coverage.weeklyPosters.complete, true);
  assert.equal(snapshot.weeklyPosters.at(-1).count, f.tasks.length - 2);
  f.tasks.push(timed(200));
  f.calls.length = 0;
  await f.run();
  const calls = f.calls.filter(x => x.path === 'tasks' && x.chainId === '4217');
  assert.ok(calls.length >= 1 && calls.length <= 2);
  const next = await f.snapshot(4217);
  assert.equal(next.coverage.weeklyPosters.complete, true);
  assert.equal(next.weeklyPosters.at(-1).count, f.tasks.length - 2);
});

test('archived ID conflicts and a truncated head lacking the previous watermark withhold new coverage', async () => {
  const f = fixture([task('head','2026-11-25'), task('mid','2026-10-01'), task('archive','2025-01-01')], 2);
  await f.run();
  const before = await f.snapshot(4217);
  f.tick(1000);
  f.tasks.push(task('archive','2026-11-27','other'));
  await f.run();
  const conflict = await f.snapshot(4217);
  assert.deepEqual(conflict.weeklyPosters, before.weeklyPosters);
  assert.match(conflict.coverage.cache.reason, /Conflicting duplicate/);
  assert.equal(conflict.asOf, before.asOf);
  f.source((path, p) => {
    if (p.chainId === '4217' && path === 'tasks') return Response.json({ tasks: [task('new','2026-11-27')], hasMore: false });
  });
  await f.run();
  const truncated = await f.snapshot(4217);
  assert.equal(truncated.coverage.cache.stale, true);
  assert.match(truncated.coverage.cache.reason, /reconnect/);
});

test('damaged snapshot cannot produce HTTP 200 or prevent other ranges from refreshing', async () => {
  const f = fixture();
  await f.run();
  const route = () => dashboardResponse(new Request('http://test/api/dashboard?chainId=4217&range=all'), () => f.store, f.clock);
  const record = f.store.records.get(key(4217));
  record.data = { chainId: 4217, range: 'all', asOf: new Date(initialTime).toISOString(), coverage: { cache: { stale: false } } };
  assert.equal((await route()).status, 503);
  delete record.data.coverage;
  f.source((path, p) => p.range === 'all' && p.chainId === '4217' ? new Response(null, { status: 503 }) : undefined);
  const statuses = await f.run();
  assert.equal(statuses[4217].find(x => x.range === 'all').status, 'error');
  assert.equal(statuses[4217].find(x => x.range === '7d').status, 'saved');
  assert.equal(statuses[8453].find(x => x.range === 'all').status, 'saved');
  assert.equal((await route()).status, 503);
  f.source(() => undefined);
  await f.run();
  assert.equal((await route()).status, 200);
  const repaired = f.store.records.get(key(4217)).data;
  repaired.weeklyPosters = [{ week: '2026-11-23', count: 1 }];
  const valid = { week: '2026-11-23', total: 1, new: 1, retained: 0, returning: 0, partial: true };
  for (const invalid of [[], null, [{ ...valid, total: 2 }], [{ ...valid, new: 0 }], [{ ...valid, partial: false }],
    [{ ...valid, new: 2, retained: -1 }], [{ ...valid, requester: '0xAlice' }]]) {
    repaired.posterCohorts = invalid;
    assert.equal((await route()).status, 503);
  }
  repaired.posterCohorts = [valid];
  assert.equal((await route()).status, 200);
  repaired.coverage.weeklyPosters.complete = false;
  assert.equal((await route()).status, 503);
});

test('incremental refresh covers new IDs sharing the old head millisecond across a page boundary', async () => {
  const f = fixture([task('head','2026-11-25'),task('lower','2026-11-24'),task('old','2026-01-01')], 4);
  await f.run();
  f.tasks.push(task('tie1','2026-11-25'), task('tie2','2026-11-25'), task('new1','2026-11-27'), task('new2','2026-11-26'));
  f.calls.length = 0;
  await f.run();
  const snapshot = await f.snapshot(4217);
  assert.equal(snapshot.coverage.weeklyPosters.complete, true);
  assert.equal(snapshot.weeklyPosters.at(-1).count, 6);
  const calls = f.calls.filter(x => x.path === 'tasks' && x.chainId === '4217');
  assert.deepEqual(calls.map(x => x.cursor), [new Date(f.clock() + 1).toISOString(),'2026-11-25T00:00:00.001Z']);
});

test('large incremental arrivals resume across invocations and merge the newest arrivals during catchup', async () => {
  const f = fixture([task('anchor','2026-11-01'),task('archive','2026-01-01')], 3);
  await f.run();
  const base = Date.parse('2026-11-25T00:00:00Z');
  const add = i => f.tasks.push({ ...task(String(i),'2026-11-25'), createdAt: new Date(base + i * 1000).toISOString() });
  for (let i = 0; i < 16; i++) add(i);
  await f.run({ pageLimit: 2 });
  assert.equal((await f.snapshot(4217)).coverage.weeklyPosters.complete, false);
  let merged = false;
  for (let i = 16; i < 40; i++) {
    add(i);
    await f.run({ pageLimit: 2 });
    const snapshot = await f.snapshot(4217);
    if (snapshot.coverage.weeklyPosters.complete) {
      assert.equal(snapshot.weeklyPosters.at(-1).count, f.tasks.length - 2);
      merged = true;
      break;
    }
  }
  assert.ok(merged);
});

test('older invocation delayed before or after reading the Blob version cannot roll back newer state or snapshots', async () => {
  for (const delayBeforeRead of [true, false]) {
    const f = fixture([task('a','2026-11-25')]);
    await f.run();
    f.tick(1000);
    const read = f.store.getWithMetadata.bind(f.store);
    let release, started;
    const holding = new Promise(resolve => { release = resolve; });
    const held = new Promise(resolve => { started = resolve; });
    f.store.getWithMetadata = async k => {
      if (k !== 'state:4217') return read(k);
      const original = delayBeforeRead ? null : await read(k);
      started();
      await holding;
      return delayBeforeRead ? read(k) : original;
    };
    const older = f.run();
    await held;
    f.store.getWithMetadata = read;
    f.tick(300);
    f.tasks.push(task('b','2026-11-27'));
    await f.run();
    const savedState = await f.state();
    const saved = await f.snapshot(4217);
    assert.equal(saved.asOf, new Date(f.clock()).toISOString());
    release();
    const result = await older;
    assert.ok(result[4217].every(x => x.status === 'superseded'));
    assert.deepEqual(await f.state(), savedState);
    assert.deepEqual(await f.snapshot(4217), saved);
  }
});

test('exclusive initial cursor includes the asOf millisecond and defers a newer task to the next refresh', async () => {
  const f = fixture([{ ...task('at','2026-11-28'), createdAt: new Date(initialTime).toISOString() }]);
  let inserted = false;
  f.source((path, p) => {
    if (path === 'tasks' && p.chainId === '4217' && !inserted) {
      inserted = true;
      f.tasks.push({ ...task('after','2026-11-28'), createdAt: new Date(initialTime + 1).toISOString() });
    }
  });
  await f.run();
  const first = await f.snapshot(4217);
  assert.deepEqual(first.weeklyPosters, [{ week: '2026-11-23', count: 1 }]);
  assert.equal(first.coverage.weeklyPosters.complete, true);
  f.tick(1000);
  await f.run();
  const second = await f.snapshot(4217);
  assert.deepEqual(second.weeklyPosters, [{ week: '2026-11-23', count: 2 }]);
  assert.equal(second.coverage.weeklyPosters.complete, true);
});
