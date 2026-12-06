#!/usr/bin/env node
// Linux (Omarchy) port of windows/herdr-app/mods/t3-usage/collect-usage.ps1: today's Claude and
// OpenAI token usage, the subscription quota windows, and the Claude API cost, as one line of
// compact JSON (schema 2) on stdout. Node built-ins only.
//   node collect-usage.mjs [--home <dir>] [--now <ISO>] [--period-start <ISO>] [--skip-live-quota]
//                          [--ant <path>] [--claude <path>]
// --ant / --claude are stand-ins for tests; without them, --skip-live-quota also skips API cost and
// the Claude CLI.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MINUTE = 60_000;
const DAY = 86_400_000;

function parseArgs(argv) {
	const options = { home: null, now: null, periodStart: null, skipLiveQuota: false, ant: null, claude: null };
	const valued = { "--home": "home", "--now": "now", "--period-start": "periodStart", "--ant": "ant", "--claude": "claude" };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--skip-live-quota") options.skipLiveQuota = true;
		else if (arg in valued) {
			if (i + 1 >= argv.length) throw new Error("Invalid collector parameters.");
			options[valued[arg]] = argv[++i];
		} else throw new Error("Invalid collector parameters.");
	}
	return options;
}

// Parses an ISO-like time; a time without an offset is UTC (as AssumeUniversal in the .ps1).
function toUtcDate(value) {
	if (typeof value !== "string" || value.trim() === "") return null;
	let text = value.trim();
	if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text += "Z";
	const ms = Date.parse(text);
	return Number.isNaN(ms) ? null : new Date(ms);
}

const iso = (date) => date.toISOString();

// Property lookup as PSObject.Properties[name]: objects only, case-insensitive name.
function prop(object, name) {
	if (object === null || typeof object !== "object" || Array.isArray(object)) return null;
	if (Object.hasOwn(object, name)) return object[name] ?? null;
	const lower = name.toLowerCase();
	for (const key of Object.keys(object)) {
		if (key.toLowerCase() === lower) return object[key] ?? null;
	}
	return null;
}

const LONG_MAX = 9223372036854775807;

function usageCount(object, name) {
	const value = prop(object, name);
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > LONG_MAX) {
		return { present: false, value: 0 };
	}
	return { present: true, value };
}

function safeLabel(value, maximumLength = 80) {
	if (typeof value !== "string" || value.length < 1 || value.length > maximumLength) return null;
	return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ? value : null;
}

function finitePercent(value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
	return value;
}

function resetTime(value) {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 253402300799) return null;
	return new Date(value * 1000);
}

function newQuotaWindow(windowMinutes, usedPercent, resetsAt) {
	return { windowMinutes, usedPercent, remainingPercent: 100 - usedPercent, resetsAt: iso(resetsAt) };
}

const newEmptyQuota = (state) => ({ state, windows: [] });

const pad20 = (n) => String(n).padStart(20, "0");

// The wall-clock time of instant t in the local time zone, as a UTC-based number.
const localWall = (t) => t - new Date(t).getTimezoneOffset() * MINUTE;

// A local wall-clock time (given as Date.UTC-style ms) to its UTC instant, as the .ps1's
// Convert-LocalBoundaryToUtc: a time inside a DST gap moves forward minute by minute to the first
// valid one; an ambiguous time takes its earliest UTC instant.
function localBoundaryToUtc(wall) {
	for (let w = wall; ; w += MINUTE) {
		const offsets = new Set([w - DAY, w, w + DAY].map((x) => localWall(x) - x));
		const instants = [];
		for (const offset of offsets) {
			const t = w - offset;
			if (localWall(t) === w && !instants.includes(t)) instants.push(t);
		}
		if (instants.length > 0) return new Date(Math.min(...instants));
	}
}

function localDayPeriod(now) {
	const local = new Date(now.getTime());
	const y = local.getFullYear();
	const m = local.getMonth();
	const d = local.getDate();
	return { start: localBoundaryToUtc(Date.UTC(y, m, d)), end: localBoundaryToUtc(Date.UTC(y, m, d + 1)) };
}

const upper = (s) => s.toUpperCase();

function getSourceFiles(root, provider) {
	const files = [];
	let hadError = false;
	const allowed = (name) => (provider === "Claude" ? name.toLowerCase().endsWith(".jsonl") : /^rollout-.*\.jsonl$/is.test(name));
	try {
		if (fs.lstatSync(root).isSymbolicLink()) return { files, hadError: true };
		const directories = [root];
		while (directories.length > 0) {
			const directory = directories.pop();
			let entries;
			try {
				entries = fs.readdirSync(directory, { withFileTypes: true });
			} catch {
				hadError = true;
				continue;
			}
			for (const entry of entries) {
				const full = path.join(directory, entry.name);
				if (entry.isSymbolicLink()) {
					// Links are refused: a linked folder, or a linked source file.
					if (allowed(entry.name)) {
						hadError = true;
						continue;
					}
					try {
						if (fs.statSync(full).isDirectory()) hadError = true;
					} catch {}
					continue;
				}
				if (entry.isDirectory()) directories.push(full);
				else if (entry.isFile() && allowed(entry.name)) files.push(full);
			}
		}
	} catch {
		hadError = true;
	}
	files.sort((a, b) => {
		const ua = upper(a);
		const ub = upper(b);
		return ua < ub ? -1 : ua > ub ? 1 : 0;
	});
	return { files, hadError };
}

