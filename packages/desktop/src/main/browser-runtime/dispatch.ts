import { guestRecordForId } from "../browser-driver/active-guest.js";
import { recordBrowserActivity } from "./activity.js";
import {
  releaseBrowserDownloads,
  withBrowserDownloads,
} from "../browser-driver/electron-download.js";
import { hideBrowserPanelPointer, runBrowserInput } from "../browser-driver/input-control.js";
import { isSessionWideStop } from "../run-stop-signals.js";
/** Runtime-only dispatch for interactive engine sessions. */

import { browserTakeovers } from "./takeover.js";
import { openTakeoverTarget } from "./takeover-target.js";
import { browserActionBridge } from "../../shared/browser-action-bridge.js";
import type { ChildBrowserHost } from "../browser-driver/intercept.js";
import type { BrowserBridge, BrowserTab } from "@cjhyy/code-shell-core";
import {
  dispatchBrowserBridgeAction,
  type BrowserActionRequest,
} from "../browser-driver/automation-host.js";
import { loadBrowserAutomationPolicy } from "../browser-driver/load-policy.js";
import { isDomainAllowed } from "../browser-driver/policy.js";
import { browserRuntime, type BrowserRuntimeLike } from "./runtime.js";
import { builtInTabClaimBackend } from "./built-in-handoff.js";
import { interactiveBrowserRuntimeOwner } from "./dispatch-owner.js";
import { sessionPanelTabs, type SessionPanelTabs } from "./session-tabs.js";
import { BrowserTimeoutRecovery } from "./timeout-recovery.js";

export { interactiveBrowserRuntimeOwner } from "./dispatch-owner.js";

/** Tab id the Session's own background tab answers to before it has been opened. */
const OWN_TAB_ID = "background";
const MAX_TRACKED_OWN_TABS = 4096;
/**
 * Owners whose own tab this process has driven. Listing tabs must not open a
 * hidden window for a Session that has only ever used its panel tabs.
 */
const ownTabOwners = new Set<string>();

function rememberOwnTab(ownerId: string): void {
  ownTabOwners.delete(ownerId);
  ownTabOwners.add(ownerId);
  while (ownTabOwners.size > MAX_TRACKED_OWN_TABS) {
    ownTabOwners.delete(ownTabOwners.values().next().value!);
  }
}

/**
 * Panel tabs the agent opened itself, per Session. A later "show me this page"
 * loads into such a tab instead of piling up tabs; a tab the user opened is
 * never replaced that way. Ids are Electron webContents ids, never reused
 * within a process, so a closed tab's entry is inert.
 */
const agentOpenedPanelTabs = new Map<string, Set<number>>();

function rememberAgentOpenedTab(sessionId: string, guestId: number): void {
  const tabs = agentOpenedPanelTabs.get(sessionId) ?? new Set<number>();
  tabs.add(guestId);
  agentOpenedPanelTabs.delete(sessionId);
  agentOpenedPanelTabs.set(sessionId, tabs);
  while (agentOpenedPanelTabs.size > MAX_TRACKED_OWN_TABS) {
    agentOpenedPanelTabs.delete(agentOpenedPanelTabs.keys().next().value!);
  }
}

function result(ok: boolean, code: string, detail: string): string {
  return JSON.stringify({ ok, code, retryable: false, detail });
}

function succeeded(resultJson: string): boolean {
  try {
    return (JSON.parse(resultJson) as { ok?: unknown } | null)?.ok === true;
  } catch {
    return false;
  }
}

// Positive ownership: unknown or released child bindings cannot allocate a target.
// Pending calls retain this object after removal, so cancellation cannot expire.
const activeChildOwners = new Map<string, { sessionId: string; released: boolean }>();
function childOwner(sessionId: string, child: ChildBrowserHost): string {
  return `${interactiveBrowserRuntimeOwner(sessionId)}:child:${child.sourceSessionId}:${child.bindingId}`;
}

/** The worker emits activation only after obtaining the child's writer lease. */
export function activateChildBrowserRuntime(sessionId: string, child: ChildBrowserHost): void {
  const owner = childOwner(sessionId, child);
  if (!activeChildOwners.has(owner)) activeChildOwners.set(owner, { sessionId, released: false });
}

