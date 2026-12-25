// What a pool is, fixed when it is made: a CL pool's tick spacing, or which of the two basic factories made it.
import { parseAbi } from "viem";

const abi = parseAbi(["function tickSpacing() view returns (int24)", "function factory() view returns (address)"]);
const lc = (a) => a?.toLowerCase();

/**
 * @param pools Array<{ pool: string, poolType: "cl" | "v2" }>
 * @param factories { volatile: string, stable: string }: the chain's two basic factories
 * @returns one answer per pool, in order: { kind: "cl", tickSpacing } | { kind: "stable" | "volatile", tickSpacing: null } | null.
 * null = the read failed, or a basic pool of a factory we do not know: it stays unnamed, never guessed.
 */
export async function readPoolTypes(client, pools, factories) {
  const res = await client.multicall({ allowFailure: true, contracts: pools.map((p) => ({ address: p.pool, abi, functionName: p.poolType === "cl" ? "tickSpacing" : "factory" })) });
  return pools.map((p, i) => {
    if (res[i].status !== "success") return null;
    if (p.poolType === "cl") return { kind: "cl", tickSpacing: Number(res[i].result) };
    const kind = Object.keys(factories).find((k) => lc(factories[k]) === lc(res[i].result));
    return kind ? { kind, tickSpacing: null } : null;
  });
}
