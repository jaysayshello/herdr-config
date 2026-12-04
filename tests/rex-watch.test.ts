// rex_watch (rex/orchestrator/.omp/extensions/rex-watch.ts) loads outside omp with the fake `pi` of
// bench/lib/orch.ts, and `rex` is answered from memory, so no Rex runs.
import { fakeCtx, fakePi } from "../bench/lib/orch.ts";
import { expect, test } from "bun:test";

// Dynamic, after orch.ts has put its stub of omp's module in place.
const rexWatch = (await import("../rex/orchestrator/.omp/extensions/rex-watch.ts")).default;

// One Rex session with one omp terminal that works on its task.
const SNAPSHOT = {
	sessions: [
		{
			id: "session:s1",
			name: "demo-2026-11-03",
			windows: [{ id: "window:w1", name: "main", terminals: [{ id: "block:0000aaaaaa", status: { app: "omp", state: "working" }, title: "omp" }] }],
		},
	],
};

// Fix b1d51e1 (#57): omp 19.4 exports no `theme`, so the Workers panel takes it from ctx.ui.
test("the Workers panel draws with the theme of ctx.ui", async () => {
	const pi = fakePi({ exec: async () => ({ code: 0, stdout: JSON.stringify(SNAPSHOT), stderr: "", killed: false }) });
	rexWatch(pi as never);
	const ctx = fakeCtx();
	await pi.fire("session_start", {}, ctx);
	await pi.tools.get("rex_watch").execute("id", { terminal: "aaaaaa", after_turn: 0, prompt: "Fix the login page" }, undefined, undefined, ctx);
	const working = ["Workers · 1 running", " └ ◌ aaaaaa in demo: Fix the login page · working"];
	for (let i = 0; i < 2000 && JSON.stringify(ctx.widgets.get("rex-watch")) !== JSON.stringify(working); i++) await new Promise(r => setImmediate(r));
	expect(ctx.widgets.get("rex-watch")).toEqual(working);
	// The session end stops the watch with no report.
	await pi.fire("session_shutdown");
	for (let i = 0; i < 100; i++) await new Promise(r => setImmediate(r));
	expect(pi.sent).toEqual([]);
});
