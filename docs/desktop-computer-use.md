# Desktop Computer Use helper

CodeShell's macOS desktop automation uses **CodeShell Computer Use.app**, with
bundle identifier `com.cjhyy.codeshell.computer-use`. Accessibility and Screen
Recording belong to this helper. The main `code-shell` application displays
settings and owns the runtime lifecycle.

## Process and permission ownership

```text
CodeShell Electron main
  └─ helper CLI bridge: launch serve --socket <private socket>
       └─ LaunchServices opens the exact CodeShell Computer Use.app
            └─ cua-driver serve --embedded --socket <private socket>

Agent worker
  └─ cua-driver mcp --embedded --socket <private socket>
       └─ connects to the helper-owned daemon
```

LaunchServices establishes the helper's separate macOS TCC responsibility.
The helper directly starts the embedded driver so both share the helper's
permission identity. Moving an executable into an `.app` while continuing to
spawn it directly from Electron would not establish this separation.
Permission status checks and permission requests must execute inside the helper;
Electron's `systemPreferences` would report the main application's grants.
The MCP process only forwards requests and never owns desktop execution.

The driver remains in `standard` mode. The helper controls its embedded settings
and bundle identity; these are not agent arguments. The main process publishes
the MCP declaration only after the private daemon socket accepts connections.
Stopping the helper closes the daemon and its MCP connections. After a crash,
the runtime may start a new generation, but it never replays an interrupted
action automatically.

### Tools offered to the model

