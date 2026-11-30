/**
 * Browser-automation host (Electron main side). Ties the worker's browser_*
 * tool requests to the actual webview:
 *   worker tool → ctx.browser → AgentServer emits a __browser_action__ request
 *   → agent-bridge hands the action here → we drive the active webview guest
 *     via the persistent, target-scoped Puppeteer driver → return JSON.
 *
 * Tracks the most-recently-attached browser-panel guest webContents as the
 * automation target (MVP: single active tab). Kept separate from agent-bridge
 * so the routing is unit-testable and the driver module stays UI-agnostic.
 */

import type {
  BrowserBridge,
  BrowserSnapshot,
  BrowserInspectOptions,
  BrowserWaitCondition,
} from "@cjhyy/code-shell-core";
import type { WebContents } from "electron";
import type { BrowserConfirmation } from "../../shared/browser-confirmation.js";
import {
  acquireElectronBrowser,
  authorizeElectronBrowser,
  releaseElectronBrowser,
  driverFor,
} from "./electron-cdp.js";
import {
  describeSensitiveAction,
  isDomainAllowed,
  isSensitiveAction,
  isWriteAction,
  SENSITIVE_WORDS,
  UNASKABLE_ACTION_DETAIL,
  UNCONFIRMED_ACTION_DETAIL,
  withConfirmationNote,
  type BrowserAutomationPolicy,
} from "./policy.js";

/** Product ref/sensitivity state survives tools while a target connection is live. */
const drivers = new Map<number, BrowserBridge>();
const knownGuests = new Map<number, WebContents>();
const guestDestroyListeners = new Map<number, () => void>();
/** High-consequence refs of the latest snapshot, with the name the user is asked about. */
const sensitiveRefsByGuest = new Map<number, Map<string, string>>();
const actionTails = new Map<number, Promise<void>>();

async function driverForGuest(guest: WebContents, deps: AutomationDeps): Promise<BrowserBridge> {
  rememberGuest(guest);
  // Unit-test seam; production always validates the live connection and never
  // returns a driver that was disposed by external debugger detachment.
  if (deps.createDriver) {
    let driver = drivers.get(guest.id);
    if (!driver) {
      driver = await deps.createDriver(guest);
      drivers.set(guest.id, driver);
    }
    return driver;
  }
  return driverFor(guest);
}

function rememberGuest(guest: WebContents): void {
  if (knownGuests.has(guest.id)) return;
  knownGuests.set(guest.id, guest);
  const onDestroyed = () => releaseGuest(guest.id);
  guestDestroyListeners.set(guest.id, onDestroyed);
  guest.once("destroyed", onDestroyed);
}

/** Explicit grant/resume; ordinary actions cannot clear a paused connection. */
export async function acquireGuest(guest: WebContents): Promise<void> {
  rememberGuest(guest);
  sensitiveRefsByGuest.delete(guest.id);
  await acquireElectronBrowser(guest);
}

export function authorizeGuest(guest: WebContents): void {
  rememberGuest(guest);
  sensitiveRefsByGuest.delete(guest.id);
  authorizeElectronBrowser(guest);
}

/** Release control, cancel pending waits, and preserve the target for a human. */
export function releaseGuest(id: number): void {
  const guest = knownGuests.get(id);
  if (guest) releaseElectronBrowser(guest);
  const onDestroyed = guestDestroyListeners.get(id);
  if (guest && onDestroyed) guest.removeListener?.("destroyed", onDestroyed);
  guestDestroyListeners.delete(id);
  const driver = drivers.get(id) as (BrowserBridge & { dispose?: () => void }) | undefined;
  driver?.dispose?.();
  knownGuests.delete(id);
  drivers.delete(id);
  sensitiveRefsByGuest.delete(id);
}

/** The action shape the worker sends (args of the __browser_action__ request). */
export interface BrowserActionRequest {
  action:
    | "snapshot"
    | "click"
    | "type"
    | "navigate"
    | "scroll"
    | "readContent"
    | "extractLinks"
    | "waitForLoad"
    | "hover"
    | "selectOption"
    | "pressKey"
    | "fetchImages"
    | "screenshot"
    | "listTabs"
    | "switchTab"
    | "requestTakeover"
    | "requestPanelAccess"
    | "resumeControl"
    | "inspect";
  inspect?: BrowserInspectOptions;
  ref?: string;
  text?: string;
  url?: string;
  dir?: "up" | "down";
  amount?: number;
  timeoutMs?: number;
  condition?: BrowserWaitCondition;
  /** readContent: opaque continuation from a previous read. */
  cursor?: string;
  /** readContent: requested text chunk size (driver clamps it). */
  maxChars?: number;
  /** selectOption: option value/text to choose. */
  value?: string;
  /** pressKey: key name or combination ("Enter", "Tab", "Control+a"). */
  key?: string;
  /** fetchImages: image refs (img1/vid1…) to fetch pixels for. */
  refs?: string[];
  /** switchTab: target tab id (webContents id string). */
  tabId?: string;
  /** navigate: put the page in the user's panel, or back in the Session's own tab. */
  show?: "hidden" | "panel";
}

