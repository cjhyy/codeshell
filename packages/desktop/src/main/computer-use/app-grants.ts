import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type ApplicationTarget = { kind: "pid" | "bundle" | "name"; value: string };
export interface ApplicationIdentity {
  bundle: string;
  path: string;
  requirement: string;
  launch: number;
}
export type GrantScope = "turn" | "session" | "always";
export interface ApplicationGrant {
  id: string;
  bundle: string;
  path: string;
  scope: GrantScope;
  session?: string;
}

const forbidden =
  /^(?:com\.apple\.(?:terminal|loginwindow|passwords|keychainaccess|securityagent|security\.authorizationhost|coreauthui|localauthentication\.uiagent)|com\.googlecode\.iterm2|com\.mitchellh\.ghostty|dev\.warp\.warp-stable|org\.alacritty|net\.kovidgoyal\.kitty|com\.agilebits\..*|com\.1password\..*|com\.bitwarden\..*|org\.keepassxc\..*)$/i;
export function isControlHostApplication(bundle: string): boolean {
  return /^(?:com\.cjhyy\.codeshell(?:\.|$)|com\.github\.electron$)/i.test(bundle);
}
const validId = /^[0-9a-f]{64}$/;

function identityKey(app: ApplicationIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify([app.bundle, app.path, app.requirement]))
    .digest("hex");
}

/** Only the main process resolves app identities, presents grants and owns revocation. */
export class ApplicationGrants {
  private readonly temporary = new Map<string, ApplicationGrant>();
  private readonly pending = new Map<string, AbortController>();
  private readonly owners = new Map<string, string>();
  private readonly selfOperations = new Set<string>();
  private readonly live = new Set<string>();
  private readonly awaitingStreamStart = new Set<string>();

  constructor(
    private readonly directory: string,
    private readonly identify: (target: ApplicationTarget) => Promise<ApplicationIdentity>,
    private readonly ask: (
      app: ApplicationIdentity,
      session: string,
      signal: AbortSignal,
    ) => Promise<GrantScope | undefined>,
    private readonly selfBlocked: (app: ApplicationIdentity) => Promise<boolean>,
  ) {}

  begin(session: string) {
    this.endTurn(session);
    this.live.add(session);
    this.awaitingStreamStart.add(session);
  }
  /** The CLI can request an application grant between ingress and session_started. */
  streamStarted(session: string): boolean {
    if (this.awaitingStreamStart.delete(session)) return this.live.has(session);
    // A queued run can start directly on the stream, without another ingress.
    this.endTurn(session);
    this.live.add(session);
    return true;
  }
  cancel(session: string) {
    // Keep an outstanding start paired with its cancelled ingress. Its late
    // acknowledgement must not reactivate input or a pending approval.
    this.closeTurn(session);
  }
  endTurn(session: string) {
    this.awaitingStreamStart.delete(session);
    this.closeTurn(session);
  }
  private closeTurn(session: string) {
    this.live.delete(session);
    this.pending.get(session)?.abort();
    for (const [key, grant] of this.temporary)
      if (grant.session === session && grant.scope === "turn") this.temporary.delete(key);
  }
  forget(session: string) {
    this.endTurn(session);
    for (const [key, grant] of this.temporary)
      if (grant.session === session) this.temporary.delete(key);
  }
  release(operation: string) {
    this.selfOperations.delete(operation);
    for (const [key, owner] of this.owners) if (owner === operation) this.owners.delete(key);
  }
  cancelPending() {
    for (const controller of this.pending.values()) controller.abort();
  }
  private stored(id: string): { grant?: ApplicationGrant; revision?: string } {
    try {
      const item = JSON.parse(readFileSync(join(this.directory, id), "utf8"));
      return item.grant?.id === id &&
        item.grant?.scope === "always" &&
        typeof item.grant.bundle === "string" &&
        typeof item.grant.path === "string"
        ? item
        : { revision: item.revision };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }
  private persist(id: string, grant?: ApplicationGrant) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const revision = randomUUID();
    const temporary = join(this.directory, revision + ".tmp");
    writeFileSync(temporary, JSON.stringify({ revision, grant }), { mode: 0o600, flag: "wx" });
    renameSync(temporary, join(this.directory, id));
  }
  list(): ApplicationGrant[] {
    let files: string[] = [];
    try {
      files = readdirSync(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return [
      ...this.temporary.values(),
      ...files.filter((id) => validId.test(id)).flatMap((id) => this.stored(id).grant ?? []),
    ];
  }
  revoke(id: string) {
    if (!validId.test(id)) throw new Error("Invalid app grant");
    this.cancelPending();
    this.persist(id);
    for (const [key, grant] of this.temporary) if (grant.id === id) this.temporary.delete(key);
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
      if (this.owners.has(id) || signal.aborted) return false;
      this.owners.set(id, operation);
      const key = JSON.stringify([session, id]);
      const before = this.stored(id);
      if (!before.grant && !this.temporary.has(key)) {
        if (this.selfOperations.size) return false;
        const scope = await this.ask(app, session, signal);
        if (!scope || signal.aborted || this.stored(id).revision !== before.revision) return false;
        const current = await this.identify(target);
        if (
          signal.aborted ||
          current.launch !== app.launch ||
          identityKey(current) !== id ||
          (await this.selfBlocked(current)) ||
          this.stored(id).revision !== before.revision ||
          signal.aborted
        )
          return false;
        const grant = { id, bundle: app.bundle, path: app.path, scope };
        if (scope === "always") this.persist(id, grant);
        else this.temporary.set(key, { ...grant, session });
      }
      keep =
        !signal.aborted &&
        this.live.has(session) &&
        (!!this.stored(id).grant || this.temporary.has(key));
      if (keep && isControlHostApplication(app.bundle)) this.selfOperations.add(operation);
      return keep;
    } finally {
      if (!keep) this.release(operation);
      if (this.pending.get(session) === controller) this.pending.delete(session);
    }
  }
}
