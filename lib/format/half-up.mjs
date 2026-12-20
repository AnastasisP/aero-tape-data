/**
 * STD-NUM 2 (S717/S718, S733): `value` divided by `unit` (above zero) and rounded half up, away from zero for a negative:
 * roundHalfUp(1_234_567n, 100n) is 12346n, roundHalfUp(-1_234_550n, 100n) is -12346n. The one place a bigint divide rounds.
 * Plain JS so the .mjs under lib/data (run by node with no @/ alias, scripts/tape) imports the same line the page runs;
 * lib/format/tape.ts re-exports it.
 * @param {bigint} value
 * @param {bigint} unit
 * @returns {bigint}
 */
export function roundHalfUp(value, unit) {
  const abs = value < 0n ? -value : value;
  const q = (abs * 2n + unit) / (2n * unit); // exact half for any unit, odd or a power of ten
  return value < 0n ? -q : q;
}
