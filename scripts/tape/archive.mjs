// The tape archiver (A3). One run = for each chain, every complete hour after the
// chain's cursor, read at the first block >= that hour, appended to the store.
//   node scripts/tape/archive.mjs --out <dir> [--max-hours 48] [--chains base,arc]
// First run starts at Minter.ACTIVATION_TIMESTAMP (read on-chain), or at the chain's own firstHour (chains.json). A missed run is
// healed by the next one (archive-state reads at past blocks), up to --max-hours
// per chain per run. A chain whose RPC fails keeps the hours already written and is
// recorded as failed in state/all/run.json (data state Frozen); the other chains
// carry on and the run exits 0. Only a run where every chain fails exits 1
// (operator 2026-10-23: one chain's RPC must not fail the run).
import { firstHourOf, loadChains, loadDeployments } from "./registry-lib.mjs";
import { clientFor, withRetry } from "./client.mjs";
import { firstBlockAtOrAfter, safeHead } from "./blocks.mjs";
import { readHourSnapshot } from "./snapshot.mjs";
import { TapeStore } from "./store.mjs";
import { beyondFloor, readOrGap } from "./gaps.mjs";
import { pastMeasuredReach } from "../../lib/data/aero-v3/tape/reach.mjs";
import { rootStateAbi } from "./abis.mjs";
import { allocationRows, readLeafAllocations, readLeafTokenStates, readRootTokenChains, tokenStateRows } from "./allocations.mjs";
import { SCHEMA_VERSION } from "./snapshot.mjs";
import { readClLiquidity, readPoolStates } from "./pools.mjs";
import { readMigrationState } from "./migration.mjs";
import { readTokenTiers, tokenTierRows } from "./tiers.mjs";

const HOUR = 3600;
/** Hours back every registry RPC serves state for (chains.json, checked at 47h). */
const RING_HOURS = 48;
/** Pause before the one retry pass of chains whose run failed (A56). */
const RETRY_PAUSE_S = Number(process.env.TAPE_RETRY_PAUSE_S ?? 60);

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

const out = arg("out");
if (!out) {
  console.error("usage: node scripts/tape/archive.mjs --out <dir> [--max-hours 48] [--max-minutes 30] [--chains a,b]");
  process.exit(2);
}
const maxHours = Number(arg("max-hours", "48"));
const only = arg("chains")?.split(",");
// A run must reach its verify and push steps inside the job timeout, or all its work is lost (2026-10-29 on:
// 48 Base hours take over 55 min). No new hour starts after the budget; a read still hanging HARD_STOP_MIN
// later is abandoned (it has written nothing: an hour is appended only once it is read whole).
const budgetMs = Number(arg("max-minutes", "0")) * 60_000;
const HARD_STOP_MIN = 6;
const startedAt = Date.now();
const withinBudget = () => !budgetMs || Date.now() - startedAt < budgetMs;
let abandoned = false;

const chains = loadChains().filter((c) => !only || only.includes(c.slug));
const { files } = loadDeployments();
// The archiver opens from the manifest and the watermark alone (DATA-INTEGRITY item 2): history is audited after the push.
const store = new TapeStore(out, { verify: false });
for (const r of store.repairs) console.log(`repair ${r}`);

// Activation is read once from the root chain's Minter, never hardcoded.
const root = loadChains().find((c) => c.role === "root");
const activation = Number(
  await clientFor(root).readContract({
    address: files[`root-${root.slug}.json`].addresses.minter,
    abi: rootStateAbi,
    functionName: "ACTIVATION_TIMESTAMP",
  }),
);

// Root token -> chains, per hour, shared by the chain loops (one root read per hour).
const rootClient = clientFor(root);
const rootHead = await safeHead(rootClient);
let rootLo = await rootClient.getBlock({ blockNumber: 0n });
const rootTokens = new Map();
function rootTokenChains(hour) {
  if (!rootTokens.has(hour)) {
    rootTokens.set(
      hour,
      withRetry(async () => {
        const b = await firstBlockAtOrAfter(rootClient, hour, rootLo, rootHead);
        if (b.number > rootLo.number) rootLo = b;
        return readRootTokenChains(rootClient, files[`root-${root.slug}.json`], b.number);
      }),
    );
  }
  return rootTokens.get(hour);
}

