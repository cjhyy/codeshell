# Panel Apps v1

CodeShell has two independent extension systems:

| System       | Purpose                                                             | Manifest                                                           | Install root                    | Registry                                  |
| ------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------- | ----------------------------------------- |
| Agent Plugin | Adds Skills, Agents, Commands, Hooks, MCP, and automation templates | `.codex-plugin/plugin.json` plus optional CodeShell agent metadata | `~/.claude/plugins`             | Plugin catalog                            |
| Panel App    | Adds one sandboxed Desktop application                              | `.codeshell-panel/panel.json`                                      | `~/.code-shell/panel-apps/<id>` | `~/.code-shell/panel-apps/installed.json` |

A Panel App is not a contribution inside an Agent Plugin. Installing, enabling,
updating, or uninstalling one system never changes the other system. The Panel
App installer rejects packages containing `.codex-plugin`, `.claude-plugin`,
`.codeshell-plugin`, `.mcp.json`, `skills`, `agents`, `commands`, or `hooks`.
The normal Plugin installer rejects `.codeshell-panel/panel.json`.

## Feature ownership

Panel functionality belongs to the independently versioned Panel package. A
model, installer, provider, template, workflow, or editor rule must not become a
new Desktop/Core branch merely to serve one Panel. Native Panel tools run in
separate processes through reviewed generic interfaces.

Host changes need evidence of a missing reusable capability; first check the
existing process, app-data, workspace, media, Agent Task, and credential surfaces.
Reusable client-side scheduling, event parsing, and installation helpers belong
in a Panel SDK/library. Only Host-enforced authority or lifecycle changes belong
in CodeShell. Domain-neutral APIs may still impose explicit resource budgets,
but a particular voice model's input length or an editor's fixed frame rate is
Panel policy.

Reusing an existing media service does not establish its ownership. Asset
catalogs, generation stages/progress, cleanup, and retry/recovery policy belong
to the Panel or shared SDK. The Host retains generic resource custody, event
transport, process termination/exit confirmation, and any explicitly supported
durable-task mechanism; it must not infer business retry safety or run bundled
Panel processors in its own process.

Current gaps, legacy coupling, and the proposed sequence are recorded in the
[Panel/Host capability audit](todo/panel-plugin-host-capability-audit-2026-09-12.md).

## Desktop startup and terminal access

To prepare local data without opening a tab, expand a supported app under
**+ → Startup settings** and enable **Preload in background on startup**.
Desktop uses the selected or most recent eligible local conversation in each
trusted project. Projects without any conversations use the welcome screen’s
project root and have no Session ID. Desktop staggers up to eight hidden views
per window without creating a conversation or running a terminal. Opening the
matching panel in the same workspace reuses its view. Closing the tab releases it. Re-enable
preloading after replacing the package.

A singleton package opts into this option with `app/panel-startup.json`
containing `{"schemaVersion":1,"preload":"local"}`. The marker grants no
permissions. Main checks the project binding, trust and package digest, and
limits the standby bridge to local reads within the app's existing permissions.
Use `context.visible` to defer mutations, credential access and heavy work
until first shown. Keep the initial view usable while revalidating old data.
Interactive consoles, startup tabs and background services are independent.

In the dock, select **+ → Startup settings** to manage the active project's
enabled apps together. In a local conversation, press **⌘K** or **Ctrl+K**
and search for `Panel startup` to focus the settings search directly.
Desktop shows panel tabs and their startup switches first. To configure
the separate `code-shell` launch screen, select **Terminal startup** above
the list. This moves focus to the settings below the panels without
changing the selection or running a command.
When several panels match, **Open** and **Run CLI** control the view and
console independently. Only a panel with an interactive console can show a
CLI switch. When a filter matches only graphical panels, Desktop hides the
CLI column and **Terminal startup**. Clear the filter to return to the full
list and any unsaved terminal selection.
Extensions still lets you clear a saved terminal preference after its package
has been removed. The headings count the enabled switches in the
filtered list. The CLI count shows `…` while checking preferences and `?` if
a read fails. Use **Review** in the heading to move between unavailable,
outdated or damaged CLI settings. It only focuses a row. Refresh a failed
read there, or check the version before enabling startup again.
Select a name for detailed settings
and any background services. Filter by name, package ID or version. Type
`CLI` for panels with a console, `service` for panels with a background
service, or a service name such as `market-feed`. The overview lists declared
services. Expand a row to check the current process status. A single match
shows all its settings. Escape clears the filter and a second Escape returns
to the original launcher search.

For an installed interactive console, **Open CLI menu** takes you to
Terminal with that exact panel ID selected as a filter. Return to an existing
tab (including the current one) or check the installed version before
starting another. Opening this menu can open the dock's ordinary shell. It
does not run a panel command or change startup preferences. Select **+**
to return to the settings tab with its filter and unsaved choice intact.
Only the desktop dock offers this shortcut.

In either launcher search box, press ↓ or ↑ to
focus the first or last result. Use Home or End to jump between the ends
of the list, Tab for the switches, and Escape to return to the search field
without clearing it. The same
controls appear in Extensions. They do not create Sessions or expand the guest bridge.

- **Open panel on startup** is a device-local, per-project opt-in. The dock's
  **+** launcher shows the same switch on each installed panel. Type a name
  and press Enter when only one result remains to open it immediately. When a local
  conversation is ready, Desktop checks trust and the current authorized catalog,
  then adds the chosen tabs once per project per window. Existing tabs and the
  user's active selection take precedence. The selected views can open while
  Desktop checks the independent CLI approvals. Closing a tab does not reset
  this preference. The ordinary tab restore rules still apply.
  To use the views immediately, choose **Open now** beside **Startup settings**.
  It opens only the opted-in views in the current results, reuses existing tabs
  and selects the starred view when it matches. The launcher keeps its filter.
  Opening views does not launch a console. On-demand services still follow
  their normal lifecycle.
