// Your open pull requests on GitHub (through `gh`), in Ready and Draft groups, each with its
// CI state. A click opens the pull request in the browser. Refreshes every 5 seconds.
// Keys (tmux-keys sends them while the sidebar lists show): `t3-prs.down` past the last space
// takes the keyboard into this list, `t3-prs.up` from its first row gives it back to the pane, and
// `t3-prs.jump` (cmd-alt-p) goes into the list from anywhere, or back out of it.
// In the list, the group headers are rows too. Up and Down move, Enter opens a pull request or
// folds a header, `[` folds the group of the row, `]` opens it, `r` refreshes, Esc goes back. On an
// open pull request: `c` copies it for Slack, `d` moves it to Ready or to Draft, `m` merges it
// (asks first), `x` closes it (asks first). The foot of the list shows the keys of the row and
// what its tooltip says. Right-click an open row for the same actions: copy it for Slack (the
// `slackpr` zsh function), move it to Ready or to Draft (`gh pr ready`, `--undo`: only the draft
// state changes), merge it when it is ready (asks first), or close it (asks first; the confirm
// dialog sends `t3-prs.close`).
// Merge shows only on the conditions of the orchestrator's PR-ready notice: not a draft, approved,
// mergeable, and mergeStateStatus CLEAN or HAS_HOOKS. It uses the first method the repo permits
// (squash, merge commit, rebase), with --match-head-commit, so a push after the poll stops it.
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
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, theme, props, run, shared, spaces, focused, nextCommand, notify, openOverlay, closeOverlay } from "herdr";
import { checkCodeOwners } from "./owners.js";
import { fetchComments, summarize } from "./comments.js";

const EVERY = 5000;
const QUERY = `{ viewer { pullRequests(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
  nodes { number title isDraft url headRefOid baseRefName reviewDecision mergeable mergeStateStatus updatedAt author { login } repository { name nameWithOwner isArchived }
    latestReviews(first: 20) { nodes { state author { login } } }
    commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } }
  merged: pullRequests(states: MERGED, first: 20, orderBy: {field: UPDATED_AT, direction: DESC}) {
    nodes { number title url mergedAt repository { name isArchived } } } } }`;

// GitHub GraphQL through gh: `data`, or an error with gh's message.
async function gql(query, vars = {}) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v != null) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const r = await exec("gh", args);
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

// The orchestrator's PR-ready conditions (herdr-pr-ready.ts): required checks passed, no conflicts.
const MERGE_STATES = { CLEAN: true, HAS_HOOKS: true };
const mergeReady = (p) => !p.draft && p.decision === "APPROVED" && p.mergeable === "MERGEABLE" && MERGE_STATES[p.mergeState] === true;
// Merge methods in the order to use them, as `gh repo view --json` names them and `gh pr merge` takes them.
const METHODS = [["squashMergeAllowed", "squash", "Squash merge"], ["mergeCommitAllowed", "merge", "Merge commit"], ["rebaseMergeAllowed", "rebase", "Rebase merge"]];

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

// Copy for Slack. -i: slackpr is a function in ~/.zshrc; it copies "[`repo`] title: url" itself.
async function copyForSlack(p) {
  const r = await exec("zsh", ["-ic", 'slackpr "$1"', "zsh", p.url]);
  const text = r.stdout.split("\n").map((l) => l.trim()).find((l) => l.includes(p.url));
  if (r.code === 0 && text) notify({ title: "Copied for Slack", body: text, level: "success" });
  else notify({ title: "slackpr failed", body: (r.stderr || r.stdout).trim(), level: "error" });
}

// Asks before a close; the dialog sends `t3-prs.close:<url>`.
function askClose(p) {
  openOverlay({
    mod: "confirm", kind: "dialog", width: 420, height: 170,
    props: { title: "Close pull request?", detail: `${p.repo} #${p.number}: ${p.title}`, command: { name: `t3-prs.close:${p.url}` } },
  });
}

