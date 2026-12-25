// S424 (DATA-INTEGRITY items 8, 9): one schema per derived file, and the synthetic check of what a visitor reads.
//   node scripts/tape/verify-visitor-check.mjs [--dir <derived/v1 directory>]
// 1. every derived file of the committed fixture snapshot (the site's CI fixture) passes its schema; a file no schema
//    covers fails; a malformed copy of each kind fails with the key named.
// 2. checkVisitor: the current fixture passes; 10 h later it fails naming the stale chain; a malformed index (key
//    dropped, retyped), too few chains or gauges, a site serving older data than the archive, and a stale or
//    malformed /api/tape answer each fail with the cause named.
// 3. build-derived calls checkDerived in writeJson before it writes (the producer never writes what the site cannot read).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHealth } from "../../lib/data/aero-v3/tape/healthState.mjs";
import { checkDerived, schemaNameFor } from "../../lib/data/aero-v3/tape/derivedSchema.mjs";
import { checkVisitor, unreadChains } from "../../lib/data/aero-v3/tape/visitorCheck.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../dev/fixtures/predeploy-snapshot");
const argDir = process.argv.indexOf("--dir");
const dir = argDir === -1 ? join(root, "derived/v1") : process.argv[argDir + 1];
const NOW = argDir === -1 ? Number(readFileSync(join(root, "NOW"), "utf8").trim()) : Math.floor(Date.now() / 1000);
const clone = (v) => JSON.parse(JSON.stringify(v));
const read = (rel) => JSON.parse(readFileSync(join(dir, rel), "utf8"));
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
const has = (problems, word) => assert.ok(problems.some((p) => p.includes(word)), `expected a problem naming "${word}", got: ${problems.join(" | ") || "none"}`);

t("build-derived validates before it writes", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "build-derived.mjs"), "utf8");
  const fn = src.slice(src.indexOf("function writeJson"));
  assert.ok(fn.indexOf("checkDerived(rel") !== -1 && fn.indexOf("checkDerived(rel") < fn.indexOf("writeFileSync"), "checkDerived must run before writeFileSync in writeJson");
});
const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const files = walk(dir).map((f) => relative(dir, f)).filter((f) => f.endsWith(".json"));

t("every derived file of the fixture passes its schema", () => {
  assert.ok(files.length > 10, `${files.length} files`);
  for (const rel of files) assert.deepEqual(checkDerived(rel, read(rel)), [], rel);
});
t("a file no schema covers fails", () => assert.match(checkDerived("1/surprise/x.json", {})[0], /no schema covers/));
const candleRel = files.find((f) => schemaNameFor(f) === "candles");
t("a candle file without its gauges key fails, naming the key", () => {
  const bad = clone(read(candleRel));
  delete bad.gauges;
  has(checkDerived(candleRel, bad), 'missing key "gauges"');
});
t("a candle with a retyped closeBlock fails, with its path", () => {
  const bad = clone(read(candleRel));
  const g = Object.values(bad.gauges)[0];
  g[0].closeBlock = "123";
  has(checkDerived(candleRel, bad), "closeBlock: expected integer, got string");
});

// real published samples (trimmed to a gauge or two) of every other kind: lp, emissions, alloc hours, alloc shard, global
const kindsDir = join(dirname(fileURLToPath(import.meta.url)), "../dev/fixtures/derived-kinds");
for (const f of readdirSync(kindsDir)) {
  const { rel, doc } = JSON.parse(readFileSync(join(kindsDir, f), "utf8"));
  t(`the real ${rel} sample passes its schema (${schemaNameFor(rel)})`, () => assert.deepEqual(checkDerived(rel, doc), []));
  t(`${f} with its chainId/period key dropped fails`, () => {
    const bad = clone(doc);
    const key = ["gauges", "points", "hours", "tokens"].find((k) => k in bad);
    delete bad[key];
    has(checkDerived(rel, bad), `missing key "${key}"`);
  });
}

