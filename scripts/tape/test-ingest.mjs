// S423 / DATA-INTEGRITY item 10: clock and fault tests of the store and the append path.
//   node scripts/tape/test-ingest.mjs
// Month starts 2026-11 to 2028-03, a 40-day stall, a missing file, a hash mismatch, a tail past the manifest, a
// short file and a push conflict. Each ends in a named state (TapeStoreError.code or a non-zero exit), never an
// anonymous throw at start. No network.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TapeStore, TapeStoreError, recordPath } from "./store.mjs";
import { beyondFloor, isStateGone, readOrGap } from "./gaps.mjs";
import { loadChains } from "./registry-lib.mjs";

const HOUR = 3600;
const DAY = 86400;
const here = dirname(fileURLToPath(import.meta.url));
const chainId = loadChains()[0].chainId;
const utc = (s) => Date.parse(`${s}T00:00:00Z`) / 1000;
const tmp = () => mkdtempSync(join(tmpdir(), "tape-ingest-"));
const rec = (bucket, n = 0) => ({
  schemaVersion: 1, chainId, blockNumber: 1000 + n, blockTimestamp: bucket + 5, bucket, source: "chain", class: "E",
  metric: "token-registry", token: "0x" + String(n + 1).padStart(40, "0"),
});
/** A store with one hour of records at the start of every day from `from` to `to` (unix seconds). */
function build(root, from, to) {
  const store = new TapeStore(root, { verify: false });
  let n = 0;
  for (let b = from; b <= to; b += DAY) store.appendHour(chainId, b, [rec(b, n++)], [], []);
  return store;
}
const monthStart = (b, back) => {
  const d = new Date(b * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1) / 1000;
};
/** Deletes the day files older than the first of the month `months - 1` months back: a sparse checkout of `months` months. */
function sparse(root, now, months) {
  const keepFrom = monthStart(now, months - 1);
  const base = join(root, "v1");
  for (const c of readdirSync(base).filter((x) => /^\d+$/.test(x)))
    for (const m of readdirSync(join(base, c))) for (const ym of readdirSync(join(base, c, m)))
      for (const f of readdirSync(join(base, c, m, ym))) if (utc(f.slice(0, 10)) < keepFrom) rmSync(join(base, c, m, ym, f));
}
const named = (fn, code) => assert.throws(fn, (e) => e instanceof TapeStoreError && e.code === code, `expected ${code}`);
let passed = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);

// 1. the 1st of every month, 2026-11 to 2028-03 (the leap day is inside): a checkout of three months opens and appends
t("every month start 2026-11..2028-03: a three-month checkout opens, audits and appends", () => {
  for (let y = 2026, m = 11; y < 2028 || m <= 3; m === 12 ? (y++, (m = 1)) : m++) {
    const first = utc(`${y}-${String(m).padStart(2, "0")}-01`);
    for (const now of [first, first + 5 * HOUR]) { // 00:00 and 05:00 of the 1st
      const root = tmp();
      const store = build(root, now - 100 * DAY, now - (now % DAY === 0 ? 0 : now % DAY));
      sparse(root, now, 3);
      const reopened = new TapeStore(root); // verify: true
      const next = reopened.cursor(chainId) + HOUR;
      reopened.appendHour(chainId, next, [rec(next, 9999)], [], []);
      assert.equal(new TapeStore(root, { readOnly: true }).cursor(chainId), next);
      rmSync(root, { recursive: true });
      void store;
    }
  }
});

t("the 2026-12-01 fault is caught: a one-month checkout on the 1st is a named missing-file", () => {
  const root = tmp();
  const now = utc("2026-12-01");
  build(root, now - 100 * DAY, now);
  sparse(root, now, 1);
  named(() => new TapeStore(root), "missing-file");
  rmSync(root, { recursive: true });
});

// 2. opening for the archiver reads the manifest only; the audit finds old damage and names it
t("verify:false opens with an old file corrupted; audit() names it; an append of a new day still works", () => {
  const root = tmp();
  const now = utc("2027-02-28");
  build(root, now - 20 * DAY, now);
  const old = join(root, "v1", recordPath(chainId, "token-registry", now - 20 * DAY));
  writeFileSync(old, readFileSync(old, "utf8").replace("chain", "xhain")); // same length, other bytes
  const s = new TapeStore(root, { verify: false });
  const next = s.cursor(chainId) + HOUR;
  s.appendHour(chainId, next, [rec(next, 1)], [], []);
  named(() => s.audit(), "hash-mismatch");
  named(() => new TapeStore(root), "hash-mismatch");
  rmSync(root, { recursive: true });
});

