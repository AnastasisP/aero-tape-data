// S409: closed months of the store leave git as one tar.gz release asset each; the manifest keeps the sha256.
//   packMonths   verify the month's day files against the manifest, tar.gz them into `out`, record the archive
//   pruneArchived delete the day files of archived months, only those whose asset was fetched back and matched the sha256
//   restoreMonth fetch an asset, check its sha256, extract it, check every file against the manifest
// The manifest keeps the hash of every day file, archived or not, so the append-only proof does not shrink.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { TapeStore, TapeStoreError, STORE_VERSION } from "./store.mjs";
import { assetName, monthsToPack } from "../../lib/data/aero-v3/tape/monthArchive.mjs";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const vdir = (root) => join(root, STORE_VERSION);
/** packMonths leaves this file in `out` (a dotfile, so `gh release upload <out>/*` skips it). A directory that has it is a packing directory, never proof of an upload. */
export const PACKED_MARKER = ".packed-by-pack-months";

/** Packs every closed month not yet archived. Returns [{ key, asset, path }] for the ones packed now. */
export function packMonths({ root, out, now }) {
  const store = new TapeStore(root, { verify: false });
  const todo = monthsToPack({ files: Object.keys(store.manifest.files), now }).filter((g) => !store.manifest.archives[g.key]);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, PACKED_MARKER), "packed here; assets fetched back from the release belong in another directory\n");
  const done = [];
  for (const { key, files } of todo) {
    let rawBytes = 0;
    for (const rel of files) {
      const abs = join(vdir(root), rel);
      const m = store.manifest.files[rel];
      if (!existsSync(abs)) throw new TapeStoreError("missing-file", `tape: ${rel} is in the manifest but missing; restore its month first`);
      const buf = readFileSync(abs);
      if (buf.length !== m.bytes || sha(buf) !== m.sha256) throw new TapeStoreError("hash-mismatch", `tape: ${rel} content does not match the manifest hash; the month is not packed`);
      rawBytes += buf.length;
    }
    const asset = assetName(key);
    const path = join(out, asset);
    execFileSync("tar", ["-czf", path, "-C", vdir(root), ...files]);
    store.recordArchive(key, { asset, sha256: sha(readFileSync(path)), bytes: statSync(path).size, rawBytes, files: files.length });
    done.push({ key, asset, path });
  }
  return done;
}

/**
 * Deletes the day files of archived months, and only of a month whose asset is proven uploaded: `fetchedDir` holds
 * the assets as fetched back from the release (never the directory packMonths wrote to), and each must match the
 * manifest's sha256. Every key is checked before any file is deleted; one failure deletes nothing.
 */
export function pruneArchived({ root, keys, fetchedDir, packedDir }) {
  if (!fetchedDir) throw new Error("tape: prune needs fetchedDir, the assets fetched back from the release; nothing pruned");
  if (packedDir && resolve(packedDir) === resolve(fetchedDir)) throw new Error("tape: fetchedDir is the directory the assets were packed into, so it proves no upload; nothing pruned");
  if (existsSync(join(fetchedDir, PACKED_MARKER))) throw new Error("tape: fetchedDir is a directory packMonths wrote to, so it proves no upload; nothing pruned");
  const store = new TapeStore(root, { verify: false, readOnly: true });
  for (const key of keys) {
    const a = store.manifest.archives[key];
    if (!a) throw new Error(`tape: ${key} has no archive record; nothing pruned`);
    const path = join(fetchedDir, a.asset);
    if (!existsSync(path)) throw new Error(`tape: ${a.asset} was not fetched back from the release; nothing pruned`);
    if (sha(readFileSync(path)) !== a.sha256) throw new TapeStoreError("hash-mismatch", `tape: fetched ${a.asset} does not match the manifest sha256; nothing pruned`);
  }
  for (const key of keys) {
    for (const rel of Object.keys(store.manifest.files).filter((f) => f.startsWith(`${key}/`))) rmSync(join(vdir(root), rel), { force: true });
  }
}

/** Brings one archived month back. `fetchBytes(assetName)` returns the asset's bytes; nothing is written if its sha256 differs. */
export async function restoreMonth({ root, key, fetchBytes }) {
  const store = new TapeStore(root, { verify: false, readOnly: true });
  const a = store.manifest.archives[key];
  if (!a) throw new Error(`tape: ${key} has no archive record`);
  const bytes = Buffer.from(await fetchBytes(a.asset));
  if (sha(bytes) !== a.sha256) throw new TapeStoreError("hash-mismatch", `tape: asset ${a.asset} does not match the manifest sha256`);
  const tmp = mkdtempSync(join(tmpdir(), "restore-"));
  try {
    const file = join(tmp, a.asset);
    writeFileSync(file, bytes);
    execFileSync("tar", ["-xzf", file, "-C", vdir(root)]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  for (const rel of Object.keys(store.manifest.files).filter((f) => f.startsWith(`${key}/`))) {
    const m = store.manifest.files[rel];
    const buf = readFileSync(join(vdir(root), rel));
    if (buf.length !== m.bytes || sha(buf) !== m.sha256) throw new TapeStoreError("hash-mismatch", `tape: ${rel} restored from ${a.asset} does not match the manifest`);
  }
}
