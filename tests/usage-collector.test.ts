// Tests of the Omarchy AI usage collector (omarchy/herdr-app/mods/t3-usage/collect-usage.mjs) and the
// status-line capture (capture-claude-quota.mjs): a port of windows/.../check-usage.ps1. Fixtures sit in
// a temporary folder; the time and the day are fixed; live quota is always skipped, and ant and claude
// are small shell stand-ins, so nothing reaches the network.
// Run: tests/run.sh tests/usage-collector.test.ts
import { assertNotReal } from "../bench/lib/guard.ts";
import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const modDir = path.resolve(import.meta.dir, "../omarchy/herdr-app/mods/t3-usage");
const collector = path.join(modDir, "collect-usage.mjs");
const capture = path.join(modDir, "capture-claude-quota.mjs");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t3-usage-check-")));
assertNotReal(root);
const fixedNow = "2026-11-10T12:00:00Z";
// A fixed "local day", so the day boundary is deterministic: records before 2026-11-09T12:30Z are yesterday.
const fixedPeriodStart = "2026-11-09T12:30:00Z";

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const epoch = (iso: string) => Date.parse(iso) / 1000;
const minus = (iso: string, minutes: number) => new Date(Date.parse(iso) - minutes * 60_000).toISOString();

function addRecord(file: string, record: unknown) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
}
function addRaw(file: string, line: string) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, `${line}\n`);
}

function env(tz = "UTC") {
	const e: Record<string, string> = { ...(process.env as Record<string, string>), TZ: tz };
	delete e.CLAUDE_CONFIG_DIR;
	delete e.CODEX_HOME;
	return e;
}

type Run = { home: string; ant?: string; claude?: string; tz?: string; now?: string; periodStart?: string | null };
type Window = { windowMinutes: number; usedPercent: number; remainingPercent: number; resetsAt: string };
type Quota = { state: string; observedAt?: string; plan?: string; windows: Window[] };
type ApiCost = { state: string; todayUsd?: number; monthUsd?: number; refreshedAt?: string };
type Provider = { state: string; quota: Quota; apiCost: ApiCost; sourceUpdatedAt: string; [field: string]: unknown };
type Doc = { schema: number; generatedAt: string; periodStart: string; periodEnd: string; claude: Provider; openai: Provider };
function collect(run: Run): Doc {
	const args = [collector, "--home", run.home, "--now", run.now ?? fixedNow, "--skip-live-quota"];
	if (run.periodStart !== null) args.push("--period-start", run.periodStart ?? fixedPeriodStart);
	if (run.ant) args.push("--ant", run.ant);
	if (run.claude) args.push("--claude", run.claude);
	const p = Bun.spawnSync(["node", ...args], { env: env(run.tz), stdout: "pipe", stderr: "pipe" });
	expect(p.exitCode).toBe(0);
	const out = p.stdout.toString();
	expect(out.endsWith("\n")).toBe(true);
	const lines = out.slice(0, -1).split("\n");
	expect(lines.length).toBe(1);
	expect(lines[0]).not.toContain("\r");
	expect(out.charCodeAt(0)).not.toBe(0xfeff);
	// The collector's output, checked field by field by the tests.
	return JSON.parse(lines[0]) as Doc;
}

function runCapture(home: string, now: string, input: string) {
	const p = Bun.spawnSync(["node", capture, "--home", home, "--now", now], { stdin: Buffer.from(input), env: env(), stdout: "pipe" });
	expect(p.exitCode).toBe(0);
	return p.stdout.toString().replace(/\n$/, "").split("\n");
}

