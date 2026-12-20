/**
 * R-STAT1 plus the collapse rule: an hour is usable when the previous sample held at least 1 weight of supply and the
 * hour did not start a fall of more than 99% of that supply. A per-weight amount of an hour whose supply all but
 * vanished is the reward over an empty pool, not a rate anyone earned: on 2026-11-19 one Base pool's supply went from
 * 1.9M to 243 within one hour and its USDC yield per weight read 1.3e5 wei per wei, which made the market rate 1.3e15%.
 */
export const USABLE_SUPPLY = 10n ** 18n;
export const COLLAPSE_FACTOR = 100n;

export function usableHour(prevSupply, supply) {
  return prevSupply >= USABLE_SUPPLY && supply * COLLAPSE_FACTOR >= prevSupply;
}
