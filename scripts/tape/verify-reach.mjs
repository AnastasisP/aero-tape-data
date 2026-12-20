// S425 / DATA-INTEGRITY item 12: RPC reach is measured daily and the ring never asks past it.
//   node scripts/tape/verify-reach.mjs
// 1. probeEndpoint: a reader that serves 1 h and 24 h but not 48 h gives { 1: true, 24: true, 48: false }; one that
//    throws every time is served nowhere, never a crash.
// 2. summarizeReach: the best endpoint counts (the client falls back across endpoints).
// 3. pastMeasuredReach: a stale record, a missing one and a fully served one never skip an hour.
// 4. the archiver loop with a 24 h reach (48 h unserved): hours older than 48 h get gap records with no read,
//    hours inside it are read. The same loop with no record writes no gap.
// 5. health.json carries the reach per chain and validates against the schema.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TapeStore } from "./store.mjs";
import { beyondFloor, isStateGone } from "./gaps.mjs";
import { loadChains } from "./registry-lib.mjs";
import { PROBE_HOURS, pastMeasuredReach, probeEndpoint, reachRecord, summarizeReach } from "../../lib/data/aero-v3/tape/reach.mjs";
import { buildHealth } from "../../lib/data/aero-v3/tape/healthState.mjs";
import { checkDerived } from "../../lib/data/aero-v3/tape/derivedSchema.mjs";

const H = 3600;
const head = Date.UTC(2026, 11, 8, 4, 0) / 1000;
const chainId = loadChains()[0].chainId;
let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };

