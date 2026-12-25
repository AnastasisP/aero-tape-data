// Once an hour, after the readings: the five-minute tape against the hourly one and against real holders. The verdict goes into
// v1/state.json, where the watchdog reads it. A check that could not run (a node that does not answer) leaves the last verdict with its time.
//   node scripts/tape/fine-check.mjs --dir <checkout of the fine branch>
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.argv[process.argv.indexOf("--dir") + 1];
if (!process.argv.includes("--dir") || !dir) { console.error("usage: node scripts/tape/fine-check.mjs --dir <dir>"); process.exit(2); }
const said = ["verify-fine.mjs", "verify-fine-holders.mjs"].map((script) => {
  const { stdout, stderr } = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), script), "--dir", dir], { encoding: "utf8", timeout: 240_000 });
  console.log(`${script}\n${stdout}${stderr}`);
  return stdout.split("\n").findLast((line) => /^(PASS|FAIL)/.test(line)) ?? null;
});
const failed = said.some((line) => line?.startsWith("FAIL"));
if (failed || said.every(Boolean)) {
  const file = join(dir, "v1", "state.json"), state = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...state, checked: { at: Math.floor(Date.now() / 1000), ok: !failed, said: said.filter(Boolean) } }));
}
process.exit(failed ? 1 : 0);
