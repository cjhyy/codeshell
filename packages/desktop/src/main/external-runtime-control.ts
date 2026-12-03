/**
 * Main's view of the external runtime once it lives in the Desktop Host.
 *
 * `ExternalRuntimeMirror` answers the synchronous questions Main asks today
 * (does a runtime exist, is it running, who owns it) from a serializable
 * per-session view the service publishes on every change. Everything that
 * acts on a runtime goes through `ExternalRuntimeControl`, which is async so
 * it can become an RPC without touching callers again.
 */

/** Serializable state Main reads synchronously. Published on every change. */
export interface ExternalRuntimeSessionView {
  /** A live entry exists (`hasSession`). */
  live: boolean;
  /** Not live, but its background work still belongs to a window. */
  retained: boolean;
  ownerWebContentsId?: number;
  cwd?: string;
  /** Changes every time a runtime starts for this session; replaces object identity. */
  runtimeEpoch?: number;
  active: boolean;
  /** `active && (turnActive || goalRunActive)` */
  running: boolean;
  /** `active && recorder.hasOpenRun` */
  runActive: boolean;
  runId?: string;
  faulted: boolean;
  goalToolsAvailable: boolean;
  /** Queued turns when the last turn_complete was published. */
  queuedAtTerminal: number;
  /** Last Goal summary seen for this session (same shape as `getGoal`). */
  goal?: unknown;
}

export function sameView(
  a: ExternalRuntimeSessionView | undefined,
  b: ExternalRuntimeSessionView | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.live === b.live &&
    a.retained === b.retained &&
    a.ownerWebContentsId === b.ownerWebContentsId &&
    a.cwd === b.cwd &&
    a.runtimeEpoch === b.runtimeEpoch &&
    a.active === b.active &&
    a.running === b.running &&
    a.runActive === b.runActive &&
    a.runId === b.runId &&
    a.faulted === b.faulted &&
    a.goalToolsAvailable === b.goalToolsAvailable &&
    a.queuedAtTerminal === b.queuedAtTerminal &&
    a.goal === b.goal
  );
}

/** A run captured for a later cancellation; serializable stand-in for the session object. */
export interface CapturedExternalRun {
  runtimeEpoch: number;
  runId: string;
}

export class ExternalRuntimeMirror {
  private readonly views = new Map<string, ExternalRuntimeSessionView>();
  private readonly listeners = new Set<(sessionId: string) => void>();

  apply(sessionId: string, view: ExternalRuntimeSessionView | undefined): void {
    if (sameView(this.views.get(sessionId), view)) return;
    if (view) this.views.set(sessionId, view);
    else this.views.delete(sessionId);
    for (const listener of [...this.listeners]) listener(sessionId);
  }

  /** Every view is dropped, e.g. when the Host that owned them is gone. */
  clear(): void {
    const ids = [...this.views.keys()];
    this.views.clear();
    for (const id of ids) for (const listener of [...this.listeners]) listener(id);
  }