/**
 * Booked allocations of one chain-hour: root-listed tokens for this chain plus every token
 * already seen here. Returns the rows to append and the new state.
 */
async function allocationHour(store, chain, client, hour, block) {
  const tokenChains = await rootTokenChains(hour);
  const prevState = store.readState(chain.chainId, "allocations");
  const prev = prevState ? new Map(Object.entries(prevState.legs)) : null;
  const ids = new Set([...tokenChains].filter(([, cs]) => cs.includes(chain.chainId)).map(([id]) => id));
  for (const key of prev?.keys() ?? []) ids.add(key.split(":")[0]);
  const next = await withRetry(() => readLeafAllocations(client, files[`leaf-${chain.slug}.json`].addresses.leafVoter, block.number, ids));
  const prov = { schemaVersion: SCHEMA_VERSION, chainId: chain.chainId, blockNumber: Number(block.number), blockTimestamp: Number(block.timestamp), bucket: hour, source: "chain", class: "E" };
  return { rows: allocationRows(prov, prev, next), next };
}

/**
 * Leaf token states (A26) of one chain-hour: the same token set the allocations read
 * (root-listed for this chain plus tokens already seen here).
 */
async function tokenStateHour(store, chain, client, hour, block) {
  const tokenChains = await rootTokenChains(hour);
  const prevState = store.readState(chain.chainId, "token-states");
  const prev = prevState ? new Map(Object.entries(prevState.tokens)) : null;
  const ids = new Set([...tokenChains].filter(([, cs]) => cs.includes(chain.chainId)).map(([id]) => id));
  for (const id of prev?.keys() ?? []) ids.add(id);
  const next = await withRetry(() => readLeafTokenStates(client, files[`leaf-${chain.slug}.json`].addresses.leafVoter, block.number, ids));
  const prov = { schemaVersion: SCHEMA_VERSION, chainId: chain.chainId, blockNumber: Number(block.number), blockTimestamp: Number(block.timestamp), bucket: hour, source: "chain", class: "E" };
  return { rows: tokenStateRows(prov, prev, next), next };
}

/**
 * LP-side pool context (A28) of one chain-hour, for every gauge in the archived registry.
 * A gauge first seen this hour joins from the next hour (the registry is saved with the hour).
 */
async function poolHour(store, chain, client, hour, block) {
  const prov = { schemaVersion: SCHEMA_VERSION, chainId: chain.chainId, blockNumber: Number(block.number), blockTimestamp: Number(block.timestamp), bucket: hour, source: "chain", class: "E" };
  const { rows } = await withRetry(() => readPoolStates(client, block.number, prov, store.gauges(chain.chainId)));
  return { rows, next: null };
}

/** CL pool in-range and staked liquidity (A31) of one chain-hour; context, LP-side. */
async function clLiquidityHour(store, chain, client, hour, block) {
  const prov = { schemaVersion: SCHEMA_VERSION, chainId: chain.chainId, blockNumber: Number(block.number), blockTimestamp: Number(block.timestamp), bucket: hour, source: "chain", class: "E" };
  const { rows } = await withRetry(() => readClLiquidity(client, block.number, prov, store.gauges(chain.chainId)));
  return { rows, next: null };
}

/** v2 -> v3 migration progress (A33), root chain only (leaf chains: no rows). */
async function migrationHour(store, chain, client, hour, block) {
  const prov = { schemaVersion: SCHEMA_VERSION, chainId: chain.chainId, blockNumber: Number(block.number), blockTimestamp: Number(block.timestamp), bucket: hour, source: "chain", class: "E" };
  return { rows: await withRetry(() => readMigrationState(client, files, chain, block.number, prov)), next: null };
}

