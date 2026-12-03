# Mimi CUA character prototype

The desktop companion is the opt-in **moving mode** of the single desktop Mimi
(see "One Mimi" below), with a replaceable character renderer. The first effect set uses Mimi's bundled full-body sprite atlas. A
Live2D adapter is reserved behind the same presentation contract; it is not
enabled by the settings UI and has not been validated with Cubism Core.

## Acceptance status — 2026-10-28

The user confirmed that Mimi is visible above Chrome's native fullscreen Space
on the right 2560×1440 display after using a macOS nonactivating panel and
disabling background renderer throttling. This confirms fullscreen visibility,
not correctness of native input.

The Chrome coding exercise **failed**: a per-character foreground-key fixture
repeatedly took focus, interacted with the input method, and produced malformed
code. It had no immediate cancellation path. The fixture and its UI/IPC entry
have been removed; `--practice` now refuses to start. Do not reuse it or report
animation-frame samples as evidence that an exercise passed. The user's browser
must not be automatically relaunched or re-controlled to repeat that failed demo.

The separate opt-in native form fixture now has a stop button and
Command/Ctrl+Shift+Escape while running. Stop or timeout rejects pending and new
requests, kills only its own input daemon, and makes that fixture instance
unusable until reopened. Cancellation and timeout have isolated process-mock
tests; this revision has not been rerun against the user's desktop. It sends
complete field strings without artificial character delays. Animation must
follow normal input speed, never slow real work to extend a gesture.

## Interaction contract

- Hover takes priority over automatic movement and working gestures.
- Drag places the pet in global desktop logical coordinates and pins it there.
  Dragging does not open chat. The saved position is clamped after monitor changes.
- Click opens the existing Mimi chat page in the main application. The floating
  pet does not take keyboard focus away from another application.
- The context menu can resume following CUA actions after manual placement,
  switch Mimi to docked mode, or close Mimi.
- Idle is still. Text input follows the real operation with a short completion
  tail; consecutive key input retains its animation phase. Reduced-motion mode
  suppresses gesture playback and movement easing.
- The character's body accepts pointer interaction; the rest of the transparent
  surface passes input through. A human interaction suppresses incoming CUA
  animation and movement. Dragging does not stop work.
- Stopping work is an execution-side action, not a character state: the
  character menu, Command/Ctrl+Shift+Escape and Settings → Computer Use all
  hold the input gate until the user resumes. Opening the Mimi chat holds only
  foreground input. See
  `docs/superpowers/specs/2026-10-28-mimi-cua-execution-boundary-design.md`.

## Signals and yielding (P1, 2026-11-30)

Design: `docs/superpowers/specs/2026-11-28-cua-smoothness-design.md` §4–5.

- **Start targets.** An element token or a pixel of the latest read's
  screenshot (same `capture_id`, no mutation since) gives the landing point when
  the action starts (`targetSource` `element` / `pixel`). A `run_steps` batch
  uses the first step's own observed target and reports its step count. A
  leading read, wait, or unresolved locator leaves the batch unplaced. The
  native cursor can refine individual pointer calls when the driver reports it.
  For a click or a whole-field write, a painted control outline lets input
  proceed while Mimi completes her approach. Keystrokes and drags use their
  own gesture cue.
- **Captures.** Window-scoped reads (`get_window_state`, the batch's
  `observe`) never hide the character: a window screenshot cannot contain it.
  Desktop captures and opaque calls still do, by making the shown window
  transparent (`setOpacity(0)`) instead of hiding it.
- **Character only.** The helper starts the driver with `serve --no-overlay`:
  no driver arrow, no per-click cursor dwell.
- **Window tracker** (`companion-window-tracker.ts`, in the proxy). While
  input flows it reads `list_windows` over the side connection every 200 ms and
  reports each watched window as visible / moved / hidden (covered ≥ 60 %,
  minimized, other Space) / closed. A target in a hidden or closed window is not
  drawn on: the character stays where she is and says she works in the
  background.
- **Yield to the user (D4).** When the user has typed or clicked in the last
  2 s and the frontmost window is the call's target, the proxy holds that input
  (`held` notice) and forwards it once they pause or switch away (`released`).
  Reads are never held; other windows are not affected; stop and cancel end the
  wait at once. After 120 s (45 s for external CLIs, whose MCP clients may time
  out sooner) the call is refused with `user-in-target`.
- **Notices.** `held`, `released`, `refused` (with the gate reason) and
  `window` travel as `type:"notice"` lines on the activity channel; the
  character state carries them as `work`. Content-free.
