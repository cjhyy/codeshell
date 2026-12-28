# Mimi CUA character prototype

The desktop companion is the opt-in **moving mode** of the single desktop Mimi
(see "One Mimi" below), with a replaceable character renderer. The first effect set uses Mimi's bundled full-body sprite atlas. The Live2D prototype was removed.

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
complete field strings without artificial character delays. Animation follows
the speed of the input. The two short waits it does add are listed under "A
batch on stage" below.

## Interaction contract

- Hover takes priority over automatic movement and working gestures.
- Drag places the pet in global desktop logical coordinates and pins it there:
  after release she stays exactly where she was dropped until the next computer
  action takes her back to the work. Dragging does not open chat. The saved
  position is clamped after monitor changes.
- Click opens the Mimi chat in a bubble beside her (the full Mimi page is one
  click away from it). The character itself never takes keyboard focus; the
  bubble does while it is open for typing.
- The context menu can resume following CUA actions after manual placement,
  switch Mimi to docked mode, or close Mimi.
- She is never frozen. Between operations she stands, looks to where the batch
  goes next, and passes the time with small acts of her own. At rest she does
  something every 2 to 5 seconds. After four quiet minutes she naps; between two
  naps of about half a minute she is up for two or three acts. Settings →
  animation intensity makes all of this calmer or livelier.
- Text input follows the real operation with a short completion tail.
  Reduced-motion mode suppresses gesture playback, these acts and movement
  easing.
- Her drawn outline accepts pointer interaction, her head included, while she
  rests, works or walks; only while a striking pose sits on the control being
  clicked does she pass input through. The rest of the transparent surface,
  including the empty parts of her image and character box, passes input
  through. While the pointer is on her, her outline glows. See "Pointer hit
  area, hover glow and drop placement" below. A human interaction suppresses incoming CUA
  animation and movement. Dragging does not stop work.
- Stopping work is an execution-side action, not a character state: the
  character menu, Command/Ctrl+Shift+Escape and Settings → Computer Use all
  hold the input gate until the user resumes. Opening the Mimi chat holds only
  foreground input.

## Signals and yielding (P1, 2026-11-30)

- **Start targets.** An element token or a pixel of the latest read's
  screenshot (same `capture_id`, no mutation since) gives the landing point when
  the action starts (`targetSource` `element` / `pixel`). Every step of a
  `run_steps` batch gets its own target this way. A control the step names by
  role or label has one when exactly one control in the windows read so far
  answers to it. Text and keys that name no control belong to the window's only
  text field, if it has exactly one. Otherwise she goes to the window once and
  works there; nothing is highlighted, for the control is not known. The
  native cursor can refine individual pointer calls when the driver reports it.
- **Input waits for her.** A click, key, drag or text entry with a target goes
  out once she stands there and begins the gesture, after 900 ms at the latest.
  Until 2026-12-25 a click left as soon as the control was outlined, so the page
  changed before she had touched it. A scroll waits at most 120 ms. Nothing
  waits when she is hidden, held, or highlights are off.
- **Captures.** Window-scoped reads (`get_window_state`, the batch's
  `observe`) never hide the character: a window screenshot cannot contain it.
  Desktop captures and opaque calls still do, by making the shown window
  transparent (`setOpacity(0)`) instead of hiding it.
- **Character only.** The helper starts the driver with `serve --no-overlay`:
  no driver arrow, no per-click cursor dwell.
- **Window tracker** (`companion-window-tracker.ts`, in the proxy). While
  input flows it reads `list_windows` over the side connection every 200 ms and
  reports each watched window as visible / moved / hidden (covered ≥ 60 %,
  minimized, other Space) / closed. It asks for the windows on the screen, which
  takes the driver a few milliseconds. The list of all windows takes a fresh
  driver a second, so it is read only when a watched window is missing.
- **Foreground by default.** The instructions tell the model to call
  `bring_to_front` once at the start of a task the user watches, to leave the
  window there, and to work in the background when the user asks for that or
  nobody is watching. The first read or input of a window the user cannot see
  carries one note saying so, once per Session and application. The model
  decides; the proxy never raises a window itself.
