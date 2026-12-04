// The Pull requests view (herdr-app/mods/t3-prs/main.js, and its Windows copy in
// windows/herdr-app/mods/t3-prs) keeps its list current: in lib/modvm.ts, with gh answered from
// memory. A cx works as Herdr's does: a click's cx is dead once the click returns, and the poll
// loop's cx lasts. Each test runs against both copies.
import { beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { prFixture } from "../bench/lib/fakegh.ts";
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
// The rows of the list, by id, in the order they show.
const order = (vm: ModVm) => find(vm.draw(), "prs-list")!.items.map(el => nodeOf(el)!.key);
// The head commit's status contexts, as the Atlantis check reads them.
const contexts = (nodes: unknown[]) => ok({ data: { repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] } } } } });

for (const { name, Mod } of COPIES) {
	describe(name, () => {
		// The command loop's cx.sleep (Ctrl+a's wait for Herdr's focus change) runs `wait` and resolves at once.
		async function keyboardVm(wait: () => unknown = () => {}) {
			open = prFixture(3, 2);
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
			const vm = await keyboardVm();
			host.exec = async (cmd, args) => {
				if (cmd === "gh" && (args[3] ?? "").includes("contexts(first")) return contexts([{ context: "atlantis/plan", state: "SUCCESS" }, {}]);
				if (cmd === "gh" && args[1] === "comment") return ok("");
				return answer(cmd, args);
			};
			// #1000 may merge (CLEAN): the check at merge time still finds the plan.
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			const name = host.overlays.at(-1).props.command.name as string;
			expect(name.startsWith("t3-prs.apply:")).toBe(true);
			await send(name.slice("t3-prs.".length));
			expect(await until(() => host.calls.some(c => c.args[1] === "comment"))).toBe(true);
			expect(host.calls.find(c => c.args[1] === "comment")!.args).toContain("atlantis apply");
			expect(host.calls.some(c => c.args[1] === "merge")).toBe(false);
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
			host.exec = async (cmd, args) => {
				if (cmd === "gh" && (args[3] ?? "").includes("contexts(first")) return contexts([]);
				if (cmd === "gh" && args[0] === "repo") return ok({ squashMergeAllowed: true });
				return answer(cmd, args);
			};
			press(vm, "down");
			// BLOCKED: GitHub permits no merge yet.
			press(vm, "t");
			expect(host.toasts.at(-1).body).toBe("repo-2 #1002: a required check or review is missing.");
			open.data.viewer.pullRequests.nodes[2].mergeStateStatus = "CLEAN";
			await vm.mod.load(vm.cx());
			press(vm, "t");
			expect(await until(() => host.overlays.length > 0)).toBe(true);
			expect(host.overlays.at(-1).props.command.name).toStartWith("t3-prs.merge:");
		});
	});
}