- **Run CLI at desktop startup** is a separate opt-in for each approved package.
  When the first trusted local conversation in that project is ready, Desktop
  starts those consoles once per window with local user permissions. An existing
  terminal tab for that app is reused. If all 20 terminal tabs are in use,
  a notice lists skipped apps. Close a tab and use **Panel CLI** to open one
  manually. Dismissing the notice leaves your preferences unchanged.
  The active panel keeps focus. Changing the setting leaves running processes
  alone. Use `:quit` to stop one. Reconfirm after changing the installed package
  or replacing the project directory. These settings do not start CodeShell
  at OS login or affect the startup screen of the `code-shell` command.
- **Copy interactive CLI command** appears when the selected installed package
  supplies a regular file at `app/tools/console.mjs`. Main rechecks the project,
  trust, binding and package revision on click. Copying puts a command on the
  clipboard for manual use with a local Node runtime and user permissions.
  Reopen the terminal after switching projects or updating the package.
  In Desktop, a panel can check `context.capabilities.packageAssets.hasConsole`
  before showing instructions. A false value means the installed package
  lacks an interactive entry, even if it bundles other command-line tools.
  Older hosts may omit this hint. It grants no execution permissions.
- **Background services** are available for declared services on supported
  platforms. Off stops the service. On demand starts it while attached and
  observes its configured grace period. Always requests an immediate start
  and restores eligible services when the Host next starts. A restored tab
  can attach normally. Controls show the Host-confirmed desired mode and
  runtime phase separately. Changes use the displayed desired revision and
  package revision, and an uncertain reply triggers a read without a second
  write. This control never edits service-specific configuration.

### Open a panel from the keyboard

With an existing local conversation selected, press **⌘K** on macOS or
**Ctrl+K** on Windows and Linux. Search for a panel by its localized name or
ID, then press Enter. The ID distinguishes panels with the same name.
CodeShell reuses an existing singleton tab. The command palette only shows
panels enabled in the current project and does not create a conversation.

Enable the panels you want to restore. Use the star next to a switch in the
launcher or **Show first on startup** in **Startup settings** to choose the
initial tab when the dock is closed.
An active tab keeps focus. Turning off automatic opening for the preferred
panel also clears its priority. This choice is independent of the terminal.

An unsaved terminal startup choice stays in its settings tab while you visit
other tabs. On return, Desktop checks the saved revision before showing the
choice again. If another window changed it, reselect the desired item.
Closing the tab or changing the project or installed package discards the draft.

### From a terminal

Run `code-shell panel startup --desktop` to check desktop CLI startup for
the current project. Add `--project <directory>` to inspect another project.
The read-only `--json` form lists the project and per-panel ID, installed
version when available, and state. `enabled` means the saved approval matches
the selected package. `off` means there is no choice. For `needs-review`,
check the package and confirm again in **+ → Startup settings → Run CLI**.
Reset an `invalid` setting there, or check the installation for `unavailable`.
Desktop still checks project trust and waits for a local conversation.
Use **+ → CLI tabs** to see the actual terminals in that conversation.
This command leaves the foreground startup choice and desktop settings alone.
If only graphical panels are available, the terminal points to **Startup
settings → Open**. With no interactive consoles, `code-shell panel startup
--choose` returns immediately unless there is an old choice to clear. Press
`0` to restore chat or Enter to keep that choice.

For a console inside Desktop, open **+ → Panel CLI** in the dock, or press
**⌘K** or **Ctrl+K** and search for `Panel CLI`. The terminal toolbar has the
same menu. Press Escape to cancel before starting a panel.
Press `/` in the open menu to filter by name or panel ID. Add a version for a
new console, or type `#3` to find an existing tab by number. In the search
field, Enter or ↓ moves focus to the first result and ↑ to the last. Press
Enter on the selected result to switch tabs or open the listed package.
Escape clears a nonempty search field first.
Check the project directory in the menu and choose an installed panel. Each
selection opens a separate terminal with local user permissions. The Host
rechecks project trust, binding and the reviewed package digest. It starts
Node with a fixed entry and arguments in the displayed project directory,
without sending text to an existing shell. The menu uses the registered
project even when another shell has changed directories or uses a worktree.

Use **Switch to an open tab** to return to another console without restarting it.
Each row shows its panel ID, connection state and tab number, even if you
rename the tab. Check the ID and working directory above the prompt before
continuing. A disconnected console stays available for review.
The versioned menu entries below it open new tabs. Use `:quit` to exit.

In **+ → CLI tabs**, the two shortcuts include the selected panel terminal
and show the connection state of each tab. Select a terminal in this
conversation or choose **View all** for the complete list in tab order.
Type `CLI` followed by words from the tab
name, panel title or ID and an optional tab number, such as `CLI studio #3`.
Press Enter on a single match to return with unfinished input intact. This
only selects a tab, including after the process has exited.
If there is no matching tab, Enter in the search field does nothing. When
consoles are available, press ↓ to focus **Panel CLI**, then Enter to open
the menu and review available versions. When your search matches an installed
CLI, its search terms carry over. Try `CLI studio`. Clear the filter to see
the full list. An unmatched tab number opens the full list directly.

From the same local conversation, press **⌘K** or **Ctrl+K** and search for
`CLI`, a tab name, or a panel ID to return to an existing terminal. Try
`CLI #3` to go to terminal 3, or `CLI quant-lab #3` to check the panel too.
After renaming a tab, you can still search for `CLI` followed by the installed
panel title. Returning to a stopped terminal won't start another process.

