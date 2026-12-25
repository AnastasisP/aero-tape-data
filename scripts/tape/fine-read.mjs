// Reads every pool of every chain at each five-minute mark and writes the `fine` branch (lib/data/aero-v3/tape/fine.mjs says what a
// file holds). A mark is read at its own block whatever the hour the job runs, so a late or missed run delays the marks and loses
// none, as long as the endpoints still serve that block (about two days).
//   node scripts/tape/fine-read.mjs --dir <checkout of the branch> [--index <file or url>] [--chains base,ink] [--back <hours>] [--max <marks>]
// Files: v1/state.json; v1/<chain>/marks.json; v1/<chain>/<gauge>.json (today) and v1/<chain>/<day>/<gauge>.json (closed days);
// v1/<chain>/price/<token>.json; v1/raw/<chain>/<day>/<hour>.json.gz: what each mark read, as the contracts
// answered it, "<field of RAW>:<value>" for the fields that changed. The workflow moves closed raw days to a release and then deletes them.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseAbi } from "viem";
import { clPoolTapeAbi, leafStateAbi, poolTapeAbi, rewardsAbi } from "./abis.mjs";
import { firstBlocks, safeHead } from "./blocks.mjs";
import { clientForUrls, softMulticallAt, withRetry } from "./client.mjs";
import { loadChains, loadDeployments, rpcsFor } from "./registry-lib.mjs";
import { newSamples } from "./finePrices.mjs";
import { DAY_SLOTS, KEEP_DAYS, STEP, addMark, boundariesOf, packMarks, splitDays, unpackMarks, weightAt } from "../../lib/data/aero-v3/tape/fine.mjs";
import { steady } from "../../lib/data/aero-v3/tape/steady.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1]; };
const dir = arg("dir");
if (!dir) { console.error("usage: node scripts/tape/fine-read.mjs --dir <dir> [--index <file|url>] [--chains a,b] [--back <hours>] [--max <marks>]"); process.exit(2); }
const INDEX = arg("index", "https://raw.githubusercontent.com/AnastasisP/aero-tape-data/derived/derived/v1/index.json");
const only = arg("chains")?.split(",");
const back = Number(arg("back", "46"));
const most = Number(arg("max", "600"));
/** Marks read at once per chain, and calls in one request: a whole Base mark is nine requests. */
const AT_ONCE = Number(arg("at-once", "3"));
const CALLS = 400;
/** Seconds after which a block is taken as final where the node does not say (15 blocks on Ethereum). */
const SETTLED = 180;

const gaugeAbi = parseAbi(["function pendingFees() view returns (uint256, uint256)", "function gaugeFactory() view returns (address)", "function emissionCap(address) view returns (uint128)"]);
const v1 = (...p) => join(dir, "v1", ...p.map(String));
const readJson = (p) => (existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null);
const write = (p, body) => { mkdirSync(dirname(p), { recursive: true }); if (!existsSync(p) || readFileSync(p, "utf8") !== body) writeFileSync(p, body); };
const dayName = (day) => new Date(day * 86400_000).toISOString().slice(0, 10);
const text = (v) => (typeof v === "bigint" ? v.toString() : String(Number(v)));

const REWARDS = ["feeRewardPerVotingPower", "bufferedFees0", "bufferedFees1", "lastPendingFees0", "lastPendingFees1", "totalSupply"];
const CALLS_PER_GAUGE = 1 + REWARDS.length + 3;

/** The reads of one gauge, the same at every mark. */
function callsOf(leafVoter, g) {
  return [
    { address: leafVoter, abi: leafStateAbi, functionName: "gaugeStates", args: [g.gauge] },
    ...REWARDS.map((functionName) => ({ address: g.rewards, abi: rewardsAbi, functionName })),
    { address: g.gauge, abi: gaugeAbi, functionName: "pendingFees" },
    { address: g.factory, abi: gaugeAbi, functionName: "emissionCap", args: [g.gauge] },
    { address: g.tape, abi: g.poolType === "cl" ? clPoolTapeAbi : poolTapeAbi, functionName: "accumulators", args: [g.pool] },
  ];
}