function assertEnvelope(doc: Doc) {
	expect(Object.keys(doc).sort()).toEqual(["claude", "generatedAt", "openai", "periodEnd", "periodStart", "schema"]);
	expect(doc.schema).toBe(2);
	expect(doc.periodStart).toStartWith("2026-11-09T12:30:00");
	expect(doc.periodEnd).toStartWith("2026-11-10T12:30:00");
	for (const provider of [doc.claude, doc.openai]) {
		expect(["ok", "stale", "unavailable", "error"]).toContain(provider.quota.state);
		for (const w of provider.quota.windows) {
			expect(w.usedPercent).toBeGreaterThanOrEqual(0);
			expect(w.usedPercent).toBeLessThanOrEqual(100);
			expect(w.usedPercent + w.remainingPercent).toBe(100);
		}
	}
	expect(Number.isNaN(Date.parse(doc.generatedAt))).toBe(false);
	expect(["ok", "empty", "unavailable", "error"]).toContain(doc.claude.state);
	expect(["ok", "empty", "unavailable", "error"]).toContain(doc.openai.state);
}

function fakeProgram(dir: string, name: string, body: string) {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, name);
	fs.writeFileSync(file, `#!/bin/sh\nd=$(dirname "$0")\necho "$*" >> "$d/argv.log"\npwd >> "$d/cwd.log"\ncat >> "$d/stdin.log"\n${body}\n`);
	fs.chmodSync(file, 0o755);
	return file;
}
const lineCount = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;