- **Opening an application.** The driver starts an application in the background
  and takes the focus back at once. An editor that waits to be active before its
  first window then shows none, and the driver's `bring_to_front` needs a window
  (cmux activates the application by pid instead). So after `launch_app`, or a
  `bring_to_front` refused for want of a window, the proxy opens the running copy
  once more, as a click in the Dock does, waits up to 2.5 s for its window and
  answers with it (`launched-app.ts`); she runs to that window. The driver's own
  `bring_to_front` then raises it: for 8 s after some launches the driver pushes
  back whatever anyone else raised. `background: true`, an option of CodeShell's
  own, keeps it behind.
- **Finder folders.** The driver opens them on its AppKit main thread, which it
  parks under `--no-overlay`, and fails after 10 s. The proxy opens them itself.
- **While the user is there.** Starting an application takes no focus and never
  waits. Coming to the front waits up to 5 s for a pause in typing; a moving
  mouse does not hold it. After that a launch stays in the background and
  `bring_to_front` is refused as `user-active`. Input that moves the real
  pointer still waits for both.
- **Work behind another window.** Nothing is drawn on the window in front, and
  no input waits. She runs about near where she stood, at most every 2.6 s, does
  each step there and says that she works in the background. Covered on her way,
  she finishes the trip. When the window is back in sight she runs to the
  current control and goes on there. A closed window ends her gesture.
- **Performing.** `perform` is a tool of the proxy, not of the driver: one to
  eight acts (dribble, shoot, kick, dance, run, wave, cheer, think, sleep) that
  she plays one after another, 3.2 s each. The model chooses them from what the
  user asks for. The end of the run does not cut a show; Stop, work and the
  user's hand on her do.
- **Yield to the user (D4).** When the user has typed or clicked in the last
  2 s and the frontmost window is the call's target, the proxy holds that input
  (`held` notice) and forwards it once they pause or switch away (`released`).
  Reads are never held; other windows and Sessions are not affected; stop and
  cancel end the wait at once. After 120 s (45 s for external CLIs, whose MCP
  clients may time out sooner) the call is refused with `user-in-target`.
- **Notices.** `held`, `released`, `refused` (with the gate reason) and
  `window` travel as `type:"notice"` lines on the activity channel; the
  character state carries them as `work`. Content-free.
- **Tools offered.** 29 of the driver's 63 tools, and `perform`; see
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
  the window. The main process times nothing but the steps of a batch.
- **Acts.** `character-acting.ts` lists what a sprite character can do (cells,
  how long each is held, the contact cell) and which acts suit a click, a link,
  a field, a scroll and so on. `acting.ts` never picks the act that was seen
  last, and decides what she does between operations. `SpriteActor.tsx` plays
  them; `sprite-act.ts` stretches or shortens an act to the time there is.
- The work-state layer highlights the target control during input. A held
  action shows a steady amber window outline and a short waiting message.
  Routine input does not animate the window border or display an ordinal for
  each tool operation.
- **Settings → Computer Use**: show highlights, animation intensity
  (light/standard/rich), pause while you use the target window, and motion
  rules (advanced, JSON diff with check / save and preview / restore).
- **Bench**: `npx electron scripts/bench-companion-motion.mjs` after
  `bun run build` (offscreen; `--shots <dir>` saves frames).

## A batch on stage (2026-12-25)

`run_steps` is one driver call. It stays one call: splitting it would cost a
round trip per step. The driver reports nothing until the whole batch is done,
so the character follows the request itself.

- `batch-plan.ts` turns the steps into a list of actions with their targets and
  estimated durations; text, labels and values are left out. The start event
  carries this list.
- `step-timeline.ts` sets when she leaves for each step, so that she touches the
  control when the driver does. `companion-choreographer.ts` plays the list, and
  each step is an ordinary activity (`<operation>#<position>`) for the renderer.
  She travels, acts and leaves for the next control without returning to rest.
- The end of the call has the last word. If it comes early she hurries through
  the remaining steps, and on a failure she turns back to the step that failed.
- `StepPace` corrects the durations. The driver takes about 190 ms per step on a
  page that changes at once, 350 ms in a native window and 700 ms where nothing
  changes. Every finished call adjusts the estimate for that application. Being
  early looks right and being late does not, so a quick call is believed at once
  and a slow one when the next is slow as well. Half a second of the first call
  counts as waking the application up.

What it costs:

- A batch whose caller set no `delay_ms` gets 300 ms between its steps, and only
  while she is on stage. The pauses of one batch add up to at most 3 s, because
  the driver ends a batch after 60 s. A `delay_ms` from the model is never
  changed.
- A stop also ends a batch the driver already has, with the step it is in; see
  "How a call ends" in `docs/desktop-computer-use.md`.