The activity proxy (`cua-activity-proxy.ts`) offers the model a **whitelist**
(`OFFERED_TOOLS` in `input-gate-policy.ts`): `tools/list` keeps only those
names and `tools/call` refuses every other name, including as a `run_steps`
step. With 0.66 that is 29 of 63 tools. Not offered: the driver's browser
route (`tool-withheld`: CodeShell's built-in browser owns web pages), driver
administration and updates, recording, the agent cursor's look, session
bookkeeping, deprecated tools, `run_script` (opaque to the gate and the
character), `agent_display` and `kill_app` (`tool-not-offered`). A tool a
future driver adds stays hidden until it is reviewed and added to the list, so
nothing needs to name deprecated tools.

### How a call ends

Every call gets an answer. While it waits or runs, the proxy reports progress
every five seconds to a caller that asked for it. A native worker gives a call up
a minute after the last report, or after ten minutes in all.

- **The user is working in the window.** Input for that window waits for a pause.
  Only the Session it belongs to waits; its reads and other Sessions go on.
- **Stop, cancel, timeout.** The stop shortcut, stopping the Session, withdrawing
  the permission for the application, a cancelled request and the proxy's own
  limit of 140 seconds all reach a call that the driver already has. The pinned
  driver takes no cancel message on this connection, so the proxy closes the
  connection as well: a batch ends with the step it is in. If the driver still
  works on the call 1.5 seconds later, main restarts the driver, and calls of
  other workers end as `connection-lost`. Once the driver has launched an
  application, only the wait for its window is left. That ends as well: nothing
  more is opened or brought to the front.
- **What the model hears.** `computer_call_interrupted` with the reason:
  `user-stop`, `session-cancelled`, `permission-withdrawn`, `timed-out`,
  `connection-lost` or `unreadable-answer` (more than 16 MB). Unless the call only
  reads, it adds that the outcome is unknown and has to be verified first.
  CodeShell never repeats an interrupted call.
- **What the user hears.** The notification says that computer use has stopped
  once no input is left with the driver. After a second without that, it says
  that computer use is still stopping.

Turning the setting off stops the driver first and saves afterwards, without
waiting for another change in Settings. If saving fails, Settings says that
computer use is off now and may be on again after a restart.

### Which application a call acts in

Turning computer use on is consent for every application except the protected
ones: the terminals, system login and authorization dialogs and CodeShell itself
that `src/shared/protected-apps.ts` lists. The nightly, preview and debug builds
listed there count as the application they are a build of. Nothing else is
protected, for example a password manager or a terminal inside an editor. Main
checks each call for a live turn, that list, and one operation per application.
The proxy finds the application from the call's `pid`. When a call names only an
`element_token`, it adds the `pid` and `window_id` of the snapshot the token came
from; a `pid` the model named is never rewritten, and the driver refuses a
mismatch. Clipboard and whole-desktop reads belong to no application and need
only the live turn. Clipboard text is returned as is, including what a password
manager marked as confidential.

Acting on the whole desktop (`scope: "desktop"` or a desktop `target`) belongs
to no application, so it is refused, and the proxy takes that option out of the
offered schemas. `move_cursor` therefore never moves the user's pointer. The
driver runs without its cursor overlay, where the call would fail and stop a
batch, so the proxy keeps it back: the character goes there, and the answer says
that the application saw no pointer movement.

Along with an application, `launch_app` opens only web links, folders and
documents (`launch-content.ts`), each by the resolved path that was checked.
A document must be a regular file with no execute bits set.

Each refusal has its own reason and says whether to retry:
`target-unresolved`, `turn-ended`, `app-busy`, `app-unidentified`,
`protected-app-denied`, `protected-app-timed-out` and
`protected-app-unanswered`.

A call into a protected application asks the user first. The card goes through
the same approval router as external runtimes, whatever the Session's permission
mode, and only a click in a CodeShell window on this computer can allow it: a
phone, an IM reply and an automatic answer cannot. "Once" covers one call.
"This session" is kept in memory until the Session is archived or deleted, or
the app quits. The call waits up to ten minutes and tells its caller so with MCP
progress messages; a stop, a cancelled call or a lost caller takes the card
back. Sessions of one project share a proxy: the asked call and the later calls
of its own Session wait, other Sessions go on. Settings has one switch per protected application, all off by default,
read again for every call. Allowing CodeShell itself lets the AI press its own
approval buttons, so later cards no longer protect anything.

These are CodeShell's own checks. macOS may still refuse input into its login
and authorization dialogs (secure input, Touch ID), and a shell with full access
can act outside computer use altogether.

`run_steps` combines known actions and an optional final window observation in
one driver call. The input gate classifies its steps individually. For a named
control, read the accessibility tree with `include_screenshot: false`. A
`since: "latest"` read of the same view returns a fresh snapshot ID, including
when the tree is unchanged. Use that ID for the next element token.

On macOS, use `set_value` to replace a field and read back its value. The stock
0.73.7 MCP exposes `type_text` for insertion into a native control. It prefers
accessibility insertion and can fall back to keyboard events. A positive
`delay_ms` (1–200) paces key events. Without one the driver sends text in
chunks, which a background Chrome window drops, so the proxy fills in 5 ms for
text up to 4,000 characters (`paced-typing.ts`). Chrome also supports this path on
compatible web inputs. For visible typing or per-key search, send the whole
string once to the observed field token and verify the page response.

See the upstream
[embedding contract](https://github.com/trycua/cua/blob/cua-driver-rs-v0.73.7/libs/cua-driver/rust/Skills/cua-driver/EMBEDDING.md)
for TCC responsibility inheritance, and Apple's
[NSWorkspace launch configuration](https://developer.apple.com/documentation/appkit/nsworkspace/openconfiguration)
for launching a new instance at an exact application URL.

## Build and package locations

Development builds create:

```text
packages/desktop/out/native/CodeShell Computer Use.app/
  Contents/Info.plist
  Contents/MacOS/codeshell-computer-use
  Contents/Resources/cua-driver
```

Packaged builds install the same bundle inside
`code-shell.app/Contents/Library/CodeShell Computer Use.app`. The helper and driver
must be executable and signed before sealing the outer application. The driver
version and download checksum remain pinned in `resources/cua-driver.lock.json`.

`CUA_DRIVER_CONTRACT` in `driver-env.ts` lists the arguments CodeShell itself
sends. The build asks the pinned driver for its schemas (`cua-driver describe`)
and fails with the name of the argument when one is gone, so an upgrade cannot
break these calls unnoticed. At run time the pause between the steps of a batch
is added only when the driver's own `tools/list` declares `delay_ms`. The
character needs nothing else from the driver: her targets come from the requests
and reads, her pace from how long finished calls took.

The runtime resolves only these build-owned locations. A Homebrew installation,
an unrelated `cua-driver` on `PATH`, or the former `CODESHELL_CUA_DRIVER_PATH`
override does not replace the helper. Build it through the desktop development
or build command, or directly from the repository root:

```sh
bun packages/desktop/scripts/build-computer-use-app.ts
```

## Existing installations

The old `code-shell` Accessibility and Screen Recording grants do not transfer
to the new bundle identifier. Enable Computer Use in CodeShell's settings and
use its permission controls to grant **CodeShell Computer Use** access. Follow
the restart control after changing grants so the helper and driver refresh their
cached permission state. Existing main-application grants are not reset or
removed automatically.

## Verification

Run the simulated lifecycle integration suite from the repository root:

```sh
node scripts/run-bun-test-shard.mjs --timeout 30000 tests/computer-use-cua-integration.test.ts
```

Each scenario runs with an isolated HOME and denies network access except its
private Unix socket. The simulated helper launches the driver with the fixed
helper identity. The suite covers MCP images, delayed readiness, cancellation,
disabling active sessions, and daemon crash recovery without repeating a click.
It does not launch native applications, grant permissions, or establish actual
macOS TCC attribution.

Run the native lifecycle smoke on macOS:

```sh
python3 packages/desktop/scripts/smoke-computer-use-helper.py
```

This test creates a disposable working directory and isolated `HOME` and
`TMPDIR` before executing any native code. It compiles a test-only Channel entry
point to check invalid paths, ownership, replacement inodes, and symlinks; no
self-test command is included in the shipped helper. It then signs a temporary
helper bundle with an inert driver fixture and exercises real LaunchServices
launches, permission status reads, bridge termination, bridge `SIGKILL`, and
helper `SIGKILL`. The fixture checks environment filtering and exits when its
parent-liveness stdin closes. No permission requests, screenshots, or UI actions
are performed. Status reads return existing OS grants; they do not prove that
capture or input works. Never run ad hoc native fixtures from a repository or
another non-disposable working directory.

Check a finished macOS package separately:

```sh
bun packages/desktop/scripts/verify-computer-use-package.ts /path/to/code-shell.app
```

On the target macOS version, verify the signed installed application manually:

1. Open Computer Use settings. Merely reading status must not request a grant.
2. Request Accessibility and Screen Recording. The system entries and prompts
   should identify **CodeShell Computer Use**.
3. Grant both, restart as directed, and run an explicit observation and a simple
   Calculator action. Verify readable pixels and successful input; a permission
   status alone does not prove capture works.
4. Revoke a helper grant and verify the main application's existing grants do
   not make helper operations succeed. Restore it and restart.
5. Disable Computer Use and quit CodeShell. Verify the helper, daemon, and their
   socket are gone. Repeat with the helper terminated unexpectedly to check
   recovery and confirm an interrupted action is not repeated.

Record the macOS version, installed path, signing identity, and observed entries
with the package validation result. A simulated test or successful build is not
a substitute for this platform check.