// Guards the aggregation rules: dedupe by session+message, completeness/total tie-breaks with the
// earliest timestamp, today's window only, OpenAI response/ordinal/fallback identities, non-OpenAI
// threads left out, strict source roots, the stale Codex rollout quota, the status-line snapshot, and
// that no raw prompt, id or path reaches the output.
test("full fixture: Claude and OpenAI totals, models, quota, and no leaked data", () => {
	const home = path.join(root, "full-home");
	const claudeFile = path.join(home, ".claude/projects/project-a/session.jsonl");
	const openAiFile = path.join(home, ".codex/sessions/2026/11/10/rollout-fixture.jsonl");

	addRaw(claudeFile, "{malformed fixture line");
	const assistant = (timestamp: string, sessionId: string, id: string, model: string, usage: object, extra: object = {}) =>
		addRecord(claudeFile, { type: "assistant", timestamp, sessionId, message: { id, model, usage, ...extra } });
	assistant("2026-11-09T10:00:00Z", "session-secret-a", "message-secret-a", "claude-sonnet-4-5", { input_tokens: 100, output_tokens: 10 }, { content: "RAW_PROMPT_SENTINEL" });
	assistant("2026-11-09T11:00:00Z", "session-secret-a", "message-secret-a", "claude-sonnet-4-5", {
		input_tokens: 100,
		cache_creation_input_tokens: 20,
		cache_read_input_tokens: 30,
		output_tokens: 10,
	});
	assistant("2026-11-09T12:00:00Z", "session-secret-b", "message-secret-a", "claude-haiku-4-5", { input_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 3 });
	// Equal-completeness duplicate keeps the largest final usage, but its earliest timestamp.
	assistant("2026-11-09T13:00:00Z", "session-corrected", "message-corrected", "claude-opus-4-5", { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 2 });
	assistant("2026-11-10T11:00:00Z", "session-corrected", "message-corrected", "claude-opus-4-5", { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 4 });
	// Global dedupe precedes window filtering: its earliest duplicate is outside the window.
	assistant("2026-11-02T10:00:00Z", "session-window", "message-window", "claude-sonnet-4-5", { input_tokens: 1, output_tokens: 1 });
	assistant("2026-11-10T10:00:00Z", "session-window", "message-window", "claude-sonnet-4-5", {
		input_tokens: 9999,
		cache_creation_input_tokens: 9999,
		cache_read_input_tokens: 9999,
		output_tokens: 9999,
	});
	assistant("2026-11-10T11:00:00Z", "malicious-label", "not-counted", "/private/TOKEN_SENTINEL", { input_tokens: 9999, output_tokens: 9999 });

	addRaw(openAiFile, "not-json OPENAI_RAW_SENTINEL");
	addRecord(openAiFile, {
		timestamp: "2026-11-09T08:00:00Z",
		type: "event_msg",
		payload: { type: "thread_settings_applied", thread_id: "thread-secret-a", thread_settings: { model: "gpt-5-main", model_provider_id: "openai", service_tier: "default" } },
	});
	addRecord(openAiFile, { timestamp: "2026-11-09T08:01:00Z", type: "turn_context", payload: { thread_id: "thread-secret-a", turn_id: "turn-secret-a", model: "gpt-5-codex" } });
	const ids = { thread_id: "thread-secret-a", turn_id: "turn-secret-a", session_id: "openai-session-a", response_id: "response-secret-a" };
	addRecord(openAiFile, {
		timestamp: "2026-11-09T08:01:30Z",
		ordinal: 1,
		type: "token_usage_record",
		payload: { ...ids, usage: { input_tokens: 20, cached_input_tokens: 10, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 2, total_tokens: 30 } },
	});
	const responseOne = {
		timestamp: "2026-11-09T08:02:00Z",
		ordinal: 1,
		type: "token_usage_record",
		payload: {
			...ids,
			usage: { input_tokens: 100, cached_input_tokens: 80, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 120 },
			turn_token_usage: { input_tokens: 9000, cached_input_tokens: 8000, output_tokens: 9000, reasoning_output_tokens: 9000, total_tokens: 18000 },
			thread_token_usage: { input_tokens: 90000, cached_input_tokens: 80000, output_tokens: 90000, reasoning_output_tokens: 90000, total_tokens: 180000 },
		},
	};
	addRecord(openAiFile, responseOne);
	addRecord(openAiFile, responseOne);
	addRecord(openAiFile, {
		timestamp: "2026-11-10T08:00:00Z",
		type: "event_msg",
		payload: { type: "thread_settings_applied", thread_id: "thread-secret-b", thread_settings: { model: "gpt-5-mini", model_provider_id: "openai", service_tier: "flex" } },
	});
	addRecord(openAiFile, {
		timestamp: "2026-11-10T08:01:00Z",
		ordinal: 2,
		type: "token_usage_record",
		payload: {
			thread_id: "thread-secret-b",
			turn_id: "turn-secret-b",
			session_id: "openai-session-b",
			response_id: "response-secret-b",
			usage: { input_tokens: 50, cached_input_tokens: 10, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 2, total_tokens: 60 },
		},
	});
	const fallbackResponse = {
		timestamp: "2026-11-10T10:00:00Z",
		type: "token_usage_record",
		payload: {
			thread_id: "thread-secret-b",
			turn_id: "turn-secret-c",
			session_id: "openai-session-b",
			usage: { input_tokens: 10, cached_input_tokens: 3, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 1, total_tokens: 15 },
		},
	};
	addRecord(openAiFile, fallbackResponse);
	addRecord(openAiFile, fallbackResponse);
	// Ordinal identity merges corrected copies while keeping distinct equal-count responses.
	const ordinal = (timestamp: string, n: number, usage: object) =>
		addRecord(openAiFile, { timestamp, type: "token_usage_record", payload: { ordinal: n, thread_id: "thread-secret-b", turn_id: "turn-ordinal", session_id: "openai-session-b", usage } });
	ordinal("2026-11-10T10:30:00Z", 10, { input_tokens: 2, cached_input_tokens: 1, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: 3 });
	ordinal("2026-11-10T10:50:00Z", 10, { input_tokens: 5, cached_input_tokens: 2, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 1, total_tokens: 7 });
	ordinal("2026-11-10T10:20:00Z", 11, { input_tokens: 5, cached_input_tokens: 2, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 1, total_tokens: 7 });
	// Explicitly non-OpenAI settings exclude that thread's token records.
	addRecord(openAiFile, {
		timestamp: "2026-11-10T11:00:00Z",
		type: "event_msg",
		payload: { type: "thread_settings_applied", thread_id: "thread-external", thread_settings: { model: "external-model", model_provider_id: "azure", service_tier: "premium" } },
	});
	addRecord(openAiFile, {
		timestamp: "2026-11-10T11:01:00Z",
		type: "token_usage_record",
		payload: {
			thread_id: "thread-external",
			turn_id: "turn-external",
			session_id: "external-session",
			response_id: "external-response",
			usage: { input_tokens: 88888, cached_input_tokens: 77777, cache_write_input_tokens: 0, output_tokens: 88888, reasoning_output_tokens: 77777, total_tokens: 177776 },
		},
	});
	addRecord(openAiFile, {
		timestamp: "2026-11-01T10:00:00Z",
		ordinal: 4,
		type: "token_usage_record",
		payload: {
			thread_id: "old-thread",
			turn_id: "old-turn",
			session_id: "old-session",
			response_id: "old-response",
			usage: { input_tokens: 9999, cached_input_tokens: 9999, output_tokens: 9999, reasoning_output_tokens: 9999, total_tokens: 19998 },
		},
	});

	// These valid-looking records are outside both strict source roots and must be ignored.
	addRecord(path.join(home, "outside.jsonl"), {
		type: "assistant",
		timestamp: "2026-11-10T10:00:00Z",
		sessionId: "outside",
		message: { id: "outside", model: "outside", usage: { input_tokens: 77777, output_tokens: 77777 } },
	});
	addRecord(path.join(home, ".codex/archived_sessions/rollout-outside.jsonl"), {
		timestamp: "2026-11-10T10:00:00Z",
		type: "token_usage_record",
		payload: {
			thread_id: "outside",
			turn_id: "outside",
			session_id: "outside",
			response_id: "outside",
			usage: { input_tokens: 77777, cached_input_tokens: 0, output_tokens: 77777, reasoning_output_tokens: 0, total_tokens: 155554 },
		},
	});

	// Codex rollout quota snapshots: the latest one wins, windows that already reset are dropped,
	// and the result is stale, never current.
	addRecord(openAiFile, {
		timestamp: "2026-11-10T09:00:00Z",
		type: "event_msg",
		payload: { type: "token_count", rate_limits: { plan_type: "plus", primary: { used_percent: 90, window_minutes: 300, resets_at: epoch("2026-11-10T13:00:00Z") } } },
	});
	addRecord(openAiFile, {
		timestamp: "2026-11-10T11:30:00Z",
		type: "event_msg",
		payload: {
			type: "token_count",
			rate_limits: {
				plan_type: "plus",
				primary: { used_percent: 42, window_minutes: 300, resets_at: epoch("2026-11-10T14:00:00Z") },
				secondary: { used_percent: 7, window_minutes: 10080, resets_at: epoch("2026-11-10T11:45:00Z") },
			},
		},
	});

	// The status-line capture keeps only the quota projection, never the rest of the payload.
	const statusInput = JSON.stringify({
		session_id: "session-secret-status",
		transcript_path: "/private/TRANSCRIPT_SENTINEL.jsonl",
		workspace: { current_dir: "/private/WORKSPACE_SENTINEL" },
		model: { id: "claude-opus-4-5", display_name: "Opus" },
		rate_limits: {
			five_hour: { used_percentage: 23.5, resets_at: epoch("2026-11-10T15:00:00Z") },
			seven_day: { used_percentage: 41.2, resets_at: epoch("2026-11-14T00:00:00Z") },
		},
	});
	const status = runCapture(home, minus(fixedNow, 10), statusInput);
	expect(status.length).toBe(1);
	expect(status[0]).toBe("Opus · 5h 23.5% · 7d 41.2%");
	const snapshot = fs.readFileSync(path.join(home, ".config/herdr-app/data/t3-usage/claude-quota.json"), "utf8");
	for (const forbidden of ["TRANSCRIPT_SENTINEL", "WORKSPACE_SENTINEL", "session-secret-status"]) expect(snapshot).not.toContain(forbidden);

	const full = collect({ home });
	assertEnvelope(full);
	// Only today's records count: yesterday's (before the fixed period start) are left out.
	expect(Object.keys(full.claude)).toEqual([
		"state",
		"totalTokens",
		"inputTokens",
		"cacheCreationTokens",
		"cacheReadTokens",
		"outputTokens",
		"model",
		"sourceUpdatedAt",
		"apiCost",
		"quota",
	]);
	expect(full.claude.apiCost.state).toBe("unavailable");
	expect(full.claude).toMatchObject({
		state: "ok",
		inputTokens: 5,
		cacheCreationTokens: 0,
		cacheReadTokens: 0,
		outputTokens: 4,
		totalTokens: 9,
		model: "claude-opus-4-5",
	});
	expect(full.claude.sourceUpdatedAt).toStartWith("2026-11-09T13:00:00");
	expect(full.claude.quota.state).toBe("ok");
	expect(full.claude.quota.windows.length).toBe(2);
	expect(full.claude.quota.windows[0]).toEqual({ windowMinutes: 300, usedPercent: 23.5, remainingPercent: 76.5, resetsAt: "2026-11-10T15:00:00.000Z" });

	expect(Object.keys(full.openai)).toEqual([
		"state",
		"totalTokens",
		"inputTokens",
		"cachedInputTokens",
		"outputTokens",
		"reasoningOutputTokens",
		"model",
		"serviceTier",
		"sourceUpdatedAt",
		"quota",
	]);
	expect(full.openai).toMatchObject({
		state: "ok",
		inputTokens: 70,
		cachedInputTokens: 17,
		outputTokens: 19,
		reasoningOutputTokens: 5,
		// The total must not add cached input.
		totalTokens: 89,
		model: "gpt-5-mini",
		serviceTier: "flex",
	});
	expect(full.openai.sourceUpdatedAt).toStartWith("2026-11-10T10:30:00");
	expect(full.openai.quota.state).toBe("stale");
	expect(full.openai.quota.observedAt).toStartWith("2026-11-10T11:30:00");
	expect(full.openai.quota.windows.length).toBe(1);
	expect(full.openai.quota.windows[0].usedPercent).toBe(42);
	expect(full.openai.quota.plan).toBe("plus");

	const serialized = JSON.stringify(full);
	for (const forbidden of ["RAW_PROMPT_SENTINEL", "OPENAI_RAW_SENTINEL", "TOKEN_SENTINEL", "session-secret", "message-secret", "thread-secret", "turn-secret", "response-secret", root]) {
		expect(serialized).not.toContain(forbidden);
	}
});

