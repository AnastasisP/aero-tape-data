// S408 (DATA-INTEGRITY items 4, 5): health.json and what reads it.
//   node scripts/tape/verify-health-file.mjs [--url http://localhost:3460]
// 1. the pure builder: a current chain is ok, one 5 h behind with an ok run is catching_up, one whose last run
//    failed is failed (with its error), one with a recorded gap in 7 days is gap_recorded; the overall state is
//    the worst; freshness and completeness figures are recounted by hand.
// 2. with --url (--api-only skips the /status HTML checks): /status shows, for each chain of /api/tape?op=health, the same state and newest hour, and the
//    data-state label's words agree (catching up / failed) for the same chains.
import assert from "node:assert/strict";
import { ageHealth, buildHealth, chainState, healthFromIndex } from "../../lib/data/aero-v3/tape/healthState.mjs";

const H = 3600;
const now = Date.UTC(2026, 11, 8, 10, 0) / 1000;
const cur = now - 2 * H;
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };

t("a current chain is ok", () => assert.equal(chainState({ cursor: cur, now, run: { ok: true } }), "ok"));
t("5 h behind with an ok run is catching_up", () => assert.equal(chainState({ cursor: now - 5 * H, now, run: { ok: true } }), "catching_up"));
t("a failed run is failed, even when current", () => assert.equal(chainState({ cursor: cur, now, run: { ok: false, error: "x" } }), "failed"));
t("a gap in 7 days on a current chain is gap_recorded", () => assert.equal(chainState({ cursor: cur, now, gapsIn7d: 3 }), "gap_recorded"));
t("no cursor is catching_up", () => assert.equal(chainState({ cursor: null, now }), "catching_up"));

