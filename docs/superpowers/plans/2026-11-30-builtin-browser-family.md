# Built-in Browser Family (v1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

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

- [ ] `browser-bridge.ts`: add to `BrowserTab` the optional fields `placement?: "hidden" | "panel" | "window"` and `focused?: boolean`; change `navigate` to `navigate(url: string, options?: { show?: "hidden" | "panel" }): Promise<BrowserResult>`.
- [ ] `server.ts`: `navigate: (url, options) => call("navigate", { url, ...(options?.show ? { show: options.show } : {}) })`.
- [ ] `browser-tools.ts`: tests first in `browser-tools.test.ts`:
  - `set_value` calls `bridge.type(ref, text)`.
  - `browser_navigate{show:"panel"}` calls `bridge.navigate(url, { show: "panel" })`; an unknown `show` is rejected.
  - `list_tabs` prints `(hidden, yours)`, `(panel)`, `(panel, user is viewing)` and marks the active one.
- [ ] Implement, rewrite the three tool descriptions, remove `request_panel_access` from the enum and description (the handler case stays for hosts that still send it).
- [ ] `builtin/index.ts`: remove the `defaultPermissionRules` entry of `browser_act`; fix the comment above it.
- [ ] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/core/src/tool-system/builtin/browser-tools.test.ts packages/core/src/tool-system/external-tool-exposure.test.ts packages/core/src/tool-system/registry-defaults.test.ts`; update the two fingerprints in `external-tool-exposure.reviewed.json` to the values the exposure test reports.
- [ ] Commit `feat(core): browser tools address every tab of the session's browser`.

## Task 2: Prompt

- [ ] Rewrite the first, third, fourth and the "Closing the task window" bullets of `browser.md`: routing rules (connector first; built-in browser in the background by default; a page already open in the built-in browser is found with `list_tabs` and used directly; the user's own browser and other apps go through computer tools; never work around a refusal), and drop every sentence about grants, `request_panel_access` and the Chrome extension.
- [ ] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/core/src/preset/browser-section-gate.test.ts packages/core/src/prompt/composer-tool-listing.test.ts`.
- [ ] `external-runtime-computer-use.ts`: replace the "A page in CodeShell's built-in browser…" sentence with the same routing wording; update its test expectations if they quote the text.
- [ ] Commit `docs(prompt): one routing rule for the built-in browser and computer use`.

## Task 3: Host grants without a user gesture

- [ ] Tests first in `built-in-handoff.test.ts`:
  - `grantFromHost(sessionId, guestId)` grants a tab of the session's bucket for the session's lifetime and refuses a tab of another bucket.
  - `beginRun(sessionId)` clears a revocation marker but keeps a live grant.
  - a sensitive ref is approved through the injected `approve` and proceeds; declined stays refused.
- [ ] Implement `grantFromHost`, `beginRun`, and `approve?: (sessionId, summary) => Promise<boolean>` in `BuiltInHandoffDeps` (passed to `dispatchAction` instead of `undefined`).
- [ ] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/browser-runtime/built-in-handoff.test.ts`.

## Task 4: Dispatch

- [ ] Tests first in `dispatch.test.ts`:
  - `listTabs` returns the hidden tab and every panel tab of the session, with `placement`, and marks the granted panel tab active.
  - `switchTab` to a panel tab id grants it from the Host and later actions reach the claim backend; `switchTab` to the hidden tab id clears the grant and reaches the runtime.
  - `requestPanelAccess` selects the session's focused panel tab without prompting; with no panel tab it reports that none is open.
  - `navigate{show:"panel"}` opens the URL in the panel, selects the new guest, and does not create a hidden target; a timeout reports failure.
  - a child task still cannot reach panel tabs.
- [ ] Implement in `dispatch.ts` and the new `panel-open.ts` (`openInPanel(sessionId, url)`: find the owning window of the session, send `browser:open-url`, resolve with the guest id once a new guest registers for the session's bucket, 15 s timeout).
- [ ] `active-guest.ts`: `listGuestsForBucket` adds `placement` (`"window"` for a popout) and `focused`.
- [ ] `browser-session-ipc.ts`: remove the `browserRuntime.close(...)` after a user grant.
- [ ] Run `node scripts/run-bun-test-shard.mjs --timeout 30000 packages/desktop/src/main/browser-runtime/dispatch.test.ts packages/desktop/src/main/browser-runtime/panel-access-request.test.ts packages/desktop/src/main/browser-driver/active-guest.test.ts packages/desktop/src/main/external-session-browser-access.test.ts`.
- [ ] Commit `feat(desktop): the agent uses panel tabs of its own session directly`.

## Task 5: Confirm instead of refuse

- [ ] `browser-approvals.ts`: `setBrowserActionApprover(fn)` / `confirmBrowserAction(sessionId, summary)`; unset means "refuse", exactly as today.
- [ ] Wire it where the external-runtime approval router is created: `setBrowserActionApprover((sessionId, summary) => approvals.request(sessionId, { toolName: "Browser action", description: summary, riskLevel: "high", onceOnly: true, args: {} }).then((d) => d.approved))`.
- [ ] `background-runtime.ts`: new option `approve?: (ownerId, summary) => Promise<boolean>`; on a high-consequence ref ask first and proceed when approved; without an approver keep "requires an interactive browser session". Tests in `background-runtime.test.ts` for approved / declined / no approver.
- [ ] Run the background-runtime and built-in-handoff tests.
- [ ] Commit `feat(desktop): confirm high-consequence browser actions instead of refusing`.

## Task 6: Verify and package

- [ ] `bun run build`, then `bun run typecheck:workspaces`, `bun run lint`.
- [ ] `node scripts/run-bun-test-shard.mjs --timeout 30000` over every test file touched, plus `tests/package-boundaries.test.ts` and the architecture budget tests.
- [ ] Desktop build and local package from this branch; queue the install after withdrawing the older queued job.

## Self-review

- Spec 3.2 rules 1 to 6: rule 1 and 2 are Task 4; rule 3 is the absence of any focus-driven retarget in Task 4 (asserted by the "switching the visible tab does not change the target" case); rule 4 is `show:"panel"`; rule 5 is unchanged takeover; rule 6 is the bucket check kept in `grantFromHost` and the child-task case.
- Spec 3.4 "removed": claim and request are replaced by Task 3 and 4 (the UI stays as the indicator); the preset ask rule is Task 1; confirm-not-refuse is Task 5.
- Not covered in v1 and listed under "Out of scope": waiting while the user types in a panel tab, and everything on the computer-use side.