// 3. a 40-day stall: a gap only after a read failed with "state gone"; the 48 h constant alone never makes one
t("40-day stall: the RPC still serving old hours records no gap; one gap per hour whose read failed", async () => {
  const root = tmp();
  const cursor = utc("2027-03-01") + 4 * HOUR;
  const store = build(root, cursor - 3 * DAY, cursor - (cursor % DAY));
  const c0 = store.cursor(chainId);
  const lastComplete = c0 + 40 * DAY;
  const record = (h) => store.recordGaps(chainId, h, h, "beyond-rpc-reach", ["token-leaf-state"]);
  // the RPC serves everything (run 47882339548 read hours 5-6 days old): no gap, whatever the age
  for (let h = c0 + HOUR; h < c0 + 30 * HOUR; h += HOUR) {
    assert.equal(await readOrGap(h, lastComplete, 48, async () => "rows", record), "rows");
  }
  assert.equal(store.gaps(chainId).length, 0);
  // the node lost the state of the first 100 hours: each of them one gap, the rest read
  const lost = c0 + 100 * HOUR;
  const state = async (h) => { if (h <= lost) throw Object.assign(new Error("x"), { details: "missing trie node abc (path)" }); return "rows"; };
  for (let h = c0 + HOUR; h <= c0 + 120 * HOUR; h += HOUR) {
    const got = await readOrGap(h, lastComplete, 48, () => state(h), record);
    assert.equal(got, h <= lost ? null : "rows");
  }
  assert.equal(store.gaps(chainId).length, 100);
  assert.equal(new Set(store.gaps(chainId).map((g) => g.bucket)).size, 100); // one each
  assert.equal(store.cursor(chainId), lost);
  assert.equal(new TapeStore(root).gaps(chainId).length, 100); // survives a reopen with the audit
  named(() => store.recordGaps(chainId, c0 + HOUR, c0 + HOUR, "x"), "gap-overlap");
  // a state-gone failure inside the floor, or a 429 / timeout past it, is an error, never a gap
  const gone = async () => { throw new Error("missing trie node abc"); };
  await assert.rejects(() => readOrGap(lastComplete - 5 * HOUR, lastComplete, 48, gone, record), /missing trie node/);
  // S437: the temporary drpc Robinhood answers are never a gap, however old the hour
  for (const msg of ["Unknown state", "header not found", "block 123 not found", "Upstream lower height"])
    await assert.rejects(() => readOrGap(c0 + 200 * HOUR, lastComplete, 48, async () => { throw new Error(msg); }, record), new RegExp(msg));
  await assert.rejects(() => readOrGap(c0 + 200 * HOUR, lastComplete, 48, async () => { throw new Error("HTTP 429 Too Many Requests"); }, record), /429/);
  await assert.rejects(() => readOrGap(c0 + 200 * HOUR, lastComplete, 48, async () => { throw new Error("The request timed out"); }, record), /timed out/);
  assert.equal(store.gaps(chainId).length, 100);
  assert.ok(beyondFloor(lastComplete - 48 * HOUR, lastComplete, 48) && !beyondFloor(lastComplete - 47 * HOUR, lastComplete, 48));
  assert.ok(isStateGone({ details: "missing trie node abc" }) && !isStateGone(new Error("429")) && !isStateGone(new Error("Unknown state")));
  rmSync(root, { recursive: true });
});

// S432: the audit window is 32 days: a missing file 29-32 days behind the newest cursor is damage, older is not checked out
t("a missing day file inside 32 days of the newest cursor is a named missing-file; one older is absent, not missing", () => {
  const now = utc("2027-02-28");
  const at = (back) => (root) => join(root, "v1", recordPath(chainId, "token-registry", now - back * DAY));
  for (const back of [29, 30, 31]) {
    const root = tmp();
    build(root, now - 60 * DAY, now);
    rmSync(at(back)(root));
    named(() => new TapeStore(root), "missing-file");
    rmSync(root, { recursive: true });
  }
  const root = tmp();
  build(root, now - 60 * DAY, now);
  rmSync(at(35)(root));
  new TapeStore(root); // older than the window: opens
  rmSync(root, { recursive: true });
});