If you switch conversations, use `CLI @` in the command palette to find terminal tabs retained in
other local conversations of this project in the same window. Type a chat
title, panel ID, or terminal name after the `@` to narrow the list. Add a tab
number when needed, for example `CLI @quant-lab #3`. Choosing
a result explicitly switches to its named conversation and selects that tab.
Archived conversations, new drafts, and cloud conversations are excluded.
The terminal and its input stay in the owning conversation.

Outputs stay in the owning window's live terminal buffer and are excluded from
saved scrollback and remote terminal access. Restoring a layout alone can only
reattach to a live process. Only the separate per-app opt-in permits automatic
launch. After exit, check the installed version and choose **Reopen** to start
a fresh console in the same tab. This preserves visible output until the tab is
closed. Opening or reopening a terminal leaves startup preferences unchanged.

Run `code-shell panel list` or `code-shell panel list --json` in the target
project. The interactive list shows the project path, localized names and a
`[startup]` marker (`[启动页]` in Chinese) next to a verified default. Run
`code-shell panel startup` to check why a previous choice needs review.
Redirected and JSON listings keep their script-friendly format.
When you inspect another directory with `--project`, the suggested launch
and reset commands include its absolute path. Keep the quoted argument when
copying the command. Use a POSIX shell or PowerShell on Windows. For paths
that cannot be copied safely, run the command inside the target directory.
In an interactive terminal, run `code-shell panel console` and choose
by number or ID. Tab completes an ID. Press Enter on an empty line to cancel.
The picker also marks the verified startup panel, including after `:switch`.
Choosing a different panel here keeps your startup preference intact.
In the console and startup pickers, type `/keyword` to filter by ID,
localized title or version. Use spaces to combine terms on the same row,
for example `/video studio` or `/studio 0.11`. The dock launcher accepts
names and IDs without a slash. Startup settings can also filter by version.
Type `/` in the terminal to show all entries. Numbers stay fixed and only
visible panels can be chosen. Searching never launches or saves a selection.
This one-time choice leaves startup unchanged. If the package changes during
selection, open the list again to review it. For a direct launch or redirected
streams run `code-shell panel console <app-id>`. Both commands accept
`--project <directory>`. Bound packages that cannot be verified appear in
the optional `issues` array of the JSON list and cannot be selected.
The operator explicitly launches the project's installed package in a separate
foreground Node process with local user permissions. It gets the normal Panel
process environment, without the agent's provider credentials. The selected
retained snapshot must still verify. A missing version or entry is an error.
Worktrees use the owning project's binding and keep the selected working
directory for operations. No model or chat Session is needed.

In a supported interactive console, enter `:switch` on its own to close that
console and return to a fresh picker in the same directory. Choose the next
panel yourself or press Enter to exit. Switching keeps the saved startup
selection. The host accepts a menu request only on a private control stream
after the current console exits successfully. Panel output cannot select or
launch a replacement. Direct Node invocations and pipes have no picker.

Before opening a conversation, select your trusted local project and expand
**Extensions → Panel Apps → Terminal startup**. Check the directory shown next
to the button. This selector, the launcher's **Terminal startup** selector and
the CLI share one preference per local directory. Check the ID and version
below the selector, especially if multiple panels share a name. Select
**Save**, or choose **Chat (default)** to turn it off. Desktop checks the
registered directory, trust, binding and package bytes. Saving a preference
does not run the console. Conflicting changes from other windows or the CLI
require a refresh. The CLI checks the selection again on launch.

If the last console is removed or disabled, use **Restore normal chat** in
Extensions to clear the old preference without reinstalling the package.

In an interactive terminal, run `code-shell panel startup --choose` to see
the saved choice and installed versions. Select a number or ID to save it,
enter `0` for normal chat, `*` to ask at every launch, or press Enter on an
empty line to cancel. The menu rejects changes to the selected package,
directory or saved preference
while you are choosing. Saving does not launch the panel.

To set the starting screen directly, run `code-shell panel startup <app-id>`.
To choose each time, use `code-shell panel startup --menu` or select **Ask at
every launch** in Desktop. In this mode, pressing Enter at the launch prompt
opens chat without changing the saved preference.
Check with `code-shell panel startup`,
or reset it with `code-shell panel startup --off`. This opt-in applies to one
foreground console on a bare interactive `code-shell` invocation. Use
`code-shell repl` to enter chat directly. Arguments, redirected streams and
non-interactive invocations retain their normal behavior. The preference lives
under the user's CodeShell home and is tied to the directory and package digest.
After a package update or directory replacement, select it again. A project
cannot supply an executable, arguments or its own startup preference.

The status check verifies the current package and project without launching
the command. For scripting, `code-shell panel startup --json` reports `off`,
`menu`, `ready`, `needs-review`, `unavailable`, or `invalid`. Only `ready` starts
a console without another choice.
An unavailable panel may have been unbound or disabled. Review the directory
and version before reselecting a changed package.

## Package format

```text
my-panel-app/
├── .codeshell-panel/
│   └── panel.json
├── app/
│   ├── index.html
│   ├── app.js
│   └── style.css
└── README.md
```

```json
{
  "schemaVersion": 1,
  "id": "design-studio",
  "version": "0.1.0",
  "title": {
    "default": "Design Studio",
    "en": "Design Studio",
    "zh-CN": "设计工作台"
  },
  "description": "A repository-native design workspace.",
  "entry": "app/index.html",
  "icon": "palette",
  "placement": "right-dock",
  "singleton": true,
  "permissions": ["context.workspace", "workspace.read", "workspace.write", "storage"]
}
```

The manifest is strict: unknown fields, unsafe IDs, traversal paths, unknown
icons, and unsupported permissions are rejected. One package represents one app
identity and one HTML entry point. App files live beside the entry under the
same nested asset tree (for example `app/`); a package-root HTML entry is
rejected so manifests, install metadata, README files, and licenses can never
be served to the guest. README and license files may remain at the package root.

