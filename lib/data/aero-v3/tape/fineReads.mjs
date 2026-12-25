// What is read of one gauge at a five-minute mark, and how the answers become a stored reading (RAW in fine.mjs). One definition for the
// reader that fills the files (scripts/tape/fine-read.mjs) and for the page, which reads the newest marks of the open pool itself.
import { parseAbi } from "viem";

/** The gauge's side of the leaf voter, its rewards contract, its factory: only what a mark needs. */
export const fineAbi = parseAbi([
  "struct Point { int128 bias; int128 slope; uint48 ts; uint128 permanentStakeBalance; }",
  "function gaugeStates(address) view returns (uint128 ceiling, uint128 claimed, uint48 lastSettlement, bool isRegistered, bool isActivated, uint128 surplus, uint256 lastIndex, uint256 lastTimeIndex, Point point)",
  "function gaugeSlopeChanges(address, uint48) view returns (int128)",
  "function feeRewardPerVotingPower() view returns (uint256, uint256, uint256, uint256)",
  "function bufferedFees0() view returns (uint256)",
  "function bufferedFees1() view returns (uint256)",
  "function lastPendingFees0() view returns (uint256)",
  "function lastPendingFees1() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function pendingFees() view returns (uint256, uint256)",
  "function gaugeFactory() view returns (address)",
  "function emissionCap(address) view returns (uint128)",
]);

/** The pool's own running totals, kept by its tape contract: one shape for v2 pools, one for concentrated (CL) pools. */
export const poolTapeAbi = parseAbi([
  "function accumulators(address) view returns (uint128 cumulativeFee0, uint128 cumulativeFee1, uint128 cumulativeVolume0, uint128 cumulativeVolume1, uint128 cumulativeMevVolume0, uint128 cumulativeMevVolume1, uint128 cumulativeMevFee0, uint128 cumulativeMevFee1, uint48 lastSwapTimestamp, uint48 swapCount)",
]);
export const clPoolTapeAbi = parseAbi([
  "struct Accumulator { uint40 lastSwapTimestamp; uint40 lastObservationTimestamp; uint32 swapCount; int24 lastTick; int24 intervalMaxTick; int24 intervalMinTick; int24 intervalOpenTick; uint48 volatilityCorrob; uint120 cumulativeVolume0; uint120 cumulativeVolume1; uint16 intervalSwapCount; uint120 cumulativeFee0; uint120 cumulativeFee1; uint8 volatilityRingHead; uint8 volatilityRingCount; uint120 cumulativeMevVolume0; uint120 cumulativeMevVolume1; uint8 nOver; uint120 cumulativeMevFee0; uint120 cumulativeMevFee1; }",
  "function accumulators(address) view returns (Accumulator)",
]);

const REWARDS = ["feeRewardPerVotingPower", "bufferedFees0", "bufferedFees1", "lastPendingFees0", "lastPendingFees1", "totalSupply"];
export const CALLS_PER_GAUGE = 1 + REWARDS.length + 3;

/**
 * @typedef {{ gauge: string, rewards: string, factory: string, tape: string, pool: string, poolType: string }} FineLinks where a gauge is read
 * @param {string} leafVoter
 * @param {FineLinks} g
 * @returns {any[]} the reads of one gauge, the same at every mark
 */
export function callsOf(leafVoter, g) {
  return [
    { address: leafVoter, abi: fineAbi, functionName: "gaugeStates", args: [g.gauge] },
    ...REWARDS.map((functionName) => ({ address: g.rewards, abi: fineAbi, functionName })),
    { address: g.gauge, abi: fineAbi, functionName: "pendingFees" },
    { address: g.factory, abi: fineAbi, functionName: "emissionCap", args: [g.gauge] },
    { address: g.tape, abi: g.poolType === "cl" ? clPoolTapeAbi : poolTapeAbi, functionName: "accumulators", args: [g.pool] },
  ];
}

const text = (/** @type {any} */ v) => (typeof v === "bigint" ? v.toString() : String(Number(v)));

/**
 * The answers to callsOf() as RAW and the supply they go with.
 * @param {any[]} v
 * @returns {{ raw: string[], supply: bigint }}
 */
export function rawOf(v) {
  const p = v[0][8], [acc0, acc1] = v[1], [pend0, pend1] = v[7];
  const t = Array.isArray(v[9])
    ? { fee0: v[9][0], fee1: v[9][1], vol0: v[9][2], vol1: v[9][3], swaps: v[9][9] }
    : { fee0: v[9].cumulativeFee0, fee1: v[9].cumulativeFee1, vol0: v[9].cumulativeVolume0, vol1: v[9].cumulativeVolume1, swaps: v[9].swapCount };
  return { raw: [p.bias, p.slope, p.ts, p.permanentStakeBalance, acc0, acc1, v[2], v[3], v[4], v[5], pend0, pend1, v[8], t.fee0, t.fee1, t.vol0, t.vol1, t.swaps].map(text), supply: v[6] };
}