- The first step of a batch, or a single action, waits until she is there. Such
  a trip takes at most 0.48 s, and the wait ends after 0.9 s in any case.

`move_cursor` needs the driver's cursor overlay, which CodeShell turns off, so
the driver would refuse it and stop the batch. The proxy takes it out: she goes
there herself, and the model is told that the application saw no pointer
movement.

Checks on 2026-12-25, with the stock 0.73.7 driver, a disposable web form and
the character rendered offscreen: 20 of 20 inputs found her at the control
playing the matching act. In the first batch she was up to 0.68 s early, for the
page receives its first focus late. From the second call on her act began at
most 0.11 s from the moment the page received the input. With the form behind
another window all 11 inputs had their act and she stayed where she was; when
the form came back halfway, she left for its control 0.4 s later. Not yet
checked: a live model on the installed application.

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

The fixture uses background `set_value` to replace each field. On macOS Chrome,
stock 0.66.0 also delivered a single `type_text` call with a positive
`delay_ms` as individual key events in the Python documentation search field.
The background window retained the final mixed Chinese and English value
while the other application kept focus. Other controls can accept a whole
string through accessibility, so verify the visible effect on the target.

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

## Pointer hit area, hover glow and drop placement (2026-12-03)

Merged in PR #471 (`2013c47af`) and PR #495 (`6e31a25ec`). The user reported
that Mimi sometimes could not be dragged, that the chat bubble opened by a click
could not be clicked, and that clicks next to her head often missed.

Causes found:

- **Snap-back after a drop.** After release the motion engine kept drawing her at
  the destination of the segment it was playing before the drag, so a drop
  looked as if the drag had failed.
- **Head outside the hit area.** Key-pose characters (Maki, Shiro) are scaled so
  every pose has the same head size. At the default 200 DIP box the drawn image
  is about 230–285 DIP tall in the upright poses and most of the head sits 60–110 DIP above the 140×200
  character box (180–250 DIP above it in the 1.5× poses drawn on a control). The
  part outside the box took the pointer only while she rested, so a click on
  her head while she worked or walked went to the app below. A hover could not
  start there either, so she stayed click-through.
- **Transparent parts blocked clicks.** While she rested, the whole image
  rectangle and the whole box took the pointer, including the empty corners
  beside her head and the space under an extended leg.
- **Click again in place after opening the chat.** Opening the chat made her
  window click-through again even with the pointer still on her. Without a new
  mouse move, the next click fell through.

Capabilities now:

- Each pose in a character's `poses.json` carries a `hit` outline: flat x, y
  image-pixel pairs traced from the image alpha (threshold 64) and grown by
  10 image px. `scripts/mimi-pack/poses.py outline` generates it, and the
  character pack guideline requires running it. The parser rejects outlines
  outside the image.
- The outline is applied as a `clip-path` on a hit layer that is mirrored with
  the image. When a pose has an outline, the character box and the image
  rectangle do not take the pointer, except while she is held, so the drag's
  pointer capture keeps a target. A pose without an outline keeps the old
  rule: the image rectangle at rest only.
- Hovering or holding her lights her silhouette with a warm `drop-shadow` glow.
  It is drawn from the same pixels, so it matches what takes the click.
- After a tap opens the chat, a pointer still resting on her reports hover
  again, so the next click lands on her.
- After a drop, a pinned Mimi is drawn at her saved position until the host
  unpins her for the next operation.