/** Release only the target allocated by this child run, including a resumed run. */
export function releaseChildBrowserRuntime(
  sessionId: string,
  child: ChildBrowserHost,
  runtime: BrowserRuntimeLike = browserRuntime,
): void {
  const owner = childOwner(sessionId, child);
  const lifetime = activeChildOwners.get(owner);
  if (lifetime) lifetime.released = true;
  activeChildOwners.delete(owner);
  browserTakeovers.cancelOwner(owner);
  releaseBrowserDownloads(owner);
  runtime.close(owner);
}

// The object captured by an in-flight call stays aborted when the next run starts.
const browserRuns = new Map<string, AbortController>();
const timeoutRecovery = new WeakMap<
  AbortSignal,
  {
    targets: Map<string, BrowserTimeoutRecovery>;
    end: AbortController;
  }
>();

function browserRun(sessionId: string): AbortController {
  let run = browserRuns.get(sessionId);
  if (!run) {
    run = new AbortController();
    browserRuns.set(sessionId, run);
  }
  return run;
}

export function forgetBrowserRun(sessionId: string): void {
  browserTakeovers.forgetSession(sessionId);
  hideBrowserPanelPointer(sessionId);
  browserRuns.get(sessionId)?.abort();
  browserRuns.delete(sessionId);
  releaseBrowserDownloads(interactiveBrowserRuntimeOwner(sessionId));
  for (const [owner, child] of activeChildOwners) {
    if (child.sessionId !== sessionId) continue;
    child.released = true;
    activeChildOwners.delete(owner);
    releaseBrowserDownloads(owner);
  }
  agentOpenedPanelTabs.delete(sessionId);
  ownTabOwners.delete(interactiveBrowserRuntimeOwner(sessionId));
}

function stopped(request: BrowserActionRequest): string {
  return request.action === "listTabs"
    ? "[]"
    : result(false, "BLOCKED", "The browser run was stopped.");
}

/**
 * Stop (`agent/cancel`) ends a session's run in Core, which stops waiting for
 * its browser actions. Actions already dispatched here keep running unless
 * they are abandoned too: a click waiting for its button to become enabled
 * would otherwise submit real input after Stop. Returns whether `message`
 * was such a cancellation.
 */
export function cancelBrowserActionsForStoppedRun(
  message: { method?: unknown; params?: unknown },
  runtime: BrowserRuntimeLike = browserRuntime,
): boolean {
  if (!isSessionWideStop(message)) return false;
  const sessionId = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) return false;
  cancelBrowserRunForSession(sessionId, runtime);
  return true;
}

export function cancelBrowserRunForSession(
  sessionId: string,
  runtime: BrowserRuntimeLike = browserRuntime,
): void {
  hideBrowserPanelPointer(sessionId);
  browserRun(sessionId).abort();
  browserTakeovers.cancelSession(sessionId);
  builtInTabClaimBackend.revoke(sessionId);
  const ownerId = interactiveBrowserRuntimeOwner(sessionId);
  runtime.cancelPending?.(ownerId);
  for (const childOwnerId of activeChildOwners.keys()) {
    if (childOwnerId.startsWith(`${ownerId}:child:`)) runtime.cancelPending?.(childOwnerId);
  }
}

/**
 * Closing the task window is the user's stop for the run that saw it; only the
 * next `agent/run` (a new request) lets explicit navigation reopen it. Child
 * owners are per binding, so a later child run never inherits the close.
 * Returns whether `message` started a run.
 */
export function beginBrowserRunForStartedRun(
  message: { method?: unknown; params?: unknown },
  runtime: BrowserRuntimeLike = browserRuntime,
): boolean {
  if (message.method !== "agent/run") return false;
  const sessionId = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) return false;
  beginBrowserRunForSession(sessionId, runtime);
  return true;
}

/**
 * The same reset for a session whose turns never travel as `agent/run`: an
 * external runtime's user message is its new request.
 */
export function beginBrowserRunForSession(
  sessionId: string,
  runtime: Pick<BrowserRuntimeLike, "beginRun"> = browserRuntime,
): void {
  const existing = browserRuns.get(sessionId)?.signal;
  if (existing) {
    timeoutRecovery.get(existing)?.end.abort();
    timeoutRecovery.delete(existing);
    if (existing.aborted) browserRuns.delete(sessionId);
  }
  runtime.beginRun?.(interactiveBrowserRuntimeOwner(sessionId));
  // A panel tab the user stopped (or closed) blocks only the request that saw it.
  builtInTabClaimBackend.beginRun(sessionId);
}