/** Resolve a target webContents and approve sensitive actions. Injected so
 *  tests don't need Electron / the real settings store. */
export interface AutomationDeps {
  /** Grant and control generations captured by the caller; checked after waits. */
  isActive?: () => boolean;
  /** Test seam. Production uses the target-scoped Puppeteer connection. */
  createDriver?: (guest: WebContents) => BrowserBridge | Promise<BrowserBridge>;
  /** Test seam for explicit control recovery. */
  resumeGuest?: typeof acquireGuest;
  /** Current automation-target guest webContents, or null if no panel/tab. */
  activeGuest: () => WebContents | null;
  /**
   * Main-process browser target used when no renderer-owned panel is mounted.
   * Supplying this keeps ordinary agent runs headless until the result says a
   * human is needed. Policy enforcement remains the bridge owner's job.
   */
  backgroundBridge?: BrowserBridge;
  /**
   * Whether the active browser is external (the user's own Chrome, or a remote
   * one), so every WRITE needs explicit approval rather than only the ones
   * isSensitiveAction() flags. Optional: built-in sources omit it and keep the
   * existing behavior. See shared/browser-source.ts §6.3.
   */
  strictApproval?: () => boolean;
  /**
   * Ask whether this Session may still WRITE the active tab (§3.2). Optional:
   * a host with no lease wiring stays permissive, exactly as before.
   * Read-only actions never consult it — observation must not contend for a
   * writer lock.
   */
  validateTabControl?: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Domain whitelist / policy (read from settings). */
  policy: () => BrowserAutomationPolicy;
  /** Ask the user to approve a sensitive/off-whitelist action. Resolves true to
   *  proceed. Undefined → no approver wired → sensitive actions are refused. */
  approve?: (confirmation: BrowserConfirmation) => Promise<boolean>;
  /**
   * Open the browser panel (and optionally navigate to `url`) when no guest is
   * active yet, then resolve once a guest attaches (or reject/false on timeout).
   * Lets the agent START browsing without the user manually opening the panel.
   * Undefined → cannot auto-open (older host) → "no active panel" error as before.
   */
  openPanel?: (url?: string) => Promise<boolean>;
  /** List open browser tabs (for the agent's list_tabs). */
  listTabs?: () => Array<{ tabId: string; url: string; title: string; active: boolean }>;
  /** Make a tab the active automation target (for switch_tab). Returns true if found. */
  switchTab?: (tabId: string) => boolean;
}

/**
 * Handle one browser action. Returns the JSON-stringified result (the worker
 * parses it back into a BrowserResult / BrowserSnapshot). Never throws — every
 * failure becomes a safe {ok:false,detail} so the agent gets a usable message.
 */
export function handleBrowserAction(
  req: BrowserActionRequest,
  deps: AutomationDeps,
): Promise<string> {
  const guest = deps.activeGuest();
  if (!guest || guest.isDestroyed() || req.action === "requestTakeover") {
    return performBrowserAction(req, deps);
  }
  const previous = actionTails.get(guest.id) ?? Promise.resolve();
  const result = previous.then(() =>
    performBrowserAction(req, { ...deps, activeGuest: () => guest }),
  );
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  actionTails.set(guest.id, tail);
  void tail.then(() => {
    if (actionTails.get(guest.id) === tail) actionTails.delete(guest.id);
  });
  return result;
}

