// Runs claude/hooks/herdr-claude.sh with fake hook input. HOME is a temp dir,
// `hc` is a fake, and HERDR_CLAUDE_HOOK_TTY points the OSC report at a file.
// Each test has its own folders, so the tests run at the same time: each hook run starts
// several programs, and that time is the most of this file.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../claude/hooks/herdr-claude.sh");
const TRANSCRIPT = "/tmp/fake-claude-project/0d9a1c2e-1111-4222-8333-444455556666.jsonl";
const top = mkdtempSync(join(tmpdir(), "herdr-claude-hook-"));
afterAll(() => rmSync(top, { recursive: true, force: true }));

// A test's own root, HOME, bin (with the fake hc), tty file and breadcrumb.
interface Fixture {
	root: string;
	home: string;
	bin: string;
	tty: string;
	crumb: string;
}
let made = 0;
function fixture(): Fixture {
	const root = join(top, String(made++));
	const f = { root, home: join(root, "home"), bin: join(root, "bin"), tty: join(root, "tty"), crumb: join(root, "home/.local/state/claude-herdr-resume/tTEST") };
	mkdirSync(f.home, { recursive: true });
	mkdirSync(f.bin, { recursive: true });
	writeFileSync(join(f.bin, "hc"), '#!/bin/sh\necho \'{"created_ms":123}\'\n');
	chmodSync(join(f.bin, "hc"), 0o755);
	return f;
}

async function run(f: Fixture, input: object, opts: { terminal?: string; tty?: boolean; argv?: string[]; ancestors?: string } = {}) {
	const env: Record<string, string> = {
		HOME: f.home,
		PATH: `${f.bin}:${process.env.PATH}`,
		HC_TERMINAL_ID: opts.terminal ?? "tTEST",
	};
	if (opts.tty !== false) env.HERDR_CLAUDE_HOOK_TTY = f.tty;
	if (opts.ancestors !== undefined) env.HERDR_CLAUDE_HOOK_ANCESTORS = opts.ancestors;
	const proc = Bun.spawn(opts.argv ?? ["sh", SCRIPT], {
		env,
		stdin: new Blob([JSON.stringify(input)]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
	expect(stdout).toBe("");
	expect(code).toBe(0);
}

const osc = (state: string) => `\x1b]7501;state=${state}:app=claude-code\x07`;
const ttyText = (f: Fixture) => (existsSync(f.tty) ? readFileSync(f.tty, "utf8") : "");
const base = { session_id: "0d9a1c2e-1111-4222-8333-444455556666", transcript_path: TRANSCRIPT, cwd: "/tmp" };

for (const [event, state] of [
	["SessionStart", "idle"],
	["UserPromptSubmit", "working"],
	["PreToolUse", "working"],
	["PostToolUse", "working"],
	["PermissionRequest", "blocked"],
	["Stop", "done"],
	["StopFailure", "error"],
] as const) {
	test.concurrent(`${event} reports ${state}`, async () => {
		const f = fixture();
		await run(f, { ...base, hook_event_name: event });
		expect(ttyText(f)).toBe(osc(state));
	});
}

test.concurrent("Notification idle_prompt writes nothing", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "Notification", notification_type: "idle_prompt", message: "Claude is waiting for your input" });
	expect(ttyText(f)).toBe("");
	expect(existsSync(f.crumb)).toBe(false);
});

test.concurrent("SessionStart writes the breadcrumb", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "SessionStart", source: "startup" });
	expect(readFileSync(f.crumb, "utf8")).toBe(`123\n${TRANSCRIPT}\n`);
});

test.concurrent("SessionStart after a compaction writes the breadcrumb and no state", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "SessionStart", source: "compact" });
	expect(readFileSync(f.crumb, "utf8")).toBe(`123\n${TRANSCRIPT}\n`);
	expect(ttyText(f)).toBe("");
});

test.concurrent("PreCompact reports working", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "PreCompact", trigger: "auto" });
	expect(ttyText(f)).toBe(osc("working"));
});

test.concurrent("SessionEnd prompt_input_exit appends quit", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "SessionStart" });
	await run(f, { ...base, hook_event_name: "SessionEnd", reason: "prompt_input_exit" });
	expect(readFileSync(f.crumb, "utf8")).toBe(`123\n${TRANSCRIPT}\nquit\n`);
	expect(ttyText(f)).toBe(osc("idle"));
});

test.concurrent("SessionEnd by a signal writes no quit", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "SessionStart" });
	await run(f, { ...base, hook_event_name: "SessionEnd", reason: "other" });
	expect(readFileSync(f.crumb, "utf8")).toBe(`123\n${TRANSCRIPT}\n`);
});

test.concurrent("SessionEnd of another session leaves the breadcrumb alone", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "SessionStart" });
	await run(f, { ...base, transcript_path: "/tmp/fake-claude-project/other.jsonl", hook_event_name: "SessionEnd", reason: "logout" });
	expect(readFileSync(f.crumb, "utf8")).toBe(`123\n${TRANSCRIPT}\n`);
});

test.concurrent("no HC_TERMINAL_ID writes nothing", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "SessionStart" }, { terminal: "" });
	expect(ttyText(f)).toBe("");
	expect(existsSync(join(f.home, ".local"))).toBe(false);
});

test.concurrent("parent that is not claude writes nothing", async () => {
	const f = fixture();
	// Seven sh layers keep the 6-level walk from reaching a real claude above the test runner.
	const wrap = join(f.root, "wrap.sh");
	writeFileSync(wrap, '#!/bin/sh\n"$@"\nexit $?\n');
	chmodSync(wrap, 0o755);
	const argv = [...Array(7).fill(wrap), "sh", SCRIPT];
	await run(f, { ...base, hook_event_name: "SessionStart" }, { tty: false, argv });
	expect(ttyText(f)).toBe("");
	expect(existsSync(join(f.home, ".local"))).toBe(false);
});

test.concurrent("report uses app=claude-code", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "Stop" });
	expect(ttyText(f)).toBe("\x1b]7501;state=done:app=claude-code\x07");
});

for (const outer of ["claude", "/usr/local/bin/omp"]) {
	test.concurrent(`claude nested in ${outer} writes nothing`, async () => {
		const f = fixture();
		await run(f, { ...base, hook_event_name: "SessionStart" }, { ancestors: `zsh login ${outer} zsh` });
		expect(ttyText(f)).toBe("");
		expect(existsSync(f.crumb)).toBe(false);
	});
}

test.concurrent("claude under a plain shell still reports", async () => {
	const f = fixture();
	await run(f, { ...base, hook_event_name: "SessionStart" }, { ancestors: "zsh login" });
	expect(ttyText(f)).toBe(osc("idle"));
	expect(readFileSync(f.crumb, "utf8")).toBe(`123\n${TRANSCRIPT}\n`);
});
