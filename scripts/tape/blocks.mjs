// Block lookup by time. A tape sample for hour H is read at the FIRST block whose
// timestamp is >= H, so the sample is reproducible from (chainId, blockNumber) alone.

/** Head block at the "safe" tag (reorg-resistant), latest as fallback for RPCs without it. */
export async function safeHead(client) {
  try {
    return await client.getBlock({ blockTag: "safe" });
  } catch {
    return client.getBlock({ blockTag: "latest" });
  }
}

/**
 * Smallest block number n with timestamp(n) >= ts.
 * Invariant during the search: timestamp(lo) < ts <= timestamp(hi).
 *
 * @param client viem public client
 * @param ts     target unix seconds
 * @param lo     a block with timestamp < ts ({ number, timestamp }, bigint fields)
 * @param hi     a block with timestamp >= ts
 */
export async function firstBlockAtOrAfter(client, ts, lo, hi) {
  const target = BigInt(ts);
  if (hi.timestamp < target) throw new Error(`hi block ${hi.number} is before ${ts}`);
  if (lo.timestamp >= target) return lo;
  let step = 0;
  while (hi.number - lo.number > 1n) {
    let guess;
    // Alternate interpolation (fast on regular block times) with bisection (bounded worst case).
    if (step++ % 2 === 0 && hi.timestamp > lo.timestamp) {
      guess = lo.number + ((target - lo.timestamp) * (hi.number - lo.number)) / (hi.timestamp - lo.timestamp);
    } else {
      guess = (lo.number + hi.number) / 2n;
    }
    if (guess <= lo.number) guess = lo.number + 1n;
    if (guess >= hi.number) guess = hi.number - 1n;
    const b = await client.getBlock({ blockNumber: guess });
    if (b.timestamp >= target) hi = b;
    else lo = b;
  }
  return hi;
}

/**
 * The same for many moments in rising order. Every block seen narrows the search of all of them: 25 marks on a chain with ten blocks
 * a second took 74 s one by one (2026-12-25).
 */
export async function firstBlocks(client, targets, lo, hi, atOnce = 8, read = (n) => client.getBlock({ blockNumber: n })) {
  const known = [lo, hi];
  const out = new Array(targets.length);
  if (targets.length && hi.timestamp < BigInt(targets.at(-1))) throw new Error(`hi block ${hi.number} is before ${targets.at(-1)}`);
  if (targets.length && lo.timestamp >= BigInt(targets[0])) throw new Error(`lo block ${lo.number} is not before ${targets[0]}`);
  const place = (target) => { let a = 0, b = known.length; while (a < b) { const m = (a + b) >> 1; if (known[m].timestamp < target) a = m + 1; else b = m; } return a; };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(atOnce, targets.length) }, async () => {
    for (let i = next++; i < targets.length; i = next++) {
      const target = BigInt(targets[i]);
      for (let step = 0; ; step++) {
        const at = place(target), a = known[at - 1], b = known[at];
        if (b.number - a.number <= 1n) { out[i] = b; break; }
        // interpolation finds the neighbourhood, bisection the first of the blocks that share a second
        let guess = step % 2 === 0 && b.timestamp > a.timestamp ? a.number + ((target - a.timestamp) * (b.number - a.number)) / (b.timestamp - a.timestamp) : (a.number + b.number) / 2n;
        if (guess <= a.number) guess = a.number + 1n;
        if (guess >= b.number) guess = b.number - 1n;
        const seen = await read(guess);
        const k = known.findIndex((x) => x.number >= seen.number);
        if (known[k].number !== seen.number) known.splice(k, 0, { number: seen.number, timestamp: seen.timestamp });
      }
    }
  }));
  return out;
}