Local folders, zip archives, and public GitHub repositories follow the same
review flow:

1. Core validates the complete package and computes a review token over every
   file.
2. Desktop shows identity, version, entry, instance mode, and requested Host
   permissions.
3. Installation revalidates the source and requires the same review token.
4. Core atomically replaces the app directory and updates the dedicated
   registry. A failed update restores the previous directory.

Packages are bounded to 2,000 entries, 64 MiB total, 16 MiB per file, and 16
directory levels. Symlinks and unsupported file types are rejected.

GitHub installs accept `https://github.com/<owner>/<repo>` plus optional
branch/tag and app-subdirectory fields. A standard
`/tree/<ref>/<subdirectory>` URL is accepted as a shortcut. Only public HTTPS
GitHub repositories are accepted; Git runs without interactive credential
prompts, and the cloned tree is temporary. The reviewed app snapshot is copied
into the dedicated Panel App install root.

## Runtime and sandbox

Each Panel App runs in its own Electron guest with Node.js disabled and no
normal Desktop preload. The host serves static assets through an opaque,
read-only authority, blocks navigation and popups, denies Electron permission
requests, and applies a fixed Content Security Policy with no network, frames,
forms, objects, inline scripts, or `eval`.

The guest sees one frozen bridge:

```js
const context = await window.codeshellPanel.getContext();
const file = await window.codeshellPanel.call("workspace.readText", {
  path: "designs/home.codesign.json",
});
await window.codeshellPanel.call("agent.submitPrompt", {
  prompt: "Full model-facing context and instructions",
  displayText: "Short user-facing input shown in the current session",
});
const unsubscribe = window.codeshellPanel.on("context.changed", (next) => {
  // session, workspace, visibility, theme, or locale changed
});
```

Project documents can use optimistic concurrency when `availableMethods` includes
both `storage.getSnapshot` and `storage.compareAndSet`:

```js
const before = await window.codeshellPanel.call("storage.getSnapshot", { key: "draft" });
const result = await window.codeshellPanel.call("storage.compareAndSet", {
  key: "draft",
  expectedRevision: before.revision,
  value: editedDocument,
});
if (!result.updated) {
  // Keep the local draft; show the conflict and explicitly reload/merge.
  // Do not adopt result.snapshot.revision and blindly retry the old draft.
}
```

A snapshot is `{ exists, value, revision }`. An absent key has `exists: false`,
`value: null`, and `revision: null`; a stored JSON null has a non-null revision.
The revision hashes the key and JSON content, not an edit counter: identical
content has the same revision, including an intervening change back to that content.
`compareAndSet` requires the observed revision (null for absence) and either
`value` or `remove: true`. It returns `{ updated, snapshot }`; conflicts do not
write. An unrelated key does not invalidate the document. Desktop and remote Web
share the existing per-app/per-project JSON file and per-file lock, including
cross-process writers. No format migration or new permission is required.

Older `storage.get/set/delete` remain compatible; old clients may still perform
unconditional writes. New clients detect their changed content on their next
conditional save. These methods do not synchronize the local draft automatically.
On a lost response, query the stored snapshot first; do not replay an uncertain
write. A new Host capability does not by itself migrate every Panel's storage.

No Host capability is granted by default.

With `context.workspace`, implementing Hosts also supply
`context.projectScope = { version: 1, environmentId, projectId, rootId }` after
resolving the registered project and verifying its execution root. All four
fields are required. These opaque IDs describe the Host environment, project,
and execution root; they grant no additional permissions. Native Desktop and its
paired Web facade share the same registry, environment, and IDs. Separate roots
and Git worktrees remain distinct. Older Hosts and unregistered Desktop roots
may omit the field; clients must then retain their conservative session scope.

A guest's scope is frozen and revalidated on bind, context reads, and Host
calls. Project deletion/recreation, a changed registered root, an environment
replacement, or a replaced directory invalidates the guest permanently. A
session change within a valid project does not revoke project file/process/task
access. `agent.submitPrompt` and `automations.*` stay bound to the first real
session: changing or losing that session permanently rejects these calls with
`SESSION_CHANGED`, including a change back to the original session. Reopen the
Panel to establish a new session binding. Main enforces this before dispatch
and after asynchronous authorization, even when the guest has not yet received
`context.changed`. See the [delivery boundary](todo/panel-project-scope-delivery.md)
for implementation and validation details.

