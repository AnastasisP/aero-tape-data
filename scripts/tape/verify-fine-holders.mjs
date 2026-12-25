// The five-minute fee series against the protocol itself: what a real holder's earnedFees() grew by between two marks equals the sum of
// the five-minute steps times the holder's weight. Fees reach that figure before the rewards contract books them, so a series that
// counted only booked fees fails here.
// Fees that wait to be booked are divided by a supply that decays by the second, so earnedFees() also grows a little when no fee came in.
// The series leaves that out on purpose (earnedBetween in fine.mjs): it is no revenue. It can be at most what was earned so far times the
// pool's decay between the marks, and that much is allowed.
//   node scripts/tape/verify-fine-holders.mjs --dir <checkout of the fine branch> [--pairs 25] [--hours 1.5] [--seed n] [--holding <token id>:<gauge>]
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAbi } from "viem";
import { clientForUrls, multicallAt, withRetry } from "./client.mjs";
import { loadChains, loadDeployments, rpcsFor } from "./registry-lib.mjs";
import { finePoints, joinDays, unpackMarks } from "../../lib/data/aero-v3/tape/fine.mjs";
import { steady } from "../../lib/data/aero-v3/tape/steady.mjs";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? fallback : process.argv[i + 1]; };
const dir = arg("dir");
if (!dir) { console.error("usage: node scripts/tape/verify-fine-holders.mjs --dir <dir> [--pairs 25] [--hours 1.5] [--seed n]"); process.exit(2); }
const want = Number(arg("pairs", "25"));
let seed = Number(arg("seed", String(Math.floor(Math.random() * 2 ** 31))));
const startSeed = seed;
const rand = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const INDEX = arg("index", "https://raw.githubusercontent.com/AnastasisP/aero-tape-data/derived/derived/v1/index.json");

const abi = parseAbi([
  "function totalSupply() view returns (uint256)",
  "function tokenByIndex(uint256) view returns (uint256)",
  "function allocationChainIds(uint256) view returns (uint256[])",
  "function allocatedGauges(uint256) view returns (address[])",
  "struct ClaimState { uint64 lastGlobalCp; uint64 lastUserCp; }",
  "function feeClaimState(uint256) view returns (ClaimState)",
  "function userRewardCheckpointIndex(uint256) view returns (uint256)",
  "function earnedFees(uint256, uint256) view returns (uint256, uint256)",
  "function balanceOfNFTAt(uint256, uint256) view returns (uint256)",
]);
const at = (address, functionName, args) => ({ address, abi, functionName, args });
const root = loadChains().find((c) => c.role === "root"), cid = root.chainId, { files } = loadDeployments();
const { votingEscrow, voter } = files[`root-${root.slug}.json`].addresses, { leafVoter } = files[`leaf-${root.slug}.json`].addresses;
const client = clientForUrls(root, rpcsFor(root), steady(rpcsFor(root), Date.now, 30_000));
const mc = (block, calls) => withRetry(() => multicallAt(client, BigInt(block), calls));
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

const base = join(dir, "v1", String(cid)), marks = unpackMarks(readJson(join(base, "marks.json")));
const b = marks.at(-1), a = marks.findLast((m) => m.slot <= b.slot - Number(arg("hours", "1.5")) * 12) ?? marks[0];
const index = INDEX.startsWith("http") ? await (await fetch(INDEX)).json() : readJson(INDEX);
const gaugesOf = index.chains[cid].gauges;

