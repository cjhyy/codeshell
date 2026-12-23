import { createHash } from "node:crypto";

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
  | "app-protected"
  | "approval-pending";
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

const forbidden =
  /^(?:com\.apple\.(?:terminal|loginwindow|securityagent|security\.authorizationhost|coreauthui|localauthentication\.uiagent)|com\.googlecode\.iterm2|com\.mitchellh\.ghostty|dev\.warp\.warp-stable|org\.alacritty|net\.kovidgoyal\.kitty)$/i;
export function isControlHostApplication(bundle: string): boolean {
  return /^(?:com\.cjhyy\.codeshell(?:\.|$)|com\.github\.electron$)/i.test(bundle);
}
function identityKey(app: ApplicationIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify([app.bundle, app.path, app.requirement]))
    .digest("hex");
}

/**
 * Turning computer control on is the user's consent for every application
 * outside the forbidden list: nothing is asked per application and nothing is
 * stored. The main process still resolves each target so the forbidden list,
 * the live-turn rule and one operation per application are enforced.
 */
export class ApplicationGrants {
  private readonly pending = new Map<string, AbortController>();
  private readonly owners = new Map<string, string>();
  private readonly live = new Set<string>();
  private readonly awaitingStreamStart = new Set<string>();

  constructor(
    private readonly identify: (target: ApplicationTarget) => Promise<ApplicationIdentity>,
    private readonly selfBlocked: (app: ApplicationIdentity) => Promise<boolean>,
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
  }
  release(operation: string) {
    for (const [key, owner] of this.owners) if (owner === operation) this.owners.delete(key);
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
      if (forbidden.test(app.bundle)) return "app-protected";
      if (await this.selfBlocked(app)) return "approval-pending";
      if (signal.aborted || !this.live.has(session)) return "turn-ended";
      const id = identityKey(app);
      if (this.owners.has(id)) return "app-busy";
      this.owners.set(id, operation);
      keep = true;
      return "allowed";
    } finally {
      if (!keep) this.release(operation);
      if (this.pending.get(session) === controller) this.pending.delete(session);
    }
  }
}
