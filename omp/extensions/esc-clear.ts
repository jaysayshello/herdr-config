// Esc twice, quickly, clears the text in the prompt. The first Esc keeps its usual job (close
// the autocomplete list, stop the agent, leave vim Insert mode); only a second one within
// WINDOW_MS, with text in the prompt, clears it. On an empty prompt, omp's own double-Esc
// action (doubleEscapeAction) still runs. The second Esc becomes Ctrl+C, so it clears the way
// Ctrl+C does: Up brings the cleared text back (composer.recallClearedDrafts).
// omp handles Escape before the composer's key handlers see it, so this reads the raw terminal
// input: a plain ESC byte, or the kitty keyboard protocol's Escape press (no repeat or release).
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const WINDOW_MS = 500;
const ESCAPE = new Set(["\x1b", "\x1b[27u", "\x1b[27;1u", "\x1b[27;1:1u"]);

export default function escClear(pi: ExtensionAPI) {
	let remove: (() => void) | undefined;
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		remove?.();
		let last = 0;
		remove = ctx.ui.onTerminalInput((data) => {
			if (!ESCAPE.has(data)) {
				last = 0;
				return undefined;
			}
			const now = Date.now();
			const second = now - last < WINDOW_MS;
			last = second ? 0 : now;
			if (!second || !ctx.ui.getEditorText()) return undefined;
			return { data: "\x03" };
		});
	});
}