| Permission                | Capability                                                                                                                                                                                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context.session`         | Adds session ID and busy state to context.                                                                                                                                                                                                                           |
| `context.workspace`       | Adds workspace root and trust state to context.                                                                                                                                                                                                                      |
| `storage`                 | JSON-only app storage, capped at 256 KiB per app.                                                                                                                                                                                                                    |
| `external.open`           | Opens HTTPS links after user confirmation.                                                                                                                                                                                                                           |
| `agent.submitPrompt`      | Immediately queues work in the bound, idle session and renders `displayText` (or `prompt`) as an app-attributed user message; requires `context.session`.                                                                                                            |
| `agent.task`              | Starts, lists, reads, and cancels bounded AI Tasks owned by this app and project. Each Task uses a fresh process-local Session with no current-chat history; results return to the Panel instead of the conversation.                                                |
| `workspace.info`          | Reads safe workspace metadata and the current Git branch.                                                                                                                                                                                                            |
| `workspace.read`          | Lists and reads allowlisted repository text/data files, and opens a project file with its default app or shows it in its folder; requires `context.workspace`.                                                                                                       |
| `workspace.write`         | Atomically writes allowlisted repository text/data files and can export the Panel's print view to a project-local PDF, with optimistic concurrency; requires `context.workspace`.                                                                                    |
| `resources`               | Scoped immutable binary resources, bounded upload/read and verified materialize/capture. Requires `context.workspace` and a trusted project; direct tool hand-off also requires `process`.                                                                           |
| `credentials.connections` | Public configured connection metadata and readiness; selected secrets are sealed to an approved process or task, never returned to the Guest. Requires `context.workspace`; hand-off also requires `process`.                                                        |
| `media`                   | Compatibility import/export, recording transport, managed resource preview, versioned JSON documents and historical job receipts. Processing runs in the Panel package. Requires `context.workspace` and a trusted project. See [Managed media API](panel-media.md). |
| `notifications.send`      | Sends rate-limited, app-attributed system notifications.                                                                                                                                                                                                             |
| `audio.transcribe`        | Lets the Panel capture microphone audio and send a bounded recording to the user's configured speech-to-text provider; requires `context.workspace`, explicit package review, and OS microphone consent.                                                             |
| `credentials.cookies`     | Lists only masked Cookie-account metadata matching a requested HTTPS site, opens a host-owned isolated login-and-save window, and restores a selected saved login after confirmation. Cookie values never enter the Panel guest.                                     |
| `automations.manage`      | Lists, creates, updates, pauses, resumes, runs, and deletes recurring jobs only when they are bound to the Panel's current workspace and task; requires both context permissions.                                                                                    |
| `process`                 | Resolves PATH executables to opaque app-scoped handles, grants persistent app-local data, Downloads, or a user-selected directory as an opaque working-directory handle, and starts/cancels bounded local processes without a shell.                                 |

Workspace calls reject traversal, hidden paths, `node_modules`, symlinks,
binary files, invalid UTF-8, control characters, Windows device names, and path
segments ending in a dot or space. Existing-file writes require the revision or
modification timestamp returned by the preceding read; blind overwrites are
rejected.

On Desktop, `workspace.openPath` opens plain documents, pictures, audio and video
at once. Any other type, such as a script, a program, a web page or an SVG, opens
only after the person agrees in a dialog that names the file. The call returns
`false` when they decline, and `methodLimits` leaves 30 minutes for the answer.

CodeShell 0.9.36+ holds a cross-process lock from the revision check through
publication for Desktop and Server workspace writes, including Desktop PDF
exports. Cooperating package CLIs use the same protocol: in the authorized file's
parent, atomically create `.codeshell-workspace-write-<hash>.lock`, where `hash`
is SHA-256 of `basename.normalize("NFC").toLowerCase()` encoded as UTF-8. Read
and compare the revision only after acquisition, then stage and publish before
releasing the unchanged lock directory. Retry acquisition asynchronously every
25 ms for at most five seconds; never continue unlocked or remove a lock based
only on age. A crashed writer's lock requires explicit recovery after confirming
no writer is active. Existing text editors and older Hosts do not cooperate.

Foreground and background Core `Bash` tools set
`CODESHELL_WORKSPACE_WRITE_PROTOCOL=1` after project environment merging. A Skill
can check this signal from the running Host before using a cooperating CLI;
another installed binary's version and Panel API number are insufficient proof.
The marker advertises compatibility and does not grant file access or replace
authorization and revision checks. Do not set it manually to bypass a Skill's
compatibility check.

Panel API v3 adds a constrained PDF export. `workspace.exportPdf` renders the
calling Panel App's current print view as A4 and writes only to a safe relative
`.pdf` path inside the bound project. It requires `workspace.write` and the
same `expectedModifiedAt` / `expectedRevision` concurrency contract as text
writes. A new timestamped export should pass `expectedModifiedAt: null`.

Panel API v4 adds host-owned Cookie login calls for apps that declare
`credentials.cookies`: `credentials.cookies.list`,
`credentials.cookies.loginAndSave`, and `credentials.cookies.restore`. Login
capture, credential storage, and browser injection stay in Desktop main; the
Panel receives only masked account labels, domains, ids, and operation counts.

Panel API v5 adds project-and-task-scoped automation calls for apps that declare
`automations.manage`: `automations.list`, `automations.create`,
`automations.update`, `automations.pause`, `automations.resume`,
`automations.runNow`, and `automations.delete`. Creation always binds the
current trusted workspace and current task; follow-up calls reject an
automation from another workspace or task.

An implementing Host can additionally advertise `automations.createUnique`
in `availableMethods`, under the same permission. It accepts the create fields
plus `key` (1–80 ASCII letters, digits, `.`, `_`, `:`, or `-`). The Host derives
the persisted identity from the app, bound workspace, bound task and key; Panels
cannot submit `creationKey` or workspace/task authority fields. Discover the
method explicitly, not from an API version. Paired Desktop Web exposes the same
automation methods when composed with main's live scheduler and a selected
durable task. Hub-authenticated HeadlessServer now composes a project-owned
scheduler with the same automation interface; generic HTTP runtime embedders
still need to inject an implementing Host.

Implementing Hosts also advertise `automations.updateIfRevision` and
`automations.deleteIfRevision`. Read the job's opaque `revision` from list/create
responses, then send the ordinary mutation fields plus `expectedRevision`.
The token identifies definition, binding, permission and enabled state; running
counters, next-run timestamps and execution receipts do not invalidate it.
The Host checks it inside the same CronStore transaction that writes the change.
An update returns `{ok:true, automation}` and deletion returns `{ok:true}`.
A changed or disappeared record returns `{ok:false, conflict:true}` without
applying the caller's mutation. Re-read and review before another decision;
never fall back to the unconditional method after a conflict or lost response.
This job revision is separate from the Panel package revision and is not an
authorization credential. Scope and package checks still
apply before the conditional mutation.

Desktop main, paired Web and Hub share this contract. Native guest operations
recheck the current guest, project selection, workspace trust and Session after
asynchronous authority lookup. Generic HTTP hosts must opt in with
`PanelAutomationHost.conditionalMutations`; otherwise the methods are neither
advertised nor dispatched. Older unconditional methods remain compatible and
do not promise concurrent-edit protection. Clients must discover the exact
method instead of assuming support from API version or a revision field alone.

Server `/panels` exports `createHubPanelAutomationHost` as a project scheduling
building block. The caller must supply a persistent package/binding authorizer
that returns the Panel's approved permissions, and an executor that honors the
resolved approval/sandbox policy, reserves the bound Session against interactive
work, and waits for real teardown on abort. The policy refuses tools those
permissions do not cover; an executor that can reach a person asks them for what
`needsOperator` names instead.
It is not enabled just by constructing the HTTP runtime. Records live under
`<dataDir>/panel-automations/records/cron.json`; a separate lifetime lease limits
ownership to one live service using that private data directory. Startup rejects
corrupt snapshots or another project's records. Each new job retains its Host
selected Panel revision; a different revision cannot update, resume or manually
run it, while list/pause/delete remain available to the authorized source Panel.
Preparation and execution occupy the shared in-process Panel upgrade gate.
Call and await `close()` before disposing the executor. A disconnected page does
not own accepted jobs. Restart restores definitions without catch-up execution.

The Hub composition itself still starts when those records are unusable or belong
to another project: it leaves them as they are, runs no scheduled tasks and gives
the reason to every Panel that asks for `automations.manage`.

The Hub composition verifies the enabled, bound Panel's exact package revision
and permissions before dispatch, and borrows the project's live Core Worker.
It reserves the durable Session against concurrent interactive turns, uses the
configured default text model, denies page-owned internal callbacks and disables
background shells for that turn. The Host answers an approval itself only for what
the Panel was approved for: reading and web tools always, file edits with
`workspace.write`, commands with `process`. Any other tool, such as an MCP tool,
waits for the operator like an approval in that chat, and is refused if nobody
answers in time. Logging out does not cancel an accepted automation.
Stopping the Host requests cancellation and waits for actual execution cleanup.

Before sending a run, the Host persists `lastExecution` with a unique id and
`running` status. List responses expose its timestamps, terminal status and
optional diagnostic detail. Cancellation remains distinct from successful
completion. Lost Worker outcomes become `interrupted` and disable the schedule;
startup does the same for a leftover running receipt. Inspect results before
explicitly resuming or retrying. Admission timeout terminates and awaits the
Worker before releasing ownership; an uncooperative child can delay shutdown.
These checkpoints prevent blind replay, not duplicate external side effects.
They retain the latest execution, while the bound Session holds its transcript.
All processes writing the same records must preserve the new receipt fields.
Browser notifications currently require an active connection; phone push
notifications and Panel-specific complete workflows are separate acceptance work.

The trusted Worker protocol now accepts per-turn `sandboxMode` and
`allowBackgroundShells`. These survive Session queueing and captured follow-up
options, without mutating the Engine defaults used by a later ordinary turn.
The sandbox mode override retains the resolved network/read/write restrictions;
`allowBackgroundShells: false` also narrows child execution and cannot be relaxed
by a caller when the Engine itself forbids background shells. Web serve rejects
these fields in browser `agent/run` requests: only Host code selects the policy.
`auto` retains Core's platform-dependent fallback behavior; passing that mode
alone is not proof that an OS sandbox was available.

The scheduler checks and creates under the same persistent store lock. An equal
definition returns the retained job without resetting its paused state, counters
or provenance. A different definition rejects; read and explicitly update the
existing job instead. Deletion releases the identity. This is retained-job
uniqueness, not an indefinite request receipt or an exactly-once execution
guarantee; different task bindings have separate identities. Existing unkeyed
jobs are not automatically consolidated. A failed response must not trigger
fallback to ordinary create. All processes writing the cron file must use a
compatible Core version: older writers normalize away the new identity field.

Paired Web verifies the selected task's persisted project/root authority against
the authenticated workspace; a task ID supplied to `prepare` is not authority.
It checks the paired owner and Panel binding again after asynchronous authority
reads. Update/pause/resume/delete check the latest job ownership inside the cron
store transaction. Manual run validates a freshly loaded job and dispatches to
the existing Desktop executor. Closing a page, logging out or stopping the Web
transport revokes control but does not delete accepted recurring jobs. Explicit
automation deletion stops future scheduling; an already running execution uses
the existing Desktop task lifecycle. No second scheduler is owned by Web.

Panel API v6 adds opt-in microphone transcription for apps that declare
`audio.transcribe`: `audio.status`, `audio.requestMicrophoneAccess`, and
`audio.transcribe`. The Host accepts audio-only capture from the reviewed main
frame, caps each upload at 25 MiB, accepts only common recording MIME types,
and sends bytes directly to the user's configured OpenAI-compatible
transcription provider. Recordings are not written to Panel storage or the
workspace by the Host.

Panel API v7 adds the atomic local-process surface for apps that declare only
`process`: `process.find`, `process.spawn`, and `process.cancel`, plus
`filesystem.getKnownDirectory`, `filesystem.pickDirectory`, and
`filesystem.openDirectory` for opaque process working-directory handles. The
Host accepts only simple executable names from PATH, never invokes a shell,
passes arguments as separate strings, strips the child environment to a small
system allowlist, limits concurrency/lifetime/output, and terminates the child
tree when its Panel closes. On Desktop, installing the Panel with `process`
permission and binding it to a trusted project authorizes its local processes;
execution does not add a separate dialog for Node or other executables. The
Host still checks the live app binding, directory and executable handles,
reviewed entry hashes, arguments, and revocation at each spawn. Web follows
the same rule. Domain operations such as video downloading remain Panel code
rather than new Host methods.

Panel API v8 adds isolated AI Tasks for apps that declare `agent.task`:
`agent.task.start`, `agent.task.list`, `agent.task.get`, and
`agent.task.cancel`. A Task is separate from the user's current Session. It is
created fresh, kept only in the Desktop process, omitted from normal Session
pickers, and closed after completion. It does not receive repository or user
instructions, persistent memory, capability context, bound sources, workspace
profiles, hooks, MCP servers, or unrelated Skills. The app supplies a hard
per-run tool allowlist and may select only a Skill bundled in its own reviewed
manifest. The allowlist can name `Skill`, `Panel` (for this app's own Panel),
`Read`, `Glob`, `Grep`, `WebSearch` and `WebFetch`; `Bash` and its background
companions also need the app's `process` permission, and `Write`, `Edit` and
`MultiEdit` its `workspace.write` permission. Normal tool permission and approval
policy still applies: a Task runs with the project's default permission for new
Sessions and never with more than asking, so file changes and commands wait for
the user's approval.

Panel API v9 adds `agent.task.models`, which returns only secret-free configured
text connections as `{ id, providerId, provider, model, label }` rows plus the
effective `defaultModel`. Passing one returned connection `id` as the optional
`model` field of `agent.task.start` selects it for that Task; omitting `model`
continues to follow the effective CodeShell default. Provider credentials,
endpoints, and model parameter values never cross the Panel guest boundary.
It also adds secret-free `process.info` (`platform`, `arch`, and Linux `libc`) and the
`user-bin` known directory. The latter is a Host-owned per-user executable
directory automatically included in Panel process lookup and child `PATH`, so
reviewed apps can install a verified standalone tool without guessing a system
directory or changing the user's shell profile.

Panel API v10 adds `credentials.cookies.authorizeProcess` for apps that declare
both `credentials.cookies` and `process`. After explicit user confirmation, the
Host materializes a selected saved login into an owner-only temporary Netscape
Cookie file and returns only an opaque, executable-bound file-argument handle.
Passing that handle in `process.spawn.fileArgumentHandles` inserts the fixed
`--cookies` option and private file path inside Desktop main; neither the Cookie values
nor the path cross into the Panel guest. Grants are scoped to one guest and one
resolved executable, and their temporary files are removed when the Panel
closes.

Panel API v14 adds [reviewed native entries, generic resources, process receipts/stdin,
Desktop background tasks, connection handoff and capability discovery](panel-native-tools.md).
The Host owns execution authority and file custody; the Panel owns its models and
workflows. Declare `process` and `resources` for Desktop `tasks.*`; the manifest's
`nativeEntries` identifies reviewed tool files by content hash. Discover methods
through `context.get.availableMethods` and transport limits through
`capabilities.bridge`. Ordinary guest processes stop on guest closure; opted-in
Desktop tasks retain scoped progress and results independently of the window.

Video Studio's former Host processors, model installers and templates now live
in its Panel package. Existing media IDs, documents and history remain compatible;
[legacy media](panel-media.md) describes the narrow retained methods. Web exposes
the supported resource/process interfaces but does not claim Desktop background
tasks or the complete native Video Studio UI workflow.

Panel API v11 adds the `app-data` known directory to
`filesystem.getKnownDirectory` for apps that declare `process`. The Host creates
one persistent owner-only directory below CodeShell's user-data root, keyed by
the reviewed Panel App id, and returns an opaque process working-directory
handle. Data survives app updates, never lands in the bound project or Git by
default, and cannot be shared across Panel App ids. The Panel still needs an
approved local executable to read, write, index, or migrate files in this
directory; arbitrary host filesystem access is not exposed to guest code.

Hosts also support `filesystem.getKnownDirectory({ name: "project" })` for apps
with `process`. It returns a process directory handle for the Panel's bound,
trusted project root, resolved by the Host; the caller cannot provide or override
the path. An unbound, untrusted, or unavailable project is rejected. Panels can
use this for a project-local output destination without needing raw workspace
context. Older Hosts reject this additive known-directory name; callers should
handle that response and offer a directory picker instead of silently choosing
a different output location.

Desktop `filesystem.pickDirectory` also returns a random `bookmark` after the
user chooses a folder. A Panel can persist that token and call
`filesystem.restoreDirectory({ bookmark })` when it reopens. The Host binds the
bookmark to the installed Panel id and trusted project, checks that the exact
directory still exists with the same filesystem identity, and returns a fresh
short-lived process handle. Guest-stored paths alone never restore access.
Older Hosts reject the restore call; Panels should offer the picker then.

```js
const task = await window.codeshellPanel.call("agent.task.start", {
  key: "repair",
  label: "Repair local dependency",
  model: "my-fast-model",
  prompt: "Use the bundled setup Skill and verify the result.",
  skill: "my-panel-app:setup",
  toolNames: ["Skill", "Bash"], // Bash needs the app's "process" permission.
  maxTurns: 8,
  maxContextTokens: 16384,
});

