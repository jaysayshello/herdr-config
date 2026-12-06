# herdr-config

This repo contains my configuration for [Herdr](https://herdr.dev), an app that runs AI agents in terminals. It has the configuration for macOS, for Windows with WSL, for Omarchy (Linux), and for the Rex app.

## Install

You must have Herdr and `jq` on the computer. To get `jq`, use `brew install jq` on macOS or `sudo apt install jq` in WSL. Omarchy has `jq` already; install Herdr's terminal and desktop apps with `omarchy install ai herdr`.

Do these steps in a terminal. On Windows, use a WSL terminal. Run only the script for your system.

```sh
git clone https://github.com/jaysayshello/herdr-config
cd herdr-config
./install-macos.sh      # on macOS
./install-windows.sh    # on Windows, in WSL
./install-omarchy.sh    # on Omarchy
```

Each script stops if you use it on the wrong system. The scripts do not delete live files. Before a script replaces a file, it keeps a copy of the old file in `~/.local/state/herdr-config/backup-<time>/`. After the first install, start each Claude Code session again to load the Herdr hook.

- Add `--files-only` to copy only the files, without changes to launchd, systemd or the focus link handlers.
- Set `HERDR_ORCHESTRATOR=<folder>` to use a different orchestrator folder. On macOS, `REX_ORCHESTRATOR=<folder>` does the same for Rex.
- Set `HERDR_APP_HOME=<folder>` to use a different Herdr app folder.

## Where the files go

| Repo folder | Live folder |
|---|---|
| `herdr-app/` (macOS desktop app) | `~/.config/herdr-app/` |
| `herdr/` (terminal app) | `~/.config/herdr/` |
| `omarchy/herdr/config.toml` (terminal app on Omarchy, with `herdr/scripts/`) | `~/.config/herdr/` |
| `herdr-app/` without Beads, with `omarchy/herdr-app/keys.json` and the AI usage panel (`windows/herdr-app/mods/t3-usage/main.js` with `omarchy/herdr-app/mods/t3-usage/`) (desktop app on Omarchy) | `~/.config/herdr-app/` |
| `omarchy/herdr-app/herdr-focus.desktop` (the focus link handler on Omarchy) | `~/.local/share/applications/` |
| `windows/wsl/omp-resume.bash` (on Omarchy) | `~/.config/herdr-omarchy/`, sourced from `~/.bashrc` |
| `windows/herdr-app/` (Windows desktop app, read `windows/README.md`) | `C:\Users\<me>\.config\herdr-app` |
| `windows/wsl/` | `~/.config/herdr-wsl/` and `~/.config/systemd/user/` in WSL |
| `omp/extensions/`, `omp/launchagents/` | `~/.omp/agent/extensions/`, `~/Library/LaunchAgents/` |
| `omp/config.yml` (the omp settings that cut clutter in agent replies) | Add its settings to `~/.omp/agent/config.yml` by hand. The install scripts do not copy it, because it would replace the other omp settings on that computer. |
| `orchestrator/.omp/` | `~/Projects/herdr-orchestrator-2026-11-08/.omp/` |
| `claude/hooks/` | `~/.claude/hooks/` (the script also adds the hook to `~/.claude/settings.json`) |

## Omarchy

`install-omarchy.sh` installs the same setup as the Mac, one to one, without the Beads panel, and with the AI usage panel from Windows.

- Desktop app: the files in `herdr-app/` (layout, mods, scripts, settings, theme). The installer removes the `beads` node from the layout and skips `mods/t3-beads`. The keys are in `omarchy/herdr-app/keys.json`: the Mac's actions on Linux keys, as on Windows (`ctrl-shift` in place of `cmd`). `alt-1` to `alt-9` select a space; `ctrl-1` to `ctrl-9` go to the terminal program. `tests/keys.test.ts` checks that every Mac action is bound.
- AI usage panel: the Windows panel (`windows/herdr-app/mods/t3-usage/main.js`), above the sidebar footer. On Linux it runs `omarchy/herdr-app/mods/t3-usage/collect-usage.mjs` with Node in place of the PowerShell collector. The collector gives the same data. It reads `~/.claude/projects` and `~/.codex/sessions`, or the folders in `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. It gets the live Claude limits from the `claude` command, through Omarchy's agent account wrapper. It gets the live OpenAI limits from `codex app-server`, if Codex is installed. It gets the API cost from `ant`, with ant's own sign-in only (no stored Admin key). For the status-line record, use `node ~/.config/herdr-app/mods/t3-usage/capture-claude-quota.mjs` as the `statusLine` command. Press `ctrl-shift-u` to show or hide the panel. `tests/usage-collector.test.ts` checks the collector.
- Alerts: `scripts/herdr-alert.sh` shows each Herdr notification as an Omarchy desktop notification. A click brings Herdr forward and runs the alert's action. The Mac's peon-ping overlay is macOS only.
- Focus links: `herdr-focus.desktop` opens `herdr-focus://` links with `scripts/herdr-focus.sh`. Hyprland brings the Herdr window forward.
- Pull requests panel: `c` copies with `wl-copy`, and `Enter` opens the PR with `xdg-open`. The panel shows the PRs of every account that `gh auth status` lists, so `gh auth switch` does not change the list. Each PR's actions use the account that found it. The work orgs' IP allow lists refuse this computer, so it leaves them out: list them in `~/.config/herdr-app/t3-prs.local.json` as `{"skipOrgs": ["<org>"]}`. That file stays on the computer, out of this repo; without it, the panel lists the PRs of every org, as on the Mac.
- Terminal app: `omarchy/herdr/config.toml` has the same keys and panels as `herdr/config.toml`, plus Omarchy's settings: the terminal's theme, the window title that Hyprland shows, and no update check, because pacman updates Herdr. `ctrl+r` needs `socat` or `nc`.
- omp: the same extensions, orchestrator and per-terminal session resume (`windows/wsl/omp-resume.bash`, from `~/.bashrc`). pacman updates omp, so there is no update job.
- Claude Code: the `claude/` hook, as on the Mac, for the desktop app. Herdr's own integration (`herdr integration install claude`) reports Claude's state in the terminal app.

Hyprland sees keys before Herdr does. In my [dotfiles](https://github.com/jaysayshello/dotfiles):

- `super+w`, `super+t` and `super+n` close a tab, open a tab and make a space in the desktop app, like `cmd` on the Mac.
- In the desktop app, `ctrl+a` and `ctrl+d` go to the app, as on the Mac. In the terminal app, they move between Herdr panes first and then to the next window (`omarchy/hypr/scripts/focus-pane-or-window.sh`).
- `ctrl+shift+a/s/w/d` move a floating window and go to the app when the window is tiled.
- `alt+h` and `alt+l` change the window focus, the same as skhd on the Mac.
- `alt+shift+arrows` stay Hyprland's. Swap panes with `ctrl+h/j/k/l`.

## Features

- Pull requests panel (`t3-prs`): shows the CI state, approvals and comments of each PR. Right-click a PR to copy it, merge it, close it, change it to Ready or Draft, or ask for a fix agent. Press `cmd-alt-p` on macOS or `ctrl-shift-g` on Windows and Omarchy to move the keyboard into the list, and `ctrl-d` or `Esc` to go back to the pane. From the leftmost pane, `ctrl-a` goes back into the list, on the row you left. In the list, use the arrow keys to move, `Enter` to open a PR or fold a group, and `[` and `]` to fold and open a group. `Space` opens a quick view of the PR in the middle of the window, with its title, description and changed files; `Esc` or `Space` closes it. Each action has its own key, in the list and in the quick view: `c` to copy, `d` to change Ready or Draft, `t` to merge, `f` to ask for a fix agent and `x` to close. `t` merges a PR that is approved, or that is in a repo that needs no review, when GitHub permits the merge; otherwise it says why not. The confirm dialog opens at once, and a confirmed merge moves the PR under Merged right away, with a spinner until GitHub answers; if the merge fails, the PR moves back. For a Terraform PR that Atlantis plans, `t` comments `atlantis apply` instead of a merge. `r` refreshes. The bottom of the list shows the keys of the row.
- Beads panel (`t3-beads`): shows the [beads](https://github.com/gastownhall/beads) progress of the space. Press `cmd-alt-b` on macOS or `ctrl-shift-i` on Windows to show or hide it. Omarchy does not have it. On Windows, `bd` must be installed where the space runs (in WSL for WSL spaces).
- Spaces list (`t3-spaces`): shows each space with a picture and the status of its agents.
- Orchestrator (`orchestrator/.omp/`): an omp session that sends tasks to the other terminals and reports the results.
- Remote workers (`herdr_remote`): when you ask the orchestrator for a remote worker, it runs the task with `claude -p` in a new remote agent sandbox, reports the answer, and deletes the sandbox. It needs a sandbox CLI with the `agent run`, `agent exec`, `agent open` and `agent delete` commands. Put its path in `~/.config/herdr-remote/config.json`, outside the repo: `{"cli": "<path>", "expiry": "4h", "max_running": 3}`. Without this file, the orchestrator has no `herdr_remote` tool.
- `/claude` and `/omp`: orchestrator commands that change idle and done terminals from omp to Claude Code, and back.
- `/reload`: an orchestrator command that starts each idle or done omp session again.
- PR fix agents: when a PR changes from draft to ready, an agent fixes its Compass and Semgrep findings. `f` in the Pull requests panel starts one at once, and that agent also resolves merge conflicts with the base branch (with a merge, not a rebase) and fixes other bots' review comments. In a repo of your own GitHub account there is no Compass or Semgrep, so the agent only resolves conflicts and fixes bot comments.
- Focus links: a click on a `herdr-focus://` link shows its terminal and pulses its border green. On macOS, `Herdr Focus.app` opens the link. On Windows, `scripts/herdr-focus.ps1` opens it. On Omarchy, `herdr-focus.desktop` opens it.
- Clear the prompt (`omp/extensions/esc-clear.ts`): press `Esc` twice in half a second to clear the text in the omp prompt. Press `Up` to get it back.
- AI usage panel (`t3-usage`, Windows and Omarchy): shows the Claude and OpenAI token use and limits. Press `ctrl-shift-u` to show or hide it.
- Rex (`rex/`, macOS): the same keys and orchestrator for the Rex app. Read `rex/README.md`.

## Make a change

CAUTION: Do not edit the live files. The next install replaces them with the repo files.

1. Change the files in the repo on a new branch.
2. Run `./install-macos.sh`, or run `./install-windows.sh` in WSL, or `./install-omarchy.sh` on Omarchy.
3. Make sure that Herdr shows the change. Herdr loads changes to mods, layouts and `keys.json` in approximately 1 second.
4. Run `tests/run.sh`, then open a pull request. `tests/run.sh --fast` runs the fast tests in a few seconds, and `tests/run.sh` runs all the tests.

This repo is public. Do not put work names, tokens, internal URLs, account IDs or email addresses in it. For the performance tests, read `bench/README.md`. The pictures in `herdr-app/mods/t3-spaces/wizards/` are Dungeon Crawl Stone Soup tiles (CC0).
