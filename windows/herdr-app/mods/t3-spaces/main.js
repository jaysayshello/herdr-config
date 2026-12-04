// Workspace spaces: stable colored avatars, worktrees under their checkout,
// grouped by machine when more than one is known. After a space's name, the repo
// its first terminal is in now, only where unusual: branch, ahead/behind. Agent state lives in the agents list, not here. Click to
// switch, right-click for its menu (t3-menu), drag to reorder. Sidebar sections ("Operational") show
// below Spaces; a pinned space shows a pin and keeps its place in its list: it does not drag, and
// no drag in its list crosses it. Both go by space name ("space.sidebar", from spaces.json via tmux-keys).

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, agents, machines, panes, layout, run, openOverlay, exec, hc, theme, shared, setShared, watchFolder, window, appHome } from "herdr";
import { wizard, pickWizard } from "./wizards.js";

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
// The agent view keeps the space of the agent it shows, so space.select alone changes nothing there:
// show this space's agent (its active tab's first), or the tabs when it has none.
function select(s) {
  // A finished agent ("done") makes the space glow until you look at it: go straight to that agent,
  // which makes it "idle" and stops the glow, even when it is in a tab the space does not show.
  const fin = agents().find((a) => a.space === s.id && a.status === "done");
  if (fin) return run("agent.focus", { terminal: fin.address });
  if (find(layout(), "view")?.active === "agent") {
    const tab = s.tabs.find((c) => c.active)?.id, mine = agents().filter((a) => a.space === s.id);
    const a = mine.find((a) => a.tab === tab) ?? mine[0];
    if (a) return run("agent.focus", { terminal: a.address });
    run("layout.select", { stack: "view", child: "main" });
  }
  run("space.select", { id: s.id });
}
const sidebar = () => shared("space.sidebar") ?? {};
const pinned = (name) => (sidebar().pinned ?? []).includes(name);
const sectionOf = (name) => Object.entries(sidebar().sections ?? {}).find(([, names]) => names.includes(name))?.[0] ?? null;
// The look of every list heading here (Spaces and each sidebar section), so a new section matches.
const heading = (id, label, t) => h_flex().id(id).h(32).flex_none().items_center().text_size(12).font_medium().text_color(t.muted).child(div().flex_1().child(label));
// The orchestrator's row has a frame that never stops: a 1px mauve edge (Catppuccin Mocha, the
// palette of the #1e1e2e background), 2px outside the row so the selection fill and the green done
// glow inside stay as they are, fading slowly between dim and less dim. A native opacity loop: no
// timer, no render. A comet around the row can't move evenly: spin() turns about the center of a
// wide, short box, so it crawls along the long edges and jumps at the corners.
const ORCHESTRATOR = "orchestrator";
const MAUVE = "#cba6f7";
// The margin only makes room for the line, so the row is 2 * GAP taller than the others.
const GAP = 2;
const halo = (row) => div().relative().flex_none().my(GAP)
  .child(div().absolute().inset(-GAP).rounded(8 + GAP).border(1).border_color(MAUVE)
    .loop("opacity", { from: 0.25, to: 0.65, period: 4000 }))
  .child(row);
// Windows: the machine whose spaces lead the Spaces list, and where the heading's + makes one.
const WSL = "wsl";
// Herdr reaches WSL over ssh, which can't start WSL. While the wsl machine isn't connected
// (Herdr just opened, or WSL stopped), scripts/start-wsl.ps1 starts it and keeps it running;
// herdr-core reconnects by itself. At most once a minute; the script does nothing if WSL is up.
const WSL_START_EVERY = 60000;
// Changes made outside Herdr (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;
// Places whose git is looked at together: enough that a start with many spaces
// doesn't wait on them one by one, few enough not to swamp the machine.
const GIT_AT_ONCE = 4;

// What a stored color name looks like on an avatar (the same in every mod
// that draws space avatars): one strong color per hue, light and dark alike.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };

