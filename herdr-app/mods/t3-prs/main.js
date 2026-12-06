// Your open pull requests on GitHub (through `gh`), in Ready and Draft groups, each with its
// CI state. A click opens the pull request in the browser. Refreshes every 5 seconds.
// Every account signed in to gh shows its pull requests, whichever one `gh auth switch` made
// active: each row keeps the account that found it, and the row's gh calls run as that account.
// Keys (tmux-keys sends them while the sidebar lists show): `t3-prs.down` past the last space
// takes the keyboard into this list, `t3-prs.up` from its first row gives it back to the pane,
// `t3-prs.jump` (cmd-alt-p) goes into the list from anywhere, or back out of it, `t3-prs.right`
// (ctrl-d) goes back to the pane, and `t3-prs.left` (ctrl-a) from the leftmost pane comes back to
// the row the list had.
// In the list, the group headers are rows too. Up and Down move, Enter opens a pull request or
// folds a header, `[` folds the group of the row, `]` opens it, `r` refreshes, Esc goes back. Space
// opens a quick view of the row's pull request in the middle of the window: its title,
// description and changed files (see preview). Each action on an open pull request has a key, in
// the list and in the quick view: `c` copies it for Slack, `d` moves it to Ready or to Draft, `t`
// merges it (asks first), `f` asks for a fix agent, `x` closes it (asks first). The foot of the
// list shows the keys of the row and what its tooltip says. Shift with a letter works as the
// letter alone, so Shift+T merges as `t` does (see keyOf).
// Right-click an open row for a menu of the same actions. Copy for Slack puts "[`repo`] title: url" on the
// clipboard, as the `slackpr` zsh function does. Ready and Draft (`gh pr ready`, `--undo`: only
// the draft state changes) move the row at once, before gh answers. Close asks first; the confirm
// dialog sends `t3-prs.close`. Fix writes the url to the request file of the orchestrator's PR
// fix agents (herdr-pr-autofix.ts), which starts an agent for its Compass, Semgrep and other bot
// findings.
// Terraform pull requests that Atlantis plans (an `atlantis/plan` status on the head commit) are
// not merged: `t` comments `atlantis apply` (asks first), and Atlantis merges them after the apply.
// Merge shows only when GitHub permits it now: not a draft, approved or in a repo that needs no
// review (no review decision), mergeable, and mergeStateStatus CLEAN or HAS_HOOKS. Otherwise `t`
// says why (see blocker). The poll reads all that the dialog needs (the
// Atlantis status and the repo's merge methods), so the dialog opens at once, with no gh call. It
// uses the first method the repo permits (squash, merge commit, rebase), with --match-head-commit,
// so a push after the poll stops it. A confirmed merge moves the row to Merged at once ("Merging…"
// until gh answers), and a failure moves it back (see merge).
// Approval: a green check after the number when the code owners of every changed file approved
// (owners.js, against the base branch's CODEOWNERS and team members) and GitHub's review decision
// agrees; amber when someone approved but that isn't enough yet. The tooltip says who or what.
// Ready to merge (not a draft, approved, checks passed or none): the row has a steady green frame.
// It does not pulse, so it does not look like a space with a finished agent.
// Comments: a speech bubble with the count of comments people (not bots) left (comments.js).
// Blue when some came after your last comment and after you last opened the PR from this list;
// dim when you saw them all. Opening the PR (click or Enter) marks them seen.
// Merged: your last 20 merged pull requests (not closed ones), newest merge first, with the merge
// time in Eastern time. The same query fetches them, so a poll stays one call (cost 1 point).
// Pull requests in archived repos do not show: GitHub permits no change to them, not even a close.
// Headers fold their group on a click, a key or `t3-prs.fold:<ready|draft|merged>`; folds are kept.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle, TextView } from "gpui-base";
import * as fs from "fs/promises";
import { exec, theme, props, run, shared, spaces, focused, nextCommand, notify, openOverlay, closeOverlay, window, appHome } from "herdr";
import { checkCodeOwners } from "./owners.js";
import { fetchComments, summarize } from "./comments.js";

const EVERY = 5000;
const OPEN_FIELDS = `number title isDraft url headRefOid baseRefName reviewDecision mergeable mergeStateStatus updatedAt author { login }
    repository { name nameWithOwner isArchived squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed }
    latestReviews(first: 20) { nodes { state author { login } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } status { context(name: "atlantis/plan") { state } } } } }`;
const MERGED_FIELDS = "number title url mergedAt repository { name isArchived }";
const QUERY = `{ viewer { pullRequests(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
  nodes { ${OPEN_FIELDS} } }
  merged: pullRequests(states: MERGED, first: 20, orderBy: {field: UPDATED_AT, direction: DESC}) {
    nodes { ${MERGED_FIELDS} } } } }`;
// The same lists through search, which can leave orgs out (viewer.pullRequests can't).
const SEARCH_QUERY = `query($open: String!, $merged: String!) {
  open: search(query: $open, type: ISSUE, first: 50) { nodes { ... on PullRequest { ${OPEN_FIELDS} } } }
  merged: search(query: $merged, type: ISSUE, first: 20) { nodes { ... on PullRequest { ${MERGED_FIELDS} } } } }`;

// Orgs to leave out of the list, from t3-prs.local.json in the app folder: {"skipOrgs": ["org"]}.
// The file stays on the computer, out of this public repo (work org names). Without it, or with
// an empty list, the panel lists every pull request of mine. On Omarchy it leaves out the work
// orgs, whose IP allow lists refuse that computer.
async function skipOrgs() {
  try {
    const list = JSON.parse(await fs.readFile(`${appHome()}/t3-prs.local.json`, "utf8")).skipOrgs;
    return Array.isArray(list) ? list.filter((o) => typeof o === "string" && /^[A-Za-z0-9-]+$/.test(o)) : [];
  } catch {
    return [];
  }
}

// The logins signed in to gh on github.com, read again every 5 minutes (`gh auth status` checks
// each token online) and kept in `cache` (the view's). [null] means gh's active account: gh is
// too old for `auth status --json`.
const ACCOUNTS_EVERY = 5 * 60_000;
async function accounts(cache) {
  if (cache.list && Date.now() - cache.at < ACCOUNTS_EVERY) return cache.list;
  let list = [null];
  try {
    // gh exits 1 when one token fails its check, but still prints every account.
    const r = await exec("gh", ["auth", "status", "--json", "hosts"]);
    const logins = (JSON.parse(r.stdout).hosts?.["github.com"] ?? []).map((a) => a.login)
      .filter((l) => typeof l === "string" && /^[A-Za-z0-9-]+$/.test(l));
    if (logins.length) list = [...new Set(logins)];
  } catch {
    // An old gh: only the active account.
  }
  Object.assign(cache, { at: Date.now(), list });
  return list;
}

// gh as `account` (a login from accounts()), or as gh's active account when it is null. The token
// goes through the environment, never the command line, where ps would show it.
function gh(args, account = null) {
  if (!account) return exec("gh", args);
  return exec("/bin/sh", ["-c", 'GH_TOKEN=$(gh auth token -u "$1") || exit 1; export GH_TOKEN; shift; exec gh "$@"',
    "sh", account, ...args]);
}

