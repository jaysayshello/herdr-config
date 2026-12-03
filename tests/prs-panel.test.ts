// The Pull requests view (herdr-app/mods/t3-prs/main.js) keeps its list current: in lib/modvm.ts,
// with gh answered from memory. A cx works as Herdr's does: a click's cx is dead once the click
// returns, and the poll loop's cx lasts.
import { beforeEach, expect, test } from "bun:test";
import * as path from "node:path";
import { prFixture } from "../bench/lib/fakegh.ts";
import { command, type Cx, find, host, loadMod, ModVm, nextIdle, resetHost } from "../bench/lib/modvm.ts";

const modDir = path.join(import.meta.dir, "../herdr-app/mods/t3-prs");
const Mod = await loadMod(modDir);

// The open pull requests that the next poll returns. Follow-up reads (comments, code owners) fail,
// which the view takes in its stride.
let open = prFixture(2, 0);
let polls = 0;

beforeEach(() => {
	resetHost("t3-prs");
	open = prFixture(2, 0);
	polls = 0;
	host.exec = async (cmd, args) => {
		if (cmd === "gh" && args[0] === "api" && (args[3] ?? "").includes("pullRequests(states: OPEN")) {
			polls++;
			return { code: 0, stdout: JSON.stringify(open), stderr: "" };
		}
		return { code: 1, stdout: "", stderr: "not in this test" };
	};
});

// Lets the mod's promises run, until ok() or 2000 turns.
async function until(ok: () => boolean) {
	for (let i = 0; i < 2000 && !ok(); i++) await new Promise(r => setImmediate(r));
	return ok();
}
const shows = (vm: ModVm, id: string) => vm.draws.some(d => find(d.tree, id));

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

// The keyboard in the list. prFixture(3, 2): Ready holds #1000 and #1002, Draft holds #1001, and
// Merged holds #900 and #901. The command loop (the second task) runs; the poll loop does not.
const url = (n: number) => `https://github.com/bench-user/repo-${(n - 1000) % 5}/pull/${n}`;
const send = async (c: string) => {
	const idle = nextIdle();
	command(c);
	await idle;
};
const press = (vm: ModVm, k: string) => find(vm.draw(), "t3-prs-root")!.handlers.on_key_down({ keystroke: k }, vm.cx());
const ran = (name: string) => host.runs.some(r => r.name === name);

async function keyboardVm() {
	open = prFixture(3, 2);
	host.focused = { pane: "p1" };
	const vm = new ModVm(Mod).init();
	vm.start(1);
	await vm.mod.load(vm.cx());
	await send("jump");
	return vm;
}

test("the keys walk the rows and the group headers in the order they show", async () => {
	const vm = await keyboardVm();
	// From #1000: #1002, the Draft header, then #1001.
	for (const k of ["down", "down", "down"]) press(vm, k);
	press(vm, "d");
	expect(ran(`t3-prs.ready:${url(1001)}`)).toBe(true);
	press(vm, "up");
	press(vm, "up");
	press(vm, "d");
	expect(ran(`t3-prs.draft:${url(1002)}`)).toBe(true);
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
	host.exec = async (cmd, args) => {
		if (cmd === "gh" && args[0] === "pr" && args[1] === "close") return { code: 0, stdout: "", stderr: "" };
		if (cmd === "gh" && (args[3] ?? "").includes("pullRequests(states: OPEN")) return { code: 0, stdout: JSON.stringify(open), stderr: "" };
		return { code: 1, stdout: "", stderr: "not in this test" };
	};
	press(vm, "x");
	expect(host.overlays.at(-1).props.command.name).toBe(`t3-prs.close:${url(1000)}`);
	// The dialog has the keyboard until it confirms; then #1000 is gone from the next poll.
	host.focus = "dialog";
	open = prFixture(3, 2);
	open.data.viewer.pullRequests.nodes.shift();
	await send(`close:${url(1000)}`);
	press(vm, "d");
	expect(ran(`t3-prs.draft:${url(1002)}`)).toBe(true);
});

test("Esc gives the keyboard back to the pane, and the keys then do nothing", async () => {
	const vm = await keyboardVm();
	press(vm, "escape");
	expect(host.runs.some(r => r.name === "pane.focus" && (r.args as any)?.pane === "p1")).toBe(true);
	press(vm, "x");
	expect(host.overlays.length).toBe(0);
});