/** The answers of one gauge as RAW (fine.mjs) and its supply; null when the gauge did not exist yet or a read failed at this block. */
function rawOf(r) {
  if (r.some((x) => !x.ok)) return null;
  const v = r.map((x) => x.value);
  const p = v[0][8], [acc0, acc1] = v[1], [pend0, pend1] = v[7];
  const t = Array.isArray(v[9]) ? { fee0: v[9][0], fee1: v[9][1], vol0: v[9][2], vol1: v[9][3], swaps: v[9][9] } : { fee0: v[9].cumulativeFee0, fee1: v[9].cumulativeFee1, vol0: v[9].cumulativeVolume0, vol1: v[9].cumulativeVolume1, swaps: v[9].swapCount };
  return { raw: [p.bias, p.slope, p.ts, p.permanentStakeBalance, acc0, acc1, v[2], v[3], v[4], v[5], pend0, pend1, v[8], t.fee0, t.fee1, t.vol0, t.vol1, t.swaps].map(text), supply: v[6] };
}

const inTurn = async (n, items, work) => { let k = 0; await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (k < items.length) { const i = k++; await work(items[i], i); } })); };

async function readChain(chain, index, files) {
  const id = chain.chainId, t0 = Date.now(), client = clientForUrls(chain, rpcsFor(chain), steady(rpcsFor(chain), Date.now, 30_000));
  const leafVoter = files[`leaf-${chain.slug}.json`].addresses.leafVoter;
  const entry = index.chains[id];
  const gauges = Object.entries(entry.gauges).flatMap(([gauge, g]) => { const lp = entry.lp?.[gauge]; return lp?.tape && g.rewards ? [{ gauge, rewards: g.rewards, tokens: [g.token0, g.token1], pool: lp.pool, poolType: lp.poolType, tape: lp.tape, programs: g.programs ?? [] }] : []; });

  const marksFile = readJson(v1(id, "marks.json"));
  const marks = marksFile ? unpackMarks(marksFile) : [];
  const head = await withRetry(() => safeHead(client));
  // some nodes answer "safe" with the latest block: never closer to now than SETTLED
  const newest = Math.floor(Math.min(Number(head.timestamp), Date.now() / 1000 - SETTLED) / STEP);
  // from the last mark on; after a stop longer than the endpoints remember, from where they still answer (the gap stays a gap)
  const cursor = Math.max(marks.at(-1)?.slot ?? 0, newest - Math.round((back * 3600) / STEP) - 1);
  const slots = Array.from({ length: Math.min(newest - cursor, most) }, (_, i) => cursor + 1 + i);
  const behind = newest - cursor - slots.length;
  if (!slots.length) return { marks: marks.length, read: 0, newest: cursor, behind };

  const recs = new Map(gauges.map((g) => [g.gauge, readJson(v1(id, `${g.gauge}.json`))]));
  const factories = await softMulticallAt(client, head.number, gauges.map((g) => ({ address: g.gauge, abi: gaugeAbi, functionName: "gaugeFactory" })), CALLS);
  const live = gauges.filter((g, i) => { g.factory = factories[i].ok ? factories[i].value : null; return g.factory; });
  const calls = live.flatMap((g) => callsOf(leafVoter, g));

  // the block of each mark: from the last one read, or from a block well before the first
  let lo = marks.at(-1)?.slot === cursor ? { number: BigInt(marks.at(-1).block), timestamp: BigInt(marks.at(-1).ts) } : null;
  for (let far = 1.05; !lo; far *= 1.4) {
    // block times differ between a chain's quiet and busy hours, so the first guess can fall short
    const a = await withRetry(() => client.getBlock({ blockNumber: head.number - 1000n }));
    const perBlock = Number(head.timestamp - a.timestamp) / 1000;
    const b = await withRetry(() => client.getBlock({ blockNumber: head.number - BigInt(Math.ceil(((Number(head.timestamp) - slots[0] * STEP) / perBlock) * far)) - 100n }));
    if (Number(b.timestamp) < slots[0] * STEP) lo = b;
    else if (far > 10) throw new Error(`no block before the first mark (${b.number})`);
  }
  const boundary = await firstBlocks(client, slots.map((s) => s * STEP), lo, head, 8, (blockNumber) => withRetry(() => client.getBlock({ blockNumber })));
  const tBlocks = Date.now() - t0;

  const got = new Array(slots.length);
  await inTurn(AT_ONCE, slots, async (slot, i) => {
    const res = await withRetry(() => softMulticallAt(client, boundary[i].number, calls, CALLS));
    got[i] = live.map((_, k) => rawOf(res.slice(k * CALLS_PER_GAUGE, (k + 1) * CALLS_PER_GAUGE)));
  });
  const tReads = Date.now() - t0 - tBlocks;

  // in order: each mark after the one before it
  const supplies = new Map(), slopes = new Map(gauges.map((g) => [g.gauge, recs.get(g.gauge)?.slopes ?? {}])), odd = [], negative = [], rawByHour = new Map();
  let unread = 0;
  for (const [i, slot] of slots.entries()) {
    const ts = Number(boundary[i].timestamp), prevTs = marks.at(-1)?.ts ?? null;
    const changed = {};
    await readSlopes(client, boundary[i].number, leafVoter, live.map((g, k) => ({ gauge: g.gauge, points: [got[i][k] && [slot, ...got[i][k].raw.slice(0, 4)], recs.get(g.gauge)?.points.at(-1)].filter(Boolean) })), ts, slopes);
    for (const [k, g] of live.entries()) {
      const now = got[i][k], rec = recs.get(g.gauge), known = slopes.get(g.gauge) ?? {};
      if (!now) {
        if (rec) throw new Error(`${g.gauge} not read at ${slot}`);
        unread++; // not created yet at this block
        continue;
      }
      if (weightAt([slot, ...now.raw.slice(0, 4)], ts, known) !== now.supply) odd.push(`${g.gauge}@${slot}`);
      const next = addMark(rec, slot, now.raw, supplies.get(g.gauge) ?? (rec ? weightAt(rec.points.at(-1), prevTs, known) : 0n), now.supply);
      if (next !== rec) {
        if (rec && next.rows.length > rec.rows.length && next.rows.at(-1).slice(1, 3).some((v) => v.startsWith("-"))) negative.push(`${g.gauge}@${slot} ${next.rows.at(-1).slice(1, 3)}`);
        recs.set(g.gauge, { ...next, tokens: g.tokens });
        changed[g.gauge] = now.raw.flatMap((v, f) => (v === rec?.last[f] ? [] : [`${f}:${v}`])).join(" ");
      }
      supplies.set(g.gauge, now.supply);
    }
    marks.push({ slot, ts, block: Number(boundary[i].number) });
    const hour = Math.floor((slot * STEP) / 3600);
    rawByHour.set(hour, [...(rawByHour.get(hour) ?? []), { slot, block: Number(boundary[i].number), ts, gauges: changed }]);
  }

  const today = Math.floor(marks.at(-1).slot / DAY_SLOTS), first = (today - KEEP_DAYS) * DAY_SLOTS;
  await addPrograms(client, head.number, live, recs, first * STEP);
  for (const g of live) {
    const rec = recs.get(g.gauge);
    if (!rec) continue;
    const { head: h, closed } = splitDays({ ...rec, slopes: slopes.get(g.gauge) ?? {} }, today);
    for (const { day, file } of closed) write(v1(id, dayName(day), `${g.gauge}.json`), JSON.stringify({ v: 1, ...file }));
    write(v1(id, `${g.gauge}.json`), JSON.stringify({ v: 1, ...h, days: (h.days ?? []).filter((d) => d >= today - KEEP_DAYS) }));
  }
  for (const name of readdirSync(v1(id))) if (/^\d{4}-\d\d-\d\d$/.test(name) && name < dayName(today - KEEP_DAYS)) rmSync(v1(id, name), { recursive: true });
  const kept = marks.filter((m) => m.slot >= first);
  write(v1(id, "marks.json"), JSON.stringify({ v: 1, step: STEP, ...packMarks(kept) }));
  for (const [hour, rows] of rawByHour) {
    const at = new Date(hour * 3600_000).toISOString(), p = v1("raw", id, at.slice(0, 10), `${at.slice(11, 13)}.json.gz`);
    const old = existsSync(p) ? JSON.parse(gunzipSync(readFileSync(p)).toString()) : [];
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, gzipSync(JSON.stringify([...old, ...rows]), { level: 9 }));
  }
  return { marks: kept.length, read: slots.length, newest: marks.at(-1).slot, behind, gauges: live.length, unread, odd: odd.length, oddFirst: odd[0], negative: negative.length, negativeFirst: negative.slice(0, 3), headLag: Math.round(Date.now() / 1000 - Number(head.timestamp)), s: [tBlocks, tReads, Date.now() - t0 - tBlocks - tReads].map((x) => Math.round(x / 1000)) };
}