async function performBrowserAction(
  req: BrowserActionRequest,
  deps: AutomationDeps,
): Promise<string> {
  if (deps.isActive?.() === false) return revokedGrantResult();
  // Tab management is panel-global (operates on the guest registry, not a single
  // guest's driver) — handle it before resolving an active guest / driver.
  if (req.action === "listTabs") {
    const visibleTabs = deps.listTabs ? deps.listTabs() : [];
    if (visibleTabs.length > 0 || !deps.backgroundBridge) {
      return JSON.stringify(visibleTabs);
    }
    return dispatchBrowserBridgeAction(req, deps.backgroundBridge);
  }
  if (req.action === "switchTab") {
    const ok = deps.switchTab && req.tabId ? deps.switchTab(req.tabId) : false;
    if (ok) return JSON.stringify({ ok: true });
    if (deps.backgroundBridge) {
      return dispatchBrowserBridgeAction(req, deps.backgroundBridge);
    }
    return JSON.stringify({ ok: false, detail: `tab ${req.tabId ?? "?"} not found` });
  }

  let guest = deps.activeGuest();
  if (!guest || guest.isDestroyed()) {
    if (deps.backgroundBridge) {
      return dispatchBrowserBridgeAction(req, deps.backgroundBridge);
    }
    // No panel/tab yet — try to auto-open it (so the agent can start browsing
    // without the user manually opening the panel). For a navigate we pass the
    // target URL so the panel lands there directly; other actions open a blank
    // panel the agent can then navigate.
    if (deps.openPanel) {
      const opened = await deps
        .openPanel(req.action === "navigate" ? req.url : undefined)
        .catch(() => false);
      if (opened) guest = deps.activeGuest();
    }
    if (!guest || guest.isDestroyed()) {
      return JSON.stringify({
        ok: false,
        detail:
          "no active browser panel — open the browser panel in the desktop app (or use browser_navigate to open one)",
      });
    }
    // If we just opened the panel via a navigate, the URL is already loading;
    // skip the redundant navigate below by returning early on success.
    if (req.action === "navigate") {
      return JSON.stringify({ ok: true, detail: "opened browser panel and navigated" });
    }
  }

  if (req.action === "requestTakeover") {
    // Unlike ordinary actions this bypasses the queue to interrupt pending waits.
    releaseElectronBrowser(guest);
    releaseGuest(guest.id);
    return JSON.stringify({
      ok: true,
      code: "OK",
      detail: "Browser control released for the user; resume explicitly after finishing.",
    });
  }

  const policy = deps.policy();

  // Domain whitelist HARD-enforces (no approve bypass): it's opt-in — an empty
  // allowedDomains means "allow all", so isDomainAllowed only returns false when
  // the user explicitly configured a whitelist AND this host isn't on it. In
  // that case the user's intent is to block, so we block outright.
  const targetUrl = req.action === "navigate" ? req.url : safeUrl(guest);
  if (targetUrl && !isDomainAllowed(targetUrl, policy)) {
    return JSON.stringify({
      ok: false,
      detail: `domain not allowed by whitelist: ${hostOf(targetUrl)}`,
    });
  }

  // Sensitive action approval (click/type on payment/delete/credential surfaces).
  // An external browser escalates this: inside the sandbox an ordinary click is
  // harmless, but the same click in the user's real Chrome can be a real
  // purchase or post, so EVERY write is approved there. Reads stay unprompted —
  // observing changes nothing, and prompting on every snapshot would train the
  // user to click through approvals.
  const externalWrite = deps.strictApproval?.() === true && isWriteAction(req.action);
  const learnedName = req.ref ? sensitiveRefsByGuest.get(guest.id)?.get(req.ref) : undefined;
  let confirmedByUser = false;
  if (externalWrite || isSensitiveAction(req) || learnedName !== undefined) {
    const ok = await requestApproval(
      deps,
      describeSensitiveAction(req, learnedName, safeUrl(guest)),
    );
    if (!ok) {
      return JSON.stringify({
        ok: false,
        code: "NEEDS_HUMAN",
        retryable: false,
        detail: deps.approve ? UNCONFIRMED_ACTION_DETAIL : UNASKABLE_ACTION_DETAIL,
      });
    }
    confirmedByUser = true;
  }

  // Exclusive-writer check, last gate before execution. Only writes consult
  // it: the dangerous case is not a stolen tab but a MOVED one — the user
  // navigates between turns and the agent resumes typing into another page.
  if (deps.validateTabControl && isWriteAction(req.action)) {
    const control = await deps.validateTabControl();
    if (!control.ok) {
      return JSON.stringify({
        ok: false,
        detail: `browser tab control unavailable: ${control.reason}`,
      });
    }
  }

  // Reuse the per-guest driver so the snapshot's ref map survives into the
  // following click/type calls (each is a separate worker request).
  try {
    if (deps.isActive?.() === false) return revokedGrantResult();
    if (req.action === "resumeControl") {
      await (deps.resumeGuest ?? acquireGuest)(guest);
      if (deps.isActive?.() === false) return revokedGrantResult();
      return JSON.stringify({
        ok: true,
        code: "OK",
        detail: "Browser control resumed. Take a new snapshot.",
      });
    }
    const driver = await driverForGuest(guest, deps);
    if (deps.isActive?.() === false) return revokedGrantResult();
    let result: unknown;
    switch (req.action) {
      case "inspect":
        result = driver.inspect
          ? await driver.inspect(req.inspect ?? { mode: "dom" })
          : { ok: false, detail: "Browser inspection is unavailable" };
        break;
      case "snapshot":
        result = await driver.snapshot();
        sensitiveRefsByGuest.set(
          guest.id,
          new Map(
            (result as BrowserSnapshot).elements
              .filter(
                (element) => element.sensitive === true || hasHighConsequenceName(element.name),
              )
              .map((element) => [element.ref, element.name ?? ""] as const),
          ),
        );
        break;
      case "click":
        result = await driver.click(req.ref ?? "");
        break;
      case "type":
        result = await driver.type(req.ref ?? "", req.text ?? "");
        break;
      case "navigate":
        result = await driver.navigate(req.url ?? "");
        if ((result as { ok?: boolean }).ok) sensitiveRefsByGuest.delete(guest.id);
        break;
      case "scroll":
        result = await driver.scroll(req.dir ?? "down", req.amount);
        break;
      case "readContent":
        result = await driver.readContent({ cursor: req.cursor, maxChars: req.maxChars });
        break;
      case "extractLinks":
        result = await driver.extractLinks();
        break;
      case "waitForLoad":
        result = await driver.waitForLoad(req.timeoutMs, req.condition);
        break;
      case "hover":
        result = await driver.hover(req.ref ?? "");
        break;
      case "selectOption":
        result = await driver.selectOption(req.ref ?? "", req.value ?? "");
        break;
      case "pressKey":
        result = await driver.pressKey(req.key ?? "Enter", req.ref);
        break;
      case "fetchImages":
        result = await driver.fetchImages(req.refs ?? []);
        break;
      case "screenshot":
        result = await driver.screenshot(req.ref);
        break;
      default:
        result = { ok: false, detail: `unknown action: ${(req as { action: string }).action}` };
    }
    return JSON.stringify(confirmedByUser ? withConfirmationNote(result) : result);
  } catch (e) {
    return JSON.stringify({ ok: false, detail: e instanceof Error ? e.message : String(e) });
  }
}