- **Tools offered.** 29 of the driver's 63 tools; see
  `docs/desktop-computer-use.md`.

### macOS driver 0.66 trial (2026-12-01)

- An isolated Desktop using the signed helper and the scripted Claude Code and Codex clients
  drove Calculator with background accessibility input. Approving changed the display, declining
  preserved it, and Stop refused the next input from each cancelled session.
- With `--no-overlay`, `get_agent_cursor_state` returned `facility_unavailable` after a
  successful accessibility click. The side connection could still list the test window both
  with and without a transport session. Covering and uncovering the window produced
  visible → hidden → visible in the production tracker.
- Two `set_value` steps in one driver batch updated a disposable native field to the expected
  Unicode value. On three displays (2×, 1×, 2×, including a negative desktop X coordinate),
  the production tracker mapped the element token and screenshot pixel to the same point.
  Each was within one logical point of the native test button's center.
- On the left display the test window entered native fullscreen at 1920×1080. The real
  driver reported it on the current Space and a second fixture window off that Space.
  The first window returned to its original size when fullscreen ended.
- Physical typing during a run, the on-screen companion during Space changes, and a live
  model choosing a batch remain to be checked on the installed candidate.

## Motion engine and work display (P2/P3, 2026-11-30)

- **Pipeline** (renderer, `renderer/pet/live2d/`): `companion-director.ts`
  (segments and beats) → `companion-composer.ts` (ordered rules, first match,
  seeded choice among equivalent atoms) → `companion-compositor.ts` (one root
  and one pose transform per frame, particles capped at 24). Atoms and rules
  are data in `motion-profile.ts`; `useCompanionMotion.ts` wires them into
  the window. The main process no longer times gestures.
- **Work-state layer** (`WorkStateLayer.tsx`): window outline (amber while
  held), step pill, lock-on, field focus, click ripple, completion check, and
  a background card when the window is out of sight. Anchored to the target
  window's frame from the host; nothing is drawn on other windows.
- **Settings → Computer Use**: show highlights, animation intensity
  (light/standard/rich), pause while you use the target window, and motion
  rules (advanced, JSON diff with check / save and preview / restore).
- **Bench**: `npx electron scripts/bench-companion-motion.mjs` after
  `bun run build` (offscreen; `--shots <dir>` saves frames).

## Local trial

Build the workspace packages first (`bun run build`), then from
`packages/desktop` run:

```sh
bun run build:renderer
bun run build:preload
bun run build:main
bun run preview:companion
```

The default isolated experiment has its own temporary preferences and does not start a
worker, request OS permissions, or issue computer input. Its chat callback only
shows a receipt; the normal application callback opens the actual Mimi page.
Closing the experiment window exits it. Native interaction smoke:

```sh
bun run preview:companion --smoke
```

`--native-cua` explicitly enables a separate public form fixture in a newly
created window, driven through this checkout's Computer Use helper
(`out/native/CodeShell Computer Use.app`, built by the desktop dev build). It
never submits the form and does not control an existing user browser. This
optional fixture checks the written value through accessibility and the page
DOM. It also compares Mimi's global target to the observed field center and
checks that her body clears the field.

Adding `--native-smoke` runs it unattended: fill the form without focusing it,
stop input and expect `computer_input_refused (user-stop)`, then resume and fill
again. The helper owns the macOS grants, so give that app Accessibility; without
it the driver reports `ax_window_unresolved` and finds no fields.

```sh
bun run preview:companion --native-cua --native-smoke
```

Background `type_text` into web content is refused by cua-driver (0.34.1, still in 0.66.0)
(`background_unavailable`); the fixture writes with `set_value`, which works
without focus.

For the full application path, after building Desktop run from
`packages/desktop`:

```sh
bun run test:e2e:companion-chat --right-display
```

This opens an isolated production workbench and companion. It verifies menu
dismissal releases the host's interaction hold, clicking the character opens the
real Mimi page, and two composer messages pass through the actual Pet worker in
the same session. Replies come from a local **mock model**; no real model
credentials are imported. The test uses scripted renderer input, so it does not
certify native mouse hit testing, real CUA execution or visibility above other
applications. It closes its own app and verifies process cleanup before deleting
its temporary HOME. A JSON receipt is written to `out/mimi-chat-<time>.json`.

Add `--keep-open` to retain the verified app for native interaction checks. The
console reports its PID, private HOME/userData and `companion-trial-state.json`.
Type `exit` and Enter, close that app, or send Ctrl-C to finish and clean up; the
session also expires after 30 minutes. `--right-display` requires the selected
right-side 2560×1440 monitor rather than silently choosing another. Optional
`--cua-driver <absolute-executable>` enables the real embedded driver in this
temporary profile; the local mock model itself does not issue CUA operations.
macOS uses the existing harness's Keychain metadata preflight and normal native
safeStorage, without replacing the installed app or copying its stored provider
credentials.

