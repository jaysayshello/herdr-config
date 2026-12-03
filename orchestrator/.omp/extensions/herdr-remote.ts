// herdr_remote: runs one task in a remote agent sandbox and sends a <herdr-report> when it ends, so
// the orchestrator stays free, as with a local worker. The sandbox CLI is a work tool with the
// `agent run`, `agent exec`, `agent open` and `agent delete` commands. Its path lives in CONFIG,
// outside this public repo; without CONFIG the tool is not registered.
// Each task gets its own sandbox: `agent run` makes it, clones the repositories and sets up Claude
// Code, then `agent exec` runs `claude -p` with the task in the first repository, and its output is
// the answer. The sandbox is deleted after the report, unless the task keeps it for the user to
// open. The expiry is the safety net: a sandbox that outlives a closed orchestrator stops by itself.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { ANSWER_MAX, links } from "./herdr-watch.ts";

// { "cli": "<path of the sandbox CLI>", "expiry": "4h", "max_running": 3 }. Tests set the env var.
export const CONFIG = process.env.HERDR_REMOTE_CONFIG ?? path.join(os.homedir(), ".config/herdr-remote/config.json");
const SPACE = "remote";
const WIDGET = "herdr-remote";
// A start with no repository took about 1 minute in a test; a big clone takes longer.
const RUN_MS = 20 * 60_000;
// The same cap as a local watch.
const TASK_MS = 4 * 3_600_000;
const DELETE_MS = 2 * 60_000;
// $1 is the first repository's folder (empty for none), $2 the task. `agent run` clones each
// repository to ~/workspaces/<name>. The sandbox is the permission boundary, as for the Claude
// Code that `agent run` starts there.
const SCRIPT = 'cd "$HOME/workspaces/$1" 2>/dev/null || cd "$HOME/workspaces" 2>/dev/null || cd; exec claude -p --dangerously-skip-permissions "$2"';

export interface Config {
	cli: string;
	expiry: string;
	maxRunning: number;
}

export function loadConfig(): Config | undefined {
	let raw: { cli?: unknown; expiry?: unknown; max_running?: unknown };
	try {
		raw = JSON.parse(fs.readFileSync(CONFIG, "utf8"));
	} catch {
		return undefined;
	}
	if (typeof raw.cli !== "string" || !raw.cli) return undefined;
	return {
		cli: raw.cli,
		expiry: typeof raw.expiry === "string" && raw.expiry ? raw.expiry : "4h",
		maxRunning: typeof raw.max_running === "number" && raw.max_running > 0 ? raw.max_running : 3,
	};
}

// herdr-<first words of the summary>-<4 hex>: unique, and readable in the CLI's sandbox list.
export function sandboxName(summary: string): string {
	const words = summary.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 3);
	const slug = words.join("-").slice(0, 24).replace(/-+$/, "") || "task";
	return `herdr-${slug}-${Math.random().toString(16).slice(2, 6).padEnd(4, "0")}`;
}

// owner/repo@branch, repo@branch or repo: the folder name of its clone.
export const repoDir = (repository: string) => repository.split("@")[0].split("/").pop() ?? "";