// One account's { pullRequests: { nodes }, merged: { nodes } }, as viewer gives them, without the
// skipped orgs, each node with the `account` that found it.
async function pullRequestsOf(account, skip) {
  const args = skip.length
    ? ["api", "graphql", "-f", `query=${SEARCH_QUERY}`,
      "-f", `open=is:pr is:open author:@me sort:updated-desc ${skip.map((o) => `-org:${o}`).join(" ")}`,
      "-f", `merged=is:pr is:merged author:@me sort:updated-desc ${skip.map((o) => `-org:${o}`).join(" ")}`]
    : ["api", "graphql", "-f", `query=${QUERY}`];
  const r = await gh(args, account);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `gh exited with ${r.code}`);
  const data = JSON.parse(r.stdout).data;
  const lists = skip.length ? { open: data.open.nodes, merged: data.merged.nodes }
    : { open: data.viewer.pullRequests.nodes, merged: data.viewer.merged.nodes };
  const tag = (nodes) => nodes.filter(Boolean).map((p) => ({ ...p, account }));
  return { pullRequests: { nodes: tag(lists.open) }, merged: { nodes: tag(lists.merged) } };
}

const byUpdated = (a, b) => Date.parse(b.updatedAt ?? b.updated) - Date.parse(a.updatedAt ?? a.updated);
const byMerge = (a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt);

// Every account's pull requests together: open ones by last update, the last 20 merges. `failed`
// has { account, why } of each account whose read failed; it throws when every read failed.
async function myPullRequests(cache) {
  const skip = await skipOrgs();
  const list = await accounts(cache);
  const results = await Promise.allSettled(list.map((a) => pullRequestsOf(a, skip)));
  const failed = list.flatMap((account, i) => results[i].status === "rejected"
    ? [{ account, why: String(results[i].reason?.message ?? results[i].reason) }] : []);
  if (failed.length === list.length) throw results[0].reason;
  const ok = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
  const urls = new Set();
  const once = (nodes) => nodes.filter((p) => !urls.has(p.url) && urls.add(p.url));
  return {
    pullRequests: { nodes: once(ok.flatMap((v) => v.pullRequests.nodes)).sort(byUpdated) },
    merged: { nodes: once(ok.flatMap((v) => v.merged.nodes)).sort(byMerge).slice(0, 20) },
    failed,
  };
}

// GitHub GraphQL through gh, as `account` (see gh): `data`, or an error with gh's message.
async function gql(query, vars = {}, account = null) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const r = await gh(args, account);
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `gh exited with ${r.code}`);
  return JSON.parse(r.stdout).data;
}

// The follow-up reads after a poll (comments, code owner checks) run this many at a time.
const AT_ONCE = 4;

// Runs at most `n` jobs (async functions) at once; the rest wait in line, first come first served.
// Returns a function that queues one job and resolves or rejects as that job does.
function limiter(n) {
  let busy = 0;
  const line = [];
  const next = () => {
    if (busy >= n || !line.length) return;
    const [job, ok, fail] = line.shift();
    busy++;
    job().then(ok, fail).finally(() => {
      busy--;
      next();
    });
  };
  return (job) => new Promise((ok, fail) => {
    line.push([job, ok, fail]);
    next();
  });
}

// `gql`, except that a read already on its way is shared, not asked again: two code owner checks
// that run at once and need the same team then make one gh call, as they did one after another
// (the second found the team in owners.js's cache).
function sharedReads(gql) {
  const going = new Map();
  return (query, vars = {}) => {
    const key = JSON.stringify([query, vars]);
    if (!going.has(key)) going.set(key, gql(query, vars).finally(() => going.delete(key)));
    return going.get(key);
  };
}

// statusCheckRollup.state: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED, or none (no checks).
const CI = { SUCCESS: "passed", FAILURE: "failed", ERROR: "failed", PENDING: "running", EXPECTED: "running" };
// The frame of a pull request that is ready to merge.
const READY = "#4ade80";

// When a pull request may merge now: the orchestrator's PR-ready conditions (herdr-pr-ready.ts),
// required checks passed and no conflicts, and approved, or in a repo that needs no review (GitHub
// then has no review decision). An Atlantis pull request may merge (apply) when its plan passed
// (`atlantis`, from the poll): its merge state stays BLOCKED until the apply.
const MERGE_STATES = { CLEAN: true, HAS_HOOKS: true };
const MERGE_WHY = {
  BLOCKED: "a required check or review is missing",
  BEHIND: "its branch is behind the base branch",
  UNSTABLE: "a check failed",
  DIRTY: "it has conflicts with its base branch",
  UNKNOWN: "GitHub is still checking whether it can merge",
};
// Why a pull request may not merge now, in a few words, or null when it may.
function blocker(p) {
  if (p.draft) return "it is a draft";
  if (p.decision === "REVIEW_REQUIRED") return "it needs an approval";
  if (p.decision === "CHANGES_REQUESTED") return "a reviewer asked for changes";
  if (p.mergeable === "CONFLICTING") return "it has conflicts with its base branch";
  if (p.mergeable !== "MERGEABLE") return "GitHub is still checking whether it can merge";
  if (p.atlantis === "planned") return null;
  if (p.atlantis === "unplanned") return "its Atlantis plan has not passed";
  if (MERGE_STATES[p.mergeState]) return null;
  return MERGE_WHY[p.mergeState] ?? `GitHub's merge state is ${p.mergeState}`;
}
const mergeReady = (p) => blocker(p) == null;
// "planned" (an `atlantis/plan` status that passed), "unplanned" (one that did not pass yet) or
// "none" (no Atlantis), from a commit's `status { context(name: "atlantis/plan") }`.
function atlantisOf(commit) {
  const plan = commit?.status?.context;
  return !plan ? "none" : plan.state === "SUCCESS" ? "planned" : "unplanned";
}
// The head commit and its Atlantis status, read again just before a merge: the poll's may be 5
// seconds old, and Atlantis can start a plan after it. One call, 1 point.
const RECHECK = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  pullRequest(number: $number) { headRefOid commits(last: 1) { nodes { commit { status { context(name: "atlantis/plan") { state } } } } } } } }`;
// What the quick view shows that the poll does not read: one call when the keyboard lands on a row.
const DETAILS = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) {
  pullRequest(number: $number) { body additions deletions changedFiles files(first: 100) { nodes { path additions deletions } } } } }`;
// { body, additions, deletions, changed, files } of a pull request, open or merged (from its url).
async function fetchDetails(p) {
  const [, , , owner, name] = p.url.split("/");
  const pr = (await gql(DETAILS, { owner, name, number: p.number }, p.account)).repository.pullRequest;
  return { body: pr.body ?? "", additions: pr.additions, deletions: pr.deletions, changed: pr.changedFiles, files: pr.files.nodes };
}
// Merge methods in the order to use them, as the poll's repository fields name them and `gh pr merge` takes them.
const METHODS = [["squashMergeAllowed", "squash", "Squash merge"], ["mergeCommitAllowed", "merge", "Merge commit"], ["rebaseMergeAllowed", "rebase", "Rebase merge"]];
// { flag, label } of the first merge method a repo permits, or null when it permits none.
function methodOf(repo) {
  const m = METHODS.find(([field]) => repo[field]);
  return m ? { flag: m[1], label: m[2] } : null;
}

