// DATA-INTEGRITY item 12 (S425): how far back each public RPC endpoint still serves state, measured daily, and what
// the archiver does with it. Pure functions (the reader is injected, no clock, no network); the probe script and the
// archiver call them.
export const PROBE_HOURS = [1, 24, 48];
export const REACH_FRESH = 36 * 3600; // a measurement older than this is not trusted to skip a read
const H = 3600;

/**
 * Probes one endpoint: for each age, whether a state read at head minus that age succeeded.
 *  true   served
 *  false  the node said the state is gone (`isGone(err)`) on every try: the only proof of "not served"
 *  null   unknown: 429, timeout, refused connection, a lagging node's "Unknown state": never a reason to skip a read
 * Every failure, state-gone included (one lagging backend), is retried (`tries`, `sleep` between); the last message is kept (120 chars).
 * @param {(hoursAgo: number) => Promise<unknown>} read throws when the endpoint cannot serve that age
 * @param {number[]} hours
 * @param {{ isGone?: (err: unknown) => boolean, tries?: number, sleep?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<{ served: Record<string, boolean | null>, errors: Record<string, string> }>}
 */
export async function probeEndpoint(read, hours = PROBE_HOURS, { isGone = () => false, tries = 3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const served = {};
  const errors = {};
  for (const h of hours) {
    let allGone = true;
    for (let i = 1; i <= tries; i++) {
      try {
        await read(h);
        served[h] = true;
        delete errors[h];
        break;
      } catch (err) {
        errors[h] = String(err?.shortMessage ?? err?.message ?? err).slice(0, 120);
        if (!isGone(err)) allGone = false;
        served[h] = allGone ? false : null;
        if (i < tries) await sleep(1000 * i);
      }
    }
  }
  return { served, errors };
}

/**
 * The chain's reach from its endpoints (the client falls back across them, so the best endpoint counts).
 *  reachHours        the greatest probe age any endpoint served (0 when none served even the newest)
 *  unservedFromHours the smallest probe age every endpoint said is gone (false, not unknown), null when there is none
 * @param {Array<{ host: string, served: Record<string, boolean | null> }>} endpoints
 */
export function summarizeReach(endpoints, hours = PROBE_HOURS) {
  const ok = hours.filter((h) => endpoints.some((e) => e.served[h] === true));
  const gone = hours.filter((h) => endpoints.length > 0 && endpoints.every((e) => e.served[h] === false));
  return { reachHours: ok.length ? Math.max(...ok) : 0, unservedFromHours: gone.length ? Math.min(...gone) : null };
}

/** The record kept per chain (state/<chainId>/reach.json) and served in health.json. */
export function reachRecord(endpoints, now) {
  return { measuredAt: now, endpoints: endpoints.map((e) => ({ host: e.host, served: e.served })), ...summarizeReach(endpoints) };
}

/**
 * True when an hour must not be asked for: a fresh measurement shows no endpoint served an age below the hour's age,
 * so the read would only fail. Only hours older than the smallest unserved probe count, so an hour inside what a
 * probe proved readable is always read. A missing, stale or fully-served record never skips an hour.
 * @param {number} hour      the hour (unix seconds)
 * @param {number} headTs    the chain's head timestamp at this run
 * @param {{ measuredAt: number, unservedFromHours: number | null } | null | undefined} reach
 */
export function pastMeasuredReach(hour, headTs, reach) {
  if (!reach || reach.unservedFromHours === null || reach.unservedFromHours === undefined) return false;
  if (headTs - reach.measuredAt > REACH_FRESH || reach.measuredAt > headTs + H) return false;
  return headTs - hour > reach.unservedFromHours * H;
}
