// The five-minute tape: every pool read at the first block at or after each five-minute mark, kept as what the contracts answered
// (class E, only where it changed) and turned into the same points as the hourly tape (class D). Pure: no I/O, shared by the
// reader (scripts/tape/fine-read.mjs), the page, the MCP server and the checks. No price is used here, no forecast.
import { boundariesBetween, resolvePoint } from "./points.mjs";
import { usableHour } from "./usableHour.mjs";
import { FEE_ACCUMULATOR_PRECISION as P } from "./fees.mjs";
import { SERIES_META, aggregate } from "./series.mjs";

/**
 * @typedef {{ slot: number, ts: number, block: number }} Mark a five-minute mark and the block it was read at
 * @typedef {Array<string | number | null>} Row [slot, accrued fee 0, accrued fee 1, volume 0, volume 1, swap fee 0, swap fee 1, swaps]
 * @typedef {{ points: Array<Array<string | number>>, rows: Row[] }} DayFile
 * @typedef {DayFile & { since: number, last: string[], tokens?: string[], day?: number, days?: number[], slopes?: Record<string, string>, links?: import("./fineReads.mjs").FineLinks, programs?: Array<Array<string | number>> }} FineRecord
 * @typedef {Record<string, bigint>} ByToken
 * @typedef {{ bucket: number, blockNumber: number, blockTimestamp: number, weight: bigint, voteSupply: bigint, usable: boolean, weightFlow: bigint | null, feeYield: ByToken | null, incentiveRate: ByToken, incentiveYield: ByToken | null, yieldPerWeight: ByToken | null }} FinePoint
 */

/** Seconds between two marks. A slot is a mark's number since 1970: mark / STEP. */
export const STEP = 300;
export const FINE_TIMEFRAMES = Object.freeze({ "5m": 300, "15m": 900, "30m": 1800 });
export const DAY_SLOTS = 86400 / STEP;
/** Closed days that stay on the branch beside the running one: 480 candles of 15 minutes. */
export const KEEP_DAYS = 5;
const PER_HOUR = BigInt(3600 / STEP);

/** What is read of one gauge at a mark, in this order (decimal strings). `supply` is not kept: it is the point resolved to the block. */
export const RAW = Object.freeze(["bias", "slope", "ts", "perm", "acc0", "acc1", "buf0", "buf1", "last0", "last1", "pend0", "pend1", "cap", "fee0", "fee1", "vol0", "vol1", "swaps"]);
const AT = Object.fromEntries(RAW.map((k, i) => [k, i]));
const of = (raw, k) => BigInt(raw[AT[k]]);

/**
 * Run-length text of numbers: "1x1440,2" = 1440 times 1, then a 2. "-" stands for a mark that was never read.
 * @param {Array<number | null>} values
 */
export function rle(values) {
  const out = [];
  for (const v of values) {
    const s = v === null ? "-" : String(v);
    const last = out.at(-1);
    if (last && last[0] === s) last[1]++;
    else out.push([s, 1]);
  }
  return out.map(([s, n]) => (n === 1 ? s : `${s}x${n}`)).join(",");
}
/**
 * @param {string} text
 * @returns {Array<number | null>}
 */
export function unrle(text) {
  if (!text) return [];
  return text.split(",").flatMap((part) => {
    const [s, n] = part.split("x");
    return Array(Number(n ?? 1)).fill(s === "-" ? null : Number(s));
  });
}

/**
 * The chain's marks as one small file: when each was read.
 * @typedef {{ from: number, late: string, blocks: string }} PackedMarks
 * @param {Mark[]} marks
 * @returns {PackedMarks}
 */
export function packMarks(marks) {
  const from = marks[0].slot;
  const all = [];
  for (const m of marks) {
    while (all.length < m.slot - from) all.push(null);
    all.push(m);
  }
  let block = 0;
  return {
    from,
    late: rle(all.map((m) => (m ? m.ts - m.slot * STEP : null))),
    blocks: rle(all.map((m) => { if (!m) return null; const d = m.block - block; block = m.block; return d; })),
  };
}
/**
 * @param {PackedMarks} packed
 * @returns {Mark[]}
 */
export function unpackMarks({ from, late, blocks }) {
  const b = unrle(blocks);
  let block = 0;
  return unrle(late).flatMap((l, i) => {
    if (l === null) return [];
    block += b[i];
    return [{ slot: from + i, ts: (from + i) * STEP + l, block }];
  });
}

/** Fees the rewards contract has seen come in and not yet booked, per unit of weight: what earnedFees adds (RewardsLogicLibrary). */
function unbooked(raw, supply) {
  if (supply === 0n) return [0n, 0n];
  const flush = of(raw, "pend0") > 0n || of(raw, "pend1") > 0n || ((of(raw, "buf0") > 0n || of(raw, "buf1") > 0n) && of(raw, "cap") > 0n);
  if (!flush) return [0n, 0n];
  return [0, 1].map((i) => ((of(raw, `pend${i}`) - of(raw, `last${i}`) + of(raw, `buf${i}`)) * P) / supply);
}

