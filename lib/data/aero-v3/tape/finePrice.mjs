// A token's dollar price at a five-minute mark, from the provider's own samples (class P). Pure, shared by the reader and the page.
/** The hourly tape's bar for a price (volumeUsd.ts). */
export const MIN_CONFIDENCE = 0.9;
/** A sample further than this from the mark is not a price of that mark: no value, never a held one. */
export const PRICE_REACH = 900;

/** Nine digits: far under what any screen shows, and a third of the size of what the provider sends. */
const digits = (p) => Number(p.toPrecision(9));

/** The record with the samples it did not have, oldest first; the same object when there is nothing new. */
export function addSamples(rec, about, prices) {
  const have = new Map((rec?.s ?? []).map(([t, p]) => [t, p]));
  const before = have.size;
  for (const { timestamp, price } of prices) if (Number.isFinite(price) && price > 0 && !have.has(timestamp)) have.set(timestamp, digits(price));
  if (have.size === before) return rec ?? null;
  return { ...rec, ...about, s: [...have].sort((a, b) => a[0] - b[0]) };
}

/** The sample nearest to `at`, the earlier of two as near; null when none is within reach. */
export function priceNear(samples, at, reach = PRICE_REACH) {
  let lo = 0, hi = samples.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (samples[mid][0] <= at) lo = mid + 1; else hi = mid; }
  const before = samples[lo - 1], after = samples[lo];
  const best = !before ? after : !after ? before : at - before[0] <= after[0] - at ? before : after;
  return best && Math.abs(best[0] - at) <= reach ? { price: best[1], timestamp: best[0] } : null;
}
