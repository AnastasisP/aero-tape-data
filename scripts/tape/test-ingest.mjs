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
import { planGaps } from "./gaps.mjs";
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
const t = (name, fn) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};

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

// 3. a 40-day stall: hours past the RPC reach become one gap record each, once
t("40-day stall: one gap per unreadable hour, the next run starts at the reach and records none again", () => {
  const root = tmp();
  const cursor = utc("2027-03-01") + 4 * HOUR;
  const store = build(root, cursor - 3 * DAY, cursor - (cursor % DAY));
  const c0 = store.cursor(chainId);
  const lastComplete = c0 + 40 * DAY;
  const plan = planGaps(c0, lastComplete, 48);
  assert.ok(plan);
  const n = store.recordGaps(chainId, plan.from, plan.to, "beyond-rpc-reach", ["token-leaf-state"]);
  assert.equal(n, (plan.to - plan.from) / HOUR + 1);
  assert.equal(n, 40 * 24 - 48); // the 48 newest hours stay readable
  assert.equal(plan.resume, lastComplete - 47 * HOUR);
  assert.equal(store.cursor(chainId), plan.resume - HOUR);
  assert.equal(new Set(store.gaps(chainId).map((g) => g.bucket)).size, n); // one each
  const again = new TapeStore(root); // survives a reopen with the audit
  assert.equal(again.gaps(chainId).length, n);
  assert.equal(planGaps(again.cursor(chainId), lastComplete, 48), null); // never retried
  named(() => again.recordGaps(chainId, plan.from, plan.to, "x"), "gap-overlap");
  assert.equal(planGaps(c0, c0 + 10 * HOUR, 48), null); // a short stall is not a gap
  assert.equal(planGaps(null, lastComplete, 48), null);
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

// 5. a push conflict ends save-data.sh in a non-zero exit, and the audit exits non-zero without touching the data
t("push conflict: save-data.sh exits non-zero; audit.sh never saves", () => {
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
  const a = spawnSync("sh", [join(here, "audit.sh"), join(work, "no-such-dir")], { cwd: join(here, "..", ".."), encoding: "utf8" });
  assert.notEqual(a.status, 0);
  rmSync(work, { recursive: true });
});

// 6. the order in the batch script: the save comes before the audit and the audit never stops the run
t("archive-batches.sh saves before it audits and does not exit on an audit failure", () => {
  const sh = readFileSync(join(here, "archive-batches.sh"), "utf8");
  const save = sh.indexOf("sh scripts/tape/save-data.sh");
  const audit = sh.indexOf("sh scripts/tape/audit.sh");
  assert.ok(save > 0 && audit > save);
  assert.ok(!/audit\.sh[^\n]*\|\| exit/.test(sh));
  assert.ok(!/verify-archive|verify-exact/.test(sh));
});

console.log(`${passed} ingestion tests passed`);
