// DATA-INTEGRITY item 3: which hours of a chain no run can read any more.
const HOUR = 3600;

/**
 * RING_HOURS (48, chains.json, checked at 47 h) is a floor of what an RPC serves, not a limit: run 47882339548 read
 * and pushed hours 5-6 days old. So the constant never makes a gap. An hour is a gap only when it lies past the
 * floor AND its read failed with "the node no longer has that state" (after the retries). Anything else (429,
 * timeout, a revert) stays an error: the run fails and the next run reads the hour again.
 * @param hour         the hour being read
 * @param lastComplete newest complete hour the heads allow
 */
export function beyondFloor(hour, lastComplete, ringHours) {
  return hour < lastComplete - (ringHours - 1) * HOUR;
}

// Only wording that says the state was discarded for good. NOT "Unknown state", "header not found" or "block ... not
// found": drpc Robinhood answers those from a node that lags while another node still has the state (2026-10-26,
// archive.mjs A56), so they stay errors and the retries run (S437).
const STATE_GONE = /missing trie node|state (is )?(not available|pruned|already discarded)|historical state|pruned/i;
/** True for a failure that says the node no longer holds the state or block asked for. */
export function isStateGone(err) {
  return STATE_GONE.test([err?.shortMessage, err?.details, err?.message].filter(Boolean).join(" "));
}

/**
 * Reads one hour. When the read fails with a state-gone error and the hour is past the floor, records the hour
 * as a gap (once: the cursor moves past it) and returns null; every other failure is rethrown.
 * @param read   async () => value
 * @param record (hour) => void, writes the gap record
 */
export async function readOrGap(hour, lastComplete, ringHours, read, record) {
  try {
    return await read();
  } catch (err) {
    if (!beyondFloor(hour, lastComplete, ringHours) || !isStateGone(err)) throw err;
    record(hour);
    return null;
  }
}