type Phase = "starting" | "working";
interface Job {
	name: string;
	prompt: string;
	phase: Phase;
	stop: AbortController;
}
interface Params {
	task: string;
	watch: string;
	repositories?: string[];
	keep?: boolean;
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// The last lines of a failed command, where the CLI puts its error.
function tail(r: { stdout: string; stderr: string; code: number }): string {
	const lines = `${r.stdout}\n${r.stderr}`.split("\n").map(l => l.trim()).filter(Boolean);
	return lines.slice(-5).join(" / ") || `code ${r.code}`;
}

export default function herdrRemote(pi: ExtensionAPI) {
	const config = loadConfig();
	if (!config) return;
	const jobs = new Map<string, Job>();
	let ui: ExtensionContext["ui"] | undefined;

	// stdin is /dev/null, so the CLI never stops at a prompt (it asks only on a terminal).
	async function cli(args: string[], ms: number, signal?: AbortSignal) {
		const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
		return pi.exec("/bin/sh", ["-c", 'exec "$0" "$@" < /dev/null', config!.cli, ...args], { signal: stop });
	}

	function draw() {
		if (!ui) return;
		if (jobs.size === 0) {
			ui.setWidget(WIDGET, undefined);
			return;
		}
		// omp 19.4 no longer exports `theme`; the UI's getter follows theme switches.
		const theme = ui.theme;
		const rows = [...jobs.values()].map(j => ` └ ${theme.fg("accent", "◌")} ${theme.fg("accent", `${SPACE}: ${j.prompt}`)}${theme.fg("dim", ` · ${j.phase}`)}`);
		ui.setWidget(WIDGET, [`${theme.bold(theme.fg("accent", "Remote workers"))}${theme.fg("dim", ` · ${jobs.size} running`)}`, ...rows], {
			placement: "aboveEditor",
		});
	}

	function send(job: Job, state: string, lines: string[]) {
		const body = [`prompt: ${job.prompt}`, `space: ${SPACE}`, `sandbox: ${job.name}`, `state: ${state}`, ...lines].join("\n");
		pi.sendMessage(
			{ customType: "herdr-report", content: `<herdr-report sandbox="${job.name}">\n${body}\n</herdr-report>`, display: false, attribution: "agent" },
			{ deliverAs: "aside", triggerTurn: true },
		);
	}

	async function run(job: Job, p: Params) {
		const { signal } = job.stop;
		const repos = p.repositories ?? [];
		const notes: string[] = [];
		let state = "error";
		let answer = "";
		let started = false;
		try {
			const r = await cli(
				[
					"agent", "run", job.name, "--no-browser", "--plain", "--environment", "default", "--expiry", config!.expiry,
					...(repos.length ? repos.flatMap(x => ["--repository", x]) : ["--no-repository"]),
				],
				RUN_MS,
				signal,
			);
			if (signal.aborted) return;
			if (r.killed || r.code !== 0) {
				notes.push(r.killed ? "the sandbox did not start within 20 minutes" : `the sandbox did not start: ${tail(r)}`);
				return;
			}
			started = true;
			job.phase = "working";
			draw();
			const dir = repos.length ? repoDir(repos[0]) : "";
			const e = await cli(["agent", "exec", job.name, "--plain", "--", "sh", "-c", SCRIPT, "sh", dir, p.task], TASK_MS, signal);
			if (signal.aborted) return;
			answer = e.stdout.trim();
			if (e.killed) notes.push("still working after 4 hours; the task stopped");
			else if (e.code !== 0) notes.push(`the task exited with code ${e.code}: ${tail(e)}`);
			else state = "done";
		} catch (err) {
			notes.push(message(err));
		} finally {
			const keep = started && p.keep === true;
			if (keep) notes.push(`the sandbox is kept until its expiry (${config!.expiry}); delete it when you are done`);
			else {
				const d = await cli(["agent", "delete", job.name, "-y", "--plain"], DELETE_MS).catch((err: unknown) => ({ code: 1, killed: false, stdout: "", stderr: message(err) }));
				// A sandbox that did not start can be gone already; then a failed delete says nothing new.
				if ((d.killed || d.code !== 0) && started) notes.push(`the sandbox was not deleted (${tail(d)}); it stops at its expiry`);
			}
			jobs.delete(job.name);
			draw();
			if (!signal.aborted) {
				const cut = answer.length > ANSWER_MAX;
				send(job, state, [
					...(notes.length ? [`note: ${notes.join("; ")}`] : []),
					...(keep ? [`open: ${config!.cli} agent open ${job.name}`] : []),
					`links: ${links(answer).join(", ") || "none"}`,
					`answer (claude -p output${cut ? `, first ${ANSWER_MAX} characters` : ""}):`,
					cut ? answer.slice(0, ANSWER_MAX) : answer || "(none)",
				]);
			}
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent.kind === "main" && ctx.hasUI) ui = ctx.ui;
	});
	// The CLI is stopped; the delete of each sandbox starts, and its expiry covers a delete that
	// does not finish before omp exits.
	pi.on("session_shutdown", () => {
		for (const j of jobs.values()) j.stop.abort();
	});

	pi.registerTool({
		name: "herdr_remote",
		label: "Herdr Remote",
		description:
			"Run one task in a new remote agent sandbox (Claude Code, `claude -p`), only when the user asks for a remote worker or a sandbox. Returns at once with the sandbox name. When the task ends, a <herdr-report> message with `space: remote`, `sandbox`, `state` (done or error) and the answer arrives and starts a turn. The sandbox is deleted after the report, unless keep is true (then the report has `open`, the command that opens it). repositories: GitHub repositories to clone, `owner/repo`, `repo` or `repo@branch`; the task runs in the first one. watch: a summary of the request in about 10 words. A remote worker takes no follow-up: send a later task as a new herdr_remote call with the full context.",
		parameters: pi.zod.object({
			task: pi.zod.string(),
			watch: pi.zod.string(),
			repositories: pi.zod.array(pi.zod.string()).optional(),
			keep: pi.zod.boolean().optional(),
		}),
		async execute(_id, params: Params, _signal, _onUpdate, ctx) {
			if (ctx.agent.kind === "main" && ctx.hasUI) ui = ctx.ui;
			if (jobs.size >= config.maxRunning)
				throw new Error(`${jobs.size} remote workers run already, the max_running of ${CONFIG}: wait for a report first`);
			const job: Job = { name: sandboxName(params.watch), prompt: params.watch.replace(/\s+/g, " ").trim(), phase: "starting", stop: new AbortController() };
			jobs.set(job.name, job);
			draw();
			void run(job, params);
			const details = { sandbox: job.name, space: SPACE, watching: true };
			return { content: [{ type: "text" as const, text: JSON.stringify(details) }], details };
		},
	});
}