/** What each gauge's slope loses at the week boundaries its points cross up to `ts`: read once, all gauges in one go, into `slopes`. */
async function readSlopes(client, block, leafVoter, wanted, ts, slopes) {
  const want = wanted.flatMap(({ gauge, points }) => [...new Set(points.flatMap((p) => boundariesOf(p, ts)))].filter((b) => slopes.get(gauge)?.[b] === undefined).map((b) => [gauge, b]));
  if (!want.length) return;
  const res = await withRetry(() => softMulticallAt(client, block, want.map((args) => ({ address: leafVoter, abi: leafStateAbi, functionName: "gaugeSlopeChanges", args })), CALLS));
  want.forEach(([gauge, b], i) => { if (!res[i].ok) throw new Error(`slope change of ${gauge} at ${b} not read`); slopes.set(gauge, { ...slopes.get(gauge), [b]: res[i].value.toString() }); });
}

/** The incentive programs that ran in the kept window, with the rate the contract pays by: [token, rate, start, end, id]. */
async function addPrograms(client, block, live, recs, from) {
  const want = live.flatMap((g) => { const have = new Set((recs.get(g.gauge)?.programs ?? []).map((p) => p[4])); return recs.has(g.gauge) && recs.get(g.gauge) ? g.programs.filter((p) => p.end > from && !have.has(p.programId)).map((p) => ({ g, p })) : []; });
  const res = want.length ? await softMulticallAt(client, block, want.map(({ g, p }) => ({ address: g.rewards, abi: rewardsAbi, functionName: "incentive", args: [BigInt(p.programId)] })), CALLS) : [];
  want.forEach(({ g, p }, i) => { if (!res[i].ok) return; const r = recs.get(g.gauge), x = res[i].value; recs.set(g.gauge, { ...r, programs: [...(r.programs ?? []), [x.token.toLowerCase(), x.rate.toString(), Number(x.start), Number(x.end), p.programId]] }); });
  for (const g of live) { const r = recs.get(g.gauge); if (r?.programs?.some((p) => p[3] <= from - 86400)) recs.set(g.gauge, { ...r, programs: r.programs.filter((p) => p[3] > from) }); }
}

