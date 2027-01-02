# CODESHELL.md

Guidance for AI assistants (Code Shell, Claude Code, Codex) working in this repository.
`CODESHELL.md` is the primary instruction file; `CLAUDE.md` and `AGENTS.md` are also read as compat aliases (see `packages/core/src/settings/schema.ts`).

## What this repo is

**CodeShell** — a general-purpose AI Agent orchestration framework. The engine is domain-agnostic; "coding" is expressed as a preset, not hardcoded. Design principles: (1) Core First (engine decoupled from domain), (2) Presets over Hardcoding, (3) Secure by Default (permission-gated tools), (4) Long-running Ready (Task/Cron/Sleep/Sub-Agent are first-class).

## Monorepo layout (13 packages)

```
packages/
  link/     @cjhyy/code-shell-link     — framework-independent Link provider manifests and authorization guides.
  core/     @cjhyy/code-shell-core     — engine, tools, hooks, protocol. UI-agnostic, domain-agnostic.
  coding/   @cjhyy/code-shell-capability-coding — optional coding/git/LSP/worktree capability pack.
  pet/      @cjhyy/code-shell-pet      — Pet (Mimi) capability: behavior profile, DelegateWork tool,
                                          projection observer. Loaded by hosts via extension seams.
  optimization-lab/ @cjhyy/code-shell-capability-optimization-lab — private experimental capability;
                  Desktop-only, feature flag optimization_lab defaults off.
  host/     @cjhyy/code-shell-host     — Core-only host capability registry, adapter lifecycle and worker request dispatch.
  session-client/ @cjhyy/code-shell-session-client — private shared Session client state (list, history,
                  sync, inputs, receipts) for desktop, browser and React Native.
  server/   @cjhyy/code-shell-server   — pure-Node remote transport layer (HTTP+WS host, pairing,
                                          passcode, tunnel, rooms, uploads). Extracted from desktop
                                          main; the seed of the future auth-gateway server.
  web/      @cjhyy/code-shell-web      — reusable browser client state/hooks plus the full web/app SPA;
                                          publishes dist/ logic and dist-app/ assets, used by Server
                                          and Desktop's mobile UI.
  tui/      @cjhyy/code-shell-tui      — Ink-based terminal REPL on top of core.
  desktop/  @cjhyy/code-shell-desktop  — Electron client (private, not published).
  browser-devtools/ @cjhyy/code-shell-browser-devtools — private host-neutral browser diagnostics collectors.
  chat/     @cjhyy/code-shell-chat     — standalone multi-channel chat gateway + optional CodeShell integration.
```

Core entry contract: `.` = stable public SDK; `/extension` = capability-package
contract (coding/pet import ONLY this); `/internal` = in-repo host surface
(tui/desktop import host-only helpers from here, never from `.`).

## Session system: one service, many clients

The current goal is a single Session system modelled on Codex App Server. Every
client (Desktop, mobile, Web, TUI) is only a different interface onto it. This is
the target, not the present state: `docs/session-architecture.md` has the full
goal, the verified gaps and the migration order. Apply these rules to any change
that touches Sessions:

- **The Host owns business state.** Lifecycle, execution, queueing, approvals,
  settings, receipts and recovery are decided in the Session service
  (`packages/host`). It arbitrates concurrent operations on one Session.
- **Clients hold a projection plus UI state only**: drafts, scroll position,
  selection. A client never infers a final business state from a timeout, a
  dropped connection or a missing event; it asks the Host.
- **Clients go through `packages/session-client`.** Platform differences stay in
  UI, transport, authentication, device permissions and local storage adapters.
- **Accepted, persisted, running and finished are separate facts.** A send is
  answered at acceptance; its end arrives as a Session event. An unknown outcome
  is looked up by receipt, never resent automatically.
- **Runtimes sit behind an adapter** with the same lifecycle and event semantics.
  Express differences as declared capabilities, not provider checks in clients.
- **Quick Chat happens inside a Session**, like `/btw`. It always belongs to one
  main Session, reads its context, never writes to it or interrupts it, and is
  removed with it. The Host owns that relation; do not treat it as a standalone
  Session in clients.
