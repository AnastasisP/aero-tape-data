// DATA-INTEGRITY items 4 and 5 (S408): health as data. One pure function builds derived/v1/health.json from what
// the archiver already keeps (cursors, gap records, the last run per chain, the run log); the site reads the file
// and falls back to the same state rule over the index when the file is not published yet. No I/O, no clock.
export const HEALTH_VERSION = 1;
export const FRESH_WITHIN = 3 * 3600; // service level 1: the newest hour is at most 3 h old ...
/** The five-minute tape: its newest reading is at most half an hour old, or it is not "Live". */
export const FINE_FRESH_WITHIN = 1800;
export const FRESH_TARGET = 0.99; // ... in 99% of the hours over 28 days
export const COMPLETE_WINDOW_HOURS = 7 * 24; // service level 2: hours present over hours expected, 7 days
export const FRESH_WINDOW = 28 * 86_400;
const H = 3600;
const RANK = { ok: 0, gap_recorded: 1, catching_up: 2, failed: 3 };

/**
 * The state of one chain at `now`.
 *  failed        the last run on the chain did not succeed (the error is named)
 *  catching_up   runs succeed but the newest hour is older than FRESH_WITHIN
 *  gap_recorded  current, and an hour of the last 7 days is a recorded gap (the RPC no longer serves it)
 *  ok            current, no gap in 7 days
 * @param {{ cursor: number | null, now: number, run?: { ok: boolean, error?: string } | null, gapsIn7d?: number }} c
 * @returns {"ok" | "catching_up" | "gap_recorded" | "failed"}
 */
export function chainState({ cursor, now, run, gapsIn7d = 0 }) {
  if (run && run.ok === false) return "failed";
  if (cursor === null || now - cursor > FRESH_WITHIN) return "catching_up";
  return gapsIn7d > 0 ? "gap_recorded" : "ok";
}

/**
 * Service level 1 (S444): of the hours of the last 28 days, the share at which the newest hour on the store was at most
 * FRESH_WITHIN old. The store's newest hour at each whole hour t is the cursor of the last run at or before t (the
 * cursor is the store's, written only after an hour's records or its gap record); at `now` it is the store's cursor
 * itself. The denominator is the hours of the window, not the runs logged: a schedule that stopped adds a stale hour
 * for every hour it stays silent. Hours before the first logged run are not measured.
 * @param {string} id
 * @param {number | null} cursor the store's newest hour at `now`
 * @param {Array<{ at: number, chains: Record<string, { cursor: number | null }> }>} runLines
 * @param {number} now
 */
function freshness(id, cursor, runLines, now) {
  const points = runLines
    .filter((l) => l.chains[id] && l.chains[id].cursor !== null && l.at <= now)
    .map((l) => ({ at: l.at, cursor: l.chains[id].cursor }))
    .sort((a, b) => a.at - b.at);
  if (cursor !== null) points.push({ at: now, cursor });
  let hours = 0;
  let ok = 0;
  let i = 0;
  let known = null;
  const end = Math.floor(now / H) * H;
  for (let t = end - (FRESH_WINDOW / H - 1) * H; t <= end; t += H) {
    while (i < points.length && points[i].at <= t) known = points[i++].cursor;
    if (known === null) continue;
    hours++;
    if (t - known <= FRESH_WITHIN) ok++;
  }
  const ratio = hours ? ok / hours : null;
  return { hours, fresh: ok, ratio, met: ratio === null ? null : ratio >= FRESH_TARGET };
}

/** The newest hour the window must reach at `now`: the clock minus the freshness allowance, or the cursor when newer. */
function windowEnd(cursor, now) {
  if (cursor === null) return null;
  return Math.max(cursor, Math.floor((now - FRESH_WITHIN) / H) * H);
}
/** The first hour of the 7 days that end at `end`, or the chain's own first hour when that is later. */
const windowFrom = (end, first) => Math.max(end - (COMPLETE_WINDOW_HOURS - 1) * H, first ?? 0);
/** Hours of [from, cursor] (whole hours), 0 when the cursor is before `from`. */
const hoursUpTo = (from, cursor) => (cursor < from ? 0 : Math.floor((cursor - from) / H) + 1);

/** @param {string[]} states the worst of them */
export const worstState = (states) => states.reduce((w, s) => (RANK[s] > RANK[w] ? s : w), "ok");

/**
 * @param {{
 *   now: number,
 *   cursors: Record<string, number | null>,
 *   gaps?: Record<string, Array<{ bucket: number }>>,
 *   status?: Record<string, { ok: boolean, error?: string }>,
 *   runLines?: Array<{ at: number, chains: Record<string, { ok: boolean, cursor: number | null }> }>,
 *   reach?: Record<string, { measuredAt: number, endpoints: unknown[], reachHours: number, unservedFromHours: number | null }>,
 *   firsts?: Record<string, number>, the first hour of a chain the tape has read for less than the others
 * }} input
 */