const index = INDEX.startsWith("http") ? await withRetry(async () => { const r = await fetch(INDEX); if (!r.ok) throw new Error(`index: HTTP ${r.status}`); return r.json(); }) : readJson(INDEX);
const files = loadDeployments().files;
const chains = loadChains().filter((c) => (!only || only.includes(c.slug)) && index.chains[c.chainId]);
const state = readJson(v1("state.json")) ?? { v: 1, step: STEP, chains: {} };
const t0 = Date.now();
await Promise.all(chains.map(async (chain) => {
  try {
    const r = await readChain(chain, index, files);
    state.chains[chain.chainId] = { slug: chain.slug, newest: r.newest * STEP, marks: r.marks, behind: r.behind, ok: true };
    console.log(chain.slug.padEnd(10), JSON.stringify(r));
  } catch (e) {
    // the chain's files stay as they were: the next run reads the same marks again
    state.chains[chain.chainId] = { ...state.chains[chain.chainId], slug: chain.slug, ok: false, error: String(e.shortMessage ?? e.message ?? e).slice(0, 160) };
    console.error(chain.slug.padEnd(10), "FAILED", String(e.stack ?? e).slice(0, 600));
  }
}));
if (!process.argv.includes("--no-prices")) {
  const now = Math.floor(Date.now() / 1000), oldest = now - (KEEP_DAYS + 1) * 86400;
  const tokens = chains.flatMap((c) => Object.keys(index.chains[c.chainId].tokens).map((t) => ({ key: `${c.slug}:${t.toLowerCase()}`, path: v1(c.chainId, "price", `${t.toLowerCase()}.json`) }))).map((t) => ({ ...t, rec: readJson(t.path) }));
  const { got, failed, requests } = await newSamples(tokens, now - back * 3600, now);
  for (const t of tokens) { const rec = got.get(t.key); if (rec) write(t.path, JSON.stringify({ v: 1, ...rec, s: rec.s.filter(([at]) => at >= oldest) })); }
  const priced = tokens.filter((t) => (got.get(t.key) ?? t.rec)?.s.at(-1)[0] >= now - 1800).length;
  state.prices = { provider: "defillama", tokens: tokens.length, priced, changed: got.size, failed, newest: Math.max(0, ...tokens.map((t) => (got.get(t.key) ?? t.rec)?.s.at(-1)[0] ?? 0)) };
  console.log("prices    ", JSON.stringify({ ...state.prices, requests }));
}
state.generatedAt = Math.floor(Date.now() / 1000);
write(v1("state.json"), JSON.stringify(state));
console.log(`done in ${Math.round((Date.now() - t0) / 1000)} s`);
process.exit(chains.every((c) => state.chains[c.chainId].ok) ? 0 : 1);
