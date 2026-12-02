// Tests of the remote workers (orchestrator/.omp/extensions/herdr-remote.ts). The extension runs
// outside omp with the fake `pi` of bench/lib/orch.ts, and its sandbox CLI is a fake: it logs each
// call, and `agent exec` runs the command locally with HOME in a temporary folder and a fake
// `claude`, so no sandbox is made and no model is called. Run: tests/run.sh tests/remote.test.ts
import { assertNotReal } from "../bench/lib/guard.ts";
import { fakeCtx, fakePi, type FakePi } from "../bench/lib/orch.ts";
import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "herdr-remote-")));
const config = path.join(root, "config.json");
const cli = path.join(root, "fake-cli");
const log = path.join(root, "calls.jsonl");
const mode = path.join(root, "mode.json");
const release = path.join(root, "release");
const home = path.join(root, "home");
const bin = path.join(root, "bin");
process.env.HERDR_REMOTE_CONFIG = config;
assertNotReal(config);
// Dynamic, because CONFIG reads HERDR_REMOTE_CONFIG when the module loads.
const remote = await import("../orchestrator/.omp/extensions/herdr-remote.ts");

// The fake CLI. mode.json: run and exec are { code, out } answers; exec "local" runs the command
// after `--`; holdRun waits for the release file before run answers.
fs.writeFileSync(
	cli,
	`#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
const stdin = fs.fstatSync(0);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, devNull: stdin.rdev === fs.statSync("/dev/null").rdev }) + "\\n");
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(mode)}, "utf8"));
const answer = a => { process.stdout.write(a.out ?? ""); process.exit(a.code ?? 0); };
if (argv[1] === "run") {
	if (mode.holdRun) while (!fs.existsSync(${JSON.stringify(release)}) && fs.existsSync(${JSON.stringify(mode)})) Bun.sleepSync(50);
	answer(mode.run ?? {});
}
if (argv[1] === "exec") {
	if (mode.exec !== "local") answer(mode.exec ?? {});
	const cmd = argv.slice(argv.indexOf("--") + 1);
	const env = { ...process.env, HOME: ${JSON.stringify(home)}, PATH: ${JSON.stringify(bin)} + ":" + process.env.PATH };
	const p = Bun.spawnSync(cmd, { env, stdout: "pipe", stderr: "pipe" });
	process.stdout.write(p.stdout); process.stderr.write(p.stderr); process.exit(p.exitCode);
}
answer(mode.delete ?? {});
`,
	{ mode: 0o755 },
);
// The fake claude prints its folder, then each argument on its own line.
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, "claude"), '#!/bin/sh\npwd\nfor a in "$@"; do printf "%s\\n" "$a"; done\n', { mode: 0o755 });
fs.mkdirSync(path.join(home, "workspaces/demo"), { recursive: true });

interface Call {
	argv: string[];
	devNull: boolean;
}
const calls = (): Call[] =>
	fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
const subs = () => calls().map(c => c.argv[1]);
const reports = (pi: FakePi) => pi.sent.filter(s => s.message.customType === "herdr-report").map(s => s.message.content ?? "");

async function until(ok: () => boolean, ms = 20_000) {
	const end = Date.now() + ms;
	while (!ok()) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(20);
	}
}

function load(cfg: object | undefined, m: object) {
	if (cfg) fs.writeFileSync(config, JSON.stringify(cfg));
	fs.writeFileSync(mode, JSON.stringify(m));
	const pi = fakePi();
	remote.default(pi as never);
	return pi;
}

const call = (pi: FakePi, ctx: object, params: object) =>
	pi.tools.get("herdr_remote").execute("id", params, undefined, undefined, ctx) as Promise<{ details: { sandbox: string } }>;

