import type { BrowserPanelPointer } from "../../shared/browser-panel-pointer.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { MimiCompanionAction } from "../../shared/mimi-companion.js";
import type { DesktopInputControl } from "../computer-use/computer-use-control.js";
import type { BrowserActionRequest } from "./automation-host.js";

let installed: DesktopInputControl | undefined;
let unsubscribeGate: (() => void) | undefined;
export function browserPanelInputActive(): boolean {
  const scope = requests.getStore();
  return !!scope && !scope.signal.aborted;
}

export function hideBrowserPanelPointer(sessionId: string): void {
  installed?.bus.publishPanelPointer(undefined, sessionId);
}

export function publishBrowserPanelPointer(pointer: BrowserPanelPointer): void {
  const scope = requests.getStore();
  if (scope && !scope.signal.aborted) installed?.bus.publishPanelPointer(pointer, scope.sessionId);
}

const requests = new AsyncLocalStorage<{
  sessionId?: string;
  signal: AbortSignal;
  /** End a request whose deadline has passed, however late its timer runs. */
  expire(): void;
}>();
const actions: Partial<Record<BrowserActionRequest["action"], MimiCompanionAction>> = {
  click: "click",
  type: "type",
  insertText: "type",
  respondToDialog: "click",
  pressKey: "key",
  scroll: "scroll",
  hover: "working",
  selectOption: "click",
  upload: "working",
  download: "click",
  navigate: "working",
};
const stopped = "Browser input stopped. Resume input in CodeShell to start another action.";

export function installBrowserInputControl(control: DesktopInputControl | undefined): void {
  unsubscribeGate?.();
  installed?.bus.publishPanelPointer();
  installed = control;
  unsubscribeGate = control?.gate.subscribe((state) => {
    if (state.holdAll) control.bus.publishPanelPointer();
  });
}

export function browserInputSignal(): AbortSignal | undefined {
  return requests.getStore()?.signal;
}

/** How long somebody awaits a requested action. */
export interface BrowserRequestLifetime {
  /** Aborts when the request is withdrawn. */
  signal?: AbortSignal;
  /** Epoch milliseconds. */
  expiresAt?: number;
}

/** Nobody awaits the action any more. What it already sent to the page stands. */
export class BrowserRequestEnded extends Error {
  constructor() {
    super("The browser request ended before the action finished. Input not yet sent was dropped.");
  }
}

/** A pending input retains its stop generation across target acquisition and driver waits. */
export async function runBrowserInput(
  sessionId: string | undefined,
  action: BrowserActionRequest["action"],
  run: (signal: AbortSignal) => Promise<string>,
  { signal: withdrawn, expiresAt }: BrowserRequestLifetime = {},
): Promise<string> {
  const presentation = actions[action];
  // Stop holds input; it never holds an observation.
  const control = presentation && installed;
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error(stopped));
  const end = () => abort.abort(new BrowserRequestEnded());
  const expire = () => {
    if (expiresAt !== undefined && Date.now() >= expiresAt) end();
  };
  const timer = expiresAt === undefined ? undefined : setTimeout(end, expiresAt - Date.now());
  withdrawn?.addEventListener("abort", end, { once: true });
  const unsubscribe = control?.gate.subscribe((state) => {
    if (state.holdAll) cancel();
  });
  const release = control?.retainBrowserInput();
  const event = { id: randomUUID(), sessionId, action: presentation!, capture: false };
  let started = false;
  let failed = true;
  try {
    if (control?.gate.status().stopped) cancel();
    if (withdrawn?.aborted) end();
    expire();
    abort.signal.throwIfAborted();
    started = true;
    void control?.bus.publish({ ...event, phase: "start" });
    const result = await requests.run({ sessionId, signal: abort.signal, expire }, () =>
      run(abort.signal),
    );
    abort.signal.throwIfAborted();
    failed = false;
    try {
      failed = JSON.parse(result)?.ok === false;
    } catch {
      /* An unrecognized reply cannot confirm success. */
      failed = true;
    }
    return result;
  } catch (error) {
    if (!abort.signal.aborted) throw error;
    const reason = abort.signal.reason as Error;
    const code = reason instanceof BrowserRequestEnded ? "TIMEOUT" : "BLOCKED";
    return JSON.stringify({ ok: false, code, retryable: false, detail: reason.message });
  } finally {
    clearTimeout(timer);
    withdrawn?.removeEventListener("abort", end);
    unsubscribe?.();
    release?.();
    if (started) void control?.bus.publish({ ...event, phase: "end", failed });
  }
}

/** Recheck the actual focused guest immediately before a write; CDP input leaves system idle intact. */
export async function waitForBrowserInput(
  focusedPanel: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const control = installed;
  const request = requests.getStore();
  const sessionId = request?.sessionId;
  let held = false;
  try {
    for (;;) {
      request?.expire();
      signal.throwIfAborted();
      if (!control) return;
      control.sampleActivity();
      const state = control.gate.snapshot();
      if (state.holdAll) throw new Error(stopped);
      if (state.noYield || !state.userActive || !focusedPanel()) return;
      if (!held) control.bus.publishNotice({ kind: "held", reason: "user-in-target", sessionId });
      held = true;
      await delay(100, undefined, { signal });
    }
  } finally {
    if (held) control?.bus.publishNotice({ kind: "released", reason: "user-in-target", sessionId });
  }
}
