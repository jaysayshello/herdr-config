// Regression tests for fixed bugs of the Pull requests view (herdr-app/mods/t3-prs/main.js), in
// lib/modvm.ts with gh answered from memory. tests/prs-panel.test.ts has the other cases.
import { beforeEach, expect, test } from "bun:test";
import * as path from "node:path";
import { prFixture } from "../bench/lib/fakegh.ts";
import { find, host, loadMod, ModVm, resetHost } from "../bench/lib/modvm.ts";

const Mod = await loadMod(path.join(import.meta.dir, "../herdr-app/mods/t3-prs"));

beforeEach(() => resetHost("t3-prs"));

// Fix f65983d (#35): GitHub permits no change to a PR in an archived repo, so the panel hides it.
test("PRs and merged PRs from archived repos do not show", async () => {
	const poll = prFixture(2, 2);
	Object.assign(poll.data.viewer.pullRequests.nodes[1].repository, { isArchived: true });
	Object.assign(poll.data.viewer.merged.nodes[1].repository, { isArchived: true });
	host.exec = async (cmd, args) =>
		cmd === "gh" && (args[3] ?? "").includes("pullRequests(states: OPEN")
			? { code: 0, stdout: JSON.stringify(poll), stderr: "" }
			: { code: 1, stdout: "", stderr: "not in this test" };
	const vm = new ModVm(Mod).init();
	await vm.mod.load(vm.cx());
	const tree = vm.draw();
	expect(find(tree, "pr-repo-0-1000")).not.toBeNull();
	expect(find(tree, "pr-repo-1-1001")).toBeNull();
	expect(find(tree, "merged-repo-0-900")).not.toBeNull();
	expect(find(tree, "merged-repo-1-901")).toBeNull();
});