export function buildHealth({ now, cursors, gaps = {}, status = {}, runLines = [], reach = {}, firsts = {} }) {
  const chains = {};
  for (const [id, cursor] of Object.entries(cursors)) {
    // S441: the window is the 168 hours that should be on the store at `now`, anchored at the clock (the newest hour
    // the service level allows, or the cursor when it is newer), not at the cursor: a stopped pipeline shows hours missing.
    const end = windowEnd(cursor, now);
    // S1394: a chain read for less than 7 days is counted from its own first hour, never as 168 of 168
    const from = end === null ? null : windowFrom(end, firsts[id]);
    const young = from !== null && from === firsts[id];
    const inWindow = from === null ? 0 : (gaps[id] ?? []).filter((g) => g.bucket >= from && g.bucket <= cursor).length;
    const expected = from === null ? 0 : hoursUpTo(from, end);
    // The cursor passes an hour only after its records are written (appendHour) or the hour is recorded as a gap,
    // so the hours present are those of the window up to the cursor, less its gaps.
    const present = from === null ? 0 : Math.max(0, hoursUpTo(from, cursor) - inWindow);
    const run = status[id] ?? null;
    chains[id] = {
      state: chainState({ cursor, now, run, gapsIn7d: inWindow }),
      newestHour: cursor,
      lagSeconds: cursor === null ? null : Math.max(0, now - cursor),
      completeness7d: { present, expected, gaps: inWindow, ...(young ? { since: from } : {}) },
      lastError: run && run.ok === false ? String(run.error ?? "unknown error").slice(0, 300) : null,
      // S425: the daily RPC reach probe (null until the first probe)
      reach: reach[id] ?? null,
    };
  }
  const fresh = { thresholdSeconds: FRESH_WITHIN, target: FRESH_TARGET, windowDays: 28, chains: {} };
  for (const [id, cursor] of Object.entries(cursors)) fresh.chains[id] = freshness(id, cursor, runLines, now);
  return {
    schemaVersion: HEALTH_VERSION,
    generatedAt: now,
    state: worstState(Object.values(chains).map((c) => c.state)),
    chains,
    freshness: fresh,
  };
}

/** The same state rule over the index (cursor, last run per chain), for a site whose data has no health.json yet. */
export function healthFromIndex(idx, now) {
  const cursors = Object.fromEntries(Object.entries(idx.chains).map(([id, c]) => [id, c.cursor ?? null]));
  // The index keeps no gap records: the fallback does not claim a 7-day count (completeness7d null), only the state.
  const built = buildHealth({ now, cursors, status: idx.status ?? {} });
  const chains = Object.fromEntries(Object.entries(built.chains).map(([id, c]) => [id, { ...c, completeness7d: null }]));
  return { ...built, chains, freshness: null, derivedFromIndex: true };
}

/** S441: the 7-day window slides with the clock; hours after the newest hour are missing (gaps stay as published). */
function agedCompleteness(c, now) {
  const k = c.completeness7d;
  if (!k || c.newestHour === null) return k ?? null;
  const end = windowEnd(c.newestHour, now);
  const from = windowFrom(end, k.since);
  return { ...k, expected: hoursUpTo(from, end), present: Math.max(0, Math.min(k.present, hoursUpTo(from, c.newestHour) - k.gaps)) };
}

/**
 * S442: a published health.json is a snapshot of its build hour. Read later, its state and lag are recomputed from
 * `now` with the same rule (a stopped pipeline must not keep saying ok): lag from the newest hour, state from the
 * cursor, the file's last error (failed) and its gaps in 7 days; the overall state is the worst chain. The counts
 * (completeness, freshness) stay as published; `generatedAt` stays the build time.
 * @template {{ state: string, generatedAt: number, chains: Record<string, any> }} T
 * @param {T} file
 * @param {number} now
 * @returns {T}
 */
export function ageHealth(file, now) {
  const chains = {};
  for (const [id, c] of Object.entries(file.chains)) {
    const run = c.lastError !== null && c.lastError !== undefined ? { ok: false, error: c.lastError } : null;
    chains[id] = {
      ...c,
      state: chainState({ cursor: c.newestHour, now, run, gapsIn7d: c.completeness7d?.gaps ?? 0 }),
      lagSeconds: c.newestHour === null ? null : Math.max(0, now - c.newestHour),
      completeness7d: agedCompleteness(c, now),
    };
  }
  return { ...file, state: worstState(Object.values(chains).map((c) => c.state)), chains };
}