const runLines = [];
for (let i = 0; i < 100; i++) runLines.push({ at: now - i * H, chains: { 1: { ok: true, cursor: now - i * H - 2 * H }, 2: { ok: true, cursor: now - i * H - (i < 10 ? 5 : 2) * H } } });
const h = buildHealth({
  now,
  cursors: { 1: cur, 2: now - 5 * H, 3: cur, 4: cur },
  gaps: { 3: [{ bucket: cur - 10 * H }, { bucket: cur - 11 * H }, { bucket: cur - 400 * H }] },
  status: { 1: { ok: true }, 2: { ok: true }, 3: { ok: true }, 4: { ok: false, error: "RPC 429" } },
  runLines,
});
t("states per chain", () => assert.deepEqual(Object.fromEntries(Object.entries(h.chains).map(([k, c]) => [k, c.state])), { 1: "ok", 2: "catching_up", 3: "gap_recorded", 4: "failed" }));
t("overall state is the worst", () => assert.equal(h.state, "failed"));
t("the last error is named", () => assert.equal(h.chains[4].lastError, "RPC 429"));
t("completeness counts only the gaps inside the 168 h window", () => assert.deepEqual(h.chains[3].completeness7d, { present: 166, expected: 168, gaps: 2 }));
// S441: the 7-day window is anchored at the clock. A cursor 7 days old is 0 of 168 present, not 168 of 168; a cursor 10 h
// behind is 168 less the 7 hours past the 3 h allowance; the file read later recounts; the index fallback claims no count.
t("S441: a chain stopped 8 days ago has 0 of 168 hours present", () => {
  const s7 = buildHealth({ now, cursors: { 1: now - 8 * 24 * H }, status: { 1: { ok: true } } });
  assert.deepEqual(s7.chains[1].completeness7d, { present: 0, expected: 168, gaps: 0 });
});
t("S441: a cursor 10 h behind misses the 7 hours beyond the 3 h allowance", () => {
  const s10 = buildHealth({ now, cursors: { 1: now - 10 * H }, status: { 1: { ok: true } } });
  assert.deepEqual(s10.chains[1].completeness7d, { present: 161, expected: 168, gaps: 0 });
});
t("S441: a current chain is 168 of 168", () => assert.deepEqual(buildHealth({ now, cursors: { 1: cur }, status: {} }).chains[1].completeness7d, { present: 168, expected: 168, gaps: 0 }));
t("S1394: a chain read for 46 hours is 46 of 46 since its first hour, 47 of 47 an hour later, and 168 of 168 once it is a week old", () => {
  const first = cur - 45 * H;
  const young = buildHealth({ now, cursors: { 1: cur, 2: cur }, firsts: { 1: first }, status: {} });
  assert.deepEqual(young.chains[1].completeness7d, { present: 46, expected: 46, gaps: 0, since: first });
  assert.deepEqual(young.chains[2].completeness7d, { present: 168, expected: 168, gaps: 0 });
  assert.deepEqual(buildHealth({ now: now + H, cursors: { 1: cur + H }, firsts: { 1: first }, status: {} }).chains[1].completeness7d, { present: 47, expected: 47, gaps: 0, since: first });
  assert.deepEqual(buildHealth({ now: now + 200 * H, cursors: { 1: cur + 200 * H }, firsts: { 1: first }, status: {} }).chains[1].completeness7d, { present: 168, expected: 168, gaps: 0 });
  // stopped, and read 10 h later: the 9 hours past the allowance are missing from its own count
  assert.deepEqual(ageHealth(young, now + 10 * H).chains[1].completeness7d, { present: 46, expected: 55, gaps: 0, since: first });
});
t("S441: an old file recounts completeness at read time", () => {
  const ok = buildHealth({ now, cursors: { 1: cur }, status: { 1: { ok: true } } });
  assert.equal(ageHealth(ok, now + 10 * H).chains[1].completeness7d.present, 168 - 9); // lag 12 h, 3 h allowed
  assert.equal(ageHealth(ok, now).chains[1].completeness7d.present, 168);
});
t("S441: the index fallback makes no 7-day count", () => assert.equal(healthFromIndex({ chains: { 1: { cursor: now - 10 * 24 * H } }, status: {} }, now).chains[1].completeness7d, null));
// S444: freshness is hours of the 28-day window with the newest hour <= 3 h old, measured against the clock, not a share
// of logged runs: a schedule that stopped lowers it.
const hoursLines = [];
for (let i = 0; i < 28 * 24; i++) hoursLines.push({ at: now - i * H, chains: { 1: { ok: true, cursor: now - i * H - 2 * H }, 2: { ok: true, cursor: now - i * H - (i >= 5 && i < 15 ? 5 : 2) * H } } });
const hf = buildHealth({ now, cursors: { 1: cur, 2: cur }, status: {}, runLines: hoursLines });
t("freshness: chain 1 current every hour is 100%, met", () => assert.equal(hf.freshness.chains[1].met, true));
t("freshness: 10 hours 5 h behind on chain 2 are counted in hours", () => {
  const f = hf.freshness.chains[2];
  assert.deepEqual({ ...f, ratio: Number(f.ratio.toFixed(3)) }, { hours: 672, fresh: 662, ratio: 0.985, met: false });
});
const stopped = hoursLines.filter((l) => l.at <= now - 10 * 24 * H);
const hs = buildHealth({ now, cursors: { 1: now - 10 * 24 * H - 2 * H }, status: {}, runLines: stopped });
t("freshness: a schedule stopped 10 days ago is not met (the missing runs count as stale hours)", () => {
  const f = hs.freshness.chains[1];
  assert.equal(f.met, false);
  assert.ok(f.ratio < 0.7, `ratio ${f.ratio}`);
});
const hq = buildHealth({ now, cursors: { 1: cur }, status: {}, runLines: hoursLines.filter((l) => l.at <= now - 3 * H) });
t("freshness: the hours since the last logged run are judged by the clock, a 3 h-old newest hour is still fresh", () => assert.equal(hq.freshness.chains[1].met, true));
t("a stale index gives the same state rule", () => assert.equal(healthFromIndex({ chains: { 1: { cursor: now - 6 * H } }, status: { 1: { ok: true } } }, now).chains[1].state, "catching_up"));

