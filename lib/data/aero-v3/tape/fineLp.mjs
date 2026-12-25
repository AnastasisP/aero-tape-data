// The pool's own side of the five-minute tape: trading volume, swap fees and swaps between two marks (what swappers did and paid, never
// staker revenue and never added to it, goal §13). Same stored rows as fine.mjs, in the shape deriveLpHourly gives for hours.
import { STEP, FINE_TIMEFRAMES, steps } from "./fine.mjs";
import { aggregate } from "./series.mjs";
import { LP_SERIES_META, LP_SIDE_LABEL } from "./lpSeries.mjs";

export { LP_SIDE_LABEL };

/**
 * A flow is null on the first mark, after an unread one, and where the pool's counter went back.
 * @param {import("./fine.mjs").Mark[]} marks
 * @param {import("./fine.mjs").FineRecord} file the pool's record, its days joined
 * @returns {Array<{ bucket: number, blockNumber: number, blockTimestamp: number, poolVolume: Record<string, bigint> | null, poolSwapFees: Record<string, bigint> | null, poolSwaps: bigint | null }>}
 */
export function fineLpPoints(marks, file) {
  const [t0, t1] = file.tokens;
  return [...steps(marks, file)].map(({ mark: m, prev, got }) => {
    const pair = (i) => (prev && got(i) !== null && got(i + 1) !== null ? { [t0]: got(i), [t1]: got(i + 1) } : null);
    return { bucket: m.slot * STEP, blockNumber: m.block, blockTimestamp: m.ts, poolVolume: pair(3), poolSwapFees: pair(5), poolSwaps: prev ? got(7) : null };
  });
}

export const FINE_LP_META = Object.freeze(Object.fromEntries(["poolVolume", "poolSwapFees", "poolSwaps"].map((k) => [k, LP_SERIES_META[k]])));

/** Candles of a fine timeframe; `hours` of a candle counts its five-minute samples. */
export const fineLpCandles = (points, tf) => aggregate(points, tf, FINE_LP_META, FINE_TIMEFRAMES[tf]);