// Guards the states without data: a readable source with no usable records is empty, a missing
// root is unavailable, and a two-hour-old status-line snapshot is stale, not current.
test("empty and missing sources, and a stale Claude snapshot", () => {
	const home = path.join(root, "empty-home");
	addRaw(path.join(home, ".claude/projects/only-malformed.jsonl"), "{broken");
	runCapture(home, minus(fixedNow, 120), `{"rate_limits":{"five_hour":{"used_percentage":60,"resets_at":${epoch("2026-11-10T13:00:00Z")}}}}`);
	const doc = collect({ home });
	assertEnvelope(doc);
	expect(Object.keys(doc.claude).sort()).toEqual(["apiCost", "quota", "state"]);
	expect(Object.keys(doc.openai).sort()).toEqual(["quota", "state"]);
	expect(doc.claude.state).toBe("empty");
	expect(doc.openai.state).toBe("unavailable");
	expect(doc.claude.quota.state).toBe("stale");
	expect(doc.openai.quota.state).toBe("unavailable");
});

function isolationHome(name: string) {
	const home = path.join(root, name);
	addRecord(path.join(home, ".claude/projects/p/valid.jsonl"), {
		type: "assistant",
		timestamp: "2026-11-10T09:00:00Z",
		sessionId: "isolation-session",
		message: { id: "isolation-message", model: "claude-sonnet-4-5", usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 } },
	});
	const openAiDir = path.join(home, ".codex/sessions/2026/11/10");
	addRecord(path.join(openAiDir, "rollout-readable.jsonl"), {
		timestamp: "2026-11-10T08:00:00Z",
		type: "token_usage_record",
		payload: {
			thread_id: "readable-thread",
			turn_id: "readable-turn",
			session_id: "readable-session",
			response_id: "readable-response",
			usage: { input_tokens: 3, cached_input_tokens: 1, cache_write_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 1, total_tokens: 5 },
		},
	});
	return { home, openAiDir };
}

