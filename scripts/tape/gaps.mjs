// DATA-INTEGRITY item 3: which hours of a chain no run can read any more.
const HOUR = 3600;

/**
 * Every RPC serves state for the last RING_HOURS hours only (chains.json, checked at 47 h). An hour the chain's
 * cursor has not reached and that is older than that cannot be read by this run or any later one: it becomes a
 * gap record, once. Returns the first and last hour to record, or null when the next hour is still readable.
 * @param cursor       newest archived hour of the chain, or null before its first hour
 * @param lastComplete newest complete hour the heads allow
 */
export function planGaps(cursor, lastComplete, ringHours) {
  if (cursor === null) return null;
  const reachStart = lastComplete - (ringHours - 1) * HOUR;
  const from = cursor + HOUR;
  return from < reachStart ? { from, to: reachStart - HOUR, resume: reachStart } : null;
}
