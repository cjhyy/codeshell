import { goalReplyKey } from "../shared/goal-questions.js";
import { askUserApprovalRequest } from "./external-runtime-approvals.js";
/**
 * Desktop wiring for external Agent Runtimes (Codex / Claude Code).
 *
 * Desktop main is the composition root the design calls for (§7.4): it is the only
 * layer that knows the window that owns a session, whether the project is trusted,
 * and which feature flags are on. Everything security-relevant is resolved HERE
 * and passed down explicitly — the layers below deliberately refuse to default it.
 *
 * Two host-side obligations that only Desktop can meet:
 *
 *  1. **Owner claim.** `Panel.invoke` refuses to broadcast, so a session with no
 *     owning renderer window cannot invoke a Panel App tool at all. An external
 *     runtime's turns never pass through `agent/run`, so nothing claims an owner
 *     implicitly — this service claims it explicitly (§9.3.2).
 *  2. **Trust.** `permissions` is the first `DANGEROUS_PROJECT_FIELD`; an
 *     untrusted project's rules must be stripped. Desktop owns the trust store,
 *     so it resolves the real value rather than letting a default decide.
 */
import type { BrowserWindow } from "electron";
import { lstatSync } from "node:fs";
import { ExternalRuntimeProfileControl } from "./external-runtime-profile-control.js";
import {
  createExternalRuntimeToolSurface,
  externalRuntimePermissionPolicy,
  type ExternalRuntimeToolProfile,
} from "./external-runtime-tool-profile.js";
import { join } from "node:path";
import { startExternalRuntimeSession } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  answerCodexUserInput,
  codexNativeApprovalAnswer,
  codexNativeApprovalPresentation,
  codexNativeSessionGrantable,
} from "./external-runtime-codex-approvals.js";
import type {
  ExternalRuntimeTurnInput,
  ExternalRuntimeKind,
  ExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  sessionsRoot,
  SessionManager,
  type GoalConfig,
  type PermissionMode,
  type SessionProjectBinding,
  type StreamEvent,
  type TerminalReason,
} from "@cjhyy/code-shell-core";
import {
  isFeatureEnabled,
  type FeatureFlagOverrides,
  type ToolContext,
  type ToolVisibilityInputs,
} from "@cjhyy/code-shell-core/extension";
import {
  canonicalKey,
  needsIndependentOutput,
  SessionOutputPublisher,
  withModelTraceContext,
  BackgroundContinuationController,
  type BackgroundResultDelivery,
  type NotificationResultClaim,
} from "@cjhyy/code-shell-core/internal";
import { getTrustCachedSync } from "./trust-store.js";
import { dlog } from "./desktop-logger.js";
import { createCodexLaunchResolver, type CodexLaunch } from "./external-runtime-launch.js";
import {
  ExternalRuntimeSessionRecorder,
  readExternalRuntimeBinding,
  writeExternalRuntimeBinding,
  type ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";
import {
  ExternalRuntimeGoals,
  type ExternalGoalExtension,
  type ExternalGoalUpdate,
} from "./external-runtime-goals.js";
import {
  externalRuntimeConfigurationKey,
  externalRuntimeRoutingKey,
} from "./external-runtime-configuration-key.js";
import {
  ExternalRuntimeOperationRun,
  ExternalAccountingOwnershipError,
  EXTERNAL_UNVERIFIED_WRITE_NOTICE,
} from "./external-runtime-operations.js";
import { createExternalRuntimeSourceContext } from "./external-runtime-source-context.js";
import { EXTERNAL_GOAL_TOOL_CATALOG, runExternalGoalTool } from "./external-runtime-goal-tools.js";
import {
  externalMimiToolInstructions,
  type ExternalRuntimeMimiHost,
} from "./external-runtime-mimi-tools.js";
import {
  bindExternalRuntimeProfile,
  externalRuntimeProfileInstructions,
  readExternalRuntimeProfileOverrides,
  requestedExternalRuntimeProfile,
} from "./external-runtime-profile.js";
import { startExternalRuntimeTrace } from "./external-runtime-tracing.js";
import type { ExternalRuntimeMemory } from "./external-runtime-memory.js";
import { assertOutputHistoryWriteAvailable } from "./session-output-history-lease.js";
import { ExternalRuntimeDeltaBuffer } from "./external-runtime-delta-buffer.js";
import { notifyRunInterrupted, notifyRunStopRequested } from "./run-stop-signals.js";
import { computerUseActionOf } from "../shared/computer-use-approval.js";
import {
  claudeNativeApprovalRequest,
  codexHostAppApproval,
  externalComputerUse,
  presentCodexHostMcpApproval,
} from "./external-runtime-computer-use.js";
import {
  CONTROL_SURFACE_GUIDANCE,
  EXTERNAL_MEDIA_INSTRUCTIONS,
  externalSessionInstructions,
} from "./external-runtime-instructions.js";
import { ExternalRuntimeWorkspaceGate } from "./external-runtime-workspace-gate.js";
import {
  announcesUserMessage,
  assertExternalSubmission,
  ExternalRunEnvelope,
  externalRunTrigger,
  type SessionRunTrigger,
} from "./external-runtime-run-envelope.js";

/**
 * `code` of the refusal to change a runtime's model/permission/instructions
 * while its run is open. Callers branch on this, never on the message text.
 */
export const EXTERNAL_RUNTIME_CONFIGURATION_LOCKED = "EXTERNAL_RUNTIME_CONFIGURATION_LOCKED";

export type DesktopExternalRuntimeTurnInput = ExternalRuntimeTurnInput & {
  goal?: string | GoalConfig;
  disableGoal?: boolean;
  goalReplyKey?: string;
  /** Trusted host projection of materialized attachments; never vendor input. */
  transcriptContent?: string;
  /** Host observation label; never forwarded into vendor CLI input. */
  modelTraceSource?: string;
  /**
   * Why it runs (`session_started.trigger`); defaults to "user" unless
   * `injected`. A "host_message" (Mimi, another Session) needs `displayText`.
   */
  trigger?: SessionRunTrigger;
};

export interface ExternalRuntimeSubmissionHooks {
  /** Revalidate host authority inside the actual queue, before any input/Goal mutation. */
  beforeInput: () => Promise<void>;
  /** Synchronous final socket/selection fence after the asynchronous checks. */
  assertInputOwner?: () => void;
  /** Observational ack only after the canonical user and journal have committed. */
  accepted: () => void;
}

export interface ExternalRuntimeStartRequest {
  kind: ExternalRuntimeKind;
  sessionId: string;
  cwd: string;
  /** Canonical Session/project root, supplied only by Main's workspace authority. */
  mainRoot?: string;
  model?: string;
  modelKey?: string;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  hasGoal?: boolean;
  initialContext?: string;
  developerInstructions?: string;
  /** Main-owned capability restriction; never supplied by renderer/provider input. */
  toolProfile?: ExternalRuntimeToolProfile;
  /**
   * Digital human to pin on the canonical Session (a new Session's first run).
   * Omitted means "keep the persisted pin"; Main resolves it either way.
   */
  workspaceProfile?: string;
  /** The renderer window that owns this session's host-loopback surface. */
  ownerWindow?: BrowserWindow;
  /** Host request authority, checked only until startup completes; never a turn lease. */
  assertStartAuthority?: () => void;
  /** Refresh durable workspace/model authority before the synchronous native document check. */
  refreshStartAuthority?: () => Promise<void>;
}

/**
 * Main-process delivery path for notificationQueue work launched by an external
 * runtime. Kept as an injected dependency so the service is testable without
 * subscribing every test instance to process-global singletons.
 */
export interface ExternalRuntimeBackgroundWorkDelivery {
  subscribe(listener: (sessionId: string, event: StreamEvent) => void): () => void;
  /** Reserve original result envelopes until the provider accepts the input. */
  claimResults(sessionId: string): NotificationResultClaim | undefined;
  hasPending(sessionId: string): boolean;
  /** Finite work that will publish a completion notification for this Session. */
  hasRunning(sessionId: string): boolean;
  /** Display labels of that running work, for the Goal's waiting marker. */
  listRunning?(sessionId: string): Array<{ kind: string; label: string }>;
  /** Abort jobs and clear queued results when their owning Session closes. */
  dropSession(sessionId: string): void;
}

export interface ExternalRuntimeServiceDeps {
  /** Resolved feature flags for this workspace. */
  featureFlags: () => FeatureFlagOverrides;
  /**
   * Register a session that main owns but `agent/run` never created
   * (AgentBridge.registerExternalSession): reserves the session, registers its
   * browser bucket, and claims the panel owner when there is a window.
   *
   * Paired with `releaseExternalSession` — both halves come from the same
   * object so the several registries they touch cannot be half-updated.
   */
  registerSession: (sessionId: string, cwd: string, webContentsId?: number) => void;
  /** Undo registerSession (AgentBridge.releaseExternalSession). */
  releaseSession: (sessionId: string) => void;
  /** Forward translated events to the renderer. */
  emit: (sessionId: string, event: StreamEvent) => void;
  /** Resolve stable project authority from Desktop's main-owned registry. */
  resolveProjectBinding: (cwd: string) => SessionProjectBinding | undefined;
  /** Keep renderer-side Stop routing in sync even when main starts the runtime. */
  sessionStateChanged?: (sessionId: string, active: boolean, ownerWebContentsId?: number) => void;
  /** Injectable for deterministic tests; production reads the fail-closed sync cache. */
  projectTrust?: (cwd: string) => "trusted" | "untrusted" | "unknown";
  /** Host seams the exposed tools need (panels, browser, …). */
  toolContextOverrides?: (sessionId: string) => Partial<ToolContext>;
  /**
   * Ask the user to approve a tool call.
   *
   * Without this the host has no `approvalBackend`, and an `ask` decision fails
   * closed with no prompt — safe, but indistinguishable from "the runtime is
   * broken" for anyone watching. Supplying it is what turns a silent refusal
   * into a dialog.
   */
  requestApproval?: (
    sessionId: string,
    request: { toolName: string; [key: string]: unknown },
    /** `signal`: abort withdraws the prompt from every client. */
    options?: { signal?: AbortSignal },
  ) => Promise<{
    approved: boolean;
    reason?: string;
    answer?: string;
    /** "Allow for this session": honored per request kind, never assumed. */
    always?: boolean;
    scope?: "once" | "session" | "project";
  }>;
  /** A message somebody sent was accepted: per-request host state starts over. */
  userTurnInterrupted?: (sessionId: string) => void;
  userTurnStarted?: (sessionId: string) => void;
  /** Drop any prompt still on screen for a session that is going away. */
  cancelApprovals?: (sessionId: string) => void;
  /** Mimi's handlers in Main (NotifyMe, ReportToMimi); read at each start, with Host tools on. */
  mimiTools?: () => ExternalRuntimeMimiHost | undefined;
  /** Enables real DriveAgent background delivery for external runtimes. */
  backgroundWork?: ExternalRuntimeBackgroundWorkDelivery;
  /** Injectable sidecar writer; failure must never orphan an otherwise-live runtime. */
  writeBinding?: typeof writeExternalRuntimeBinding;
  /** Resolve the executable before reserving resources; injectable for tests. */
  prepareCodexLaunch?: (cwd: string) => Promise<CodexLaunch>;
  /** Start the provider runtime; injectable for tests (production: the real CLI). */
  startSession?: typeof startExternalRuntimeSession;
  providerFactories?: Parameters<typeof startExternalRuntimeSession>[0]["providerFactories"];
  /** Separate background maintenance; never lends the foreground CLI or tool lease. */
  memory?: Pick<ExternalRuntimeMemory, "schedule" | "cancel" | "dispose">;
}

interface ExternalRuntimeAuthority {
  key: string;
  cwdKey: string;
  mainRoot: string;
  mainRootKey: string;
  projectTrusted: boolean;
  projectBinding?: SessionProjectBinding;
  permissionMode: PermissionMode;
  planMode: boolean;
  epoch: number;
  mainRootEpoch: number;
}

/**
 * Owns the live external-runtime sessions for this Desktop process.
 *
 * One session per business session id; starting a second for the same id closes
 * the first, because two runtimes writing the same session would interleave turns.
 */
export class ExternalRuntimeService {
  private readonly sessions = new Map<
    string,
    {
      session: ExternalRuntimeSession;
      recorder: ExternalRuntimeSessionRecorder;
      kind: ExternalRuntimeKind;
      cwd: string;
      model?: string;
      developerInstructions: string;
      initialContext?: string;
      /** Persisted Profile pin this runtime's instructions and tools were built for. */
      workspaceProfile?: string;
      routingKey: string;
      configurationKey: string;
      continuationConfiguration: Pick<
        ExternalRuntimeStartRequest,
        | "planMode"
        | "hasGoal"
        | "developerInstructions"
        | "workspaceProfile"
        | "permissionMode"
        | "toolProfile"
      >;
      authority: ExternalRuntimeAuthority;
      ownerWebContentsId?: number;
      forwardEvent: (event: StreamEvent) => void;
      flushOutput: () => void;
      outputFailure: () => ExternalRuntimeTurnOutcome;
      operations: { current?: ExternalRuntimeOperationRun };
      finalizeOperations: (reason: TerminalReason) => TerminalReason;
      toolTurnAbort?: AbortController;
      providerTurn?: symbol;
      profileControl?: ExternalRuntimeProfileControl;
      modelTrace?: ReturnType<typeof startExternalRuntimeTrace>;
      /** Serializes turns so one recorder can never be reset by an overlapping send. */
      turnTail: Promise<void>;
      /** User/host submissions waiting behind `turnTail` (background wakes excluded). */
      queuedTurns: Set<{ generation: number }>;
      /** Accepted submissions, including input preparation before a provider run opens. */
      pendingSubmissions: number;
      /** `queuedTurns` when the last turn_complete was published (the notices' "busy"). */
      queuedAtTerminal: number;
      /**
       * Invalidated before close so late provider events cannot enter a
       * replacement session. `faulted` marks a runtime whose last turn ended in
       * a provider error: it stays reachable for stop/interrupt, but ensure()
       * and isCompatible() treat it as gone so the next turn replaces it.
       */
      lifecycle: {
        active: boolean;
        turnActive: boolean;
        faulted: boolean;
        goalRunActive: boolean;
        interruptGeneration: number;
        /** Generation whose queued turns move to the runtime that replaced this one. */
        carryOver?: number;
      };
      goalToolsAvailable: boolean;
    }
  >();
  /** Serializes start/stop for one business id, including concurrent IPC calls. */
  private readonly lifecycleTails = new Map<string, Promise<void>>();
  /** Refuse starts carrying a cwd captured while a workspace mutation is pending. */
  private readonly workspaceMutations = new ExternalRuntimeWorkspaceGate();
  /** At most one notification-drain continuation may be scheduled per Session. */
  private readonly backgroundWakeups = new Set<string>();
  /** User Stop belongs to the business Session, including physical runtime replacements. */
  private readonly backgroundWakePaused = new Set<string>();
  private readonly recoveryContinuations = new Map<
    string,
    {
      identity: string;
      configuration: Pick<
        ExternalRuntimeStartRequest,
        | "planMode"
        | "hasGoal"
        | "developerInstructions"
        | "workspaceProfile"
        | "permissionMode"
        | "toolProfile"
      >;
    }
  >();
  /** Keep business-session custody while its physical runtime is being replaced. */
  private readonly retainedBackgroundOwners = new Map<
    string,
    { ownerWebContentsId?: number; cwd: string; authority: ExternalRuntimeAuthority }
  >();
  /** Fences starts already awaiting executable/environment preparation at revocation. */
  private readonly workspaceRevocationEpochs = new Map<string, number>();
  private backgroundWorkUnsubscribe?: () => void;
  private readonly prepareCodexLaunch: (cwd: string) => Promise<CodexLaunch>;
  private readonly goals: ExternalRuntimeGoals;
  private readonly goalEventScopes = new Map<string, (event: StreamEvent) => void>();

  constructor(private readonly deps: ExternalRuntimeServiceDeps) {
    this.goals = new ExternalRuntimeGoals((sessionId, event) => {
      const owned = this.goalEventScopes.get(sessionId);
      if (owned) owned(event);
      else this.emitSafely(sessionId, event);
    });
    this.prepareCodexLaunch = deps.prepareCodexLaunch ?? createCodexLaunchResolver();
    this.backgroundWorkUnsubscribe = deps.backgroundWork?.subscribe((sessionId, event) => {
      if (!this.sessions.has(sessionId)) return;
      // Completion/progress is observational and belongs to the async job, not
      // the provider turn that happens to be active when it arrives.
      this.emitSafely(sessionId, event);
      if (event.type === "background_agent_completed") {
        this.maybeWakeForBackgroundWork(sessionId);
      }
    });
  }

  /** Bind only this synchronous Goal operation's output, never a later control action. */
  private withGoalOutput<T>(
    sessionId: string,
    publish: (event: StreamEvent) => void,
    operation: () => T,
  ): T {
    const previous = this.goalEventScopes.get(sessionId);
    this.goalEventScopes.set(sessionId, publish);
    try {
      return operation();
    } finally {
      if (previous) this.goalEventScopes.set(sessionId, previous);
      else this.goalEventScopes.delete(sessionId);
    }
  }

  /** Whether the product currently permits an external runtime at all. */
  isEnabled(): boolean {
    return isFeatureEnabled(this.deps.featureFlags(), "external_agent_runtime");
  }

  /** Whether CodeShell tools may be exposed to it. Separate flag, on purpose. */
  areHostToolsEnabled(): boolean {
    return isFeatureEnabled(this.deps.featureFlags(), "external_host_tools");
  }

  get(sessionId: string): ExternalRuntimeSession | undefined {
    return this.sessions.get(sessionId)?.session;
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Live runtimes a renderer owns, replayed to it after a reload. */
  ownedSessionIds(ownerWebContentsId: number): string[] {
    return [...this.sessions]
      .filter(
        ([, entry]) => entry.lifecycle.active && entry.ownerWebContentsId === ownerWebContentsId,
      )
      .map(([sessionId]) => sessionId);
  }

  /** Allocation alone is not live work; task projections need the authoritative turn state. */
  isSessionRunning(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    return (
      !!entry?.lifecycle.active && (entry.lifecycle.turnActive || entry.lifecycle.goalRunActive)
    );
  }

  canResumeGoal(sessionId: string, callerWebContentsId?: number): boolean {
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    return (
      !!entry && entry.lifecycle.active && !entry.lifecycle.faulted && entry.goalToolsAvailable
    );
  }

  getGoal(sessionId: string, callerWebContentsId?: number) {
    this.assertOwner(sessionId, callerWebContentsId);
    return this.goals.get(sessionId);
  }

  async updateGoal(sessionId: string, patch: ExternalGoalUpdate, callerWebContentsId?: number) {
    assertOutputHistoryWriteAvailable(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    if (patch.paused === false && !this.canResumeGoal(sessionId, callerWebContentsId)) {
      throw new Error("Resume requires the owning external runtime to be started first");
    }
    const previousRun = this.goals.running(sessionId);
    const result = this.goals.update(sessionId, patch);
    if (!result.updated) return result;
    if (previousRun && entry?.lifecycle.turnActive) {
      try {
        await this.interruptGoalTurn(sessionId, previousRun);
      } catch (error) {
        entry.lifecycle.faulted = true;
        if (!result.paused) {
          this.goals.update(sessionId, {
            paused: true,
            expectedGoalId: result.goalId!,
            expectedRevision: result.revision!,
          });
        }
        throw new Error("The external runtime could not stop; the goal remains paused for retry", {
          cause: error,
        });
      }
    }
    if (!result.paused && (patch.paused === false || previousRun) && entry) {
      const expected = { goalId: result.goalId!, revision: result.revision! };
      void this.send(
        sessionId,
        { text: "继续执行已保存的目标。", injected: true },
        callerWebContentsId,
        expected,
      ).catch((error) => {
        this.goals.update(sessionId, {
          paused: true,
          expectedGoalId: expected.goalId,
          expectedRevision: expected.revision,
        });
        dlog("external-runtime", "goal.resume_failed", { sessionId, error: String(error) });
      });
    }
    return result;
  }

  deleteGoal(
    sessionId: string,
    expected?: { expectedGoalId?: string; expectedRevision?: number },
    callerWebContentsId?: number,
  ) {
    assertOutputHistoryWriteAvailable(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    const run = this.goals.running(sessionId);
    const result = this.goals.delete(sessionId, expected);
    if (result.cleared && run) {
      void this.interruptGoalTurn(sessionId, run).catch((error) => {
        const entry = this.sessions.get(sessionId);
        if (entry) entry.lifecycle.faulted = true;
        dlog("external-runtime", "goal.interrupt_failed", { sessionId, error: String(error) });
      });
    }
    return result;
  }

  extendGoal(sessionId: string, extension: ExternalGoalExtension, callerWebContentsId?: number) {
    assertOutputHistoryWriteAvailable(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    return this.goals.extend(sessionId, extension);
  }

  /**
   * Whether an existing runtime can accept a turn with this route as-is.
   * Developer instructions are intentionally excluded: a Panel submission that
   * carries no instruction snapshot must reuse the live session rather than
   * restart it and discard richer instructions supplied by the chat renderer.
   */
  isCompatible(request: ExternalRuntimeStartRequest): boolean {
    if (request.ownerWindow?.isDestroyed?.()) return false;
    const ownerId = request.ownerWindow?.webContents.id;
    this.assertOwner(request.sessionId, ownerId);
    const entry = this.sessions.get(request.sessionId);
    return (
      entry !== undefined &&
      !entry.lifecycle.faulted &&
      this.authorityStillCurrent(entry.cwd, entry.authority) &&
      entry.routingKey === this.routingKey(request) &&
      entry.workspaceProfile ===
        requestedExternalRuntimeProfile(request.sessionId, request.workspaceProfile)
    );
  }

  /** Canonical project root for validating renderer-supplied turn attachments. */
  getCwd(sessionId: string, callerWebContentsId?: number): string | undefined {
    this.assertOwner(sessionId, callerWebContentsId);
    return this.sessions.get(sessionId)?.cwd;
  }

  private assertOwner(sessionId: string, callerWebContentsId?: number): void {
    if (callerWebContentsId === undefined) return; // trusted main-process caller
    const entry = this.sessions.get(sessionId) ?? this.retainedBackgroundOwners.get(sessionId);
    // An existing ownerless session was created by trusted main-process code;
    // renderer IPC must not claim it merely because its owner field is absent.
    if (entry && entry.ownerWebContentsId !== callerWebContentsId) {
      throw new Error(`external runtime session is owned by another window: ${sessionId}`);
    }
  }

  private enqueueLifecycle<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleTails.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation, operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.lifecycleTails.set(sessionId, tail);
    void tail.then(() => {
      if (this.lifecycleTails.get(sessionId) === tail) this.lifecycleTails.delete(sessionId);
    });
    return result;
  }

  private async enqueueRuntimeStart(
    sessionId: string,
    operation: () => Promise<ExternalRuntimeSession>,
  ): Promise<ExternalRuntimeSession> {
    this.workspaceMutations.assertAvailable(sessionId);
    return this.enqueueLifecycle(sessionId, operation);
  }

  private emitSafely(sessionId: string, event: StreamEvent): void {
    if (needsIndependentOutput(event)) {
      const entry = this.sessions.get(sessionId);
      try {
        entry?.flushOutput();
        // Cold Goal edits are synchronous, already authorized by Main, and do
        // not allocate a CLI or borrow a prior runtime's asynchronous identity.
        event = entry
          ? entry.recorder.recordIndependentOutput(event)
          : (new SessionOutputPublisher(() => sessionsRoot(), "host").project(
              sessionId,
              event,
            ) as StreamEvent);
      } catch (error) {
        // Never publish an unjournaled visible event or attach a late source
        // to a replacement Session. The existing failure path retains its fence.
        if (!entry) throw error;
        entry.outputFailure();
        return;
      }
    }
    if (event.type === "turn_complete") {
      const entry = this.sessions.get(sessionId);
      if (entry) entry.queuedAtTerminal = this.queuedTurns(entry);
    }
    try {
      this.deps.emit(sessionId, event);
    } catch (error) {
      dlog("external-runtime", "event.emit_failed", {
        sessionId,
        eventType: event.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Running background work will wake the Session, and no result is queued yet. */
  private awaitsBackground(sessionId: string): boolean {
    const work = this.deps.backgroundWork;
    return work?.hasRunning(sessionId) === true && !work.hasPending(sessionId);
  }

  private notifySessionStateSafely(
    sessionId: string,
    active: boolean,
    ownerWebContentsId?: number,
  ): void {
    try {
      this.deps.sessionStateChanged?.(sessionId, active, ownerWebContentsId);
    } catch (error) {
      dlog("external-runtime", "session_state.emit_failed", {
        sessionId,
        active,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private readonly routingKey = (request: ExternalRuntimeStartRequest) =>
    externalRuntimeRoutingKey(request, this.areHostToolsEnabled());
  private readonly configurationKey = (request: ExternalRuntimeStartRequest) =>
    externalRuntimeConfigurationKey(request, this.areHostToolsEnabled());

  private captureAuthority(
    request: Pick<ExternalRuntimeStartRequest, "cwd" | "mainRoot" | "permissionMode" | "planMode">,
  ): ExternalRuntimeAuthority {
    const cwdKey = canonicalKey(request.cwd);
    const mainRoot = request.mainRoot ?? request.cwd;
    const mainRootKey = canonicalKey(mainRoot);
    const binding = this.deps.resolveProjectBinding(mainRoot);
    const projectBinding = binding
      ? { projectId: binding.projectId, mainRootId: binding.mainRootId }
      : undefined;
    const values = {
      cwdKey,
      mainRoot,
      mainRootKey,
      projectBinding,
      projectTrusted: (this.deps.projectTrust ?? getTrustCachedSync)(mainRoot) === "trusted",
      permissionMode: request.permissionMode ?? "default",
      planMode: request.planMode === true,
      hostToolsEnabled: this.areHostToolsEnabled(),
      epoch: this.workspaceRevocationEpochs.get(cwdKey) ?? 0,
      mainRootEpoch: this.workspaceRevocationEpochs.get(mainRootKey) ?? 0,
    };
    return { ...values, key: JSON.stringify(values) };
  }

  private authorityStillCurrent(cwd: string, authority: ExternalRuntimeAuthority): boolean {
    try {
      return this.captureAuthority({ cwd, ...authority }).key === authority.key;
    } catch {
      return false;
    }
  }

  private persistBindingSafely(
    sessionId: string,
    binding: Parameters<typeof writeExternalRuntimeBinding>[1],
  ): void {
    try {
      (this.deps.writeBinding ?? writeExternalRuntimeBinding)(sessionId, binding);
    } catch (error) {
      dlog("external-runtime", "binding.write_failed", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Always attempt both registry and approval cleanup; return the first failure. */
  private releaseHostSession(sessionId: string, preserveBackgroundWork = false): unknown {
    let firstError: unknown;
    try {
      this.deps.releaseSession(sessionId);
    } catch (error) {
      firstError = error;
    }
    try {
      this.deps.cancelApprovals?.(sessionId);
    } catch (error) {
      firstError ??= error;
    }
    if (!preserveBackgroundWork) {
      this.retainedBackgroundOwners.delete(sessionId);
      this.backgroundWakePaused.delete(sessionId);
      this.recoveryContinuations.delete(sessionId);
      try {
        this.deps.backgroundWork?.dropSession(sessionId);
      } catch (error) {
        firstError ??= error;
      }
    }
    return firstError;
  }

  /**
   * Queue one synthetic continuation after the current provider turn. The queue
   * is claimed only after that turn settles, so stopping/replacing the Session
   * while a job is running does not consume a result nobody can receive.
   */
  private maybeWakeForBackgroundWork(sessionId: string): void {
    if (
      !this.deps.backgroundWork ||
      this.backgroundWakeups.has(sessionId) ||
      !this.mayWakeForBackgroundWork(sessionId)
    )
      return;
    this.backgroundWakeups.add(sessionId);
    const owner = this.sessions.get(sessionId);
    let recheckPending = false;
    void this.wakeForBackgroundWork(sessionId)
      .then((result) => {
        recheckPending = result !== "unaccepted";
      })
      .catch((error) => {
        dlog("external-runtime", "background_wakeup.failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.backgroundWakeups.delete(sessionId);
        if (
          (recheckPending || this.sessions.get(sessionId) !== owner) &&
          this.mayWakeForBackgroundWork(sessionId) &&
          this.deps.backgroundWork?.hasPending(sessionId)
        ) {
          this.maybeWakeForBackgroundWork(sessionId);
        }
      });
  }

  private mayWakeForBackgroundWork(sessionId: string): boolean {
    return this.backgroundContinuation(sessionId)?.canContinue() ?? false;
  }

  private backgroundContinuation(sessionId: string, automatic = true) {
    const entry = this.sessions.get(sessionId);
    if (!entry || !this.deps.backgroundWork) return undefined;
    const generation = entry.lifecycle.interruptGeneration;
    return new BackgroundContinuationController(this.deps.backgroundWork, sessionId, {
      isCurrent: () =>
        this.sessions.get(sessionId) === entry &&
        entry.lifecycle.active &&
        !entry.lifecycle.faulted &&
        generation === entry.lifecycle.interruptGeneration,
      isStopped: () => this.backgroundWakePaused.has(sessionId),
      isEligible: () =>
        this.authorityStillCurrent(entry.cwd, entry.authority) &&
        (!automatic ||
          (!this.goals.read(sessionId)?.paused && !this.goals.isWaitingForUser(sessionId))),
    });
  }

  private async wakeForBackgroundWork(
    sessionId: string,
  ): Promise<"accepted" | "skipped" | "unaccepted"> {
    const entry = this.sessions.get(sessionId);
    const continuation = this.backgroundContinuation(sessionId);
    if (!entry || !continuation) return "skipped";
    // A completion can arrive before the launching turn reaches its terminal
    // callback, and user input can queue behind it. Claim and recheck Goal
    // pause/question state only in the serialized slot that actually runs: a
    // user turn ahead of this one consumes the results itself, and a refusal
    // leaves them queued for the next resume.
    let delivery: BackgroundResultDelivery | undefined;
    let emptySlot = false;
    try {
      await this.submit(
        sessionId,
        () => {
          emptySlot = !this.deps.backgroundWork?.hasPending(sessionId);
          delivery = continuation.claim();
          return delivery
            ? { text: `<system-reminder>\n${delivery.message}\n</system-reminder>`, injected: true }
            : undefined;
        },
        undefined,
        undefined,
        undefined,
        () => delivery,
      ).catch((error) => {
        if (this.sessions.get(sessionId) === entry) throw error;
      });
      // An empty slot can race a new completion before the scheduler releases
      // its in-flight marker. Recheck that case; only a restored failed attempt
      // must wait for a later trigger instead of immediately retrying itself.
      return delivery
        ? delivery.wasAccepted
          ? "accepted"
          : "unaccepted"
        : emptySlot
          ? "skipped"
          : "unaccepted";
    } finally {
      delivery?.finish();
    }
  }

  /**
   * Start (or restart) an external-runtime session.
   *
   * Refuses when the feature flag is off rather than silently falling back to the
   * native Engine: a caller that asked for Codex and got the native engine without
   * being told would be debugging the wrong thing.
   */
  start(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () => this.startExclusive(request));
  }

  /**
   * Reuse an already-compatible runtime, otherwise replace it.
   *
   * Main-originated Panel submissions and renderer-originated chat sends do not
   * share an in-memory start cache. This method makes their common boundary
   * idempotent so the second caller cannot accidentally restart a live Codex
   * thread before sending its turn.
   */
  ensure(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () => this.ensureExclusive(request));
  }

  /** A remote continuation cannot discard policy/instructions owned by the live Desktop runtime. */
  ensureContinuation(request: ExternalRuntimeStartRequest): Promise<ExternalRuntimeSession> {
    return this.enqueueRuntimeStart(request.sessionId, () => {
      const entry = this.sessions.get(request.sessionId);
      const recovered = this.recoveryContinuations.get(request.sessionId);
      if (recovered && recovered.identity !== this.recoverySessionIdentity(request.sessionId))
        throw new Error("Recovered runtime Session identity changed");
      const configuration = entry?.continuationConfiguration ?? recovered?.configuration;
      const continuation = {
        ...configuration,
        ...request,
        permissionMode: request.permissionMode ?? configuration?.permissionMode ?? "default",
      };
      if (
        entry?.recorder.hasOpenRun &&
        entry.configurationKey !== this.configurationKey(continuation)
      )
        throw Object.assign(
          new Error("Stop the running task before changing its runtime configuration"),
          { code: EXTERNAL_RUNTIME_CONFIGURATION_LOCKED },
        );
      return this.ensureExclusive(continuation);
    });
  }

  private async ensureExclusive(
    request: ExternalRuntimeStartRequest,
  ): Promise<ExternalRuntimeSession> {
    if (request.refreshStartAuthority) await request.refreshStartAuthority();
    request.assertStartAuthority?.();
    if (!this.isEnabled()) {
      throw new Error(
        "External Agent Runtimes are disabled. Enable the `external_agent_runtime` " +
          "feature flag to run a session on Codex or Claude Code.",
      );
    }
    if (request.ownerWindow?.isDestroyed?.()) {
      throw new Error(`external runtime owner window is closed: ${request.sessionId}`);
    }
    const ownerId = request.ownerWindow?.webContents.id;
    this.assertOwner(request.sessionId, ownerId);
    const entry = this.sessions.get(request.sessionId);
    // A faulted runtime is never reused: the caller has already been told its
    // turn failed and dropped its own binding expecting the next start to
    // replace the provider, not to hand back the one that just broke.
    if (
      entry &&
      !entry.lifecycle.faulted &&
      this.authorityStillCurrent(entry.cwd, entry.authority) &&
      entry.configurationKey === this.configurationKey(request) &&
      entry.workspaceProfile ===
        requestedExternalRuntimeProfile(request.sessionId, request.workspaceProfile)
    ) {
      if (request.refreshStartAuthority) await request.refreshStartAuthority();
      request.assertStartAuthority?.();
      return entry.session;
    }
    return this.startExclusive(request);
  }

  private async startExclusive(
    request: ExternalRuntimeStartRequest,
  ): Promise<ExternalRuntimeSession> {
    assertOutputHistoryWriteAvailable(request.sessionId);
    // Do not retain a paired socket's startup grant in the long-lived runtime
    // hooks. A disconnect after successful startup must not revoke its work.
    const { assertStartAuthority, refreshStartAuthority, ...runtimeRequest } = request;
    request = runtimeRequest;
    if (refreshStartAuthority) await refreshStartAuthority();
    assertStartAuthority?.();
    if (!this.isEnabled()) {
      throw new Error(
        "External Agent Runtimes are disabled. Enable the `external_agent_runtime` " +
          "feature flag to run a session on Codex or Claude Code.",
      );
    }

    const ownerId = request.ownerWindow?.webContents.id;
    this.assertOwner(request.sessionId, ownerId);

    let authority: ExternalRuntimeAuthority;
    try {
      authority = this.captureAuthority(request);
    } catch (error) {
      await this.stopExclusive(request.sessionId);
      throw error;
    }
    const previous =
      this.sessions.get(request.sessionId) ?? this.retainedBackgroundOwners.get(request.sessionId);
    // A new permission/root/trust scope is not a physical restart of the old grant.
    // Revoke before awaiting preflight: even a failed new start cannot keep the
    // old CLI running with authority the user has just withdrawn.
    if (previous && (!authority.projectTrusted || previous.authority.key !== authority.key)) {
      await this.stopExclusive(request.sessionId);
      if (refreshStartAuthority) await refreshStartAuthority();
      assertStartAuthority?.();
    }

    // Do not tear down a usable runtime or reserve its replacement until the
    // replacement's program and working directory have passed preflight.
    const codexLaunch =
      request.kind === "codex" ? await this.prepareCodexLaunch(request.cwd) : undefined;
    if (refreshStartAuthority) await refreshStartAuthority();
    assertStartAuthority?.();

    // Environment recovery can wait for a shell. Recheck the caller's authority
    // after that wait, before closing a live runtime or spawning its replacement.
    if (!this.isEnabled()) {
      throw new Error("External Agent Runtimes were disabled while preparing the session.");
    }
    if (request.ownerWindow?.isDestroyed?.()) {
      throw new Error(`external runtime owner window closed while preparing: ${request.sessionId}`);
    }

    if (
      (this.workspaceRevocationEpochs.get(authority.cwdKey) ?? 0) !== authority.epoch ||
      (this.workspaceRevocationEpochs.get(authority.mainRootKey) ?? 0) !== authority.mainRootEpoch
    ) {
      await this.stopExclusive(request.sessionId);
      throw new Error("Project trust was revoked while preparing the external runtime");
    }
    try {
      authority = this.captureAuthority(request);
    } catch (error) {
      await this.stopExclusive(request.sessionId);
      throw error;
    }
    const current =
      this.sessions.get(request.sessionId) ?? this.retainedBackgroundOwners.get(request.sessionId);
    const preserveBackgroundWork =
      authority.projectTrusted && current?.authority.key === authority.key;

    // Close the old runtime first to prevent interleaved turns on the same business session.
    const replaced = preserveBackgroundWork ? this.sessions.get(request.sessionId) : undefined;
    if (replaced) replaced.lifecycle.carryOver = replaced.lifecycle.interruptGeneration;
    await this.stopExclusive(request.sessionId, preserveBackgroundWork);
    if (refreshStartAuthority) await refreshStartAuthority();
    assertStartAuthority?.();
    if (!this.authorityStillCurrent(request.cwd, authority)) {
      await this.stopExclusive(request.sessionId);
      throw new Error("External runtime authority changed while replacing its provider");
    }

    // Trust is resolved HERE, from the store Desktop owns. `permissions` is the
    // first DANGEROUS_PROJECT_FIELD, so an untrusted project's rules must be
    // stripped — and the layers below deliberately have no default for this.
    const projectTrusted = authority.projectTrusted;

    const { registry, exposure, mimiTools, goalToolsAvailable, presetRules } =
      createExternalRuntimeToolSurface({
        toolProfile: request.toolProfile,
        hostToolsEnabled: this.areHostToolsEnabled(),
        planMode: request.planMode === true,
        sessionId: request.sessionId,
        mimiHost: () => this.deps.mimiTools?.(),
        readGoal: () => this.goals.read(request.sessionId),
        assertActive: () => {
          if (!lifecycle.active) throw new Error("This external runtime has been replaced");
        },
      });
    const { fullAccess, hostPermissionMode, sandbox, approvalPolicy, claudePermissionMode } =
      externalRuntimePermissionPolicy(request);
    type ToolApproval = NonNullable<ExternalRuntimeServiceDeps["requestApproval"]>;
    const toolApprovalBackend = fullAccess
      ? { requestApproval: async () => ({ approved: true }) }
      : request.permissionMode !== "dontAsk" && this.deps.requestApproval
        ? {
            requestApproval: (
              approval: Parameters<ToolApproval>[1],
              withdraw?: Parameters<ToolApproval>[2],
            ) => this.deps.requestApproval!(request.sessionId, approval, withdraw),
          }
        : undefined;
    const cua = externalComputerUse(request, this.deps.featureFlags(), !!toolApprovalBackend);
    const persisted = readExternalRuntimeBinding(request.sessionId);
    const resumeRuntimeSessionId =
      persisted?.kind === request.kind &&
      persisted.cwd === request.cwd &&
      persisted.model === request.model
        ? persisted.runtimeSessionId
        : undefined;
    const recorder = new ExternalRuntimeSessionRecorder(
      request.sessionId,
      authority.mainRoot,
      request.modelKey ?? `${request.kind}/${request.model ?? "default"}`,
      request.kind,
      authority.projectBinding,
      request.toolProfile?.sessionKind,
    );
    recorder.envelope = new ExternalRunEnvelope(
      (name) => registry.getTool(name)?.bookkeeping === true,
      () => this.awaitsBackground(request.sessionId),
    );
    // The recorder materializes the canonical Session, so the Profile pin can
    // be bound and resolved before instructions, tools or source access use it.
    const profile = bindExternalRuntimeProfile({
      sessionId: request.sessionId,
      cwd: authority.mainRoot,
      requested: request.workspaceProfile,
    });
    // The same guidance reaches both runtimes (Codex as developer instructions,
    // Claude Code as an appended system prompt), so name the one actually running.
    const runtimeLabel = request.kind === "codex" ? "Codex" : "Claude Code";
    const sameCli = request.kind === "codex" ? "codex" : "claude";
    const otherRuntime = request.kind === "codex" ? "Claude" : "Codex";
    const developerInstructions = [
      externalSessionInstructions(request.kind, runtimeLabel, sameCli, otherRuntime),
      this.areHostToolsEnabled() && CONTROL_SURFACE_GUIDANCE,
      EXTERNAL_MEDIA_INSTRUCTIONS,
      this.areHostToolsEnabled() &&
        "Use LinkAction discovery for connected services and ListSources/ReadSource for " +
          "workspace data. These CodeShell host tools use normal authorization and approval; " +
          "do not claim a service is unsupported because this runtime has no native connector.",
      externalMimiToolInstructions(mimiTools),
      cua?.instructions,
      externalRuntimeProfileInstructions(profile),
      request.developerInstructions,
      request.toolProfile?.instructions,
    ]
      .filter(Boolean)
      .join("\n\n");
    const lifecycle = {
      active: true,
      turnActive: false,
      faulted: false,
      goalRunActive: false,
      interruptGeneration: 0,
    };
    const operations: { current?: ExternalRuntimeOperationRun } = {};
    let operationNoticeRunId: string | undefined;
    const finalizeOperations = (reason: TerminalReason): TerminalReason => {
      const current = operations.current;
      if (!current) return reason;
      const terminal = current.terminalReason(reason);
      if (current.finish() && operationNoticeRunId !== recorder.outputRunId) {
        operationNoticeRunId = recorder.outputRunId;
        for (const event of [
          { type: "error", error: EXTERNAL_UNVERIFIED_WRITE_NOTICE },
          { type: "text_delta", text: `\n\n${EXTERNAL_UNVERIFIED_WRITE_NOTICE}` },
        ] as StreamEvent[]) {
          const published = recorder.onEvent(event);
          if (published) this.emitSafely(request.sessionId, published);
        }
      }
      return terminal;
    };
    for (const { definition, exposure: toolExposure } of EXTERNAL_GOAL_TOOL_CATALOG) {
      const name = definition.name;
      // Replace the native acknowledgement-only executors and their static
      // hasGoal guards with this provider's live, version-checked controller.
      registry.unregisterTool(name);
      registry.registerTool(
        definition,
        async (args, context) => {
          if (!lifecycle.active) throw new Error("This external runtime has been replaced");
          if (name === "complete_goal" && operations.current?.hasUnverifiedWrites())
            return JSON.stringify({ ok: false, error: EXTERNAL_UNVERIFIED_WRITE_NOTICE });
          const operation = () =>
            runExternalGoalTool(this.goals, request.sessionId, name, args, () =>
              this.awaitsBackground(request.sessionId),
            );
          return context?.streamCallback
            ? this.withGoalOutput(
                request.sessionId,
                (event) => {
                  void context.streamCallback?.(event);
                },
                operation,
              )
            : operation();
        },
        toolExposure,
      );
    }
    let outputFailureReported = false;
    const outputFailure = (): ExternalRuntimeTurnOutcome => {
      try {
        operations.current?.finish();
      } catch {
        /* The output barrier remains sticky. */
      }
      lifecycle.faulted = true;
      lifecycle.turnActive = false;
      const owned = recorder.isCurrentOutputOwner;
      const outcome = recorder.failOutput();
      if (owned && lifecycle.active && !outputFailureReported) {
        outputFailureReported = true;
        this.emitSafely(request.sessionId, {
          type: "error",
          error: outcome.text!,
          outputRecovery: "incomplete",
        });
        this.emitSafely(request.sessionId, {
          type: "turn_complete",
          reason: "model_error",
          outputRecovery: "incomplete",
        });
      }
      return outcome;
    };
    const processEvent = (event: StreamEvent): void => {
      // A provider process may flush buffered output while close() is in flight.
      // Once this concrete runtime has been stopped/replaced, its events belong
      // to the old generation and must not enter the new business-session stream.
      if (!lifecycle.active || !lifecycle.turnActive) return;
      // Once a turn has reached its terminal boundary, buffered provider output
      // belongs to that closed generation and must not bleed into the next turn.
      // Provider thread/session ids are resume keys, not CodeShell identities.
      // Normalize at the Desktop boundary as defense-in-depth even though each
      // translator should already honor this contract.
      let normalized: StreamEvent =
        event.type === "session_started" && event.sessionId !== request.sessionId
          ? { ...event, sessionId: request.sessionId }
          : event;
      try {
        const profileControl = this.sessions.get(request.sessionId)?.profileControl;
        if (
          profileControl?.replyCommitted &&
          (normalized.type === "text_delta" || normalized.type === "assistant_message")
        )
          return;
        if (normalized.type === "turn_complete" && profileControl)
          normalized = { ...normalized, reason: profileControl.terminalReason(normalized.reason) };
        if (normalized.type === "turn_complete") {
          this.sessions.get(request.sessionId)?.toolTurnAbort?.abort("Provider turn ended");
          if (!lifecycle.goalRunActive || operations.current?.hasUnverifiedWrites())
            normalized = { ...normalized, reason: finalizeOperations(normalized.reason) };
        }
        // Intermediate Goal terminals close provider turns, not the logical run.
        const published = recorder.onEvent(normalized, lifecycle.goalRunActive);
        if (published) this.emitSafely(request.sessionId, published);
        if (normalized.type === "turn_complete") lifecycle.turnActive = false;
        const run = this.goals.running(request.sessionId);
        if (
          normalized.type === "usage_update" &&
          run?.tokenBudget !== undefined &&
          this.goals.isCurrent(run) &&
          run.tokensUsed + recorder.turnTokensUsed >= run.tokenBudget
        ) {
          this.withGoalOutput(
            request.sessionId,
            (event) => this.emitSafely(request.sessionId, recorder.recordControlOutput(event)),
            () => this.goals.pause(run, "token_budget"),
          );
          void this.interruptGoalTurn(request.sessionId, run).catch((error) => {
            lifecycle.faulted = true;
            dlog("external-runtime", "goal.interrupt_failed", {
              sessionId: request.sessionId,
              error: String(error),
            });
          });
        }
      } catch {
        outputFailure();
      }
    };
    const output = new ExternalRuntimeDeltaBuffer({
      single: processEvent,
      batch: (events) => {
        if (!lifecycle.active || !lifecycle.turnActive) return;
        try {
          for (const event of recorder.onDeltaBatch(events))
            this.emitSafely(request.sessionId, event);
        } catch {
          outputFailure();
        }
      },
      failed: outputFailure,
    });
    const forwardEvent = (event: StreamEvent): void => {
      if (!lifecycle.active || !lifecycle.turnActive) return;
      if (
        this.sessions.get(request.sessionId)?.profileControl?.replyCommitted &&
        (event.type === "text_delta" || event.type === "assistant_message")
      )
        return;
      try {
        output.push(event);
      } catch {
        outputFailure();
      }
    };
    const contextOverrides = {
      ...(this.deps.toolContextOverrides?.(request.sessionId) ?? {}),
      ...(profile.profileMemoryDir ? { profileMemoryDir: profile.profileMemoryDir } : {}),
      ...request.toolProfile?.context,
      streamCallback: forwardEvent,
      externalRuntimeBackgroundDelivery: this.deps.backgroundWork !== undefined,
      ...(this.deps.requestApproval
        ? {
            askUser: async (question: string, options?: Record<string, unknown>) => {
              if (!lifecycle.active || !this.authorityStillCurrent(request.cwd, authority))
                throw new Error("External runtime authority was revoked");
              const decision = await this.deps.requestApproval!(
                request.sessionId,
                askUserApprovalRequest(question, options),
              );
              return (
                decision.answer ?? decision.reason ?? (decision.approved ? "approved" : "denied")
              );
            },
          }
        : {}),
    };

    const getVisibility = (): ToolVisibilityInputs => {
      const hostContext = this.deps.toolContextOverrides?.(request.sessionId) ?? {};
      const primaryRoot = hostContext.workspace?.roots.find((root) => root.role === "primary");
      if (primaryRoot && canonicalKey(primaryRoot.path) !== canonicalKey(request.cwd)) {
        throw new Error("External runtime workspace changed; start a newly authorized runtime");
      }
      return {
        ...hostContext.toolVisibility,
        ...request.toolProfile?.visibility(),
        cwd: request.cwd,
        workspace: hostContext.workspace,
        hasGoal: this.goals.read(request.sessionId) !== undefined,
        host: "desktop",
        isSubAgent: false,
        sessionId: request.sessionId,
        settingsScope: "full",
      };
    };

    let session: ExternalRuntimeSession;
    // Register immediately before the runtime starts: a host tool call on the
    // first turn needs its bucket, while all fallible preparation above should
    // happen before this externally visible reservation is made.
    if (refreshStartAuthority) await refreshStartAuthority();
    assertStartAuthority?.();
    this.deps.registerSession(request.sessionId, request.cwd, ownerId);
    try {
      session = await (this.deps.startSession ?? startExternalRuntimeSession)({
        providerFactories: this.deps.providerFactories,
        onProviderDisconnect: () => {
          lifecycle.faulted = true;
          const entry = this.sessions.get(request.sessionId);
          if (entry?.lifecycle !== lifecycle) return;
          entry.toolTurnAbort?.abort("External provider disconnected");
          this.deps.cancelApprovals?.(request.sessionId);
          void this.enqueueLifecycle(request.sessionId, async () => {
            if (this.sessions.get(request.sessionId) === entry)
              await this.stopExclusive(request.sessionId);
          }).catch((err) =>
            dlog("external-runtime", "provider_disconnect_cleanup_failed", { error: String(err) }),
          );
        },
        kind: request.kind,
        ...(codexLaunch ? { codexClient: codexLaunch } : {}),
        cwd: request.cwd,
        businessSessionId: request.sessionId,
        registry,
        permissionMode: hostPermissionMode,
        pathAccess: fullAccess ? "full" : "default",
        presetRules,
        projectTrusted,
        planMode: request.planMode === true,
        // This is the same trusted Desktop scope used by its native stdio
        // Engine. projectTrusted still filters executable project permission rules.
        settingsScope: "full",
        getProfileOverrides: () =>
          readExternalRuntimeProfileOverrides({
            sessionId: request.sessionId,
            cwd: authority.mainRoot,
            settingsScope: "full",
            projectTrusted,
          }),
        visibility: getVisibility(),
        getVisibility,
        goalController: goalToolsAvailable,
        mimiHost: mimiTools.length > 0 || request.toolProfile?.mimiHost === true,
        ...(exposure ? { exposure } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(resumeRuntimeSessionId ? { resumeRuntimeSessionId } : {}),
        ...(request.initialContext ? { initialContext: request.initialContext } : {}),
        developerInstructions,
        sandbox,
        ...(request.toolProfile?.readOnly ? { disableNativeTools: true } : {}),
        approvalPolicy,
        ...(request.kind === "claude-code" ? { claudePermissionMode } : {}),
        ...(cua ? { hostMcpServers: cua.servers } : {}),
        ...(toolApprovalBackend
          ? {
              approvalBackend: {
                requestApproval: async (approvalRequest, withdraw) => {
                  if (!lifecycle.active || !this.authorityStillCurrent(request.cwd, authority))
                    return { approved: false, reason: "External runtime authority was revoked" };
                  const decision = await toolApprovalBackend.requestApproval(
                    presentCodexHostMcpApproval({ ...approvalRequest }),
                    withdraw,
                  );
                  return lifecycle.active && this.authorityStillCurrent(request.cwd, authority)
                    ? decision
                    : { approved: false, reason: "External runtime authority was revoked" };
                },
              },
            }
          : {}),
        contextOverrides: contextOverrides as never,
        captureRunContext: () => {
          const entry = this.sessions.get(request.sessionId);
          if (entry?.operations !== operations || !lifecycle.active || !lifecycle.turnActive)
            return undefined;
          const run = operations.current?.capture();
          const physicalTurn = entry.providerTurn;
          const modelTrace = entry.modelTrace;
          const traceContext = {
            sessionId: request.sessionId,
            runId: entry.recorder.outputRunId,
            workspacePath: entry.cwd,
          };
          const turnSignal = entry.toolTurnAbort?.signal;
          if (!run || !physicalTurn || !turnSignal) return undefined;
          return {
            ...run,
            ...(request.toolProfile ? { runScopedServices: request.toolProfile.services() } : {}),
            ...(entry.profileControl ? { runYield: entry.profileControl.runYield } : {}),
            signal: AbortSignal.any([run.signal, turnSignal]),
            runToolWithTrace: (toolCallId, operation) => {
              const control = entry.profileControl;
              const bounded = () => (control ? control.runTool(operation) : operation());
              return modelTrace
                ? modelTrace.runHostTool(toolCallId, bounded)
                : withModelTraceContext(traceContext, bounded);
            },
            assertCurrent: () => {
              run.assertCurrent();
              if (!lifecycle.turnActive || entry.providerTurn !== physicalTurn)
                throw new Error("External provider turn changed");
            },
          };
        },
        hooks: {
          onEvent: forwardEvent,
          ...(toolApprovalBackend
            ? {
                ...(cua?.hostApprovalTools?.length
                  ? {
                      onHostMcpApproval: codexHostAppApproval(
                        request.sessionId,
                        cua.hostApprovalTools,
                        () =>
                          lifecycle.active && this.authorityStillCurrent(request.cwd, authority),
                        (card) => toolApprovalBackend.requestApproval(card),
                      ),
                    }
                  : {}),
                onNativeApproval: async (nativeRequest) => {
                  if (
                    request.toolProfile?.readOnly ||
                    !lifecycle.active ||
                    !this.authorityStillCurrent(request.cwd, authority)
                  )
                    return "decline";
                  const grantable = codexNativeSessionGrantable(
                    nativeRequest.method,
                    nativeRequest.params,
                  );
                  const decision = await toolApprovalBackend.requestApproval({
                    toolName: "Codex native tool",
                    method: nativeRequest.method,
                    params: nativeRequest.params,
                    ...(grantable ? {} : { onceOnly: true }),
                    // The card and Mimi's IM prompt read description/args, not params.
                    ...codexNativeApprovalPresentation(
                      nativeRequest.method,
                      nativeRequest.params,
                      nativeRequest.fileChanges,
                      nativeRequest.fileChangeCount,
                    ),
                  });
                  return lifecycle.active && this.authorityStillCurrent(request.cwd, authority)
                    ? codexNativeApprovalAnswer(grantable, decision)
                    : "decline";
                },
                onClaudePermissionPrompt: async (prompt) => {
                  const revoked = {
                    approved: false,
                    reason: "External runtime authority was revoked",
                  };
                  if (!lifecycle.active || !this.authorityStillCurrent(request.cwd, authority))
                    return revoked;
                  const action = computerUseActionOf(prompt.toolName);
                  if (action && cua?.hostApprovalTools?.includes(action)) return { approved: true };
                  const card = claudeNativeApprovalRequest(prompt);
                  const decision: Awaited<ReturnType<ToolApproval>> =
                    await toolApprovalBackend.requestApproval(card);
                  if (!lifecycle.active || !this.authorityStillCurrent(request.cwd, authority))
                    return revoked;
                  return decision.approved
                    ? { approved: true, forSession: !card.onceOnly && decision.always === true }
                    : { approved: false, ...(decision.reason ? { reason: decision.reason } : {}) };
                },
              }
            : {}),
          ...(this.deps.requestApproval
            ? {
                onUserInput: (inputRequest) =>
                  answerCodexUserInput(
                    inputRequest.params,
                    (text, options) =>
                      this.deps.requestApproval!(
                        request.sessionId,
                        askUserApprovalRequest(text, options),
                      ),
                    () => lifecycle.active && this.authorityStillCurrent(request.cwd, authority),
                  ),
              }
            : {}),
        },
        log: (event, data) => dlog("external-runtime", event, data),
      });
    } catch (error) {
      lifecycle.active = false;
      // Startup failure does not revoke work owned by this business Session.
      // A later replacement can receive its result; explicit Stop still cancels it.
      const cleanupError = this.releaseHostSession(request.sessionId, true);
      if (cleanupError) {
        dlog("external-runtime", "session.start_cleanup_failed", {
          sessionId: request.sessionId,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        });
      }
      throw error;
    }

    try {
      if (refreshStartAuthority) await refreshStartAuthority();
      assertStartAuthority?.();
      if (lifecycle.faulted || !this.authorityStillCurrent(request.cwd, authority)) {
        throw new Error("External runtime authority changed while starting");
      }
      if (request.ownerWindow?.isDestroyed?.()) {
        throw new Error(
          `external runtime owner window closed while starting: ${request.sessionId}`,
        );
      }
    } catch (error) {
      lifecycle.active = false;
      try {
        await session.close();
      } finally {
        this.releaseHostSession(request.sessionId);
      }
      throw error;
    }

    this.sessions.set(request.sessionId, {
      session,
      recorder,
      kind: request.kind,
      cwd: request.cwd,
      developerInstructions,
      initialContext: request.initialContext,
      ...(profile.pinned ? { workspaceProfile: profile.pinned } : {}),
      routingKey: this.routingKey(request),
      configurationKey: this.configurationKey(request),
      continuationConfiguration: {
        planMode: request.planMode,
        hasGoal: request.hasGoal,
        developerInstructions: request.developerInstructions,
        workspaceProfile: request.workspaceProfile,
        permissionMode: request.permissionMode,
        toolProfile: request.toolProfile,
      },
      authority,
      turnTail: Promise.resolve(),
      queuedTurns: new Set(),
      pendingSubmissions: 0,
      queuedAtTerminal: 0,
      lifecycle,
      goalToolsAvailable,
      forwardEvent,
      flushOutput: () => output.flush(),
      outputFailure,
      operations,
      finalizeOperations,
      ...(ownerId !== undefined ? { ownerWebContentsId: ownerId } : {}),
      ...(request.model ? { model: request.model } : {}),
    });
    this.retainedBackgroundOwners.delete(request.sessionId);
    this.recoveryContinuations.delete(request.sessionId);
    this.notifySessionStateSafely(request.sessionId, true, ownerId);
    if (session.runtimeSessionId) {
      this.persistBindingSafely(request.sessionId, {
        kind: request.kind,
        cwd: request.cwd,
        runtimeSessionId: session.runtimeSessionId,
        ...(request.model ? { model: request.model } : {}),
      });
    }
    dlog("external-runtime", "session.started", {
      kind: request.kind,
      sessionId: request.sessionId,
      projectTrusted,
      hostToolsEnabled: this.areHostToolsEnabled(),
      exposedToolCount: session.listTools().length,
      hasOwnerWindow: ownerId !== undefined,
    });
    // A completion may have arrived while the previous runtime was closing,
    // when there was no physical receiver. The queue belongs to the Session.
    if (this.deps.backgroundWork?.hasPending(request.sessionId)) {
      this.maybeWakeForBackgroundWork(request.sessionId);
    }
    return session;
  }

  async send(
    sessionId: string,
    input: DesktopExternalRuntimeTurnInput | string,
    callerWebContentsId?: number,
    expectedGoal?: { goalId: string; revision: number },
    hooks?: ExternalRuntimeSubmissionHooks,
  ): Promise<ExternalRuntimeTurnOutcome> {
    const turnInput = typeof input === "string" ? { text: input } : input;
    assertExternalSubmission(turnInput);
    return this.submit(sessionId, () => turnInput, callerWebContentsId, expectedGoal, hooks);
  }

  /**
   * Queue one turn whose input is resolved inside its serialized slot. A
   * resolver returning undefined skips the slot without touching the provider,
   * the recorder or the Goal (an unneeded or refused background wake).
   */
  private async submit(
    sessionId: string,
    resolveInput: () => DesktopExternalRuntimeTurnInput | undefined,
    callerWebContentsId?: number,
    expectedGoal?: { goalId: string; revision: number },
    hooks?: ExternalRuntimeSubmissionHooks,
    initialBackground?: () => BackgroundResultDelivery | undefined,
  ): Promise<ExternalRuntimeTurnOutcome> {
    this.workspaceMutations.assertAvailable(sessionId);
    assertOutputHistoryWriteAvailable(sessionId);
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    if (!entry) throw new Error(`no external runtime session for ${sessionId}`);
    let turnInput!: DesktopExternalRuntimeTurnInput;
    const acceptedGeneration = entry.lifecycle.interruptGeneration;
    let accountingRejected = false;
    const runTurnExclusive = async (): Promise<ExternalRuntimeTurnOutcome> => {
      assertOutputHistoryWriteAvailable(sessionId);
      if (this.sessions.get(sessionId) !== entry) {
        // Replaced in place under the same authority: an accepted turn is not dropped.
        await this.lifecycleTails.get(sessionId);
        const moved = !initialBackground && entry.lifecycle.carryOver === acceptedGeneration;
        if (moved && this.sessions.has(sessionId))
          return this.submit(sessionId, resolveInput, callerWebContentsId, expectedGoal, hooks);
        throw new Error(
          `external runtime session was replaced before its queued turn: ${sessionId}`,
        );
      }
      if (acceptedGeneration !== entry.lifecycle.interruptGeneration) {
        return { ok: false, reason: "aborted_streaming", streamed: true };
      }
      const resolved = resolveInput();
      if (!resolved) return { ok: true, reason: "completed", streamed: true };
      turnInput = resolved;
      if (expectedGoal) {
        const current = this.goals.read(sessionId);
        if (
          current?.paused ||
          current?.goalId !== expectedGoal.goalId ||
          current?.revision !== expectedGoal.revision
        ) {
          return { ok: true, reason: "completed", streamed: true };
        }
      }
      if (entry.recorder.outputFailed) return entry.recorder.finishIfMissing();
      // A failed physical start may still produce delayed notifications. It
      // cannot be reused by a previously queued logical submission; ensure()
      // must replace the failed process before another request is accepted.
      if (entry.lifecycle.faulted)
        return {
          ok: false,
          reason: "model_error",
          streamed: true,
          text: "External runtime failed; start a replacement before sending again.",
        };
      if (hooks) {
        await hooks.beforeInput();
        hooks.assertInputOwner?.();
        this.assertOwner(sessionId, callerWebContentsId);
        if (
          this.sessions.get(sessionId) !== entry ||
          !entry.lifecycle.active ||
          acceptedGeneration !== entry.lifecycle.interruptGeneration
        )
          throw new Error("External submission owner changed before input");
      }
      if (!this.authorityStillCurrent(entry.cwd, entry.authority)) {
        await this.stop(sessionId);
        throw new Error("External runtime authority changed; start a newly authorized runtime");
      }
      const inheritedGoal = this.goals.read(sessionId);
      if (
        !turnInput.disableGoal &&
        (turnInput.goal !== undefined || (inheritedGoal && !inheritedGoal.paused)) &&
        !entry.goalToolsAvailable
      ) {
        throw new Error("External goals require host tools and execution mode, not plan mode");
      }
      // Check the actual question inside the serialized submission slot. Another
      // window may have answered or replaced it since the click.
      if (
        turnInput.goalReplyKey !== undefined &&
        turnInput.goalReplyKey !==
          goalReplyKey(inheritedGoal, this.goals.pendingQuestion(sessionId))
      ) {
        throw new Error("This Goal question is no longer open.");
      }
      // Application conflicts are rejected before mutating any run buffers or Goal.
      entry.recorder.assertNewSubmission(turnInput);
      // Only a message somebody sent answers a wait_for_user question or resumes
      // a limit-paused Goal; injected continuations leave both as they are.
      if (!turnInput.injected) {
        this.goals.userReplied(sessionId);
        this.deps.userTurnStarted?.(sessionId);
      }
      const resumes = !turnInput.injected && entry.goalToolsAvailable;
      const initialGoalEvents: StreamEvent[] = [];
      const goalRun = this.withGoalOutput(
        sessionId,
        (event) => initialGoalEvents.push(event),
        () => this.goals.start(sessionId, turnInput.goal, turnInput.disableGoal, resumes),
      );
      let logicalRunId: string | undefined;
      const publishGoalOutput = (event: StreamEvent) => {
        if (
          !logicalRunId ||
          entry.recorder.outputRunId !== logicalRunId ||
          !entry.recorder.isCurrentOutputOwner
        )
          return;
        try {
          entry.flushOutput();
          this.emitSafely(sessionId, entry.recorder.recordControlOutput(event));
        } catch {
          entry.outputFailure();
        }
      };
      entry.lifecycle.goalRunActive = goalRun !== undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      const armDeadline = () => {
        if (!goalRun || !this.goals.isCurrent(goalRun)) return;
        deadlineTimer = setTimeout(
          () => {
            if (!this.goals.isCurrent(goalRun)) return;
            if (this.goals.remainingTime(goalRun) > 0) return armDeadline();
            this.withGoalOutput(sessionId, publishGoalOutput, () =>
              this.goals.pause(goalRun, "time_budget"),
            );
            void this.interruptGoalTurn(sessionId, goalRun).catch((error) => {
              entry.lifecycle.faulted = true;
              dlog("external-runtime", "goal.interrupt_failed", {
                sessionId,
                error: String(error),
              });
            });
          },
          Math.min(2_147_483_647, this.goals.remainingTime(goalRun)),
        );
        deadlineTimer.unref?.();
      };
      armDeadline();
      const {
        goal: _goal,
        disableGoal: _disableGoal,
        goalReplyKey: _goalReplyKey,
        modelTraceSource: _modelTraceSource,
        trigger: _trigger,
        ...providerInput
      } = turnInput;
      const withBackground = (text: string, background?: string) =>
        background ? `${text}\n\n<system-reminder>\n${background}\n</system-reminder>` : text;
      let nextInput: ExternalRuntimeTurnInput = goalRun
        ? {
            ...providerInput,
            text: `${providerInput.text}\n\n${this.goals.instruction(goalRun)}`,
          }
        : providerInput;
      let finalOutcome: ExternalRuntimeTurnOutcome | undefined;
      let providerRound = 0;
      const runProviderRounds = async (): Promise<ExternalRuntimeTurnOutcome> => {
        try {
          while (true) {
            entry.lifecycle.turnActive = true;
            let prepared = false;
            let trace: ReturnType<typeof startExternalRuntimeTrace>;
            let background = providerRound === 0 ? initialBackground?.() : undefined;
            try {
              const physicalTurn = Symbol("provider-turn");
              entry.providerTurn = physicalTurn;
              const toolProfile = entry.continuationConfiguration.toolProfile;
              entry.profileControl = toolProfile
                ? new ExternalRuntimeProfileControl(
                    toolProfile.maxToolCalls ?? 6,
                    () =>
                      this.sessions.get(sessionId) === entry &&
                      entry.lifecycle.active &&
                      entry.lifecycle.turnActive &&
                      entry.providerTurn === physicalTurn &&
                      acceptedGeneration === entry.lifecycle.interruptGeneration,
                    () =>
                      entry.session.interrupt().catch(async () => {
                        entry.lifecycle.faulted = true;
                        await entry.session.close();
                      }),
                  )
                : undefined;
              if (providerRound > 0) {
                background = this.backgroundContinuation(sessionId, false)?.claim();
                nextInput = {
                  ...nextInput,
                  text: withBackground(nextInput.text, background?.message),
                };
                if (
                  this.sessions.get(sessionId) !== entry ||
                  !entry.lifecycle.active ||
                  acceptedGeneration !== entry.lifecycle.interruptGeneration
                )
                  return entry.recorder.finishIfMissing();
              }
              const user = entry.recorder.beginTurn(
                goalRun && providerRound === 0 ? providerInput : nextInput,
                providerRound > 0,
                externalRunTrigger(turnInput, initialBackground !== undefined),
              );
              prepared = true;
              const runId = entry.recorder.outputRunId;
              entry.toolTurnAbort = new AbortController();
              if (providerRound === 0) {
                // A failed new lease must never finalize the preceding submission.
                entry.operations.current = undefined;
                if (!runId) throw new Error("External submission has no durable owner");
                entry.operations.current = new ExternalRuntimeOperationRun({
                  sessionId,
                  runId,
                  // Reminders reuse the latest real user intent, never another write slot.
                  // Only a Session with no real user message has an empty origin (reads only).
                  originClientMessageId: entry.recorder.operationIntentId ?? "",
                  sourceContext: createExternalRuntimeSourceContext({
                    sessionId,
                    cwd: entry.authority.mainRoot,
                    settingsScope: "full",
                  }),
                  isCurrent: () =>
                    this.sessions.get(sessionId) === entry &&
                    entry.lifecycle.active &&
                    acceptedGeneration === entry.lifecycle.interruptGeneration &&
                    entry.recorder.outputRunId === runId &&
                    entry.recorder.isCurrentOutputOwner,
                });
              }
              // Match the journal order. A Panel input already has cursor N;
              // publishing start N+1 first would invalidate shared coverage.
              if (announcesUserMessage(nextInput)) this.emitSafely(sessionId, user);
              if (providerRound === 0) {
                logicalRunId = runId;
                this.emitSafely(sessionId, entry.recorder.startEvent());
                for (const event of initialGoalEvents) publishGoalOutput(event);
                if (entry.recorder.outputFailed) return entry.recorder.finishIfMissing();
                // Ack observes durable acceptance, never provider completion. Observer
                // errors cannot relabel a committed journal as a storage failure.
                try {
                  hooks?.accepted();
                } catch {
                  /* disconnected caller */
                }
                // Acceptance observers can Stop or replace the runtime. Do not
                // consume queued results or undo that newer Stop in either case.
                if (this.sessions.get(sessionId) !== entry || !entry.lifecycle.active)
                  return entry.recorder.finishIfMissing();
                if (acceptedGeneration !== entry.lifecycle.interruptGeneration) {
                  this.abortRecordedRun(sessionId);
                  return entry.recorder.finishIfMissing();
                }
                // Real input and an explicitly validated Goal Resume restore
                // continuation; an arbitrary injected reminder does not.
                if (!turnInput.injected || expectedGoal) {
                  this.backgroundWakePaused.delete(sessionId);
                }
              }
              // Reserve after durable host acceptance, keeping real user text
              // intact. Commit the reservation only on provider acceptance.
              if (providerRound === 0 && !background && (goalRun || !turnInput.injected)) {
                background = this.backgroundContinuation(sessionId, false)?.claim();
                nextInput = {
                  ...nextInput,
                  text: withBackground(nextInput.text, background?.message),
                };
              }
              // Reserving notifies mailbox observers synchronously. Recheck the
              // original run before handing any input to a provider after that.
              if (this.sessions.get(sessionId) !== entry || !entry.lifecycle.active)
                return entry.recorder.finishIfMissing();
              if (acceptedGeneration !== entry.lifecycle.interruptGeneration) {
                this.abortRecordedRun(sessionId);
                return entry.recorder.finishIfMissing();
              }
              const onEvent = (event: StreamEvent) => {
                if (
                  this.sessions.get(sessionId) !== entry ||
                  !entry.lifecycle.active ||
                  entry.providerTurn !== physicalTurn ||
                  entry.recorder.outputRunId !== runId
                )
                  return;
                background?.observe(event);
                trace?.observe(event);
                if (goalRun) this.goals.observeTurnEvent(goalRun, event);
                entry.forwardEvent(event);
              };
              if (runId) {
                trace = startExternalRuntimeTrace({
                  sessionId,
                  runId,
                  workspacePath: entry.cwd,
                  kind: entry.kind,
                  model: entry.model,
                  input: nextInput,
                  developerInstructions: entry.developerInstructions,
                  initialContext: entry.initialContext,
                  source: turnInput.modelTraceSource,
                });
              }
              entry.modelTrace = trace;
              entry.recorder.beginUsageSubmission();
              const turn = await entry.session.send(nextInput, onEvent);
              if (turn.accepted) background?.accept();
              await turn.done;
            } catch (error) {
              if (error instanceof ExternalAccountingOwnershipError) accountingRejected = true;
              if (!prepared) return entry.outputFailure();
              if (!entry.lifecycle.active || this.sessions.get(sessionId) !== entry) {
                return entry.recorder.finishIfMissing();
              }
              const detail = error instanceof Error ? error.message : String(error);
              trace?.observe({ type: "error", error: detail });
              trace?.observe({ type: "turn_complete", reason: "model_error" });
              entry.forwardEvent({ type: "error", error: detail });
              entry.forwardEvent({ type: "turn_complete", reason: "model_error" });
            } finally {
              background?.finish();
              entry.flushOutput();
              trace?.finish(
                !entry.lifecycle.active ||
                  this.sessions.get(sessionId) !== entry ||
                  acceptedGeneration !== entry.lifecycle.interruptGeneration
                  ? "aborted_streaming"
                  : entry.recorder.outputFailed
                    ? "replay_incomplete"
                    : undefined,
              );
              if (entry.modelTrace === trace) entry.modelTrace = undefined;
            }
            if (!entry.lifecycle.active || this.sessions.get(sessionId) !== entry) {
              return entry.recorder.finishIfMissing();
            }
            if (entry.recorder.outputFailed) return entry.recorder.finishIfMissing();
            if (entry.session.runtimeSessionId) {
              this.persistBindingSafely(sessionId, {
                kind: entry.kind,
                cwd: entry.cwd,
                runtimeSessionId: entry.session.runtimeSessionId,
                ...(entry.model ? { model: entry.model } : {}),
              });
            }
            if (!entry.recorder.isTurnFinished) {
              entry.forwardEvent({
                type: "turn_complete",
                reason:
                  acceptedGeneration !== entry.lifecycle.interruptGeneration
                    ? "aborted_streaming"
                    : "completed",
              });
            }
            finalOutcome = entry.recorder.finishIfMissing();
            // The Goal parks only when the model asked to (or idled): on running
            // background work, else on its open question.
            const wait = this.goals.turnEndWait(goalRun, this.awaitsBackground(sessionId));
            if (
              !goalRun ||
              finalOutcome.reason !== "completed" ||
              acceptedGeneration !== entry.lifecycle.interruptGeneration ||
              !this.withGoalOutput(sessionId, publishGoalOutput, () =>
                this.goals.afterTurn(
                  goalRun,
                  entry.recorder.turnTokensUsed,
                  finalOutcome!.text ?? "",
                  wait === "background",
                  wait === "user",
                ),
              ) ||
              entry.recorder.outputFailed
            ) {
              return finalOutcome;
            }
            if (wait) {
              // A final reply can hand work to DriveAgent. Keep the Goal alive,
              // but release this submission until its completion notification
              // (or the user's reply) arrives; prompting again would poll the job.
              const parked = this.withGoalOutput(sessionId, publishGoalOutput, () =>
                wait === "user"
                  ? this.goals.waitForUserAnswer(goalRun)
                  : this.goals.waitForBackgroundWork(
                      goalRun,
                      this.deps.backgroundWork?.listRunning?.(sessionId),
                    ),
              );
              if (parked && wait === "background") {
                finalOutcome = { ...finalOutcome, completionKind: "background_wait" };
              } else if (!parked && this.goals.isCurrent(goalRun)) {
                const error = `Could not persist the Goal ${wait === "user" ? "wait for the user's reply; send a message to continue" : "background wait; retry the submission"}.`;
                publishGoalOutput({ type: "error", error });
                finalOutcome = { ...finalOutcome, ok: false, reason: "model_error", text: error };
              }
              return finalOutcome;
            }
            providerRound++;
            nextInput = {
              text: this.goals.continuation(
                goalRun,
                this.deps.backgroundWork?.listRunning?.(sessionId),
              ),
              displayText: "继续处理尚未完成的目标。",
              injected: true,
            };
          }
        } finally {
          if (deadlineTimer) clearTimeout(deadlineTimer);
          if (goalRun) {
            this.withGoalOutput(sessionId, publishGoalOutput, () => this.goals.end(goalRun));
            if (entry.lifecycle.active && finalOutcome && !entry.recorder.outputFailed) {
              try {
                // A limit pause interrupts the provider: the run stopped on its limit,
                // and a reply it was writing is no final answer.
                const limited =
                  goalRun.limited && acceptedGeneration === entry.lifecycle.interruptGeneration;
                const cutOff = limited && finalOutcome.reason === "aborted_streaming";
                const terminal = entry.recorder.completeRun(
                  entry.finalizeOperations(cutOff ? "completed" : finalOutcome.reason),
                  finalOutcome.completionKind ??
                    (goalRun.settled ? "goal_control_stop" : limited ? "limit_stop" : undefined),
                  cutOff,
                );
                if (terminal) this.emitSafely(sessionId, terminal);
              } catch {
                entry.outputFailure();
              }
            }
          }
          entry.lifecycle.goalRunActive = false;
          entry.lifecycle.turnActive = false;
          entry.toolTurnAbort?.abort("External submission ended");
          entry.providerTurn = undefined;
        }
      };
      const outcome = await runProviderRounds();
      return entry.recorder.outputFailed || entry.recorder.isTurnFinished
        ? entry.recorder.finishIfMissing()
        : outcome;
    };
    // Native queue depth counts user messages only; a wake may resolve to an empty slot.
    const queued = initialBackground ? undefined : { generation: acceptedGeneration };
    const runTurn = async (): Promise<ExternalRuntimeTurnOutcome> => {
      if (queued) entry.queuedTurns.delete(queued);
      this.deps.memory?.cancel(sessionId);
      const outcome = await runTurnExclusive();
      if (
        this.deps.memory &&
        !entry.continuationConfiguration.toolProfile?.disableMemory &&
        outcome.reason === "completed" &&
        !entry.recorder.outputFailed &&
        this.sessions.get(sessionId) === entry &&
        entry.lifecycle.active &&
        entry.authority.projectTrusted
      ) {
        try {
          const snapshot = entry.recorder.memorySnapshot();
          const source = createExternalRuntimeSourceContext({
            sessionId,
            cwd: entry.authority.mainRoot,
            settingsScope: "full",
          });
          if (snapshot)
            this.deps.memory?.schedule({
              ...snapshot,
              kind: entry.kind,
              model: entry.session.resolvedModel ?? entry.model,
              assertCurrent: () => {
                snapshot.assertCurrent();
                if (
                  this.sessions.get(sessionId) !== entry ||
                  !entry.lifecycle.active ||
                  !this.authorityStillCurrent(entry.cwd, entry.authority) ||
                  !source.isSourceProfileCurrent()
                )
                  throw new Error("External memory source was replaced or revoked");
              },
            });
        } catch (error) {
          dlog("external-runtime", "memory.snapshot_failed", { sessionId, error: String(error) });
        }
      }
      // The renderer drops its start binding on a provider error and expects the
      // next start to replace the runtime. Record that here so ensure() cannot
      // hand the broken provider back as "already compatible".
      if (
        outcome.reason === "model_error" &&
        !accountingRejected &&
        this.sessions.get(sessionId) === entry
      ) {
        entry.lifecycle.faulted = true;
      }
      return outcome;
    };
    if (queued) entry.queuedTurns.add(queued);
    entry.pendingSubmissions++;
    const outcome = entry.turnTail.then(runTurn, runTurn);
    const afterSubmission = () => {
      entry.pendingSubmissions--;
      // A preserved old runtime can still own a claim while its replacement is
      // starting. Once that submission settles, its accepted/returned claim no
      // longer blocks the current owner from delivering newer queued results.
      if (this.deps.backgroundWork?.hasPending(sessionId))
        this.maybeWakeForBackgroundWork(sessionId);
    };
    entry.turnTail = outcome.then(afterSubmission, afterSubmission);
    return outcome;
  }

  captureActiveRun(sessionId: string, callerWebContentsId: number) {
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    return entry?.lifecycle.active && entry.recorder.hasOpenRun && entry.recorder.outputRunId
      ? { session: entry.session, runId: entry.recorder.outputRunId }
      : undefined;
  }

  /** Trusted Main probe for Mimi notices (`pet/pet-notice-external-sessions.ts`). */
  noticeProbe(sessionId: string): { queuedAtTerminal: number } | undefined {
    const entry = this.sessions.get(sessionId);
    return entry?.lifecycle.active ? { queuedAtTerminal: entry.queuedAtTerminal } : undefined;
  }

  /** Queued turns an interrupt has not already cancelled. */
  private queuedTurns(entry: {
    queuedTurns: Set<{ generation: number }>;
    lifecycle: { interruptGeneration: number };
  }): number {
    let count = 0;
    for (const { generation } of entry.queuedTurns)
      if (generation === entry.lifecycle.interruptGeneration) count += 1;
    return count;
  }

  /** Trusted Main probe: the Session has an open provider run (including Goal turns). */
  isRunActive(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    return Boolean(entry?.lifecycle.active && entry.recorder.hasOpenRun);
  }

  answerRunningGoal(
    sessionId: string,
    key: string,
    answer: string,
    ownerId: number,
    clientMessageId?: string,
  ): boolean {
    this.assertOwner(sessionId, ownerId);
    this.workspaceMutations.assertAvailable(sessionId);
    assertOutputHistoryWriteAvailable(sessionId);
    const entry = this.sessions.get(sessionId);
    const run = this.goals.running(sessionId);
    if (!entry || !run || !entry.recorder.hasOpenRun || this.goals.isWaitingForUser(sessionId))
      return false;
    if (
      !entry.lifecycle.active ||
      entry.lifecycle.faulted ||
      !entry.goalToolsAvailable ||
      entry.recorder.outputFailed ||
      !this.authorityStillCurrent(entry.cwd, entry.authority)
    )
      throw new Error("The runtime no longer owns this Goal.");
    if (!this.goals.pendingQuestion(sessionId)) {
      const previous = this.goals.lastUserReply(sessionId);
      if (previous?.answer === answer && goalReplyKey(run.goal, previous.question) === key)
        return true;
    }
    entry.recorder.assertNewSubmission({ text: answer, clientMessageId });
    this.withGoalOutput(
      sessionId,
      (event) => this.emitSafely(sessionId, entry.recorder.recordControlOutput(event)),
      () => this.goals.answerOpenQuestion(run, key, answer),
    );
    this.emitSafely(sessionId, entry.recorder.recordGoalReply(answer, clientMessageId));
    // Codex can accept the reply in its running turn. Other providers can
    // read it through the Goal tools or receive it in the next continuation.
    const reply = run.unreadUserReply;
    if (entry.session.steer && reply) {
      void entry.session
        .steer("The user answered your Goal question: " + JSON.stringify(reply))
        .then(
          () => {
            if (run.unreadUserReply === reply) run.unreadUserReply = undefined;
          },
          () => {
            /* The committed answer remains available through the Goal. */
          },
        );
    }
    return true;
  }

  /** Let queued user input in after the current provider turn; see `yieldAfterTurn`. */
  yieldGoal(sessionId: string, callerWebContentsId?: number): boolean {
    this.assertOwner(sessionId, callerWebContentsId);
    void this.releaseIdle(sessionId, true).catch(() => false);
    return this.goals.yieldAfterTurn(sessionId);
  }

  /** End a provider that finished its reply and only lingers; see `releaseIdle` on the session. */
  async releaseIdle(sessionId: string, sticky = false): Promise<boolean> {
    return (await this.sessions.get(sessionId)?.session.releaseIdle?.(sticky)) ?? false;
  }

  /**
   * Stop the running provider turn. `keepGoal` is the interrupt-and-send path:
   * the user is redirecting the Goal, not stopping it, so it stays active and
   * the message that follows starts its next run. A plain Stop pauses it.
   */
  async interrupt(
    sessionId: string,
    callerWebContentsId?: number,
    expected?: { session: ExternalRuntimeSession; runId: string },
    options: { keepGoal?: boolean } = {},
  ): Promise<void> {
    this.assertOwner(sessionId, callerWebContentsId);
    const entry = this.sessions.get(sessionId);
    if (
      expected &&
      (entry?.session !== expected.session ||
        entry.recorder.outputRunId !== expected.runId ||
        !entry.recorder.hasOpenRun)
    )
      throw new Error("External run changed before cancellation");
    // A plain Stop pauses Host-held follow-ups before the provider is interrupted;
    // interrupt-and-send is the user's own next turn, not a stop, but the run it
    // cuts short must still stop driving the computer.
    this.deps.userTurnInterrupted?.(sessionId);
    (options.keepGoal ? notifyRunInterrupted : notifyRunStopRequested)(sessionId);
    this.deps.memory?.cancel(sessionId);
    if (entry) {
      try {
        entry.finalizeOperations("aborted_streaming");
      } catch {
        entry.outputFailure();
      }
      entry.toolTurnAbort?.abort("External submission interrupted");
      entry.lifecycle.interruptGeneration++;
    }
    const run = this.goals.running(sessionId);
    // Interrupt-and-send (keepGoal) redirects the Goal instead of stopping it.
    if (!options.keepGoal) {
      if (entry || this.retainedBackgroundOwners.has(sessionId)) {
        this.backgroundWakePaused.add(sessionId);
      }
      if (run && this.goals.isCurrent(run)) {
        this.goals.pause(run, "user_stop", true);
      } else {
        // A background wait has released its live run. Stop must still pause
        // the persisted Goal, or the next completion would silently wake it.
        const goal = this.goals.read(sessionId);
        if (goal && !goal.paused) {
          this.goals.update(sessionId, {
            paused: true,
            expectedGoalId: goal.goalId!,
            expectedRevision: goal.revision!,
          });
        }
      }
    }
    this.goals.stop(sessionId);
    // A CLI result can settle its provider turn before process exit resolves
    // done. User Stop still aborts the open logical Goal in that narrow gap.
    if (
      entry?.lifecycle.goalRunActive &&
      entry.recorder.isTurnFinished &&
      entry.recorder.hasOpenRun
    ) {
      try {
        const terminal = entry.recorder.completeRun("aborted_streaming");
        if (terminal) this.emitSafely(sessionId, terminal);
      } catch {
        entry.outputFailure();
      }
    }
    await this.interruptGoalTurn(sessionId, run);
  }

  private async interruptGoalTurn(
    sessionId: string,
    run = this.goals.running(sessionId),
  ): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry || (run && this.goals.running(sessionId) !== run)) return;
    try {
      entry.finalizeOperations("aborted_streaming");
      entry.toolTurnAbort?.abort("External submission interrupted");
      this.deps.cancelApprovals?.(sessionId);
      await entry.session.interrupt();
    } catch (error) {
      // A stopped-but-unreachable provider must be rebuilt on Resume, never
      // reused with a new Goal turn queued behind its stranded turnTail.
      if (this.sessions.get(sessionId) === entry) entry.lifecycle.faulted = true;
      throw error;
    }
  }

  /** Close one session. Safe when there is none. */
  assertOutputRecoveryIdle(
    sessionId: string,
    callerWebContentsId?: number,
    inLifecycle = false,
  ): void {
    this.assertOwner(sessionId, callerWebContentsId);
    if (
      this.isSessionRunning(sessionId) ||
      (!inLifecycle && this.lifecycleTails.has(sessionId)) ||
      this.backgroundWakeups.has(sessionId) ||
      this.deps.backgroundWork?.hasPending(sessionId) ||
      this.deps.backgroundWork?.hasRunning(sessionId)
    )
      throw new Error("Session still has active work");
  }

  private recoverySessionIdentity(sessionId: string): string {
    const state = new SessionManager().readSessionState(sessionId);
    const directory = lstatSync(join(sessionsRoot(), sessionId));
    if (!state || directory.isSymbolicLink() || !directory.isDirectory())
      throw new Error("Session changed");
    return JSON.stringify([
      directory.dev,
      directory.ino,
      state.startedAt,
      state.cwd,
      state.project,
    ]);
  }

  /** Close only an idle CLI; preserve its provider resume key and actual Host owner. */
  async quiesceForOutputRecovery(sessionId: string, callerWebContentsId?: number): Promise<void> {
    return this.enqueueLifecycle(sessionId, async () => {
      this.assertOutputRecoveryIdle(sessionId, callerWebContentsId, true);
      const entry = this.sessions.get(sessionId);
      if (!entry) return;
      this.recoveryContinuations.set(sessionId, {
        identity: this.recoverySessionIdentity(sessionId),
        configuration: entry.continuationConfiguration,
      });
      entry.lifecycle.active = false;
      entry.lifecycle.interruptGeneration++;
      this.sessions.delete(sessionId);
      this.retainedBackgroundOwners.set(sessionId, {
        ownerWebContentsId: entry.ownerWebContentsId,
        cwd: entry.cwd,
        authority: entry.authority,
      });
      this.deps.memory?.cancel(sessionId);
      this.goals.stop(sessionId);
      await entry.session.close();
      this.notifySessionStateSafely(sessionId, false, entry.ownerWebContentsId);
      this.assertOutputRecoveryIdle(sessionId, callerWebContentsId, true);
    });
  }

  async stop(sessionId: string, callerWebContentsId?: number): Promise<void> {
    await this.enqueueLifecycle(sessionId, () => {
      // Ownership must be checked after earlier lifecycle work has settled. A
      // renderer can enqueue stop() while start() is awaiting provider startup,
      // before the new entry is visible in `sessions`; checking only at call
      // time would let that queued request close another window's fresh runtime.
      this.assertOwner(sessionId, callerWebContentsId);
      return this.stopExclusive(sessionId);
    });
  }

  /** Fence workspace persistence against provider starts and retire the old cwd before it changes. */
  async withWorkspaceMutation<T>(
    sessionId: string,
    operation: (beforePersist?: () => Promise<void>) => Promise<T>,
    callerWebContentsId?: number,
  ): Promise<T> {
    return this.workspaceMutations.mutate(sessionId, () =>
      this.enqueueLifecycle(sessionId, async () => {
        this.assertOwner(sessionId, callerWebContentsId);
        const entry = this.sessions.get(sessionId);
        if (!entry && !this.retainedBackgroundOwners.has(sessionId)) return operation();
        const assertIdle = () => {
          const current = this.sessions.get(sessionId);
          if (
            this.isSessionRunning(sessionId) ||
            this.isRunActive(sessionId) ||
            (current && current.pendingSubmissions > 0) ||
            this.backgroundWakeups.has(sessionId) ||
            this.deps.backgroundWork?.hasPending(sessionId) ||
            this.deps.backgroundWork?.hasRunning(sessionId)
          ) {
            throw new Error("请先停止当前任务并处理排队或后台工作，再切换工作区。");
          }
        };
        assertIdle();
        return operation(async () => {
          this.assertOwner(sessionId, callerWebContentsId);
          assertIdle();
          // The provider and tool closures capture cwd/authority at startup. Keep
          // the old resume binding unchanged: a new cwd must not resume that grant.
          await this.stopExclusive(sessionId);
        });
      }),
    );
  }

  /** Persisted project-trust revocation, including starts still in preflight. */
  async revokeProjectTrust(cwd: string): Promise<void> {
    const cwdKey = canonicalKey(cwd);
    this.workspaceRevocationEpochs.set(
      cwdKey,
      (this.workspaceRevocationEpochs.get(cwdKey) ?? 0) + 1,
    );
    const ids = [
      ...new Map<string, { authority: ExternalRuntimeAuthority }>([
        ...this.retainedBackgroundOwners,
        ...this.sessions,
      ]),
    ]
      .filter(
        ([, entry]) => entry.authority.cwdKey === cwdKey || entry.authority.mainRootKey === cwdKey,
      )
      .map(([sessionId]) => sessionId);
    const failures: unknown[] = [];
    const interrupts: Promise<void>[] = [];
    for (const sessionId of ids) {
      this.deps.memory?.cancel(sessionId);
      const entry = this.sessions.get(sessionId);
      entry?.toolTurnAbort?.abort("Project trust revoked");
      if (entry) {
        entry.lifecycle.interruptGeneration++;
        try {
          entry.finalizeOperations("aborted_streaming");
        } catch {
          entry.outputFailure();
        }
        this.abortRecordedRun(sessionId);
        // Refuse new Host calls, provider output and approvals before the
        // serialized close can run behind a slow replacement preflight.
        entry.lifecycle.active = false;
        try {
          this.deps.cancelApprovals?.(sessionId);
        } catch (error) {
          failures.push(error);
        }
        try {
          interrupts.push(entry.session.interrupt());
        } catch (error) {
          failures.push(error);
        }
      }
      this.goals.stop(sessionId);
      // Cancel the external CLI immediately, even if stop() is queued behind a
      // slow preflight. The epoch fence prevents that start from recreating it.
      try {
        this.deps.backgroundWork?.dropSession(sessionId);
      } catch (error) {
        failures.push(error);
      }
    }
    const stopped = await Promise.allSettled([
      ...interrupts,
      ...ids.map((sessionId) => this.stop(sessionId)),
    ]);
    failures.push(
      ...stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
    );
    if (failures.length)
      throw new AggregateError(failures, "Could not fully revoke external runtime trust");
  }

  /** Close the output boundary before interrupt/close can flush late events. */
  private abortRecordedRun(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.flushOutput();
    if (
      entry.lifecycle.turnActive ||
      (entry.lifecycle.goalRunActive && entry.recorder.hasOpenRun)
    ) {
      const terminalEvent = {
        type: "turn_complete" as const,
        reason: "aborted_streaming" as const,
      };
      try {
        const terminal =
          entry.recorder.onEvent(terminalEvent) ?? entry.recorder.completeRun(terminalEvent.reason);
        if (terminal) this.emitSafely(sessionId, terminal);
      } catch {
        entry.outputFailure();
      }
      entry.lifecycle.turnActive = false;
    }
  }

  private async stopExclusive(sessionId: string, preserveBackgroundWork = false): Promise<void> {
    this.deps.memory?.cancel(sessionId);
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      // A failed replacement can leave background work without a live provider.
      // Explicit close must still cancel that work and release its owner fence.
      if (!preserveBackgroundWork && this.retainedBackgroundOwners.has(sessionId)) {
        const cleanupError = this.releaseHostSession(sessionId);
        if (cleanupError) throw cleanupError;
      }
      return;
    }
    try {
      entry.finalizeOperations("aborted_streaming");
    } catch {
      entry.outputFailure();
    }
    entry.toolTurnAbort?.abort("External submission stopped");
    entry.lifecycle.interruptGeneration++;
    this.goals.stop(sessionId);
    // Otherwise app shutdown/deletion can restore a phantom busy turn.
    this.abortRecordedRun(sessionId);
    // Invalidate callbacks before awaiting close(): close may itself trigger a
    // final provider event, and a restart can claim the same business id as soon
    // as this method returns.
    entry.lifecycle.active = false;
    if (preserveBackgroundWork) {
      this.retainedBackgroundOwners.set(sessionId, {
        ownerWebContentsId: entry.ownerWebContentsId,
        cwd: entry.cwd,
        authority: entry.authority,
      });
    }
    this.sessions.delete(sessionId);
    this.notifySessionStateSafely(sessionId, false, entry.ownerWebContentsId);
    let closeError: unknown;
    try {
      await entry.session.close();
    } catch (error) {
      closeError = error;
    }
    // A close failure must not skip host cleanup, and a registry cleanup failure
    // must not skip approval cancellation.
    const cleanupError = this.releaseHostSession(sessionId, preserveBackgroundWork);
    if (closeError) throw closeError;
    if (cleanupError) throw cleanupError;
    dlog("external-runtime", "session.stopped", { sessionId });
  }

  /**
   * Close every session. Must run on app quit: each session holds a child process
   * and a listening port, and neither dies with the parent on Windows.
   */
  async stopAll(): Promise<void> {
    const ids = [
      ...new Set([
        ...this.sessions.keys(),
        ...this.lifecycleTails.keys(),
        ...this.retainedBackgroundOwners.keys(),
      ]),
    ];
    const results = await Promise.allSettled(ids.map((id) => this.stop(id)));
    await this.deps.memory?.dispose();
    this.backgroundWorkUnsubscribe?.();
    this.backgroundWorkUnsubscribe = undefined;
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) throw new AggregateError(failures, "failed to stop external runtimes");
  }

  /** Reap every runtime whose renderer disappeared (notably on macOS, where the app stays alive). */
  async stopOwnedBy(ownerWebContentsId: number): Promise<void> {
    const ids = [
      ...new Map<string, { ownerWebContentsId?: number }>([
        ...this.retainedBackgroundOwners,
        ...this.sessions,
      ]),
    ]
      .filter(([, entry]) => entry.ownerWebContentsId === ownerWebContentsId)
      .map(([sessionId]) => sessionId);
    await Promise.allSettled(ids.map((sessionId) => this.stop(sessionId)));
  }
}