/**
 * What one unit of weight earned in fees between two marks, both tokens, x 1e24: booked or not. The hourly tape counts a fee when the
 * contract books it, which for most pools is once in several five-minute steps; here it counts when it comes in.
 */
export function earnedBetween(prev, cur, supplyBefore, supplyNow) {
  const quiet = ["acc0", "acc1", "buf0", "buf1", "last0", "last1"].every((k) => prev[AT[k]] === cur[AT[k]]);
  // nothing was booked in between: only new fees count, over the supply now (a decaying supply must not make old fees grow)
  if (quiet) return [0, 1].map((i) => (supplyNow === 0n ? 0n : ((of(cur, `pend${i}`) - of(prev, `pend${i}`)) * P) / supplyNow));
  const before = unbooked(prev, supplyBefore), now = unbooked(cur, supplyNow);
  return [0, 1].map((i) => of(cur, `acc${i}`) - of(prev, `acc${i}`) + now[i] - before[i]);
}

/** A running total's growth; null when it went back (the pool's counter was replaced): never guessed. */
const grown = (now, before) => (now >= before ? now - before : null);

/**
 * One gauge's record after another mark. A mark that changed nothing leaves the record as it is, so a quiet pool's file does not change.
 * @param {FineRecord | null} rec null for a gauge read for the first time
 * @param {number} slot
 * @param {string[]} raw
 * @param {bigint} supplyBefore
 * @param {bigint} supplyNow
 * @returns {FineRecord}
 */
export function addMark(rec, slot, raw, supplyBefore, supplyNow) {
  const point = raw.slice(0, 4);
  if (!rec) return { since: slot, points: [[slot, ...point]], rows: [], last: raw };
  const { last } = rec;
  if (raw.every((v, i) => v === last[i])) return rec;
  const [a0, a1] = earnedBetween(last, raw, supplyBefore, supplyNow);
  const lp = ["vol0", "vol1", "fee0", "fee1", "swaps"].map((k) => grown(of(raw, k), of(last, k)));
  const row = [a0, a1, ...lp].map((v) => (v === null ? null : v.toString()));
  return {
    ...rec,
    points: point.every((v, i) => v === last[i]) ? rec.points : [...rec.points, [slot, ...point]],
    rows: row.every((v) => v === "0") ? rec.rows : [...rec.rows, [slot, ...row]],
    last: raw,
  };
}

/**
 * A record is kept in two parts, so a run sends only the running day: the head (what the next mark needs, and today's rows) and one
 * file per closed UTC day, which never changes again. Each part starts with the point in force at its first mark.
 * @param {FineRecord} rec
 * @param {number} today a day's number since 1970
 * @returns {{ head: FineRecord, closed: Array<{ day: number, file: DayFile }> }}
 */
export function splitDays(rec, today) {
  const dayOf = (/** @type {Row | Array<string | number>} */ e) => Math.floor(Number(e[0]) / DAY_SLOTS);
  // the head's own first day: a point older than it is the one in force, kept from a day that is closed already
  const open = rec.day ?? Math.floor(rec.since / DAY_SLOTS);
  const past = [...new Set([...rec.rows, ...rec.points].map(dayOf))].filter((d) => d >= open && d < today).sort((a, b) => a - b);
  /** @returns {DayFile} */
  const part = (/** @type {number} */ from, /** @type {number} */ to) => {
    const i = rec.points.findLastIndex((p) => Number(p[0]) <= from * DAY_SLOTS);
    return { points: rec.points.filter((p, k) => k === i || (dayOf(p) >= from && dayOf(p) < to)), rows: rec.rows.filter((r) => dayOf(r) >= from && dayOf(r) < to) };
  };
  if (open === today) return { head: { ...rec, day: today }, closed: [] };
  return { head: { ...rec, ...part(today, Infinity), day: today, days: [...(rec.days ?? []), ...past] }, closed: past.map((day) => ({ day, file: part(day, day + 1) })) };
}

/**
 * The head and its day files as one record again.
 * @param {FineRecord} head
 * @param {DayFile[]} files
 * @returns {FineRecord}
 */
export function joinDays(head, files) {
  const at = (/** @type {Array<string | number | null>} */ a, /** @type {Array<string | number | null>} */ b) => Number(a[0]) - Number(b[0]);
  return { ...head, points: [...files.flatMap((f) => f.points), ...head.points].sort(at), rows: [...files.flatMap((f) => f.rows), ...head.rows].sort(at) };
}

const pointOf = ([, bias, slope, ts, perm]) => ({ bias: BigInt(bias), slope: BigInt(slope), ts: BigInt(ts), permanentStakeBalance: BigInt(perm) });