beforeEach(() => {
	for (const f of [config, log, release]) fs.rmSync(f, { force: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("without the config file there is no herdr_remote tool", () => {
	expect(load(undefined, {}).tools.has("herdr_remote")).toBe(false);
});

test("a task runs with claude -p in its first repository, reports the answer, and its sandbox is deleted", async () => {
	const pi = load({ cli, expiry: "2h" }, { exec: "local" });
	const ctx = fakeCtx();
	const task = `Fix the "login" bug; see https://example.com/issue/1 and $HOME`;
	const { details } = await call(pi, ctx, { task, watch: "Fix the login bug!", repositories: ["demo@fix", "owner/other"] });
	expect(details.sandbox).toMatch(/^herdr-fix-the-login-[0-9a-f]{4}$/);
	expect(ctx.widgets.get("herdr-remote")).toBeDefined();
	await until(() => reports(pi).length === 1);

	const [run, exec, del] = calls();
	expect(subs()).toEqual(["run", "exec", "delete"]);
	expect(run.argv).toEqual(["agent", "run", details.sandbox, "--no-browser", "--plain", "--environment", "default", "--expiry", "2h", "--repository", "demo@fix", "--repository", "owner/other"]);
	expect(exec.argv.slice(0, 5)).toEqual(["agent", "exec", details.sandbox, "--plain", "--"]);
	expect(del.argv).toEqual(["agent", "delete", details.sandbox, "-y", "--plain"]);
	expect(calls().every(c => c.devNull)).toBe(true);

	const report = reports(pi)[0];
	expect(report).toStartWith(`<herdr-report sandbox="${details.sandbox}">\nprompt: Fix the login bug!\nspace: remote\nsandbox: ${details.sandbox}\nstate: done\n`);
	// The task reaches claude as one argument, unchanged, in the clone of the first repository.
	expect(report).toContain(`${home}/workspaces/demo\n-p\n--dangerously-skip-permissions\n${task}\n</herdr-report>`);
	expect(report).toContain("links: https://example.com/issue/1\n");
	expect(report).not.toContain("note:");
	expect(report).not.toContain("open:");
	expect(ctx.widgets.get("herdr-remote")).toBeUndefined();
});

test("a sandbox that does not start gives an error report, and no task runs", async () => {
	const pi = load({ cli }, { run: { code: 1, out: "Creating sandbox\nerror: You have reached the limit of 20 agent sandboxes.\n" } });
	await call(pi, fakeCtx(), { task: "t", watch: "w" });
	await until(() => reports(pi).length === 1);
	expect(subs()).toEqual(["run", "delete"]);
	expect(calls()[0].argv).toContain("--no-repository");
	expect(calls()[0].argv).toContain("4h");
	const report = reports(pi)[0];
	expect(report).toContain("state: error\nnote: the sandbox did not start: Creating sandbox / error: You have reached the limit of 20 agent sandboxes.\n");
	expect(report).toContain("answer (claude -p output):\n(none)");
});

test("a failed task reports its exit code, and its sandbox is deleted", async () => {
	const pi = load({ cli }, { exec: { code: 3, out: "half done\n" } });
	await call(pi, fakeCtx(), { task: "t", watch: "w" });
	await until(() => reports(pi).length === 1);
	expect(subs()).toEqual(["run", "exec", "delete"]);
	expect(reports(pi)[0]).toContain("state: error\nnote: the task exited with code 3: half done\n");
});

test("keep: true keeps the sandbox and the report has the command that opens it", async () => {
	const pi = load({ cli, expiry: "1h" }, { exec: { out: "ok" } });
	const { details } = await call(pi, fakeCtx(), { task: "t", watch: "w", keep: true });
	await until(() => reports(pi).length === 1);
	expect(subs()).toEqual(["run", "exec"]);
	expect(reports(pi)[0]).toContain(`state: done\nnote: the sandbox is kept until its expiry (1h); delete it when you are done\nopen: ${cli} agent open ${details.sandbox}\n`);
});

test("a call over max_running throws and starts no sandbox", async () => {
	const pi = load({ cli, max_running: 1 }, { holdRun: true, exec: { out: "ok" } });
	const ctx = fakeCtx();
	await call(pi, ctx, { task: "t", watch: "first" });
	await until(() => subs().length === 1);
	await expect(call(pi, ctx, { task: "t", watch: "second" })).rejects.toThrow("1 remote workers run already");
	fs.writeFileSync(release, "");
	await until(() => reports(pi).length === 1);
	expect(subs()).toEqual(["run", "exec", "delete"]);
	await call(pi, ctx, { task: "t", watch: "third" });
	await until(() => reports(pi).length === 2);
});

test("a stopped session deletes the sandbox and sends no report", async () => {
	const pi = load({ cli }, { holdRun: true });
	const ctx = fakeCtx();
	await call(pi, ctx, { task: "t", watch: "w" });
	await until(() => subs().length === 1);
	await pi.fire("session_shutdown");
	// The job leaves the widget just before it would send its report.
	await until(() => ctx.widgets.get("herdr-remote") === undefined);
	expect(subs()).toEqual(["run", "delete"]);
	expect(reports(pi)).toEqual([]);
});
