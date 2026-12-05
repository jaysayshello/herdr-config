// Ctrl+w/s (tmux-keys nav-up/nav-down) go through the spaces in the order the sidebar
// (t3-spaces) lists them, not the order Herdr made them in: a space made after the spaces of a
// sidebar section shows above that section, and the keys must not pass over it. In lib/modvm.ts,
// against the macOS and the Windows copies of the mods.
import { beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { command, host, loadMod, ModVm, nextIdle, resetHost } from "../bench/lib/modvm.ts";

const copy = async (name: string, dir: string) => ({
	name,
	Spaces: await loadMod(path.join(dir, "t3-spaces")),
	Keys: await loadMod(path.join(dir, "tmux-keys")),
	Prs: await loadMod(path.join(dir, "t3-prs")),
});
const COPIES = [await copy("macOS", path.join(import.meta.dir, "../herdr-app/mods")), await copy("Windows", path.join(import.meta.dir, "../windows/herdr-app/mods"))];

for (const { name: copyName, Spaces, Keys, Prs } of COPIES) {
	describe(copyName, () => {
		// Herdr's order: the two Operational spaces were made before the two newest spaces.
		const names = ["orchestrator", "api", "dns", "alerts", "fresh-one", "fresh-two"];
		const sidebarOrder = ["orchestrator", "api", "fresh-one", "fresh-two", "dns", "alerts"];
		const id = (name: string) => `id-${name}`;

		function makeSpaces(active: string) {
			host.spaces = names.map(name => ({ id: id(name), name, active: name === active, folder: `/tmp/${name}`, tabs: [] }));
		}

		// The sidebar draws once and shares its order as "space.order"; returns that order.
		function drawSidebar() {
			resetHost("t3-spaces");
			makeSpaces("api");
			host.shared["space.sidebar"] = { pinned: [], sections: { Operational: ["dns", "alerts"] } };
			new ModVm(Spaces).init().draw();
			return host.shared["space.order"];
		}

		// tmux-keys with `order` shared and its command loop running (the last task its init spawned).
		// The layout has no Pull requests list, so the keys move between spaces only.
		function startKeys(order: unknown) {
			resetHost("tmux-keys");
			const vm = new ModVm(Keys).init();
			vm.start(vm.tasks.length - 1);
			host.shared["space.order"] = order;
			host.layout = { id: "root", children: [] };
		}
		async function press(c: string, active: string) {
			makeSpaces(active);
			const idle = nextIdle();
			command(c);
			await idle;
			return host.runs.at(-1);
		}
		const selects = (name: string) => ({ name: "space.select", args: { id: id(name) } });

		beforeEach(() => resetHost());

		test("the sidebar shares its rows in the order it draws them", () => {
			expect(drawSidebar()).toMatchObject({ rows: sidebarOrder.map(id) });
		});

		test("Ctrl+s and Ctrl+w step through the spaces as the sidebar lists them", async () => {
			startKeys(drawSidebar());
			expect(await press("nav-down", "api")).toEqual(selects("fresh-one"));
			expect(await press("nav-down", "fresh-two")).toEqual(selects("dns"));
			expect(await press("nav-up", "dns")).toEqual(selects("fresh-two"));
			// Round at the ends: the sidebar's last row is the Operational section's last.
			expect(await press("nav-down", "alerts")).toEqual(selects("orchestrator"));
		});

		test("a space made after the sidebar last drew comes last; one it does not show is passed over", async () => {
			// fresh-one is known but not drawn (in a folded group); fresh-two is newer than the draw.
			startKeys({ rows: [id("orchestrator"), id("api"), id("alerts")], known: names.slice(0, 5).map(id) });
			expect(await press("space-next", "api")).toEqual(selects("alerts"));
			expect(await press("space-next", "alerts")).toEqual(selects("fresh-two"));
		});

		test("the Pull requests list takes the keys after the sidebar's last space, not Herdr's last", () => {
			const order = drawSidebar();
			resetHost("t3-prs");
			host.shared["space.order"] = order;
			const vm = new ModVm(Prs).init();
			vm.mod.prs = [{ url: "https://github.com/o/r/pull/1", draft: false }];
			// Herdr's last space shows above the Operational section: the keys go to the next space.
			makeSpaces("fresh-two");
			vm.mod.down();
			expect(host.runs.at(-1)).toEqual({ name: "tmux-keys.space-next", args: undefined });
			expect(vm.mod.cursor).toBe(null);
			makeSpaces("alerts");
			vm.mod.down();
			expect(vm.mod.cursor).toBe("https://github.com/o/r/pull/1");
		});
	});
}