/** The week boundaries whose slope change is needed to resolve a stored point at `t`. */
export const boundariesOf = (point, t) => (point[2] === "0" ? [] : boundariesBetween(BigInt(point[3]), BigInt(t)).map(Number));

/** Weight of a stored point at `t`. `slopes`: week boundary -> what the slope loses there. */
export const weightAt = (point, t, slopes) => resolvePoint(pointOf(point), BigInt(t), (b) => {
  const v = slopes[String(b)];
  if (v !== undefined) return BigInt(v);
  if (BigInt(point[2]) === 0n) return 0n;
  throw new Error(`fine: week boundary ${b} is crossed and its slope change is not in the file`);
}).weight;

/**
 * The marks of one pool with the point in force and what was stored at each; `prev` is null on its first mark and after an unread one.
 * @param {Mark[]} marks
 * @param {FineRecord} file
 */
export function* steps(marks, file) {
  const rows = new Map(file.rows.map((r) => [r[0], r]));
  const slopes = file.slopes ?? {};
  let at = 0, prev = null;
  for (const m of marks) {
    if (m.slot < file.since) continue;
    while (at + 1 < file.points.length && file.points[at + 1][0] <= m.slot) at++;
    const point = file.points[at], row = rows.get(m.slot);
    const step = { mark: m, point, weight: weightAt(point, m.ts, slopes), prev: prev !== null && prev.mark.slot === m.slot - 1 ? prev : null, got: (i) => (row ? (row[i] === null ? null : BigInt(row[i])) : 0n) };
    yield step;
    prev = { mark: m, point, weight: step.weight };
  }
}

/**
 * The staker side of one pool, five minutes apart, in the shape deriveHourly gives for hours. A flow is null on the pool's first mark
 * and after a mark that was never read. The pool's own side (volume, swap fees) is fineLp.mjs.
 * @param {Mark[]} marks unpackMarks() of the chain
 * @param {FineRecord} file the pool's record, its days joined
 * @returns {FinePoint[]}
 */
export function finePoints(marks, file) {
  const [t0, t1] = file.tokens;
  const slopes = file.slopes ?? {}, programs = file.programs ?? [];
  return [...steps(marks, file)].map(({ mark: m, weight, prev, got }) => {
    const incentiveRate = {};
    for (const [token, rate, start, end] of programs) if (start <= m.ts && m.ts < end) incentiveRate[token] = (incentiveRate[token] ?? 0n) + BigInt(rate);
    const p = {
      bucket: m.slot * STEP, blockNumber: m.block, blockTimestamp: m.ts,
      weight, voteSupply: weight, usable: prev !== null && usableHour(prev.weight, weight),
      weightFlow: null, feeYield: null, incentiveRate, incentiveYield: null, yieldPerWeight: null,
    };
    if (!prev) return p;
    p.weightFlow = weight - weightAt(prev.point, m.ts, slopes);
    p.feeYield = { [t0]: got(1), [t1]: got(2) };
    p.yieldPerWeight = {};
    p.incentiveYield = {};
    if (weight === 0n) return p;
    for (const [token, rate, start, end] of programs) {
      const lo = Math.max(start, prev.mark.ts), hi = Math.min(end, m.ts);
      if (hi > lo) p.incentiveYield[token] = (p.incentiveYield[token] ?? 0n) + (BigInt(rate) * BigInt(hi - lo) * 10n ** 6n) / weight;
    }
    for (const [token, v] of [...Object.entries(p.feeYield), ...Object.entries(p.incentiveYield)]) p.yieldPerWeight[token] = (p.yieldPerWeight[token] ?? 0n) + v * PER_HOUR;
    return p;
  });
}

const CORE = Object.fromEntries(["weight", "voteSupply", "weightFlow", "feeYield", "incentiveRate", "yieldPerWeight"].map((k) => [k, SERIES_META[k]]));
/** The series a five-minute point has; the ones that need every lock's booking are hourly only. */
export const FINE_META = Object.freeze({
  ...CORE,
  voteSupply: { ...CORE.voteSupply, class: "D", formula: "equal to weight at every mark (checked on chain when it is read)" },
  feeYield: { ...CORE.feeYield, class: "D", formula: "fees that came in for stakers since the mark before, booked by the rewards contract or not, per unit of weight" },
  yieldPerWeight: { ...CORE.yieldPerWeight, class: "D", formula: "(feeYield + sum(rate x active seconds since the mark before) x 1e6 / weight) x 12, so the unit stays per hour" },
});

/** Candles of a fine timeframe from finePoints(); `hours` of a candle counts its five-minute samples. */
export const fineCandles = (points, tf, meta = FINE_META) => aggregate(points, tf, meta, FINE_TIMEFRAMES[tf]);