- **Do not add another copy.** Before writing Session orchestration, state,
  retry or recovery logic in Desktop, Mobile or Server, look for the shared one;
  extend it or move the logic into it. When a change replaces a legacy path,
  migrate its callers and delete it. Keep each entry point's own security checks.
  `bun run lint:session-entries` fails when code sends a Session control request
  from a place that `scripts/session-entry-points.json` does not list. Add an entry,
  with its reason, only when none of the listed senders can do the job. It also
  fails when a client names another protocol write, branches on another engine
  name, or sends a write from a `catch`, a timer or a loop
  (`scripts/session-clients.json`).
- **Verify across clients**: send, stop, approve, queue, simultaneous operations,
  reconnect, process restart, history recovery and Runtime switching must leave
  every authorized client with the same final state.

The acceptance test: a new client should need only its UI, its transport and
authentication, and calls to the Session client. If it would have to reimplement
Session business logic, that logic is in the wrong place.

Migrate step by step and reuse the existing Session client, Host services and
storage. Do not start an unrequested rewrite as a side effect of another task.

## Panel feature ownership

Panel features are plugin-owned. Keep models, dependency versions/installers,
data providers, domain workflows, document schemas, templates, and editing rules
in the independently versioned Panel package. A Panel feature must not require a
new CodeShell branch merely because its model or business logic changes.

Change CodeShell only when an existing interface cannot provide a reusable Host
capability: for example authorized files, package entry handles, process/task
lifecycle, credentials, or capability discovery. Establish the actual gap and
concrete consumers or a system-boundary reason first; ordinary helper reuse
belongs in the Panel SDK/library.
Native tools must run outside the Host process through reviewed interfaces.
If a Host media operation remains, keep its limits and parameters domain-neutral;
voice-reference duration, timeline frame rate, and specific engine choices are
Panel policy. Preserve existing callers while migrating legacy coupled code.

Existing media services are not automatically Host-owned merely because they
are reusable. Separate resource custody and process enforcement from asset
catalogs, progress calculation/UI, cancellation cleanup, and retry/recovery
policy. Put domain behavior in the Panel and ordinary shared implementation in
the Panel SDK; retain only the authority/lifecycle mechanism in the Host.

The API 14 migration is implemented: pure-Node resources, reviewed package entry
grants, bounded process stdin/receipts, selected connection handoffs and Desktop
background tool tasks are generic Host infrastructure. Video Studio's TTS,
FFmpeg/Whisper processing, captions, HyperFrames templates and editing rules now
run in its own package. Desktop `media/` is a legacy custody/document/history
adapter; do not reintroduce media processors there. Resource IDs, the original
scope/storage layout, media URLs and document revisions remain compatible.
Use `availableMethods` and `capabilities.bridge` rather than assuming methods from
an API number. Web advertises its supported subset; full native Panel workflow
adaptation remains separate. See `docs/panel-native-tools.md` and the release
acceptance matrix for implementation evidence versus publication status.

This ownership rule does not merge the existing Panel App and Agent Plugin
package formats or installation registries.

Root package `@cjhyy/code-shell` is the meta package that installs core + tui and exposes the `code-shell` bin.

## Branches, worktrees, and integration

- `main` is the integration/release branch. Before editing, inspect the current
  branch, working-tree changes, and existing worktrees; fetch `origin` and start
  a task branch from the latest `origin/main`. Do not make development commits
  directly on `main`. Merging tested task commits into `main` is expected.
- Use `codex/<scope>/<topic>` for each task, such as
  `codex/desktop/panel-lifecycle` or `codex/docs/branch-workflow`. A scope does not
  get a permanent development branch: each independent change gets its own.
- Panel business changes belong in the separate `codeshell-panel-apps`
  repository, following its root `AGENTS.md`, `CODESHELL.md`, and
  `CONTRIBUTING.md`. Use `codex/<panel-id>/<topic>` there, for example
  `codex/quant-lab/selection-resume`, `codex/video-download/project-storage`, or
  `codex/video-studio/export-colors`; shared Panel infrastructure uses
  `codex/panel-shared/<topic>`. Cross-repository work needs a task branch in each
  affected repository and compatible changes on both sides.
- Concurrent tasks must each use a separate worktree and task branch, including
  tasks for the same Panel. Different branch names in one shared directory do
  not isolate edits. A single task may switch a clean, exclusively owned checkout
  to its task branch before editing. Never switch another active task's checkout.
- Preserve pre-existing changes. If work has already started on `main`, identify
  ownership and move only the current task's changes into its task worktree with
  a reviewed patch or checkpoint. Do not blanket-stash, reset, stage, or commit
  other tasks' files; do not copy an old worktree wholesale onto current `main`.