// S442: a health.json built when current and read 6 h later says catching_up with its lag; a failed run stays failed.
const aged = ageHealth(h, now + 6 * H);
t("S442: an old file's current chain is catching_up 6 h later, lag recomputed", () => {
  assert.equal(aged.chains[1].state, "catching_up");
  assert.equal(aged.chains[1].lagSeconds, 8 * H);
  assert.equal(aged.state, "failed");
});
t("S442: an old file with only current chains reads ok at build time and catching_up later", () => {
  const ok = buildHealth({ now, cursors: { 1: cur }, status: { 1: { ok: true } }, runLines: [] });
  assert.equal(ageHealth(ok, now).state, "ok");
  assert.equal(ageHealth(ok, now + 2 * H).state, "catching_up");
  assert.equal(ageHealth(ok, now + 2 * H).generatedAt, now);
});

const apiOnly = process.argv.includes("--api-only"); // S446: the API-side checks alone (the /status HTML ones need S447)
const url = process.argv.includes("--url") ? process.argv[process.argv.indexOf("--url") + 1] : null;
if (url) {
  const api = await (await fetch(`${url}/api/tape?op=health&fresh=${Date.now()}`)).json();
  // S446: the state of each chain is recomputed from the index itself (cursor, last run) with the shared rule at the
  // server's clock, not read back from the same function, and the label of each chain comes from that chain's own
  // series (op=series returns the data state of the chain asked for; op=market answers for one chain only).
  const idx = await (await fetch(`${url}/api/tape?op=index&fresh=${Date.now()}`)).json();
  const nowSec = Math.floor(Date.now() / 1000);
  const seriesKey = Object.keys(idx.series)[0];
  for (const [id, c] of Object.entries(api.chains)) {
    const own = idx.chains[id];
    t(`chain ${id}: the API state is the rule applied to the index's own cursor and last run`, () => {
      const lo = chainState({ cursor: own.cursor ?? null, now: nowSec - 60, run: idx.status?.[id] });
      const hi = chainState({ cursor: own.cursor ?? null, now: nowSec + 60, run: idx.status?.[id] });
      // gap_recorded needs the gap count, which only health.json holds: it reads as ok to the index alone
      const same = (a, b) => a === b || (a === "gap_recorded" && b === "ok");
      assert.ok(same(c.state, lo) || same(c.state, hi), `${id}: API ${c.state}, index says ${lo}/${hi}`);
    });
    const gauge = Object.keys(own.gauges ?? {})[0];
    if (!gauge) continue;
    const r = await (await fetch(`${url}/api/tape?op=series&chainId=${id}&gauge=${gauge}&tf=1h&series=${seriesKey}&fresh=${Date.now()}`)).json();
    const ds = r.dataState;
    t(`chain ${id}: its own series names chain ${id} and a label that agrees with ${c.state}`, () => {
      assert.equal(r.chainId, Number(id));
      assert.ok(ds, "the series carries a data state");
      assert.equal(ds.lastUpdate, own.cursor ?? null, "the label's last update is this chain's cursor");
      if (c.state === "failed") assert.equal(ds.state, "frozen");
      else if (c.state === "catching_up") assert.equal(ds.state, "delayed");
      else assert.ok(ds.state === "live" || ds.state === "unpriced", `${c.state} chain labelled ${ds.state}`);
    });
  }
  if (!apiOnly) {
    const html = await (await fetch(`${url}/status`)).text();
    assert.ok(Object.keys(api.chains).length > 0, "the API has chains");
    t("/status shows the overall state", () => assert.match(html, new RegExp(`data-health-state="${api.state}"`)));
    for (const [id, c] of Object.entries(api.chains)) {
      t(`/status chain ${id} shows ${c.state}`, () => assert.match(html, new RegExp(`data-health-chain="${id}" data-health-chain-state="${c.state}"`)));
      if (c.newestHour !== null) {
        const d = new Date(c.newestHour * 1000);
        const stamp = `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.toISOString().slice(11, 16)} UTC`;
        t(`/status chain ${id} shows its newest hour ${stamp}`, () => assert.ok(html.includes(stamp)));
      }
    }
  }
}
console.log(`\nS408 PASS: ${n} checks`);
