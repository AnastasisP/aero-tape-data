// OPS-2 — archive watchdog, separate from the archive job. Opens or updates one GitHub issue when nothing has been
// saved to `data` for 2 h, the last 2 archive runs on main did not succeed, or the answer files (branch `api`) are older
// than 3 h, or the five-minute readings (branch `fine`) stopped or do not match, or Aero runs on a chain the tape does not
// read; closes it on recovery.
//   node scripts/tape/watchdog.mjs [--force-stale] [--force-healthy] [--force-boundary]
// Needs GH_TOKEN and GITHUB_REPOSITORY; the gh CLI is on every GitHub runner.
import { execFileSync } from "node:child_process";
import { checkVisitor, unreadChains } from "../../lib/data/aero-v3/tape/visitorCheck.mjs";
import { repoSizeProblem } from "../../lib/data/aero-v3/tape/monthArchive.mjs";
import { planIssue, shouldRedispatch, heartbeatTarget, apiFilesProblem, fineProblem } from "./watchdogIssue.mjs";

const repo = process.env.GITHUB_REPOSITORY ?? "AnastasisP/aero-tape-data";
const OWNER = process.env.WATCHDOG_OWNER ?? repo.split("/")[0];
const LABEL = "archive-watchdog";
const MAX_SAVE_AGE_SECONDS = 2 * 3600;
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();

const now = Math.floor(Date.now() / 1000);
const savedAt = gh("api", `repos/${repo}/branches/data`, "--jq", ".commit.commit.committer.date");
const saveAge = now - Math.floor(Date.parse(savedAt) / 1000);
const runs = JSON.parse(gh("run", "list", "-R", repo, "--workflow", "archive.yml", "--branch", "main", "--status", "completed", "-L", "2", "--json", "databaseId,conclusion,createdAt"));

