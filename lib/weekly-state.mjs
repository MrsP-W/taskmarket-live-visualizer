import { mondayUTC, summarizePosterWeeks } from '../data.mjs';

const DAY = 86_400_000;
const iso = time => new Date(time).toISOString();
const weekOf = time => iso(mondayUTC(new Date(time))).slice(0, 10);

function newScan(phase, stopBefore = null, minHeadAt = null, anchorId = null) {
  return { phase, stopBefore, minHeadAt, anchorId, seenAnchor: false, headAt: null, headId: null, boundary: [] };
}

export function emptyState() {
  return { backfillCursor: null, backfillComplete: false, newestTaskAt: null, newestTaskId: null, weeks: {}, taskIndex: {}, scan: newScan('history') };
}

const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && value === iso(Date.parse(value));
const validRequester = value => typeof value === 'string' && value.trim() && value.toLowerCase() === value;
const validWeek = key => /^\d{4}-\d{2}-\d{2}$/.test(key) && Number.isFinite(Date.parse(key)) && weekOf(Date.parse(key)) === key;
class InvalidStoredProgress extends Error {}

// Only the confirmed head advances newestTaskAt. During a partial traversal,
// scan.headAt and scan.minHeadAt preserve the observed head and its predecessor.
// Check the weekly sets and active checkpoint. The complete ID index lives in
// the same Blob but only incoming/anchor IDs are looked up on the hot path.
function readHistory(state, asOf) {
  const invalid = () => { throw new InvalidStoredProgress('Stored weekly progress was invalid'); };
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(state) || typeof state.backfillComplete !== 'boolean' || !object(state.weeks) || !object(state.taskIndex)) invalid();
  const timeOrNull = value => value === null || (validTime(value) && Date.parse(value) <= Date.parse(asOf));
  if (!timeOrNull(state.newestTaskAt) || !(state.backfillCursor === null || validTime(state.backfillCursor))) invalid();
  const weeks = new Map();
  for (const [week, ids] of Object.entries(state.weeks)) {
    if (!validWeek(week) || !Array.isArray(ids) || !ids.length || !ids.every(validRequester) || new Set(ids).size !== ids.length) invalid();
    weeks.set(week, new Set(ids));
  }
  const index = state.taskIndex;
  const knownAnchor = (id, time) => {
    if (id === null || time === null) return id === null && time === null;
    if (typeof id !== 'string' || !id) return false;
    const pair = index['task:' + id];
    return Array.isArray(pair) && pair.length === 2 && pair[0] === Date.parse(time) &&
      weeks.get(weekOf(pair[0]))?.has(pair[1]);
  };
  if (!knownAnchor(state.newestTaskId, state.newestTaskAt)) invalid();
  const scan = state.scan;
  if (scan === null) {
    if (!state.backfillComplete || state.backfillCursor !== null || (weeks.size > 0) !== (state.newestTaskAt !== null)) invalid();
  } else {
    if (!scan || !['history','head','verify','incremental'].includes(scan.phase) || !timeOrNull(scan.headAt) ||
        !timeOrNull(scan.minHeadAt) || !Array.isArray(scan.boundary) || typeof scan.seenAnchor !== 'boolean' ||
        !knownAnchor(scan.headId, scan.headAt) || !knownAnchor(scan.anchorId, scan.minHeadAt)) invalid();
    if (scan.phase === 'history' && (state.backfillComplete || scan.minHeadAt !== null || state.newestTaskAt !== null)) invalid();
    if (scan.phase === 'incremental' && (!state.backfillComplete || scan.anchorId !== state.newestTaskId)) invalid();
    const expectedCutoff = scan.minHeadAt === null ? null : scan.phase === 'head'
      ? mondayUTC(new Date(scan.minHeadAt)) : Date.parse(scan.minHeadAt);
    if (scan.stopBefore !== expectedCutoff || (scan.phase === 'verify' && !scan.minHeadAt) ||
        (scan.minHeadAt && scan.headAt && scan.headAt < scan.minHeadAt) ||
        (state.backfillCursor === null) !== (scan.boundary.length === 0) ||
        (state.backfillCursor === null) !== (scan.headAt === null)) invalid();
    const boundaryIDs = new Set();
    for (const item of scan.boundary) {
      const indexed = index['task:' + item?.id];
      if (!indexed || indexed[0] !== Date.parse(state.backfillCursor) - 1 || item.time !== indexed[0] ||
          item.requester !== indexed[1] || boundaryIDs.has(item.id)) invalid();
      boundaryIDs.add(item.id);
    }
  }
  return { state, weeks, index };
}