// Guards per-provider isolation: one unreadable OpenAI source makes OpenAI an error even when
// another source is readable, and Claude is not affected. (Windows locks the file; Linux removes
// the read permission, which root ignores.)
test.skipIf(process.getuid?.() === 0)("one unreadable OpenAI source errors OpenAI only", () => {
	const { home, openAiDir } = isolationHome("isolation-home");
	const locked = path.join(openAiDir, "rollout-locked.jsonl");
	addRaw(locked, "{}");
	fs.chmodSync(locked, 0);
	const doc = collect({ home });
	fs.chmodSync(locked, 0o644);
	assertEnvelope(doc);
	expect(doc.claude.state).toBe("ok");
	expect(Object.keys(doc.openai).sort()).toEqual(["quota", "state"]);
	expect(doc.openai.state).toBe("error");
	expect(doc.claude.quota.state).toBe("unavailable");
});

// Guards the reparse-point rule on Linux: a linked source file or folder makes the provider an
// error, and a linked source root too.
test("linked sources are refused", () => {
	const { home, openAiDir } = isolationHome("link-home");
	const outside = path.join(root, "outside-rollout.jsonl");
	addRaw(outside, "{}");
	fs.symlinkSync(outside, path.join(openAiDir, "rollout-linked.jsonl"));
	fs.symlinkSync(path.join(root, "full-home/.claude/projects/project-a"), path.join(home, ".claude/projects/linked"));
	const doc = collect({ home });
	expect(doc.claude.state).toBe("error");
	expect(doc.openai.state).toBe("error");

	const rootHome = path.join(root, "link-root-home");
	fs.mkdirSync(path.join(rootHome, ".claude"), { recursive: true });
	fs.symlinkSync(path.join(root, "full-home/.claude/projects"), path.join(rootHome, ".claude/projects"));
	expect(collect({ home: rootHome }).claude.state).toBe("error");
});

