# Built-in Browser Family (v1) Implementation Plan

The session tab contract and panel routing landed in `c1900ce5b` and `93d353540`. Task 5 records an intermediate design removed by `c6e6c5074`. Final packaged checks with the real driver, third-party login and full-screen stop remain in roadmap section 7.2.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** A session's agent can read and operate any tab of that session's built-in browser (its own hidden tab, panel tabs, popped-out panel tabs) without a user claim, can open a page in the panel, and is no longer asked before every click.

**Architecture:** The panel-tab execution path that already exists behind the user claim (`BuiltInTabClaimBackend`) stays. What changes is who creates the claim: when the model targets a panel tab of its own session (`switch_tab`, `tabId`, `navigate{show:"panel"}`), the Host creates a session-lifetime grant itself. The grant doubles as "the session's current panel target", so the panel's existing "in use by this conversation" UI is the visible indicator and its revoke control is the stop button. High-consequence actions ask through the Host approval router instead of being refused.

**Tech Stack:** TypeScript, Bun test via `node scripts/run-bun-test-shard.mjs`, Electron main, Puppeteer over `webContents.debugger`.

**Design source:** `docs/todo/control-surfaces-plan-20261130.md` in the main checkout (sections 3.2, 3.4, 4.2). Decisions confirmed by the user on 2026-11-30.

**Out of scope for v1:** per-app grants and web-area wake for the user's own browser (computer use), `type_text` / `steps`, downloads / uploads / iframes, moving automation off Playwright, deleting the Chrome extension, a new panel indicator (the existing selected-tab UI is reused), waiting while the user types in a panel tab.

---

## File map

| File                                                                   | Change                                                                                                                  |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/tool-system/browser-bridge.ts`                      | `BrowserTab.placement` / `focused`; `navigate(url, options?)`                                                           |
| `packages/core/src/tool-system/builtin/browser-tools.ts`               | descriptions; `set_value` alias; `show` on navigate; `list_tabs` rendering; `request_panel_access` no longer advertised |
| `packages/core/src/tool-system/builtin/index.ts`                       | drop the preset ask rule for `click` / `type` / `select`                                                                |
| `packages/core/src/protocol/server.ts`                                 | pass `show` through the worker bridge                                                                                   |
| `packages/core/src/tool-system/external-tool-exposure.reviewed.json`   | new contract fingerprints for `browser_act`, `browser_navigate`                                                         |
| `packages/core/src/prompt/sections/browser.md`                         | routing rules; panel tabs are directly usable; no extension route                                                       |
| `packages/desktop/src/main/browser-driver/automation-host.ts`          | `BrowserActionRequest.show`; `AutomationDeps.listTabs` returns placement                                                |
| `packages/desktop/src/main/browser-driver/active-guest.ts`             | `listGuestsForBucket` reports `placement` and `focused`                                                                 |
| `packages/desktop/src/main/browser-runtime/built-in-handoff.ts`        | `grantFromHost`, `beginRun`, approver seam                                                                              |
| `packages/desktop/src/main/browser-runtime/dispatch.ts`                | list all tabs; switch to panel tabs; open in panel; panel access without a prompt                                       |
| `packages/desktop/src/main/browser-runtime/panel-open.ts` (new)        | ask the owning window to open a URL in the panel and wait for the guest                                                 |
| `packages/desktop/src/main/browser-runtime/browser-approvals.ts` (new) | one seam for "confirm this high-consequence browser action"                                                             |
| `packages/desktop/src/main/browser-driver/background-runtime.ts`       | ask instead of refusing when an approver is wired                                                                       |
| `packages/desktop/src/main/browser-session-ipc.ts`                     | a user selection no longer closes the agent's hidden tab                                                                |
| `packages/desktop/src/main/external-runtime-computer-use.ts`           | instructions match the routing rules                                                                                    |

## Task 1: Core contract

- [x] `browser-bridge.ts`: add to `BrowserTab` the optional fields `placement?: "hidden" | "panel" | "window"` and `focused?: boolean`; change `navigate` to `navigate(url: string, options?: { show?: "hidden" | "panel" }): Promise<BrowserResult>`.
- [x] `server.ts`: `navigate: (url, options) => call("navigate", { url, ...(options?.show ? { show: options.show } : {}) })`.
- [x] `browser-tools.ts`: tests first in `browser-tools.test.ts`:
  - `set_value` calls `bridge.type(ref, text)`.
  - `browser_navigate{show:"panel"}` calls `bridge.navigate(url, { show: "panel" })`; an unknown `show` is rejected.
  - `list_tabs` prints `(hidden, yours)`, `(panel)`, `(panel, user is viewing)` and marks the active one.
- [x] Implement, rewrite the three tool descriptions, remove `request_panel_access` from the enum and description (the handler case stays for hosts that still send it).
- [x] `builtin/index.ts`: remove the `defaultPermissionRules` entry of `browser_act`; fix the comment above it.
- [x] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/core/src/tool-system/builtin/browser-tools.test.ts packages/core/src/tool-system/external-tool-exposure.test.ts packages/core/src/tool-system/registry-defaults.test.ts`; update the two fingerprints in `external-tool-exposure.reviewed.json` to the values the exposure test reports.
- [x] Commit `feat(core): browser tools address every tab of the session's browser`.

