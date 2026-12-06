// The Pull requests view (herdr-app/mods/t3-prs/main.js, and its Windows copy in
// windows/herdr-app/mods/t3-prs) keeps its list current: in lib/modvm.ts, with gh answered from
// memory. A cx works as Herdr's does: a click's cx is dead once the click returns, and the poll
// loop's cx lasts. Each test runs against both copies.
import { beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type OpenPrNode, type PrFixture, prFixture } from "../bench/lib/fakegh.ts";
import { command, type Cx, type ExecResult, find, host, loadMod, ModVm, nextIdle, nodeOf, resetHost } from "../bench/lib/modvm.ts";

const COPIES = [
	{ name: "macOS", Mod: await loadMod(path.join(import.meta.dir, "../herdr-app/mods/t3-prs")) },
	{ name: "Windows", Mod: await loadMod(path.join(import.meta.dir, "../windows/herdr-app/mods/t3-prs")) },
];

// The open pull requests that the next poll returns. Follow-up reads (comments, code owners) fail,
// which the view takes in its stride.
let open = prFixture(2, 0);
let polls = 0;

// The quick view's details of any pull request.
const DETAILS = { data: { repository: { pullRequest: { body: "Fixes the **thing**.", additions: 12, deletions: 3, changedFiles: 2,
	files: { nodes: [{ path: "src/a.js", additions: 10, deletions: 1 }, { path: "README.md", additions: 2, deletions: 2 }] } } } } };
const ok = (data: unknown): ExecResult => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });
// gh's answers to a poll: macOS asks for the viewer's pull requests; Windows asks for the login,
// the accounts (`gh auth status`) and a search per account (open and merged in one query).
async function answer(cmd: string, args: string[]): Promise<ExecResult> {
	const query = args[3] ?? "";
	if (cmd === "gh" && args[0] === "api" && query.includes("pullRequests(states: OPEN")) {
		polls++;
		return ok(open);
	}
	if (cmd === "gh" && args[0] === "api" && query.includes("search(query")) {
		polls++;
		return ok({ data: { search: { nodes: open.data.viewer.pullRequests.nodes }, merged: { nodes: open.data.viewer.merged.nodes } } });
	}
	if (cmd === "gh" && args[0] === "api" && query.includes("changedFiles")) return ok(DETAILS);
	// The check just before a merge: GitHub's head commit and Atlantis status now, from the fixture.
	if (cmd === "gh" && args[0] === "api" && query.includes("pullRequest(number") && query.includes("headRefOid")) {
		const number = Number(args.find(a => a.startsWith("number="))!.slice("number=".length));
		const p = open.data.viewer.pullRequests.nodes.find(n => n.number === number)!;
		return ok({ data: { repository: { pullRequest: { headRefOid: p.headRefOid, commits: p.commits } } } });
	}
	if (cmd === "gh" && query === "query={ viewer { login } }") return ok({ data: { viewer: { login: "bench-user" } } });
	if (cmd === "gh" && args[0] === "auth") return { code: 0, stdout: "  Logged in to github.com account bench-user (keyring)", stderr: "" };
	return { code: 1, stdout: "", stderr: "not in this test" };
}

beforeEach(() => {
	resetHost("t3-prs");
	open = prFixture(2, 0);
	polls = 0;
	host.exec = answer;
});

// Lets the mod's promises run, until ok() or 2000 turns.
async function until(ok: () => boolean) {
	for (let i = 0; i < 2000 && !ok(); i++) await new Promise(r => setImmediate(r));
	return ok();
}
const shows = (vm: ModVm, id: string) => vm.draws.some(d => find(d.tree, id));

