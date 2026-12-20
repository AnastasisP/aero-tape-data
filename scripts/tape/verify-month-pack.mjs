// S409 / DATA-INTEGRITY item 11: closed months leave git as one compressed release asset each, with a sha256 in the
// manifest, and come back verified. The repo size is read every hour.
//   node scripts/tape/verify-month-pack.mjs
// 1. monthsToPack: only a month wholly older than the 3-month checkout is packed (1 Jan 2027: Oct and before).
// 2. packMonths on a real store: one tar.gz per chain/metric/month, smaller than its raw files, the manifest holds
//    asset, sha256, bytes and file count; a second run packs nothing new; a day file that no longer matches the
//    manifest refuses the pack.
// 3. restoreMonth from the asset: files back byte for byte; a corrupted asset is refused (sha256) and writes nothing.
// 4. a pruned month (files deleted after the upload) still opens: the store's audit does not need old files.
// 5. repoSizeProblem: silent under 900 MB, names the size and the growth to the limit from there.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { copyFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { TapeStore } from "./store.mjs";
import { monthsToPack, repoSizeProblem, assetName } from "../../lib/data/aero-v3/tape/monthArchive.mjs";
import { loadChains } from "./registry-lib.mjs";
import { packMonths, restoreMonth, pruneArchived } from "./monthPack.mjs";

const here = dirname(fileURLToPath(import.meta.url));
let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log(`ok  ${name}`); };
const H = 3600;
const chainId = loadChains()[0].chainId;
const rec = (c, bucket, i) => ({ schemaVersion: 1, chainId: c, blockNumber: 1000 + i, blockTimestamp: bucket + 5, bucket, source: "chain", class: "E", metric: "token-registry", token: `0x${String(i + 1).padStart(40, "0")}` });

const root = mkdtempSync(join(tmpdir(), "s409-"));
const store = new TapeStore(root, { verify: false });
const first = Date.UTC(2026, 9, 30, 0) / 1000; // 30 Oct 00:00
for (let h = 0; h < 24 * 6; h++) store.appendHour(chainId, first + h * H, [rec(chainId, first + h * H, 1), rec(chainId, first + h * H, 2)], [], []);
const files = Object.keys(store.manifest.files);
assert.ok(files.some((f) => f.includes("/2026-10/")) && files.some((f) => f.includes("/2026-11/")));

await t("monthsToPack: a month is packed only when the 3-month checkout no longer holds it", () => {
  const now = Date.UTC(2027, 0, 1, 5) / 1000;
  assert.deepEqual(monthsToPack({ files, now }).map((g) => g.key), [`${chainId}/token-registry/2026-10`]);
  assert.deepEqual(monthsToPack({ files, now: Date.UTC(2026, 11, 20) / 1000 }), []);
  assert.deepEqual(monthsToPack({ files, now: Date.UTC(2027, 1, 1) / 1000 }).map((g) => g.key), [`${chainId}/token-registry/2026-10`, `${chainId}/token-registry/2026-11`]);
  assert.equal(assetName(`${chainId}/token-registry/2026-10`), `tape-${chainId}-token-registry-2026-10.tar.gz`);
});

const out = mkdtempSync(join(tmpdir(), "s409-out-"));
const now = Date.UTC(2027, 0, 1, 5) / 1000;
let packed;
await t("packMonths: one smaller tar.gz per month, sha256 and bytes in the manifest", async () => {
  packed = packMonths({ root, out, now });
  assert.equal(packed.length, 1);
  const a = new TapeStore(root, { verify: false }).manifest.archives[`${chainId}/token-registry/2026-10`];
  assert.equal(a.asset, `tape-${chainId}-token-registry-2026-10.tar.gz`);
  assert.match(a.sha256, /^[0-9a-f]{64}$/);
  assert.equal(a.bytes, statSync(join(out, a.asset)).size);
  assert.ok(a.bytes < a.rawBytes / 2, `${a.bytes} vs raw ${a.rawBytes}`);
  assert.equal(a.files, files.filter((f) => f.includes("/2026-10/")).length);
  assert.deepEqual(packMonths({ root, out, now }), [], "a second run packs nothing");
});

await t("packMonths: a day file that no longer matches the manifest refuses the pack", () => {
  const dir2 = mkdtempSync(join(tmpdir(), "s409-bad-"));
  const s2 = new TapeStore(dir2, { verify: false });
  for (let h = 0; h < 3; h++) s2.appendHour(chainId, first + h * H, [rec(chainId, first + h * H, 1)], [], []);
  const rel = Object.keys(s2.manifest.files)[0];
  writeFileSync(join(dir2, "v1", rel), "tampered\n");
  assert.throws(() => packMonths({ root: dir2, out: mkdtempSync(join(tmpdir(), "s409-o-")), now }), /does not match the manifest/);
});

