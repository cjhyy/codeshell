import { createHash } from "node:crypto";

export type ApplicationTarget = { kind: "pid" | "bundle" | "name"; value: string };
export interface ApplicationIdentity {
  bundle: string;
  path: string;
  requirement: string;
  launch: number;
}

const forbidden =
  /^(?:com\.apple\.(?:terminal|loginwindow|passwords|keychainaccess|securityagent|security\.authorizationhost|coreauthui|localauthentication\.uiagent)|com\.googlecode\.iterm2|com\.mitchellh\.ghostty|dev\.warp\.warp-stable|org\.alacritty|net\.kovidgoyal\.kitty|com\.agilebits\..*|com\.1password\..*|com\.bitwarden\..*|org\.keepassxc\..*)$/i;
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

  async authorize(
    target: ApplicationTarget,
    session: string,
    operation: string,
    socket: AbortSignal,
  ): Promise<boolean> {
    if (!this.live.has(session) || this.pending.has(session) || socket.aborted) return false;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, socket]);
    this.pending.set(session, controller);
    let keep = false;
    try {
      const app = await this.identify(target);
      if (signal.aborted || forbidden.test(app.bundle) || (await this.selfBlocked(app)))
        return false;
      const id = identityKey(app);
      if (this.owners.has(id) || signal.aborted || !this.live.has(session)) return false;
      this.owners.set(id, operation);
      keep = true;
      return true;
    } finally {
      if (!keep) this.release(operation);
      if (this.pending.get(session) === controller) this.pending.delete(session);
    }
  }
}