/** Token tiers (A35) of every archived token on this chain, delta rows. */
async function tokenTierHour(store, chain, client, hour, block) {
  const prevState = store.readState(chain.chainId, "token-tiers");
  const prev = prevState ? new Map(Object.entries(prevState.tiers)) : null;
  const registry = files[`leaf-${chain.slug}.json`].addresses.tokenRegistry;
  const next = await withRetry(() => readTokenTiers(client, registry, block.number, store.tokens(chain.chainId)));
  const prov = { schemaVersion: SCHEMA_VERSION, chainId: chain.chainId, blockNumber: Number(block.number), blockTimestamp: Number(block.timestamp), bucket: hour, source: "chain", class: "E" };
  return { rows: tokenTierRows(prov, prev, next), next };
}

const ALLOC = "allocation-change";
const TOKENS = "token-leaf-state";
const POOLS = "pool-state";
const CL = "cl-liquidity";
const MIGRATION = "migration-state";
const TIERS = "token-tier";
/**
 * Metrics added after a chain's first hour, each with its own cursor. A core metric
 * backfills from activation; LP-side context (`since: "ring"`) from the start of the 48h
 * ring at its first run, because older state is not served by every public RPC (drpc
 * Robinhood: "Unknown state", 2026-10-26) and a failing backfill would freeze the chain;
 * `since: "now"` starts at the next hour with no backfill (drpc Robinhood also failed
 * 36h-old reads for every retry of the A31 backfill).
 */