const unsubscribe = window.codeshellPanel.on("agent.task.changed", (next) => {
  if (next.id !== task.id) return;
  renderActivity(next.activity ?? []);
  if (next.status === "completed") {
    renderResult(next.result.text);
  }
});
```

`key` optionally deduplicates one active operation per app and project. Task
statuses are `queued`, `running`, `cancelling`, `completed`, `failed`, and
`cancelled`. The optional bounded `activity` list exposes coarse `model`,
`plan`, `tool`, and `error` milestones with a status, message, and timestamp;
it never exposes hidden model reasoning or tool arguments/results. Completed
results and recent state are memory-only and disappear when CodeShell restarts.
Use `agent.submitPrompt` only when work intentionally belongs in the visible
current conversation; use `agent.task` for short, app-owned AI work whose result
belongs in the Panel.

## Enablement

Panel App policy is Desktop application state, not agent capability state.
Installed apps form a global catalog, but an app is **off everywhere until a
project binds it** — there is no global baseline to inherit:

- `panelAppBindings` is the project-owned list of bound app IDs and the
  canonical source of truth. Only an app in this list contributes panel UI,
  Agent tools, bundled Skills, or project-scoped storage. On Desktop the list
  takes effect, and can be changed, once the user trusts the project.
- `panelAppOverrides` is legacy. It is still read so projects that opted in
  before `panelAppBindings` existed keep their app (`on` counts as a binding,
  `off` removes one), but every new write clears the entry.
- `disabledPanelApps` is a user-level denylist that still vetoes a bound app at
  runtime. It has **no UI**: it survives only for settings written before the
  global switch was removed, and as a hand-editable escape hatch in
  `~/.code-shell/settings.json`. To turn an app off normally, unbind the
  projects that use it, or uninstall it.
- `disabledPlugins` and `capabilityOverrides` do not affect Panel Apps.

Two screens edit the same `panelAppBindings` key from opposite directions:

- **Extensions → Panel Apps** is the app view. Each installed app's card shows
  how many of your tracked projects enable it (`3 / 5`) and expands into a
  per-project switch list, so bindings for any project can be changed without
  switching the active project. This screen also owns import, permission
  review, overwrite update, and uninstall.
- **Settings → (a project) → 能力总览** is the project view. Its Panel Apps
  group lists every installed app with a two-state switch for that one project.
  The group is project-scope only, and deliberately does not use the
  继承 / 启用 / 停用 control the other capability groups use — Panel Apps have
  no global baseline for an "inherit" position to mean anything.

Extensions → Plugins owns Agent Plugin packages and never lists Panel Apps.

## Separate Desktop windows

The dock's **+** button opens a closable **New tab** page with local search and
separate Tools / My panels sections. Picking an entry replaces the launcher
tab, or focuses the app's existing singleton tab. Other panel instances stay
mounted. Internal chat-only surfaces are omitted from the catalog.

An installed Panel App's dock title bar offers **Open in a separate window**.
It opens one native window per source tab; repeating the action focuses that
window. Closing it leaves the source tab intact. Closing the source tab or its
main window also closes the separate view. Built-in and internal chat panels
do not use this action.

This is a new view of the same app and project, with shared persisted storage.
The source remains mounted, preserving its unsaved UI state; transient editor
state is not transferred or mirrored. Apps with editable documents should use
the conditional storage methods above to detect concurrent saves. `singleton`
continues to control dock tab creation within a conversation.

Main derives the window's project, Session and execution settings from the
already-bound source guest. Switching conversations does not retarget it;
changing the source binding's identity revokes the window. Theme, locale and
execution-setting updates follow the source. The native view exposes only the
scoped Panel preload, never the Desktop bridge. Session submissions and Agent
Tasks retain their main-window owner, and host-invoked Panel tools execute once
in the original dock guest.

## Add and iterate on an app

The quickest starting point is
[`examples/panel-apps/starter`](../examples/panel-apps/starter/README.md):

1. Copy the starter directory into the repository where you want to maintain
   the app.
2. Give `.codeshell-panel/panel.json` a unique `id`, title, version, and the
   smallest required permission set.
3. Keep all executable UI files under `app/`; the manifest entry normally
   remains `app/index.html`.
4. In CodeShell, open **Extensions → Panel Apps → Choose source folder**,
   select the app root, review it, and install it.
5. Open the app from the right dock's `+` menu.

Folder installs are immutable snapshots. CodeShell remembers the original
folder, so the development loop is still short: edit files in the repository,
then choose **Update from source** on the installed app card. Every update
re-runs package validation, produces a fresh content-bound review token, and
requires an explicit review before replacing the installed snapshot. If the
source folder moves, import it again from its new location.

To install from GitHub instead, choose **From GitHub** and enter:

- repository: `https://github.com/owner/repository`
- branch or tag: optional (for example `main` or `v1.2.0`)
- app subdirectory: optional (for example
  `examples/panel-apps/design-studio`)

