import test from 'node:test';
import assert from 'node:assert/strict';
import { validateQuery, mondayUTC, countWeekly, weeklyFromAPI, buildDashboard, createDashboardCache } from './data.mjs';
import { createServer } from './server.mjs';

const task = (id, createdAt, requester, chainId = 4217) => ({ id, createdAt, requester, chainId });
test('input validation rejects unsupported or repeated parameters', () => {
  assert.deepEqual(validateQuery(new URLSearchParams('chainId=8453&range=7d')), { chainId: 8453, range: '7d' });
  for (const query of ['chainId=1', 'range=1d', 'chainId=4217&chainId=8453', 'x=1']) assert.throws(() => validateQuery(new URLSearchParams(query)));
});
test('UTC Monday boundaries and case-insensitive unique requesters per week', () => {
  assert.equal(new Date(mondayUTC(new Date('2026-11-22T23:59:59Z'))).toISOString(), '2026-11-16T00:00:00.000Z');
  assert.equal(new Date(mondayUTC(new Date('2026-11-23T00:00:00Z'))).toISOString(), '2026-11-23T00:00:00.000Z');
  const entries = [task('1','2026-11-23T00:00:00Z','0xABC'),task('2','2026-11-23T01:00:00Z','0xabc'),task('3','2026-11-22T23:59:59Z','0xabc')];
  assert.deepEqual(countWeekly(entries, -Infinity, Infinity), [{week:'2026-11-16',count:1},{week:'2026-11-23',count:1}]);
});
test('pagination deduplicates overlap and crosses expanded boundary', async () => {
  const pages = [
    { tasks: [task('a','2026-11-27T12:00:00Z','A'),task('b','2026-11-24T12:00:00Z','B')], hasMore:true,nextCursor:'2026-11-24T12:00:00Z' },
    { tasks: [task('b','2026-11-24T12:00:00Z','B'),task('c','2026-11-22T23:00:00Z','C')], hasMore:true,nextCursor:'2026-11-22T23:00:00Z' },
    { tasks: [task('c','2026-11-22T23:00:00Z','C'),task('d','2026-11-15T23:00:00Z','D')], hasMore:true,nextCursor:'2026-11-15T23:00:00Z' }
  ];
  const result = await weeklyFromAPI(4217,'7d','2026-11-28T12:00:00Z',async () => pages.shift());
  assert.equal(result.coverage.complete,true); assert.equal(result.coverage.pages,3);
  assert.deepEqual(result.weeklyPosters,[{week:'2026-11-16',count:1},{week:'2026-11-23',count:2}]);
});
test('failure or repeated cursor withholds partial weekly counts', async () => {
  let n=0; const r=await weeklyFromAPI(4217,'all','2026-11-28T12:00:00Z',async()=>({tasks:[task('x','2026-11-27T00:00:00Z','A')],hasMore:true,nextCursor:(n++,'2026-11-27T00:00:00Z')}));
  assert.equal(r.coverage.complete,false); assert.match(r.coverage.reason,/repeated/i); assert.deepEqual(r.weeklyPosters,[]);
  assert.deepEqual(r.posterCohorts, []);
  const fail=await weeklyFromAPI(4217,'all','2026-11-28T12:00:00Z',async()=>{throw Error('HTTP 503')});
  assert.match(fail.coverage.reason,/503/);
});

test('local dashboard classifies all scanned weeks before slicing, without extending pagination', async () => {
  const asOf = '2026-11-28T12:00:00.000Z';
  const boundary = task('again', '2026-11-23T00:00:00.000Z', '0xAlice');
  const pages = [
    { tasks: [
      task('future', '2026-11-28T12:00:00.001Z', '0xFuture'), task('at', asOf, '0xFirst'),
      task('back', '2026-11-26', '0xBob'), task('duplicate-poster', '2026-11-25', '0xALICE'), boundary
    ], hasMore: true, nextCursor: boundary.createdAt },
    { tasks: [boundary, task('last', '2026-11-20', '0xALICE'), task('prior', '2026-11-13', '0xalice'),
      task('old', '2026-10-30', '0xBOB')], hasMore: true, nextCursor: '2026-10-30' }
  ];
  const cursors = [];
  const other = { 'market/stats': {}, 'stats/breakdowns': { status: [], mode: [], actorType: [] },
    'stats/platform-time-series': [], 'stats/activity-heatmap': { cells: [], rowKeys: [], colKeys: [] },
    'stats/activity-feed': { items: [] } };
  const get = (path, params) => {
    if (path !== 'tasks') return other[path];
    cursors.push(params.cursor);
    return pages.shift();
  };
  const dashboard = JSON.parse(JSON.stringify(await buildDashboard(4217, '7d', { get, now: () => new Date(asOf) })));
  assert.deepEqual(cursors, [undefined, '2026-11-23T00:00:00.001Z']);
  const coverage = dashboard.coverage.weeklyPosters;
  assert.equal(coverage.complete, true);
  assert.equal(coverage.reachedEnd, false);
  assert.equal(coverage.pages, 2);
  assert.equal(coverage.from, '2026-11-16T00:00:00.000Z');
  assert.match(coverage.note, /all scanned weeks/i);
  assert.deepEqual(dashboard.posterCohorts, [
    { week: '2026-11-16', total: 1, new: 0, retained: 1, returning: 0, partial: false },
    { week: '2026-11-23', total: 3, new: 1, retained: 1, returning: 1, partial: true }
  ]);
  assert.deepEqual(dashboard.weeklyPosters, dashboard.posterCohorts.map(({ week, total }) => ({ week, count: total })));
});

test('local completed history with no tasks at or before asOf has empty weekly series', async () => {
  for (const tasks of [[], [task('later', '2027-01-01', '0xFuture')]]) {
    const result = await weeklyFromAPI(4217, 'all', '2026-11-28T12:00:00Z', () => ({ tasks, hasMore: false }));
    assert.equal(result.coverage.complete, true);
    assert.equal(result.coverage.reachedEnd, true);
    assert.equal(result.coverage.from, tasks.length ? '2026-12-28T00:00:00.000Z' : null);
    assert.deepEqual(result.weeklyPosters, []);
    assert.deepEqual(result.posterCohorts, []);
  }
});
test('cache deduplicates in-flight calls and marks stale only on failure', async () => {
  let count=0, now=0, fail=false; const cache=createDashboardCache(async()=>{count++;if(fail)throw Error('503');await new Promise(r=>setTimeout(r,5));return {coverage:{cache:{stale:false}}}},()=>now);
  await Promise.all([cache(4217,'7d'),cache(4217,'7d')]); assert.equal(count,1);
  now=59_999; await cache(4217,'7d'); assert.equal(count,1);
  now=60_000; fail=true; const stale=await cache(4217,'7d'); assert.equal(stale.coverage.cache.stale,true); assert.match(stale.coverage.cache.reason,/503/);
  now=3_600_001; await assert.rejects(cache(4217,'7d'),/503/);
});
test('HTTP input and methods are rejected before loader', async t => {
  let calls=0; const server=createServer(async()=>{calls++;return {ok:true}}); await new Promise(r=>server.listen(0,'127.0.0.1',r)); t.after(()=>server.close());
  const base=`http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base+'/api/dashboard?chainId=1')).status,400);
  assert.equal((await fetch(base+'/api/dashboard',{method:'POST'})).status,405);
  assert.equal((await fetch(base+'/api/dashboard?chainId=4217&range=all')).status,200); assert.equal(calls,1);
});