const LATE_METRICS = [
  { metric: ALLOC, state: "allocations", read: allocationHour, save: (next) => ({ legs: Object.fromEntries(next) }) },
  { metric: TOKENS, state: "token-states", read: tokenStateHour, save: (next) => ({ tokens: Object.fromEntries(next) }) },
  { metric: POOLS, state: "pool-states", read: poolHour, save: () => ({}), since: "ring" },
  { metric: CL, state: "cl-liquidity", read: clLiquidityHour, save: () => ({}), since: "now" },
  { metric: MIGRATION, state: "migration-state", read: migrationHour, save: () => ({}), rootOnly: true },
  { metric: TIERS, state: "token-tiers", read: tokenTierHour, save: (next) => ({ tiers: Object.fromEntries(next) }), since: "now" },
];
let failed = false;
const runStatus = {}; // chainId -> { ok, error?, cursor, headTimestamp }
// Chains run in parallel (separate RPCs); hours within a chain run in order. The
// store is synchronous, so appends from different chains never interleave mid-write.
const archiveChain = async (chain) => {
  const client = clientFor(chain);
  // a root-only metric (migration) is never processed on a leaf chain: no reads, no cursor
  const lateMetrics = LATE_METRICS.filter((m) => !m.rootOnly || chain.role === "root");
  let written = 0;
  try {
    const head = await safeHead(client);
    // A56: an hour is archived only once the root chain's head (read once per run) has reached it too: each
    // hour reads the root's token -> chain map, and a leaf whose head passed the hour first failed with
    // "hi block <root block> is before <hour>" (arc, run 40582972595 at 21:00Z, 2026-10-27)
    const lastComplete = Math.min(Math.floor(Number(head.timestamp) / HOUR) * HOUR, Math.floor(Number(rootHead.timestamp) / HOUR) * HOUR);
    const cursor = store.cursor(chain.chainId);
    const first = firstHourOf(chain, activation);
    let hour = cursor === null ? first : cursor + HOUR;
    let lo = await client.getBlock({ blockNumber: 0n });
    const programs = store.programs(chain.chainId);
    const gauges = store.gauges(chain.chainId);
    const feeCps = store.feeCheckpoints(chain.chainId);
    const slopeKeys = store.slopeChanges(chain.chainId);
    const relayKeys = store.relays(chain.chainId);
    const tokenKeys = store.tokens(chain.chainId);
    // Backfill each late metric for hours the chain already has (its own cursor).
    for (const m of lateMetrics) {
      let mc = store.metricCursor(chain.chainId, m.metric);
      if (m.since === "now") continue; // joins with the next archived hour
      const start = m.since === "ring" ? Math.max(first, (cursor ?? first) - (RING_HOURS - 1) * HOUR) : first;
      if (cursor === null || (mc ?? start - HOUR) >= cursor) continue;
      let blo = lo;
      for (let h = (mc ?? start - HOUR) + HOUR; h <= cursor && written < maxHours && withinBudget(); h += HOUR) {
        const block = await withRetry(() => firstBlockAtOrAfter(client, h, blo, head));
        const { rows, next } = await m.read(store, chain, client, h, block);
        if (abandoned) return;
        store.appendMetricHour(chain.chainId, m.metric, h, rows);
        store.writeState(chain.chainId, m.state, { bucket: h, ...m.save(next) });
        mc = h;
        blo = block;
        written++;
      }
      if (mc < cursor) hour = lastComplete + HOUR; // budget spent: new hours wait for the next run
    }
    const reach = store.readState(chain.chainId, "reach"); // S425: the daily probe (probe-reach.mjs)
    for (; hour <= lastComplete && written < maxHours && withinBudget(); hour += HOUR) {
      // S425: an hour older than the smallest age no endpoint served in the last 36 h is never asked for (and is past
      // the 48 h floor, as for any gap): recorded as a gap at once, so the ring does not retry what the probe proved gone.
      if (beyondFloor(hour, lastComplete, RING_HOURS) && pastMeasuredReach(hour, Number(head.timestamp), reach)) {
        if (abandoned) throw new Error("run abandoned: no gap is written after the hard stop");
        store.recordGaps(chain.chainId, hour, hour, "beyond-rpc-reach", lateMetrics.map((m) => m.metric));
        console.log(`${chain.slug}: ${new Date(hour * 1000).toISOString()} past the measured reach (${reach.unservedFromHours} h), recorded as a gap`);
        continue;
      }
      // Item 3: an hour past the 48 h floor whose state the node no longer serves is a gap, recorded after the read
      // failed (never from the constant: the RPC often serves 5-6 days); any other failure ends the chain's run.
      const read = await readOrGap(hour, lastComplete, RING_HOURS, async () => {
        const block = await withRetry(() => firstBlockAtOrAfter(client, hour, lo, head));
        const snap = await withRetry(() => readHourSnapshot(client, chain, files, block.number, hour, programs, gauges, feeCps, slopeKeys, relayKeys, tokenKeys));
        const late = [];
        for (const m of lateMetrics) late.push({ m, ...(await m.read(store, chain, client, hour, block)) });
        return { block, snap, late };
      }, (h) => {
        if (abandoned) throw new Error("run abandoned: no gap is written after the hard stop");
        store.recordGaps(chain.chainId, h, h, "beyond-rpc-reach", lateMetrics.map((m) => m.metric));
        console.log(`${chain.slug}: ${new Date(h * 1000).toISOString()} no longer served by the RPC, recorded as a gap`);
      });
      if (!read) continue;
      const { block, snap, late } = read;
      if (abandoned) return;
      const records = [snap.leaf, ...snap.registry, ...snap.gauge, ...snap.programs, ...snap.feeCheckpoints, ...snap.slopeChanges, ...snap.relays, ...snap.tokens, ...late.flatMap((x) => x.rows), ...(snap.root ? [snap.root] : [])];
      store.appendHour(chain.chainId, hour, records, snap.programs, snap.registry, snap.feeCheckpoints, lateMetrics.map((m) => m.metric));
      for (const x of late) store.writeState(chain.chainId, x.m.state, { bucket: hour, ...x.m.save(x.next) });
      for (const p of snap.programs) programs.set(p.rewards, Math.max(programs.get(p.rewards) ?? 0, p.programId));
      for (const g of snap.registry) gauges.set(g.gauge, [g.pool, g.rewards, g.token0, g.token1].join(","));
      for (const c of snap.feeCheckpoints) feeCps.set(c.rewards, Math.max(feeCps.get(c.rewards) ?? 0, c.index));
      for (const r of snap.slopeChanges) slopeKeys.add(`${r.gauge}:${r.boundary}`);
      for (const r of snap.relays) relayKeys.add(r.relay);
      for (const r of snap.tokens) tokenKeys.add(r.token);
      // block.timestamp < hour + 1h, or block is also the first block >= the next hour.
      lo = block;
      written++;
    }
    const behind = Math.max(0, (lastComplete - (store.cursor(chain.chainId) ?? lastComplete)) / HOUR);
    console.log(`${chain.slug}: +${written} hours, cursor ${store.cursor(chain.chainId)}, ${behind} hours behind, ${ALLOC} cursor ${store.metricCursor(chain.chainId, ALLOC)}, ${TOKENS} cursor ${store.metricCursor(chain.chainId, TOKENS)}, ${POOLS} cursor ${store.metricCursor(chain.chainId, POOLS)}, ${CL} cursor ${store.metricCursor(chain.chainId, CL)}`);
    runStatus[chain.chainId] = { ok: true, cursor: store.cursor(chain.chainId), headTimestamp: Number(head.timestamp) };
  } catch (err) {
    runStatus[chain.chainId] = { ok: false, error: String(err.shortMessage ?? err.message).slice(0, 200), cursor: store.cursor(chain.chainId) };
    console.error(`${chain.slug}: FAILED after ${written} hours: ${err.shortMessage ?? err.message} ${err.details ?? ""}`.trim());
    if (process.env.TAPE_DEBUG) console.error(err);
  }
};
// Up to the hard stop after the budget; a chain still reading then is recorded as failed, its hours written stay.
const untilHardStop = (work) => {
  if (!budgetMs) return work;
  const left = budgetMs + HARD_STOP_MIN * 60_000 - (Date.now() - startedAt);
  let timer;
  const stop = new Promise((r) => (timer = setTimeout(() => {
    abandoned = true;
    r();
  }, left)));
  return Promise.race([work, stop]).finally(() => clearTimeout(timer));
};
// A56: a load-balanced public RPC sometimes routes a whole run's past-block reads to nodes without that state
// (drpc Robinhood "Unknown state", 3 of 26 runs on 2026-10-26/27, each leaving the chain's newest sample 2-3 h old).
// A failed chain retries on its own, after a pause that doubles (at most 5 min), while the budget lasts; hours
// already written stay. Waiting for the other chains first left it no budget (backlog run 41376751215: +3 hours
// against +42). Without a budget: two more passes, as before.
const archiveWithRetries = async (chain) => {
  await archiveChain(chain);
  for (let pass = 1; runStatus[chain.chainId]?.ok === false && !abandoned && withinBudget() && (budgetMs || pass <= 2); pass++) {
    const pause = Math.min(300, RETRY_PAUSE_S * 2 ** (pass - 1));
    console.log(`retrying ${chain.slug} (pass ${pass}) in ${pause} s`);
    await new Promise((r) => setTimeout(r, pause * 1000));
    if (!abandoned) await archiveChain(chain);
  }
};
await untilHardStop(Promise.all(chains.map(archiveWithRetries)));
for (const c of chains) {
  if (!runStatus[c.chainId]) {
    runStatus[c.chainId] = { ok: false, error: "abandoned at the time budget", cursor: store.cursor(c.chainId) };
    console.error(`${c.slug}: abandoned at the time budget, cursor ${store.cursor(c.chainId)}`);
  }
}
failed = chains.some((c) => runStatus[c.chainId]?.ok === false);
// The last run's outcome per chain, for the data state (Frozen when a chain's run failed).
const prevRun = store.readState("all", "run") ?? { chains: {} };
store.writeState("all", "run", { chains: { ...prevRun.chains, ...runStatus } });
// A42: one line per run for the archive-health view: when, which CI run, and per chain
// whether it succeeded, its cursor and how many complete hours it still lagged the head.
const ranAt = Math.floor(Date.now() / 1000);
store.appendStateLog("all", "runs", new Date(ranAt * 1000).toISOString().slice(0, 10), {
  at: ranAt,
  runId: process.env.GITHUB_RUN_ID ?? null,
  chains: Object.fromEntries(
    Object.entries(runStatus).map(([id, r]) => [id, { ok: r.ok, cursor: r.cursor, lag: r.headTimestamp && r.cursor !== null ? Math.max(0, (Math.floor(r.headTimestamp / HOUR) * HOUR - r.cursor) / HOUR) : null }]),
  ),
});
const failedChains = Object.entries(runStatus).filter(([, r]) => !r.ok).map(([id]) => id);
if (failedChains.length) console.log(`frozen this run (RPC failure, recorded): ${failedChains.join(", ")}`);
process.exit(failed && failedChains.length === chains.length ? 1 : 0);
