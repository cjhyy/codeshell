/**
 * Requests waiting for a person that are handled where they live, not on the
 * approvals page. Main sends each window only what that window may see, and
 * only enough to name and locate a request: never a page address, a page
 * picture, a saved login or an account.
 */

export type PendingTakeoverReason = "login" | "verification" | "user-request" | "other";

/** A browser handoff waiting for the person in a session this window may present. */
export interface PendingBrowserTakeover {
  sessionId: string;
  id: string;
  reason: PendingTakeoverReason;
}

export const PENDING_TAKEOVERS_CHANGED = "browser-runtime:takeovers-changed";

const REASONS = new Set<string>(["login", "verification", "user-request", "other"]);

/** Keep only well-formed rows; anything else is dropped, not guessed. */
export function readPendingTakeovers(value: unknown): PendingBrowserTakeover[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    const { sessionId, id, reason } = (row ?? {}) as Record<string, unknown>;
    return typeof sessionId === "string" &&
      sessionId &&
      typeof id === "string" &&
      id &&
      typeof reason === "string" &&
      REASONS.has(reason)
      ? [{ sessionId, id, reason: reason as PendingTakeoverReason }]
      : [];
  });
}

/** What a Panel asked to do; the account, site, address and file stay in Main's dialog. */
export type PanelConfirmationKind = "saved-login" | "restore-login" | "open-link" | "open-file";

/**
 * A Panel confirmation waiting in this window. It is decided only in Main's
 * own dialog; `presented` says whether that dialog is open now.
 */
export interface PendingPanelConfirmation {
  id: string;
  kind: PanelConfirmationKind;
  appTitle: string;
  sessionId?: string;
  presented: boolean;
}

export const PANEL_CONFIRMATIONS_CHANGED = "panel-confirmations:changed";

const KINDS = new Set<string>(["saved-login", "restore-login", "open-link", "open-file"]);

export function readPendingPanelConfirmations(value: unknown): PendingPanelConfirmation[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    const { id, kind, appTitle, sessionId, presented } = (row ?? {}) as Record<string, unknown>;
    return typeof id === "string" &&
      id &&
      typeof kind === "string" &&
      KINDS.has(kind) &&
      typeof appTitle === "string" &&
      (sessionId === undefined || typeof sessionId === "string")
      ? [
          {
            id,
            kind: kind as PanelConfirmationKind,
            appTitle: appTitle.slice(0, 120),
            ...(sessionId ? { sessionId } : {}),
            presented: presented === true,
          },
        ]
      : [];
  });
}
