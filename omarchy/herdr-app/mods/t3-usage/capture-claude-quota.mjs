#!/usr/bin/env node
// Linux (Omarchy) port of windows/herdr-app/mods/t3-usage/capture-claude-quota.ps1: the Claude Code
// statusLine command. It reads the status JSON on stdin, keeps only the quota projection in
// <home>/.config/herdr-app/data/t3-usage/claude-quota.json, and prints one short status line.
//   node capture-claude-quota.mjs [--home <dir>] [--now <ISO>] [--input-json <json>]
// --now and --input-json are for tests.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function prop(object, name) {
	if (object === null || typeof object !== "object" || Array.isArray(object)) return null;
	if (Object.hasOwn(object, name)) return object[name] ?? null;
	const lower = name.toLowerCase();
	for (const key of Object.keys(object)) {
		if (key.toLowerCase() === lower) return object[key] ?? null;
	}
	return null;
}

function safeLabel(value, maximumLength = 80) {
	if (typeof value !== "string" || value.length < 1 || value.length > maximumLength) return null;
	return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ? value : null;
}

function finitePercent(value) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
	return value;
}

function resetEpoch(value) {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 253402300799) return null;
	return value;
}

// A time without an offset is UTC.
function toUtcDate(value) {
	let text = value.trim();
	if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) text += "Z";
	const ms = Date.parse(text);
	if (Number.isNaN(ms)) throw new Error("Invalid time.");
	return new Date(ms);
}

function writeAtomicUtf8(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.tmp`;
	try {
		fs.writeFileSync(temporary, content, "utf8");
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

// "0.#": at most one decimal.
const shown = (n) => n.toFixed(1).replace(/\.0$/, "");

const dot = " \u00B7 ";

function capture(argv) {
	let home = os.homedir();
	let now = new Date();
	let raw = null;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (i + 1 >= argv.length) throw new Error("Invalid parameters.");
		if (arg === "--home") home = argv[++i];
		else if (arg === "--now") now = toUtcDate(argv[++i]);
		else if (arg === "--input-json") raw = argv[++i];
		else throw new Error("Invalid parameters.");
	}
	if (!home || home.trim() === "") throw new Error("Invalid home.");
	if (raw === null) raw = fs.readFileSync(0, "utf8");
	if (raw.trim() === "" || raw.length > 2097152) throw new Error("Invalid status-line input.");
	const input = JSON.parse(raw.replace(/^\uFEFF/, ""));
	const rateLimits = prop(input, "rate_limits");
	const projectedLimits = {};
	const statusParts = [];
	for (const [source, target, label] of [
		["five_hour", "fiveHour", "5h"],
		["seven_day", "sevenDay", "7d"],
	]) {
		const window = prop(rateLimits, source);
		if (window === null) continue;
		const used = finitePercent(prop(window, "used_percentage"));
		const reset = resetEpoch(prop(window, "resets_at"));
		if (used === null || reset === null) continue;
		projectedLimits[target] = { usedPercent: used, resetsAt: reset };
		statusParts.push(`${label} ${shown(used)}%`);
	}

	const projection = { schema: 1, observedAt: now.toISOString(), rateLimits: projectedLimits };
	const model = prop(input, "model");
	const modelId = safeLabel(prop(model, "id"));
	if (modelId !== null) projection.modelId = modelId;
	const version = safeLabel(prop(input, "version"), 40);
	if (version !== null) projection.version = version;

	writeAtomicUtf8(path.join(home, ".config", "herdr-app", "data", "t3-usage", "claude-quota.json"), JSON.stringify(projection));

	// As herdr-agent-usage's status line: "<model> · <usage>".
	const displayName = prop(model, "display_name");
	const label = typeof displayName === "string" && displayName.length <= 40 && /^[A-Za-z0-9 ._()-]+$/.test(displayName) ? displayName : "Claude";
	return statusParts.length > 0 ? label + dot + statusParts.join(dot) : `${label}${dot}quota after first reply`;
}

let line;
try {
	line = capture(process.argv.slice(2));
} catch {
	line = "Claude quota unavailable";
}
process.stdout.write(`${line}\n`);
