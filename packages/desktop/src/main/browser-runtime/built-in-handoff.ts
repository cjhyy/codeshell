import {
  bucketForSession,
  guestRecordForId,
  type GuestRecord,
} from "../browser-driver/active-guest.js";
import {
  handleBrowserAction,
  authorizeGuest,
  releaseGuest,
  type BrowserActionRequest,
} from "../browser-driver/automation-host.js";
import { loadBrowserAutomationPolicy } from "../browser-driver/load-policy.js";
import type { BrowserConfirmation } from "../../shared/browser-confirmation.js";
import { confirmBrowserAction } from "./host-hooks.js";

const DEFAULT_GRANT_TTL_MS = 30 * 60 * 1000;
const MAX_GRANT_TTL_MS = 60 * 60 * 1000;
const MAX_TRACKED_SESSIONS = 4096;

interface HandoffGrant {
  sessionId: string;
  guestId: number;
  bucket: string;
  sourceWindowId: number;
  grantedAt: number;
  /** Absent for a grant that lasts as long as this Session and exact tab. */
  expiresAt?: number;
  /** Pause generations are independent of the still-valid capability grant. */
  controlEpoch: number;
  expiryTimer?: ReturnType<typeof setTimeout>;
  removeDestroyedListener?: () => void;
  /** Main-owned caller/Session authority, rechecked before every action. */
  assertCurrent?: () => void;
}

export interface BuiltInBrowserHandoffStatus {
  granted: boolean;
  sessionId: string;
  guestId?: number;
  url?: string;
  title?: string;
  grantedAt?: number;
  expiresAt?: number;
}

interface BuiltInHandoffDeps {
  guestRecordForId: (guestId: number) => GuestRecord | null;
  bucketForSession: (sessionId: string) => string | null;
  now: () => number;
  authorizeGuest: typeof authorizeGuest;
  releaseGuest: typeof releaseGuest;
  dispatchAction: typeof handleBrowserAction;
  /**
   * Ask the Session's user to confirm one high-consequence action. Absent:
   * such actions are refused, as they were before a prompt could be shown.
   */
  approve?: (sessionId: string, confirmation: BrowserConfirmation) => Promise<boolean>;
}

export interface GrantBuiltInBrowserInput {
  sessionId: string;
  guestId: number;
  /** Main-process BrowserWindow id of the renderer that made the user gesture. */
  sourceWindowId: number;
  /** Omit for the existing time-limited grant behavior. */
  lifetime?: "session";
  ttlMs?: number;
  /** Never supplied by IPC data: the Host binds this to the granting window. */
  assertCurrent?: () => void;
}

/**
 * Explicit capability grant from one engine session to one built-in BrowserPanel
 * guest. Session grants survive turns; legacy timed grants still expire. Neither
 * kind copies cookies, follows focus changes, or survives the exact tab closing.
 */
export class BuiltInTabClaimBackend {
  private readonly grants = new Map<string, HandoffGrant>();
  /** Revocation never silently selects another target. Removed by explicit
   * grant/source switch or final session cleanup, never by an expiry timer. */
  private readonly revoked = new Set<string>();
  private readonly deps: BuiltInHandoffDeps;

  constructor(deps: Partial<BuiltInHandoffDeps> = {}) {
    this.deps = {
      guestRecordForId,
      bucketForSession,
      now: Date.now,
      authorizeGuest,
      releaseGuest,
      dispatchAction: handleBrowserAction,
      ...deps,
    };
  }

  /** The user's own selection, made in the window that owns the tab. */
  grant(input: GrantBuiltInBrowserInput): BuiltInBrowserHandoffStatus {
    return this.select(input, false);
  }

  /**
   * The Host selecting a tab on the agent's behalf: the model named a tab of
   * its own Session's browser (`switch_tab`, a `tabId`), or opened a page in
   * the panel. No window gesture is involved, so the owning window is the
   * tab's own. The tab must still belong to this Session's bucket; that check
   * is what keeps one conversation out of another's pages.
   */
  grantFromHost(sessionId: string, guestId: number): BuiltInBrowserHandoffStatus {
    return this.select({ sessionId, guestId, sourceWindowId: 0, lifetime: "session" }, true);
  }

  /** A new request starts clean: an ended selection no longer blocks the Session's own tab. */
  beginRun(sessionId: string): void {
    this.revoked.delete(sessionId);
  }

