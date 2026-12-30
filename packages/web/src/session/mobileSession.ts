import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  unassignedSessionProject,
  type MobileInputAttachmentBatch,
  type SessionDirectoryEntry,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  SessionClient,
  type ClientOptions,
  type DirectoryView,
  type SessionState,
  type SessionView,
} from "./client.js";
import {
  MobileSessionPort,
  MobileSessionRefusal,
  MobileSessionTransportError,
  type MobilePreparedUploads,
  type MobileSessionSend,
} from "./mobileTransport.js";

export {
  MOBILE_SESSION_INFLIGHT,
  MobileSessionPort,
  MobileSessionRefusal,
  MobileSessionTransportError,
  type MobilePreparedUploads,
  type MobileSessionDelivery,
  type MobileSessionSend,
} from "./mobileTransport.js";
export type { SessionClient, SessionState, SessionView, DirectoryView };

type AuthOk = Extract<MobileServerEvent, { type: "auth.ok" }>;
type Project = SessionV3Result<"session-v2/projects/list">["projects"][number];
/**
 * `offline`: the socket ended; the cache waits for the same Host and device.
 * `upgrade`: the Host has no usable Session v3 reader. `denied`: another Host
 * answered or access was refused. Neither of the last two falls back to v2.
 */
export type MobileSessionPhase =
  | "idle"
  | "connecting"
  | "ready"
  | "offline"
  | "upgrade"
  | "denied"
  | "failed";
export type MobileSessionSnapshot = Readonly<{
  phase: MobileSessionPhase;
  hostId?: string;
  deviceId?: string;
  push?: boolean;
  error?: unknown;
  projects: readonly Project[];
  sessions: readonly SessionDirectoryEntry[];
  directory?: DirectoryView;
  selected?: string;
  /** Immutable state of the selected session, cached data included. */
  session?: SessionState;
}>;
export type MobileSessionOptions = Partial<
  Pick<ClientOptions, "clock" | "historyBytes" | "historyTurns">
>;

const timers: ClientOptions["clock"] = {
  now: () => performance.now(),
  schedule(ms, callback) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};
const valid = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256;
const errorCode = (error: unknown) =>
  error && typeof error === "object" && "code" in error ? error.code : undefined;

/**
 * Phone binding for the shared Session client. Feed it every `auth.ok` with
 * the socket's send function, route that socket's frames to the returned
 * port's `observe`, and call `disconnect` when the socket ends. The cache
 * belongs to one Host and device pair; any other pair starts empty.
 *
 * Reads (`refreshCatalog`, `select`) need `phase === "ready"`. A reconnect
 * stays `connecting` until the restored directory, open Sessions and input
 * checks have all settled, even when one of them already failed; the first
 * failure is then reported as `error` with `ready`. Until then reads reject
 * at once without sending anything and leave the snapshot unchanged; the
 * caller retries after the snapshot reports `ready`. Nothing is queued.
 */
export class MobileSessionLink {
  readonly client: SessionClient;
  private port?: MobileSessionPort;
  private sender?: MobileSessionSend;
  private identity?: string;
  private selected?: string;
  private catalog?: { projects: Project[]; directory?: DirectoryView };
  // Rows from the latest complete page of each authorized project. They stay
  // visible while a replacement directory loads or is busy.
  private retained = new Map<string, SessionDirectoryEntry[]>();
  // Issue order of project list reads, and the newest one applied.
  private issued = 0;
  private applied = 0;
  // Set while one scope change is applied, so subscribers see it whole.
  private muted = false;
  private listeners = new Set<() => void>();
  private snapshot: MobileSessionSnapshot = { phase: "idle", projects: [], sessions: [] };
  private stop: () => void;