`--external-cua` accepts JSON presentation events over stdin for a supervised
demonstration with another CUA client. It does not automatically observe Codex
tool calls. A caller sends start/end around the real action; only explicit,
authoritative global logical coordinates move the character. Without a target,
the pet stays in place: the human pointer is not a proxy for a CUA target. The normal
CodeShell integration observes its embedded CUA MCP transport automatically.

## Boundaries

The driver remains the only input authority. Its stdio proxy enforces the
host-owned input gate at dispatch time: a refused call never reaches the driver
and returns `computer_input_refused`. Accepted bytes pass unchanged apart from
CodeShell's own Session `_meta` key. Activity metadata is published after
forwarding through an authenticated private Unix socket and never delays input;
only a screen capture waits (≤180ms) for the character to hide. Typed text,
scripts, image bytes and application contents never reach the renderer, and
presentation failures never retry a computer action.

Known screenshots and opaque composite tools hide the character while they run,
with a shared compositor barrier. Captures hide Mimi even during active human
interaction, and restore only the form still requested by the presence owner. Unknown tools do
not produce invented mouse paths. Coordinates use native logical points and the
actual overlay content bounds, including negative display origins and different
screen scale factors.

The character is placed beside a known target; this prototype does not provide
skeletal hand contact with an arbitrary control. More natural action assets are
follow-up product work.

## One Mimi: docked and moving modes (2026-11-01, task branch)

The compact pet widget and this character are now two forms of one Mimi. The
user has a single "Show Mimi" switch in Mimi settings (also the account menu)
and, once shown, chooses **docked** (the corner pet with chat and activity) or
**moving** (this character). "Moving" is the desktop character, unrelated to the
phone UI. Desktop main's `MimiPresenceController`
(`packages/desktop/src/main/pet/mimi-presence-controller.ts`) is the only owner:
every entry — settings, account menu, both surfaces' menus, the legacy
`pet:widget-visible` and `computerUse:setCompanion/previewCompanion` routes and the
settings preview — goes through it. It withdraws the unwanted form synchronously
before presenting the wanted one and checks a generation after every
asynchronous load/ready boundary, so the two forms are never visible together.

- State persists in `codeShellHome()/desktop/mimi-presence.json` (visible, mode,
  size and one position per form). The first launch migrates the legacy
  `pet-widget.json` position and `userData/mimi-companion.json`
  (`enabled: true` → shown in moving mode); legacy files are read only and kept
  for rollback. A legacy size of exactly 320 was the old default and cannot be
  told apart from an explicit choice, so it becomes the new 200 default; other
  valid sizes are kept and clamped to 160–480.
- Moving box default 200 DIP tall (0.7× wide), options 160/200/240/320/400/480.
  Working on a control draws it at ×0.55, never below 96 DIP. The docked pet keeps
  its size (112 DIP window, 96 DIP image); on macOS it is a panel window, like the
  moving form, so it stays visible over another app's fullscreen Space.
- Switching keeps the visual feet in place using the drawn height and
  `companionFeetOffset`, in Electron DIP without multiplying by `scaleFactor`;
  both forms clamp to the visible work area after display removal or metric changes.
- Switching modes never changes computer-use authorization or the stop state.
  Docked mode's context menu keeps Stop/Resume computer use. The docked inline
  chat shares the foreground-input hold with the main Mimi page.
- Screen captures hide whichever form is visible (docked included) and restore
  only a form that is still wanted.
- Moving is unavailable off macOS or without the execution gate; the saved moving
  preference is kept while docked is shown. A moving surface failure is withdrawn
  first, then Mimi falls back to docked; choosing moving again (or Retry) restores it.