  /** The selection ended (the user stopped it, or the tab closed) and nothing replaced it. */
  selectionEnded(sessionId: string): boolean {
    return this.revoked.has(sessionId) && !this.grants.has(sessionId);
  }

  private select(input: GrantBuiltInBrowserInput, fromHost: boolean): BuiltInBrowserHandoffStatus {
    input.assertCurrent?.();
    const lifetime = parseBuiltInBrowserGrantLifetime(input.lifetime, input.ttlMs);
    const sessionId = input.sessionId.trim();
    if (!sessionId) throw new Error("browser handoff requires sessionId");
    if (
      !this.grants.has(sessionId) &&
      !this.revoked.has(sessionId) &&
      this.grants.size + this.revoked.size >= MAX_TRACKED_SESSIONS
    ) {
      throw new Error(
        "Browser grant capacity reached; clear ended sessions before granting another target",
      );
    }
    if (!Number.isFinite(input.guestId)) throw new Error("browser handoff requires guestId");
    const record = this.deps.guestRecordForId(input.guestId);
    if (!record) throw new Error("the selected built-in browser tab is no longer available");
    const bucket = this.deps.bucketForSession(sessionId);
    if (!bucket || record.bucket !== bucket) {
      throw new Error("the selected browser tab does not belong to this task");
    }
    if (!fromHost && (!record.windowId || record.windowId !== input.sourceWindowId)) {
      throw new Error("browser handoff must be granted from the window that owns the tab");
    }
    const sourceWindowId = fromHost ? (record.windowId ?? 0) : input.sourceWindowId;

    const previous = this.liveGrant(sessionId);
    if (
      lifetime === "session" &&
      previous?.expiresAt === undefined &&
      previous?.guestId === record.guestId &&
      previous.bucket === bucket &&
      previous.sourceWindowId === sourceWindowId
    ) {
      // Reselecting an already-bound tab is not a new capability or a resume
      // gesture. Preserve the driver, in-flight work, and human-takeover epoch.
      return this.status(sessionId);
    }
    const grantedAt = this.deps.now();
    const requestedTtl = positiveFiniteOr(input.ttlMs, DEFAULT_GRANT_TTL_MS);
    const grant: HandoffGrant = {
      sessionId,
      guestId: record.guestId,
      bucket,
      sourceWindowId,
      grantedAt,
      expiresAt:
        lifetime === "session" ? undefined : grantedAt + Math.min(MAX_GRANT_TTL_MS, requestedTtl),
      controlEpoch: 0,
      assertCurrent: input.assertCurrent,
    };
    this.revoke(sessionId);
    this.deps.authorizeGuest(record.guest);
    this.revoked.delete(sessionId);
    this.grants.set(sessionId, grant);
    if (grant.expiresAt !== undefined) {
      grant.expiryTimer = setTimeout(() => {
        if (this.grants.get(sessionId) === grant) this.revoke(sessionId);
      }, grant.expiresAt - grantedAt);
      grant.expiryTimer.unref?.();
    }
    const onDestroyed = () => {
      const current = this.grants.get(sessionId);
      if (current?.guestId === record.guestId) this.revoke(sessionId);
    };
    grant.removeDestroyedListener = () => record.guest.removeListener?.("destroyed", onDestroyed);
    record.guest.once("destroyed", onDestroyed);
    return this.status(sessionId);
  }

  revoke(sessionId: string): boolean {
    const grant = this.grants.get(sessionId);
    if (!grant) return false;
    this.grants.delete(sessionId);
    this.revoked.add(sessionId);
    if (grant.expiryTimer) clearTimeout(grant.expiryTimer);
    grant.removeDestroyedListener?.();
    this.deps.releaseGuest(grant.guestId);
    return true;
  }

  /** Final session cleanup or an explicit switch to another authorized source. */
  clearSession(sessionId: string): void {
    this.revoke(sessionId);
    this.revoked.delete(sessionId);
  }

  revokeGuest(guestId: number): void {
    for (const [sessionId, grant] of this.grants) {
      if (grant.guestId === guestId) this.revoke(sessionId);
    }
  }

  status(sessionId: string): BuiltInBrowserHandoffStatus {
    const grant = this.liveGrant(sessionId);
    if (!grant) return { granted: false, sessionId };
    const record = this.deps.guestRecordForId(grant.guestId);
    if (!record) {
      this.revoke(sessionId);
      return { granted: false, sessionId };
    }
    return {
      granted: true,
      sessionId,
      guestId: grant.guestId,
      url: safe(() => record.guest.getURL()) ?? "",
      title: safe(() => record.guest.getTitle()) ?? "",
      grantedAt: grant.grantedAt,
      expiresAt: grant.expiresAt,
    };
  }