const problems = [];
if (saveAge > MAX_SAVE_AGE_SECONDS) problems.push(`Nothing saved to \`data\` for ${(saveAge / 3600).toFixed(1)} h (last save ${savedAt}).`);
const bad = runs.filter((r) => r.conclusion !== "success");
if (runs.length < 2 || bad.length === runs.length) problems.push(`The last ${runs.length} archive runs did not succeed: ${runs.map((r) => `${r.databaseId} ${r.conclusion}`).join(", ")}.`);
// OPS-4: from 00:45 UTC on Thursday, every chain has the first hour after the week boundary
const WEEK = 7 * 86400;
const SETTLE_SECONDS = 45 * 60;
const forcedBoundary = process.argv.includes("--force-boundary") ? now : null;
const boundary = forcedBoundary ?? Math.floor((now - SETTLE_SECONDS) / WEEK) * WEEK;
const manifest = JSON.parse(execFileSync("gh", ["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/v1/manifest.json?ref=data`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
const before = Object.entries(manifest.cursors).filter(([, cursor]) => cursor < boundary);
if (before.length) problems.push(`Week boundary ${new Date(boundary * 1000).toISOString()} not crossed by: ${before.map(([id, cursor]) => `${id} (cursor ${cursor})`).join(", ")}.`);
// S409 (DATA-INTEGRITY 11): the repo's size is read every hour, so growth is seen before GitHub's guidance is
const sizeKb = JSON.parse(gh("api", `repos/${repo}`)).size;
console.log(`repo size ${Math.round(sizeKb / 1024)} MB`);
const sizeProblem = repoSizeProblem({ sizeKb });
if (sizeProblem) console.log(`size warning (not a problem, the run stays healthy): ${sizeProblem}`);
// S424 (DATA-INTEGRITY 8): read what a visitor reads. The archive's raw derived index and health.json always; the
// site's /api/tape answers when TAPE_SITE_URL is set (the data repo's workflow sets it; unset, only the archive is read).
const fetchJson = async (url) => {
  const res = await fetch(url, { headers: { "cache-control": "no-cache" } });
  if (res.status === 404) return { missing: true };
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return { json: await res.json() };
};
let unread = [];
try {
  const raw = `https://raw.githubusercontent.com/${repo}/derived/derived/v1`;
  const index = await fetchJson(`${raw}/index.json`);
  const health = await fetchJson(`${raw}/health.json`);
  const site = process.env.TAPE_SITE_URL?.replace(/\/$/, "");
  const apiHealth = site ? await fetchJson(`${site}/api/tape?op=health`) : { missing: true };
  const apiMarket = site ? await fetchJson(`${site}/api/tape?op=market`) : { missing: true };
  unread = index.missing ? [] : unreadChains(index.json);
  if (index.missing) problems.push("The raw derived index.json is not served (404).");
  else problems.push(...checkVisitor({ now, index: index.json, health: health.json ?? null, apiHealth: apiHealth.json ?? null, apiMarket: apiMarket.json ?? null }));
  if (site && (apiHealth.missing || apiMarket.missing)) problems.push(`The site ${site} does not serve /api/tape?op=health or op=market (404).`);
} catch (err) {
  problems.push(`Reading what a visitor reads failed: ${String(err.message).slice(0, 200)}`);
}
if (process.argv.includes("--force-stale")) problems.push("Forced stale state (dry run of the watchdog).");
// The heartbeat (below) speaks for the archive only: stale answer files open the issue, and must not leave the dead
// man's switch failing while a later archive failure goes unseen behind it.
const archiveDown = !process.argv.includes("--force-healthy") && problems.length > 0;
problems.push(...unread);
// S1254: the answer files' own age
try {
  const refs = JSON.parse(gh("api", `repos/${repo}/git/matching-refs/heads/api`)).filter((r) => r.ref === "refs/heads/api");
  const publishedAt = refs.length ? gh("api", `repos/${repo}/git/commits/${refs[0].object.sha}`, "--jq", ".committer.date") : null;
  const stale = apiFilesProblem({ now, publishedAt });
  if (stale) problems.push(stale);
} catch (err) {
  problems.push(`Reading the age of the answer files failed: ${String(err.message).slice(0, 200)}`);
}
// the five-minute readings: their job starts itself again; when it has stopped, it is started here
try {
  const { json: state } = await fetchJson(`https://raw.githubusercontent.com/${repo}/fine/v1/state.json`);
  const late = fineProblem({ now, state: state ?? null });
  if (late) {
    problems.push(late);
    const running = JSON.parse(gh("run", "list", "-R", repo, "--workflow", "fine.yml", "-L", "5", "--json", "status")).some((r) => r.status !== "completed");
    if (!running) { gh("workflow", "run", "fine.yml", "-R", repo, "--ref", "main"); console.log("started fine.yml"); }
  }
} catch (err) {
  problems.push(`Reading the state of the five-minute readings failed: ${String(err.message).slice(0, 200)}`);
}
const unhealthy = !process.argv.includes("--force-healthy") && problems.length > 0;

// UPL-0: only issues this watchdog labelled are its own; a `uplift` issue or any other survives a healthy run
gh("label", "create", LABEL, "-R", repo, "--force", "--description", "Opened and closed by the archive watchdog");
const [open] = JSON.parse(gh("issue", "list", "-R", repo, "--state", "open", "--label", LABEL, "--json", "number,title"));
const plan = planIssue({ problems: unhealthy ? problems : [], open: open ?? null, owner: OWNER });
const body = `@${OWNER}\n\n${problems.join("\n")}\n\nChecked ${new Date(now * 1000).toISOString()}. Runs: https://github.com/${repo}/actions/workflows/archive.yml`;
// S407 (DATA-INTEGRITY 7): assigned, not only mentioned; the title names the cause, so the notification says what is wrong
if (plan.action === "update") {
  gh("issue", "edit", String(plan.number), "-R", repo, "--title", plan.title, "--body", body, "--add-assignee", plan.assignee);
  console.log(`updated issue #${plan.number}:\n${problems.join("\n")}`);
} else if (plan.action === "open") {
  console.log(`opened ${gh("issue", "create", "-R", repo, "--title", plan.title, "--label", LABEL, "--assignee", plan.assignee, "--body", body)}:\n${problems.join("\n")}`);
} else if (plan.action === "close") {
  gh("issue", "close", String(plan.number), "-R", repo, "--comment", `Recovered ${new Date(now * 1000).toISOString()}: last save ${savedAt}.`);
  console.log(`closed issue #${plan.number}`);
} else {
  console.log(`healthy: last save ${savedAt}, last runs ${runs.map((r) => r.conclusion).join(", ")}`);
}
// S407: one re-dispatch of the archive per stale hour (a dropped or disabled schedule does not stay unseen)
const staleSave = saveAge > MAX_SAVE_AGE_SECONDS;
const lastRun = JSON.parse(gh("run", "list", "-R", repo, "--workflow", "archive.yml", "-L", "1", "--json", "createdAt"))[0];
const lastDispatchAt = lastRun ? Math.floor(Date.parse(lastRun.createdAt) / 1000) : null;
if (shouldRedispatch({ now, lastDispatchAt, stale: staleSave })) {
  gh("workflow", "run", "archive.yml", "-R", repo, "--ref", "main");
  console.log("re-dispatched archive.yml");
}
// S407 (DATA-INTEGRITY 6): the dead man's switch outside GitHub; set TAPE_HEARTBEAT_URL (healthchecks.io) in the data repo
const ping = heartbeatTarget({ url: process.env.TAPE_HEARTBEAT_URL, healthy: !archiveDown });
if (ping) {
  try { await fetch(ping, { method: "POST", signal: AbortSignal.timeout(10_000) }); console.log(`pinged ${archiveDown ? "fail" : "ok"}`); }
  catch (err) { console.log(`heartbeat ping failed: ${String(err.message).slice(0, 100)}`); }
}