function readJsonLines(file, onRecord) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return false;
	}
	if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
	for (const line of text.split(/\r\n|\r|\n/)) {
		if (line.trim() === "") continue;
		try {
			onRecord(JSON.parse(line));
		} catch {
			// A malformed or unsupported individual record does not poison its source.
		}
	}
	return true;
}

function isDirectory(p) {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

const nonBlank = (v) => typeof v === "string" && v.trim() !== "";

function getClaudeUsage(root, cutoff, through) {
	if (!isDirectory(root)) return { state: "unavailable" };
	try {
		const sourceSet = getSourceFiles(root, "Claude");
		if (sourceSet.hadError) return { state: "error" };
		const messages = new Map();
		let readFailed = false;
		for (const file of sourceSet.files) {
			const wasRead = readJsonLines(file, (record) => {
				if (prop(record, "type") !== "assistant") return;
				const timestamp = toUtcDate(prop(record, "timestamp"));
				const sessionId = prop(record, "sessionId");
				const message = prop(record, "message");
				const messageId = prop(message, "id");
				const model = safeLabel(prop(message, "model"));
				const usage = prop(message, "usage");
				if (timestamp === null || !nonBlank(sessionId) || !nonBlank(messageId) || model === null || usage === null) return;
				const t = timestamp.getTime();

				const input = usageCount(usage, "input_tokens");
				const creation = usageCount(usage, "cache_creation_input_tokens");
				const read = usageCount(usage, "cache_read_input_tokens");
				const output = usageCount(usage, "output_tokens");
				const completeness = [input, creation, read, output].filter((c) => c.present).length;
				if (completeness === 0) return;

				const total = input.value + creation.value + read.value + output.value;
				const key = `${sessionId}\0${messageId}`;
				const usageKey = `${pad20(input.value)}|${pad20(creation.value)}|${pad20(read.value)}|${pad20(output.value)}|${model}`;
				const current = messages.get(key);
				if (current === undefined) {
					messages.set(key, {
						timestamp: t,
						usageTimestamp: t,
						completeness,
						usageKey,
						input: input.value,
						creation: creation.value,
						read: read.value,
						output: output.value,
						total,
						model,
					});
					return;
				}
				if (t < current.timestamp) current.timestamp = t;
				let replace = completeness > current.completeness;
				if (completeness === current.completeness) {
					replace =
						total > current.total ||
						(total === current.total && (t > current.usageTimestamp || (t === current.usageTimestamp && usageKey > current.usageKey)));
				}
				if (replace) {
					Object.assign(current, {
						usageTimestamp: t,
						completeness,
						usageKey,
						input: input.value,
						creation: creation.value,
						read: read.value,
						output: output.value,
						total,
						model,
					});
				}
			});
			if (!wasRead) readFailed = true;
		}
		if (readFailed) return { state: "error" };

		let inputTotal = 0;
		let creationTotal = 0;
		let readTotal = 0;
		let outputTotal = 0;
		let recordCount = 0;
		let latestTimestamp = null;
		let latestModel = null;
		for (const entry of messages.values()) {
			if (entry.timestamp < cutoff.getTime() || entry.timestamp > through.getTime()) continue;
			inputTotal += entry.input;
			creationTotal += entry.creation;
			readTotal += entry.read;
			outputTotal += entry.output;
			recordCount++;
			if (latestTimestamp === null || entry.timestamp > latestTimestamp || (entry.timestamp === latestTimestamp && entry.model < latestModel)) {
				latestTimestamp = entry.timestamp;
				latestModel = entry.model;
			}
		}
		if (recordCount === 0) return { state: "empty" };
		return {
			state: "ok",
			totalTokens: inputTotal + creationTotal + readTotal + outputTotal,
			inputTokens: inputTotal,
			cacheCreationTokens: creationTotal,
			cacheReadTokens: readTotal,
			outputTokens: outputTotal,
			model: latestModel,
			sourceUpdatedAt: iso(new Date(latestTimestamp)),
		};
	} catch {
		return { state: "error" };
	}
}

function getOpenAiUsage(root, cutoff, through) {
	if (!isDirectory(root)) return { state: "unavailable" };
	try {
		const sourceSet = getSourceFiles(root, "OpenAI");
		if (sourceSet.hadError) return { state: "error" };
		const responses = new Map();
		const threadSettings = new Map();
		const turnContexts = new Map();
		let readFailed = false;

		for (const file of sourceSet.files) {
			const wasRead = readJsonLines(file, (record) => {
				const recordType = prop(record, "type");
				const timestamp = toUtcDate(prop(record, "timestamp"));
				if (timestamp === null) return;
				const t = timestamp.getTime();
				const payload = prop(record, "payload");

				if (recordType === "event_msg" && prop(payload, "type") === "thread_settings_applied") {
					const threadId = prop(payload, "thread_id");
					const settings = prop(payload, "thread_settings");
					if (nonBlank(threadId) && settings !== null) {
						const model = safeLabel(prop(settings, "model"));
						const tier = safeLabel(prop(settings, "service_tier"), 40);
						const provider = prop(settings, "model_provider_id");
						const providerKnown = nonBlank(provider);
						if (model !== null || tier !== null || providerKnown) {
							threadSettings.set(threadId, {
								model,
								serviceTier: tier,
								providerKnown,
								isOpenAIProvider: providerKnown && provider.toLowerCase() === "openai",
							});
						}
					}
					return;
				}

				if (recordType === "turn_context") {
					const turnId = prop(payload, "turn_id");
					const model = safeLabel(prop(payload, "model"));
					if (nonBlank(turnId) && model !== null) turnContexts.set(turnId, model);
					return;
				}

				if (recordType !== "token_usage_record" || payload === null) return;
				const usage = prop(payload, "usage");
				if (usage === null) return;

				const input = usageCount(usage, "input_tokens");
				const cached = usageCount(usage, "cached_input_tokens");
				const cacheWrite = usageCount(usage, "cache_write_input_tokens");
				const output = usageCount(usage, "output_tokens");
				const reasoning = usageCount(usage, "reasoning_output_tokens");
				const totalCount = usageCount(usage, "total_tokens");
				const completeness = [input, cached, cacheWrite, output, reasoning, totalCount].filter((c) => c.present).length;
				if (completeness === 0) return;

				let total;
				if (totalCount.present) total = totalCount.value;
				else if (input.present && output.present) total = input.value + output.value;
				else return;

				let key;
				const responseId = prop(payload, "response_id");
				if (nonBlank(responseId)) key = `response:${responseId}`;
				else {
					const sessionId = prop(payload, "session_id");
					const turnId = prop(payload, "turn_id");
					if (!nonBlank(sessionId) || !nonBlank(turnId)) return;
					let ordinal = usageCount(payload, "ordinal");
					if (!ordinal.present) ordinal = usageCount(record, "ordinal");
					if (ordinal.present) key = `ordinal:${sessionId}|${turnId}|${ordinal.value}`;
					else {
						key = `fallback:${sessionId}|${turnId}|${iso(timestamp)}|${input.value}|${cached.value}|${cacheWrite.value}|${output.value}|${reasoning.value}|${total}`;
					}
				}

				const recordThreadId = prop(payload, "thread_id");
				const recordTurnId = prop(payload, "turn_id");
				let model = null;
				let tier = null;
				if (typeof recordThreadId === "string" && threadSettings.has(recordThreadId)) {
					const settings = threadSettings.get(recordThreadId);
					if (settings.providerKnown && !settings.isOpenAIProvider) return;
					model = settings.model;
					tier = settings.serviceTier;
				}
				if (typeof recordTurnId === "string" && turnContexts.has(recordTurnId)) model = turnContexts.get(recordTurnId);

				const usageKey = `${pad20(input.value)}|${pad20(cached.value)}|${pad20(output.value)}|${pad20(reasoning.value)}|${pad20(total)}`;
				const candidate = {
					timestamp: t,
					usageTimestamp: t,
					completeness,
					usageKey,
					input: input.value,
					cached: cached.value,
					output: output.value,
					reasoning: reasoning.value,
					total,
					model,
					serviceTier: tier,
				};
				const current = responses.get(key);
				if (current === undefined) {
					responses.set(key, candidate);
					return;
				}
				const earliest = t < current.timestamp ? t : current.timestamp;
				let replace = completeness > current.completeness;
				if (completeness === current.completeness) {
					replace =
						total > current.total ||
						(total === current.total && (t > current.usageTimestamp || (t === current.usageTimestamp && usageKey > current.usageKey)));
				}
				if (replace) {
					candidate.timestamp = earliest;
					responses.set(key, candidate);
				} else current.timestamp = earliest;
			});
			if (!wasRead) readFailed = true;
		}
		if (readFailed) return { state: "error" };
		if (responses.size === 0) return { state: "empty" };

		let inputTotal = 0;
		let cachedTotal = 0;
		let outputTotal = 0;
		let reasoningTotal = 0;
		let total = 0;
		let latestTimestamp = null;
		let latestModel = null;
		let latestModelTimestamp = null;
		let latestTier = null;
		let latestTierTimestamp = null;
		let recordCount = 0;
		for (const entry of responses.values()) {
			if (entry.timestamp < cutoff.getTime() || entry.timestamp > through.getTime()) continue;
			recordCount++;
			inputTotal += entry.input;
			cachedTotal += entry.cached;
			outputTotal += entry.output;
			reasoningTotal += entry.reasoning;
			total += entry.total;
			if (latestTimestamp === null || entry.timestamp > latestTimestamp) latestTimestamp = entry.timestamp;
			if (
				entry.model !== null &&
				(latestModelTimestamp === null ||
					entry.timestamp > latestModelTimestamp ||
					(entry.timestamp === latestModelTimestamp && entry.model < latestModel))
			) {
				latestModel = entry.model;
				latestModelTimestamp = entry.timestamp;
			}
			if (
				entry.serviceTier !== null &&
				(latestTierTimestamp === null ||
					entry.timestamp > latestTierTimestamp ||
					(entry.timestamp === latestTierTimestamp && entry.serviceTier < latestTier))
			) {
				latestTier = entry.serviceTier;
				latestTierTimestamp = entry.timestamp;
			}
		}
		if (recordCount === 0) return { state: "empty" };

		const result = {
			state: "ok",
			totalTokens: total,
			inputTokens: inputTotal,
			cachedInputTokens: cachedTotal,
			outputTokens: outputTotal,
			reasoningOutputTokens: reasoningTotal,
		};
		if (latestModel !== null) result.model = latestModel;
		if (latestTier !== null) result.serviceTier = latestTier;
		result.sourceUpdatedAt = iso(new Date(latestTimestamp));
		return result;
	} catch {
		return { state: "error" };
	}
}

function getClaudeQuota(dataDir, now) {
	try {
		const file = path.join(dataDir, "claude-quota.json");
		if (!fs.existsSync(file)) return { Quota: newEmptyQuota("unavailable"), Model: null };
		const snapshot = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
		// biome-ignore lint/suspicious/noDoubleEquals: loose like PowerShell's -ne
		if (prop(snapshot, "schema") != 1) throw new Error("Unsupported Claude quota snapshot.");
		const observedAt = toUtcDate(prop(snapshot, "observedAt"));
		if (observedAt === null || observedAt > now) throw new Error("Invalid Claude quota observation time.");

		const model = safeLabel(prop(snapshot, "modelId"));
		const rateLimits = prop(snapshot, "rateLimits");
		const windows = [];
		for (const [name, minutes] of [
			["fiveHour", 300],
			["sevenDay", 10080],
		]) {
			const candidate = prop(rateLimits, name);
			if (candidate === null) continue;
			const used = finitePercent(prop(candidate, "usedPercent"));
			const reset = resetTime(prop(candidate, "resetsAt"));
			if (used === null || reset === null) throw new Error("Invalid Claude quota window.");
			if (reset <= now) continue;
			windows.push(newQuotaWindow(minutes, used, reset));
		}
		if (windows.length === 0) return { Quota: newEmptyQuota("unavailable"), Model: model };
		const ageMinutes = (now - observedAt) / MINUTE;
		return { Quota: { state: ageMinutes <= 60 ? "ok" : "stale", observedAt: iso(observedAt), windows }, Model: model };
	} catch {
		return { Quota: newEmptyQuota("error"), Model: null };
	}
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Starts a program in its own process group, so killGroup can stop it and every child it started.
function startGroup(file, args, options = {}) {
	return spawn(file, args, { ...options, stdio: ["pipe", "pipe", "pipe"], detached: true });
}

function killGroup(child) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		process.kill(-child.pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {}
	}
}

function waitForExit(child, ms) {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
	return new Promise((resolve) => {
		const timer = setTimeout(() => resolve(false), ms);
		child.once("exit", () => {
			clearTimeout(timer);
			resolve(true);
		});
	});
}

// Runs a program to completion: stdout and stderr gathered, stdin written then closed. Resolves
// null when it does not finish (exit and output closed) within ms; the process group is killed then.
function runProgram(file, args, { input = "", cwd, env, ms }) {
	return new Promise((resolve, reject) => {
		let child;
		try {
			child = startGroup(file, args, { cwd, env });
		} catch (error) {
			reject(error);
			return;
		}
		const out = [];
		const err = [];
		child.stdout.on("data", (chunk) => out.push(chunk));
		child.stderr.on("data", (chunk) => err.push(chunk));
		child.stdin.on("error", () => {});
		const timer = setTimeout(() => {
			killGroup(child);
			child.stdout.destroy();
			child.stderr.destroy();
			resolve(null);
		}, ms);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
		});
		child.stdin.end(input);
	});
}