// Guards the Claude API cost through a stand-in for ant: today and month pages (cents summed exactly,
// then dollars), the cost list call, no secret on argv, the 15-minute cache, a 401 reported as
// auth_failed, and an organization without the Admin API as org_required.
test("Claude API cost through ant: totals, cache, auth_failed, org_required", () => {
	const home = path.join(root, "ant-home");
	const antDir = path.join(root, "fake-ant");
	const data = path.join(home, ".config/herdr-app/data/t3-usage");
	fs.mkdirSync(data, { recursive: true });
	const ant = fakeProgram(
		antDir,
		"ant",
		[
			'[ -e "$d/reject" ] && { echo "API error 401 authentication_error" >&2; exit 1; }',
			'[ -e "$d/noorg" ] && { echo \'{"type":"error","error":{"type":"not_found_error","message":"Not found"}}\'; echo "GET analytics/cost: 404 Not Found" >&2; exit 1; }',
			'case "$*" in *2026-11-09T12:30:00Z*) cat "$d/today.json" ;; *) cat "$d/month.json" ;; esac',
		].join("\n"),
	);
	fs.writeFileSync(
		path.join(antDir, "today.json"),
		'{"data":[{"cost":{"currency":"USD","amount":"12345.000000"}},{"cost":{"currency":"USD","amount":"55.500000"}}],"has_more":false,"data_refreshed_at":"2026-11-10T09:00:00Z"}',
	);
	fs.writeFileSync(path.join(antDir, "month.json"), '{"data":[{"cost":{"currency":"USD","amount":"4567800.000000"}}],"has_more":false,"data_refreshed_at":"2026-11-10T08:00:00Z"}');

	const run = collect({ home, ant });
	const cost = run.claude.apiCost;
	expect(Object.keys(cost).sort()).toEqual(["monthUsd", "refreshedAt", "state", "todayUsd"]);
	expect(cost.state).toBe("ok");
	// 12400.5 cents: half a cent rounds away from zero.
	expect(cost.todayUsd).toBe(124.01);
	expect(cost.monthUsd).toBe(45678);
	// Through = the older of the two refresh times.
	expect(cost.refreshedAt).toStartWith("2026-11-10T08:00:00");
	const argv = fs.readFileSync(path.join(antDir, "argv.log"), "utf8");
	expect(argv).toContain("--format raw beta:organization:analytics:cost list --starting-at 2026-11-09T12:30:00Z");
	expect(argv).toContain("--starting-at 2026-11-01T00:00:00Z");

	// Within 15 minutes the cache answers, so ant is not called again.
	const callsBefore = lineCount(path.join(antDir, "argv.log"));
	expect(collect({ home, ant }).claude.apiCost.todayUsd).toBe(124.01);
	expect(lineCount(path.join(antDir, "argv.log"))).toBe(callsBefore);

	fs.rmSync(path.join(data, "claude-api-cost.json"));
	fs.writeFileSync(path.join(antDir, "reject"), "");
	expect(collect({ home, ant }).claude.apiCost).toEqual({ state: "auth_failed" });

	fs.rmSync(path.join(antDir, "reject"));
	fs.writeFileSync(path.join(antDir, "noorg"), "");
	expect(collect({ home, ant }).claude.apiCost).toEqual({ state: "org_required" });
});