Cases (A = automated regression in `packages/desktop/src/renderer/pet/live2d`,
C = hit test in real Chromium, offscreen Electron with the real `companion.css`
and Maki's `stand` pose at size 200, M = manual on the installed app):

| #   | Case                                                             | Expected                                                                                      | Evidence                                                                              | Status      |
| --- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ----------- |
| 1   | Point on her head, above the character box, at rest              | Hits her outline                                                                              | C                                                                                     | Pass        |
| 2   | Same point while she types (working)                             | Hits her outline (old: passed through)                                                        | A `a key-pose character takes the pointer by her outline, except mid-strike`          | Pass        |
| 3   | While a click strike lands on a control                          | Passes through to the control                                                                 | A same test                                                                           | Pass        |
| 4   | Empty corner beside her head, inside the image rectangle         | Passes through (old: blocked)                                                                 | C                                                                                     | Pass        |
| 5   | Transparent top-left / bottom-right corners of the character box | Passes through (old: blocked)                                                                 | C                                                                                     | Pass        |
| 6   | Character box while held (dragging)                              | Box takes the pointer, so capture is kept                                                     | C                                                                                     | Pass        |
| 7   | Every bundled Maki and Shiro pose                                | Has an outline spanning the full image height; the default stand is drawn taller than its box | A `every bundled pose has a hit outline that reaches the top of her head`             | Pass        |
| 8   | Outline outside the image, or an odd number of values            | Library rejected                                                                              | A `a hit outline becomes a clip-path over the image and must stay inside it`          | Pass        |
| 9   | Pointer enters her, then leaves                                  | Glow on, then off                                                                             | A `hovering lights up her outline until the pointer leaves`                           | Pass        |
| 10  | Tap opens the chat, pointer stays on her                         | Hover reported again after `end`, so the next click lands                                     | A `a tap that opens the chat keeps her clickable while the pointer rests on her`      | Pass        |
| 11  | Tap that ends off her                                            | `leave`, no new hover                                                                         | A `a tap that ends off her does not claim the mouse again`                            | Pass        |
| 12  | Drag, release, then the next computer action                     | Stays at the drop point, then goes to the work                                                | A (PR #471) `the animation keeps the dropped position until the next computer action` | Pass        |
| 13  | Glow on light and dark backgrounds                               | Visible on both, not heavy                                                                    | Offscreen render of Maki `stand` and `kick`                                           | Pass        |
| 14  | Click her head while she works or walks                          | Opens the chat bubble, no click reaches the app below                                         | M                                                                                     | Not yet run |
| 15  | Hover feel and glow colour on the real desktop                   | Glow follows her as she moves                                                                 | M                                                                                     | Not yet run |
| 16  | Open the chat, click her again without moving                    | Closes the bubble                                                                             | M                                                                                     | Not yet run |
| 17  | Drag and drop on another app's window                            | Stays where dropped                                                                           | M                                                                                     | Not yet run |

Automated: 629 tests across `src/renderer/pet`, `src/main/computer-use` and the
Mimi/bubble main tests passed. Desktop typecheck passed, `lint:baseline` was at
baseline, and CI passed 18/18 on both PRs. Without the fix, the three new
renderer tests fail. A local package of `6e31a25ec` (app.asar `dba91c83…`,
signed with the local identity) is queued to install when CodeShell quits.
Cases 14–17 wait for that install.

### Follow-up on pointer handling (2026-12-22)

The moving window now samples the OS cursor in the main process and receives
outline updates from the renderer. The focused chat bubble also controls the
window level. The [proposed hover and display recovery design](todo/post-014-mimi-pointer.md)
keeps edge hits stable during pose changes and binds each outline to a specific
window layout. Its geometry checks are separate from physical hot-plug and
native input acceptance.

Open issues as recorded on 2026-12-03 follow for historical context.

- **Hover latency.** Her window becomes clickable only after the renderer reports
  hover and main stops ignoring the mouse. A press right after the pointer
  arrives can still reach the app below. Proposed fix: main checks
  `screen.getCursorScreenPoint()` against her rect at a low rate while she is
  shown.
- **Bubble under the overlay while typing.** A focused bubble drops to the
  `floating` level, and the full-display overlay stays at `screen-saver` and
  calls `moveTop()` on every state publish. While the overlay is interactive (the
  pointer on her, or her menu open), the bubble cannot be clicked.
- Outlines are traced per band of rows, so the gap between a raised arm or leg
  and the body is part of the outline.

## Boundaries

The driver remains the only input authority. Its stdio proxy enforces the
host-owned input gate at dispatch time: a refused call never reaches the driver
and returns `computer_input_refused`. Accepted bytes pass unchanged apart from
CodeShell's own Session `_meta` key, the two changes to a batch described
under "A batch on stage" and the typing delay in `paced-typing.ts`. A targeted
input waits for the character before the proxy forwards it (see "Input waits for
her"). Screen captures wait up to 180 ms for the character to hide. Other
activity metadata
travels over the authenticated private Unix socket after forwarding. Typed text,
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
  Input and idle use the selected height. Mimi chooses another position when
  a control leaves too little room. The docked pet keeps its size (112 DIP window, 96 DIP image); on macOS it is a panel window, like the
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
acceptance.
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
| Appearance         | The default 42-point theme is authored in dotLottie and compiled into a bounded artifact. | Keep the full character renderer and its sprite renderer; use a separate exact action hotspot.                                   |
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
