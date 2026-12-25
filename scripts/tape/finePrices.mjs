// The five-minute tape's dollar prices (class P): DefiLlama's own samples, about one every five minutes per token, kept with the time
// the provider gave them. A token the provider has no confident price for has no file: never a held or guessed price.
import { PRICE_PROVIDER } from "./prices.mjs";
import { STEP } from "../../lib/data/aero-v3/tape/fine.mjs";
import { MIN_CONFIDENCE, addSamples } from "../../lib/data/aero-v3/tape/finePrice.mjs";

/** The provider answers at most 500 points in one request, over all its tokens. */
const POINTS = 480;
/** How far from an asked moment a sample may lie. The provider's own default at this step (30 s) misses a third of them. */
const SEARCH = 1200;
const AT_ONCE = 6;
const TOKENS = 40;

async function chart(keys, start, span) {
  const url = `https://coins.llama.fi/chart/${keys.join(",")}?start=${start}&span=${span}&period=5m&searchWidth=${SEARCH}`;
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "user-agent": "aero-tape" }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).coins ?? {};
    } catch (err) {
      if (attempt >= 4) throw err;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}

/**
 * New samples of every token since its last one.
 * @param tokens [{ key: "<slug>:<address>", rec: the token's record or null }]
 * @returns {{ got: Map<string, object>, failed: number }} the records that changed
 */
export async function newSamples(tokens, from, now) {
  // tokens that stopped at the same moment are asked together
  const groups = new Map();
  for (const t of tokens) {
    const start = Math.max(from, t.rec ? Math.floor(t.rec.s.at(-1)[0] / STEP) * STEP : from);
    groups.set(start, [...(groups.get(start) ?? []), t]);
  }
  const jobs = [];
  for (const [start, list] of groups) {
    const steps = Math.floor((now - start) / STEP) + 1;
    const per = Math.max(1, Math.min(TOKENS, Math.floor(POINTS / Math.min(steps, POINTS))));
    for (let i = 0; i < list.length; i += per) for (let s = 0; s < steps; s += POINTS) jobs.push({ list: list.slice(i, i + per), start: start + s * STEP, span: Math.min(POINTS, steps - s) });
  }
  const got = new Map(tokens.map((t) => [t.key.toLowerCase(), t.rec]));
  const changed = new Set();
  let k = 0, failed = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (k < jobs.length) {
      const job = jobs[k++];
      const coins = await chart(job.list.map((t) => t.key), job.start, job.span).catch(() => null);
      if (!coins) { failed += job.list.length; continue; } // the next run asks from the same moment
      for (const [name, c] of Object.entries(coins)) {
        const key = name.toLowerCase();
        if (!got.has(key) || (c.confidence ?? 0) < MIN_CONFIDENCE || typeof c.decimals !== "number") continue;
        const rec = addSamples(got.get(key), { provider: PRICE_PROVIDER, symbol: c.symbol, decimals: c.decimals }, c.prices ?? []);
        if (rec !== got.get(key)) { got.set(key, rec); changed.add(key); }
      }
    }
  }));
  return { got: new Map([...changed].map((key) => [key, got.get(key)])), failed, requests: jobs.length };
}