// S432: a gap moves the chain cursor and the metric cursors, survives a reopen, and the next run resumes after it
t("gap resume: the cursor and the metric cursors move over the gap; the next run starts the hour after", () => {
  const root = tmp();
  const store = build(root, utc("2027-03-01"), utc("2027-03-03"));
  const c0 = store.cursor(chainId);
  store.appendMetricHour(chainId, "token-leaf-state", c0, []);
  store.recordGaps(chainId, c0 + HOUR, c0 + 5 * HOUR, "beyond-rpc-reach", ["token-leaf-state"]);
  const reopened = new TapeStore(root); // the next run
  assert.equal(reopened.cursor(chainId), c0 + 5 * HOUR);
  assert.equal(reopened.metricCursor(chainId, "token-leaf-state"), c0 + 5 * HOUR);
  assert.deepEqual(reopened.gaps(chainId).map((g) => g.bucket), [1, 2, 3, 4, 5].map((n) => c0 + n * HOUR));
  const resumeAt = reopened.cursor(chainId) + HOUR; // archive.mjs: `hour = cursor + HOUR`
  reopened.appendHour(chainId, resumeAt, [rec(resumeAt, 7)], [], []);
  assert.equal(new TapeStore(root, { readOnly: true }).cursor(chainId), resumeAt);
  rmSync(root, { recursive: true });
});

// 4. a missing file, a hash mismatch, a short file and a tail, each named, at append and at audit
t("faults on the file an append touches end in a named state", () => {
  const day = utc("2027-01-10");
  const setup = () => {
    const root = tmp();
    const s = build(root, day - 2 * DAY, day);
    const file = join(root, "v1", recordPath(chainId, "token-registry", day));
    return { root, s, file, next: s.cursor(chainId) + HOUR };
  };
  let x = setup();
  rmSync(x.file);
  named(() => new TapeStore(x.root, { verify: false }).appendHour(chainId, x.next, [rec(x.next, 5)], [], []), "missing-file");
  x = setup();
  writeFileSync(x.file, readFileSync(x.file, "utf8").replace("chain", "xhain"));
  named(() => new TapeStore(x.root, { verify: false }).appendHour(chainId, x.next, [rec(x.next, 5)], [], []), "hash-mismatch");
  x = setup();
  writeFileSync(x.file, "{}\n");
  named(() => new TapeStore(x.root, { verify: false }).appendHour(chainId, x.next, [rec(x.next, 5)], [], []), "short-file");
  x = setup();
  appendFileSync(x.file, '{"half":'); // an interrupted append: cut, then the hour is written
  const s = new TapeStore(x.root, { verify: false });
  s.appendHour(chainId, x.next, [rec(x.next, 5)], [], []);
  assert.equal(s.repairs.length, 1);
  assert.equal(new TapeStore(x.root, { readOnly: true }).cursor(chainId), x.next);
  x = setup();
  appendFileSync(x.file, '{"half":');
  named(() => new TapeStore(x.root, { readOnly: true }), "tail-past-manifest");
});

// 5. a push conflict ends save-data.sh in a non-zero exit
t("push conflict: save-data.sh exits non-zero", () => {
  const work = tmp();
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(work, "init", "-q", "--bare", "origin.git");
  git(work, "clone", "-q", "origin.git", "seed");
  git(join(work, "seed"), "config", "user.email", "t@t");
  git(join(work, "seed"), "config", "user.name", "t");
  writeFileSync(join(work, "seed", "README"), "x");
  git(join(work, "seed"), "add", ".");
  git(join(work, "seed"), "commit", "-q", "-m", "seed");
  git(join(work, "seed"), "push", "-q", "origin", "HEAD:data");
  git(work, "clone", "-q", "-b", "data", "origin.git", "tape-data");
  for (const d of ["tape-data", "seed"]) git(join(work, d), "config", "commit.gpgsign", "false");
  mkdirSync(join(work, "tape-data", "v1"), { recursive: true });
  writeFileSync(join(work, "tape-data", "v1", "a.jsonl"), "1\n");
  writeFileSync(join(work, "seed", "other"), "y"); // another writer pushes first
  git(join(work, "seed"), "add", ".");
  git(join(work, "seed"), "commit", "-q", "-m", "other");
  git(join(work, "seed"), "push", "-q", "origin", "HEAD:data");
  const r = spawnSync("sh", [join(here, "save-data.sh")], { cwd: work, encoding: "utf8" });
  assert.notEqual(r.status, 0, "a rejected push must not look like success");
  rmSync(work, { recursive: true });
});