const index = read("index.json");
t("the fixture index passes the visitor check at its own time", () => assert.deepEqual(checkVisitor({ now: NOW, index }), []));
t("10 h later every chain is named stale", () => {
  const p = checkVisitor({ now: NOW + 10 * 3600, index });
  has(p, "chain 8453 newest hour is");
  has(p, "chain 1 newest hour is");
});
t("a market key dropped is named", () => {
  const bad = clone(index);
  delete bad.market.allocated;
  has(checkVisitor({ now: NOW, index: bad }), 'missing key "allocated"');
});
t("S452: the nulls the builder writes pass (week-boundary hour, no run log, no root-state rows)", () => {
  const wk = clone(index);
  wk.market.allocated = null;
  wk.market.idle = null;
  assert.deepEqual(checkDerived("index.json", wk), []);
  assert.deepEqual(checkVisitor({ now: NOW, index: wk }), []);
  const nh = clone(index);
  nh.health = null;
  assert.deepEqual(checkDerived("index.json", nh), []);
  const nm = clone(index);
  nm.market = null;
  assert.deepEqual(checkDerived("index.json", nm), []);
  const bad = clone(index);
  delete bad.health;
  has(checkDerived("index.json", bad), 'missing key "health"');
  const badKey = clone(index);
  delete badKey.market;
  has(checkDerived("index.json", badKey), 'missing key "market"');
  const retyped = clone(index);
  retyped.market.allocated = 5;
  assert.ok(checkDerived("index.json", retyped).length > 0, "a number is still not an allocated string");
});
t("a retyped cursor is named", () => {
  const bad = clone(index);
  bad.chains["1"].cursor = "soon";
  has(checkVisitor({ now: NOW, index: bad }), "cursor: expected integer|null, got string");
});
t("too few chains fails the row floor", () => {
  const bad = clone(index);
  delete bad.chains["5042"];
  has(checkVisitor({ now: NOW, index: bad }), "chains, the floor is");
});
t("too few gauges fails the row floor", () => {
  const bad = clone(index);
  bad.chains["8453"].gauges = {};
  const p = checkVisitor({ now: NOW, index: bad });
  has(p, "Base gauges, the floor is");
  has(p, "gauges, the floor is");
});

const cursors = Object.fromEntries(Object.entries(index.chains).map(([id, c]) => [id, c.cursor]));
const health = buildHealth({ now: NOW, cursors, status: index.status });
const apiOf = (lag) => ({ ...health, chains: Object.fromEntries(Object.entries(health.chains).map(([id, c]) => [id, { ...c, newestHour: c.newestHour - lag }])) });
const market = index.market;
t("a published health.json and a current site pass", () => assert.deepEqual(checkVisitor({ now: NOW, index, health, apiHealth: apiOf(0), apiMarket: market }), []));
t("the site's index fallback (no freshness block) passes", () => assert.deepEqual(checkVisitor({ now: NOW, index, apiHealth: { ...health, freshness: null, derivedFromIndex: true } }), []));
t("a health.json built 4 h ago is named", () => has(checkVisitor({ now: NOW + 4 * 3600, index: { ...index, chains: Object.fromEntries(Object.entries(index.chains).map(([id, c]) => [id, { ...c, cursor: NOW + 3600 }])) }, health }), "health.json was built"));
t("a health.json without its state is named", () => {
  const bad = clone(health);
  delete bad.state;
  has(checkVisitor({ now: NOW, index, health: bad }), 'missing key "state"');
});
t("the pipeline green but the site 6 h behind the archive is named", () => has(checkVisitor({ now: NOW, index, apiHealth: apiOf(6 * 3600) }), "site serves chain"));
t("a stale site market state is named", () => has(checkVisitor({ now: NOW + 5 * 3600, index: { ...index, chains: {} }, apiMarket: market }), "site market state is"));
t("a malformed site answer is named", () => {
  const bad = clone(market);
  bad.totalVotingPower = 12;
  has(checkVisitor({ now: NOW, index, apiMarket: bad }), "totalVotingPower: expected string");
});
t("a chain the protocol has and the tape does not read is named, with what is allocated there", () => {
  const less = clone(index);
  delete less.chains["57073"];
  has(unreadChains(less), "Aero runs on chain 57073 and the tape does not read it (");
  assert.ok(!unreadChains(index).some((p) => p.includes("chain 57073")), "a chain the tape reads is never named");
});
console.log(`${n} checks passed`);