  subscribe(listener: (sessionId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  view(sessionId: string): ExternalRuntimeSessionView | undefined {
    return this.views.get(sessionId);
  }

  /** Same rule as the service: trusted Main callers pass no id. */
  assertOwner(sessionId: string, callerWebContentsId?: number): void {
    if (callerWebContentsId === undefined) return;
    const view = this.views.get(sessionId);
    if (view && (view.live || view.retained) && view.ownerWebContentsId !== callerWebContentsId)
      throw new Error(`external runtime session is owned by another window: ${sessionId}`);
  }

  hasSession(sessionId: string): boolean {
    return this.views.get(sessionId)?.live === true;
  }

  isSessionRunning(sessionId: string): boolean {
    const view = this.views.get(sessionId);
    return !!view?.live && view.running;
  }

  isRunActive(sessionId: string): boolean {
    const view = this.views.get(sessionId);
    return !!view?.live && view.runActive;
  }

  noticeProbe(sessionId: string): { queuedAtTerminal: number } | undefined {
    const view = this.views.get(sessionId);
    return view?.live && view.active ? { queuedAtTerminal: view.queuedAtTerminal } : undefined;
  }

  ownedSessionIds(ownerWebContentsId: number): string[] {
    return [...this.views]
      .filter(([, v]) => v.live && v.active && v.ownerWebContentsId === ownerWebContentsId)
      .map(([id]) => id);
  }

  getCwd(sessionId: string, callerWebContentsId?: number): string | undefined {
    this.assertOwner(sessionId, callerWebContentsId);
    const view = this.views.get(sessionId);
    return view?.live ? view.cwd : undefined;
  }

  canResumeGoal(sessionId: string, callerWebContentsId?: number): boolean {
    this.assertOwner(sessionId, callerWebContentsId);
    const view = this.views.get(sessionId);
    return !!view?.live && view.active && !view.faulted && view.goalToolsAvailable;
  }

  /** The last Goal summary published for a session this process has seen. */
  liveGoal(sessionId: string, callerWebContentsId?: number): unknown {
    this.assertOwner(sessionId, callerWebContentsId);
    return this.views.get(sessionId)?.goal;
  }

  runtimeEpoch(sessionId: string): number | undefined {
    const view = this.views.get(sessionId);
    return view?.live ? view.runtimeEpoch : undefined;
  }

  captureActiveRun(sessionId: string, callerWebContentsId: number): CapturedExternalRun | undefined {
    this.assertOwner(sessionId, callerWebContentsId);
    const view = this.views.get(sessionId);
    return view?.live && view.runActive && view.runId && view.runtimeEpoch !== undefined
      ? { runtimeEpoch: view.runtimeEpoch, runId: view.runId }
      : undefined;
  }
}

type Service = import("./external-runtime-service.js").ExternalRuntimeService;
type StartRequest = import("./external-runtime-service.js").ExternalRuntimeStartRequest;
type Started = Awaited<ReturnType<Service["ensure"]>>;

/** What Main asks to start. Serializable except `authorize`, which stays in Main. */
export type ExternalRuntimeControlStartRequest = Omit<StartRequest, "startAuthority"> & {
  /**
   * Rechecks the caller's authority (refresh, then the synchronous check).
   * Runs in Main before the start and whenever the runtime asks during startup.
   */
  authorize?: () => void | Promise<void>;
};

/** Main-side table the runtime calls back into by token while a start is in flight. */
export class ExternalRuntimeStartAuthorities {
  private readonly checks = new Map<string, () => void | Promise<void>>();
  private next = 0;

  async around<T>(
    authorize: (() => void | Promise<void>) | undefined,
    start: (startAuthority: string | undefined) => Promise<T>,
  ): Promise<T> {
    if (!authorize) return start(undefined);
    await authorize();
    const token = `start-${++this.next}`;
    this.checks.set(token, authorize);
    try {
      return await start(token);
    } finally {
      this.checks.delete(token);
    }
  }

  async authorize(startAuthority: string): Promise<void> {
    const check = this.checks.get(startAuthority);
    if (!check) throw new Error("external runtime start authority expired");
    await check();
  }
}

/** What Main learns from a start; serializable stand-in for the session object. */
export interface ExternalRuntimeStarted {
  kind: Started["kind"];
  runtimeSessionId?: string;
  runtimeEpoch?: number;
  tools: string[];
}

type Async<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;

/**
 * Everything Main does to an external runtime. Async throughout so it can
 * become an RPC to the Desktop Host. `epoch` replaces service object identity
 * as the "the runtime domain restarted" fence.
 *
 * Start requests are serializable apart from Main's `authorize`; 1c does the
 * same for the send hooks and workspace mutations.
 */
export interface ExternalRuntimeControl {
  readonly epoch: number;
  isEnabled(): boolean;
  ensure(request: ExternalRuntimeControlStartRequest): Promise<ExternalRuntimeStarted>;
  ensureContinuation(request: ExternalRuntimeControlStartRequest): Promise<ExternalRuntimeStarted>;
  send: Async<Service["send"]>;
  stop: Async<Service["stop"]>;
  interrupt: Async<Service["interrupt"]>;
  releaseIdle: Async<Service["releaseIdle"]>;
  answerRunningGoal: Async<Service["answerRunningGoal"]>;
  yieldGoal: Async<Service["yieldGoal"]>;
  isCompatible: Async<Service["isCompatible"]>;
  canResumeGoal: Async<Service["canResumeGoal"]>;
  getGoal: Async<Service["getGoal"]>;
  updateGoal: Async<Service["updateGoal"]>;
  deleteGoal: Async<Service["deleteGoal"]>;
  extendGoal: Async<Service["extendGoal"]>;
  assertOutputRecoveryIdle: Async<Service["assertOutputRecoveryIdle"]>;
  quiesceForOutputRecovery: Async<Service["quiesceForOutputRecovery"]>;
  revokeProjectTrust: Async<Service["revokeProjectTrust"]>;
  withWorkspaceMutation: Service["withWorkspaceMutation"];
  stopOwnedBy: Async<Service["stopOwnedBy"]>;
  stopAll: Async<Service["stopAll"]>;
}

function started(session: Started): ExternalRuntimeStarted {
  return {
    kind: session.kind,
    ...(session.runtimeSessionId ? { runtimeSessionId: session.runtimeSessionId } : {}),
    tools: session.listTools().map((tool) => tool.name),
  };
}

/** In-process implementation over the service (until the Host owns it). */
export function inProcessControl(
  service: Service,
  epoch: number,
  mirror: ExternalRuntimeMirror,
  authorities: ExternalRuntimeStartAuthorities,
): ExternalRuntimeControl {
  const start = async (
    method: "ensure" | "ensureContinuation",
    { authorize, ...request }: ExternalRuntimeControlStartRequest,
  ): Promise<ExternalRuntimeStarted> => {
    const session = await authorities.around(authorize, (startAuthority) =>
      service[method]({ ...request, ...(startAuthority ? { startAuthority } : {}) }),
    );
    return { ...started(session), runtimeEpoch: mirror.runtimeEpoch(request.sessionId) };
  };
  const call =
    <K extends keyof Service>(key: K) =>
    async (...args: unknown[]) =>
      (service[key] as (...a: unknown[]) => unknown).apply(service, args);
  return {
    epoch,
    isEnabled: () => service.isEnabled(),
    ensure: (request) => start("ensure", request),
    ensureContinuation: (request) => start("ensureContinuation", request),
    send: call("send") as ExternalRuntimeControl["send"],
    stop: call("stop") as ExternalRuntimeControl["stop"],
    interrupt: call("interrupt") as ExternalRuntimeControl["interrupt"],
    releaseIdle: call("releaseIdle") as ExternalRuntimeControl["releaseIdle"],
    answerRunningGoal: call("answerRunningGoal") as ExternalRuntimeControl["answerRunningGoal"],
    yieldGoal: call("yieldGoal") as ExternalRuntimeControl["yieldGoal"],
    isCompatible: call("isCompatible") as ExternalRuntimeControl["isCompatible"],
    canResumeGoal: call("canResumeGoal") as ExternalRuntimeControl["canResumeGoal"],
    getGoal: call("getGoal") as ExternalRuntimeControl["getGoal"],
    updateGoal: call("updateGoal") as ExternalRuntimeControl["updateGoal"],
    deleteGoal: call("deleteGoal") as ExternalRuntimeControl["deleteGoal"],
    extendGoal: call("extendGoal") as ExternalRuntimeControl["extendGoal"],
    assertOutputRecoveryIdle: call(
      "assertOutputRecoveryIdle",
    ) as ExternalRuntimeControl["assertOutputRecoveryIdle"],
    quiesceForOutputRecovery: call(
      "quiesceForOutputRecovery",
    ) as ExternalRuntimeControl["quiesceForOutputRecovery"],
    revokeProjectTrust: call("revokeProjectTrust") as ExternalRuntimeControl["revokeProjectTrust"],
    withWorkspaceMutation: service.withWorkspaceMutation.bind(service),
    stopOwnedBy: call("stopOwnedBy") as ExternalRuntimeControl["stopOwnedBy"],
    stopAll: call("stopAll") as ExternalRuntimeControl["stopAll"],
  };
}
