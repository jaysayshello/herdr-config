// Checks of the Herdr key files (herdr-app/keys.json and its Windows copy).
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
