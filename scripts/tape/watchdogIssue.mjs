// S407 (DATA-INTEGRITY items 6, 7): the decisions of the watchdog, pure so a check can run them.
const TITLE_MAX = 110;

// The title names the cause (the first problem), so the phone notification says what is wrong, not that something is.
export function issueTitle(problems) {
  const first = String(problems[0] ?? "unknown cause").replace(/\s+/g, " ").trim();
  const cut = first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1)}…` : first;
  return `Tape stale: ${cut}`;
}

// open / update (assigned, re-titled) while unhealthy; close on recovery; nothing when healthy and none open.
export function planIssue({ problems, open, owner }) {
  if (problems.length > 0) {
    return { action: open ? "update" : "open", number: open?.number ?? null, title: issueTitle(problems), assignee: owner };
  }
  return open ? { action: "close", number: open.number } : { action: "none" };
}

// One re-dispatch of the archive per stale hour: a run that was started less than an hour ago has not had its turn.
export function shouldRedispatch({ now, lastDispatchAt, stale }) {
  if (!stale) return false;
  return lastDispatchAt == null || now - lastDispatchAt >= 3600;
}

// S1254: the hourly answer files (branch `api`) are what pages read. Older than 3 h (or absent) is a problem: the files
// then lag the archive, or still hold a figure the site's code has since fixed.
export const API_FILES_MAX_AGE_SECONDS = 3 * 3600;
export function apiFilesProblem({ now, publishedAt }) {
  if (!publishedAt) return "The answer files are not published: there is no branch `api`.";
  const age = now - Math.floor(Date.parse(publishedAt) / 1000);
  if (age <= API_FILES_MAX_AGE_SECONDS) return null;
  return `The answer files (branch \`api\`) are ${(age / 3600).toFixed(1)} h old (published ${publishedAt}).`;
}

// The dead man's switch URL (healthchecks.io): ping on healthy, /fail on a problem, nothing when no URL is set.
export function heartbeatTarget({ url, healthy }) {
  const base = String(url ?? "").trim().replace(/\/$/, "");
  if (!base) return null;
  return healthy ? base : `${base}/fail`;
}
