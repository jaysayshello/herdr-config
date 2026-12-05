// The Beads panel (herdr-app/mods/t3-beads/main.js) in lib/modvm.ts runs no bd while the sidebar
// hides it. bd is answered from memory: this case reads only which commands the panel runs.
// tests/live/beads-panel.test.ts runs the panel against the real bd. This case runs against the
// macOS and the Windows copies.
import { beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { host, loadMod, ModVm, resetHost } from "../bench/lib/modvm.ts";

const COPIES = [
	{ name: "macOS", Mod: await loadMod(path.join(import.meta.dir, "../herdr-app/mods/t3-beads")) },
	{ name: "Windows", Mod: await loadMod(path.join(import.meta.dir, "../windows/herdr-app/mods/t3-beads")) },
];
const folder = "/nowhere/plain";

beforeEach(() => {
	resetHost("t3-beads");
	// What bd says in a folder with no beads.
	host.exec = async () => ({ code: 1, stdout: JSON.stringify({ error: "no_beads_directory", message: "no beads database found" }), stderr: "" });
	host.spaces = [{ id: "sp1", active: true, tabs: [{ id: "tb1" }], folder, machine: null }];
	host.panes = [{ pane: "p1", terminal: "t1", tab: "tb1", cwd: folder }];
});

// Starts every task the mod spawned once, until ok() or 2000 turns.
const started = new WeakMap<ModVm, number>();
async function until(vm: ModVm, ok: () => boolean) {
	for (let i = 0; i < 2000 && !ok(); i++) {
		for (let n = started.get(vm) ?? 0; n < vm.tasks.length; n++, started.set(vm, n)) vm.start(n);
		await new Promise(r => setImmediate(r));
	}
	return ok();
}

for (const { name, Mod } of COPIES) {
	describe(name, () => {
		test("runs no bd while the sidebar shows the Inbox, and reads once the lists show again", async () => {
			const lists = { id: "lists", type: "column", children: [{ id: "beads", type: "block" }] };
			const stack = { id: "sidebar-lists", type: "stack", active: "inbox", children: [lists, { id: "inbox", type: "block" }] };
			host.layout = { id: "root", children: [stack] };
			const vm = new ModVm(Mod).init();
			vm.draw();
			let turns = 0;
			await until(vm, () => ++turns > 40);
			expect(host.calls.length).toBe(0);
			stack.active = "lists";
			vm.draw();
			expect(await until(vm, () => host.calls.some(c => c.cmd === "bd"))).toBe(true);
		});
	});
}