Acceptance status: workspace/Desktop builds, workspace typecheck and lint passed.
Isolated Bun regressions passed (901 tests in the host group; 403 passed and one
skipped in the UI/preload group, with overlap). A confined real Electron test
using a local mock model passed mode switching, interleaved requests, preview
closure and continued chat through the actual worker; 67 visibility samples had
no double-visible window. This is scripted app-level evidence, not compositor
or native hit testing. A second round (local only, see plan §9.6) added three
cold restarts in one isolated HOME (legacy enabled+320 → moving at 200 with
legacy files byte-identical; visible/mode/size/positions restored; a closed Mimi
stays hidden) across six independent entries with 0 double-visible samples, and
native checks in an owned fullscreen Space: WindowServer listed both forms on
screen, per-window captures show the expected pixels, native right-click/click/
keys switch forms, and 962 WindowServer samples during interleaved switching
never had both on screen. Multi-display/mixed-DPI was accepted on real
hardware on 2026-11-02 (built-in 2×, a 2× 4K screen at negative x, a 1× QHD
screen at negative y; plan §9.8): placement, edges, switching, native
cross-display drags, cold restarts and simulated display loss all passed, and
three defects were fixed — the docked pet is now a panel so it shows over another
app's fullscreen Space, it no longer uses `moveTop()` on macOS (that left a white
backing on 1× displays), and the moving form no longer hides CodeShell's Dock
icon. Still open: physical hot-unplug (only simulated), capture hiding through
the real CUA driver channel, ⌘⇧Esc in a fullscreen Space, and packaged release
acceptance (see `docs/todo/mimi-single-entry-movement-plan.md` §9).
Merged in PR #267; a local packaged candidate of that exact tree passed
`e2e-mimi-presence-packaged` in a private HOME (plan §9.7).

See `packages/desktop/resources/mimi-live2d/README.md` for the optional official
sample model, version pins, and separate Core/model licensing. Downloaded sample
assets and Core are excluded from the application package by default.

## Comparison with the pinned CUA virtual cursor

Source review targets `trycua/cua` tag `cua-driver-rs-v0.34.1`, matching the
desktop lockfile. This is an implementation comparison, not a measured latency
or visual acceptance result.

| Concern            | Native agent cursor                                                                       | Current companion and required change                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Position authority | Window-scoped operations can move a virtual cursor without moving the human's OS pointer. | Never derive an operation target from the human pointer. Unknown targets leave the pet in place.                                 |
| Execution timing   | The driver can await cursor arrival before input and supplies semantic begin/end events.  | The MCP observer sees request/response boundaries, not resolved input stages. Strict synchronization needs an additional bridge. |
| Appearance         | The default 42-point theme is authored in dotLottie and compiled into a bounded artifact. | Keep the full character renderer and its sprite/Live2D adapter; use a separate exact action hotspot.                             |
| Playback           | Native actions distinguish one-shot, held and loop playback, with end transitions.        | The current brief cues are an experiment. Authored gestures should follow the corresponding action lifecycle.                    |
| Human interaction  | The native overlay passes mouse input through.                                            | The pet adds explicit drag/chat priority and must remain interactive.                                                            |
| Multiple displays  | The pinned macOS overlay draws on `NSScreen.mainScreen`.                                  | Keep independent per-display placement and actual window-origin conversion; do not copy this limitation.                         |

`get_agent_cursor_state` exposes the same-session registry's global-point
`position`, `visual_state`, theme and motion settings. This is a last commanded
target, not a stream of interpolated animation positions. It does not expose
all display bounds and cannot inspect an unrelated Codex CUA connection. The
native position and semantic hooks are in-process Rust interfaces; no public
MCP event subscription was found in the reviewed transport surface.

The next accurate integration is: resolved CUA target → approach/arrival →
action begin/end → shared operation hotspot and character gesture. Merely
changing the pet image or copying OS-pointer coordinates cannot establish that
contract. Until this is connected and visibly checked on the selected external
display, the experiment must not be reported as full visual acceptance.

Official pinned sources:

- [Window vs desktop cursor modes](https://github.com/trycua/cua/blob/cua-driver-rs-v0.34.1/libs/cua-driver/rust/crates/platform-macos/src/tools/move_cursor.rs)
- [Public cursor snapshot](https://github.com/trycua/cua/blob/cua-driver-rs-v0.34.1/libs/cua-driver/rust/crates/platform-macos/src/tools/cursor_tools.rs)
- [Theme and playback state](https://github.com/trycua/cua/blob/cua-driver-rs-v0.34.1/libs/cua-driver/rust/crates/cursor-overlay/src/theme.rs)
- [Native overlay, coordinates and arrival](https://github.com/trycua/cua/blob/cua-driver-rs-v0.34.1/libs/cua-driver/rust/crates/platform-macos/src/cursor/overlay.rs)
- [Position hook](https://github.com/trycua/cua/blob/cua-driver-rs-v0.34.1/libs/cua-driver/rust/crates/cua-driver-core/src/cursor_hook.rs)
- [Action lifecycle hook](https://github.com/trycua/cua/blob/cua-driver-rs-v0.34.1/libs/cua-driver/rust/crates/cua-driver-core/src/cursor_events.rs)