  constructor(options: MobileSessionOptions = {}) {
    this.client = new SessionClient({
      ...options,
      profile: "mobile",
      clock: options.clock ?? timers,
    });
    this.stop = this.client.observe(() => this.publish({}));
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getSnapshot = () => this.snapshot;

  private publish(patch: Partial<MobileSessionSnapshot>) {
    if (this.muted) return;
    const directory = this.catalog?.directory;
    const projects = this.catalog?.projects ?? [];
    // The client drops its selection when the Session is revoked or leaves the scope.
    if (this.selected && !this.client.current) this.selected = undefined;
    const sessions = projects.flatMap(({ projectId }) => {
      if (directory && (directory.version(projectId) ?? -1) >= 0)
        this.retained.set(projectId, directory.rows(projectId));
      return (this.retained.get(projectId) ?? []).filter(
        (r) => !this.client.isRevoked(r.sessionId),
      );
    });
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      projects,
      directory,
      sessions,
      selected: this.selected,
      session: this.selected ? this.client.current?.state : undefined,
    };
    for (const listener of [...this.listeners]) listener();
  }

  /** Bind one authenticated socket. A repeated hello on the same socket keeps its handshake. */
  connect(auth: AuthOk, send: MobileSessionSend): MobileSessionPort | undefined {
    const hostId = auth?.type === "auth.ok" ? auth.sessionReadHostId : undefined;
    const deviceId = auth?.device?.id;
    if (!valid(hostId) || !valid(deviceId)) {
      this.revoke("upgrade");
      return undefined;
    }
    const identity = JSON.stringify([hostId, deviceId]);
    if (this.port?.open && this.sender === send && this.identity === identity) return this.port;
    this.port?.close();
    if (this.identity !== identity) this.forget();
    const port = new MobileSessionPort(send, hostId);
    this.port = port;
    this.sender = send;
    this.identity = identity;
    this.publish({ phase: "connecting", hostId, deviceId, push: undefined, error: undefined });
    this.client.connect(port, identity).then(
      (hello) => {
        if (this.port === port) this.publish({ phase: "ready", push: hello.capabilities.push });
      },
      (error) => {
        if (this.port === port) this.failed(port, error);
      },
    );
    return port;
  }

  private failed(port: MobileSessionPort, error: unknown) {
    if (port.hello) {
      // The handshake held; one resumed read failed and reports in its own view.
      this.publish({ phase: "ready", push: port.hello.capabilities.push, error });
      return;
    }
    if (error instanceof MobileSessionTransportError) {
      this.disconnect();
      return;
    }
    const code = errorCode(error);
    const phase: MobileSessionPhase =
      error instanceof MobileSessionRefusal
        ? error.reason === "host"
          ? "denied"
          : "upgrade"
        : code === -32020 || code === -32601 || code === -32602
          ? "upgrade"
          : code === -32010
            ? "denied"
            : "failed";
    this.revoke(phase, error);
  }

  /** The socket ended. Requests still in flight settle as `unknown`. */
  disconnect() {
    const port = this.port;
    if (!port) return;
    this.port = undefined;
    this.sender = undefined;
    port.close();
    this.client.disconnect();
    this.publish({ phase: "offline" });
  }

  /** Device revoked, logout or a refused Host: drop the binding and all cached data. */
  revoke(phase: MobileSessionPhase = "idle", error?: unknown) {
    this.port?.close();
    this.port = undefined;
    this.sender = undefined;
    this.identity = undefined;
    this.forget();
    this.client.unbind();
    this.publish({ phase, error, hostId: undefined, deviceId: undefined, push: undefined });
  }

  private forget() {
    this.catalog?.directory?.close();
    this.catalog = undefined;
    this.retained.clear();
    this.selected = undefined;
    this.applied = this.issued;
  }

  private ready() {
    if (this.snapshot.phase !== "ready" || !this.port?.open)
      throw new MobileSessionTransportError("Session reader not ready", "notSent");
  }

  /** The socket reads go to while ready. A different value later means a reconnect. */
  get connection(): MobileSessionPort | undefined {
    return this.snapshot.phase === "ready" && this.port?.open ? this.port : undefined;
  }

