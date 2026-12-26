// DATA-INTEGRITY item 9 (S424): one schema per derived file, shared by the producer (scripts/tape/build-derived.mjs
// validates every file before it is written, so nothing malformed is pushed) and the consumer (the site's CI checks a
// fixture, the watchdog checks the file a visitor reads). Plain JS, no dependencies, so the data repo can run it.
// The schemas are JSON Schema (draft 2020-12 subset: type, required, properties, items, additionalProperties,
// enum, const, minimum, minItems, pattern). They name the keys a reader depends on; extra keys are allowed, so a
// producer may add a field, but may not drop or retype one.

const int = { type: "integer" };
const uint = { type: "integer", minimum: 0 };
const str = { type: "string" };
const uintStr = { type: "string", pattern: "^[0-9]+$" };
const nullableInt = { type: ["integer", "null"] };
const nullableUintStr = { anyOf: [{ type: "null" }, uintStr] };
const orNull = (schema) => ({ anyOf: [{ type: "null" }, schema] });
const obj = (required, properties = {}) => ({ type: "object", required, properties });
const mapOf = (additionalProperties) => ({ type: "object", additionalProperties });

const candle = obj(["bucket", "hours", "closeBlock", "closeTimestamp", "series"], {
  bucket: uint,
  hours: { type: "integer", minimum: 1 },
  closeBlock: uint,
  closeTimestamp: uint,
  series: { type: "object" },
});
const gaugeCandles = mapOf({ type: "array", items: candle });
const periodFile = (extra = []) => obj(["schemaVersion", "chainId", "tf", "period", "source", "gauges", ...extra], {
  schemaVersion: { const: 1 },
  chainId: uint,
  tf: { enum: ["1h", "4h", "1d", "1w"] },
  period: str,
  source: { const: "chain" },
  gauges: gaugeCandles,
});

const chainHealth = obj(["state", "newestHour", "lagSeconds", "completeness7d", "lastError"], {
  state: { enum: ["ok", "catching_up", "gap_recorded", "failed"] },
  newestHour: nullableInt,
  lagSeconds: nullableInt,
  completeness7d: { anyOf: [{ type: "null" }, obj(["present", "expected", "gaps"], { present: uint, expected: uint, gaps: uint, since: uint })] },
  lastError: { type: ["string", "null"] },
  // S425: the daily RPC reach probe; absent in files built before it, null until the first probe
  reach: orNull(obj(["measuredAt", "endpoints", "reachHours", "unservedFromHours"], { measuredAt: uint, endpoints: { type: "array" }, reachHours: uint, unservedFromHours: nullableInt })),
});

export const SCHEMAS = {
  index: obj(["schemaVersion", "series", "lpSeries", "emissionSeries", "timeframes", "chains", "market", "allocThrough", "health", "status"], {
    schemaVersion: { const: 1 },
    series: { type: "object" },
    lpSeries: { type: "object" },
    emissionSeries: { type: "object" },
    timeframes: { type: "array", items: { enum: ["1h", "4h", "1d", "1w"] }, minItems: 1 },
    chains: mapOf(obj(["slug", "name", "cursor", "tokens", "gauges"], { slug: str, name: str, cursor: nullableInt, tokens: { type: "object" }, gauges: { type: "object" } })),
    // S452: market is null with no root-state rows; allocated and idle are null at a week-boundary hour (a chain budget is left out, not guessed)
    market: orNull(obj(["bucket", "totalVotingPower", "allocated", "idle"], { bucket: uint, totalVotingPower: uintStr, allocated: nullableUintStr, idle: nullableUintStr })),
    allocThrough: mapOf(nullableInt),
    // S1366: absent in an index built before 26 Dec 2026
    allocFrom: mapOf(uint),
    // S452: null with no run log (archiveHealth([]))
    health: orNull(obj(["chains"], { chains: { type: "object" } })),
    status: mapOf(obj(["ok"], { ok: { type: "boolean" } })),
  }),
  health: obj(["schemaVersion", "generatedAt", "state", "chains", "freshness"], {
    schemaVersion: { const: 1 },
    generatedAt: uint,
    state: { enum: ["ok", "catching_up", "gap_recorded", "failed"] },
    chains: mapOf(chainHealth),
    freshness: obj(["thresholdSeconds", "target", "windowDays", "chains"], { thresholdSeconds: uint, target: { type: "number" }, windowDays: uint, chains: { type: "object" } }),
  }),
  candles: periodFile(),
  sideCandles: periodFile(["side"]),
  allocHours: obj(["schemaVersion", "chainId", "day", "hours"], {
    schemaVersion: { const: 1 },
    chainId: uint,
    day: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    hours: { type: "array", items: { type: "array", minItems: 3, items: uint } },
  }),
  allocShard: obj(["schemaVersion", "chainId", "source", "class", "tokens"], {
    schemaVersion: { const: 1 },
    chainId: uint,
    source: { const: "chain" },
    class: { const: "D" },
    tokens: { type: "object" },
  }),
  globalHours: obj(["schemaVersion", "tf", "period", "source", "class", "points"], {
    schemaVersion: { const: 1 },
    tf: { const: "1h" },
    period: str,
    source: { const: "chain" },
    class: { const: "D" },
    points: { type: "array" },
  }),
};

