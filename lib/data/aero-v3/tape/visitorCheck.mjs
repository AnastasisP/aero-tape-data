// DATA-INTEGRITY item 8 (S424): the synthetic check reads what a visitor reads, not what the pipeline reports. Pure: the
// caller fetches the raw derived index (and health.json) from the archive and, when it has the site's URL, the site's
// own /api/tape answers; this returns the problems, empty when a visitor would see current, well-formed data.
//   index      derived/v1/index.json as served raw
//   health     derived/v1/health.json as served raw, or null when not published yet
//   apiHealth  /api/tape?op=health, or null when the site is not checked
//   apiMarket  /api/tape?op=market, or null
import { FRESH_WITHIN } from "./healthState.mjs";
import { SCHEMAS, checkDerived, validate } from "./derivedSchema.mjs";

/** Row floors: a build that lost chains or gauges is a failure even when every key is present. */
export const FLOORS = { chains: 7, gauges: 150, baseGauges: 100 };
const SITE_BEHIND = 3600; // the site may lag the archive by its cache (5 min) and a build, not by an hour
const h = (s) => `${(s / 3600).toFixed(1)} h`;

// the site's health answer: the index fallback has no freshness block (derivedFromIndex), a published file has one
const apiHealthSchema = { ...SCHEMAS.health, required: SCHEMAS.health.required.filter((k) => k !== "freshness"), properties: { ...SCHEMAS.health.properties, freshness: { anyOf: [{ type: "null" }, SCHEMAS.health.properties.freshness] } } };

/**
 * Chains the protocol has registered (the root state's own list, in every index) and the archive does not read. Elysium was
 * registered on 2026-11-07, held up to 21.9M AERO of allocations, and nobody was told until 2026-12-25.
 * @param {any} index
 * @returns {string[]}
 */
export function unreadChains(index) {
  return (index?.market?.chainBudgets ?? [])
    .filter((/** @type {{ chainId: number }} */ c) => !index.chains?.[c.chainId])
    .map((/** @type {{ chainId: number, allocated: string | null }} */ c) =>
      `Aero runs on chain ${c.chainId} and the tape does not read it${c.allocated ? ` (${BigInt(c.allocated) / 10n ** 18n} AERO of Allocation Power there)` : ""}: add it to chains.json.`);
}

/**
 * @param {{ now: number, index: any, health?: any, apiHealth?: any, apiMarket?: any }} input
 * @returns {string[]}
 */
export function checkVisitor({ now, index, health = null, apiHealth = null, apiMarket = null }) {
  const problems = [];
  const schema = checkDerived("index.json", index);
  problems.push(...schema.map((e) => `archive ${e}`));
  if (schema.length === 0) {
    const entries = Object.entries(index.chains);
    if (entries.length < FLOORS.chains) problems.push(`archive index has ${entries.length} chains, the floor is ${FLOORS.chains}`);
    const gauges = entries.reduce((n, [, c]) => n + Object.keys(c.gauges).length, 0);
    if (gauges < FLOORS.gauges) problems.push(`archive index has ${gauges} gauges, the floor is ${FLOORS.gauges}`);
    const base = Object.keys(index.chains["8453"]?.gauges ?? {}).length;
    if (base < FLOORS.baseGauges) problems.push(`archive index has ${base} Base gauges, the floor is ${FLOORS.baseGauges}`);
    for (const [id, c] of entries) {
      if (c.cursor === null) problems.push(`archive chain ${id} has no newest hour`);
      else if (now - c.cursor > FRESH_WITHIN) problems.push(`archive chain ${id} newest hour is ${h(now - c.cursor)} old (limit ${h(FRESH_WITHIN)})`);
    }
  }
  if (health) {
    problems.push(...checkDerived("health.json", health).map((e) => `archive ${e}`));
    if (typeof health.generatedAt === "number" && now - health.generatedAt > FRESH_WITHIN) problems.push(`archive health.json was built ${h(now - health.generatedAt)} ago (limit ${h(FRESH_WITHIN)})`);
  }
  if (apiHealth) {
    const errs = validate(apiHealthSchema, apiHealth).map((e) => `site /api/tape?op=health ${e}`);
    problems.push(...errs);
    if (errs.length === 0 && schema.length === 0) {
      for (const [id, c] of Object.entries(index.chains)) {
        const served = apiHealth.chains[id]?.newestHour ?? null;
        if (c.cursor !== null && (served === null || c.cursor - served > SITE_BEHIND)) problems.push(`site serves chain ${id} up to ${served === null ? "nothing" : h(now - served) + " ago"}, the archive has ${h(now - c.cursor)} ago`);
      }
    }
  }
  if (apiMarket) {
    const errs = validate(SCHEMAS.index.properties.market, apiMarket).map((e) => `site /api/tape?op=market ${e}`);
    problems.push(...errs);
    if (errs.length === 0 && now - apiMarket.bucket > FRESH_WITHIN) problems.push(`site market state is ${h(now - apiMarket.bucket)} old (limit ${h(FRESH_WITHIN)})`);
  }
  return problems;
}