  /**
   * Reserve upload slots for one work input on `connection`. Rejects as
   * `notSent` when that socket is no longer the ready one.
   */
  prepareAttachments(
    connection: MobileSessionPort,
    params: MobileInputAttachmentBatch,
  ): Promise<MobilePreparedUploads> {
    try {
      this.ready();
      if (this.port !== connection)
        throw new MobileSessionTransportError("Session connection changed", "notSent");
    } catch (error) {
      return Promise.reject(error);
    }
    return connection.prepareAttachments(params);
  }

  setForeground(active: boolean) {
    this.client.setForeground(active);
  }

  /** One foreground session. Its state appears in the snapshot immediately, cache first. */
  select(sessionId: string): Promise<SessionView> {
    let opening: Promise<SessionView>;
    try {
      this.ready();
      opening = this.client.open(sessionId);
    } catch (error) {
      return Promise.reject(error);
    }
    this.selected = sessionId;
    this.publish({});
    return opening;
  }

  deselect() {
    const id = this.selected;
    if (!id) return;
    this.selected = undefined;
    this.client.close(id);
    this.publish({});
  }

  /**
   * Read the authorized projects and hold one directory over all of them.
   * The new scope applies as soon as the list arrives: Sessions, caches,
   * pending inputs and directories of removed projects are dropped before
   * any page is read. Rows of projects still authorized stay visible while
   * the pages load or fail. A list issued earlier than the applied one is
   * ignored. Sessions without a project keep their own Host authorization.
   *
   * `reconnected`: the first refresh after a reconnect. The client already
   * restored the directory on this socket before `ready`; when the project
   * list is unchanged and that restore succeeded, it is kept instead of
   * reading every page again.
   */
  async refreshCatalog(options: { reconnected?: boolean } = {}): Promise<void> {
    this.ready();
    const port = this.port;
    const ticket = ++this.issued;
    const projects = await this.client.projects();
    if (this.port !== port) throw new Error("Session connection changed");
    if (ticket < this.applied) return;
    this.applied = ticket;
    const ids = projects.map((p) => p.projectId);
    const before = this.catalog?.projects.map((p) => p.projectId);
    const previous = this.catalog?.directory;
    const kept = previous && ids.length ? previous : undefined;
    // The client notifies while it drops Sessions; publish once, complete.
    this.muted = true;
    try {
      this.client.retainProjects([...ids, unassignedSessionProject]);
      for (const id of this.retained.keys()) if (!ids.includes(id)) this.retained.delete(id);
      if (previous && !kept) previous.close();
      this.catalog = { projects, directory: kept };
    } finally {
      this.muted = false;
    }
    this.publish({});
    if (!ids.length) return;
    if (
      options.reconnected &&
      kept &&
      !kept.error &&
      !kept.loading &&
      before?.length === ids.length &&
      ids.every((id) => before.includes(id))
    )
      return;
    // On first load each project can render as soon as the shared client
    // validates its page. On refresh keep the live directory until replacement.
    const directory = this.client.createDirectory(ids);
    if (!kept) this.catalog = { projects, directory };
    try {
      await directory.refresh();
    } catch (error) {
      if (this.port === port && ticket === this.applied) {
        directory.close();
        this.catalog = { projects, directory: kept };
        throw error;
      }
      // A reconnect may already be restoring this same handle.
      if (this.catalog?.directory !== directory) directory.close();
      return;
    }
    if (this.port !== port || ticket !== this.applied) {
      if (this.catalog?.directory !== directory) directory.close();
      if (this.port !== port) throw new Error("Session connection changed");
      return;
    }
    if (kept && kept !== directory) kept.close();
    this.catalog = { projects, directory };
    this.publish({});
  }

  dispose() {
    this.revoke();
    this.stop();
    this.listeners.clear();
    this.client.dispose();
  }
}
