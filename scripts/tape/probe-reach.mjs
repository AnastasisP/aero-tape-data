// DATA-INTEGRITY item 12 (S425): once a day, ask each public RPC endpoint of each chain for a state read at head
// minus 1 h, 24 h and 48 h, and keep what it served in state/<chainId>/reach.json. build-derived puts it in health.json;
// the archiver does not ask for an hour older than the smallest age no endpoint served.
//   node scripts/tape/probe-reach.mjs --out <data dir> [--chains a,b]
import { clientForUrls, MULTICALL3 } from "./client.mjs";
import { loadChains, rpcsFor } from "./registry-lib.mjs";
import { firstBlockAtOrAfter } from "./blocks.mjs";
import { TapeStore } from "./store.mjs";
import { isStateGone } from "./gaps.mjs";
import { parseAbi } from "viem";
import { probeEndpoint, reachRecord } from "../../lib/data/aero-v3/tape/reach.mjs";

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i === -1 ? undefined : process.argv[i + 1]; };
const out = arg("out");
if (!out) { console.error("usage: node scripts/tape/probe-reach.mjs --out <dir> [--chains a,b]"); process.exit(2); }
const only = arg("chains")?.split(",");
const abi = parseAbi(["function getBlockNumber() view returns (uint256)"]);
const store = new TapeStore(out, { verify: false });
const hostOf = (u) => { try { return new URL(u).host; } catch { return "endpoint"; } };

for (const chain of loadChains().filter((c) => !only || only.includes(c.slug))) {
  const endpoints = [];
  for (const url of rpcsFor(chain)) {
    const client = clientForUrls(chain, [url]);
    let head = null;
    let lo = null;
    const read = async (hoursAgo) => {
      head ??= await client.getBlock({ blockTag: "latest" });
      lo ??= await client.getBlock({ blockNumber: 0n });
      const block = await firstBlockAtOrAfter(client, head.timestamp - BigInt(hoursAgo * 3600), lo, head);
      // a state read, not a header read: pruned nodes keep headers
      await client.readContract({ address: MULTICALL3, abi, functionName: "getBlockNumber", blockNumber: block.number });
    };
    endpoints.push({ host: hostOf(url), ...(await probeEndpoint(read, undefined, { isGone: isStateGone })) });
  }
  const rec = reachRecord(endpoints.map(({ host, served }) => ({ host, served })), Math.floor(Date.now() / 1000));
  store.writeState(chain.chainId, "reach", rec);
  console.log(`${chain.slug}: reach ${rec.reachHours} h, unserved from ${rec.unservedFromHours ?? "none"} h; ${endpoints.map((e) => `${e.host} ${Object.entries(e.served).map(([h, v]) => `${h}h:${v === null ? "?" : v ? "ok" : "gone"}`).join(" ")}`).join(" | ")}`);
}