After new commits are pushed, **Update from source** clones the same ref again
and presents a new review before replacing the installed snapshot.

### Version update notices

Opening **Extensions → Panel Apps** checks installed apps in the background.
Cards show **Update available** and the installed → source version when the
source has a newer semantic version. **Check for updates** refreshes the results
manually. Checks also refresh when this page regains focus and every five minutes
while open; successful results are cached for five minutes and failures for
thirty seconds. Installation, removal, or a source change invalidates old results.

GitHub checks read only `.codeshell-panel/panel.json` at the recorded branch/tag
and subdirectory; an omitted ref follows the repository's default branch. A
pinned tag or commit therefore follows that pinned source, not the latest release.
Local folder checks read that folder's manifest. ZIP installs retain manual
source review. The card identifies its source, and failed checks or older source
versions are shown separately from an up-to-date result. Authors must increase
the manifest version to advertise a new version; same-version development edits
can still be installed with **Update from source**.

Discovery does not install or execute app code, change project bindings, or
grant permissions. Choosing an update downloads and reviews the complete package
through the existing content-bound installer, and the review shows both versions.

## Reference apps

- [Starter](../examples/panel-apps/starter/README.md) is the minimal template
  for a new repository-maintained Panel App.
- [Design Studio](../examples/panel-apps/design-studio/README.md) is a
  repository-native visual editor with deterministic JSON/SVG documents,
  frames, hierarchy, layout tools, audits, recovery, and conflict-safe saves.
- [Quant Lab](../examples/panel-apps/quant-lab/README.md) is a separate stock
  research application for local OHLCV data, deterministic backtests, risk
  summaries, strategy files, and repository reports.

The [Video Editor Agent Plugin](../examples/plugins/video-editor/README.md)
remains an Agent Plugin example. Its Skills, Commands, scripts, and automation
content illustrate the other system and are not valid Panel App package
content.