// Guards the live Claude quota through a stand-in for the Claude Code CLI: the general windows
// (weekly, session) become quota windows, rounded to the minute; a model-scoped limit and an
// already-reset window are left out; it wins over the status-line snapshot; the quiet SDK-style
// flags, /usage on stdin, the panel's own work folder; then the 2-minute throttle, the doubling
// backoff that keeps the last good value, and the snapshot fallback with nothing good saved.
test("Claude CLI quota: windows, throttle, backoff, snapshot fallback", () => {
	const home = path.join(root, "cli-home");
	const cliDir = path.join(root, "fake-claude");
	fs.mkdirSync(path.join(home, ".claude/projects"), { recursive: true });
	const claude = fakeProgram(cliDir, "claude", 'cat "$d/stream.jsonl"');
	const report = {
		type: "result",
		usage_report: {
			rate_limits: {
				limits: [
					{ kind: "weekly_all", group: "weekly", percent: 7, resets_at: "2026-11-15T22:00:00.350266+00:00", scope: null, is_active: true },
					{ kind: "weekly_scoped", group: "weekly", percent: 55, resets_at: "2026-11-15T22:00:00+00:00", scope: { model: { display_name: "Fable" } } },
					{ kind: "session", group: "session", percent: 42.5, resets_at: "2026-11-10T14:00:00+00:00", scope: null },
					{ kind: "session", group: "session", percent: 99, resets_at: "2026-11-10T11:00:00+00:00", scope: null },
				],
			},
		},
	};
	fs.writeFileSync(path.join(cliDir, "stream.jsonl"), `{"type":"system","subtype":"init"}\r\n${JSON.stringify(report)}\r\n`);
	runCapture(home, minus(fixedNow, 5), `{"rate_limits":{"five_hour":{"used_percentage":80,"resets_at":${epoch("2026-11-10T15:00:00Z")}}}}`);

	const q = collect({ home, claude }).claude.quota;
	expect(q.state).toBe("ok");
	expect(q.observedAt).toBe("2026-11-10T12:00:00.000Z");
	expect(q.windows).toEqual([
		{ windowMinutes: 300, usedPercent: 42.5, remainingPercent: 57.5, resetsAt: "2026-11-10T14:00:00.000Z" },
		{ windowMinutes: 10080, usedPercent: 7, remainingPercent: 93, resetsAt: "2026-11-15T22:00:00.000Z" },
	]);
	const cliArgv = fs.readFileSync(path.join(cliDir, "argv.log"), "utf8");
	expect(cliArgv).toContain(
		"-p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config --setting-sources project",
	);
	expect(fs.readFileSync(path.join(cliDir, "stdin.log"), "utf8")).toBe('{"type":"user","message":{"role":"user","content":"/usage"}}\n');
	expect(fs.readFileSync(path.join(cliDir, "cwd.log"), "utf8").trim()).toBe(path.join(home, ".config/herdr-app/data/t3-usage/claude-cli"));

	// Throttle: a second run within 2 minutes serves the saved value without calling the CLI.
	const state = path.join(home, ".config/herdr-app/data/t3-usage/claude-cli-quota.json");
	const calls = lineCount(path.join(cliDir, "argv.log"));
	expect(collect({ home, claude }).claude.quota.windows[0].usedPercent).toBe(42.5);
	expect(lineCount(path.join(cliDir, "argv.log"))).toBe(calls);

	// When due but failing (rate-limited: no limits in the reply), the last good value stays and the
	// next try waits twice as long (4 minutes after one failure).
	fs.writeFileSync(path.join(cliDir, "stream.jsonl"), '{"type":"result"}');
	const saved = JSON.parse(fs.readFileSync(state, "utf8"));
	saved.nextAt = "2026-11-10T11:00:00Z";
	fs.writeFileSync(state, JSON.stringify(saved));
	expect(collect({ home, claude }).claude.quota.windows[0].usedPercent).toBe(42.5);
	const after = JSON.parse(fs.readFileSync(state, "utf8"));
	expect(after.failures).toBe(1);
	expect(after.nextAt).toStartWith("2026-11-10T12:04:00");

	// With nothing good saved, a failing CLI falls back to the status-line snapshot.
	fs.rmSync(state);
	expect(collect({ home, claude }).claude.quota.windows[0].usedPercent).toBe(80);
});

