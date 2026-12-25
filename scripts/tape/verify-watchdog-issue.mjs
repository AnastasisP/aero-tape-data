// S407 (DATA-INTEGRITY items 6, 7): the watchdog's issue is assigned to the owner, names the repeated error in its
// title, is edited (not duplicated) while stale, asks for one re-dispatch of the archive per stale hour, and closes on
// recovery; the heartbeat is pinged only after a healthy check and only when TAPE_HEARTBEAT_URL is set.
//   node scripts/tape/verify-watchdog-issue.mjs
import assert from "node:assert/strict";
import { issueTitle, planIssue, shouldRedispatch, heartbeatTarget, apiFilesProblem, fineProblem } from "./watchdogIssue.mjs";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok  ${name}`); };
const H = 3600;

t("title names the first problem's cause, not a generic sentence", () => {
  const title = issueTitle(["Nothing saved to `data` for 5.2 h (last save 2026-12-08T00:00:00Z).", "Week boundary x not crossed by: base (cursor 1)."]);
  assert.match(title, /Nothing saved to `data` for 5\.2 h/);
  assert.ok(title.length <= 120, `title ${title.length} chars`);
  assert.ok(title.startsWith("Tape stale: "), title);
});
t("a repeated error wins: the same run failure on 3 checks names its cause", () => {
  const title = issueTitle(["The last 2 archive runs did not succeed: 1 failure, 2 failure."]);
  assert.match(title, /archive runs did not succeed/);
});
t("unhealthy with no open issue opens one assigned to the owner", () => {
  const p = planIssue({ problems: ["Nothing saved"], open: null, owner: "AnastasisP" });
  assert.equal(p.action, "open"); assert.equal(p.assignee, "AnastasisP"); assert.match(p.title, /^Tape stale: /);
});
t("unhealthy with an open issue edits it and re-titles it", () => {
  const p = planIssue({ problems: ["Nothing saved for 9 h"], open: { number: 7, title: "Tape stale: old", assignees: [] }, owner: "AnastasisP" });
  assert.equal(p.action, "update"); assert.equal(p.number, 7); assert.equal(p.assignee, "AnastasisP"); assert.match(p.title, /9 h/);
});
t("healthy with an open issue closes it; healthy with none does nothing", () => {
  assert.equal(planIssue({ problems: [], open: { number: 7 }, owner: "A" }).action, "close");
  assert.equal(planIssue({ problems: [], open: null, owner: "A" }).action, "none");
});
t("re-dispatch: once per stale hour, never inside the same hour", () => {
  const now = 1_800_000_000;
  assert.equal(shouldRedispatch({ now, lastDispatchAt: null, stale: true }), true);
  assert.equal(shouldRedispatch({ now, lastDispatchAt: now - 10 * 60, stale: true }), false);
  assert.equal(shouldRedispatch({ now, lastDispatchAt: now - H, stale: true }), true);
  assert.equal(shouldRedispatch({ now, lastDispatchAt: null, stale: false }), false);
});
t("heartbeat: pinged only when healthy and the URL is set; a failure goes to /fail", () => {
  assert.equal(heartbeatTarget({ url: "", healthy: true }), null);
  assert.equal(heartbeatTarget({ url: "https://hc-ping.com/abc", healthy: true }), "https://hc-ping.com/abc");
  assert.equal(heartbeatTarget({ url: "https://hc-ping.com/abc/", healthy: false }), "https://hc-ping.com/abc/fail");
});
t("S1254: answer files older than 3 h, or no branch at all, are a problem; fresher ones are not", () => {
  const now = Date.parse("2026-12-23T18:00:00Z") / 1000;
  assert.equal(apiFilesProblem({ now, publishedAt: "2026-12-23T15:00:00Z" }), null);
  assert.match(apiFilesProblem({ now, publishedAt: "2026-12-23T13:37:56Z" }), /4\.4 h old/);
  assert.match(apiFilesProblem({ now, publishedAt: null }), /no branch `api`/);
});
t("five-minute readings: a chain 45 minutes late, a check that found a difference and a check that stopped are problems", () => {
  const now = 1_800_000_000, chain = (slug, age, error) => ({ slug, newest: now - age, ...(error ? { error } : {}) });
  const fresh = { base: chain("base", 400), arc: chain("arc", 1200) };
  assert.equal(fineProblem({ now, state: { chains: fresh } }), null);
  assert.equal(fineProblem({ now, state: { chains: fresh, checked: { at: now - H, ok: true, said: ["PASS: x"] } } }), null);
  assert.match(fineProblem({ now, state: { chains: { ...fresh, ink: chain("ink", H, "HTTP 503") } } }), /behind: ink 60 min \(HTTP 503\)\.$/);
  assert.match(fineProblem({ now, state: { chains: fresh, checked: { at: now, ok: false, said: ["PASS: x", "FAIL: 3 differ"] } } }), /do not match: FAIL: 3 differ/);
  assert.match(fineProblem({ now, state: { chains: fresh, checked: { at: now - 7 * H, ok: true, said: [] } } }), /last checked 7 h ago/);
  assert.match(fineProblem({ now, state: null }), /no branch `fine`/);
});
t("watchdog.mjs uses the plan: assignee flag, the redispatch call, the ping", () => {
  const src = readFileSync(new URL("./watchdog.mjs", import.meta.url), "utf8");
  for (const word of ["planIssue", "--add-assignee", "shouldRedispatch", "workflow\", \"run\"", "heartbeatTarget", "fineProblem", "fine.yml"]) assert.ok(src.includes(word), `watchdog.mjs lacks ${word}`);
});
t("S455: the repo-size warning is printed, never a problem (size alone does not turn a fresh archive unhealthy)", () => {
  const src = readFileSync(new URL("./watchdog.mjs", import.meta.url), "utf8");
  assert.ok(/console\.log\(sizeProblem\)|console\.log\(`[^`]*\$\{sizeProblem\}/.test(src), "watchdog.mjs does not print sizeProblem");
  assert.ok(!/problems\.push\([^)]*sizeProblem/.test(src), "watchdog.mjs pushes the size warning into problems");
  assert.ok(!/if \(sizeProblem\) problems/.test(src), "watchdog.mjs gates problems on the size");
});
import { readFileSync } from "node:fs";
console.log(`${n} checks passed`);
