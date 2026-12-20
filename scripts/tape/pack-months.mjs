// S409/S456: the monthly job of the data repo. Run on the first of a month, after the archive push, in two steps.
//   node scripts/tape/pack-months.mjs --dir <data checkout> --out <dir for the assets>
// packs each closed month older than the 3-month checkout into <out>/tape-<chain>-<metric>-<yyyy-mm>.tar.gz and
// records its sha256 in the manifest. The workflow then uploads <out>/* to the release `tape-archive`
// (`gh release upload tape-archive <out>/* --clobber`) and fetches each asset back into ANOTHER directory. Then:
//   node scripts/tape/pack-months.mjs --dir <data checkout> --prune --fetched <dir of the fetched assets>
// deletes the day files of a month only if its fetched asset matches the manifest's sha256. --prune packs nothing;
// without --fetched or without --out (the packing dir, so it can be told apart from the fetched one) it deletes
// nothing, and a --fetched dir that packMonths wrote to (it holds a marker file) is refused. Readers: restoreMonth in monthPack.mjs.
import { packMonths, pruneArchived } from "./monthPack.mjs";
import { TapeStore } from "./store.mjs";

const arg = (n) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : undefined);
const root = arg("dir");
const out = arg("out");
const fetched = arg("fetched");
if (process.argv.includes("--prune")) {
  if (!root || !fetched || !out) { console.error("usage: pack-months.mjs --dir <checkout> --prune --out <the packing dir> --fetched <another dir, assets fetched back from the release>"); process.exit(2); }
  const keys = Object.keys(new TapeStore(root, { verify: false, readOnly: true }).manifest.archives);
  try { pruneArchived({ root, keys, fetchedDir: fetched, packedDir: out }); } catch (e) { console.error(e.message); process.exit(1); }
  console.log(`pruned the day files of ${keys.length} archived months, each proven by its fetched asset`);
} else {
  if (!root || !out) { console.error("usage: pack-months.mjs --dir <checkout> --out <dir>"); process.exit(2); }
  const packed = packMonths({ root, out, now: Math.floor(Date.now() / 1000) });
  for (const p of packed) console.log(`packed ${p.key} -> ${p.asset}`);
  if (!packed.length) console.log("nothing to pack");
}
