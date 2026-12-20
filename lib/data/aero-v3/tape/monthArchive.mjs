// S409 (DATA-INTEGRITY item 11): which closed months leave git as a release asset, and when the repo is too big.
// Pure: no file or network access, so a check can run it at any date.
export const KEEP_MONTHS = 3; // the workflow checks out the current month and the two before it
export const RELEASE_TAG = "tape-archive";
export const SIZE_WARN_MB = 900; // GitHub's guidance is 1 GB; the warning leaves room to act
export const SIZE_LIMIT_MB = 1000;

/** `<chain>/<metric>/<yyyy-mm>` of a manifest file path `<chain>/<metric>/<yyyy-mm>/<yyyy-mm-dd>.jsonl`. */
export const monthKeyOf = (rel) => rel.split("/").slice(0, 3).join("/");

/** The release asset's file name for a month key. */
export const assetName = (key) => `tape-${key.replace(/\//g, "-")}.tar.gz`;

/** The download URL of an asset of the data repo's release. */
export const assetUrl = (repo, name) => `https://github.com/${repo}/releases/download/${RELEASE_TAG}/${name}`;

/**
 * Months that no checkout holds any more: wholly before the first day of the month `keepMonths - 1` months back.
 * @returns {{ key: string, files: string[] }[]} sorted by key
 */
export function monthsToPack({ files, now, keepMonths = KEEP_MONTHS }) {
  const d = new Date(now * 1000);
  const cut = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (keepMonths - 1), 1)).toISOString().slice(0, 7);
  const groups = new Map();
  for (const rel of files) {
    const key = monthKeyOf(rel);
    if (key.split("/")[2] >= cut) continue;
    (groups.get(key) ?? groups.set(key, []).get(key)).push(rel);
  }
  return [...groups].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, list]) => ({ key, files: list.sort() }));
}

/** A line for the watchdog when the repo nears GitHub's size guidance, else null. `sizeKb` is the API's `size`. */
export function repoSizeProblem({ sizeKb }) {
  const mb = Math.round(sizeKb / 1024);
  if (mb < SIZE_WARN_MB) return null;
  return `The data repo is ${mb} MB, near GitHub's ${SIZE_LIMIT_MB} MB guidance: move closed months to release assets and replace the history of \`data\` (specs/goal/DATA-INTEGRITY.md item 11).`;
}