// Mods have no Intl, and Date only knows the computer's own zone: work out US Eastern by hand.
// Daylight time runs from the second Sunday of March, 2 AM (07:00 UTC), to the first Sunday of
// November, 2 AM (06:00 UTC). Returns a Date whose UTC fields read as Eastern wall time.
function eastern(ms) {
  const y = new Date(ms).getUTCFullYear();
  const sunday = (month, n) => 1 + ((7 - new Date(Date.UTC(y, month, 1)).getUTCDay()) % 7) + 7 * (n - 1);
  const daylight = ms >= Date.UTC(y, 2, sunday(2, 2), 7) && ms < Date.UTC(y, 10, sunday(10, 1), 6);
  return new Date(ms - (daylight ? 4 : 5) * 3600_000);
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2:18 PM" for a merge today (Eastern), else "Nov 10, 2:18 PM".
function mergedAt(iso, now = Date.now()) {
  const d = eastern(Date.parse(iso));
  const today = eastern(now);
  const h = d.getUTCHours();
  const time = `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  const same = d.getUTCFullYear() === today.getUTCFullYear() && d.getUTCMonth() === today.getUTCMonth() && d.getUTCDate() === today.getUTCDate();
  return same ? time : `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${time}`;
}

// Copy for Slack: the text the `slackpr` zsh function copies, from the list's own data. slackpr
// asks GitHub for the title again and starts an interactive zsh, which took a second or more.
async function copyForSlack(p) {
  const text = `[\`${p.repo}\`] ${p.title}: ${p.url}`;
  // pbcopy on macOS, wl-copy on Linux (Omarchy).
  const copier = window()?.platform === "linux" ? "wl-copy" : "pbcopy";
  const r = await exec("/bin/sh", ["-c", `printf "%s\\n" "$1" | ${copier}`, "sh", text]);
  if (r.code === 0) notify({ title: "Copied for Slack", body: text, level: "success" });
  else notify({ title: "Could not copy", body: (r.stderr || r.stdout).trim() || `${copier} exited with ${r.code}`, level: "error" });
}

// Asks the orchestrator's PR fix agents (herdr-pr-autofix.ts) for an agent on this pull request:
// one line in the request file that the extension watches.
async function askFix(p) {
  const r = await exec("/bin/sh", ["-c", 'd="$HOME/.local/state/herdr-pr-autofix" && mkdir -p "$d" && printf "%s\\n" "$1" >> "$d/requests"', "sh", p.url]);
  if (r.code === 0) notify({ title: "Fix agent asked", body: `${p.repo} #${p.number}: the orchestrator starts it in the reviewers space.`, level: "success" });
  else notify({ title: "Could not ask for a fix agent", body: (r.stderr || r.stdout).trim() || `sh exited with ${r.code}`, level: "error" });
}

// Asks before a close; the dialog sends `t3-prs.close:<url>`.
function askClose(p) {
  openOverlay({
    mod: "confirm", kind: "dialog", width: 420, height: 170,
    props: { title: "Close pull request?", detail: `${p.repo} #${p.number}: ${p.title}`, command: { name: `t3-prs.close:${p.url}` } },
  });
}

// The actions on an open pull request, in menu order: [id, icon, label, key]. The right-click
// menu, the quick view and the keys of the list all use these.
function actions(p) {
  return [
    ["copy", "copy", "Copy for Slack", "c"],
    p.draft ? ["ready", "pr-ready", "Move to Ready", "d"] : ["draft", "pr-draft", "Move to Draft", "d"],
    ...(mergeReady(p) ? [["merge", "pr-merged", p.atlantis === "planned" ? "Apply with Atlantis…" : "Merge…", "t"]] : []),
    ["fix", "wrench", "Fix findings", "f"],
    ["close", "pr-closed", "Close pull request…", "x"],
  ];
}

// Runs an action from any copy of the mod. The ones that change the list go to the main copy as
// commands; merge and close ask first.
function act(id, p) {
  if (id === "copy") copyForSlack(p);
  else if (id === "ready" || id === "draft") run(`t3-prs.${id}:${p.url}`);
  else if (id === "merge") run(`t3-prs.ask-merge:${p.url}`);
  else if (id === "fix") askFix(p);
  else if (id === "close") askClose(p);
}

// The rows of a pull request's right-click menu, each with its key.
function menuRows(t, p, choose) {
  return actions(p).map(([id, icon, label, key]) => h_flex()
    .id(id).h(30).px(8).gap(8).rounded(8).items_center().flex_none()
    .text_color(id === "close" ? t.ansi1 : t.foreground)
    .hover((s) => s.bg(t.hover))
    .on_click(() => choose(id))
    .child(svg(`mods/t3-prs/${icon}.svg`).size(14).flex_none())
    .child(div().flex_1().child(label))
    .child(div().flex_none().text_size(11).text_color(t.dim).child(key)));
}

// The keys of a pull request's actions, as the foot of the list and the quick view name them.
const actionKeys = (p) => actions(p).map(([id, , , key]) => `${key} ${id === "merge" && p.atlantis === "planned" ? "apply" : id}`);
// The key of a key event, with Shift+letter read as the letter: Herdr spells Shift+T "shift-t".
const keyOf = (e) => (/^[a-z]$/.test(e.key ?? "") && e.keystroke === `shift-${e.key}` ? e.key : e.keystroke);

export default class PullRequests extends View {
  init(_props, cx) {
    // The right-click menu is this mod as a popup: it only draws. The quick view is this mod as a
    // dialog: it reads what it lacks and handles its keys.
    if (props()?.menu) return;
    if (props()?.preview) return this.initPreview(cx);
    this.prs = JSON.parse(localStorage.getItem("prs") ?? "null");
    this.merged = JSON.parse(localStorage.getItem("merged") ?? "null");
    this.error = null;
    // The poll that runs, and whether a load asked for another one while it ran (see load).
    this.running = null;
    this.again = false;
    this.manual = false;
    this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}");
    // url -> { key, result } of the last code owner check (see checkApprovals).
    this.approvals = new Map();
    // url -> { draft } of a move to Ready or Draft, or { merging } of a merge, that GitHub may not
    // show yet (see setDraft and merge).
    this.pending = new Map();
    // False until the first poll of this copy: the list from localStorage may be old, and a merge
    // needs the poll's merge state, Atlantis status and merge methods.
    this.fresh = false;
    // url -> { key, list } of people's comments (see checkComments); url -> ISO time of the last open.
    this.comments = new Map();
    // The follow-up reads of each poll: at most AT_ONCE at a time, shared when the same, and the
    // names ("comments <url>", "approval <url>") of the ones queued or running, so a refresh in
    // the middle of a poll never starts a second one for the same pull request. One shared reader
    // per gh account (see readAs).
    this.slot = limiter(AT_ONCE);
    this.reads = new Map();
    this.accounts = {};
    this.checking = new Set();
    this.seen = JSON.parse(localStorage.getItem("seen") ?? "{}");
    // The keyboard row: the key of an entry (see entries()) while this list holds the keyboard, and
    // its index, so a row that goes (a closed pull request) leaves the cursor in its place. `back`
    // is the pane that had the keyboard before; `resume` is the pull request whose dialog (merge,
    // close) a key opened, so that the list takes the keyboard back when the dialog confirms.
    // `quick` keeps the quick view's reads (see details).
    // `last` is the row the keyboard left the list from, for Ctrl+a.
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.cursor = null;
    this.index = 0;
    this.last = null;
    this.back = null;
    this.resume = null;
    this.quick = new Map();
    cx.spawn(async (cx) => {
      for (;;) {
        // One poll that throws must not end the loop: the list would then stay as it is until Herdr
        // restarts. A replaced or closed build still ends here, at its cx.sleep.
        try {
          await this.load(cx);
        } catch (e) {
          this.error = String(e?.message ?? e);
        }
        await cx.sleep(EVERY);
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        // An action that waits for gh runs on its own, so that the next command (Ctrl+w/s, another
        // action) does not wait for it. It redraws with this task's cx, which lasts.
        const alone = (job) => job.catch((e) => notify({ title: `Pull requests: ${c}`, body: String(e?.message ?? e), level: "error" }));
        if (c === "down") this.down();
        else if (c === "up") this.up();
        else if (c === "right") this.right();
        else if (c === "left") alone(this.left(cx));
        else if (c === "jump") this.jump();
        // From the quick view: open its pull request, and give the keyboard back to the list.
        else if (c.startsWith("open:")) this.open(c.slice(5));
        else if (c === "back") {
          if (this.cursor != null) this.handle.focus();
        }
        else if (c === "refresh") alone(this.load(cx, true));
        else if (c.startsWith("close:")) {
          this.comeBack(c.slice(6));
          alone(this.close(c.slice(6), cx));
        }
        else if (c.startsWith("ready:")) alone(this.setDraft(c.slice(6), false, cx));
        else if (c.startsWith("draft:")) alone(this.setDraft(c.slice(6), true, cx));
        else if (c.startsWith("ask-merge:")) this.askMerge(c.slice(10));
        else if (c.startsWith("merge:") || c.startsWith("apply:")) {
          const [kind, head, ...url] = c.split(":");
          this.comeBack(url.join(":"));
          alone(kind === "merge" ? this.merge(head, url.join(":"), cx) : this.apply(head, url.join(":"), cx));
        }
        else if (c.startsWith("fold:")) this.fold(c.slice(5));
        cx.notify();
      }
    });
  }

  // The groups that have pull requests, in the order they show. A pull request that merges (see
  // merge) shows under Merged at once, before GitHub's lists say so.
  groups() {
    const prs = this.prs ?? [];
    const merging = (p) => this.pending.get(p.url)?.merging;
    const moved = this.pending.size ? prs.filter(merging).map((p) => ({ number: p.number, title: p.title, url: p.url, repo: p.repo, mergedAt: merging(p).at, merging: !merging(p).done })) : [];
    const merged = moved.length ? [...moved, ...(this.merged ?? []).filter((m) => !moved.some((p) => p.url === m.url))] : this.merged ?? [];
    return [
      { id: "ready", label: "Ready", members: prs.filter((p) => !p.draft && !merging(p)) },
      { id: "draft", label: "Draft", members: prs.filter((p) => p.draft && !merging(p)) },
      { id: "merged", label: "Merged", members: merged },
    ].filter((g) => g.members.length);
  }

  // The rows in the order they show, which are also the keyboard's stops: each group's header
  // (key "group:<id>"), then its pull requests (key: the url) unless the group is folded.
  // Entry i is child i of the list, so the list can scroll to it.
  entries() {
    return this.groups().flatMap((g) => [
      { key: `group:${g.id}`, group: g.id, label: g.label, count: g.members.length },
      ...(this.folded[g.id] ? [] : g.members.map((p) => ({ key: p.url, group: g.id, pr: p }))),
    ]);
  }

  fold(id) {
    this.folded[id] = !this.folded[id];
    localStorage.setItem("folded", JSON.stringify(this.folded));
  }

  active() {
    return this.cursor != null && this.handle.is_focused();
  }

  // The keyboard row's place in entries(): the entry `cursor` names or, when that one went (a
  // closed pull request), the entry now in its place.
  spot() {
    const list = this.entries();
    let i = list.findIndex((e) => e.key === this.cursor);
    if (i < 0 && list.length) {
      i = Math.min(this.index, list.length - 1);
      this.cursor = list[i].key;
      this.index = i;
    }
    return { list, i };
  }

  move(list, i) {
    this.cursor = list[i].key;
    this.index = i;
    this.scroll.scroll_to_item(i);
    if (list[i].pr) this.details(list[i].pr).catch(() => {});
  }

  // Keeps the keyboard's row in view after it moved to another group.
  reveal() {
    if (!this.active()) return;
    const { i } = this.spot();
    this.index = Math.max(i, 0);
    if (i >= 0) this.scroll.scroll_to_item(i);
  }

  // Takes the keyboard into the list, on the row `key` names, else on its first pull request (on
  // its first header when every group is folded).
  enter(key = null) {
    const list = this.entries();
    const at = list.findIndex((e) => e.key === key);
    this.back = focused()?.pane ?? null;
    this.move(list, at >= 0 ? at : Math.max(0, list.findIndex((e) => e.pr)));
    this.handle.focus();
  }

  down() {
    if (this.active()) {
      const { list, i } = this.spot();
      if (i + 1 < list.length) this.move(list, i + 1);
      return;
    }
    this.cursor = null;
    // The last space as the sidebar lists them (t3-spaces), which is not always the last made.
    const sp = spaces(), order = shared("space.order")?.rows ?? sp.map((s) => s.id);
    if (this.entries().length && order.at(-1) === sp.find((s) => s.active)?.id) {
      this.enter();
    } else {
      run("tmux-keys.space-next");
    }
  }

  up() {
    if (!this.active()) {
      this.cursor = null;
      return run("tmux-keys.space-prev");
    }
    const { list, i } = this.spot();
    if (i <= 0) this.leave();
    else this.move(list, i - 1);
  }

  // cmd-alt-p (through tmux-keys): into the list from anywhere, or back out of it.
  jump() {
    if (this.active()) this.leave();
    else if (this.entries().length) this.enter();
    else notify({ title: "No pull requests to go to", body: this.error ?? (this.prs == null ? "They are still loading." : "The list is empty."), level: "info" });
  }

  leave() {
    this.last = this.cursor;
    this.cursor = null;
    this.resume = null;
    if (this.back) run("pane.focus", { pane: this.back });
    this.back = null;
  }

  // Ctrl+d (through tmux-keys): from the list back to the pane, as Esc; elsewhere the pane to the right.
  right() {
    if (this.active()) this.leave();
    else run("pane.go", { direction: "right" });
  }

  // Ctrl+a (through tmux-keys): the pane to the left. From the leftmost pane the focus stays where it
  // is, and the keyboard comes into the list, on the row it left. Herdr shows the focus change of
  // pane.go a moment later, so this waits before it looks.
  async left(cx) {
    if (this.active()) return;
    const before = focused()?.pane;
    run("pane.go", { direction: "left" });
    await cx.sleep(50);
    if (focused()?.pane === before && this.entries().length) {
      this.enter(this.last);
      cx.notify();
    }
  }

  // A dialog that a key opened has confirmed: the list takes the keyboard back, on the same row.
  comeBack(url) {
    if (this.resume !== url) return;
    this.resume = null;
    if (this.cursor != null) this.handle.focus();
  }

  // A key while the list holds the keyboard. False when it is not a key of the list, so that it
  // goes on to Herdr's own keys.
  key(k) {
    const { list, i } = this.spot();
    const e = list[i];
    if (k === "down") this.down();
    else if (k === "up") this.up();
    else if (k === "escape") this.leave();
    else if (k === "r") run("t3-prs.refresh");
    else if (!e) return false;
    else if (k === "[" || k === "]" || ((k === "enter" || k === "space") && !e.pr)) {
      const fold = k === "[" || (k !== "]" && !this.folded[e.group]);
      if (fold !== Boolean(this.folded[e.group])) this.fold(e.group);
      // A folded group's rows are gone: the cursor goes to its header.
      if (fold) {
        const now = this.entries();
        this.move(now, now.findIndex((x) => x.key === `group:${e.group}`));
      }
    }
    else if (k === "enter") this.open(e.pr.url);
    else if (k === "space") this.preview(e.pr, e.group === "merged");
    else if (!e.pr || e.group === "merged") return false;
    else if (k === "t" && !mergeReady(e.pr)) {
      notify({ title: "Not ready to merge", body: `${e.pr.repo} #${e.pr.number}: ${blocker(e.pr)}.`, level: "info" });
    }
    else {
      const a = actions(e.pr).find((x) => x[3] === k);
      if (!a) return false;
      this.pick(a[0], e.pr);
    }
    return true;
  }

  // An action on the keyboard's pull request, from its key.
  pick(id, p) {
    if (id === "merge" || id === "close") this.resume = p.url;
    act(id, p);
  }

  // The quick view's details of a pull request, read once per updatedAt (merge time for a merged
  // one) and shared by the asks that come while the read runs. The list reads them when the
  // keyboard lands on a row, so that Space shows them at once.
  details(p) {
    const key = p.updated ?? p.mergedAt;
    const had = this.quick.get(p.url);
    if (had && had.key === key) return had.job;
    const entry = { key, data: null, job: null };
    entry.job = fetchDetails(p).then((data) => (entry.data = data));
    entry.job.catch(() => this.quick.get(p.url) === entry && this.quick.delete(p.url));
    this.quick.set(p.url, entry);
    return entry.job;
  }

  // Space: the quick view of a pull request, a dialog in the middle of the window. It gets the
  // details the list already read, and reads them itself when they have not come yet.
  preview(p, merged) {
    openOverlay({
      mod: "t3-prs", kind: "dialog", width: 0.6, height: 0.75,
      props: { preview: { ...p, merged }, details: this.quick.get(p.url)?.data ?? null },
    });
  }

  // The quick view (props().preview): it takes the keyboard, and reads the details when the list
  // had none yet.
  initPreview(cx) {
    this.p = props().preview;
    this.data = props().details;
    this.err = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (this.data) return;
    cx.spawn(async (cx) => {
      try {
        this.data = await fetchDetails(this.p);
      } catch (e) {
        this.err = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  // The quick view's keys: Esc or Space closes it, Enter opens the pull request, and an action's
  // key closes it and runs the action. Closing gives the keyboard back to the list.
  previewKey(k) {
    const p = this.p;
    const shut = () => {
      closeOverlay(props().overlay);
      run("t3-prs.back");
    };
    if (k === "escape" || k === "space") shut();
    else if (k === "enter") {
      shut();
      run(`t3-prs.open:${p.url}`);
    }
    else if (p.merged) return false;
    else if (k === "t" && !mergeReady(p)) {
      notify({ title: "Not ready to merge", body: `${p.repo} #${p.number}: ${blocker(p)}.`, level: "info" });
    }
    else {
      const a = actions(p).find((x) => x[3] === k);
      if (!a) return false;
      shut();
      act(a[0], p);
    }
    return true;
  }

  async close(url, cx) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    const r = await gh(["pr", "close", url], p?.account);
    if (r.code === 0) notify({ title: "Pull request closed", body: url, level: "success" });
    else notify({ title: "Could not close the pull request", body: (r.stderr || r.stdout).trim(), level: "error" });
    await this.load(cx, true);
  }

  // Moves the row at once, then asks gh. The row stays moved (`pending`) until a poll that started
  // after gh's answer shows GitHub's own state; a failure moves it back.
  async setDraft(url, draft, cx) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    const what = draft ? "Move to Draft" : "Move to Ready";
    if (!p) return notify({ title: `${what} failed`, body: `Not in the list any more: ${url}`, level: "error" });
    const place = (d) => {
      this.prs = this.prs.map((q) => (q.url === url ? { ...q, draft: d } : q));
      this.reveal();
      cx.notify();
    };
    const mine = { draft };
    this.pending.set(url, mine);
    place(draft);
    const r = await gh(["pr", "ready", String(p.number), "-R", p.fullRepo, ...(draft ? ["--undo"] : [])], p.account);
    if (r.code === 0) notify({ title: draft ? "Moved to Draft" : "Moved to Ready", body: `${p.repo} #${p.number}`, level: "success" });
    else {
      notify({ title: `${what} failed`, body: (r.stderr || r.stdout).trim() || `gh exited with ${r.code}`, level: "error" });
      if (this.pending.get(url) === mine) this.pending.delete(url);
      place(p.draft);
    }
    await this.load(cx, true);
    if (this.pending.get(url) === mine) this.pending.delete(url);
  }

  // Merge (or apply) is a key or a click on a ready row. The dialog opens at once, from the poll's
  // data: it names what happens, the merge method and the head commit. merge() checks again.
  askMerge(url) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    if (!p) return notify({ title: "Merge stopped", body: `Not in the list any more: ${url}`, level: "error" });
    if (!this.fresh) return notify({ title: "Merge stopped", body: "The list is still loading; try again in a moment.", level: "info" });
    if (!mergeReady(p)) return notify({ title: "Merge stopped", body: `${p.repo} #${p.number}: ${blocker(p)}.`, level: "error" });
    const apply = p.atlantis === "planned";
    if (!apply && !p.method) return notify({ title: "Merge failed", body: `${p.fullRepo} permits no merge method`, level: "error" });
    openOverlay({
      mod: "confirm", kind: "dialog", width: 460, height: 190,
      props: apply ? {
        title: `Apply ${p.fullRepo}#${p.number}: ${p.title}?`,
        detail: `Comments \`atlantis apply\` at commit ${p.head.slice(0, 7)}. Atlantis applies every plan, then merges the pull request when all of them pass.`,
        command: { name: `t3-prs.apply:${p.head}:${p.url}` },
      } : {
        title: `Merge ${p.fullRepo}#${p.number}: ${p.title}?`,
        detail: `${p.method.label} into ${p.base}, at commit ${p.head.slice(0, 7)}. A push after this stops the merge.`,
        command: { name: `t3-prs.merge:${p.head}:${p.url}` },
      },
    });
  }

  // The confirmed merge. `head` is the commit the dialog named: gh refuses when the branch moved.
  // The row moves to Merged at once ("Merging…" until gh answers) and the keyboard stays in its
  // place. Just before gh, the head commit and its Atlantis status are read again, so a push or an
  // Atlantis plan after the poll stops the merge. A failure moves the row back. The row stays in
  // Merged (`pending`) until a poll that started after gh's answer shows GitHub's own state.
  async merge(head, url, cx) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    const name = p ? `${p.fullRepo}#${p.number}` : url;
    const again = `New commits on ${name} since the confirmation; start the merge again`;
    const stop = (body) => notify({ title: "Merge stopped", body, level: "error" });
    if (!p || !mergeReady(p)) return stop(p ? `${name}: ${blocker(p)}` : `Not in the list any more: ${name}`);
    if (this.pending.get(url)?.merging) return stop(`${name} is merging already`);
    if (p.head !== head) return stop(again);
    if (p.atlantis !== "none") return stop(`${name}: Atlantis plans it; start the merge again to apply`);
    if (!p.method) return stop(`${p.fullRepo} permits no merge method`);
    const mine = { merging: { at: new Date().toISOString(), done: false } };
    const { i } = this.active() && this.cursor === url ? this.spot() : { i: -1 };
    this.pending.set(url, mine);
    if (i >= 0) {
      const list = this.entries();
      this.move(list, Math.min(i, list.length - 1));
    }
    cx.notify();
    let failed = null;
    try {
      const [owner, repo] = p.fullRepo.split("/");
      const now = (await gql(RECHECK, { owner, name: repo, number: p.number }, p.account)).repository.pullRequest;
      const atlantis = atlantisOf(now.commits.nodes[0]?.commit);
      if (now.headRefOid !== head) failed = ["Merge stopped", again];
      else if (atlantis !== "none") {
        // The row offers the apply at once, before the next poll.
        this.prs = this.prs.map((q) => (q.url === url ? { ...q, atlantis } : q));
        failed = ["Merge stopped", `${name}: Atlantis plans it now; start the merge again to apply`];
      }
      else {
        const r = await gh(["pr", "merge", String(p.number), "-R", p.fullRepo, `--${p.method.flag}`, "--match-head-commit", head], p.account);
        if (r.code !== 0) failed = ["Merge failed", (r.stderr || r.stdout).trim() || `gh exited with ${r.code}`];
      }
    } catch (e) {
      failed = ["Merge failed", String(e.message ?? e)];
    }
    if (failed) {
      if (this.pending.get(url) === mine) this.pending.delete(url);
      notify({ title: failed[0], body: failed[1], level: "error" });
    } else {
      mine.merging = { at: new Date().toISOString(), done: true };
      notify({ title: "Merged", body: name, level: "success" });
    }
    cx.notify();
    await this.load(cx, true);
    if (this.pending.get(url) === mine) this.pending.delete(url);
  }

  // The confirmed apply of an Atlantis pull request: one `atlantis apply` comment. Atlantis answers
  // on the pull request and merges it after the apply.
  async apply(head, url, cx) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    const name = p ? `${p.fullRepo}#${p.number}` : url;
    if (!p) return notify({ title: "Apply stopped", body: `Not in the list any more: ${name}`, level: "error" });
    if (p.head !== head) return notify({ title: "Apply stopped", body: `New commits on ${name} since the confirmation; open the menu again`, level: "error" });
    const r = await gh(["pr", "comment", String(p.number), "-R", p.fullRepo, "--body", "atlantis apply"], p.account);
    if (r.code === 0) notify({ title: "Apply asked", body: `${name}: Atlantis applies, then merges it.`, level: "success" });
    else notify({ title: "Apply failed", body: (r.stderr || r.stdout).trim() || `gh exited with ${r.code}`, level: "error" });
    await this.load(cx, true);
  }

  // One poll at a time. A load while a poll runs waits for it and then for one more poll, so what
  // it shows started after the caller's change (a click's gh call). The follow-up reads run once,
  // after the polls.
  async load(cx, manual = false) {
    if (manual) {
      this.manual = true;
      cx.notify();
    }
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const job = this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.fetch(cx);
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    await job;
    // Both kinds share AT_ONCE slots; the code owner checks go in line first, as they ran first.
    if (!this.error) await Promise.all([this.checkApprovals(cx), this.checkComments(cx)]);
  }

  // The shared GraphQL reader of one gh account, for comments.js and owners.js.
  readAs(account) {
    const key = account ?? "";
    if (!this.reads.has(key)) this.reads.set(key, sharedReads((query, vars) => gql(query, vars, account)));
    return this.reads.get(key);
  }

  // A poll redraws only when something changed, so the CI spinners keep turning undisturbed.
  // Only a click on refresh turns the refresh icon. An account whose read failed says so, and its
  // rows stay as the last poll had them; the other accounts' pull requests still show.
  async fetch(cx) {
    const before = JSON.stringify([this.prs, this.merged, this.error]);
    try {
      const viewer = await myPullRequests(this.accounts);
      const down = viewer.failed.map((f) => f.account);
      const kept = (rows) => (rows ?? []).filter((p) => down.includes(p.account ?? null));
      this.merged = viewer.merged.nodes
        .filter((p) => !p.repository.isArchived)
        .map((p) => ({ number: p.number, title: p.title, url: p.url, repo: p.repository.name, mergedAt: p.mergedAt, account: p.account }))
        .concat(kept(this.merged))
        .sort(byMerge)
        .slice(0, 20);
      this.prs = viewer.pullRequests.nodes.filter((p) => !p.repository.isArchived).map((p) => ({
        number: p.number,
        title: p.title,
        draft: this.pending.get(p.url)?.draft ?? p.isDraft,
        url: p.url,
        repo: p.repository.name,
        fullRepo: p.repository.nameWithOwner,
        base: p.baseRefName,
        head: p.headRefOid,
        updated: p.updatedAt,
        author: p.author?.login ?? "",
        account: p.account,
        decision: p.reviewDecision,
        mergeable: p.mergeable,
        mergeState: p.mergeStateStatus,
        reviews: p.latestReviews.nodes.filter((v) => v.author).map((v) => ({ login: v.author.login, state: v.state })),
        ci: CI[p.commits.nodes[0]?.commit.statusCheckRollup?.state] ?? null,
        atlantis: atlantisOf(p.commits.nodes[0]?.commit),
        method: methodOf(p.repository),
      })).concat(kept(this.prs)).sort(byUpdated);
      this.error = viewer.failed.length ? viewer.failed.map((f) => `${f.account ?? "gh"}: ${f.why}`).join("; ") : null;
      this.fresh = true;
    } catch (e) {
      this.error = String(e.message ?? e);
    }
    const changed = JSON.stringify([this.prs, this.merged, this.error]) !== before;
    if (changed && !this.error) {
      localStorage.setItem("prs", JSON.stringify(this.prs));
      localStorage.setItem("merged", JSON.stringify(this.merged));
    }
    if (changed || this.manual) {
      this.manual = false;
      cx.notify();
    }
  }

  // Runs `job` in a follow-up slot, unless the job of that name is already queued or running.
  async once(name, job) {
    if (this.checking.has(name)) return;
    this.checking.add(name);
    try {
      await this.slot(job);
    } finally {
      this.checking.delete(name);
    }
  }

  // Reads a pull request's comments again only when GitHub's updatedAt for it changed.
  async checkComments(cx) {
    let changed = false;
    await Promise.all((this.prs ?? []).map((p) => {
      if (this.comments.get(p.url)?.key === p.updated) return null;
      return this.once(`comments ${p.url}`, async () => {
        try {
          this.comments.set(p.url, { key: p.updated, list: await fetchComments(this.readAs(p.account), p.fullRepo, p.number, p.author) });
          changed = true;
        } catch (e) {
          // Keep the last list; the next change of updatedAt tries again.
        }
      });
    }));
    if (changed) cx.notify();
  }

  // Opening an open pull request from this list marks its comments seen.
  open(url) {
    if ((this.prs ?? []).some((p) => p.url === url)) {
      this.seen[url] = new Date().toISOString();
      localStorage.setItem("seen", JSON.stringify(this.seen));
    }
    exec(window()?.platform === "linux" ? "xdg-open" : "open", [url]).catch(() => null);
  }

  // { count, fresh, text } of people's comments, or null when there are none.
  talk(p) {
    const list = this.comments.get(p.url)?.list;
    if (!list) return null;
    const s = summarize(list, this.seen[p.url]);
    if (!s.count) return null;
    const who = s.by.map(([login, n]) => `${login} (${n})`).join(", ");
    return { ...s, text: `Comments: ${who}${s.fresh ? `; ${s.fresh} new` : ""}` };
  }

  // Runs the code owner check for each pull request with an approval, again only when its head
  // commit, base, reviews or review decision changed (owners.js keeps team members 30 minutes).
  async checkApprovals(cx) {
    let changed = false;
    await Promise.all((this.prs ?? []).map((p) => {
      const approvers = (p.reviews ?? []).filter((v) => v.state === "APPROVED" && v.login !== p.author);
      if (!approvers.length) return null;
      const key = JSON.stringify([p.head, p.base, p.decision, p.reviews]);
      if (this.approvals.get(p.url)?.key === key) return null;
      return this.once(`approval ${p.url}`, async () => {
        let result;
        try {
          result = await checkCodeOwners(this.readAs(p.account), { repo: p.fullRepo, number: p.number, base: p.base, author: p.author, reviews: p.reviews });
        } catch (e) {
          result = { error: String(e.message ?? e) };
        }
        this.approvals.set(p.url, { key, result });
        changed = true;
      });
    }));
    if (changed) cx.notify();
  }

  // "approved", "partial" or null, with the words for the tooltip.
  approval(p) {
    const approvers = (p.reviews ?? []).filter((v) => v.state === "APPROVED" && v.login !== p.author).map((v) => v.login);
    if (!approvers.length) return null;
    const blockers = (p.reviews ?? []).filter((v) => v.state === "CHANGES_REQUESTED").map((v) => v.login);
    if (blockers.length) return { state: "partial", text: `Changes requested by ${blockers.join(", ")}` };
    const r = this.approvals.get(p.url)?.result;
    if (!r) return null;
    if (r.error) return { state: "partial", text: `Approved by ${approvers.join(", ")}; can't check code owners: ${r.error}` };
    if (!r.ok) {
      const wait = r.missing.map((s) => s.owners.join(" or ")).join("; ");
      return { state: "partial", text: `Approved by ${approvers.join(", ")}; waiting for ${wait}` };
    }
    if (p.decision === "REVIEW_REQUIRED" || p.decision === "CHANGES_REQUESTED")
      return { state: "partial", text: `Code owners approved (${approvers.join(", ")}); GitHub still needs more reviews` };
    return { state: "approved", text: `Approved by code owners: ${approvers.join(", ")}` };
  }

  mark(t, ci) {
    const box = h_flex().size(18).flex_none().items_center().justify_center();
    if (ci === "running") return box.accessibility_label("Checks running")
      .child(svg("mods/t3-prs/spinner.svg").size(12).text_color(t.ansi3).spin(1800));
    if (ci === "passed") return box.accessibility_label("Checks passed")
      .child(svg("mods/workspace-chrome/check.svg").size(14).text_color(t.ansi2));
    if (ci === "failed") return box.accessibility_label("Checks failed")
      .child(svg("mods/workspace-chrome/x.svg").size(14).text_color(t.ansi1));
    return box.accessibility_label("No checks").child(div().size(7).rounded_full().border(1.5).border_color(t.dim));
  }

  // What a row's tooltip says, line by line, with the parts the row draws from. The foot of the
  // list shows the same lines (all but the first: the row shows its title).
  about(p) {
    const review = this.approval(p);
    // Ready to merge: the code owners approved, or the repo needs no review and GitHub permits it.
    const ready = !p.draft && (p.ci === "passed" || p.ci == null)
      && (review?.state === "approved" || (p.decision == null && !review && mergeReady(p)));
    const talk = this.talk(p);
    const lines = [`${p.repo} #${p.number}: ${p.title}`, ready ? "Ready to merge" : null, review?.text, talk?.text].filter(Boolean);
    return { review, ready, talk, lines };
  }

  row(t, p) {
    const on = this.active() && this.cursor === p.url;
    const { review, ready, talk, lines } = this.about(p);
    const tip = lines.join("\n");
    return h_flex()
      .relative()
      .id(`pr-${p.repo}-${p.number}`)
      .w_full().min_w(0)
      .px(8)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(8)
      .role("button").accessibility_label(`${p.repo} #${p.number} ${p.title}`)
      .tooltip(tip)
      // Selected (the keyboard row) and hover: as the Spaces rows (t3-spaces).
      .border(1).border_color("#00000000")
      // Bright green, with a soft ring outside the edge for the glow. Not the theme's ansi2: it is a
      // dull yellow-green. The keyboard row keeps its accent.
      .when(ready && !on, (el) => el.my(4).bg(READY + "33").border_color(READY)
        .child(div().absolute().inset(-3).rounded(11).border(2).border_color(READY + "59")))
      .when(on, (el) => el.bg(t.accent + "8c").border_color(t.accent))
      .when(!on && !ready, (el) => el.hover((s) => s.bg(t.foreground + "40").border_color(t.foreground + "59")))
      .when(!on && ready, (el) => el.hover((s) => s.bg(READY + "4d")))
      .on_click((_e, cx) => { this.open(p.url); cx.notify(); })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "t3-prs", kind: "popup", width: 220, height: actions(p).length * 30 + 30, props: { menu: p } });
      })
      .child(this.mark(t, p.ci))
      .child(div().flex_none().text_color(on ? t.muted : t.dim).child(`#${p.number}`))
      // Shape tells them apart: the theme's green and yellow are close. Approved: a green check;
      // not yet: a yellow clock.
      .when(Boolean(review), (el) => el.child(svg(`mods/workspace-chrome/${review.state === "approved" ? "circle-check" : "clock"}.svg`)
        .size(13).flex_none().text_color(review.state === "approved" ? t.ansi2 : t.ansi3).accessibility_label(review.text)))
      .when(Boolean(talk), (el) => el.child(h_flex().flex_none().gap(2).items_center()
        .text_size(11).text_color(talk.fresh ? t.accent : t.dim).accessibility_label(talk.text)
        .child(svg("mods/t3-prs/message.svg").size(12).flex_none())
        .child(div().child(String(talk.fresh || talk.count)))))
      .child(div().min_w(0).truncate().text_color(t.foreground).child(p.title))
      .child(div().flex_1().flex_shrink(1000).min_w(0).truncate().text_size(12).text_color(t.dim).child(p.repo));
  }

  // A merged pull request: read only, so no right-click menu. One that merges now (see merge) has
  // a spinner and "Merging…" until gh answers.
  mergedRow(t, p) {
    const on = this.active() && this.cursor === p.url;
    const when = p.merging ? "Merging…" : mergedAt(p.mergedAt);
    return h_flex()
      .id(`merged-${p.repo}-${p.number}`)
      .w_full().min_w(0)
      .px(8)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(8)
      .role("button").accessibility_label(`${p.repo} #${p.number} ${p.title}, ${p.merging ? "merging" : `merged ${when}`}`)
      .tooltip(`${p.repo} #${p.number}: ${p.title}\n${p.merging ? when : `Merged ${when} ET`}`)
      .border(1).border_color("#00000000")
      .when(on, (el) => el.bg(t.accent + "8c").border_color(t.accent))
      .when(!on, (el) => el.hover((s) => s.bg(t.foreground + "40").border_color(t.foreground + "59")))
      .on_click((_e, cx) => { this.open(p.url); cx.notify(); })
      .child(h_flex().size(18).flex_none().items_center().justify_center().accessibility_label(p.merging ? "Merging" : "Merged")
        .child(p.merging ? svg("mods/t3-prs/spinner.svg").size(12).text_color(t.ansi5).spin(1800)
          : svg("mods/t3-prs/pr-merged.svg").size(13).text_color(t.ansi5)))
      .child(div().flex_none().text_color(on ? t.muted : t.dim).child(`#${p.number}`))
      .child(div().min_w(0).truncate().text_color(t.muted).child(p.title))
      .child(div().flex_1().flex_shrink(1000).min_w(0).truncate().text_size(12).text_color(t.dim).child(p.repo))
      .child(div().flex_none().text_size(12).text_color(t.dim).child(when));
  }

  header(t, id, label, count, first) {
    const open = !this.folded[id];
    const on = this.active() && this.cursor === `group:${id}`;
    return h_flex()
      .id(id)
      .px(8)
      // A margin, not padding: the keyboard row's frame goes round the label only.
      .when(!first, (el) => el.mt(8))
      .h(22)
      .flex_none()
      .gap(4)
      .items_center()
      .rounded(8)
      .border(1).border_color("#00000000")
      .when(on, (el) => el.bg(t.accent + "8c").border_color(t.accent))
      .text_size(11)
      .font_medium()
      // The cx from the click's own arguments: render()'s cx is no longer valid by the time
      // anyone clicks, and using it throws before the redraw is asked for.
      .on_click((_e, cx) => {
        this.fold(id);
        cx.notify();
      })
      .child(div().text_color(on ? t.foreground : t.dim).child(label))
      .child(div().text_color(on ? t.muted : t.dim).child(String(count)))
      .child(div().flex_1())
      .when(!open, (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(12).flex_none().text_color(t.dim)));
  }

  // Under the list while it holds the keyboard: what the row's tooltip says, then the row's keys.
  foot(t, e) {
    const pr = e.pr && e.group !== "merged" ? e.pr : null;
    const keys = !e.pr ? ["r refresh"] : ["Enter open", "Space view", ...(pr ? actionKeys(pr) : []), "r refresh"];
    return v_flex().id("prs-keys").flex_none().px(16).py(6).gap(2).border_t(1).border_color(t.border).text_size(11)
      .children((pr ? this.about(pr).lines.slice(1) : []).map((line) => div().text_color(t.muted).child(line)))
      .child(div().text_color(t.dim).child(keys.join("  ·  ")));
  }

  // The right-click menu of one pull request (props().menu). Each item shows its key in the list.
  menu(t, p) {
    return v_flex().w_full().p(4).bg(t.popover).text_size(13)
      .children(menuRows(t, p, (id) => {
        closeOverlay(props().overlay);
        act(id, p);
      }));
  }

  // The quick view (props().preview): title, state and size, then the description and the files.
  quickView(t) {
    const p = this.p;
    const d = this.data;
    const state = p.merged ? `Merged ${mergedAt(p.mergedAt)} ET` : p.draft ? "Draft" : "Ready";
    const size = d ? `${d.changed} ${d.changed === 1 ? "file" : "files"}  ·  +${d.additions}  −${d.deletions}`
      : this.err ? `Could not load the details: ${this.err}` : "Loading…";
    const keys = ["Enter open", ...(p.merged ? [] : actionKeys(p)), "Esc close"];
    return v_flex()
      .id("pr-preview")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (!this.previewKey(keyOf(e))) return;
        cx.stop_propagation();
        cx.notify();
      })
      .size_full().min_h(0).p(18).gap(12).bg(t.popover).text_size(13)
      .child(v_flex().flex_none().gap(4)
        .child(div().text_size(12).text_color(t.dim).child(`${p.repo} #${p.number}  ·  ${state}`))
        .child(div().text_size(16).font_semibold().text_color(t.foreground).child(p.title))
        .child(div().text_size(12).text_color(this.err ? t.ansi1 : t.muted).child(size)))
      .child(v_flex().id("pr-preview-body").flex_1().min_h(0).gap(12).overflow_y_scrollbar()
        .when(Boolean(d), (el) => el
          .child(d.body.trim() ? TextView.markdown("pr-preview-text", d.body).selectable(true) : div().text_color(t.dim).child("No description."))
          .child(div().pt(4).text_size(12).font_medium().text_color(t.muted).child(`Files changed (${d.changed})`))
          .child(v_flex().gap(2).children(d.files.map((f, n) => h_flex().id(`pr-file-${n}`).gap(8).text_size(12)
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(f.path))
            .child(div().flex_none().text_color(t.ansi2).child(`+${f.additions}`))
            .child(div().flex_none().text_color(t.ansi1).child(`−${f.deletions}`)))))
          .when(d.changed > d.files.length, (el) => el.child(div().text_size(12).text_color(t.dim).child(`and ${d.changed - d.files.length} more`)))))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(keys.join("  ·  ")));
  }

  render(cx) {
    const t = theme();
    if (props()?.menu) return this.menu(t, props().menu);
    if (props()?.preview) return this.quickView(t);
    const prs = this.prs ?? [];
    const active = this.active();
    const { list, i } = active ? this.spot() : { list: this.entries(), i: -1 };
    const rows = list.map((e, n) => !e.pr ? this.header(t, e.group, e.label, e.count, n === 0)
      : e.group === "merged" ? this.mergedRow(t, e.pr)
      : this.row(t, e.pr));
    const note = this.error ? `Could not load pull requests: ${this.error}`
      : this.prs == null ? "Loading pull requests…"
      : prs.length === 0 ? "No open pull requests." : null;

    return v_flex()
      .id("t3-prs-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (!this.active() || !this.key(keyOf(e))) return;
        cx.stop_propagation();
        cx.notify();
      })
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .child(h_flex()
        .id("prs-heading")
        .pl(16).pr(10)
        .h(31)
        .flex_none()
        .items_center()
        .justify_between()
        .child(div().text_size(12).font_medium().text_color(t.muted).child("Pull requests"))
        .child(div()
          .id("prs-refresh")
          .size(26).flex_none().flex().items_center().justify_center().rounded(6)
          .role("button").accessibility_label("Refresh pull requests")
          .text_color(t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          // A click's cx is valid only during the click, and load() awaits gh: give it a task cx.
          .on_click((_e, cx) => { cx.spawn(async (cx) => this.load(cx, true)); })
          .child(svg("mods/t3-prs/refresh.svg").size(13).when(this.manual, (el) => el.spin(900)))))
      .when(Boolean(note), (el) => el.child(div().px(16).pb(4).text_size(12).text_color(this.error ? t.ansi1 : t.dim).child(note)))
      .child(v_flex().id("prs-list").flex_1().min_h(0).px(8).overflow_y_scroll().track_scroll(this.scroll).children(rows))
      .when(i >= 0, (el) => el.child(this.foot(t, list[i])));
  }
}