// Line reader over a child's stdout, with a deadline per read.
function lineReader(stream) {
	let buffer = "";
	let ended = false;
	const lines = [];
	let waiter = null;
	const wake = () => {
		if (waiter) {
			const w = waiter;
			waiter = null;
			w();
		}
	};
	stream.setEncoding("utf8");
	stream.on("data", (chunk) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			lines.push(buffer.slice(0, index).replace(/\r$/, ""));
			buffer = buffer.slice(index + 1);
			index = buffer.indexOf("\n");
		}
		wake();
	});
	const finish = () => {
		if (ended) return;
		ended = true;
		if (buffer !== "") lines.push(buffer.replace(/\r$/, ""));
		buffer = "";
		wake();
	};
	stream.on("end", finish);
	stream.on("close", finish);
	stream.on("error", finish);
	return async (deadline) => {
		while (true) {
			if (lines.length > 0) return lines.shift();
			if (ended) return null;
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error("Codex app-server timed out.");
			let timer;
			const timedOut = await new Promise((resolve) => {
				timer = setTimeout(() => resolve(true), remaining);
				waiter = () => resolve(false);
			});
			clearTimeout(timer);
			waiter = null;
			if (timedOut && lines.length === 0 && !ended) throw new Error("Codex app-server timed out.");
		}
	};
}

