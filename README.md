# herdr-config

This repo contains my configuration for [Herdr](https://herdr.dev), an app that runs AI agents in terminals. It has the configuration for macOS, for Windows with WSL, for Omarchy (Linux), and for the Rex app.

## Install

You must have Herdr and `jq` on the computer. To get `jq`, use `brew install jq` on macOS or `sudo apt install jq` in WSL. Omarchy has Herdr and `jq` already.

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
| `windows/herdr-app/` (Windows desktop app, read `windows/README.md`) | `C:\Users\<me>\.config\herdr-app` |
| `windows/wsl/` | `~/.config/herdr-wsl/` and `~/.config/systemd/user/` in WSL |
| `omp/extensions/`, `omp/launchagents/` | `~/.omp/agent/extensions/`, `~/Library/LaunchAgents/` |
| `omp/config.yml` (the omp settings that cut clutter in agent replies) | Add its settings to `~/.omp/agent/config.yml` by hand. The install scripts do not copy it, because it would replace the other omp settings on that computer. |
| `orchestrator/.omp/` | `~/Projects/herdr-orchestrator-2026-11-08/.omp/` |
| `claude/hooks/` | `~/.claude/hooks/` (the script also adds the hook to `~/.claude/settings.json`) |

## Omarchy

Omarchy ships the Herdr terminal app, not the desktop app, so `install-omarchy.sh` installs only the terminal app's config and scripts. `omarchy/herdr/config.toml` has the same keys and panels as `herdr/config.toml`, plus Omarchy's settings: the terminal's theme, the window title that Hyprland shows, and no update check, because pacman updates Herdr. Herdr's own Claude Code integration (`herdr integration install claude`) reports Claude's state, so the script does not install `claude/`. `ctrl+r` needs `socat` or `nc`.

Hyprland takes `ctrl+a`, `ctrl+d`, `alt+h` and `alt+l` before Herdr sees them. In my [dotfiles](https://github.com/jaysayshello/dotfiles), `ctrl+a` and `ctrl+d` move between Herdr panes first and then to the next window (`omarchy/hypr/scripts/focus-pane-or-window.sh`). `alt+h` and `alt+l` change the window focus, the same as skhd on the Mac.

## Features

- Pull requests panel (`t3-prs`): shows the CI state, approvals and comments of each PR. Right-click a PR to copy it, merge it, close it, change it to Ready or Draft, or ask for a fix agent. Press `cmd-alt-p` on macOS or `ctrl-shift-g` on Windows to move the keyboard into the list, and `ctrl-d` or `Esc` to go back to the pane. From the leftmost pane, `ctrl-a` goes back into the list, on the row you left. In the list, use the arrow keys to move, `Enter` to open a PR or fold a group, and `[` and `]` to fold and open a group. `Space` opens a quick view of the PR in the middle of the window, with its title, description and changed files; `Esc` or `Space` closes it. Each action has its own key, in the list and in the quick view: `c` to copy, `d` to change Ready or Draft, `t` to merge, `f` to ask for a fix agent and `x` to close. `t` merges a PR that is approved, or that is in a repo that needs no review, when GitHub permits the merge; otherwise it says why not. The confirm dialog opens at once, and a confirmed merge moves the PR under Merged right away, with a spinner until GitHub answers; if the merge fails, the PR moves back. For a Terraform PR that Atlantis plans, `t` comments `atlantis apply` instead of a merge. `r` refreshes. The bottom of the list shows the keys of the row.
- Beads panel (`t3-beads`): shows the [beads](https://github.com/gastownhall/beads) progress of the space. Press `cmd-alt-b` on macOS or `ctrl-shift-i` on Windows to show or hide it. On Windows, `bd` must be installed where the space runs (in WSL for WSL spaces).
- Spaces list (`t3-spaces`): shows each space with a picture and the status of its agents.
- Orchestrator (`orchestrator/.omp/`): an omp session that sends tasks to the other terminals and reports the results.
- Remote workers (`herdr_remote`): when you ask the orchestrator for a remote worker, it runs the task with `claude -p` in a new remote agent sandbox, reports the answer, and deletes the sandbox. It needs a sandbox CLI with the `agent run`, `agent exec`, `agent open` and `agent delete` commands. Put its path in `~/.config/herdr-remote/config.json`, outside the repo: `{"cli": "<path>", "expiry": "4h", "max_running": 3}`. Without this file, the orchestrator has no `herdr_remote` tool.
- `/claude` and `/omp`: orchestrator commands that change idle and done terminals from omp to Claude Code, and back.
- `/reload`: an orchestrator command that starts each idle or done omp session again.
- PR fix agents: when a PR changes from draft to ready, an agent fixes its Compass and Semgrep findings. `f` in the Pull requests panel starts one at once, and that agent also resolves merge conflicts with the base branch (with a merge, not a rebase) and fixes other bots' review comments. In a repo of your own GitHub account there is no Compass or Semgrep, so the agent only resolves conflicts and fixes bot comments.
- Focus links: a click on a `herdr-focus://` link shows its terminal and pulses its border green. On macOS, `Herdr Focus.app` opens the link. On Windows, `scripts/herdr-focus.ps1` opens it.
- Clear the prompt (`omp/extensions/esc-clear.ts`): press `Esc` twice in half a second to clear the text in the omp prompt. Press `Up` to get it back.
- AI usage panel (`t3-usage`, Windows): shows the Claude and OpenAI token use and limits. Press `ctrl-shift-u` to show or hide it.
- Rex (`rex/`, macOS): the same keys and orchestrator for the Rex app. Read `rex/README.md`.

## Make a change

CAUTION: Do not edit the live files. The next install replaces them with the repo files.

1. Change the files in the repo on a new branch.
2. Run `./install-macos.sh`, or run `./install-windows.sh` in WSL, or `./install-omarchy.sh` on Omarchy.
3. Make sure that Herdr shows the change. Herdr loads changes to mods, layouts and `keys.json` in approximately 1 second.
4. Run `tests/run.sh`, then open a pull request. `tests/run.sh --fast` runs the fast tests in a few seconds, and `tests/run.sh` runs all the tests.

This repo is public. Do not put work names, tokens, internal URLs, account IDs or email addresses in it. For the performance tests, read `bench/README.md`. The pictures in `herdr-app/mods/t3-spaces/wizards/` are Dungeon Crawl Stone Soup tiles (CC0).