function revokedGrantResult(): string {
  return JSON.stringify({
    ok: false,
    code: "NEEDS_HUMAN",
    retryable: false,
    detail:
      "This browser request's grant or control generation has ended. A later grant or resume cannot authorize an earlier queued request.",
  });
}

/**
 * Dispatch a worker request to a non-webview BrowserBridge. Kept separate from
 * the Electron guest path so hidden BrowserWindows and future remote browser
 * providers use the same request semantics.
 */
export async function dispatchBrowserBridgeAction(
  req: BrowserActionRequest,
  bridge: BrowserBridge,
): Promise<string> {
  try {
    let result: unknown;
    switch (req.action) {
      case "resumeControl":
        result = bridge.resumeControl
          ? await bridge.resumeControl()
          : { ok: false, detail: "Browser control resume is unavailable" };
        break;
      case "requestTakeover":
        result = bridge.requestHumanTakeover
          ? await bridge.requestHumanTakeover()
          : { ok: false, detail: "Browser takeover is unavailable" };
        break;
      case "inspect":
        result = bridge.inspect
          ? await bridge.inspect(req.inspect ?? { mode: "dom" })
          : { ok: false, detail: "Browser inspection is unavailable" };
        break;
      case "snapshot":
        result = await bridge.snapshot();
        break;
      case "click":
        result = await bridge.click(req.ref ?? "");
        break;
      case "type":
        result = await bridge.type(req.ref ?? "", req.text ?? "");
        break;
      case "navigate":
        result = await bridge.navigate(req.url ?? "");
        break;
      case "scroll":
        result = await bridge.scroll(req.dir ?? "down", req.amount);
        break;
      case "readContent":
        result = await bridge.readContent({ cursor: req.cursor, maxChars: req.maxChars });
        break;
      case "extractLinks":
        result = await bridge.extractLinks();
        break;
      case "waitForLoad":
        result = await bridge.waitForLoad(req.timeoutMs, req.condition);
        break;
      case "hover":
        result = await bridge.hover(req.ref ?? "");
        break;
      case "selectOption":
        result = await bridge.selectOption(req.ref ?? "", req.value ?? "");
        break;
      case "pressKey":
        result = await bridge.pressKey(req.key ?? "Enter", req.ref);
        break;
      case "fetchImages":
        result = await bridge.fetchImages(req.refs ?? []);
        break;
      case "screenshot":
        result = await bridge.screenshot(req.ref);
        break;
      case "listTabs":
        result = await bridge.listTabs();
        break;
      case "switchTab":
        result = await bridge.switchTab(req.tabId ?? "");
        break;
      default:
        result = { ok: false, detail: `unknown action: ${(req as { action: string }).action}` };
    }
    return JSON.stringify(result);
  } catch (error) {
    return JSON.stringify({
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

async function requestApproval(
  deps: AutomationDeps,
  confirmation: BrowserConfirmation,
): Promise<boolean> {
  if (!deps.approve) return false; // no approver → refuse (fail-closed)
  try {
    return await deps.approve(confirmation);
  } catch {
    return false;
  }
}

function safeUrl(wc: WebContents): string | undefined {
  try {
    return wc.getURL() || undefined;
  } catch {
    return undefined;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function hasHighConsequenceName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return (
    normalized.length > 0 && SENSITIVE_WORDS.some((word) => normalized.includes(word.toLowerCase()))
  );
}