export default class Spaces extends View {
  init(_props, cx) {
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    // The git of the last run, by where(): a row whose place it knows shows at once at start,
    // instead of waiting for its first look, which then replaces it.
    this.saved = JSON.parse(localStorage.getItem("git") ?? "{}");
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.looking = 0; // tasks looking at pending places now
    this.inflight = new Set(); // where()s being looked at now
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.machines = [];
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.foldedRepos = new Set(JSON.parse(localStorage.getItem("repos.folded") ?? "[]"));
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // `git status` walks the whole tree, on another machine a process there:
    // only when its answer could have changed (see `due`).
    cx.timer.every(250, (cx) => this.checkNew(cx));
    // Spaces arrive just after start (none are listed yet here): look at their git as soon
    // as they are listed instead of on the first tick, so new rows wait less for it.
    cx.spawn(async (cx) => {
      for (let i = 0; i < 50 && !spaces().length; i++) await cx.sleep(20);
      this.checkNew(cx);
    });
  }

  checkNew(cx) {
    const now = Date.now();
    const sp = spaces();
    for (const s of sp) if (!this.shown.has(s.id)) this.born[s.id] ??= now;
    const due = this.due(now, sp, panes());
    if (due.size) this.refreshGit(due, cx);
    if (sp.some((s) => !this.shown.has(s.id))) cx.notify();
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try { const r = await hc(["machine", "ls", "--json"]); if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary); } catch {}
      const wsl = this.machines.find((m) => m.name === WSL);
      if (wsl && wsl.state !== "connected") this.startWsl(cx);
      cx.notify();
    });
  }

  startWsl(cx) {
    const now = Date.now();
    if (this.wslStarting || now - (this.wslStartedAt ?? 0) < WSL_START_EVERY) return;
    this.wslStarting = true;
    this.wslStartedAt = now;
    cx.spawn(async cx => {
      try {
        await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
          "-File", `${appHome()}\\scripts\\start-wsl.ps1`], { timeout: 60000 });
      } catch {}
      this.wslStarting = false;
      this.refreshMachines(cx);
    });
  }

  // A few looks at a time, each place once however often it was asked for meanwhile,
  // and never two looks at the same place at once (one asked for again while being
  // looked at waits in `pending` for its look to end).
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    // Counted before the task starts, so a second call right after this one sees it.
    while (this.looking < GIT_AT_ONCE && this.looking < this.pending.size) {
      this.looking++;
      cx.spawn(async (cx) => {
        for (;;) {
          const key = [...this.pending].find((k) => !this.inflight.has(k));
          if (key === undefined) break;
          this.pending.delete(key);
          this.inflight.add(key);
          await this.check(key, cx);
          this.inflight.delete(key);
        }
        // The last task to finish tidies up and redraws once, as one look used to.
        if (--this.looking) return;
        const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
        for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
        localStorage.setItem("git", JSON.stringify(this.git));
        cx.notify();
      });
    }
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      // Writes nothing under .git (index lock, fsmonitor cookie): watch() would wake on it.
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      // One command for both (the common dir first, so it is there even if the top fails).
      const rp = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"], { cwd, on });
      const [repo = "", top = ""] = rp.stdout.split("\n").map((l) => l.trim());
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, branch: null, ahead: 0, behind: 0, repo: JSON.stringify([on, repo]), linked: repo !== `${top}/.git` };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  menu(w) {
    // A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "t3-menu", kind: "popup", width: 250, height: 300, props: { tab: "space", target: { id: w.id } } });
  }

  // A drop of space `from` on row `to` moves every space of that list between them: refused across
  // machines (Herdr orders each machine's spaces on their own) or sections, and when a pinned space
  // is among them.
  movable(from, to) {
    const sp = spaces(), a = sp[from], b = sp[to];
    if (!a || !b || from === to) return false;
    const group = (s) => JSON.stringify([s.machine ?? null, sectionOf(s.name)]);
    if (group(a) !== group(b)) return false;
    const [lo, hi] = from < to ? [from, to] : [to, from];
    return !sp.slice(lo, hi + 1).some((s) => group(s) === group(a) && pinned(s.name));
  }

  // Spaces in order, each worktree space moved under its main checkout's.
  ordered() {
    const sp = spaces(), ps = panes();
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || where(w, ps) in this.saved || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => {
      const k = where(w, ps);
      return { w, i, g: (k in this.git ? this.git[k] : this.saved[k]) ?? null };
    }).filter((r) => this.shown.has(r.w.id));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      const top = { ...r, tree: null, kids: 0 };
      out.push(top);
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      top.kids = kids.length;
      if (this.foldedRepos.has(r.g.repo)) continue;
      kids.forEach((k, n) => out.push({ ...k, tree: n === kids.length - 1 ? "└─" : "├─" }));
    }
    return out;
  }

  toggleRepo(repo, cx) {
    this.foldedRepos.has(repo) ? this.foldedRepos.delete(repo) : this.foldedRepos.add(repo);
    localStorage.setItem("repos.folded", JSON.stringify([...this.foldedRepos]));
    cx.notify();
  }

  // Each sidebar section that has a space, after the Spaces rows: its heading (drawn as the Spaces
  // one, at the same inset inside the list's padding), then its rows.
  sections(rows, t) {
    return Object.keys(sidebar().sections ?? {}).flatMap((name) => {
      const mine = rows.filter((r) => sectionOf(r.w.name) === name);
      if (!mine.length) return [];
      return [
        heading(`section-${name}`, name, t).mt(8).pl(8),
        ...mine.map((r) => this.row(r, t)),
      ];
    });
  }

  // The rows not in a section. The Spaces list itself has no header: WSL's spaces, then this
  // computer's, each machine's in the order you drag them to. Any other machine gets a header.
  grouped(t, all) {
    const rows = all.filter((r) => !sectionOf(r.w.name));
    const draw = (r) => this.row(r, t);
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name)])].sort();
    const loading = m => {
      const layout = machines().find(k => k.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some(k => k.name === m && k.state === "connected"))
        || spaces().some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    const loadingRow = m => div().id(`machine-loading-${m ?? "local"}`).h(30).flex_none().px(8).text_size(13).text_color(t.dim).child("Loading…");
    if (!remote.length) return loading(null) && !rows.length ? [loadingRow(null)] : rows.map(draw);
    const empty = m => h_flex().id(`machine-new-${m ?? "local"}`).h(30).flex_none().px(8).gap(8).items_center().rounded(8)
      .text_size(13).text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_click(() => run("space.new", m ? { machine: m } : {}))
      .child(svg("mods/workspace-chrome/plus.svg").size(12)).child("New space there");
    const main = [...rows.filter((r) => r.w.machine === WSL), ...rows.filter((r) => !r.w.machine)];
    const wsl = this.machines.find(k => k.name === WSL);
    const mainBody = main.length ? main.map(draw) : loading(WSL) || loading(null) ? [loadingRow(null)] : [empty(WSL)];
    // Without a header, WSL still says when it isn't connected.
    const wslState = wsl && wsl.state !== "connected"
      ? [div().id("machine-state-wsl").h(30).flex_none().px(8).text_size(13).text_color(t.dim).child(`WSL ${wsl.state.replace(/_/g, " ")}`)]
      : [];
    return [...wslState, ...mainBody, ...remote.filter(m => m !== WSL).flatMap((m) => {
      const mine = rows.filter((r) => r.w.machine === m);
      const machine = this.machines.find(k => k.name === m);
      const connected = machine?.state === "connected";
      const folded = this.folded.has(m);
      // Drawn as the agents list's group headers, 8px below the list above.
      const head = h_flex().id(`machine-${m}`).pt(8).h(30).flex_none().px(8).gap(4).items_center()
        .text_size(11).font_medium().text_color(t.dim)
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .child(svg("mods/workspace-chrome/server.svg").size(14).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(m))
        .when(!connected, el => el.child(div().flex_none().child((machine?.state ?? "asleep").replace(/_/g, " "))))
        .when(connected, el => el.child(div().id(`machine-add-${m}`).size(20).flex_none().flex().items_center().justify_center().rounded(4)
          .role("button").accessibility_label("New space here").hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", { machine: m }); }).child(svg("mods/workspace-chrome/plus.svg").size(12))))
        .child(div().size(6).rounded_full().flex_none().bg(connected ? t.ansi2 : t.dim))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(12).flex_none());
      return [head, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : empty(m)])];
    })];
  }

  // Only what's unusual, after the name: "herdr \u00b7 spike \u21912 \u21931". The repo or
  // branch goes when the name already says it (a worktree is named after its branch),
  // and master/main go: nearly every space is on one.
  gitTail(g, tree, name, t) {
    const raw = g.branch ?? "detached";
    const same = (a) => a.toLowerCase() === name.toLowerCase();
    const branch = same(raw) || raw === "master" || raw === "main" ? "" : raw;
    const repo = tree || same(g.name) ? "" : g.name;
    const where = [repo, branch].filter(Boolean).join(" \u00b7 ");
    return h_flex()
      .flex_1()
      .flex_shrink(1000)
      .min_w(0)
      .gap(4)
      .justify_end()
      .items_center()
      .text_size(11)
      .text_color(t.dim)
      .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().child(where)))
      .when(g.ahead > 0, (el) => el.child(div().flex_none().text_color(t.ansi2).child(`\u2191${g.ahead}`)))
      .when(g.behind > 0, (el) => el.child(div().flex_none().text_color(t.ansi1).child(`\u2193${g.behind}`)));
  }

  row({ w, i, g, tree, kids = 0 }, t) {
    this.drawn.push(w.id);
    const on = w.active;
    const colors = shared("space.colors") ?? {};
    const color = colors[w.id] ?? "ansi6";
    const fill = color.startsWith("#") ? color : (MARK[color] ?? t[color]);
    // A checkout with worktrees folds them as an agent folds its sub-agents: an arrow at the
    // end, and folded, the count; dim, brightening when hovered.
    const folded = kids > 0 && this.foldedRepos.has(g.repo);
    const foldId = `space-fold-${w.id}`, lit = this.hot === foldId ? t.foreground : t.dim;
    // The agents list is gone from the sidebar: a space with a working agent shows a spinner,
    // and a space with a finished agent you have not looked at yet glows.
    const working = agents().some((a) => a.space === w.id && a.status === "working");
    const done = agents().some((a) => a.space === w.id && a.status === "done");
    const el = v_flex()
      .relative()
      .id(`space-${w.id}`)
      .px(8)
      // At least 30 tall: a long name wraps onto more lines instead of being cut.
      .min_h(30)
      .py(5)
      .flex_none()
      .justify_center()
      .rounded(8)
      .role("button")
      .accessibility_label(w.name)
      // Selected: an accent-blue fill and edge, so the space you are on stands out. Hover: a gray
      // fill with the same edge. Every row keeps a 1px border, so the edge moves nothing.
      .border(1).border_color("#00000000")
      .when(on, (el) => el.bg(t.accent + "8c").border_color(t.accent))
      .when(!on, (el) => el.hover((s) => s.bg(t.foreground + "40").border_color(t.foreground + "59")))
      .when(this.pressed === i && this.over !== i, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === i && this.pressed !== i, (el) => el.child(
        div().absolute().left(0).right(0).h(2).bg(t.accent)
          .when(this.pressed < i, line => line.bottom(0))
          .when(this.pressed > i, line => line.top(0)),
      ))
      .on_mouse_down("left", () => {
        this.pressed = i;
        this.over = i;
      })
      .on_mouse_move((_e, cx) => {
        if (this.pressed === null) return;
        // A pinned space does not drag: it stays as pressed, and no row offers a drop.
        const stuck = this.pressed === i || pinned(spaces()[this.pressed]?.name);
        const over = stuck ? this.pressed : this.movable(this.pressed, i) ? i : null;
        if (this.over !== over) {
          this.over = over;
          cx.notify();
        }
      })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        // space.move counts within the space's machine, not across the whole list.
        if (from !== null && over === i && from !== i) {
          const own = spaces().filter((s) => (s.machine ?? null) === (w.machine ?? null));
          run("space.move", { id: spaces()[from].id, index: own.findIndex((s) => s.id === w.id) + 1 });
        } else if (from === i) select(w);
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      // Green (ansi2, as the CI checks): the theme's own "done" color is a quiet gray here.
      .when(done, el => el.child(div().absolute().inset(0).rounded(8)
        .bg(t.ansi2 + "33").border(1).border_color(t.ansi2)
        .loop("opacity", { from: 0.25, to: 1, period: 1600 })))
      // The same tree lines as sub-agents: from the checkout's avatar center, turning into the branch icon.
      .when(tree === "├─", el => el.child(div().absolute().left(16.25).top(0).bottom(0).w(1.5).bg(t.input)))
      .when(Boolean(tree), el => el.child(div().absolute().left(16.25).top(-4).h(19).w(9.75).border_l(1.5).border_b(1.5).rounded_bl(6).border_color(t.input)))
      .child(
        h_flex()
          .w_full().min_w(0)
          .gap(8)
          .items_center()
          .when(Boolean(tree), el => el.pl(20).child(h_flex().size(18).flex_none().items_center().justify_center()
            .child(svg("mods/workspace-chrome/branch.svg").size(16).text_color(t.dim))))
          // The space's wizard on its own (a colored tile muddies the sprite's dark outline),
          // else, until it has one, its initial on its color.
          .when(!tree, el => el.child((shared("space.wizards") ?? {})[w.id] != null
            ? image(wizard(shared("space.wizards")[w.id])).w(20).h(20).flex_none().mx(-1)
            : h_flex().size(18).flex_none().rounded(5).bg(fill).items_center().justify_center().text_size(11).font_bold().text_color("#ffffff").child([...w.name][0]?.toUpperCase() ?? "?")))
          // A done space's name glows with its frame: green, the same pulse (from a brighter low, so it stays readable).
          .child(div().min_w(0).text_color(done ? t.ansi2 : t.foreground).child(w.name)
            .when(done, el => el.loop("opacity", { from: 0.55, to: 1, period: 1600 })))
          .when(pinned(w.name), el => el.child(svg("mods/workspace-chrome/pin.svg").size(12).flex_none().text_color(t.dim)))
          .child(g ? this.gitTail(g, tree, w.name, t) : div().flex_1())
          .when(working, el => el.child(h_flex().size(18).flex_none().items_center().justify_center()
            .role("status").accessibility_label("Agent working")
            .child(svg("mods/t3-spaces/spinner.svg").size(12).text_color(t.working).spin(1800))))
          .when(kids > 0, el => el.child(div().id(foldId).h(20).min_w(20).px(4).gap(3).flex_none().flex().items_center().justify_center().rounded(4)
            .text_size(11).text_color(lit)
            .role("button").accessibility_label(folded ? "Expand worktrees" : "Collapse worktrees")
            .on_hover((over, cx) => {
              if (over) this.hot = foldId;
              else if (this.hot === foldId) this.hot = null;
              cx.notify();
            })
            // Pressing it neither selects nor drags the space.
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.toggleRepo(g.repo, cx); })
            .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11).flex_none().text_color(lit))
            .when(folded, el => el.child(String(kids))))),
      );
    return w.name === ORCHESTRATOR ? halo(el) : el;
  }

  render() {
    const t = theme();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const sp = spaces();
    const ids = new Set(sp.map(p => p.id));
    const kept = Object.fromEntries(Object.entries(shared("space.colors") ?? {}).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(shared("space.colors") ?? {}).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    // A new space gets a random wizard. Gone spaces drop theirs only while every machine is
    // listed, so a machine that is still connecting keeps its spaces' wizards.
    const wizards = { ...(shared("space.wizards") ?? {}) };
    let fresh = false;
    if (machines().every((m) => m.layout === "ready")) {
      for (const id of Object.keys(wizards)) if (!ids.has(id)) { delete wizards[id]; fresh = true; }
    }
    for (const p of sp) {
      if (wizards[p.id] != null || p.name === "~") continue;
      wizards[p.id] = pickWizard(Object.values(wizards));
      fresh = true;
    }
    if (fresh) setShared("space.wizards", wizards);
    // The creatures these replaced; their numbers mean nothing now.
    if (shared("space.icons") != null) setShared("space.icons", null);
    const rows = this.ordered();
    this.drawn = [];
    const list = [...this.grouped(t, rows), ...this.sections(rows, t)];
    // The rows as they show, for Ctrl+w/s (tmux-keys): spaces() keeps the order the spaces were
    // made in, so a new space listed above the sidebar sections comes after them there.
    const order = { rows: this.drawn, known: sp.map((s) => s.id) };
    if (JSON.stringify(order) !== JSON.stringify(shared("space.order"))) setShared("space.order", order);
    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(heading("spaces-heading", "Spaces", t).pl(16).pr(10)
        .child(div().id("space-new").size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.dim).role("button").accessibility_label("New space").hover(s => s.bg(t.hover).text_color(t.foreground))
          // Windows: the heading's + opens the space in WSL; a machine row's + still picks that machine.
          .on_click(() => run("space.new", { machine: WSL, folder: "/home/jay/Projects" })).child(svg("mods/workspace-chrome/plus.svg").size(14))))
      .child(v_flex().id("space-list").flex_1().min_h(0).overflow_y_scroll()
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .child(v_flex().id("space-content").w_full().flex_none().px(8).pb(8)
          .children(list)));
  }
}