/** What routing across the Session's tabs decided for one request. */
type TabRoute =
  | { done: string }
  /** Run on the Session's own tab; `leavePanel` drops the panel selection once it succeeds. */
  | { own: true; leavePanel?: boolean };

/** Make a panel tab of this Session's browser the one browser actions drive. */
function selectPanelTab(sessionId: string, guestId: number): string {
  try {
    const status = builtInTabClaimBackend.grantFromHost(sessionId, guestId);
    return result(
      true,
      "OK",
      `browser actions now drive the panel tab "${status.title || "(untitled)"}" — ${status.url || "(blank)"}`,
    );
  } catch (error) {
    return result(false, "FAILED", error instanceof Error ? error.message : String(error));
  }
}

/** Every tab of the Session's browser: its own background tab, then the panel's. */
async function listSessionTabs(
  sessionId: string,
  runtime: BrowserRuntimeLike,
  ownerId: string,
  panel: SessionPanelTabs,
): Promise<string> {
  const selected = builtInTabClaimBackend.status(sessionId);
  const selectedId = selected.granted ? String(selected.guestId) : undefined;
  const panelTabs = panel
    .list(sessionId)
    .map((tab) => ({ ...tab, active: tab.tabId === selectedId }));
  let own: BrowserTab[] = [];
  if (ownTabOwners.has(ownerId)) {
    const lease = await runtime.acquire({
      ownerId,
      profileId: sessionId,
      visibility: "milestones",
      title: "CodeShell Browser Runtime — 需要你接管",
    });
    try {
      own = await lease.bridge.listTabs();
    } catch {
      own = [];
    } finally {
      lease.release();
    }
  }
  if (own.length === 0) {
    // Not opened yet: `browser_navigate` opens it, and this id selects it.
    own = [{ tabId: OWN_TAB_ID, url: "", title: "", active: true, status: "open" }];
  }
  return JSON.stringify([
    ...own.map((tab) => ({
      ...tab,
      placement: "hidden" as const,
      active: tab.active && selectedId === undefined,
    })),
    ...panelTabs,
  ]);
}

/** Open a page where the user can watch, and drive it there. */
async function navigateInPanel(
  sessionId: string,
  request: BrowserActionRequest,
  panel: SessionPanelTabs,
  signal: AbortSignal,
): Promise<string> {
  const url = request.url ?? "";
  if (!/^https?:\/\//iu.test(url)) {
    return result(false, "INVALID_ARGS", "the browser panel opens http(s) pages only");
  }
  // Already driving a tab it opened itself: load the page there instead of
  // piling up tabs. A tab the user opened keeps its page; this one gets a new tab.
  const selected = builtInTabClaimBackend.status(sessionId);
  if (
    selected.granted &&
    selected.guestId !== undefined &&
    agentOpenedPanelTabs.get(sessionId)?.has(selected.guestId)
  ) {
    const { show: _show, ...navigate } = request;
    const handled = await builtInTabClaimBackend.dispatch(sessionId, navigate);
    if (handled !== undefined) return handled;
  }
  if (!isDomainAllowed(url, loadBrowserAutomationPolicy())) {
    return result(false, "FAILED", `domain not allowed by whitelist: ${new URL(url).host}`);
  }
  if (signal.aborted) return stopped(request);
  const guestId = await panel.open(sessionId, url);
  if (signal.aborted) return stopped(request);
  if (guestId === undefined) {
    return result(
      false,
      "FAILED",
      "Could not open the page in the browser panel: no window is showing this conversation, " +
        'or the panel did not open in time. Use show:"hidden" to work in the background instead.',
    );
  }
  const selection = selectPanelTab(sessionId, guestId);
  if (!succeeded(selection)) return selection;
  rememberAgentOpenedTab(sessionId, guestId);
  return result(true, "OK", "opened in a new tab of the browser panel");
}

/**
 * Decide which tab of the Session's browser one request is for. The target is
 * the tab the model selected, never the one the user happens to be looking at.
 */
