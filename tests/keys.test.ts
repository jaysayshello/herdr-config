// Checks of the Herdr key files (herdr-app/keys.json and its Windows and Omarchy copies).
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

// Fix aa41e0b (#45): on Windows, Ctrl+1 to Ctrl+9 go to the terminal program. Alt+1 to Alt+9 go to a space.
test("Windows binds no Ctrl+1..9 in Herdr, and Alt+1..9 still go to a space", () => {
	const all: Record<string, Record<string, string>> = JSON.parse(fs.readFileSync(path.join(import.meta.dir, "../windows/herdr-app/keys.json"), "utf8"));
	for (const [section, binds] of Object.entries(all)) {
		if (section === "terminal") continue;
		for (let n = 1; n <= 9; n++) expect(binds[`ctrl-${n}`], `${section} ctrl-${n}`).toBeUndefined();
	}
	for (let n = 1; n <= 9; n++) expect(all.global[`alt-${n}`]).toMatch(/^space\./);
});

// Omarchy's copy is the Mac setup one to one: every action the Mac keys run, on Linux keys. The
// exceptions: Beads is not on Omarchy, Linux has no app hiding, and Ctrl/Cmd+1..9 go to the
// terminal program as on Windows (Alt+1..9 select a space).
test("Omarchy binds every action the Mac binds, except Beads, hiding and tab.select", () => {
	const read = (file: string): Record<string, Record<string, unknown>> =>
		JSON.parse(fs.readFileSync(path.join(import.meta.dir, "..", file), "utf8"));
	const actions = (keys: Record<string, Record<string, unknown>>) =>
		new Set(Object.values(keys).flatMap((binds) => Object.values(binds).map((a) => JSON.stringify(a))));
	const mac = actions(read("herdr-app/keys.json"));
	const omarchy = actions(read("omarchy/herdr-app/keys.json"));
	const skip = (a: string) => /beads|app\.hide|tab\.select|"send:/.test(a);
	for (const a of mac) if (!skip(a)) expect(omarchy.has(a), `Omarchy lacks ${a}`).toBe(true);
	for (const a of omarchy) expect(a, "Omarchy binds Beads").not.toMatch(/beads/);
	const all = read("omarchy/herdr-app/keys.json");
	for (const [section, binds] of Object.entries(all)) {
		if (section === "terminal") continue;
		for (let n = 1; n <= 9; n++) expect(binds[`ctrl-${n}`], `${section} ctrl-${n}`).toBeUndefined();
	}
	for (let n = 1; n <= 9; n++) expect(all.global[`alt-${n}`]).toMatch(/^space\./);
});
