# @cjhyy/code-shell-tui

Terminal UI for [`code-shell`](https://github.com/cjhyy/codeshell) — an Ink-based REPL and headless CLI on top of [`@cjhyy/code-shell-core`](https://www.npmjs.com/package/@cjhyy/code-shell-core).

This package owns the `code-shell` terminal client: the interactive REPL, the React/Ink render layer, themes, key bindings, slash commands, and the CLI subcommands. It imports the core engine; the core has no terminal dependencies.

## Install

```bash
npm install -g @cjhyy/code-shell-tui
# or run without installing
npx @cjhyy/code-shell-tui
```

Most users install the meta package [`@cjhyy/code-shell`](https://www.npmjs.com/package/@cjhyy/code-shell) instead, whose `code-shell` bin loads this CLI. Installing this package directly gives you the same `code-shell` binary.

Requires Node ≥ 22.13 and an ESM-capable runtime.

## Usage

```bash
# Interactive REPL (default — terminal-coding preset)
code-shell

# Run the general orchestrator preset
code-shell --preset general

# One-shot / headless execution
code-shell run "summarize the changes in this repo and list follow-ups"
```

### Subcommands

| Command | Purpose |
| --- | --- |
| (default) | Interactive Ink REPL |
| `run` | Execute a single task (headless). Reads the task from stdin if omitted and piped. |
| `repl` | Interactive REPL mode (the default when no subcommand is given). |
| `sessions` | List recent sessions. |
| `runs` | List and inspect long-running automation runs. |
| `trust [path]` | Trust a project so that its own settings take effect; `--untrust` sets it to view only. |
| `plugin` | Manage installed plugins: `install`, `list`, `update`, and `uninstall`. |
| `link status [provider]` | Check saved Link connections and local CLI login; add `--json` for structured output. |

Skill management and the model registry are surfaced **inside** the REPL (slash commands, `@`-mentions) and in the desktop app, rather than as top-level CLI subcommands.

### Link status

```bash
code-shell link status
code-shell link status github
code-shell link status github --json
```

Status works without a model connection and does not log in, install tools, or change configuration. It reads user and project connection metadata and checks supported local CLIs. A saved connection marked `ready` has usable metadata; status does not revalidate its token or account binding. `LinkAction` checks access when it runs.

Saved Link availability and CLI authentication appear separately: an unreadable stored credential does not mean `gh` is logged out, and an authenticated CLI does not prove a saved Link action is usable. The terminal process may be unable to decrypt credentials saved by the desktop app; that limitation is reported alongside the CLI result. A successful query exits normally even when a provider is disconnected; scripts should inspect the JSON status fields.

### Interactive features

- Fullscreen (alt-screen) or flow mode (`/fullscreen off`, or `CODESHELL_FULLSCREEN=0`)
- Slash commands with auto-complete and usage hints
- `@`-mention file / skill search
- `Shift+Tab` cycles permission modes. The footer shows the mode confirmed by the active session. Use `/permissions` for the full list. An explicit `--permission-mode` overrides the saved `permissions.defaultMode`. Without either, the interactive terminal and `run` use `acceptEdits`. A one-shot `run` declines requests that need a human answer.
- Vim editing (`/vim on`, then Esc for Normal, `i` for Insert, `v` for Visual and `/vim off` to disable), input history
- Every launch and every `/clear` starts a new session. `/resume` lists earlier terminal sessions, and `code-shell --resume <id>` opens one directly (`/sid` prints the current id)
- Transcript browsing and cost/usage reporting

## Configuration

Preset and tool selection come from `~/.code-shell/settings.json` (with project-level overrides under `<cwd>/.code-shell/`):

```json
{
  "agent": {
    "preset": "general",
    "enabledBuiltinTools": ["LSP"],
    "disabledBuiltinTools": ["WebSearch"],
    "appendSystemPrompt": "Prefer long-horizon planning."
  }
}
```

Settings in a project's own `.code-shell/` folder can start commands, choose the model and lift restrictions, so they take effect only once you trust the project. The interactive terminal lists what a project sets and asks the first time. `run`, `runs` and piped input cannot ask: they leave those settings out and say so on stderr. Your decisions are shared with the desktop app.

```bash
code-shell trust                            # trust the project in the current folder
code-shell trust path/to/project --untrust  # set a project to view only
code-shell run --trust-project "..."        # use its settings this time only
```

### Environment flags

- `CODESHELL_FULLSCREEN=0|false|off` — start in flow mode instead of fullscreen.
- Stream idle watchdog is enabled by default: it aborts an LLM stream idle for `CODESHELL_STREAM_IDLE_TIMEOUT_MS` ms (default `90000`) and retries via the engine's `withRetry` policy (capped by `CODESHELL_STREAM_WATCHDOG_RETRIES`, default `2`). Set `CODESHELL_ENABLE_STREAM_WATCHDOG=0` to opt out.
- `CODE_SHELL_HOME` — relocate the `~/.code-shell` state directory (sessions, settings, memory).

## Relationship to other packages

- **[`@cjhyy/code-shell-core`](https://www.npmjs.com/package/@cjhyy/code-shell-core)** — the headless engine this CLI drives. Embed it directly for non-terminal hosts.
- **[`@cjhyy/code-shell`](https://www.npmjs.com/package/@cjhyy/code-shell)** — meta package; re-exports core and ships the `code-shell` bin that loads this CLI.

## Stability

Pre-1.0 — APIs and CLI flags may change between minor versions. See [CHANGELOG.md](https://github.com/cjhyy/codeshell/blob/main/CHANGELOG.md) in the monorepo.

## License

MIT © maki maki.