async function routeAcrossSessionTabs(
  sessionId: string,
  request: BrowserActionRequest,
  runtime: BrowserRuntimeLike,
  ownerId: string,
  panel: SessionPanelTabs,
  signal: AbortSignal,
): Promise<TabRoute> {
  switch (request.action) {
    case "requestPanelAccess": {
      // Kept for callers that still ask: the panel's tabs need no grant, so
      // this selects the one the user is viewing without prompting anyone.
      const guestId = panel.focusedGuestId(sessionId);
      return {
        done:
          guestId === undefined
            ? result(
                false,
                "NEEDS_HUMAN",
                "No tab is open in this conversation's browser panel. Open the page there " +
                  'with browser_navigate{show:"panel"}, or ask the user to open it.',
              )
            : selectPanelTab(sessionId, guestId),
      };
    }
    case "listTabs":
      return { done: await listSessionTabs(sessionId, runtime, ownerId, panel) };
    case "switchTab": {
      const guestId = panel.guestIdFor(sessionId, request.tabId);
      if (guestId !== undefined) return { done: selectPanelTab(sessionId, guestId) };
      // Any other id is for the Session's own tab; the runtime validates it.
      return { own: true, leavePanel: true };
    }
    case "navigate":
      if (request.show === "panel")
        return { done: await navigateInPanel(sessionId, request, panel, signal) };
      if (request.show === "hidden") {
        builtInTabClaimBackend.clearSession(sessionId);
        return { own: true };
      }
      break;
    default:
      break;
  }
  // The Session's current target: a selected panel tab, else its own tab.
  const handedOff = await builtInTabClaimBackend.dispatch(sessionId, request);
  if (handedOff !== undefined) return { done: handedOff };
  if (signal.aborted) return { done: stopped(request) };
  return { own: true };
}

/**
 * Execute one browser tool request against a runtime-owned target.
 *
 * The default target is the Session's own background in-app tab, sharing its
 * BrowserPanel profile. A tab the user has open in the panel belongs to the
 * same browser and is used once the model selects it by id; it is never
 * selected from focus alone. A child task only ever has its own tab.
 */
export async function dispatchInteractiveBrowserRuntimeAction(
  sessionId: string,
  request: BrowserActionRequest,
  runtime: BrowserRuntimeLike = browserRuntime,
  child?: ChildBrowserHost,
  panel: SessionPanelTabs = sessionPanelTabs,
): Promise<string> {
  const owner = child ? childOwner(sessionId, child) : interactiveBrowserRuntimeOwner(sessionId);
  if (child && !activeChildOwners.has(owner))
    return result(false, "TARGET_CLOSED", "child browser run has ended");
  if (request.action === "takeoverStatus") {
    return JSON.stringify(
      await browserTakeovers.status(
        owner,
        request.takeoverId ?? "",
        request.timeoutMs,
        request.cancelTakeover === true,
      ),
    );
  }
  if (!child && request.action === "requestTakeover") hideBrowserPanelPointer(sessionId);
  if (request.action === "requestTakeover" && request.takeoverId !== undefined) {
    if (
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.takeoverId) ||
      (request.reason !== undefined &&
        !["login", "verification", "user-request", "other"].includes(request.reason))
    )
      return result(false, "FAILED", "Invalid browser handoff request.");
    return JSON.stringify(
      await browserTakeovers.start(
        sessionId,
        owner,
        request.takeoverId,
        request.reason ?? "other",
        () => openTakeoverTarget(sessionId, owner, runtime, !!child, browserRun(sessionId).signal),
      ),
    );
  }
  if (browserTakeovers.waiting(owner))
    return request.action === "listTabs"
      ? "[]"
      : result(
          false,
          "NEEDS_HUMAN",
          "The user has control. Wait for the handoff card to be returned before using the browser.",
        );
  return withBrowserDownloads(owner, request, () =>
    runBrowserInput(sessionId, request.action, (globalStop) =>
      dispatchWithInputControl(sessionId, request, runtime, child, panel, globalStop),
    ),
  );
}