- Commit only task-owned changes on the task branch. Before integration, refresh
  `origin/main`, resolve conflicts on the task branch, and run checks appropriate
  to the final combined changes. Use a normal merge, fast-forward, or the
  repository's PR workflow; never discard unknown changes with an `ours` merge.
  Honor branch protection. When delivery/merge is authorized, complete that
  workflow without requesting routine confirmation again.
- `main` accepts only commits whose required `ci.yml` checks already passed
  (ruleset "main requires green CI"; force pushes and deletion are blocked).
  Push the task branch and open a PR to trigger the required checks, then use
  the normal protected integration workflow. A `workflow_dispatch` run is
  useful for diagnostics but does **not** satisfy GitHub's required status
  checks, even when all its jobs pass. Verify the exact candidate and its
  eligible checks before a fast-forward push. A merge commit made locally is
  a new commit with no checks: update the task branch and rerun PR checks first.
  See [GitHub's event eligibility rules](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks#checks-from-some-workflow-jobs-are-not-evaluated).
- Integrate through a clean checkout. A dirty primary checkout may only be
  fast-forwarded when all incoming paths are disjoint from existing changes and
  those changes are verified preserved; otherwise leave it untouched and report
  the pending synchronization. Never force-update a branch checked out elsewhere.
- Release only an authorized, verified merged commit. `release.yml` refuses a tag
  whose commit has no passing `ci.yml` run. After integration is
  confirmed, remove the task's clean, unused worktree and merged branch. Keep
  unfinished changes and active tasks; do not remove them merely to reduce the
  worktree count. Installed Panels must not depend on a disposable task worktree.

## Build & Test

```bash
bun install            # bun workspaces (NOT npm/yarn/pnpm)
bun run build          # filter order: link → core → host → pet → optimization-lab → coding → browser-devtools → web → server → tui → chat → build-meta.ts (desktop separate)
bun run dev            # = dev:desktop (launches the Electron app)
bun run dev:tui        # CODE_SHELL_DEV=1 CODESHELL_UI_PERF=1 packages/tui/src/cli/main.ts
bun run test           # CI unit partitions, each in a fresh guarded process (NOT vitest/jest)
bun run test --list    # list partitions; --shard <index> runs one
bun run test:watch packages/core/src/example.test.ts # explicit 1–8 files, isolated HOME
node scripts/run-bun-test-shard.mjs --timeout 30000 tests/example.test.ts # targeted tests
bun run typecheck      # builds dependency declarations, then checks all workspaces + Web SPA
bun run lint           # eslint packages/
bun run lint:engine-bypass  # guard: every internal `new Engine(` must be allowlisted
bun run format         # prettier --write 'packages/**/*.ts'
bun run bench:render   # render benchmarks (tail / streaming / spinner / wheel)
bun run bench:host-stream <new-evidence-dir>  # Desktop: stream + scroll for 20 s, built app
```

Before a Desktop release, run `bun run --cwd packages/desktop build` and then
`bun run bench:host-stream` on a quiet machine. It fails when any native Main
task reaches 16 ms or an input gap reaches 50 ms; keep its `metrics.json` with the
release evidence. External output correctness (`scripts/smoke-external-output-journal.mjs`)
already runs in CI.

`bun run test:package-release` clean-builds the audited packages before packing them.
Run it to completion before starting other checks that read `dist/`, including Desktop
build, workspace typecheck, and SDK/Hub smoke tests; running those concurrently can
observe deleted or partially emitted dependency files.

Use `bun run test` for the CI unit partitions, or the guarded runner for targeted
unit shards. The guarded runner creates a fresh real HOME, application
state and platform config directories, removes inherited provider credentials and
Host configuration, and requires a complete zero-failure JUnit report. Do not run
an ordinary unit suite against the operator's HOME or credentials. Individual
network fixtures must still install their exact-origin guards before Core/worker
imports: HOME isolation is not an OS sandbox or network confinement. Live paid
evaluations use their separate, explicitly authorized workflow.

Interactive `test:watch` requires 1–8 explicit test files. It watches their import
graph in a temporary HOME with provider credentials removed; it is not a completed
acceptance run. Use the guarded runner before reporting a passing check.

## Code Style

- **Prettier**: double quotes, semicolons always, trailing commas (`all`), 2-space indent, 100 print width.
- **ESLint**: unused vars must be prefixed with `_`; `no-explicit-any` is off; `ts-expect-error` needs a ≥3-char description.
- **tsconfig**: `strict: true` but `noImplicitAny: false` — implicit `any` is tolerated.
- **`@/*` path alias** exists only in the desktop renderer/mobile tsconfigs, where it maps to `packages/desktop/src/renderer/*`. Other package code uses package imports or relative paths.

## Architecture Gotchas

- **Package manager is `bun`**, not npm/yarn/pnpm. `preinstall` enforces Node >= 22.13 via `scripts/check-node.cjs`.
- **Browser actions reuse maintained libraries**: Desktop's `src/browser-library/` provides the shared Puppeteer driver for Electron and the Chrome extension; the independent Playwright backend remains available. The legacy CDP driver has been deleted; shared read cursors, text normalization, and screenshot types live in Desktop's `src/browser-library/page-utils.ts`. Keep task grants, revocation, and exact element identity above the transport layer.
- **Browser diagnostics are host-neutral**: `packages/browser-devtools` owns bounded Console/Network collection and DOM/Performance summaries through an injected page adapter, with no runtime dependencies. Core retains the `BrowserInspect` contracts; Desktop owns target selection, permissions, debugger attachment, revocation, and Puppeteer/Playwright adapters. Debugging UI and domain workflows belong in a Panel package.
- **React is pinned to 19.2.6** via root `overrides` — do not upgrade casually.
- **Terminal UI is Ink** (React for CLI). `packages/tui/src/ui/**.tsx` are Ink React components, NOT browser DOM.
- **Core is `packages/core/`** (package name `@cjhyy/code-shell-core`). Coding policy lives in
  `packages/coding/`; hosts compose that package explicitly. There is no `src/core` directory.
- **Root typecheck is a clean-checkout gate**: `bun run typecheck` first builds package declaration
  boundaries, then checks all 13 workspace packages, including Desktop's main/preload/renderer/mobile
  configs and the standalone Web SPA. `bun run typecheck:workspaces` is the faster no-emit-only pass
  when dependency packages are already built.
- **Hard ESLint guardrails** (in `eslint.config.js`):
  - `packages/core/**` MUST NOT import `@cjhyy/code-shell-tui` (core is UI-agnostic).
    Core may consume the dependency-free `@cjhyy/code-shell-link` public provider
    contract; other product/Host workspace dependencies and private Link entries
    remain forbidden.
  - `packages/desktop/src/renderer/**` may runtime-import only the reviewed browser-safe
    `@cjhyy/code-shell-core/browser/panel-app-runtime`, `@cjhyy/code-shell-core/browser/session`,
    `@cjhyy/code-shell-pet/browser` and `@cjhyy/code-shell-web` entries.
    Everything else must cross `window.codeshell.*`; type-only imports remain allowed.
  - `packages/coding/**` and `packages/pet/**` MUST NOT import `packages/desktop` or Electron,
    tests included. `@cjhyy/code-shell-core/extension/host` is reserved for
    `coding/src/external-runtimes/host` and `pet/src/host`; see
    [docs/host-ownership-extraction.md](docs/host-ownership-extraction.md).
- **Custom ESLint runtime-safety rules are active** for TUI renderer production code:
  `no-sync-fs`, `no-top-level-side-effects`, `no-top-level-dynamic-import`, `no-process-exit`,
  `no-process-cwd`, and `no-process-env-top-level`. A suppression needs a local reason.
- **`sync-models.ts` exists** at `scripts/sync-models.ts` but is NOT run automatically by `bun run build`. Run it manually to refresh OpenRouter model data (`bun run scripts/sync-models.ts`).
- **Markdown rendering stacks differ**: Desktop uses `react-markdown + remark-gfm + rehype-highlight` (streaming phase uses plain/pre without live parse); TUI uses `marked + marked-terminal`. Don't assume they render identically.
- **MCP servers may be project-scoped**: `SettingsManager` defaults to `project` scope and reads `${cwd}/.code-shell/settings.json` + `.local.json`. It does NOT read `~/.code-shell/settings.json` unless explicitly configured. Local-first is the intended pattern.
- **Synchronous file locks must not block an asynchronous holder in the same process.**
  Keep bounded read-modify-write work synchronous while a shared directory lock is held.
  If the operation must await, every competing acquisition on that path needs bounded,
  nonblocking retries; a blocking retry can stall the holder's I/O and heartbeat until
  its own live lock is mistaken for stale. Do not suppress compromised-lock errors.
- **Plugin env-var rewrite is deliberate**: `packages/core/src/plugins/varRewrite.ts` rewrites Claude-specific root/data variables to `CODESHELL_PLUGIN_ROOT` / `CODESHELL_PLUGIN_DATA` in plugin files at install time. Hook processes expose the CodeShell names plus the Codex-compatible `PLUGIN_ROOT` / `PLUGIN_DATA` aliases, but deliberately strip the Claude names so plugins do not misdetect the host.

## Where to put things

- **Roadmap TODOs** → root `TODO.md` (unfinished work grouped by scope and size). There is no `todo/` directory for roadmap items.
- **In-progress design drafts** → `docs/todo/*.md`.
- **Test files** → `tests/` and `packages/*/src/**/*.test.ts`.
- **Generic prompt sections** → `packages/core/src/prompt/sections/*.md`; domain prompt sections belong
  to their capability package (for example `packages/coding/src/prompt/coding.md`).

## Known Architecture Debt (context only, not asks)

- **`engine.ts` remains a large orchestrator.** Its old `core → tool-system → engine` type cycle is already broken and shared engine types have moved out; keep future extraction incremental and preserve the protocol construction guard.
- **Arena has been deleted** (2026-11-10). Do not add its imports, built-ins, settings, or fixed RPC queries back into core.
- **Pet is likewise out of core** (`packages/pet`): the Mimi behavior profile, DelegateWork tool and projection state machine ride the generic extension seams (`RunBehaviorProfile`, `catalogTools`, `createProtocolObserver`, `validateRunParams`, `hiddenSessionKinds`). Do not add pet literals back into engine/protocol; the only sanctioned residue is the deprecated `petRuntimeContext`/`petWorkspaces`/`petWorkDelegation` wire aliases and the two projection method-name strings in `Methods`. The desktop worker loads pet via `CODE_SHELL_CAPABILITY_MODULES`.
- **Plugin SessionStart hooks are wired** and receive `source: "startup" | "resume"`; plugin `SKILL.md` files still are not auto-injected unless a hook emits messages or the model invokes the `Skill` tool.
- **Plugin approval covers the version that was downloaded.** Installing or updating records the digest of every file under the install path (`plugins/pluginTreeDigest.ts`); command hooks, plugin MCP servers and native entries run only for an approved plugin, and a new download needs approval again unless it is byte-identical to an approved one (an install or update from a local directory keeps its approval). Local edits to scripts retain that installation approval. MCP declarations additionally require a match with the exact declaration approved by the user, including after local edits and directory updates. Desktop and terminal approval requests must match the MCP and hook review shown to the user. There is no legacy pass: a record without digests is pending.
- **Native plugin code never runs in the worker process.** A plugin with `.codeshell-plugin/plugin.json` (schemaVersion 2) runs its entry in a child process of the agent worker (`packages/core/src/plugin-runtime/`), from a read-only snapshot of its files taken when it starts, only in the Desktop worker, and only for approved plugins; the `native_plugins` flag is on by default and turns them all off when set to `false` (see `docs/native-plugins.md`). Its generated module may contribute tools, presets, preset extensions, prompt sections, dynamic context and hooks only — never protocol surface, activators or services. Plugin API 1 is not a sandbox: the process has the user's permissions.

## Commit Style

Conventional commits: `feat:`, `fix:`, `style:`, `refactor:`, `test:`, `chore:`, `docs:`, optional scope in parens (e.g. `feat(desktop): ...`, `feat(ui): ...`, `feat(goal): ...`).

## Job Hunt HQ

- 求职资料的权威入口是 `career-data/`；面板快照是根目录的 `job-hunt-panel.json`。
  两者都是本地个人数据，已在 `.gitignore` 中排除（只保留 `career-data/jd/README.md`
  这类模板说明），所以全新 checkout 下它们是空的 —— 下面是处理这些数据的约定，
  不是仓库里存在的内容。
- 当前代码库可以作为项目证据，但只有 Git 作者归属一致且实际 diff 已核验的 Commit 才能支持个人贡献。
- 目标岗位、工作经历、联系方式、指标和个人职责必须来自本人填写或可核验 Source；禁止从项目介绍中猜测。
- 先维护方向级 Base Resume，再从它派生 JD Variant。公开简历与内部 `.evidence.json` 证据账本分开保存。
- 面板生成的岗位、简历、题库、调研和复盘应写回 `job-hunt-panel.json`，原始 JD 可放入 `career-data/jd/`。
