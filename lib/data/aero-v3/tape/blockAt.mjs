// The first block at or after many moments. Every block seen narrows the search of all of them: 25 marks on a chain with ten blocks a
// second took 74 s one search each (2026-12-25). Shared by the five-minute reader and the page.

/**
 * @typedef {{ number: bigint, timestamp: bigint }} BlockAt
 * @param {number[]} targets unix seconds, rising
 * @param {BlockAt} lo a block before the first target
 * @param {BlockAt} hi a block at or after the last
 * @param {(n: bigint) => Promise<BlockAt>} read
 * @param {number} [atOnce]
 * @returns {Promise<BlockAt[]>}
 */
export async function firstBlocks(targets, lo, hi, read, atOnce = 8) {
  /** @type {BlockAt[]} */
  const known = [lo, hi];
  const out = new Array(targets.length);
  if (!targets.length) return out;
  if (hi.timestamp < BigInt(targets[targets.length - 1])) throw new Error(`block ${hi.number} is before ${targets[targets.length - 1]}`);
  if (lo.timestamp >= BigInt(targets[0])) throw new Error(`block ${lo.number} is not before ${targets[0]}`);
  /** @param {bigint} target */
  const place = (target) => { let a = 0, b = known.length; while (a < b) { const m = (a + b) >> 1; if (known[m].timestamp < target) a = m + 1; else b = m; } return a; };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, targets.length) }, async () => {
    for (let i = next++; i < targets.length; i = next++) {
      const target = BigInt(targets[i]);
      /** @type {BlockAt | null} */
      let seen = null;
      for (let step = 0; ; step++) {
        const at = place(target), a = known[at - 1], b = known[at];
        if (b.number - a.number <= 1n) { out[i] = b; break; }
        // by the clock, which is exact where blocks are even; then the block next to it; then by halves, for blocks that share a second
        let guess = step % 3 === 0 && b.timestamp > a.timestamp ? a.number + ((target - a.timestamp) * (b.number - a.number)) / (b.timestamp - a.timestamp)
          : step % 3 === 1 && seen ? (seen.timestamp >= target ? seen.number - 1n : seen.number + 1n)
          : (a.number + b.number) / 2n;
        if (guess <= a.number) guess = a.number + 1n;
        if (guess >= b.number) guess = b.number - 1n;
        const { number, timestamp } = await read(guess);
        seen = { number, timestamp };
        const k = known.findIndex((x) => x.number >= number);
        if (known[k].number !== number) known.splice(k, 0, seen);
      }
    }
  }));
  return out;
}