const NOW = { sleep: async () => {}, isGone: isStateGone };
await t("probeEndpoint: serves 1 h and 24 h, gone at 48 h", async () => {
  const p = await probeEndpoint(async (h) => { if (h > 24) throw new Error("missing trie node abc"); }, undefined, NOW);
  assert.deepEqual(p.served, { 1: true, 24: true, 48: false });
  assert.match(p.errors[48], /missing trie node/);
});
await t("probeEndpoint: a dead endpoint or a 429 is unknown, never unserved", async () => {
  for (const msg of ["ECONNREFUSED", "429 Too Many Requests", "request timed out", "Unknown state", "header not found"]) {
    const p = await probeEndpoint(async () => { throw new Error(msg); }, undefined, NOW);
    assert.deepEqual(p.served, { 1: null, 24: null, 48: null }, msg);
  }
});
await t("probeEndpoint: a transient error is retried, then served", async () => {
  let calls = 0;
  const p = await probeEndpoint(async () => { if (++calls < 3) throw new Error("429"); }, [1], NOW);
  assert.deepEqual(p.served, { 1: true });
});
await t("probeEndpoint: a state-gone answer that clears on retry is served; gone on every try is false", async () => {
  let calls = 0;
  const p = await probeEndpoint(async () => { if (++calls < 3) throw new Error("missing trie node abc"); }, [48], NOW);
  assert.deepEqual(p.served, { 48: true });
  assert.equal(p.errors[48], undefined);
  let n2 = 0;
  const q = await probeEndpoint(async () => { n2++; throw new Error("missing trie node abc"); }, [48], NOW);
  assert.deepEqual(q.served, { 48: false });
  assert.equal(n2, 3);
  // gone, then a 429 on the last try: not every try said gone, so unknown
  let n3 = 0;
  const r = await probeEndpoint(async () => { throw new Error(++n3 < 3 ? "missing trie node abc" : "429"); }, [48], NOW);
  assert.deepEqual(r.served, { 48: null });
});
await t("summarizeReach: the best endpoint counts; unserved needs every endpoint to say gone", () => {
  const a = { host: "a", served: { 1: true, 24: false, 48: false } };
  const b = { host: "b", served: { 1: true, 24: true, 48: false } };
  assert.deepEqual(summarizeReach([a, b]), { reachHours: 24, unservedFromHours: 48 });
  assert.deepEqual(summarizeReach([a]), { reachHours: 1, unservedFromHours: 24 });
  assert.deepEqual(summarizeReach([{ host: "c", served: { 1: true, 24: true, 48: true } }]), { reachHours: 48, unservedFromHours: null });
  // every endpoint down or rate-limited: nothing is proved gone
  assert.deepEqual(summarizeReach([{ host: "d", served: { 1: null, 24: null, 48: null } }]), { reachHours: 0, unservedFromHours: null });
  // one says gone, another could not answer: not proved
  const u = { host: "u", served: { 1: true, 24: null, 48: null } };
  assert.deepEqual(summarizeReach([a, u]), { reachHours: 1, unservedFromHours: null });
});
await t("a 429 probe then a stall: the old hours the RPC serves are still read", () => {
  const rec = reachRecord([{ host: "d", served: { 1: null, 24: null, 48: null } }], head - 2 * H);
  assert.equal(rec.unservedFromHours, null);
  assert.equal(pastMeasuredReach(head - 150 * H, head, rec), false);
});
const rec24 = reachRecord([{ host: "b", served: { 1: true, 24: true, 48: false } }], head - 2 * H);
await t("pastMeasuredReach: only fresh records with an unserved age skip hours", () => {
  assert.equal(pastMeasuredReach(head - 49 * H, head, rec24), true);
  assert.equal(pastMeasuredReach(head - 48 * H, head, rec24), false); // at the unserved age: still asked
  assert.equal(pastMeasuredReach(head - 30 * H, head, rec24), false);
  assert.equal(pastMeasuredReach(head - 200 * H, head, null), false);
  assert.equal(pastMeasuredReach(head - 200 * H, head, { ...rec24, measuredAt: head - 40 * H }), false); // stale
  assert.equal(pastMeasuredReach(head - 200 * H, head, { ...rec24, unservedFromHours: null }), false); // all served
});
/** The archiver's per-hour decision (archive.mjs): a gap record without a read past the measured reach, else a read. */
function ring(root, reach) {
  const store = new TapeStore(root, { verify: false });
  const lastComplete = Math.floor(head / H) * H;
  const reads = [];
  for (let hour = lastComplete - 100 * H; hour <= lastComplete; hour += H) {
    if (beyondFloor(hour, lastComplete, 48) && pastMeasuredReach(hour, head, reach)) {
      store.recordGaps(chainId, hour, hour, "beyond-rpc-reach");
      continue;
    }
    reads.push(hour);
    store.appendHour(chainId, hour, [{ schemaVersion: 1, chainId, blockNumber: 1, blockTimestamp: hour + 5, bucket: hour, source: "chain", class: "E", metric: "token-registry", token: "0x" + "1".padStart(40, "0") }], [], []);
  }
  return { store, reads };
}
await t("the ring with a 24 h reach writes gap records past 48 h and reads the rest", () => {
  const { store, reads } = ring(mkdtempSync(join(tmpdir(), "tape-reach-")), rec24);
  const gaps = store.gaps(chainId);
  assert.ok(gaps.length > 40, `gaps ${gaps.length}`);
  assert.ok(gaps.every((g) => g.reason === "beyond-rpc-reach" && head - g.bucket > 48 * H));
  assert.ok(reads.length >= 48 && reads.every((h) => head - h <= 49 * H));
});
await t("the ring with no reach record writes no gap", () => {
  const { store } = ring(mkdtempSync(join(tmpdir(), "tape-reach-")), null);
  assert.equal(store.gaps(chainId).length, 0);
});
await t("health.json carries the reach and validates", () => {
  const cursor = head - 2 * H;
  const h = buildHealth({ now: head, cursors: { [chainId]: cursor, 99: cursor }, status: { [chainId]: { ok: true }, 99: { ok: true } }, reach: { [chainId]: rec24 } });
  assert.deepEqual(h.chains[chainId].reach, rec24);
  assert.equal(h.chains[99].reach, null);
  assert.deepEqual(checkDerived("health.json", h), []);
  const bad = structuredClone(h);
  bad.chains[chainId].reach.reachHours = "24";
  assert.ok(checkDerived("health.json", bad).some((e) => /reach\.reachHours/.test(e)));
});
assert.deepEqual(PROBE_HOURS, [1, 24, 48]);
console.log(`PASS ${n}`);