function checkedPage(page, chainId, asOf, cursor, boundary) {
  if (!Array.isArray(page?.tasks) || typeof page.hasMore !== 'boolean' || (page.hasMore && !page.tasks.length)) {
    throw Error('Invalid task page or empty page claiming more results');
  }
  let previous = cursor ? Date.parse(cursor) - 1 : Date.parse(asOf);
  const identities = new Map();
  const tasks = page.tasks.map(task => {
    const time = Date.parse(task?.createdAt);
    if (!Number.isFinite(time) || typeof task.id !== 'string' || !task.id || Number(task.chainId) !== chainId ||
        typeof task.requester !== 'string' || !task.requester.trim()) throw Error('Invalid task identity, chain, timestamp or requester');
    if (time > previous) throw Error('Task is outside snapshot or cursor order');
    previous = time;
    const requester = task.requester.toLowerCase();
    const known = identities.get(task.id);
    if (known && (known.time !== time || known.requester !== requester)) throw Error('Conflicting duplicate task');
    const record = { id: task.id, time, requester };
    identities.set(task.id, record);
    return record;
  });
  for (const expected of boundary) {
    const found = identities.get(expected.id);
    if (!found || found.time !== expected.time || found.requester !== expected.requester) throw Error('Cursor overlap lost or changed a boundary task');
  }
  const oldest = tasks.at(-1)?.time;
  let next = null;
  if (page.hasMore) {
    if (Date.parse(page.nextCursor) !== oldest) throw Error('Missing or inconsistent nextCursor');
    next = iso(oldest + 1);
    if (next === cursor) throw Error('Repeated nextCursor; cannot prove timestamp coverage');
  }
  return { tasks, oldest, next };
}