## Task 2: Prompt

- [x] Rewrite the first, third, fourth and the "Closing the task window" bullets of `browser.md`: routing rules (connector first; built-in browser in the background by default; a page already open in the built-in browser is found with `list_tabs` and used directly; the user's own browser and other apps go through computer tools; never work around a refusal), and drop every sentence about grants, `request_panel_access` and the Chrome extension.
- [x] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/core/src/preset/browser-section-gate.test.ts packages/core/src/prompt/composer-tool-listing.test.ts`.
- [x] `external-runtime-computer-use.ts`: replace the "A page in CodeShell's built-in browser…" sentence with the same routing wording; update its test expectations if they quote the text.
- [x] Commit `docs(prompt): one routing rule for the built-in browser and computer use`.

## Task 3: Host grants without a user gesture

- [x] Tests first in `built-in-handoff.test.ts`:
  - `grantFromHost(sessionId, guestId)` grants a tab of the session's bucket for the session's lifetime and refuses a tab of another bucket.
  - `beginRun(sessionId)` clears a revocation marker but keeps a live grant.
  - a sensitive ref is approved through the injected `approve` and proceeds; declined stays refused.
- [x] Implement `grantFromHost`, `beginRun`, and `approve?: (sessionId, summary) => Promise<boolean>` in `BuiltInHandoffDeps` (passed to `dispatchAction` instead of `undefined`).
- [x] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/browser-runtime/built-in-handoff.test.ts`.

## Task 4: Dispatch

- [x] Tests first in `dispatch.test.ts`:
  - `listTabs` returns the hidden tab and every panel tab of the session, with `placement`, and marks the granted panel tab active.
  - `switchTab` to a panel tab id grants it from the Host and later actions reach the claim backend; `switchTab` to the hidden tab id clears the grant and reaches the runtime.
  - `requestPanelAccess` selects the session's focused panel tab without prompting; with no panel tab it reports that none is open.
  - `navigate{show:"panel"}` opens the URL in the panel, selects the new guest, and does not create a hidden target; a timeout reports failure.
  - a child task still cannot reach panel tabs.
- [x] Implement in `dispatch.ts` and the new `panel-open.ts` (`openInPanel(sessionId, url)`: find the owning window of the session, send `browser:open-url`, resolve with the guest id once a new guest registers for the session's bucket, 15 s timeout).
- [x] `active-guest.ts`: `listGuestsForBucket` adds `placement` (`"window"` for a popout) and `focused`.
- [x] `browser-session-ipc.ts`: remove the `browserRuntime.close(...)` after a user grant.
- [x] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/browser-runtime/dispatch.test.ts packages/desktop/src/main/browser-runtime/panel-access-request.test.ts packages/desktop/src/main/browser-driver/active-guest.test.ts packages/desktop/src/main/external-session-browser-access.test.ts`.
- [x] Commit `feat(desktop): the agent uses panel tabs of its own session directly`.

## Task 5: Confirm instead of refuse

- Historical step: `browser-approvals.ts`: `setBrowserActionApprover(fn)` / `confirmBrowserAction(sessionId, summary)`; unset means "refuse", exactly as today.
- Historical step: Wire it where the external-runtime approval router is created: `setBrowserActionApprover((sessionId, summary) => approvals.request(sessionId, { toolName: "Browser action", description: summary, riskLevel: "high", onceOnly: true, args: {} }).then((d) => d.approved))`.
- Historical step: `background-runtime.ts`: new option `approve?: (ownerId, summary) => Promise<boolean>`; on a high-consequence ref ask first and proceed when approved; without an approver keep "requires an interactive browser session". Tests in `background-runtime.test.ts` for approved / declined / no approver.
- Historical step: Run the background-runtime and built-in-handoff tests.
- Historical step: Commit `feat(desktop): confirm high-consequence browser actions instead of refusing`.

## Task 6: Verify and package

- [x] `bun run build`, then `bun run typecheck:workspaces`, `bun run lint`.
- [x] `node scripts/run-bun-test-shard.mjs --timeout 30000` over every test file touched, plus `tests/package-boundaries.test.ts` and the architecture budget tests.
- [ ] Desktop build and local package from this branch; queue the install after withdrawing the older queued job.

## Self-review

- Spec 3.2 rules 1 to 6: rule 1 and 2 are Task 4; rule 3 is the absence of any focus-driven retarget in Task 4 (asserted by the "switching the visible tab does not change the target" case); rule 4 is `show:"panel"`; rule 5 is unchanged takeover; rule 6 is the bucket check kept in `grantFromHost` and the child-task case.
- Spec 3.4 "removed": claim and request are replaced by Task 3 and 4 (the UI stays as the indicator); the preset ask rule is Task 1; confirm-not-refuse is Task 5.
- Not covered in v1 and listed under "Out of scope": waiting while the user types in a panel tab, and everything on the computer-use side.

## Implementation record

What shipped, where it differs from the tasks above, and what real use showed.

**Verification.** Unit and contract tests for every touched file; the
external-session acceptance (`test:e2e:external-session-acceptance`) for the
scripted path; and trial runs in real Electron with real models through a
provider key, on a throwaway home: a cheap model, an expensive one, and the
default one, each asked in plain language to read the page open in the panel,
click an ordinary button, click "Pay now" (declined, then confirmed), open a page
in the panel, open a page in the background, and switch to a panel tab the user
is not looking at.

**Found by the trials, fixed here.**

- A panel tab opened in a brand-new conversation was never registered. The
  panel attaches its first tab before the first message creates the Session;
  the registration asked for the Session, failed, and was dropped. The tab is
  now registered with its conversation and found once the Session exists
  (`sessionForAttachedGuest`).
- "Full access" answered the confirmation by itself. The renderer approves
  every prompt in that mode, so a payment click went through with nobody
  asked. A confirmation is now marked `mustAsk` and shown in every mode.
- `show:"panel"` replaced the page the user had open when the agent was
  already driving that tab. It now opens a new tab; only a tab the agent
  opened itself is reused.
- Only the selected panel tab was registered, so a tab the user had not
  clicked since launch could not be listed. Every mounted tab registers; a tab
  nobody is viewing never becomes "the one the user is viewing".
- The card showed an internal request name twice. It is worded from a
  structured presentation (`shared/browser-confirmation.ts`): what is about to
  be done, to which control, on which site, and why this one is always asked.
- A confirmed click looked like any other success, so every model told the
  user that nothing had needed confirming. The result now says the host asked
  and the user confirmed.
- A careful model asked in chat before it would click a payment button, on top
  of the host's own confirmation. The prompt now says to attempt an action the
  user asked for and let the host's confirmation be where they decide.

**One instruction for the whole job.** Given a single message (expand the
details, pay, open a second page in the panel, look at a third in the
background, then report), all three models finished it in one turn with one
confirmation card and no other prompt.

**Differences from the tasks.** `host-hooks.ts` replaced `browser-approvals.ts`
and `session-tabs.ts` replaced `panel-open.ts`. A confirmation carries a
structured `BrowserConfirmation`, not a summary string. A declined
confirmation returns `NEEDS_HUMAN` with one sentence shared by both paths.
The acceptance fixture can take a `ref` from an earlier observation
(`refFrom`), since refs carry a per-snapshot prefix.

**Known limits.**

- A popped-out panel is labelled as a panel tab, not as a separate window.
- An idle-evicted tab has no page and is not listed until it is selected again.
- The words that mark a control as high-consequence are the existing list
  (`SENSITIVE_WORDS`). It is broad ("confirm", "remove"); the confirmation
  policy shared with computer use is later work.
- With no per-click prompt, a model may click an ordinary control while
  reading a page the user has open. One model expanded a "details" section
  unprompted; it left "Pay now" alone and said why.
- Browser tools are discovered through tool search, which costs a round trip
  on a conversation's first browser request.