/** The schema name for a path under derived/v1, or null for a file no schema covers (a new file needs one). */
export function schemaNameFor(rel) {
  if (rel === "index.json") return "index";
  if (rel === "health.json") return "health";
  if (/^\d+\/(1h|4h|1d|1w)\/[^/]+\.json$/.test(rel)) return "candles";
  if (/^\d+\/(lp|emissions)\/(1h|4h|1d|1w)\/[^/]+\.json$/.test(rel)) return "sideCandles";
  if (/^\d+\/alloc\/hours\/[^/]+\.json$/.test(rel)) return "allocHours";
  if (/^\d+\/alloc\/\d+\.json$/.test(rel)) return "allocShard";
  if (/^global\/1h\/[^/]+\.json$/.test(rel)) return "globalHours";
  return null;
}

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const isType = (t, v) => (t === "number" ? typeof v === "number" && Number.isFinite(v) : t === "integer" ? Number.isInteger(v) : typeOf(v) === t);

/** Errors of `value` against `schema` as `path: what`, empty when it conforms. Stops at 20 errors. */
export function validate(schema, value, path = "$", errors = []) {
  if (errors.length >= 20) return errors;
  const fail = (msg) => errors.push(`${path}: ${msg}`);
  if (schema.anyOf) {
    // "null or X": a non-null value is judged by X alone, so the error names the key, not just "no shape"
    const nonNull = schema.anyOf.filter((s) => s.type !== "null");
    if (value !== null && nonNull.length === 1 && nonNull.length < schema.anyOf.length) return validate(nonNull[0], value, path, errors);
    if (!schema.anyOf.some((s) => validate(s, value, path, []).length === 0)) fail("matches none of the allowed shapes");
    return errors;
  }
  if ("const" in schema && value !== schema.const) return (fail(`expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)?.slice(0, 40)}`), errors);
  if (schema.enum && !schema.enum.includes(value)) return (fail(`${JSON.stringify(value)?.slice(0, 40)} is not one of ${schema.enum.join("|")}`), errors);
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some((t) => isType(t, value))) return (fail(`expected ${types.join("|")}, got ${typeOf(value)}`), errors);
  }
  if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum) fail(`${value} < ${schema.minimum}`);
  if (typeof value === "string" && schema.pattern && !new RegExp(schema.pattern).test(value)) fail(`"${value.slice(0, 40)}" does not match ${schema.pattern}`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`${value.length} items, at least ${schema.minItems}`);
    if (schema.items) value.forEach((v, i) => validate(schema.items, v, `${path}[${i}]`, errors));
  } else if (value && typeof value === "object") {
    for (const k of schema.required ?? []) if (!(k in value)) fail(`missing key "${k}"`);
    for (const [k, s] of Object.entries(schema.properties ?? {})) if (k in value) validate(s, value[k], `${path}.${k}`, errors);
    if (schema.additionalProperties) for (const [k, v] of Object.entries(value)) if (!(schema.properties && k in schema.properties)) validate(schema.additionalProperties, v, `${path}.${k}`, errors);
  }
  return errors;
}

/**
 * Errors of the derived file at `rel` (a path under derived/v1). A path no schema covers is an error: a producer that
 * adds a file adds its schema in the same change.
 * @param {string} rel
 * @param {unknown} value
 * @returns {string[]}
 */
export function checkDerived(rel, value) {
  const name = schemaNameFor(rel);
  if (!name) return [`${rel}: no schema covers this file`];
  return validate(SCHEMAS[name], value).map((e) => `${rel} ${e}`);
}