// The keyboard in the list. prFixture(3, 2): Ready holds #1000 and #1002, Draft holds #1001, and
// Merged holds #900 and #901. The command loop (the second task) runs; the poll loop
// does not.
const url = (n: number) => `https://github.com/bench-user/repo-${(n - 1000) % 5}/pull/${n}`;
const send = async (c: string) => {
	const idle = nextIdle();
	command(c);
	await idle;
};
const press = (vm: ModVm, k: string) => find(vm.draw(), "t3-prs-root")!.handlers.on_key_down({ keystroke: k }, vm.cx());
const ran = (name: string) => host.runs.some(r => r.name === name);
const ranWith = (name: string, args: Record<string, unknown>) => host.runs.some(r => r.name === name && JSON.stringify(r.args) === JSON.stringify(args));
// The rows of a drawn list, by id, in the order they show.
const rows = (tree: unknown) => find(tree, "prs-list")!.items.map(el => nodeOf(el)!.key);
const order = (vm: ModVm) => rows(vm.draw());
// The ids of the rows under one group header ("ready", "draft", "merged") of a drawn list.
function under(ids: (string | undefined)[], group: string) {
	const start = ids.indexOf(group);
	if (start < 0) return [];
	const end = ids.findIndex((id, i) => i > start && ["ready", "draft", "merged"].includes(id ?? ""));
	return ids.slice(start + 1, end < 0 ? undefined : end);
}
// The fixture's open pull request #n, as the next poll returns it.
const node = (n: number) => open.data.viewer.pullRequests.nodes.find(p => p.number === n)!;
// GitHub has merged #n: the next poll lists it as merged, not open.
function mergeOnGitHub(n: number) {
	const p = node(n);
	open.data.viewer.pullRequests.nodes = open.data.viewer.pullRequests.nodes.filter(q => q !== p);
	open.data.viewer.merged.nodes.unshift({ number: p.number, title: p.title, url: p.url, mergedAt: new Date().toISOString(), repository: p.repository });
}
// gh as `answer` has it, except the calls `over` answers; returns the arguments of every gh call
// as it starts.
function fakeGh(over: (args: string[]) => Promise<ExecResult> | undefined = () => undefined) {
	const started: string[][] = [];
	host.exec = (cmd, args) => {
		if (cmd === "gh") started.push(args);
		return over(args) ?? answer(cmd, args);
	};
	return started;
}
const merges = (started: string[][]) => started.filter(a => a[0] === "pr" && a[1] === "merge");
// The calls of a poll: macOS's one query; Windows's login, accounts and searches.
const isPoll = (args: string[]) => args[0] === "auth" || /pullRequests\(states: OPEN|search\(query|viewer \{ login \}/.test(args[3] ?? "");
// The confirm dialog's command, sent as the dialog sends it (the dialog had the keyboard).
async function confirm() {
	host.focus = "dialog";
	await send(host.overlays.at(-1).props.command.name.slice("t3-prs.".length));
}

for (const { name, Mod } of COPIES) {
	describe(name, () => {
		// The command loop's cx.sleep (Ctrl+a's wait for Herdr's focus change) runs `wait` and resolves
		// at once. `prepare` changes the fixture (prFixture(3, 2)) before the first poll.
		async function keyboardVm(wait: () => unknown = () => {}, prepare: (f: PrFixture) => void = () => {}) {
			open = prFixture(3, 2);
			prepare(open);
			host.focused = { pane: "p1" };
			const vm = new ModVm(Mod).init();
			vm.tasks[1]({ ...vm.cx(), sleep: async () => wait() }).catch(() => {});
			await vm.mod.load(vm.cx());
			await send("jump");
			return vm;
		}

		test("a refresh click draws the new list after the click has returned", async () => {
			const vm = new ModVm(Mod).init();
			const spawned = vm.tasks.length;
			const cx = vm.cx();
			find(vm.draw(), "prs-refresh")!.handlers.on_click({}, cx);
			cx.live = false;
			for (let i = spawned; i < vm.tasks.length; i++) vm.start(i);
			expect(await until(() => shows(vm, "pr-repo-0-1000"))).toBe(true);
			expect(polls).toBe(1);
		});

		test("the poll loop keeps polling after a poll throws", async () => {
			const vm = new ModVm(Mod).init();
			// The poll loop is the first task; its cx waits for a tick of this test, not 5 s.
			let tick: (() => void) | undefined;
			const cx: Cx = { ...vm.cx(), sleep: () => new Promise<void>(r => (tick = r)) };
			const set = globalThis.localStorage.setItem;
			let fail = true;
			globalThis.localStorage.setItem = (k: string, v: string) => {
				if (fail) {
					fail = false;
					throw new Error("store write failed");
				}
				set(k, v);
			};
			try {
				vm.tasks[0](cx).catch(() => {});
				// The first poll threw; the loop waits for its next turn.
				expect(await until(() => polls === 1 && tick !== undefined)).toBe(true);
				open = prFixture(3, 0);
				tick!();
				expect(await until(() => polls === 2 && shows(vm, "pr-repo-2-1002"))).toBe(true);
			} finally {
				globalThis.localStorage.setItem = set;
			}
		});

		test("the keys walk the rows and the group headers in the order they show", async () => {
			const vm = await keyboardVm();
			// From #1000: #1002, the Draft header, then #1001.
			for (const k of ["down", "down", "down"]) press(vm, k);
			press(vm, "d");
			expect(ran(`t3-prs.ready:${url(1001)}`)).toBe(true);
		});

		test("[ folds the group of the row and keeps the keyboard on its header; Enter opens it again", async () => {
			const vm = await keyboardVm();
			press(vm, "[");
			expect(find(vm.draw(), "pr-repo-0-1000")).toBeNull();
			// The header has no pull request to act on.
			press(vm, "d");
			expect(host.runs.filter(r => r.name.startsWith("t3-prs.")).length).toBe(0);
			press(vm, "enter");
			press(vm, "down");
			press(vm, "d");
			expect(ran(`t3-prs.draft:${url(1000)}`)).toBe(true);
		});

		test("a close from the keys asks first, takes the keyboard back, and keeps the place of the row", async () => {
			const vm = await keyboardVm();
			host.exec = async (cmd, args) => (cmd === "gh" && args[0] === "pr" && args[1] === "close" ? ok("") : answer(cmd, args));
			press(vm, "x");
			expect(host.overlays.at(-1).props.command.name).toBe(`t3-prs.close:${url(1000)}`);
			// The dialog has the keyboard until it confirms; then #1000 is gone from the next poll.
			host.focus = "dialog";
			open = prFixture(3, 2);
			open.data.viewer.pullRequests.nodes.shift();
			await send(`close:${url(1000)}`);
			expect(await until(() => !find(vm.draw(), "pr-repo-0-1000"))).toBe(true);
			press(vm, "d");
			expect(ran(`t3-prs.draft:${url(1002)}`)).toBe(true);
		});

		// Herdr spells Shift+T "shift-t", with "t" as the key.
		test("Shift with a letter works as the letter alone, in the list and in the quick view", async () => {
			const vm = await keyboardVm();
			const shift = (k: string) => find(vm.draw(), "t3-prs-root")!.handlers.on_key_down({ keystroke: `shift-${k}`, key: k }, vm.cx());
			// #1002 is BLOCKED: Shift+T says why, as t does.
			press(vm, "down");
			shift("t");
			expect(host.toasts.at(-1).body).toBe("repo-2 #1002: a required check or review is missing.");
			shift("d");
			expect(ran(`t3-prs.draft:${url(1002)}`)).toBe(true);
			press(vm, "space");
			const view = quickView(host.overlays.at(-1).props);
			find(view.draw(), "pr-preview")!.handlers.on_key_down({ keystroke: "shift-c", key: "c" }, view.cx());
			expect(host.closed).toContain("quick");
		});

		test("Esc gives the keyboard back to the pane, and the keys then do nothing", async () => {
			const vm = await keyboardVm();
			press(vm, "escape");
			expect(ranWith("pane.focus", { pane: "p1" })).toBe(true);
			press(vm, "x");
			expect(host.overlays.length).toBe(0);
		});

		test("Ctrl+d gives the keyboard back to the pane from the list, and moves right elsewhere", async () => {
			await keyboardVm();
			await send("right");
			expect(ranWith("pane.focus", { pane: "p1" })).toBe(true);
			await send("right");
			expect(ranWith("pane.go", { direction: "right" })).toBe(true);
		});

		test("Ctrl+a from the leftmost pane comes back to the row the list had", async () => {
			const vm = await keyboardVm();
			press(vm, "down");
			await send("right");
			// The focus stays on p1: no pane to the left of it.
			await send("left");
			expect(ranWith("pane.go", { direction: "left" })).toBe(true);
			expect(await until(() => vm.mod.active())).toBe(true);
			press(vm, "d");
			expect(ran(`t3-prs.draft:${url(1002)}`)).toBe(true);
		});

		test("Ctrl+a moves to the pane on the left when there is one, and leaves the list alone", async () => {
			// Herdr moves the focus to p0 while the list waits.
			const vm = await keyboardVm(() => (host.focused = { pane: "p0" }));
			await send("right");
			await send("left");
			expect(ranWith("pane.go", { direction: "left" })).toBe(true);
			expect(await until(() => vm.mod.active())).toBe(false);
		});

		// The quick view is a second copy of the mod, opened with props.preview, as Herdr opens the dialog.
		const quickView = (props: Record<string, unknown>) => new ModVm(Mod).init({ ...props, overlay: "quick" });
		const viewKey = (view: ModVm, k: string) => find(view.draw(), "pr-preview")!.handlers.on_key_down({ keystroke: k }, view.cx());

		test("Space opens the quick view with the details the list read when the keyboard landed", async () => {
			const vm = await keyboardVm();
			expect(await until(() => Boolean(vm.mod.quick.get(url(1000))?.data))).toBe(true);
			press(vm, "space");
			const { mod, kind, props } = host.overlays.at(-1);
			expect([mod, kind, props.preview.url, props.details.changed]).toEqual(["t3-prs", "dialog", url(1000), 2]);
			const view = quickView(props);
			const tree = view.draw();
			expect(find(tree, "pr-preview-text")!.src).toBe("Fixes the **thing**.");
			expect(find(tree, "pr-file-1")).not.toBeNull();
		});

		test("the quick view reads the details itself when the list had none yet", async () => {
			const view = quickView({ preview: { ...prFixture(1, 0).data.viewer.pullRequests.nodes[0], repo: "repo-0", url: url(1000), number: 1000 }, details: null });
			view.start(0);
			expect(await until(() => Boolean(find(view.draw(), "pr-preview-text")))).toBe(true);
		});

		test("in the quick view, an action's key closes it and runs the action; Enter opens the pull request", async () => {
			const vm = await keyboardVm();
			await until(() => Boolean(vm.mod.quick.get(url(1000))?.data));
			press(vm, "space");
			const { props } = host.overlays.at(-1);
			const view = quickView(props);
			viewKey(view, "d");
			expect(host.closed).toContain("quick");
			expect(ran("t3-prs.back")).toBe(true);
			expect(ran(`t3-prs.draft:${url(1000)}`)).toBe(true);
			viewKey(quickView(props), "enter");
			expect(ran(`t3-prs.open:${url(1000)}`)).toBe(true);
		});

		test("Move to Draft moves the row before gh answers, and back when gh fails", async () => {
			const vm = await keyboardVm();
			const gh = Promise.withResolvers<ExecResult>();
			host.exec = (cmd, args) => (cmd === "gh" && args[1] === "ready" ? gh.promise : answer(cmd, args));
			press(vm, "d");
			// #1000 is under Draft at once, while gh still runs.
			expect(await until(() => order(vm).indexOf("pr-repo-0-1000") > order(vm).indexOf("draft"))).toBe(true);
			gh.resolve({ code: 1, stdout: "", stderr: "no permission" });
			expect(await until(() => order(vm).indexOf("pr-repo-0-1000") < order(vm).indexOf("draft"))).toBe(true);
			expect(host.toasts.some(t => t.title === "Move to Draft failed")).toBe(true);
		});

		test("c copies the Slack text without asking GitHub", async () => {
			const vm = await keyboardVm();
			host.calls = [];
			host.exec = async () => ok("");
			press(vm, "c");
			expect(await until(() => host.toasts.some(t => t.title === "Copied for Slack"))).toBe(true);
			const text = `[\`repo-0\`] Bench pull request 0 with a title of a usual length: ${url(1000)}`;
			const copy = host.calls.find(c => c.cmd === "/bin/sh" || c.cmd === "powershell")!;
			// Windows hands the text to PowerShell as -EncodedCommand: base64 of UTF-16LE.
			const said = copy.cmd === "powershell" ? Buffer.from(copy.args.at(-1)!, "base64").toString("utf16le") : copy.args.at(-1);
			expect(said).toContain(text);
			expect(host.calls.some(c => c.cmd === "gh" || c.cmd === "zsh")).toBe(false);
		});

		test("t on a Terraform pull request that Atlantis planned asks to apply, not to merge", async () => {
			// #1000 may merge (CLEAN), and the poll shows the plan on its head commit.
			const vm = await keyboardVm(() => {}, () => (node(1000).commits.nodes[0].commit.status = { context: { state: "SUCCESS" } }));
			const started = fakeGh(args => (args[1] === "comment" ? Promise.resolve(ok("")) : undefined));
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			expect(host.overlays.at(-1).props.command.name).toStartWith("t3-prs.apply:");
			await confirm();
			expect(await until(() => started.some(a => a[1] === "comment"))).toBe(true);
			expect(started.find(a => a[1] === "comment")).toContain("atlantis apply");
			expect(merges(started)).toEqual([]);
		});

		test("f asks the PR fix agents for this pull request", async () => {
			const vm = await keyboardVm();
			host.exec = async () => ok("");
			press(vm, "f");
			expect(await until(() => host.toasts.some(t => t.title === "Fix agent asked"))).toBe(true);
			const ask = host.calls.find(c => c.cmd === "/bin/sh" || c.cmd === "sh")!;
			expect(ask.args[1]).toContain(".local/state/herdr-pr-autofix");
			expect(ask.args.at(-1)).toBe(url(1000));
		});

		// #1002 has no review decision (its repo needs no review), as prFixture makes every third one.
		test("t merges a pull request in a repo that needs no review, and says why when GitHub blocks it", async () => {
			const vm = await keyboardVm();
			press(vm, "down");
			// BLOCKED: GitHub permits no merge yet.
			press(vm, "t");
			expect(host.toasts.at(-1).body).toBe("repo-2 #1002: a required check or review is missing.");
			node(1002).mergeStateStatus = "CLEAN";
			await vm.mod.load(vm.cx());
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			expect(host.overlays.at(-1).props.command.name).toStartWith("t3-prs.merge:");
		});

		test("t opens the merge dialog at once, even while a poll waits for GitHub, with no gh call", async () => {
			const vm = await keyboardVm();
			const started = fakeGh(() => new Promise(() => {}));
			vm.mod.load(vm.cx());
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			const { props } = host.overlays.at(-1);
			expect(props.command.name).toBe(`t3-prs.merge:${node(1000).headRefOid}:${url(1000)}`);
			expect(props.detail).toStartWith(`Squash merge into main, at commit ${node(1000).headRefOid.slice(0, 7)}.`);
			// The poll's own call only.
			expect(started.filter(a => !isPoll(a))).toEqual([]);
		});

		test("t says why GitHub permits no merge, for every state that blocks one, and asks GitHub nothing", async () => {
			const cases: [string, (p: OpenPrNode) => void, string][] = [
				["draft", p => (p.isDraft = true), "it is a draft"],
				["review required", p => (p.reviewDecision = "REVIEW_REQUIRED"), "it needs an approval"],
				["changes requested", p => (p.reviewDecision = "CHANGES_REQUESTED"), "a reviewer asked for changes"],
				["conflicts", p => (p.mergeable = "CONFLICTING"), "it has conflicts with its base branch"],
				["mergeable not known yet", p => (p.mergeable = "UNKNOWN"), "GitHub is still checking whether it can merge"],
				["BLOCKED", p => (p.mergeStateStatus = "BLOCKED"), "a required check or review is missing"],
				["BEHIND", p => (p.mergeStateStatus = "BEHIND"), "its branch is behind the base branch"],
				["UNSTABLE", p => (p.mergeStateStatus = "UNSTABLE"), "a check failed"],
				["DIRTY", p => (p.mergeStateStatus = "DIRTY"), "it has conflicts with its base branch"],
				["UNKNOWN", p => (p.mergeStateStatus = "UNKNOWN"), "GitHub is still checking whether it can merge"],
				["Atlantis plan not passed", p => (p.commits.nodes[0].commit.status = { context: { state: "PENDING" } }), "its Atlantis plan has not passed"],
			];
			for (const [what, change, why] of cases) {
				resetHost("t3-prs");
				host.exec = answer;
				const vm = await keyboardVm(() => {}, () => change(node(1000)));
				const started = fakeGh(() => new Promise(() => {}));
				// The keyboard goes down to #1000 (a draft is under the Draft header).
				for (let i = 0; i < 5 && vm.mod.cursor !== url(1000); i++) press(vm, "down");
				press(vm, "t");
				expect([what, host.toasts.at(-1)?.body]).toEqual([what, `repo-0 #1000: ${why}.`]);
				// Only the quick view's details, read when the keyboard lands on a row.
				const asked = started.filter(a => !(a[3] ?? "").includes("changedFiles"));
				expect([what, host.overlays.length, asked.length]).toEqual([what, 0, 0]);
			}
		});

		test("the merge uses the first method the repo permits, and says so when it permits none", async () => {
			const vm = await keyboardVm(() => {}, () => Object.assign(node(1000).repository, { squashMergeAllowed: false, mergeCommitAllowed: false, rebaseMergeAllowed: true }));
			const started = fakeGh(args => (args[1] === "merge" ? Promise.resolve(ok("")) : undefined));
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			expect(host.overlays.at(-1).props.detail).toStartWith("Rebase merge into main");
			await confirm();
			expect(await until(() => merges(started).length > 0 && vm.mod.pending.size === 0)).toBe(true);
			expect(merges(started)[0]).toEqual(["pr", "merge", "1000", "-R", "bench-user/repo-0", "--rebase", "--match-head-commit", node(1000).headRefOid]);
			// The fake gh merged nothing: #1000 is back under Ready, and its repo now permits no method.
			node(1000).repository.rebaseMergeAllowed = false;
			await vm.mod.load(vm.cx());
			host.overlays = [];
			press(vm, "up");
			press(vm, "t");
			expect(await until(() => host.toasts.at(-1)?.body === "bench-user/repo-0 permits no merge method")).toBe(true);
			expect(host.overlays.length).toBe(0);
		});

		test("a confirmed merge moves the row under Merged at once and the keyboard to the next row; a failure moves the row back", async () => {
			const vm = await keyboardVm();
			const gh = Promise.withResolvers<ExecResult>();
			fakeGh(args => (args[1] === "merge" ? gh.promise : undefined));
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			await confirm();
			// Before gh answers: under Merged, "Merging…", and #1002 has the keyboard.
			expect(under(order(vm), "merged")[0]).toBe("merged-repo-0-1000");
			expect(under(order(vm), "ready")).toEqual(["pr-repo-2-1002"]);
			expect(find(vm.draw(), "merged-repo-0-1000")!.tooltip).toEndWith("Merging…");
			expect(vm.mod.active()).toBe(true);
			expect(vm.mod.cursor).toBe(url(1002));
			gh.resolve({ code: 1, stdout: "", stderr: "Pull request is not mergeable: the base branch policy prohibits the merge." });
			expect(await until(() => under(order(vm), "ready").includes("pr-repo-0-1000"))).toBe(true);
			expect(under(order(vm), "merged")).not.toContain("merged-repo-0-1000");
			expect(host.toasts.at(-1)).toMatchObject({ title: "Merge failed", body: "Pull request is not mergeable: the base branch policy prohibits the merge." });
		});

		test("after gh merges, the row never shows under Ready again, not even after a poll that started before gh's answer", async () => {
			const vm = await keyboardVm();
			const gh = Promise.withResolvers<ExecResult>();
			const gate = Promise.withResolvers<void>();
			let hold = false;
			fakeGh(args => {
				if (args[1] === "merge") return gh.promise;
				if (!hold || !isPoll(args)) return undefined;
				// This poll started before gh's answer: it answers with GitHub's list from then.
				hold = false;
				const then = structuredClone(open);
				return gate.promise.then(() => {
					const now = open;
					open = then;
					const r = answer("gh", args);
					open = now;
					return r;
				});
			});
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			await confirm();
			const from = vm.draws.length;
			hold = true;
			const stale = vm.mod.load(vm.cx());
			expect(await until(() => !hold)).toBe(true);
			mergeOnGitHub(1000);
			gh.resolve(ok(""));
			expect(await until(() => host.toasts.some(t => t.title === "Merged"))).toBe(true);
			gate.resolve();
			await stale;
			expect(await until(() => vm.mod.pending.size === 0)).toBe(true);
			const drawn = vm.draws.slice(from).map(d => rows(d.tree));
			expect(drawn.some(ids => ids.includes("pr-repo-0-1000"))).toBe(false);
			expect(under(order(vm), "merged").filter(id => id === "merged-repo-0-1000").length).toBe(1);
			expect(find(vm.draw(), "merged-repo-0-1000")!.tooltip).not.toEndWith("Merging…");
		});

		test("confirming twice merges once", async () => {
			const vm = await keyboardVm();
			const gh = Promise.withResolvers<ExecResult>();
			const started = fakeGh(args => (args[1] === "merge" ? gh.promise : undefined));
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			await confirm();
			await confirm();
			expect(await until(() => host.toasts.some(t => t.title === "Merge stopped"))).toBe(true);
			gh.resolve(ok(""));
			expect(await until(() => vm.mod.pending.size === 0)).toBe(true);
			expect(merges(started).length).toBe(1);
		});

		test("a push after the dialog stops the merge before gh merges anything", async () => {
			const vm = await keyboardVm();
			const started = fakeGh();
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			// GitHub has a new head commit that the list has not polled yet.
			node(1000).headRefOid = "f".repeat(40);
			await confirm();
			expect(await until(() => host.toasts.some(t => t.title === "Merge stopped"))).toBe(true);
			expect(host.toasts.find(t => t.title === "Merge stopped").body).toContain("New commits on bench-user/repo-0#1000");
			expect(merges(started)).toEqual([]);
			expect(await until(() => under(order(vm), "ready").includes("pr-repo-0-1000"))).toBe(true);
		});

		test("an Atlantis plan that starts after the poll stops the merge, and t then asks to apply", async () => {
			const vm = await keyboardVm();
			const started = fakeGh();
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			expect(host.overlays.at(-1).props.command.name).toStartWith("t3-prs.merge:");
			node(1000).commits.nodes[0].commit.status = { context: { state: "SUCCESS" } };
			await confirm();
			expect(await until(() => host.toasts.some(t => t.title === "Merge stopped"))).toBe(true);
			expect(host.toasts.find(t => t.title === "Merge stopped").body).toContain("Atlantis");
			expect(merges(started)).toEqual([]);
			expect(await until(() => vm.mod.pending.size === 0 && vm.mod.prs.find((p: { url: string }) => p.url === url(1000))?.atlantis === "planned")).toBe(true);
			host.overlays = [];
			press(vm, "up");
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			expect(host.overlays.at(-1).props.command.name).toStartWith("t3-prs.apply:");
		});

		test("t before the first poll after a start says the list is loading: the saved list may be old", async () => {
			// An earlier run saved the list.
			open = prFixture(3, 2);
			const earlier = new ModVm(Mod).init();
			await earlier.mod.load(earlier.cx());
			// This start shows the saved list while its first poll waits for GitHub.
			const started = fakeGh(() => new Promise(() => {}));
			host.focused = { pane: "p1" };
			const vm = new ModVm(Mod).init();
			vm.tasks[1]({ ...vm.cx(), sleep: async () => {} }).catch(() => {});
			vm.mod.load(vm.cx());
			await send("jump");
			press(vm, "t");
			expect(await until(() => host.toasts.length > 0)).toBe(true);
			expect(host.toasts.at(-1).body).toBe("The list is still loading; try again in a moment.");
			expect([host.overlays.length, merges(started).length]).toEqual([0, 0]);
		});
	});
}

// gh signed in to two accounts (a personal one and a work one): every account's pull requests show
// whichever one is active, and each row's gh calls run as the account that found it. The macOS
// copy, which Omarchy also runs; the Windows copy finds its accounts its own way.
describe("macOS copy with two gh accounts", () => {
	const Mod = COPIES[0].Mod;
	// Each account's answer to a poll; null: that account's read fails.
	let byAccount: Record<string, PrFixture | null>;
	function twoAccounts() {
		byAccount = { personal: prFixture(1, 1, "personal"), work: prFixture(2, 1, "work") };
		const started: { account: string; args: string[] }[] = [];
		host.exec = async (cmd, args) => {
			if (cmd === "gh" && args[0] === "auth")
				return ok({ hosts: { "github.com": [{ login: "personal", active: true }, { login: "work", active: false }] } });
			if (cmd !== "/bin/sh") return answer(cmd, args);
			// sh -c '<GH_TOKEN from gh auth token -u "$1">; exec gh "$@"' sh <account> <gh args...>
			const account = args[3], gh = args.slice(4);
			started.push({ account, args: gh });
			const f = byAccount[account];
			if (gh[0] === "api" && (gh[3] ?? "").includes("pullRequests(states: OPEN"))
				return f ? ok(f) : { code: 1, stdout: "", stderr: "IP allow list refused" };
			if (gh[0] === "pr") return ok("");
			return { code: 1, stdout: "", stderr: "not in this test" };
		};
		return started;
	}

	test("both accounts' pull requests show, and a row's gh call runs as its account", async () => {
		const started = twoAccounts();
		const vm = new ModVm(Mod).init();
		await vm.mod.load(vm.cx());
		expect(vm.mod.prs.map((p: { url: string }) => p.url).sort()).toEqual([
			"https://github.com/personal/repo-0/pull/1000",
			"https://github.com/work/repo-0/pull/1000",
			"https://github.com/work/repo-1/pull/1001",
		]);
		expect(vm.mod.merged.map((p: { url: string }) => p.url).sort()).toEqual([
			"https://github.com/personal/repo-0/pull/900",
			"https://github.com/work/repo-0/pull/900",
		]);
		expect(vm.mod.error).toBeNull();
		await vm.mod.close("https://github.com/work/repo-1/pull/1001", vm.cx());
		expect(started.filter(c => c.args[0] === "pr")).toEqual([
			{ account: "work", args: ["pr", "close", "https://github.com/work/repo-1/pull/1001"] },
		]);
	});

	test("an account whose read fails keeps its rows and says so; the other account's rows stay current", async () => {
		twoAccounts();
		const vm = new ModVm(Mod).init();
		await vm.mod.load(vm.cx());
		byAccount.work = null;
		byAccount.personal!.data.viewer.pullRequests.nodes[0].title = "A new title";
		await vm.mod.load(vm.cx(), true);
		const prs = vm.mod.prs as { url: string; title: string }[];
		expect(prs.map(p => p.url).sort()).toEqual([
			"https://github.com/personal/repo-0/pull/1000",
			"https://github.com/work/repo-0/pull/1000",
			"https://github.com/work/repo-1/pull/1001",
		]);
		expect(prs.find(p => p.url.includes("/personal/"))!.title).toBe("A new title");
		expect(vm.mod.merged.length).toBe(2);
		expect(vm.mod.error).toBe("work: IP allow list refused");
	});
});