// 6. the batch script reads and saves, nothing else: a slow check once ran inside its clock, so every run counted as a full
// batch and repeated the checks three times (22 to 25 Dec 2026: 46 min for 2 min of reading, the new hour shown 45 min late)
function batches({ readSeconds, readExit = 0, saveExit = 0 }) {
  const work = tmp();
  mkdirSync(join(work, "scripts", "tape"), { recursive: true });
  mkdirSync(join(work, "bin"));
  writeFileSync(join(work, "scripts", "tape", "archive-batches.sh"), readFileSync(join(here, "archive-batches.sh"), "utf8"));
  writeFileSync(join(work, "scripts", "tape", "save-data.sh"), `echo save >> "${work}/calls"; echo $(( $(cat "${work}/clock") + 5 )) > "${work}/clock"; exit ${saveExit}\n`);
  // the clock is a file: a read moves it by the seconds asked, a save by five
  writeFileSync(join(work, "clock"), "1000\n");
  writeFileSync(join(work, "bin", "date"), `#!/bin/sh\ncat "${work}/clock"\n`, { mode: 0o755 });
  const waits = readSeconds.join(" ");
  writeFileSync(join(work, "bin", "node"), `#!/bin/sh\necho read >> "${work}/calls"\nn=$(grep -c read "${work}/calls")\nset -- ${waits}\nshift $(( n - 1 ))\necho $(( $(cat "${work}/clock") + $1 )) > "${work}/clock"\nexit ${readExit}\n`, { mode: 0o755 });
  const r = spawnSync("sh", ["scripts/tape/archive-batches.sh"], { cwd: work, encoding: "utf8", env: { ...process.env, PATH: `${join(work, "bin")}:${process.env.PATH}` } });
  const calls = readFileSync(join(work, "calls"), "utf8").trim().split("\n").join(" ");
  rmSync(work, { recursive: true });
  return { calls, status: r.status };
}
t("archive-batches.sh: a short read is one batch, a full one goes on, and no check runs between a save and the candles", () => {
  assert.deepEqual(batches({ readSeconds: [120] }), { calls: "read save", status: 0 });
  assert.deepEqual(batches({ readSeconds: [600, 90] }), { calls: "read save read save", status: 0 });
  assert.deepEqual(batches({ readSeconds: [600, 600, 600] }), { calls: "read save read save read save", status: 0 });
  assert.equal(batches({ readSeconds: [120], readExit: 1 }).status, 1, "a failed read is announced after its save");
  assert.equal(batches({ readSeconds: [600, 90], saveExit: 1 }).calls, "read save", "a failed save ends the run");
});

// 7. S433: the derived build opens without the history audit: a missing file or a hash mismatch never stops it
t("build-derived.mjs runs on a store with a missing old file and a hash-mismatched one", () => {
  const root = tmp();
  const now = utc("2027-02-28");
  build(root, now - 20 * DAY, now);
  const file = (b) => join(root, "v1", recordPath(chainId, "token-registry", b));
  const run = () => spawnSync("node", [join(here, "build-derived.mjs"), "--dir", root], { cwd: join(here, "..", ".."), encoding: "utf8" });
  const clean = run();
  assert.equal(clean.status, 0, `clean store: ${clean.stderr}`);
  rmSync(file(now - 20 * DAY));
  writeFileSync(file(now - 10 * DAY), readFileSync(file(now - 10 * DAY), "utf8").replace("chain", "xhain"));
  named(() => new TapeStore(root), "missing-file"); // the audit still names both
  const damaged = run();
  assert.equal(damaged.status, 0, `missing + mismatched file stopped the derived build: ${damaged.stderr}`);
  rmSync(root, { recursive: true });
});

for (const [name, fn] of queue) {
  await fn();
  passed++;
  console.log(`ok  ${name}`);
}
console.log(`${passed} ingestion tests passed`);
