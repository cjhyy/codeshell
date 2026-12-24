import type { DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";

export class HostRevokedError extends Error {
  constructor() {
    super("Desktop Host authority was revoked");
  }
}

interface SessionState {
  readonly owner: number | null;
  readonly deleting: boolean;
}

/** Only the trusted Main control channel updates this state. A new object
 * represents a new grant, including a round trip back to the same window. */
export class HostSessionAuthority {
  private readonly sessions = new Map<string, SessionState>();
  private readonly admissions = new Map<
    string,
    Set<{ owner: number; claimed: boolean; current: boolean; externalRelease: boolean }>
  >();
  private readonly streamViews = new Map<string, object>();
  private readonly sessionReads = new Map<string, Set<{ current: boolean }>>();
  private visibilityRevision = 0;
  private readonly historicalReads = new Map<string, { readers: number }>();
  private readonly controls = new Map<string, { readers: number }>();

  setOwner(sessionId: string, owner: number | null, externalRelease = false): void {
    const previous = this.sessions.get(sessionId);
    this.setState(sessionId, owner, previous?.deleting ?? false, externalRelease);
  }

  setDeleting(sessionId: string, deleting: boolean): void {
    const previous = this.sessions.get(sessionId);
    this.setState(sessionId, previous?.owner ?? null, deleting);
  }

  private setState(
    sessionId: string,
    owner: number | null,
    deleting: boolean,
    externalRelease = false,
  ): void {
    const previous = this.sessions.get(sessionId);
    if ((previous?.owner ?? null) === owner && (previous?.deleting ?? false) === deleting) return;
    for (const candidate of this.admissions.get(sessionId) ?? []) {
      // A renderer start can retire its own physical provider before registering the
      // replacement. A stop retires it permanently. Only those calls may cross a
      // single release explicitly attributed by Main to this same external owner.
      if (
        candidate.current &&
        candidate.externalRelease &&
        externalRelease &&
        !deleting &&
        owner === null &&
        previous?.owner === candidate.owner
      ) {
        candidate.externalRelease = false;
        candidate.claimed = false;
        continue;
      }
      if (candidate.current && !candidate.claimed && !deleting && owner === candidate.owner)
        candidate.claimed = true;
      else candidate.current = false;
    }
    // Invalidate even if the session returns to an unowned state before I/O finishes.
    this.historicalReads.delete(sessionId);
    if (deleting) this.controls.delete(sessionId);
    if (this.streamViews.has(sessionId)) this.streamViews.set(sessionId, {});
    if (owner === null && !deleting) this.sessions.delete(sessionId);
    else this.sessions.set(sessionId, { owner, deleting });
    this.sessionVisibilityChanged(sessionId);
  }

  isUnowned(sessionId: string): boolean {
    return !this.sessions.has(sessionId);
  }

  owner(sessionId: string) {
    return this.sessions.get(sessionId)?.owner ?? null;
  }

  allows(sessionId: string, webContentsId: number): boolean {
    const entry = this.sessions.get(sessionId);
    return !!entry && entry.owner === webContentsId && !entry.deleting;
  }

  setStreamView(sessionId: string, enabled: boolean): void {
    if (this.streamViews.has(sessionId) === enabled) return;
    for (const candidate of this.admissions.get(sessionId) ?? []) candidate.current = false;
    if (enabled) this.streamViews.set(sessionId, {});
    else this.streamViews.delete(sessionId);
    this.historicalReads.delete(sessionId);
    this.sessionVisibilityChanged(sessionId);
  }

  private sessionVisibilityChanged(sessionId: string) {
    this.visibilityRevision++;
    // Every window may read a visible Session. Only its deletion ends a pending read.
    if (this.allowsSessionV2Read(sessionId)) return;
    for (const read of this.sessionReads.get(sessionId) ?? []) read.current = false;
  }

  sessionV2WorkspaceChanged(sessionId?: string) {
    this.visibilityRevision++;
    const groups =
      sessionId === undefined ? this.sessionReads.values() : [this.sessionReads.get(sessionId)];
    for (const group of groups) {
      for (const read of group ?? []) read.current = false;
    }
  }

  sessionV2VisibilityRevision() {
    return this.visibilityRevision;
  }

  /** The owner decides where panels and output go, not who may see the Session. */
  allowsSessionV2Read(sessionId: string) {
    return !this.sessions.get(sessionId)?.deleting;
  }

  captureSessionV2Read(sessionId: string) {
    if (!this.allowsSessionV2Read(sessionId)) throw new HostRevokedError();
    let group = this.sessionReads.get(sessionId);
    if (!group) this.sessionReads.set(sessionId, (group = new Set()));
    const read = { current: true };
    group.add(read);
    return {
      assertCurrent: () => {
        if (!read.current) throw new HostRevokedError();
      },
      release: () => {
        read.current = false;
        if (!group.delete(read)) return;
        if (!group.size) this.sessionReads.delete(sessionId);
      },
    };
  }

  captureOutput(sessionId: string, webContentsId: number): () => void {
    const view = this.streamViews.get(sessionId);
    if (!view) return this.grant(sessionId, webContentsId);
    const state = this.sessions.get(sessionId);
    if (state?.deleting) throw new HostRevokedError();
    return () => {
      if (this.streamViews.get(sessionId) !== view || this.sessions.get(sessionId) !== state)
        throw new HostRevokedError();
    };
  }

  captureAdmission(sessionId: string, webContentsId: number, externalRelease = false) {
    const claimed = this.sessions.has(sessionId);
    if (claimed) {
      const assertCurrent = this.grant(sessionId, webContentsId);
      if (!externalRelease) return { historical: false, assertCurrent };
    } else if (this.streamViews.has(sessionId)) throw new HostRevokedError();
    const candidate = { owner: webContentsId, claimed, current: true, externalRelease };
    let group = this.admissions.get(sessionId);
    if (!group) this.admissions.set(sessionId, (group = new Set()));
    group.add(candidate);
    return {
      historical: !claimed,
      assertCurrent: () => {
        if (!candidate.current) throw new HostRevokedError();
      },
      release: () => {
        candidate.current = false;
        group.delete(candidate);
        if (!group.size) this.admissions.delete(sessionId);
      },
    };
  }

  captureHistoryRead(sessionId: string, webContentsId: number, sharedOutput = true) {
    if (this.streamViews.has(sessionId)) {
      if (sharedOutput)
        return { historical: false, assertCurrent: this.captureOutput(sessionId, webContentsId) };
      return { historical: false, assertCurrent: this.grant(sessionId, webContentsId) };
    }
    const current = this.sessions.get(sessionId);
    if (current) return { historical: false, assertCurrent: this.grant(sessionId, webContentsId) };
    return this.historicalLease(sessionId);
  }

  /**
   * Custody for an unowned Session's own Run executor, which is not a window.
   * A shared stream view admits spectator windows to output only and never
   * decides this custody; ownership, deletion and view changes still end it.
   */
  captureUnownedRun(sessionId: string) {
    if (this.sessions.has(sessionId)) throw new HostRevokedError();
    return this.historicalLease(sessionId);
  }

  /**
   * A person answering, approving or stopping. Any window may do it, and a
   * change of owner does not withdraw it; the producer accepts one answer.
   * Without ownership the caller must still check that the Session is visible.
   */
  captureControl(sessionId: string, webContentsId: number) {
    if (this.sessions.get(sessionId)?.deleting) throw new HostRevokedError();
    return {
      ...this.lease(this.controls, sessionId),
      historical: !this.allows(sessionId, webContentsId),
    };
  }

  private historicalLease(sessionId: string) {
    return this.lease(this.historicalReads, sessionId);
  }

  private lease(leases: Map<string, { readers: number }>, sessionId: string) {
    let lease = leases.get(sessionId);
    if (!lease) leases.set(sessionId, (lease = { readers: 0 }));
    lease.readers++;
    let released = false;
    return {
      historical: true,
      assertCurrent: () => {
        if (released || leases.get(sessionId) !== lease) throw new HostRevokedError();
      },
      release: () => {
        if (released) return;
        released = true;
        if (--lease.readers === 0 && leases.get(sessionId) === lease) leases.delete(sessionId);
      },
    };
  }

  grant(sessionId: string, webContentsId: number): () => void {
    const observed = this.sessions.get(sessionId);
    if (!observed || observed.owner !== webContentsId || observed.deleting) {
      throw new HostRevokedError();
    }
    return () => {
      if (this.sessions.get(sessionId) !== observed) throw new HostRevokedError();
    };
  }
}

export interface HostRequestContext {
  readonly documentSignal: AbortSignal;
  readonly identity: Readonly<DesktopHostIdentity>;
  readonly historical?: boolean;
  /** Only a v3 read lease. Never pass this context to an executor. */
  readonly readOnlyTurn?: true;
  /** The session protocol this port negotiated, on session requests only. */
  readonly sessionProtocol?: 3;
  /** 桌面端口按请求标识计算的成功信封字节数，未套用分页预留值。 */
  readonly historyEnvelopeBytes?: number;
  release?(): void;
  /** Call again after each await, immediately before any effect. */
  assertCurrent(): void;
  /**
   * Agent commands only: call immediately before the first step that can take
   * effect. A failure after this is reported as delivery unknown.
   */
  markSent?(): void;
  /**
   * A command that already holds its Session's place in the command queue.
   * It reports when the producer takes it and when its input is accepted.
   */
  readonly progress?: import("@cjhyy/code-shell-host/session-v2").SessionInputProgress & {
    /** A reserved desktop creation. Never read from renderer parameters. */
    readonly draftToken?: string;
    /** Only the Session service can supply a live parent's settings and recheck. */
    readonly quickChat?: {
      sessionId: string;
      admission: import("@cjhyy/code-shell-host/session-v2").RunAdmission;
      assertCurrent(): Promise<void>;
    };
    /** Private binding only. Called after admission and before Worker dispatch. */
    stageCreation?(event: import("./session-creation.js").NativeCreation): Promise<void>;
  };
}

/** This object belongs to one transferred port, never to a renderer request. */
export class HostPortAuthority {
  private readonly lifetime = new AbortController();
  readonly identity: Readonly<DesktopHostIdentity>;

  constructor(
    identity: DesktopHostIdentity,
    private readonly sessions: HostSessionAuthority,
  ) {
    this.identity = Object.freeze({ ...identity });
  }

  revoke(): void {
    this.lifetime.abort();
  }

  assertStreamAccess(sessionId: string): void {
    this.capture().assertCurrent();
    this.sessions.captureOutput(sessionId, this.identity.webContentsId)();
  }
  captureHistoryRead(
    sessionId: string,
    mode:
      | "output"
      | "admission"
      | "control"
      | "operation"
      | "external-lifecycle"
      | "session-v2" = "output",
  ): HostRequestContext {
    const frame = this.capture();
    const lease =
      mode === "session-v2"
        ? this.sessions.captureSessionV2Read(sessionId)
        : mode === "control"
          ? this.sessions.captureControl(sessionId, this.identity.webContentsId)
          : mode === "admission" || mode === "external-lifecycle"
            ? this.sessions.captureAdmission(
                sessionId,
                this.identity.webContentsId,
                mode === "external-lifecycle",
              )
            : this.sessions.captureHistoryRead(
                sessionId,
                this.identity.webContentsId,
                mode === "output",
              );
    return {
      ...lease,
      identity: frame.identity,
      documentSignal: frame.documentSignal,
      assertCurrent() {
        frame.assertCurrent();
        lease.assertCurrent();
      },
    };
  }

  capture(sessionId?: string): HostRequestContext {
    const assertSession =
      sessionId === undefined
        ? undefined
        : this.sessions.grant(sessionId, this.identity.webContentsId);
    const assertCurrent = () => {
      if (this.lifetime.signal.aborted) throw new HostRevokedError();
      assertSession?.();
    };
    assertCurrent();
    return { identity: this.identity, documentSignal: this.lifetime.signal, assertCurrent };
  }
}