async function dispatchWithInputControl(
  sessionId: string,
  request: BrowserActionRequest,
  runtime: BrowserRuntimeLike,
  child: ChildBrowserHost | undefined,
  panel: SessionPanelTabs,
  globalStop?: AbortSignal,
): Promise<string> {
  const run = browserRun(sessionId).signal;
  let recoveryRun = timeoutRecovery.get(run);
  if (!recoveryRun) {
    recoveryRun = { targets: new Map(), end: new AbortController() };
    timeoutRecovery.set(run, recoveryRun);
  }
  const runSignals = [run, recoveryRun.end.signal];
  const signal = AbortSignal.any(globalStop ? [...runSignals, globalStop] : runSignals);
  if (signal.aborted) return stopped(request);
  const ownerId = child ? childOwner(sessionId, child) : interactiveBrowserRuntimeOwner(sessionId);
  const lifetime = child ? activeChildOwners.get(ownerId) : undefined;
  if (child && (!lifetime || lifetime.released)) {
    return JSON.stringify({
      ok: false,
      code: "TARGET_CLOSED",
      retryable: false,
      detail: "child browser run has ended",
    });
  }
  let leavePanel = false;
  if (child) {
    // A child task works in its own tab only.
    if (request.action === "requestPanelAccess") {
      return result(false, "FAILED", "a child task cannot request the user's BrowserPanel tab");
    }
  } else {
    // Resolve the Session's selected tab, including an ended selection, before
    // every action. Takeover must preserve target continuity like any other.
    const route = await routeAcrossSessionTabs(sessionId, request, runtime, ownerId, panel, signal);
    if ("done" in route) {
      const claim = builtInTabClaimBackend.status(sessionId);
      if (claim.granted && claim.guestId !== undefined) {
        const id = claim.guestId;
        recordBrowserActivity(
          sessionId,
          request,
          guestRecordForId(id)?.guest,
          route.done,
          () =>
            !signal.aborted &&
            !browserTakeovers.waiting(ownerId) &&
            builtInTabClaimBackend.status(sessionId).guestId === id,
        );
      }
      return route.done;
    }
    if (signal.aborted) return stopped(request);
    leavePanel = route.leavePanel === true;
    rememberOwnTab(ownerId);
  }

  if (request.action === "requestTakeover") {
    const lease = await runtime.acquire({
      ownerId,
      profileId: sessionId,
      visibility: "full",
      title: "CodeShell Browser Runtime — 需要你接管",
    });
    try {
      if (signal.aborted) return stopped(request);
      if (child && lifetime?.released) {
        runtime.close(ownerId);
        return JSON.stringify({
          ok: false,
          code: "TARGET_CLOSED",
          detail: "child browser run has ended",
        });
      }
      await lease.show();
      return JSON.stringify({
        ok: true,
        code: "NEEDS_HUMAN",
        retryable: false,
        detail:
          "Showing the same task-owned page in a separate Browser Runtime window. " +
          "This is not the docked BrowserPanel tab; that tab requires an explicit user grant.",
      });
    } catch (error) {
      return JSON.stringify({
        ok: false,
        code: "FAILED",
        retryable: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      lease.release();
    }
  }

  const lease = await runtime.acquire({
    ownerId,
    profileId: sessionId,
    visibility: "milestones",
    title: "CodeShell Browser Runtime — 需要你接管",
  });
  try {
    if (signal.aborted) return stopped(request);
    if (child && lifetime?.released) {
      runtime.close(ownerId);
      return JSON.stringify({
        ok: false,
        code: "TARGET_CLOSED",
        detail: "child browser run has ended",
      });
    }
    const targets = recoveryRun.targets;
    let recovery = targets.get(ownerId);
    if (!recovery) targets.set(ownerId, (recovery = new BrowserTimeoutRecovery()));
    const resultJson = await recovery.run(request.action, lease.bridge, signal, () =>
      dispatchBrowserBridgeAction(request, lease.bridge),
    );

    // Switching to the Session's own tab leaves the panel tab only once the
    // runtime has accepted the id, so a wrong id does not drop the selection.
    if (leavePanel && succeeded(resultJson)) builtInTabClaimBackend.clearSession(sessionId);
    if (!child) {
      const target = lease.takeoverContents?.();
      recordBrowserActivity(
        sessionId,
        request,
        target,
        resultJson,
        () =>
          !signal.aborted &&
          !browserTakeovers.waiting(ownerId) &&
          !builtInTabClaimBackend.status(sessionId).granted,
      );
    }
    return resultJson;
  } finally {
    lease.release();
  }
}

/**
 * Direct ToolContext bridge for sessions whose agent loop lives in Desktop
 * main. It intentionally dispatches through the same ownership/handoff router
 * as worker-originated browser actions.
 */
export function interactiveBrowserBridgeForSession(sessionId: string): BrowserBridge {
  const call = async <T>(request: BrowserActionRequest): Promise<T> => {
    const json = await dispatchInteractiveBrowserRuntimeAction(sessionId, request);
    return JSON.parse(json) as T;
  };
  return browserActionBridge(call);
}
