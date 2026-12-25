// Block lookup by time. A tape sample for hour H is read at the FIRST block whose
// timestamp is >= H, so the sample is reproducible from (chainId, blockNumber) alone.

/** Head block at the "safe" tag (reorg-resistant), latest as fallback for RPCs without it. */
export async function safeHead(client) {
  const age = client.chain?.custom?.settledAfter;
  if (age) return aged(client, age);
  try {
    return await client.getBlock({ blockTag: "safe" });
  } catch {
    return client.getBlock({ blockTag: "latest" });
  }
}

/**
 * A chain that sends its blocks to its parent chain about once an hour (chains.json `settledAfter`, seconds) says "safe" up to an
 * hour late, so its hours came one or two behind the others. There the newest block of that age is taken: the chain has one
 * sequencer, and the audit reads a whole random hour again at its block, so a block that changed afterwards is seen.
 */
async function aged(client, age) {
  const safe = await client.getBlock({ blockTag: "safe" }).catch(() => client.getBlock({ blockNumber: 0n }));
  const latest = await client.getBlock({ blockTag: "latest" });
  const ts = Number(latest.timestamp) - age;
  return Number(safe.timestamp) >= ts ? safe : firstBlockAtOrAfter(client, ts, safe, latest);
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

/** The same for many moments at once. */
export { firstBlocks } from "../../lib/data/aero-v3/tape/blockAt.mjs";