const [n] = await mc(b.block, [at(votingEscrow, "totalSupply")]);
const ids = await mc(b.block, Array.from({ length: 160 }, () => at(votingEscrow, "tokenByIndex", [BigInt(Math.floor(rand() * Number(n)))])));
const onBase = (await mc(b.block, ids.map((id) => at(voter, "allocationChainIds", [id])))).map((c, i) => (c.includes(BigInt(cid)) ? ids[i] : null)).filter((x) => x !== null);
const lists = await mc(b.block, onBase.map((id) => at(leafVoter, "allocatedGauges", [id])));
// a holding named by an earlier failure comes first: the drawn ones change with the supply of positions
const named = arg("holding", "").split(",").filter(Boolean).map((h) => ({ id: BigInt(h.split(":")[0]), gauge: h.split(":")[1].toLowerCase() }));
const pairs = [...named, ...onBase.flatMap((id, i) => lists[i].map((g) => ({ id, gauge: g.toLowerCase() })))].filter((p) => gaugesOf[p.gauge] && existsSync(join(base, `${p.gauge}.json`)));
const reads = (m) => mc(m.block, pairs.flatMap(({ id, gauge }) => { const r = gaugesOf[gauge].rewards; return [at(r, "earnedFees", [id, 1000n]), at(r, "balanceOfNFTAt", [id, BigInt(m.ts)]), at(r, "feeClaimState", [id]), at(r, "userRewardCheckpointIndex", [id])]; }));
const [A, B] = await Promise.all([reads(a), reads(b)]);

const wrong = [];
let compared = 0, exact = 0, worst = 0;
for (const [i, { id, gauge }] of pairs.entries()) {
  if (compared >= want) break;
  const [ea, wa, ca, ua] = A.slice(i * 4, i * 4 + 4), [eb, wb, cb, ub] = B.slice(i * 4, i * 4 + 4);
  // a claim, a new allocation or a tiny holding between the marks: not a clean comparison
  if (ua !== ub || ca.lastGlobalCp !== cb.lastGlobalCp || wa < 10n ** 18n || (eb[0] === ea[0] && eb[1] === ea[1])) continue;
  const name = `${gauge}.json`, head = readJson(join(base, name));
  const record = joinDays(head, (head.days ?? []).map((d) => join(base, new Date(d * 86400_000).toISOString().slice(0, 10), name)).filter(existsSync).map(readJson));
  const steps = finePoints(marks, record).filter((p) => p.bucket > a.slot * 300 && p.bucket <= b.slot * 300);
  if (steps.length < 2 || steps.some((p) => !p.feeYield)) continue;
  compared++;
  const [first, last] = [steps[0], steps.at(-1)];
  const decay = steps.slice(1).reduce((s, p) => s + (p.weightFlow ?? 0n), first.weight) - last.weight;
  for (const k of [0, 1]) {
    const token = record.tokens[k], got = steps.reduce((s, p) => s + p.feeYield[token] * (wa + ((wb - wa) * BigInt(p.blockTimestamp - a.ts)) / BigInt(b.ts - a.ts)), 0n) / 10n ** 24n;
    const chain = eb[k] - ea[k], off = got > chain ? got - chain : chain - got;
    // the decay of all the steps, from what was read of all but the first; 1% for the seconds between marks
    const waiting = decay > 0n && last.weight > 0n ? (ea[k] * decay * BigInt(steps.length)) / (last.weight * BigInt(steps.length - 1)) : 0n;
    const over = chain > got && off <= (waiting * 101n) / 100n + 50n ? 0n : off;
    const share = chain === 0n ? (over <= 50n ? 0 : 1) : Number((over * 1_000_000n) / chain) / 1e6;
    if (off <= 50n) exact++;
    worst = Math.max(worst, over <= 50n ? 0 : share);
    if (over > 50n && share > 0.005) wrong.push(`token ${id} gauge ${gauge} ${token}: five-minute steps ${got}, earnedFees ${chain} (${(share * 100).toFixed(2)}%)`);
  }
}
for (const w of wrong.slice(0, 12)) console.error(`  - ${w}`);
// too few holdings that nobody touched between the marks: no verdict, never a failure of the data
console.log(`${wrong.length ? "FAIL" : compared < Math.min(5, want) ? "NOT CHECKED" : "PASS"} (seed ${startSeed}): ${compared} holdings over ${Math.round((b.ts - a.ts) / 60)} min on Base, ${exact} of ${compared * 2} amounts within 50 wei, the furthest ${(worst * 100).toFixed(3)}% off, ${wrong.length} over 0.5%`);
process.exit(wrong.length || compared < Math.min(5, want) ? 1 : 0);
