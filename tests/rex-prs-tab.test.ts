// The "Pull requests" action of rex/config/init.lua (Ctrl+Space g), run in Lua with a fake `rex`
// that records each call. Like Rex's own init.lua API, the fake rex.session has no attach.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const REX = path.join(import.meta.dir, "../rex");
const LUA = Bun.which("lua");

// Runs the action once. tab: no Pull requests tab, or one whose terminal shows that title.
function pullRequests(tab: { title: string } | null): string[] {
	if (!LUA) throw new Error("this test needs lua on PATH (brew install lua)");
	const harness = `
local INIT, TITLE = ...
local calls, actions = {}, {}
local function rec(s) calls[#calls + 1] = s end
local windows = {}
if TITLE ~= "" then windows = { { label = "Pull requests", window_id = "w1", focused_block_id = "b1" } } end
rex = {
  log = function() end, exec = function() end, bind = function() end, mode = function() end,
  action = function(a) actions[a.name] = a end,
  layout = { block = function(b) return b end },
  block = { call = function() return nil end },
  client = { queue = function(name, a) rec("queue " .. name .. " " .. tostring(a.window_id)) end },
  call = function(method, a)
    if method == "session.list" then return { sessions = { { session_id = "s1", label = "orchestrator" } } } end
    rec("call " .. method .. " " .. tostring(a.window_id or a.session_id))
    if method == "block.method" then return { title = TITLE } end
    return {}
  end,
  session = {
    view = function(a) return { windows = windows } end,
    new_window = function(a) rec("new_window " .. a.window_label .. " " .. a.layout.options.command[1]); return { window_id = "w2" } end,
  },
}
dofile(INIT)
actions.pull_requests.run({}, {})
print(table.concat(calls, "\\n"))
`;
	const r = Bun.spawnSync([LUA, "-", path.join(REX, "config/init.lua"), tab?.title ?? ""], {
		stdin: Buffer.from(harness),
		env: { HOME: "/home/test", PATH: "/usr/bin:/bin" },
	});
	expect(r.stderr.toString()).toBe("");
	expect(r.exitCode).toBe(0);
	return r.stdout.toString().trim().split("\n");
}

const opens = ["new_window Pull requests /home/test/.config/rex/scripts/rex-prs.sh", "queue session.select w2"];

// Fix baa29ee (#51): the action failed at rex.session.attach, and a tab that came back from a Rex
// restart as a plain shell stayed one.
test("Ctrl+Space g shows the running Pull requests tab", () => {
	expect(pullRequests({ title: "Pull requests" })).toEqual(["call session.attach s1", "call block.method s1", "queue session.select w1"]);
});

test("Ctrl+Space g opens the tab when it is missing", () => {
	expect(pullRequests(null)).toEqual(["call session.attach s1", ...opens]);
});

test("Ctrl+Space g closes a tab that came back as a plain shell, and opens it again", () => {
	expect(pullRequests({ title: "zsh" })).toEqual(["call session.attach s1", "call block.method s1", "call session.close_window w1", ...opens]);
});

// A text guard: init.lua knows the list runs by this terminal title, which rex-prs.sh sets.
test("rex-prs.sh sets the terminal title that init.lua looks for", () => {
	expect(fs.readFileSync(path.join(REX, "config/init.lua"), "utf8")).toContain('local PRS_TAB = "Pull requests"');
	expect(fs.readFileSync(path.join(REX, "scripts/rex-prs.sh"), "utf8")).toContain("]2;Pull requests${ESC}");
});