// Guards the local-day period across DST: a midnight inside a gap moves forward to the first valid
// minute, and an ambiguous midnight takes its earliest UTC instant.
test("local day period: DST gap and ambiguous midnight", () => {
	const home = path.join(root, "dst-home");
	fs.mkdirSync(home, { recursive: true });
	// Brazil, 2018-11-04: 00:00 did not exist (clocks went to 01:00, -02:00).
	const gap = collect({ home, tz: "America/Sao_Paulo", now: "2018-11-04T12:00:00Z", periodStart: null });
	expect(gap.periodStart).toBe("2018-11-04T03:00:00.000Z");
	expect(gap.periodEnd).toBe("2018-11-05T02:00:00.000Z");
	// Cuba, 2026-11-01: 00:00-00:59 happened twice (-04:00, then -05:00).
	const ambiguous = collect({ home, tz: "America/Havana", now: "2026-11-01T12:00:00Z", periodStart: null });
	expect(ambiguous.periodStart).toBe("2026-11-01T04:00:00.000Z");
	expect(ambiguous.periodEnd).toBe("2026-11-02T05:00:00.000Z");
});

// Guards the fallback document: a fixed period that does not contain the fixed time is a top-level
// failure, and the output is still one schema-2 line with both providers in error.
test("a top-level failure prints the error document", () => {
	const doc = collect({ home: path.join(root, "empty-home"), now: "2026-11-12T12:00:00Z" });
	expect(doc.schema).toBe(2);
	expect(doc.claude).toEqual({ state: "error", quota: { state: "error", windows: [] } });
	expect(doc.openai).toEqual({ state: "error", quota: { state: "error", windows: [] } });
});
