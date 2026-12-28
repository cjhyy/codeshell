import { createHash } from "node:crypto";
import { protectedAppOf, type ProtectedAppId } from "../../shared/protected-apps.js";

export type ApplicationTarget = { kind: "pid" | "bundle" | "name"; value: string };
export interface ApplicationIdentity {
  bundle: string;
  path: string;
  requirement: string;
}
/** Why a call may not run now, or that it may. */
export type ApplicationAuthorization =
  | "allowed"
  | "turn-ended"
  | "app-busy"
  | "app-unidentified"
  | "protected-app-denied"
  | "protected-app-timed-out"
  | "protected-app-unanswered";
export type ApplicationRefusal = Exclude<ApplicationAuthorization, "allowed">;

/** The identity helper's answer. Throws when it does not name one application. */
export function parseApplicationIdentity(
  target: ApplicationTarget,
  output: string,
): ApplicationIdentity {
  const { bundle, path, requirement } = JSON.parse(output) as Partial<ApplicationIdentity>;
  if (
    typeof bundle !== "string" ||
    !bundle ||
    (target.kind === "bundle" && target.value !== bundle) ||
    typeof requirement !== "string" ||
    !requirement ||
    typeof path !== "string" ||
    !path.startsWith("/")
  )
    throw new Error("Unknown application identity");
  return { bundle, path, requirement };
}

/** What a person is asked before a protected application may be controlled. */
export interface ProtectedAppRequest {
  session: string;
  app: ProtectedAppId;
  /** The driver tool about to run, e.g. `click`. Never its arguments. */
  action?: string;
}
/** `unanswered`: the question could not be shown, or its window closed. */
export type ProtectedAppAnswer = "once" | "session" | "denied" | "timed-out" | "unanswered";

export interface ProtectedAppAuthority {
  /** The user's standing setting, read for every call. */
  allowed(app: ProtectedAppId): boolean;
  /** Asks a person and waits. Aborting `signal` withdraws the question. */
  confirm(request: ProtectedAppRequest, signal: AbortSignal): Promise<ProtectedAppAnswer>;
}

/** What the proxy says about one call besides its target. */
export interface ApplicationCall {
  action?: string;
  /** A person is being asked; the answer may take minutes. */
  onWaiting?(): void;
  /** The user closed the application again while the allowed call runs. */
  onRevoked?(): void;
}

/** The one operation that may use an application right now. */
interface ApplicationOwner {
  operation: string;
  app?: ProtectedAppId;
  /** Set once the operation is allowed. */
  onRevoked?(): void;
}

function identityKey(app: ApplicationIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify([app.bundle, app.path, app.requirement]))
    .digest("hex");
}

/**
 * Turning computer control on is the user's consent for every application
 * outside the protected list: nothing is asked per application. A protected
 * one needs the user's standing setting, or their answer to a question asked
 * for this call. That answer lives here, in memory, for one call or until its
 * Session ends; no agent message or permission mode can supply it. The main
 * process resolves each target so that rule, the live-turn rule and one
 * operation per application are enforced.
 */
export class ApplicationGrants {
  private readonly pending = new Map<string, AbortController>();
  private readonly owners = new Map<string, ApplicationOwner>();
  private readonly live = new Set<string>();
  private readonly awaitingStreamStart = new Set<string>();
  /** Session → identity of each protected application allowed until it ends. */
  private readonly sessionGrants = new Map<string, Map<string, ProtectedAppId>>();

  constructor(
    private readonly identify: (target: ApplicationTarget) => Promise<ApplicationIdentity>,
    private readonly protection: ProtectedAppAuthority,
  ) {}

  begin(session: string) {
    this.endTurn(session);
    this.live.add(session);
    this.awaitingStreamStart.add(session);
  }
  /** The CLI can address an application between ingress and session_started. */
  streamStarted(session: string): boolean {
    if (this.awaitingStreamStart.delete(session)) return this.live.has(session);
    // A queued run can start directly on the stream, without another ingress.
    this.endTurn(session);
    this.live.add(session);
    return true;
  }
  cancel(session: string) {
    // Keep an outstanding start paired with its cancelled ingress. Its late
    // acknowledgement must not reactivate input.
    this.closeTurn(session);
  }
  endTurn(session: string) {
    this.awaitingStreamStart.delete(session);
    this.closeTurn(session);
  }
  private closeTurn(session: string) {
    this.live.delete(session);
    this.pending.get(session)?.abort();
  }
  forget(session: string) {
    this.endTurn(session);
    this.endSessionGrants(session);
  }
  /** The Session was archived or deleted: what it was allowed goes with it. */
  endSessionGrants(session: string) {
    this.sessionGrants.delete(session);
  }
  /** The user turned an application's setting off: every Session must ask again,
   * and what is under way in it ends. */
  revoke(app: ProtectedAppId) {
    for (const grants of this.sessionGrants.values())
      for (const [key, granted] of grants) if (granted === app) grants.delete(key);
    for (const owner of this.owners.values()) if (owner.app === app) owner.onRevoked?.();
  }
  release(operation: string) {
    for (const [key, owner] of this.owners)
      if (owner.operation === operation) this.owners.delete(key);
  }
  cancelPending() {
    for (const controller of this.pending.values()) controller.abort();
  }

  /** Without a target (clipboard, whole desktop) only the live-turn rule applies. */
  async authorize(
    target: ApplicationTarget | undefined,
    session: string,
    operation: string,
    socket: AbortSignal,
    call: ApplicationCall = {},
  ): Promise<ApplicationAuthorization> {
    if (!this.live.has(session) || socket.aborted) return "turn-ended";
    if (!target) return "allowed";
    if (this.pending.has(session)) return "app-busy";
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, socket]);
    this.pending.set(session, controller);
    let keep = false;
    try {
      const app = await this.identify(target).catch(() => undefined);
      if (signal.aborted) return "turn-ended";
      if (!app) return "app-unidentified";
      const key = identityKey(app);
      if (this.owners.has(key)) return "app-busy";
      const protectedApp = protectedAppOf(app.bundle);
      // Held while the person decides, so their one answer runs one operation.
      const owner: ApplicationOwner = { operation, app: protectedApp };
      this.owners.set(key, owner);
      if (
        protectedApp &&
        !this.protection.allowed(protectedApp) &&
        !this.sessionGrants.get(session)?.has(key)
      ) {
        call.onWaiting?.();
        const answer = await this.protection
          .confirm(
            { session, app: protectedApp, ...(call.action ? { action: call.action } : {}) },
            signal,
          )
          .catch(() => "unanswered" as const);
        if (signal.aborted || !this.live.has(session)) return "turn-ended";
        if (answer === "denied") return "protected-app-denied";
        if (answer === "timed-out") return "protected-app-timed-out";
        if (answer === "unanswered") return "protected-app-unanswered";
        // The question took a while: the answer is for this application only.
        const current = await this.identify(target).catch(() => undefined);
        if (signal.aborted) return "turn-ended";
        if (!current || identityKey(current) !== key) return "app-unidentified";
        if (answer === "session") {
          const grants = this.sessionGrants.get(session) ?? new Map<string, ProtectedAppId>();
          this.sessionGrants.set(session, grants.set(key, protectedApp));
        }
      }
      if (signal.aborted || !this.live.has(session)) return "turn-ended";
      keep = true;
      owner.onRevoked = call.onRevoked;
      return "allowed";
    } finally {
      if (!keep) this.release(operation);
      if (this.pending.get(session) === controller) this.pending.delete(session);
    }
  }
}