async function readCodexResponse(readLine, id, deadline) {
	while (true) {
		if (Date.now() >= deadline) throw new Error("Codex app-server timed out.");
		const line = await readLine(deadline);
		if (line === null) throw new Error("Codex app-server closed.");
		if (line.trim() === "") continue;
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			throw new Error("Codex app-server protocol failed.");
		}
		const messageId = prop(message, "id");
		if (messageId !== null && String(messageId) === String(id)) return message;
	}
}

async function invokeCodexQuotaRead(executable, codexHome, now, deadline) {
	let child = null;
	try {
		if (Date.now() >= deadline) throw new Error("Codex app-server timed out.");
		child = startGroup(executable, ["app-server", "--stdio"], { env: { ...process.env, CODEX_HOME: codexHome } });
		const started = await new Promise((resolve) => {
			child.once("spawn", () => resolve(true));
			child.on("error", () => resolve(false));
		});
		if (!started) throw new Error("Codex app-server failed to start.");
		child.stderr.resume();
		child.stdin.on("error", () => {});
		const readLine = lineReader(child.stdout);
		const write = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

		write({ id: 1, method: "initialize", params: { clientInfo: { name: "herdr", title: "Herdr", version: "1.0" } } });
		const initialized = await readCodexResponse(readLine, 1, deadline);
		if (prop(initialized, "error") !== null) throw new Error("Codex initialization failed.");

		write({ method: "initialized", params: {} });
		write({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
		const reply = await readCodexResponse(readLine, 2, deadline);
		if (prop(reply, "error") !== null) throw new Error("Codex quota read failed.");
		const result = prop(reply, "result");
		if (result === null) throw new Error("Codex quota response was empty.");

		let snapshot = null;
		const byLimitId = prop(result, "rateLimitsByLimitId");
		if (byLimitId !== null) snapshot = prop(byLimitId, "codex");
		if (snapshot === null) snapshot = prop(result, "rateLimits");
		if (snapshot === null) return { Quota: newEmptyQuota("unavailable"), Model: null };

		const windowByDuration = new Map();
		for (const slot of ["primary", "secondary"]) {
			const candidate = prop(snapshot, slot);
			if (candidate === null) continue;
			const duration = usageCount(candidate, "windowDurationMins");
			if (!duration.present || (duration.value !== 300 && duration.value !== 10080)) continue;
			const used = finitePercent(prop(candidate, "usedPercent"));
			const reset = resetTime(prop(candidate, "resetsAt"));
			if (used === null || reset === null || reset <= now) continue;
			if (!windowByDuration.has(duration.value)) windowByDuration.set(duration.value, newQuotaWindow(duration.value, used, reset));
		}
		const windows = [...windowByDuration.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
		const model = safeLabel(prop(snapshot, "normalModelSlug"));
		if (windows.length === 0) return { Quota: newEmptyQuota("unavailable"), Model: model };

		const quota = { state: "ok", observedAt: iso(now), windows };
		const plan = safeLabel(prop(snapshot, "planType"), 40);
		if (plan !== null) quota.plan = plan;
		const ordinaryUsageAllowed = prop(result, "ordinaryUsageAllowed");
		if (typeof ordinaryUsageAllowed === "boolean") quota.ordinaryUsageAllowed = ordinaryUsageAllowed;
		return { Quota: quota, Model: model };
	} finally {
		if (child !== null && child.pid !== undefined) {
			try {
				child.stdin.end();
			} catch {}
			await waitForExit(child, 250);
			killGroup(child);
			await waitForExit(child, 1000);
			child.stdout.destroy();
			child.stderr.destroy();
		}
	}
}

// Fallback ported from Alevsk/herdr-agent-usage (MIT): when the live read fails, use the
// latest `rate_limits` snapshot Codex already wrote to its rollouts in the last 7 days.
// It is a past observation, so it is always reported as stale with its timestamp.
function getCodexRolloutQuota(sessionsRoot, now) {
	try {
		if (!isDirectory(sessionsRoot)) return null;
		const cutoff = now.getTime() - 7 * DAY;
		const sourceSet = getSourceFiles(sessionsRoot, "OpenAI");
		let latest = null;
		let latestAt = null;
		for (const file of sourceSet.files) {
			try {
				if (fs.statSync(file).mtimeMs < cutoff) continue;
			} catch {
				continue;
			}
			readJsonLines(file, (record) => {
				if (prop(record, "type") !== "event_msg") return;
				const payload = prop(record, "payload");
				if (prop(payload, "type") !== "token_count") return;
				const limits = prop(payload, "rate_limits");
				const timestamp = toUtcDate(prop(record, "timestamp"));
				if (limits === null || timestamp === null || timestamp.getTime() < cutoff || timestamp > now) return;
				if (latestAt === null || timestamp > latestAt) {
					latest = limits;
					latestAt = timestamp;
				}
			});
		}
		if (latest === null) return null;

		const windows = [];
		for (const name of ["primary", "secondary"]) {
			const candidate = prop(latest, name);
			if (candidate === null) continue;
			const used = finitePercent(prop(candidate, "used_percent"));
			const minutes = usageCount(candidate, "window_minutes");
			const reset = resetTime(prop(candidate, "resets_at"));
			// A window that already reset says nothing about the current one.
			if (used === null || !minutes.present || minutes.value <= 0 || reset === null || reset <= now) continue;
			windows.push(newQuotaWindow(minutes.value, used, reset));
		}
		if (windows.length === 0) return null;
		windows.sort((a, b) => a.windowMinutes - b.windowMinutes);
		const quota = { state: "stale", observedAt: iso(latestAt), windows };
		const plan = safeLabel(prop(latest, "plan_type"), 40);
		if (plan !== null) quota.plan = plan;
		return { Quota: quota, Model: null };
	} catch {
		return null;
	}
}

// Live quota reads (Claude's /usage, Codex's account/rateLimits/read) reach rate-limited
// endpoints, so each runs at most every 2 minutes however often the panel polls. A failed read
// (rate limit, timeout, signed out) doubles the wait, up to 15 minutes, and the last good value
// is served meanwhile; its observedAt stays the old time, so the panel marks it stale after an
// hour. State per source: data/t3-usage/<name>.json (next due time, failures, last good value).
const LIVE_EVERY = 2 * MINUTE;
const LIVE_BACKOFF_MAX = 15 * MINUTE;

async function invokeThrottled(dataDir, name, now, fetch) {
	const file = path.join(dataDir, `${name}.json`);
	let saved = null;
	try {
		if (fs.existsSync(file)) saved = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
	} catch {
		saved = null;
	}
	const nextAt = saved ? toUtcDate(prop(saved, "nextAt")) : null;
	const lastGood = saved ? prop(saved, "value") : null;
	if (nextAt !== null && now < nextAt && nextAt - now <= LIVE_BACKOFF_MAX) return lastGood;

	let result = null;
	try {
		result = await fetch();
	} catch {
		result = null;
	}
	const ok = result !== null && prop(prop(result, "Quota"), "state") === "ok";
	const failures = ok ? 0 : saved ? (Number.parseInt(prop(saved, "failures"), 10) || 0) + 1 : 1;
	const wait = ok ? LIVE_EVERY : Math.min(LIVE_EVERY * 2 ** failures, LIVE_BACKOFF_MAX);
	const value = ok ? result : lastGood;
	try {
		fs.mkdirSync(dataDir, { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ nextAt: iso(new Date(now.getTime() + wait)), failures, value }));
	} catch {}
	return value;
}

function findOnPath(name) {
	for (const dir of (process.env.PATH || "").split(path.delimiter)) {
		if (dir === "") continue;
		const candidate = path.join(dir, name);
		try {
			if (fs.statSync(candidate).isFile()) {
				fs.accessSync(candidate, fs.constants.X_OK);
				return candidate;
			}
		} catch {}
	}
	return null;
}

function isExecutableFile(file) {
	try {
		if (!fs.statSync(file).isFile()) return false;
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function getOpenAiLiveQuota(codexHome, now, skip) {
	if (skip) return { Quota: newEmptyQuota("unavailable"), Model: null };
	const candidates = [];
	const onPath = findOnPath("codex");
	if (onPath !== null) candidates.push(onPath);
	if (candidates.length === 0) return { Quota: newEmptyQuota("unavailable"), Model: null };

	const deadline = Date.now() + 12_000;
	for (const candidate of candidates) {
		try {
			return await invokeCodexQuotaRead(candidate, codexHome, now, deadline);
		} catch {
			if (Date.now() >= deadline) break;
		}
	}
	return { Quota: newEmptyQuota("error"), Model: null };
}

async function getOpenAiQuota(dataDir, codexHome, now, skip) {
	// Without Codex there is nothing to ask, so the quota is "unavailable". The throttle keeps only
	// good reads, so through it this would show as a failed read ("error").
	const live = skip || findOnPath("codex") === null
		? await getOpenAiLiveQuota(codexHome, now, true)
		: await invokeThrottled(dataDir, "openai-quota", now, () => getOpenAiLiveQuota(codexHome, now, false));
	if (live !== null && prop(prop(live, "Quota"), "state") === "ok") return live;
	const fallback = getCodexRolloutQuota(path.join(codexHome, "sessions"), now);
	if (fallback !== null) return fallback;
	if (live !== null) return live;
	return { Quota: newEmptyQuota("error"), Model: null };
}

// Claude API cost (Usage and Cost Analytics API, through Anthropic's `ant` CLI): what the
// Console organization spent today and this month. It covers API and Console usage, not a
// Pro/Max subscription. The API's data lags (usually under 4 h, up to 24 h), so it's fetched at
// most every 15 minutes and shown with its `data_refreshed_at`.
// Credentials: ant's own sign-in (`ant auth login --admin`). ant's messages are never part of
// the output.
const API_COST_EVERY = 15 * MINUTE;
const ANT_TIMEOUT_MS = 15_000;

async function invokeAnt(ant, args) {
	const run = await runProgram(ant, args, { ms: ANT_TIMEOUT_MS });
	if (run === null) throw new Error("ant timed out.");
	if (run.code !== 0) {
		// ant's output only decides which kind of failure this was; its text goes nowhere.
		// The error JSON lands on stdout and the status line on stderr, so both are read.
		const said = `${run.stdout}\n${run.stderr}`;
		// Signed in, but the organization can't use the Admin API (an individual Console
		// account answers "Missing permissions" and 404 on the analytics endpoints).
		if (/permission_error|not_found_error|\b404 Not Found\b/i.test(said)) throw new Error("ant org not available.");
		if (/\b401\b|authentication_error|not configured|ant auth login/i.test(said)) throw new Error("ant auth failed.");
		throw new Error("ant failed.");
	}
	return run.stdout;
}

// A decimal string (Float number style, invariant culture) as an exact { n: BigInt, scale }.
function parseDecimal(text) {
	const match = /^\s*([+-])?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(text);
	if (!match) return null;
	const whole = match[2] ?? "";
	const fraction = match[3] ?? "";
	if (whole === "" && fraction === "") return null;
	let n = BigInt(whole + fraction || "0");
	let scale = fraction.length - Number(match[4] ?? 0);
	if (scale < 0) {
		n *= 10n ** BigInt(-scale);
		scale = 0;
	}
	if (match[1] === "-") n = -n;
	return { n, scale };
}

function readCostPage(json) {
	const page = JSON.parse(json);
	const data = prop(page, "data");
	const rows = (Array.isArray(data) ? data : [data]).filter((row) => row !== null && row !== undefined);
	let sum = 0n;
	let sumScale = 0;
	for (const row of rows) {
		const amount = prop(prop(row, "cost"), "amount");
		const value = parseDecimal(amount === null ? "" : String(amount));
		if (value === null || value.n < 0n) throw new Error("Invalid cost amount.");
		const scale = Math.max(sumScale, value.scale);
		sum = sum * 10n ** BigInt(scale - sumScale) + value.n * 10n ** BigInt(scale - value.scale);
		sumScale = scale;
	}
	// Cents to dollars, rounded to the cent, half away from zero (amounts are never negative).
	const unit = 10n ** BigInt(sumScale);
	const roundedCents = (sum * 2n + unit) / (2n * unit);
	return { usd: Number(roundedCents) / 100, refreshedAt: toUtcDate(prop(page, "data_refreshed_at")) };
}

const isoSeconds = (date) => `${date.toISOString().slice(0, 19)}Z`;

function findAnt(home, antPath) {
	if (antPath) return antPath;
	const onPath = findOnPath("ant");
	if (onPath !== null) return onPath;
	const installed = path.join(home, ".local", "bin", "ant");
	return isExecutableFile(installed) ? installed : null;
}

async function getClaudeApiCost(ctx, now, dayStart) {
	if (ctx.skip && !ctx.antPath) return { state: "unavailable" };
	const cacheFile = path.join(ctx.dataDir, "claude-api-cost.json");
	try {
		if (fs.existsSync(cacheFile)) {
			const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8").replace(/^\uFEFF/, ""));
			const fetchedAt = toUtcDate(prop(cached, "fetchedAt"));
			if (fetchedAt !== null && fetchedAt <= now && now - fetchedAt < API_COST_EVERY && prop(cached, "dayStart") === isoSeconds(dayStart)) {
				const result = { state: "ok", todayUsd: Number(prop(cached, "todayUsd")), monthUsd: Number(prop(cached, "monthUsd")) };
				const refreshedAt = prop(cached, "refreshedAt");
				if (refreshedAt) result.refreshedAt = refreshedAt;
				return result;
			}
		}
	} catch {}

	let today;
	let month;
	try {
		const ant = findAnt(ctx.home, ctx.antPath);
		if (!ant) return { state: "unconfigured" };
		const signedIn = fs.existsSync(path.join(ctx.xdgConfig, "anthropic", "credentials", "default.json"));
		if (!signedIn && !ctx.antPath) return { state: "unconfigured" };

		const local = new Date(now.getTime());
		const monthStart = localBoundaryToUtc(Date.UTC(local.getFullYear(), local.getMonth(), 1));
		const call = async (start) =>
			readCostPage(await invokeAnt(ant, ["--format", "raw", "beta:organization:analytics:cost", "list", "--starting-at", isoSeconds(start)]));
		today = await call(dayStart);
		month = await call(monthStart);
	} catch (error) {
		// A rejected sign-in, and an organization without the Admin API, say so.
		const message = error instanceof Error ? error.message : "";
		const state = message === "ant auth failed." ? "auth_failed" : message === "ant org not available." ? "org_required" : "error";
		return { state };
	}

	const refreshed = [today.refreshedAt, month.refreshedAt].filter((t) => t !== null).sort((a, b) => a - b)[0] ?? null;
	const result = { state: "ok", todayUsd: today.usd, monthUsd: month.usd };
	if (refreshed !== null) result.refreshedAt = iso(refreshed);
	try {
		fs.mkdirSync(ctx.dataDir, { recursive: true });
		const cache = {
			fetchedAt: iso(now),
			dayStart: isoSeconds(dayStart),
			todayUsd: result.todayUsd,
			monthUsd: result.monthUsd,
			refreshedAt: result.refreshedAt ?? null,
		};
		fs.writeFileSync(cacheFile, JSON.stringify(cache));
	} catch {}
	return result;
}

// Claude subscription quota, live, from the standalone Claude Code CLI signed in to claude.ai:
// `/usage` sent the way the Agent SDK sends it returns a structured `usage_report` with the
// plan's rate-limit windows. It runs as a local command: no model turn, no tokens. Quiet flags:
// no session saved, no MCP servers, no user settings (so no hooks), in the panel's own folder.
// Only general windows count (weekly, and a session window when the plan reports one); limits
// scoped to one model are left out. Without the CLI, the status-line snapshot is used instead.
function findClaude(home, claudePath) {
	if (claudePath) return claudePath;
	const onPath = findOnPath("claude");
	if (onPath !== null) return onPath;
	const installed = path.join(home, ".local", "bin", "claude");
	return isExecutableFile(installed) ? installed : null;
}

// [Math]::Round(double): half to even.
function roundHalfEven(x) {
	const floor = Math.floor(x);
	const diff = x - floor;
	if (diff > 0.5) return floor + 1;
	if (diff < 0.5) return floor;
	return floor % 2 === 0 ? floor : floor + 1;
}

async function getClaudeCliQuota(ctx, now) {
	if (ctx.skip && !ctx.claudePath) return null;
	try {
		const claude = findClaude(ctx.home, ctx.claudePath);
		if (!claude) return null;
		const workDir = path.join(ctx.dataDir, "claude-cli");
		fs.mkdirSync(workDir, { recursive: true });
		const run = await runProgram(
			claude,
			[
				"-p",
				"--input-format",
				"stream-json",
				"--output-format",
				"stream-json",
				"--verbose",
				"--no-session-persistence",
				"--strict-mcp-config",
				"--setting-sources",
				"project",
			],
			{ input: '{"type":"user","message":{"role":"user","content":"/usage"}}\n', cwd: workDir, ms: 20_000 },
		);
		if (run === null) return null;

		let limits = null;
		for (const line of run.stdout.split(/\r?\n/)) {
			if (!line.startsWith("{")) continue;
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			const found = prop(prop(prop(message, "usage_report"), "rate_limits"), "limits");
			if (found !== null) {
				limits = Array.isArray(found) ? found : [found];
				break;
			}
		}
		if (limits === null) return null;

		const windows = [];
		for (const limit of limits) {
			if (prop(limit, "scope") !== null) continue;
			const label = `${prop(limit, "group") ?? ""} ${prop(limit, "kind") ?? ""}`;
			const minutes = /weekly|seven_day/i.test(label) ? 10080 : /session|five_hour/i.test(label) ? 300 : 0;
			if (minutes === 0) continue;
			const used = finitePercent(prop(limit, "percent"));
			let reset = toUtcDate(prop(limit, "resets_at"));
			// Resets come with sub-second jitter (21:59:59.94 for 22:00); show the minute Claude means.
			if (reset !== null) reset = new Date(roundHalfEven(reset.getTime() / MINUTE) * MINUTE);
			if (used === null || reset === null || reset <= now) continue;
			if (windows.some((w) => w.windowMinutes === minutes)) continue;
			windows.push(newQuotaWindow(minutes, used, reset));
		}
		if (windows.length === 0) return null;
		windows.sort((a, b) => a.windowMinutes - b.windowMinutes);
		return { Quota: { state: "ok", observedAt: iso(now), windows }, Model: null };
	} catch {
		return null;
	}
}

function addQuotaToUsage(usage, quotaResult) {
	if (!Object.hasOwn(usage, "model") && quotaResult.Model !== null && quotaResult.Model !== undefined) usage.model = quotaResult.Model;
	usage.quota = quotaResult.Quota;
	return usage;
}

async function collect(argv) {
	const options = parseArgs(argv);
	const explicitHome = options.home !== null;
	const home = explicitHome ? options.home : os.homedir();
	if (!home || home.trim() === "") throw new Error("Invalid collector parameters.");
	const effectiveNow = options.now === null ? new Date() : toUtcDate(options.now);
	if (effectiveNow === null) throw new Error("Invalid collector parameters.");

	let periodStart;
	let periodEnd;
	if (options.periodStart !== null) {
		periodStart = toUtcDate(options.periodStart);
		if (periodStart === null) throw new Error("Invalid collector parameters.");
		periodEnd = new Date(periodStart.getTime() + DAY);
		if (effectiveNow < periodStart || effectiveNow >= periodEnd) throw new Error("The fixed period must contain the fixed current time.");
	} else {
		({ start: periodStart, end: periodEnd } = localDayPeriod(effectiveNow));
	}

	// An explicit --home ignores the account variables (Omarchy's agent-account wrapper sets them).
	const env = (name) => (explicitHome ? "" : process.env[name] || "");
	const claudeConfig = env("CLAUDE_CONFIG_DIR") || path.join(home, ".claude");
	const codexHome = env("CODEX_HOME") || path.join(home, ".codex");
	const ctx = {
		home,
		dataDir: path.join(home, ".config", "herdr-app", "data", "t3-usage"),
		xdgConfig: env("XDG_CONFIG_HOME") || path.join(home, ".config"),
		skip: options.skipLiveQuota,
		antPath: options.ant,
		claudePath: options.claude,
	};

	const claudeUsage = getClaudeUsage(path.join(claudeConfig, "projects"), periodStart, effectiveNow);
	const openAiUsage = getOpenAiUsage(path.join(codexHome, "sessions"), periodStart, effectiveNow);
	let claudeQuota = null;
	if (!ctx.skip || ctx.claudePath) {
		claudeQuota = await invokeThrottled(ctx.dataDir, "claude-cli-quota", effectiveNow, () => getClaudeCliQuota(ctx, effectiveNow));
	}
	if (claudeQuota === null) claudeQuota = getClaudeQuota(ctx.dataDir, effectiveNow);
	const openAiQuota = await getOpenAiQuota(ctx.dataDir, codexHome, effectiveNow, ctx.skip);
	claudeUsage.apiCost = await getClaudeApiCost(ctx, effectiveNow, periodStart);

	return {
		schema: 2,
		generatedAt: iso(effectiveNow),
		periodStart: iso(periodStart),
		periodEnd: iso(periodEnd),
		claude: addQuotaToUsage(claudeUsage, claudeQuota),
		openai: addQuotaToUsage(openAiUsage, openAiQuota),
	};
}

let document;
try {
	document = await collect(process.argv.slice(2));
} catch {
	const fallbackNow = new Date();
	const fallbackStart = Date.UTC(fallbackNow.getUTCFullYear(), fallbackNow.getUTCMonth(), fallbackNow.getUTCDate());
	document = {
		schema: 2,
		generatedAt: iso(fallbackNow),
		periodStart: iso(new Date(fallbackStart)),
		periodEnd: iso(new Date(fallbackStart + DAY)),
		claude: { state: "error", quota: newEmptyQuota("error") },
		openai: { state: "error", quota: newEmptyQuota("error") },
	};
}
process.stdout.write(`${JSON.stringify(document)}\n`, () => process.exit(0));
