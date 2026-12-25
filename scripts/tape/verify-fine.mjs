// The five-minute tape against the hourly one, which is read apart from it and checked on chain (A5, A6). At every full hour both read
// the same block, so: the weight is the same to the wei, and twelve five-minute volumes, swap fees and swaps add up to the hour's.
//   node scripts/tape/verify-fine.mjs --dir <checkout of the fine branch> [--hourly <dir or url of derived/v1>] [--chains 8453,10] [--hours 3]
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { STEP, finePoints, joinDays, unpackMarks } from "../../lib/data/aero-v3/tape/fine.mjs";
import { fineLpPoints } from "../../lib/data/aero-v3/tape/fineLp.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1]; };
const dir = arg("dir");
if (!dir) { console.error("usage: node scripts/tape/verify-fine.mjs --dir <dir> [--hourly <dir|url>] [--chains a,b] [--hours n]"); process.exit(2); }
const HOURLY = arg("hourly", "https://raw.githubusercontent.com/AnastasisP/aero-tape-data/derived/derived/v1");
const hoursBack = Number(arg("hours", "3"));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const hourly = async (rel) => {
  if (!HOURLY.startsWith("http")) return existsSync(join(HOURLY, rel)) ? readJson(join(HOURLY, rel)) : null;
  const res = await fetch(`${HOURLY}/${rel}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${rel}: HTTP ${res.status}`);
  return res.json();
};
const sum = (points, series, token) => points.reduce((a, p) => { const v = token ? p[series]?.[token] : p[series]; return a === null || v === null || v === undefined ? null : a + v; }, 0n);

const ids = arg("chains")?.split(",") ?? readdirSync(join(dir, "v1")).filter((d) => /^\d+$/.test(d));
let compared = 0, sums = 0;
const wrong = [];
await Promise.all(ids.map(async (id) => {
  const base = join(dir, "v1", id);
  const marks = unpackMarks(readJson(join(base, "marks.json")));
  const full = marks.filter((m) => (m.slot * STEP) % 3600 === 0).slice(-hoursBack);
  const days = [...new Set(full.map((m) => new Date(m.slot * STEP * 1000).toISOString().slice(0, 10)))];
  const [core, lp] = await Promise.all(["1h", "lp/1h"].map(async (k) => { const files = await Promise.all(days.map((d) => hourly(`${id}/${k}/${d}.json`))); return (gauge) => new Map(files.flatMap((f) => (f?.gauges[gauge] ?? []).map((c) => [c.bucket, c]))); }));
  let n = 0;
  for (const name of readdirSync(base).filter((f) => /^0x[0-9a-f]{40}\.json$/.test(f))) {
    const gauge = name.slice(0, -5), head = readJson(join(base, name));
    const files = (head.days ?? []).map((d) => join(base, new Date(d * 86400_000).toISOString().slice(0, 10), name)).filter(existsSync).map(readJson);
    const record = joinDays(head, files), points = finePoints(marks, record), pool = fineLpPoints(marks, record);
    const h = core(gauge), l = lp(gauge);
    for (const m of full) {
      const at = m.slot * STEP, c = h.get(at), p = points.find((x) => x.bucket === at);
      if (!c || !p) continue;
      compared++; n++;
      if (c.closeBlock !== p.blockNumber) wrong.push(`${id} ${gauge} ${at}: block ${p.blockNumber}, the hour has ${c.closeBlock}`);
      if (c.series.weight.v !== p.weight.toString()) wrong.push(`${id} ${gauge} ${at}: weight ${p.weight}, the hour has ${c.series.weight.v}`);
      const twelve = pool.filter((x) => x.bucket > at - 3600 && x.bucket <= at), side = l.get(at);
      if (twelve.length < 12 || !side?.series.poolVolume) continue;
      for (const series of ["poolVolume", "poolSwapFees"]) for (const [token, { v }] of Object.entries(side.series[series] ?? {})) {
        const s = sum(twelve, series, token);
        sums++;
        if (s !== null && s.toString() !== v) wrong.push(`${id} ${gauge} ${at}: ${series} ${s}, the hour has ${v}`);
      }
      const swaps = sum(twelve, "poolSwaps");
      if (swaps !== null && swaps.toString() !== side.series.poolSwaps.v) wrong.push(`${id} ${gauge} ${at}: ${swaps} swaps, the hour has ${side.series.poolSwaps.v}`);
    }
  }
  console.log(`${id}: ${full.length} full hours, ${n} pool hours compared`);
}));
for (const w of wrong.slice(0, 20)) console.error(`  - ${w}`);
console.log(`${wrong.length ? "FAIL" : "PASS"}: ${compared} weights and blocks, ${sums} hourly sums, ${wrong.length} differ`);
process.exit(wrong.length || !compared ? 1 : 0);