export default class PullRequests extends View {
  init(_props, cx) {
    // The right-click menu is this mod as a popup: it only draws.
    if (props()?.menu) return;
    this.prs = JSON.parse(localStorage.getItem("prs") ?? "null");
    this.merged = JSON.parse(localStorage.getItem("merged") ?? "null");
    this.error = null;
    this.loading = false;
    this.manual = false;
    this.folded = JSON.parse(localStorage.getItem("folded") ?? "{}");
    // url -> { key, result } of the last code owner check (see checkApprovals).
    this.approvals = new Map();
    // repo -> { flag, label } of its merge method (see mergeMethod), for as long as this copy runs.
    this.methods = new Map();
    // url -> { key, list } of people's comments (see checkComments); url -> ISO time of the last open.
    this.comments = new Map();
    // The follow-up reads of each poll: at most AT_ONCE at a time, shared when the same, and the
    // names ("comments <url>", "approval <url>") of the ones queued or running, so a refresh in
    // the middle of a poll never starts a second one for the same pull request.
    this.slot = limiter(AT_ONCE);
    this.read = sharedReads(gql);
    this.checking = new Set();
    this.seen = JSON.parse(localStorage.getItem("seen") ?? "{}");
    // The keyboard row: the key of an entry (see entries()) while this list holds the keyboard, and
    // its index, so a row that goes (a closed pull request) leaves the cursor in its place. `back`
    // is the pane that had the keyboard before; `resume` is the pull request whose dialog (merge,
    // close) a key opened, so that the list takes the keyboard back when the dialog confirms.
    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.cursor = null;
    this.index = 0;
    this.back = null;
    this.resume = null;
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
        if (c === "down") this.down();
        else if (c === "up") this.up();
        else if (c === "jump") this.jump();
        else if (c.startsWith("close:")) {
          this.comeBack(c.slice(6));
          await this.close(c.slice(6), cx);
        }
        else if (c.startsWith("ready:")) await this.setDraft(c.slice(6), false, cx);
        else if (c.startsWith("draft:")) await this.setDraft(c.slice(6), true, cx);
        else if (c.startsWith("ask-merge:")) await this.askMerge(c.slice(10));
        else if (c.startsWith("merge:")) {
          const [head, ...url] = c.slice(6).split(":");
          this.comeBack(url.join(":"));
          await this.merge(head, url.join(":"), cx);
        }
        else if (c.startsWith("fold:")) this.fold(c.slice(5));
        cx.notify();
      }
    });
  }

  // The groups that have pull requests, in the order they show.
  groups() {
    const prs = this.prs ?? [];
    return [
      { id: "ready", label: "Ready", members: prs.filter((p) => !p.draft) },
      { id: "draft", label: "Draft", members: prs.filter((p) => p.draft) },
      { id: "merged", label: "Merged", members: this.merged ?? [] },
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
  }

  // Takes the keyboard into the list, on its first pull request (on its first header when every
  // group is folded).
  enter() {
    const list = this.entries();
    this.back = focused()?.pane ?? null;
    this.move(list, Math.max(0, list.findIndex((e) => e.pr)));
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
    this.cursor = null;
    this.resume = null;
    if (this.back) run("pane.focus", { pane: this.back });
    this.back = null;
  }

  // A dialog that a key opened has confirmed: the list takes the keyboard back, on the same row.
  comeBack(url) {
    if (this.resume !== url) return;
    this.resume = null;
    if (this.cursor != null) this.handle.focus();
  }

  // A key while the list holds the keyboard. False when it is not a key of the list, so that it
  // goes on to Herdr's own keys.
  key(k, cx) {
    const { list, i } = this.spot();
    const e = list[i];
    if (k === "down") this.down();
    else if (k === "up") this.up();
    else if (k === "escape") this.leave();
    // A key's cx is valid only during the key, and load() awaits gh: give it a task cx.
    else if (k === "r") cx.spawn(async (cx) => this.load(cx, true));
    else if (!e) return false;
    else if (k === "[" || k === "]" || (k === "enter" && !e.pr)) {
      const fold = k === "enter" ? !this.folded[e.group] : k === "[";
      if (fold !== Boolean(this.folded[e.group])) this.fold(e.group);
      // A folded group's rows are gone: the cursor goes to its header.
      if (fold) {
        const now = this.entries();
        this.move(now, now.findIndex((x) => x.key === `group:${e.group}`));
      }
    }
    else if (k === "enter") this.open(e.pr.url);
    else if (!e.pr || e.group === "merged") return false;
    else if (k === "c") copyForSlack(e.pr);
    else if (k === "d") run(`t3-prs.${e.pr.draft ? "ready" : "draft"}:${e.pr.url}`);
    else if (k === "m") {
      if (!mergeReady(e.pr)) {
        notify({ title: "Not ready to merge", body: `${e.pr.repo} #${e.pr.number} must be ready, approved, free of conflicts and pass its required checks.`, level: "info" });
      } else {
        this.resume = e.pr.url;
        run(`t3-prs.ask-merge:${e.pr.url}`);
      }
    }
    else if (k === "x") {
      this.resume = e.pr.url;
      askClose(e.pr);
    }
    else return false;
    return true;
  }

  async close(url, cx) {
    const r = await exec("gh", ["pr", "close", url]);
    if (r.code === 0) notify({ title: "Pull request closed", body: url, level: "success" });
    else notify({ title: "Could not close the pull request", body: (r.stderr || r.stdout).trim(), level: "error" });
    await this.load(cx, true);
  }

  // A click, not part of the poll: one `gh pr ready` call, then a poll at once moves the row.
  async setDraft(url, draft, cx) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    const what = draft ? "Move to Draft" : "Move to Ready";
    if (!p) return notify({ title: `${what} failed`, body: `Not in the list any more: ${url}`, level: "error" });
    const r = await exec("gh", ["pr", "ready", String(p.number), "-R", p.fullRepo, ...(draft ? ["--undo"] : [])]);
    if (r.code === 0) notify({ title: draft ? "Moved to Draft" : "Moved to Ready", body: `${p.repo} #${p.number}`, level: "success" });
    else notify({ title: `${what} failed`, body: (r.stderr || r.stdout).trim() || `gh exited with ${r.code}`, level: "error" });
    await this.load(cx, true);
  }

  // The first merge method the repo permits, read once per repo.
  async mergeMethod(repo) {
    if (!this.methods.has(repo)) {
      const r = await exec("gh", ["repo", "view", repo, "--json", METHODS.map((m) => m[0]).join(",")]);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `gh exited with ${r.code}`);
      const allowed = JSON.parse(r.stdout);
      const m = METHODS.find(([key]) => allowed[key]);
      if (!m) throw new Error(`${repo} permits no merge method`);
      this.methods.set(repo, { flag: m[1], label: m[2] });
    }
    return this.methods.get(repo);
  }

  // Merge is a click on a ready row; the dialog names the method and the head commit it merges.
  async askMerge(url) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    if (!p || !mergeReady(p)) return notify({ title: "Merge stopped", body: `Not ready to merge any more: ${url}`, level: "error" });
    let method;
    try {
      method = await this.mergeMethod(p.fullRepo);
    } catch (e) {
      return notify({ title: "Merge failed", body: String(e.message ?? e), level: "error" });
    }
    openOverlay({
      mod: "confirm", kind: "dialog", width: 460, height: 190,
      props: {
        title: `Merge ${p.fullRepo}#${p.number}: ${p.title}?`,
        detail: `${method.label} into ${p.base}, at commit ${p.head.slice(0, 7)}. A push after this stops the merge.`,
        command: { name: `t3-prs.merge:${p.head}:${p.url}` },
      },
    });
  }

  // The confirmed merge. `head` is the commit the dialog named: gh refuses when the branch moved.
  async merge(head, url, cx) {
    const p = (this.prs ?? []).find((q) => q.url === url);
    const name = p ? `${p.fullRepo}#${p.number}` : url;
    let body = null;
    if (!p || !mergeReady(p)) body = `Not ready to merge any more: ${name}`;
    else if (p.head !== head) body = `New commits on ${name} since the confirmation; open the menu again`;
    if (body) return notify({ title: "Merge stopped", body, level: "error" });
    try {
      const method = await this.mergeMethod(p.fullRepo);
      const r = await exec("gh", ["pr", "merge", String(p.number), "-R", p.fullRepo, `--${method.flag}`, "--match-head-commit", head]);
      if (r.code === 0) notify({ title: "Merged", body: name, level: "success" });
      else notify({ title: "Merge failed", body: (r.stderr || r.stdout).trim() || `gh exited with ${r.code}`, level: "error" });
    } catch (e) {
      notify({ title: "Merge failed", body: String(e.message ?? e), level: "error" });
    }
    await this.load(cx, true);
  }

  // A poll redraws only when something changed, so the CI spinners keep turning undisturbed.
  // Only a click on refresh turns the refresh icon.
  async load(cx, manual = false) {
    if (manual) {
      this.manual = true;
      cx.notify();
    }
    if (this.loading) return;
    this.loading = true;
    const before = JSON.stringify([this.prs, this.merged, this.error]);
    try {
      const r = await exec("gh", ["api", "graphql", "-f", `query=${QUERY}`]);
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `gh exited with ${r.code}`);
      const viewer = JSON.parse(r.stdout).data.viewer;
      this.merged = viewer.merged.nodes
        .filter((p) => !p.repository.isArchived)
        .map((p) => ({ number: p.number, title: p.title, url: p.url, repo: p.repository.name, mergedAt: p.mergedAt }))
        .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));
      this.prs = viewer.pullRequests.nodes.filter((p) => !p.repository.isArchived).map((p) => ({
        number: p.number,
        title: p.title,
        draft: p.isDraft,
        url: p.url,
        repo: p.repository.name,
        fullRepo: p.repository.nameWithOwner,
        base: p.baseRefName,
        head: p.headRefOid,
        updated: p.updatedAt,
        author: p.author?.login ?? "",
        decision: p.reviewDecision,
        mergeable: p.mergeable,
        mergeState: p.mergeStateStatus,
        reviews: p.latestReviews.nodes.filter((v) => v.author).map((v) => ({ login: v.author.login, state: v.state })),
        ci: CI[p.commits.nodes[0]?.commit.statusCheckRollup?.state] ?? null,
      }));
      this.error = null;
    } catch (e) {
      this.error = String(e.message ?? e);
    }
    this.loading = false;
    const changed = JSON.stringify([this.prs, this.merged, this.error]) !== before;
    if (changed && !this.error) {
      localStorage.setItem("prs", JSON.stringify(this.prs));
      localStorage.setItem("merged", JSON.stringify(this.merged));
    }
    if (changed || this.manual) {
      this.manual = false;
      cx.notify();
    }
    // Both kinds share AT_ONCE slots; the code owner checks go in line first, as they ran first.
    if (!this.error) await Promise.all([this.checkApprovals(cx), this.checkComments(cx)]);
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
          this.comments.set(p.url, { key: p.updated, list: await fetchComments(this.read, p.fullRepo, p.number, p.author) });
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
    exec("open", [url]).catch(() => null);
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
          result = await checkCodeOwners(this.read, { repo: p.fullRepo, number: p.number, base: p.base, author: p.author, reviews: p.reviews });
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
    const ready = !p.draft && review?.state === "approved" && (p.ci === "passed" || p.ci == null);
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
        openOverlay({ mod: "t3-prs", kind: "popup", width: 220, height: mergeReady(p) ? 150 : 120, props: { menu: p } });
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

  // A merged pull request: read only, so no right-click menu.
  mergedRow(t, p) {
    const on = this.active() && this.cursor === p.url;
    const when = mergedAt(p.mergedAt);
    return h_flex()
      .id(`merged-${p.repo}-${p.number}`)
      .w_full().min_w(0)
      .px(8)
      .h(30)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(8)
      .role("button").accessibility_label(`${p.repo} #${p.number} ${p.title}, merged ${when}`)
      .tooltip(`${p.repo} #${p.number}: ${p.title}\nMerged ${when} ET`)
      .border(1).border_color("#00000000")
      .when(on, (el) => el.bg(t.accent + "8c").border_color(t.accent))
      .when(!on, (el) => el.hover((s) => s.bg(t.foreground + "40").border_color(t.foreground + "59")))
      .on_click((_e, cx) => { this.open(p.url); cx.notify(); })
      .child(h_flex().size(18).flex_none().items_center().justify_center().accessibility_label("Merged")
        .child(svg("mods/t3-prs/pr-merged.svg").size(13).text_color(t.ansi5)))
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
    const keys = !e.pr ? [this.folded[e.group] ? "Enter or ] open" : "Enter or [ fold"]
      : ["Enter open", ...(pr ? ["c copy", pr.draft ? "d ready" : "d draft", ...(mergeReady(pr) ? ["m merge"] : []), "x close"] : []), "[ fold"];
    return v_flex().id("prs-keys").flex_none().px(16).py(6).gap(2).border_t(1).border_color(t.border).text_size(11)
      .children((pr ? this.about(pr).lines.slice(1) : []).map((line) => div().text_color(t.muted).child(line)))
      .child(div().text_color(t.dim).child([...keys, "r refresh", "Esc back"].join("  ·  ")));
  }

  // The right-click menu of one pull request (props().menu). Each item shows its key in the list.
  menu(t, p) {
    const item = (id, icon, label, color, key, action) => h_flex()
      .id(id).h(30).px(8).gap(8).rounded(8).items_center()
      .text_color(color).hover((s) => s.bg(t.hover))
      .on_click(() => { closeOverlay(props().overlay); action(); })
      .child(svg(`mods/t3-prs/${icon}.svg`).size(14).flex_none())
      .child(div().flex_1().child(label))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(key));
    return v_flex().w_full().p(4).bg(t.popover).text_size(13)
      .child(item("copy", "copy", "Copy for Slack", t.foreground, "c", () => copyForSlack(p)))
      // Only the move that applies; the main copy runs it, so its list polls again.
      .child(p.draft
        ? item("ready", "pr-ready", "Move to Ready", t.foreground, "d", () => run(`t3-prs.ready:${p.url}`))
        : item("draft", "pr-draft", "Move to Draft", t.foreground, "d", () => run(`t3-prs.draft:${p.url}`)))
      // The main copy reads the merge method and asks to confirm.
      .when(mergeReady(p), (el) => el.child(item("merge", "pr-merged", "Merge…", t.foreground, "m", () => run(`t3-prs.ask-merge:${p.url}`))))
      .child(item("close", "pr-closed", "Close pull request…", t.ansi1, "x", () => askClose(p)));
  }

  render(cx) {
    const t = theme();
    if (props()?.menu) return this.menu(t, props().menu);
    const prs = this.prs ?? [];
    const active = this.active();
    const { list, i } = active ? this.spot() : { list: this.entries(), i: -1 };
    const rows = list.map((e, n) => !e.pr ? this.header(t, e.group, e.label, e.count, n === 0)
      : e.group === "merged" ? this.mergedRow(t, e.pr) : this.row(t, e.pr));
    const note = this.error ? `Could not load pull requests: ${this.error}`
      : this.prs == null ? "Loading pull requests…"
      : prs.length === 0 ? "No open pull requests." : null;

    return v_flex()
      .id("t3-prs-root")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (!this.active() || !this.key(e.keystroke, cx)) return;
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