await t("restoreMonth: the files come back byte for byte; a corrupted asset writes nothing", async () => {
  const key = `${chainId}/token-registry/2026-10`;
  const rel = files.find((f) => f.includes("/2026-10/"));
  const before = readFileSync(join(root, "v1", rel));
  const bytes = readFileSync(join(out, packed[0].asset));
  const fetchBytes = async (name) => { assert.equal(name, packed[0].asset); return bytes; };
  // the archiver has since moved on to 1 Jan, so the audit no longer requires October's files
  const live = new TapeStore(root, { verify: false });
  live.appendHour(chainId, now - H, [rec(chainId, now - H, 1)], [], []);
  // S456: no proof of an upload, no deletion: not without a fetched dir, not with the packing dir, not with a bad or missing asset
  assert.throws(() => pruneArchived({ root, keys: [key] }), /fetchedDir/);
  assert.throws(() => pruneArchived({ root, keys: [key], fetchedDir: out, packedDir: out }), /proves no upload/);
  const fetched = mkdtempSync(join(tmpdir(), "s456-fetched-"));
  assert.throws(() => pruneArchived({ root, keys: [key], fetchedDir: fetched }), /not fetched back/);
  writeFileSync(join(fetched, packed[0].asset), Buffer.from("not the asset"));
  assert.throws(() => pruneArchived({ root, keys: [key], fetchedDir: fetched }), /does not match the manifest sha256/);
  assert.equal(existsSync(join(root, "v1", rel)), true, "no proof, nothing deleted");
  copyFileSync(join(out, packed[0].asset), join(fetched, packed[0].asset));
  pruneArchived({ root, keys: [key], fetchedDir: fetched, packedDir: out });
  assert.equal(existsSync(join(root, "v1", rel)), false);
  // 4. the store opens without the pruned month
  assert.doesNotThrow(() => new TapeStore(root, { readOnly: true }));
  await restoreMonth({ root, key, fetchBytes });
  assert.deepEqual(readFileSync(join(root, "v1", rel)), before);
  pruneArchived({ root, keys: [key], fetchedDir: fetched });
  const bad = Buffer.from(bytes); bad[bad.length - 9] ^= 0xff;
  await assert.rejects(restoreMonth({ root, key, fetchBytes: async () => bad }), /sha256/);
  assert.equal(existsSync(join(root, "v1", rel)), false, "nothing written from a corrupted asset");
});

await t("S471: the CLI --prune deletes nothing when the fetched dir is the packing dir, with or without --out", () => {
  const dir3 = mkdtempSync(join(tmpdir(), "s471-"));
  const s3 = new TapeStore(dir3, { verify: false });
  for (let h = 0; h < 24 * 6; h++) s3.appendHour(chainId, first + h * H, [rec(chainId, first + h * H, 1)], [], []);
  const out3 = mkdtempSync(join(tmpdir(), "s471-out-"));
  const p3 = packMonths({ root: dir3, out: out3, now });
  assert.ok(p3.length > 0);
  const day = Object.keys(new TapeStore(dir3, { verify: false, readOnly: true }).manifest.files).find((f) => f.includes("/2026-10/"));
  const cli = (...a) => spawnSync(process.execPath, [join(here, "pack-months.mjs"), "--dir", dir3, "--prune", ...a], { encoding: "utf8" });
  // the packing dir passed as --fetched, no --out: the run that deleted everything before
  let r = cli("--fetched", out3);
  assert.notEqual(r.status, 0, "prune with the packing dir must fail");
  assert.equal(existsSync(join(dir3, "v1", day)), true, "no proof, nothing deleted (no --out)");
  // with --out naming the same dir
  r = cli("--fetched", out3, "--out", out3);
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(join(dir3, "v1", day)), true, "no proof, nothing deleted (same --out)");
  // a copy of the packing dir (marker included) is no proof either; only assets that were fetched are
  r = cli("--fetched", out3, "--out", mkdtempSync(join(tmpdir(), "s471-other-")));
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(join(dir3, "v1", day)), true, "the packing dir under another name proves nothing");
});

await t("repoSizeProblem: silent under 900 MB, then names the size", () => {
  assert.equal(repoSizeProblem({ sizeKb: 701377 }), null);
  assert.match(repoSizeProblem({ sizeKb: 930 * 1024 }), /930 MB.*1000 MB/);
});

console.log(`\nS409 PASS: ${n} checks`);
rmSync(root, { recursive: true, force: true });
