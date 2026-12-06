// The quick checks of install-macos.sh, install-windows.sh and install-omarchy.sh: each stops at its
// first line on the wrong system. HOME is a temp dir. tests/live/install-files.test.ts runs a full install.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
let root: string;
let home: string;
let bin: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "herdr-install-"));
	home = join(root, "home");
	bin = join(root, "bin");
	mkdirSync(home, { recursive: true });
	mkdirSync(bin, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function run(script: string) {
	const proc = Bun.spawn(["sh", join(REPO, script), "--files-only"], {
		env: { HOME: home, PATH: `${bin}:/usr/bin:/bin:${dirname(Bun.which("jq") ?? "/usr/bin/jq")}` },
		stdout: "pipe",
		stderr: "pipe",
	});
	return Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
}

test("each script refuses the other system and writes nothing", async () => {
	const [, winErr, winCode] = await run("install-windows.sh");
	expect(winCode).toBe(1);
	expect(winErr).toContain("install-windows.sh runs in WSL");
	writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Linux\n");
	chmodSync(join(bin, "uname"), 0o755);
	const [, macErr, macCode] = await run("install-macos.sh");
	expect(macCode).toBe(1);
	expect(macErr).toContain("install-macos.sh is for macOS");
	expect(readdirSync(home)).toEqual([]);
});

test("install-omarchy.sh refuses a system without Omarchy and writes nothing", async () => {
	writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Darwin\n");
	chmodSync(join(bin, "uname"), 0o755);
	const [, macErr, macCode] = await run("install-omarchy.sh");
	expect(macCode).toBe(1);
	expect(macErr).toContain("install-omarchy.sh is for Omarchy");
	expect(readdirSync(home)).toEqual([]);
});