// Taskmarket's newest-first timestamp cursor is exclusive. Re-read the last millisecond
// and verify every boundary identity before advancing, including after a cold restart.
export async function advanceWeekly(stored, { chainId, asOf, get, pageLimit, shouldYield = () => false }) {
  let history;
  let rebuilt = false;
  try { history = readHistory(stored, asOf); }
  catch (cause) {
    if (!(cause instanceof InvalidStoredProgress)) throw cause;
    rebuilt = true;
    history = readHistory(emptyState(), asOf);
  }
  const { state, weeks, index } = history;
  let resumed = state.backfillCursor !== null;
  let pages = 0;
  let complete = false;
  let reachedEnd = false;
  let error;
  if (!state.scan) {
    // The rest of the prior head's UTC week is already in the verified index.
    // Reconnect to that task AND cross its whole timestamp group.
    const cutoff = state.newestTaskAt && Date.parse(state.newestTaskAt);
    state.scan = newScan('incremental', cutoff, state.newestTaskAt, state.newestTaskId);
  }
  try {
    while (pages < pageLimit && !shouldYield()) {
      const scan = state.scan;
      const cursor = state.backfillCursor ?? iso(Date.parse(asOf) + 1);
      const params = { chainId, sort: 'newest', limit: 100, cursor };
      const page = checkedPage(await get('tasks', params), chainId, asOf, state.backfillCursor, scan.boundary);
      pages++;
      if (scan.headAt === null && scan.minHeadAt && !(page.tasks[0]?.time >= Date.parse(scan.minHeadAt))) {
        throw Error('Source head regressed below the previously observed newest task');
      }
      for (const { id, time, requester } of page.tasks) {
        const indexed = index['task:' + id];
        if (indexed !== undefined && (!Array.isArray(indexed) || indexed[0] !== time || indexed[1] !== requester)) throw Error('Conflicting duplicate task in stored history');
      }
      const seenAnchor = scan.seenAnchor || (scan.anchorId !== null && page.tasks.some(task => task.id === scan.anchorId));
      if (scan.anchorId && !seenAnchor && (!page.next || page.oldest < Date.parse(scan.minHeadAt))) {
        throw Error('Scan did not reconnect to the previously observed head task');
      }
      scan.seenAnchor = seenAnchor;
      if (scan.headAt === null && page.tasks.length) {
        scan.headAt = iso(page.tasks[0].time);
        scan.headId = page.tasks[0].id;
      }
      for (const { id, time, requester } of page.tasks) {
        index['task:' + id] = [time, requester];
        const week = weekOf(time);
        if (!weeks.has(week)) weeks.set(week, new Set());
        weeks.get(week).add(requester);
      }
      reachedEnd = !page.next;
      if (page.next && (scan.stopBefore === null || page.oldest >= scan.stopBefore)) {
        state.backfillCursor = page.next;
        const boundary = new Map();
        for (const task of page.tasks) if (task.time === page.oldest) boundary.set(task.id, task);
        scan.boundary = [...boundary.values()];
        continue;
      }
      state.backfillCursor = null;
      // On reaching the historic tail, return to the head. On finishing a scan
      // resumed from an earlier invocation, verify arrivals since its first page.
      // The verification crosses the entire timestamp tie, even for equal head times.
      if (scan.phase === 'history' && scan.headAt) {
        state.scan = newScan('head', mondayUTC(new Date(scan.headAt)), scan.headAt, scan.headId);
      } else if (resumed && scan.headAt) {
        state.scan = newScan('verify', Date.parse(scan.headAt), scan.headAt, scan.headId);
      } else {
        state.newestTaskAt = scan.headAt ?? state.newestTaskAt;
        state.newestTaskId = scan.headId ?? state.newestTaskId;
        state.backfillComplete = true;
        state.scan = null;
        complete = true;
        break;
      }
      resumed = false;
    }
  } catch (cause) {
    error = cause.message;
  }
  state.weeks = Object.fromEntries([...weeks].map(([week, ids]) => [week, [...ids]]));
  const reason = error ?? (rebuilt ? 'Stored progress was invalid; historical backfill restarted' : 'Historical backfill or head verification is in progress');
  return { state, pages, complete, reachedEnd, reason, error };
}

export function weeklyResult(result, range, asOf) {
  const start = range === 'all' ? null : mondayUTC(new Date(Date.parse(asOf) - parseInt(range, 10) * DAY));
  const rows = result.complete
    ? summarizePosterWeeks(Object.entries(result.state.weeks), start ?? -Infinity, Date.parse(asOf))
    : { weeklyPosters: [], posterCohorts: [] };
  const firstWeek = rows.weeklyPosters[0]?.week;
  const coverage = { complete: result.complete, from: start === null ? (firstWeek ? firstWeek + 'T00:00:00.000Z' : null) : iso(start),
    to: asOf, pages: result.pages, reachedEnd: result.reachedEnd, currentWeekPartial: true,
    note: 'Distinct lowercase requesters by UTC Monday. Poster cohorts use the full verified history before range filtering. Empty weeks are omitted. Incremental refresh assumes tasks are appended by creation time and archived tasks stay stable. It checks the prior head ID and overlaps its entire timestamp group.' };
  if (!result.complete) {
    return { ...rows, coverage: { ...coverage, from: null, reason: result.reason } };
  }
  return { ...rows, coverage };
}
