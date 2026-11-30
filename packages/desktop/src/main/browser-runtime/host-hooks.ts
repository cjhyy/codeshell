/**
 * Host services the Browser Runtime borrows once the desktop can reach a user.
 *
 * The runtime is created before any window exists, and it must stay testable
 * without Electron, so these are installed late and read at the moment of use.
 * Until they are installed a confirmation cannot be shown: the action it guards
 * is refused, exactly as it was before a prompt could be raised.
 */

import {
  browserConfirmationText,
  type BrowserConfirmation,
} from "../../shared/browser-confirmation.js";

export interface BrowserHostHooks {
  /**
   * Ask the Session's user to confirm one high-consequence browser action.
   * Aborting `signal` withdraws the prompt.
   */
  confirm(
    sessionId: string,
    confirmation: BrowserConfirmation,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** The renderer that owns a Session, when one is known. */
  ownerWebContentsId?(sessionId: string): number | undefined;
}

/**
 * How long a confirmation may wait. It must end before the browser tool call
 * that is waiting on it (90 s): a prompt answered after the model was told the
 * call timed out would run an action nobody is watching for any more.
 */
export const BROWSER_CONFIRM_TIMEOUT_MS = 60_000;

let installed: BrowserHostHooks | undefined;

export function installBrowserHostHooks(hooks: BrowserHostHooks | undefined): void {
  installed = hooks;
}

export function browserHostHooks(): BrowserHostHooks | undefined {
  return installed;
}

/**
 * Confirm with the Session's user. Refuses when nothing can ask, when the user
 * declines, and when they have not answered in time (the prompt is withdrawn).
 */
export async function confirmBrowserAction(
  sessionId: string,
  confirmation: BrowserConfirmation,
  timeoutMs = BROWSER_CONFIRM_TIMEOUT_MS,
): Promise<boolean> {
  const hooks = installed;
  if (!hooks) return false;
  const withdrawn = new AbortController();
  const timer = setTimeout(() => withdrawn.abort(), timeoutMs);
  timer.unref?.();
  try {
    return (await hooks.confirm(sessionId, confirmation, withdrawn.signal)) === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The approval card for one browser confirmation, in the shared request shape. */
export function browserConfirmationRequest(confirmation: BrowserConfirmation): {
  toolName: string;
  description: string;
  args: Record<string, unknown>;
  riskLevel: "high";
  onceOnly: true;
  mustAsk: true;
  browserConfirm: BrowserConfirmation;
} {
  return {
    // Not a tool name the user could have allowed before: this card is never remembered.
    toolName: "Browser: confirm action",
    // The plain wording, for clients that show it as given.
    description: browserConfirmationText(confirmation),
    args: { ...confirmation },
    riskLevel: "high",
    onceOnly: true,
    // "Full access" stops the per-tool prompts. It does not answer this one:
    // the user confirms a payment or a deletion themselves in every mode.
    mustAsk: true,
    // The desktop card words the request from this, in the user's language.
    browserConfirm: confirmation,
  };
}

const INTERACTIVE_PREFIX = "interactive:";
const CHILD_MARKER = ":child:";

/**
 * The Session whose user answers for a runtime owner. A child task's page is
 * confirmed by its parent Session's user. Automation owners have no one to ask.
 */
export function sessionIdForRuntimeOwner(ownerId: string): string | undefined {
  if (!ownerId.startsWith(INTERACTIVE_PREFIX)) return undefined;
  const rest = ownerId.slice(INTERACTIVE_PREFIX.length);
  const child = rest.indexOf(CHILD_MARKER);
  return (child < 0 ? rest : rest.slice(0, child)) || undefined;
}