  /** Undefined means no claim: caller should use the task-owned in-app target. */
  async dispatch(sessionId: string, request: BrowserActionRequest): Promise<string | undefined> {
    const grant = this.liveGrant(sessionId);
    if (!grant)
      return this.revoked.has(sessionId)
        ? JSON.stringify({
            ok: false,
            code: "NEEDS_HUMAN",
            retryable: false,
            detail:
              "The user stopped control of that panel tab, or it is no longer selected. Do not pick " +
              "another tab on your own: tell the user, or return to your own tab with switch_tab " +
              "when the rest of the task does not need that page.",
          })
        : undefined;
    const record = this.deps.guestRecordForId(grant.guestId);
    if (!record || record.bucket !== grant.bucket) {
      this.revoke(sessionId);
      return JSON.stringify({
        ok: false,
        code: "NEEDS_HUMAN",
        retryable: false,
        detail:
          "The selected BrowserPanel tab was closed. Do not reopen it or pick another tab on " +
          "your own: tell the user, or return to your own tab with switch_tab when the rest " +
          "of the task does not need that page.",
      });
    }

    if (request.action === "requestTakeover") {
      grant.controlEpoch += 1;
      this.deps.releaseGuest(grant.guestId);
      return JSON.stringify({
        ok: true,
        code: "OK",
        detail:
          "Control of the granted BrowserPanel tab is released for the user. " +
          "Panel visibility is unchanged; explicitly resume after the user finishes.",
      });
    }
    const controlEpoch = grant.controlEpoch;
    return this.deps.dispatchAction(request, {
      isActive: () => this.liveGrant(sessionId) === grant && grant.controlEpoch === controlEpoch,
      // Fixed target: focus changes and active-tab changes never broaden grant.
      activeGuest: () => record.guest,
      policy: loadBrowserAutomationPolicy,
      listTabs: () => [tabFromRecord(record)],
      switchTab: (tabId) => tabId === String(record.guestId),
      // Secret-shaped input and refs the snapshot marked high-consequence are
      // confirmed with the user; with no approver wired they fail closed.
      approve: this.deps.approve
        ? (confirmation) => this.deps.approve!(sessionId, confirmation)
        : undefined,
    });
  }

  private liveGrant(sessionId: string): HandoffGrant | undefined {
    const grant = this.grants.get(sessionId);
    if (!grant) return undefined;
    try {
      grant.assertCurrent?.();
    } catch {
      this.revoke(sessionId);
      return undefined;
    }
    if (grant.expiresAt !== undefined && grant.expiresAt <= this.deps.now()) {
      this.revoke(sessionId);
      return undefined;
    }
    const bucket = this.deps.bucketForSession(sessionId);
    if (!bucket || bucket !== grant.bucket) {
      this.revoke(sessionId);
      return undefined;
    }
    return grant;
  }
}

export const builtInTabClaimBackend = new BuiltInTabClaimBackend({
  approve: (sessionId, confirmation) => confirmBrowserAction(sessionId, confirmation),
});

/** @deprecated Use BuiltInTabClaimBackend. */
export { BuiltInTabClaimBackend as BuiltInBrowserHandoffGrants };
/** @deprecated Use builtInTabClaimBackend. */
export const builtInBrowserHandoffGrants = builtInTabClaimBackend;

function tabFromRecord(record: GuestRecord): {
  tabId: string;
  url: string;
  title: string;
  active: boolean;
} {
  return {
    tabId: String(record.guestId),
    url: safe(() => record.guest.getURL()) ?? "",
    title: safe(() => record.guest.getTitle()) ?? "",
    active: true,
  };
}

function positiveFiniteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Validate the explicit lifetime choice before granting any browser capability. */
export function parseBuiltInBrowserGrantLifetime(
  lifetime: unknown,
  ttlMs?: unknown,
): "session" | undefined {
  if (lifetime !== undefined && lifetime !== "session")
    throw new Error("browser handoff lifetime is invalid");
  if (lifetime === "session" && ttlMs !== undefined)
    throw new Error("a session browser grant cannot also specify a time limit");
  return lifetime;
}

function safe<T>(operation: () => T): T | undefined {
  try {
    return operation();
  } catch {
    return undefined;
  }
}
