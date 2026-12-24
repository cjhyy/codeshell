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
  modelKey?: string;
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
    a.modelKey === b.modelKey &&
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

  captureActiveRun(
    sessionId: string,
    /** A phone names the window it borrowed; a window's Stop needs none. */
    callerWebContentsId?: number,
  ): CapturedExternalRun | undefined {
    this.assertOwner(sessionId, callerWebContentsId);
    const view = this.views.get(sessionId);
    return view?.live && view.runActive && view.runId && view.runtimeEpoch !== undefined
      ? { runtimeEpoch: view.runtimeEpoch, runId: view.runId }
      : undefined;
  }
}

import type {
  ExternalRuntimeMainCallbacks,
  ExternalRuntimeSubmissionHooks,
} from "./external-runtime-main-callbacks.js";
import type { ExternalRuntimeInputWithHistory } from "./external-runtime-turn.js";
import type {
  ExternalRuntimeInvoke,
  ExternalRuntimeMethods,
} from "../host/composition/external-runtime-commands.js";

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

/** What Main learns from a start; serializable stand-in for the session object. */
export interface ExternalRuntimeStarted {
  kind: Started["kind"];
  runtimeSessionId?: string;
  continuation?: Started["continuation"];
  acpCapabilities?: Started["acpCapabilities"];
  runtimeEpoch?: number;
  tools: string[];
  submissionTarget?: string;
  /** This start left an older persona thread behind; business history is unchanged. */
  profileSwitch?: "changed" | "legacy";
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer R] ? R : never;

type Async<F> = F extends (...args: infer A) => infer R
  ? (...args: A) => Promise<Awaited<R>>
  : never;

/**
 * Everything Main does to an external runtime. Async throughout so it can
 * become an RPC to the Desktop Host. `epoch` replaces service object identity
 * as the "the runtime domain restarted" fence.
 *
 * What crosses to the runtime is plain data: Main's `authorize` and send
 * hooks stay in `ExternalRuntimeMainCallbacks` and are named by token, and a
 * workspace mutation runs in Main between `begin` and `end` of a lease.
 */
export interface HostedRuntimeBackground {
  list(): Promise<
    ReturnType<typeof import("@cjhyy/code-shell-core/internal").listBackgroundWorkForUI>
  >;
  cancel: typeof import("@cjhyy/code-shell-core/internal").cancelBackgroundWorkForUI;
}

export interface ExternalRuntimeControl {
  readonly hostedBackground?: HostedRuntimeBackground;
  readonly epoch: number;
  isEnabled(): boolean;
  ensure(request: ExternalRuntimeControlStartRequest): Promise<ExternalRuntimeStarted>;
  ensureContinuation(request: ExternalRuntimeControlStartRequest): Promise<ExternalRuntimeStarted>;
  prepareSubmission(
    request: ExternalRuntimeControlStartRequest,
    ...args: Tail<Parameters<ExternalRuntimeMethods["prepareSubmission"]>>
  ): ReturnType<ExternalRuntimeMethods["prepareSubmission"]>;
  lookupSubmission(
    request: ExternalRuntimeControlStartRequest,
    input: Parameters<Service["lookupSubmission"]>[1],
    expectedGoal?: Parameters<Service["lookupSubmission"]>[2],
  ): ReturnType<Service["lookupSubmission"]>;
  send(
    sessionId: string,
    input: ExternalRuntimeInputWithHistory | string,
    callerWebContentsId?: number,
    expectedGoal?: Parameters<Service["send"]>[3],
    hooks?: ExternalRuntimeSubmissionHooks,
  ): ReturnType<Service["send"]>;
  stop: Async<Service["stop"]>;
  interrupt: Async<Service["interrupt"]>;
  releaseIdle: Async<Service["releaseIdle"]>;
  answerRunningGoal(
    sessionId: string,
    key: string,
    answer: string,
    ownerId: number,
    clientMessageId?: string,
    admission?: { hooks: ExternalRuntimeSubmissionHooks; runtimeEpoch: number; deviceId?: string },
  ): Promise<boolean>;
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
  /** Runs `mutate` in Main while the runtime holds the Session; see `ExternalRuntimeWorkspaceLeases`. */
  withWorkspaceMutation<T>(
    sessionId: string,
    mutate: (beforePersist?: () => Promise<void>) => Promise<T>,
    callerWebContentsId?: number,
  ): Promise<T>;
  stopOwnedBy: Async<Service["stopOwnedBy"]>;
  stopAll: Async<Service["stopAll"]>;
}

/** Native closures live through their individual call. Only their tokens enter the transport. */
export function createExternalRuntimeControl(
  epoch: number,
  isEnabled: () => boolean,
  invoke: ExternalRuntimeInvoke,
  callbacks: ExternalRuntimeMainCallbacks,
): ExternalRuntimeControl {
  const start = (
    method: "ensure" | "ensureContinuation",
    { authorize, ...request }: ExternalRuntimeControlStartRequest,
  ) =>
    callbacks.aroundStart(authorize, (startAuthority) =>
      invoke(method, { ...request, ...(startAuthority ? { startAuthority } : {}) }),
    );
  const call =
    <K extends keyof ExternalRuntimeMethods>(method: K) =>
    (...args: Parameters<ExternalRuntimeMethods[K]>) =>
      invoke(method, ...args);
  return {
    epoch,
    isEnabled,
    ensure: (request) => start("ensure", request),
    ensureContinuation: (request) => start("ensureContinuation", request),
    prepareSubmission: ({ authorize, ...request }, ...args) =>
      callbacks.aroundStart(authorize, (startAuthority) =>
        invoke("prepareSubmission", { ...request, startAuthority }, ...args),
      ),
    lookupSubmission: ({ authorize, ...request }, input, expectedGoal) =>
      callbacks.aroundStart(authorize, (startAuthority) =>
        invoke("lookupSubmission", { ...request, startAuthority }, input, expectedGoal),
      ),
    send: (sessionId, input, caller, expectedGoal, hooks) =>
      callbacks.aroundSubmission(hooks, (token) =>
        invoke("send", sessionId, input, caller, expectedGoal, token),
      ),
    stop: call("stop"),
    interrupt: call("interrupt"),
    releaseIdle: call("releaseIdle"),
    answerRunningGoal: (id, key, answer, owner, messageId, admission) =>
      callbacks.aroundSubmission(admission?.hooks, (submission) =>
        invoke(
          "answerRunningGoal",
          id,
          key,
          answer,
          owner,
          messageId,
          submission && admission
            ? { submission, runtimeEpoch: admission.runtimeEpoch, deviceId: admission.deviceId }
            : undefined,
        ),
      ),
    yieldGoal: call("yieldGoal"),
    isCompatible: call("isCompatible"),
    canResumeGoal: call("canResumeGoal"),
    getGoal: call("getGoal"),
    updateGoal: call("updateGoal"),
    deleteGoal: call("deleteGoal"),
    extendGoal: call("extendGoal"),
    assertOutputRecoveryIdle: call("assertOutputRecoveryIdle"),
    quiesceForOutputRecovery: call("quiesceForOutputRecovery"),
    revokeProjectTrust: call("revokeProjectTrust"),
    stopOwnedBy: call("stopOwnedBy"),
    stopAll: call("stopAll"),
    withWorkspaceMutation: async (sessionId, mutate, caller) => {
      const { lease, runtime } = await invoke("beginWorkspaceMutation", sessionId, caller);
      try {
        return await mutate(runtime ? () => invoke("beforeWorkspacePersist", lease) : undefined);
      } finally {
        await invoke("endWorkspaceMutation", lease);
      }
    },
  };
}
