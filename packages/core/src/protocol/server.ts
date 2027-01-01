import { validTurnSelection } from "../session/context-fork.js";
import { randomUUID } from "node:crypto";
import { needsInputAdmission } from "../session/run-input-admission.js";
import { builtinQueryHandlers } from "./queries/index.js";
import { ScopedInputs } from "./scoped-input.js";
import { trackRunStart, cancelRunStarts, hasPendingRunStarts } from "./run-start-claims.js";
/**
 * AgentServer — wraps ChatSessionManager and exposes it over the protocol.
 *
 * Responsibilities:
 *   - Handles RPC requests from the client (run, approve, cancel, configure, query)
 *   - Forwards StreamEvents to the client as notifications with sessionId envelope
 *   - Manages per-session approval flow
 *   - Dispatches agent/run through ChatSessionManager so multiple sessions
 *     run concurrently without cross-talk
 *
 * Backward compat: an optional `engine` can be supplied for global operations
 * (model list, config reads/writes, tool registry queries, etc.) that don't
 * yet have a natural "which session" answer. When not supplied the server
 * falls back to borrowing any live session's engine for those reads.
 */

import {
  createProtocolDispatcher,
  runInputError,
  type ProtocolRequestHandler,
} from "./dispatch.js";
import type { Transport } from "./transport.js";
import { GoalControlAdmissions, type ClaimGoalControl } from "./goal-control-admission.js";
import {
  handleCancelRequest,
  handleSteerRequest,
  handleQueueFollowUpRequest,
  handleQueuedInputRequest,
  runAcceptance,
  runOptions,
} from "./server-run-controls.js";
import { deliverAsyncUserAnswer } from "./async-user-answer.js";
import { approvalNotPending, approvalRouteMismatch } from "./approval-replies.js";
import {
  isCutOffGoalVersion,
  isGoalLeftIdle,
  queueGoalResumeTurn as queueGoalResume,
  releaseStoredGoal,
} from "./goal-resume-turn.js";
import { goalExtendOutcome, goalGetPayload } from "./goal-rpc.js";
import {
  type RpcRequest,
  type RunParams,
  type RunResult,
  type ApproveParams,
  type ConfigureParams,
  type QueryParams,
  type InjectParams,
  type UnsteerParams,
  type GoalUpdateParams,
  type PluginCommandsListParams,
  type PluginCommandExpandParams,
  type PendingApprovalMetadata,
  USER_DECISION_TIMEOUT_MS,
  Methods,
  ErrorCodes,
  createResponse,
  createErrorResponse,
  isNotification,
  isRequest,
  isResponse,
} from "./types.js";
import type { Engine, EngineConfig } from "../engine/engine.js";
import { diskDefaultsFrom } from "../engine/engine.js";
import { ISOLATED_TASK_BEHAVIOR_MODE } from "../engine/run-types.js";
import type { ValidatedSettings } from "../settings/schema.js";
import { SettingsManager } from "../settings/manager.js";
import { SessionOutputPublisher, publishProtocolNotification } from "./server-output.js";
import { invalidateSkillCache } from "../skills/scanner.js";
import type { ApprovalRequest, ApprovalResult, PermissionMode, StreamEvent } from "../types.js";
import type {
  RouteSessionMessageInput,
  SessionMessageReceipt,
} from "../session/session-message.js";
import { trackSessionMessage } from "./session-message-result.js";
import { resolveSessionMessageWorkspace } from "./session-message-workspace.js";
import {
  assertNativePluginSessionStorage,
  createNativePluginWakeOptions,
  publishRoutedSessionMessage,
  recordNativePluginSessionMessage,
} from "./native-plugin-session-message.js";
import { validateWorkspaceContext, workspacePrimaryRoot } from "../workspace/workspace-context.js";
import { canonicalKey } from "../workspace/canonical-key.js";
import {
  type ApprovalRequestOptions,
  type ApprovalRouteTarget,
  type ApprovalRouter,
  getApprovalRouter,
  getInteractiveApprovalBackend,
  InteractiveApprovalBackend,
  withdrawnApproval,
} from "../tool-system/permission.js";
import {
  agentNotificationBus,
  notificationQueue,
  notificationEnvelopeToLegacyStreamEvent,
  type NotificationQueue,
  type NotificationQueuePersistence,
} from "../tool-system/builtin/agent-notifications.js";
import { clearSessionPathApprovals, openSessionPathApprovals } from "../tool-system/path-policy.js";
import { backgroundShellManager } from "../runtime/background-shell.js";
import { backgroundJobRegistry } from "../tool-system/builtin/background-jobs.js";
import { reattachBrowserWork } from "../tool-system/builtin/browser-takeover.js";
import {
  closeIdleOutputHistorySession,
  validCloseSessionRequest,
} from "./output-history-quiescence.js";
import { logger } from "../logging/logger.js";
import { nanoid } from "nanoid";
import { clientQuestionOptions, UserDecisionLifecycle } from "./user-decision-lifecycle.js";
import { DecisionJournal, decisionItem, decisionSurface } from "./decision-journal.js";
import {
  ModelSelectionError,
  withRunTrigger,
  type ChatSession,
  type TurnOpts,
} from "./chat-session.js";
import type { ChatSessionManager, EngineConfigSlice } from "./chat-session-manager.js";
import { nativeProfileModel } from "../engine/configured-text-model.js";
import {
  admittedTurnOpts,
  backgroundRunAdmission,
  continuedTurnOpts,
  heldRunPermission,
  lastRunPermission,
  wakeSessionForBackgroundResults,
} from "./background-result-wakeup.js";
import { BackgroundParkHost } from "./background-park.js";
import {
  assertSafeSessionId,
  isQuickChatSessionId,
  SessionManager,
} from "../session/session-manager.js";
import type {
  ExtensionQueryHandler,
  ProtocolObserver,
  ProtocolObserverHost,
} from "../tool-system/capability-module.js";
import { compileComposition } from "../composition/compiler.js";
import { attachProtocolContributions } from "../composition/protocol-attach.js";
import { LifetimeScope } from "../composition/lifetime.js";
import type { ResolvedComposition } from "../composition/types.js";
import { computeEffectiveDisabledLists } from "../capability-control/disabled-lists.js";
import { readInstalledPlugins } from "../plugins/installedPlugins.js";
import { SessionWorkspaceRpcHandlers } from "./session-workspace-rpc.js";
import {
  hostActionLoopback,
  workspaceActionLoopback,
  type HostLoopbackRequest,
} from "./host-action.js";
import {
  asInternalCancellation,
  credentialLoopbackResult,
  hostLoopbackFailure,
  hostLoopbackResult,
  internalCancellation,
  panelDiscoveryResult,
  panelInvokeResult,
  panelOpenResult,
  parseHostLoopbackDecision,
  settleObjectHostReply,
  type HostLoopbackFailure,
} from "./host-loopback-result.js";
import {
  ChildHostScope,
  PARENT_SESSION_CLOSED,
  type ChildHostFailure,
} from "./child-host-scope.js";
import { browserActionBridge, type BrowserActionRequest } from "./browser-action.js";
import { CLIENT_TOOLS_CLOSED, type ClientToolGrant } from "./client-tool-contract.js";
import { ServerClientTools, type PreparedClientTools } from "./client-tools-server.js";
import {
  describePluginCommands,
  expandPluginCommandBody,
  scanPluginCommands,
  MAX_PLUGIN_COMMAND_ARGUMENT_CHARS,
} from "../plugins/pluginCommandsLoader.js";

export type { HostLoopbackFailure } from "./host-loopback-result.js";

class ArchivedSessionError extends Error {}

function safeApprovalToolName(toolName: string): string {
  const firstLine = toolName.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (/(?:sk|api|token|secret)[-_][a-z0-9_-]{6,}/i.test(firstLine)) return "工具";
  return (
    firstLine
      .replace(/[^\p{L}\p{N}_.:@/-]+/gu, " ")
      .trim()
      .slice(0, 40) || "工具"
  );
}

export interface AgentServerOptions {
  claimGoalControl?: ClaimGoalControl;
  /** Enables client-declared tools on this transport and only the granted sessions. */
  clientToolGrant?: ClientToolGrant;
  /**
   * Multi-session manager. Required for the new multi-session protocol.
   * When present, agent/run dispatches through the manager.
   */
  chatManager?: ChatSessionManager;
  /**
   * Legacy single-engine mode. When chatManager is not supplied the server
   * falls back to the old single-engine behaviour (backwards compat for
   * createInProcessClient and agent-server-stdio until T11).
   */
  engine?: Engine;
  transport: Transport;
  /**
   * Reads fresh settings from disk for config hot-reload (layer 2). MUST be
   * the SAME closure the engineFactory uses for new sessions (e.g.
   * agent-server-stdio's `freshSettings`) so a reloaded running session and a
   * newly-created session converge on identical disk config — no divergence.
   * When absent, `configure({ reloadSettings })` returns an explicit error.
   */
  settingsReader?: (cwd?: string, projectTrusted?: boolean) => ValidatedSettings;
  /**
   * Called whenever the host asks for a settings reload, for one session or
   * for all of them, before any session is patched. Installed-capability state
   * (plugin approvals, disables) changes through the same signal, so its
   * owner re-reads it here.
   */
  onSettingsReload?: () => void;
  /**
   * Disk-only active-goal reader, used by agent/goalGet when the session is NOT
   * live in chatManager. In worker (chatManager) mode there is no legacyEngine
   * to fall back to, and a reopened-after-restart session isn't a live
   * ChatSession yet (one is only created on agent/run), so chatManager.get()
   * misses — without this the handler returned goal:null even though state.json
   * still held the goal, and the UI's goal block never re-surfaced ("goal 还在
   * 但页面不显示"). Wire it to SessionManager.readActiveGoal. Optional: legacy
   * mode already reads disk via the engine, and tests that don't exercise the
   * reopened-session path can omit it.
   */
  readActiveGoalFromDisk?: (
    sessionId: string,
  ) => import("../goal/lifecycle.js").GoalConfig | undefined;
  /** Disk controls for a persisted goal whose ChatSession is not live. */
  updateActiveGoalOnDisk?: (
    sessionId: string,
    patch: {
      objective?: string;
      paused?: boolean;
      pauseReason?: import("../goal/lifecycle.js").GoalPauseReason;
      expectedGoalId?: string;
      expectedRevision?: number;
    },
  ) => import("../goal/lifecycle.js").GoalConfig | undefined;
  clearActiveGoalOnDisk?: (
    sessionId: string,
    expected?: { goalId?: string; revision?: number },
  ) => boolean;
  /**
   * Enable the desktop workspace bridge channel. Off by default so generic
   * protocol hosts do not emit hidden workspace approval requests they cannot
   * service.
   */
  workspaceBridge?: boolean;
  /** The parent Host can admit native background wakeups over the private loopback. */
  backgroundRunAdmission?: boolean;
  /** Private worker receipt for a new team member created without a client input.
   * The proof must never travel on a client stream. */
  onTeamSessionCreated?(creation: {
    model?: string;
    effort?: string;
    sessionId: string;
    teamId: string;
    projectId: string;
    rootId: string;
    cwd: string;
    proofId: string;
    createdAt: number;
  }): void;
  /** Enable model-driven panel discovery/focus for interactive Desktop sessions. */
  panelBridge?: boolean;
  /** Stable transport connection identity. Supplying it enables strict
   * connection+session+generation+requestId approval response matching. */
  connectionId?: string;
  /**
   * Resolve the user identity this connection acts as (identity dimension
   * foundations, Task 2). Absent → today's behavior byte-for-byte: every
   * request routes through the single host-supplied chatManager. Present →
   * the server resolves the identity per request and routes getOrCreate/get
   * (and session lists/streams) through a lazily-created per-identity
   * manager (`chatManager.forIdentity(id)`), whose sessions persist under
   * `<dataRoot>/identities/<id>/sessions`. Returning the base manager's own
   * identity ("local" unless the host injected one) selects the base manager
   * unchanged. The returned identity is validated as a safe path segment;
   * an invalid identity fails the request (fail closed).
   */
  resolveIdentity?: (ctx: { connectionId: string }) => string;
  /** Trusted local host only: permit cross-Session usage summaries. Default false. */
  allowUsageAggregation?: boolean;
  /**
   * Sessions dir for the server's lazy disk reader (background-wakeup
   * rehydrate). Defaults to the standard sessions root; a host that relocates
   * its data root (CODE_SHELL_DATA_ROOT worker) points this at
   * `<dataRoot>/sessions` so cold wakeups read the same store its engines
   * write.
   */
  sessionDiskRoot?: string;
  /** Durable per-session result mailbox. Omitted keeps the in-memory behavior. */
  notificationPersistence?: NotificationQueuePersistence;
  /** Test/host seam; production uses the process singleton. */
  notificationMailbox?: NotificationQueue;
  /**
   * Whether this server instance owns durable result restoration and idle
   * wakeups. Defaults to true. Multi-connection hosts set one process-lifetime
   * owner and leave connection servers as observation-only forwarders.
   */
  ownsBackgroundWakeups?: boolean;
  /** Shared owner router; injectable for hosts/tests, process singleton by default. */
  approvalRouter?: ApprovalRouter;
  /**
   * Compiled composition from the host root. The server consumes its
   * protocol surface: observers, run-param validators, queries, hidden
   * session kinds. Omitted → core-only (no protocol contributions).
   */
  composition?: ResolvedComposition;
}

export class AgentServer {
  /** Host-supplied manager; requests route through the `chatManager` getter. */
  private readonly baseChatManager: ChatSessionManager | null;
  /** Identity resolution hook; null → single-manager behavior (today's path). */
  private readonly resolveIdentity: ((ctx: { connectionId: string }) => string) | null;
  /** Lazily-derived managers keyed by identity (non-base identities only). */
  private readonly identityManagers = new Map<string, ChatSessionManager>();
  private readonly legacyEngine: Engine | null;
  private globalQueryEngine: Engine | null = null;
  private transport: Transport;
  /** Fresh-disk settings reader for config hot-reload; null when not wired. */
  private readonly settingsReader: NonNullable<AgentServerOptions["settingsReader"]> | null;
  private readonly onSettingsReload: (() => void) | undefined;
  /** Disk-only active-goal reader for agent/goalGet on a non-live session. */
  private readonly readActiveGoalFromDisk:
    | ((sessionId: string) => import("../goal/lifecycle.js").GoalConfig | undefined)
    | null;
  private readonly updateActiveGoalOnDisk:
    | ((
        sessionId: string,
        patch: {
          objective?: string;
          paused?: boolean;
          pauseReason?: import("../goal/lifecycle.js").GoalPauseReason;
          expectedGoalId?: string;
          expectedRevision?: number;
        },
      ) => import("../goal/lifecycle.js").GoalConfig | undefined)
    | null;
  private readonly clearActiveGoalOnDisk:
    | ((sessionId: string, expected?: { goalId?: string; revision?: number }) => boolean)
    | null;
  /** Set where a Host decides what a turn that no client sent runs with. */
  private readonly admitBackground: AgentServer["admitBackgroundRun"] | undefined;
  private readonly onTeamSessionCreated: AgentServerOptions["onTeamSessionCreated"];
  private readonly workspaceBridgeEnabled: boolean;
  private readonly panelBridgeEnabled: boolean;
  private readonly connectionId: string;
  private readonly strictApprovalRouting: boolean;
  private readonly childHosts = new Map<
    string,
    { route: ApprovalRouteTarget; end: (failure: ChildHostFailure) => void }
  >();
  private readonly approvalRouter: ApprovalRouter;
  private readonly clientTools?: ServerClientTools;
  private approvalConnectionUnregister: (() => void) | null = null;
  private disconnected = false;
  private readonly goalAdmissions = new GoalControlAdmissions();
  private readonly claimGoalControl?: ClaimGoalControl;
  /** Full close flushes terminal notifications before physically closing transport. */
  private transportDisconnected = false;
  /** Final resolver-free metadata survives observer disposal until full close. */
  private disconnectedPendingDecisions: readonly unknown[] | null = null;
  private readonly moduleScope: LifetimeScope;
  private readonly moduleReady: Promise<void>;
  private readonly hasHostActivators: boolean;
  private hostActivationPending = false;
  private readonly closedObservers = new WeakSet<ProtocolObserver>();
  private closing?: Promise<void>;
  private readonly runStarts = new Set<AbortController>();
  private readonly pendingApprovalTargets = new Map<
    string,
    ApprovalRouteTarget & { requestId: string }
  >();
  /** Module run-param validators from the resolved protocol composition. */
  private readonly runValidators: ResolvedComposition["protocol"]["runValidators"];
  /** Protocol lifecycle observers created by module factories (module order). */
  private readonly protocolObservers: ProtocolObserver[] = [];
  /** Extension-registered protocol method/query aliases (compat channel). */
  private readonly protocolQueryHandlers = new Map<string, ExtensionQueryHandler>();
  /** Union of module hiddenSessionKinds, excluded from generic session lists. */
  private readonly hiddenSessionKinds: readonly string[];
  /**
   * Last per-session EngineConfigSlice supplied by agent/run. Kept even after
   * idle eviction so background-completion wakeups can rebuild the ChatSession
   * with the same cwd/trust inputs before draining the queue. Per-turn
   * permission/plan overrides deliberately do not survive into wakeup turns.
   */
  private readonly lastSliceBySession = new Map<string, EngineConfigSlice>();
  /** Lazy disk reader for cold wakeup rehydrate when this process lacks a slice. */
  private diskSessionReader: SessionManager | null = null;
  /** Sessions dir for diskSessionReader; undefined → default sessions root. */
  private readonly sessionDiskRoot: string | undefined;
  private readonly outputPublisher: SessionOutputPublisher;
  private readonly allowUsageAggregation: boolean;
  /**
   * Monotonic config-reload version, bumped per reloadSettings request so each
   * Engine.refreshRuntimeConfig can drop out-of-order (stale) deliveries (Q5).
   */
  private configVersion = 0;
  /**
   * JSON of everything the last broadcast to ALL live sessions was made from (#6).
   * When a new reloadSettings request finds byte-identical inputs we SKIP
   * the entire forEachSession broadcast — every session's refreshRuntimeConfig
   * would otherwise unconditionally reloadHooks() (invalidate + full disk
   * re-read + hook teardown/re-register) per call, and the personalization UI
   * auto-saves on a 600ms debounce, so identical re-saves caused K× hook churn
   * per keystroke-pause. A genuine change still differs in JSON → propagates.
   * null until the first broadcast.
   */
  private lastBroadcastInputs: string | null = null;

  // ── Legacy single-engine state (used when chatManager is null) ──
  private running = false;
  private abortController: AbortController | null = null;
  /** Pending approval requests: requestId → resolve function (legacy path) */
  private pendingApprovals = new Map<string, (result: ApprovalResult) => void>();
  /** Timers for approval timeouts */
  private approvalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private approvalDeadlines = new Map<string, number>();
  private readonly userDecisions = new UserDecisionLifecycle({
    pendingApprovals: this.pendingApprovals,
    pendingApprovalTargets: this.pendingApprovalTargets,
    approvalTimers: this.approvalTimers,
    approvalDeadlines: this.approvalDeadlines,
    connectionId: () => this.connectionId,
    disconnected: () => this.transportDisconnected,
    workerGeneration: () => this.workerGeneration(),
    route: (sessionId, requestId) => this.approvalRouteEnvelope(sessionId, requestId),
    clearTimer: (requestId) => this.clearApprovalTimer(requestId),
    take: (session, requestId, status) => this.takeSessionApproval(session, requestId, status),
    observeCreated: (metadata) => this.observeApprovalCreated(metadata),
    notify: (method, params) => this.notify(method, params),
  });
  /** Approvals a person is asked for, and unanswered questions, as Session history. */
  private readonly decisions = new DecisionJournal((sessionId, event) =>
    this.notify(Methods.StreamEvent, { sessionId, event }),
  );
  /** Host-loopback operations have a separate mechanical timeout. */
  private static readonly APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

  /**
   * Unsubscribe handle for the process-local `agentNotificationBus`
   * subscription set up in the constructor. Called from `close()` so a
   * shut-down server stops forwarding completion events even if the bus
   * itself outlives the server (it's a process-local singleton).
   */
  private bgAgentBusUnsubscribe: (() => void) | null = null;
  private readonly ownsBackgroundWakeups: boolean;
  private readonly backgroundPark?: BackgroundParkHost;
  private readonly scopedInputs?: ScopedInputs;
  private readonly wakeupsInFlight = new Set<string>();
  private readonly sessionWorkspaceRpc: SessionWorkspaceRpcHandlers;
  private readonly dispatchRequest: ProtocolRequestHandler;
  private readonly notificationMailbox: NotificationQueue;

  /**
   * Effective session manager for the connection this server serves. Without
   * a resolveIdentity hook this is exactly the host-supplied manager —
   * today's single-manager behavior, byte-for-byte. With the hook, requests
   * route through a lazily-created per-identity manager, so the same
   * sessionId under two identities resolves to two isolated ChatSessions and
   * a connection can only list/stream sessions of its own identity.
   */
  private get chatManager(): ChatSessionManager | null {
    if (!this.baseChatManager || !this.resolveIdentity) return this.baseChatManager;
    const identity = this.resolveIdentity({ connectionId: this.connectionId });
    if (identity === this.baseChatManager.identity) return this.baseChatManager;
    let manager = this.identityManagers.get(identity);
    if (!manager) {
      // forIdentity validates the identity as a safe path segment and throws
      // on garbage — the request that triggered routing then fails closed.
      manager = this.baseChatManager.forIdentity(identity);
      this.identityManagers.set(identity, manager);
    }
    return manager;
  }

  constructor(options: AgentServerOptions) {
    this.claimGoalControl = options.claimGoalControl;
    this.notificationMailbox = options.notificationMailbox ?? notificationQueue;
    this.ownsBackgroundWakeups = options.ownsBackgroundWakeups !== false;
    if (options.notificationPersistence) {
      this.notificationMailbox.attachPersistence(options.notificationPersistence);
    }
    this.baseChatManager = options.chatManager ?? null;
    this.resolveIdentity = options.resolveIdentity ?? null;
    this.allowUsageAggregation = options.allowUsageAggregation === true && !options.resolveIdentity;
    this.sessionDiskRoot = options.sessionDiskRoot;
    if (
      this.baseChatManager &&
      this.ownsBackgroundWakeups &&
      options.notificationPersistence &&
      !this.resolveIdentity
    ) {
      this.backgroundPark = new BackgroundParkHost(
        new SessionManager(this.sessionDiskRoot).getStorageDir(),
        this.notificationMailbox,
        (sessionId) => this.maybeWakeIdleSession(sessionId),
        (sessionId, cwd) =>
          this.baseChatManager?.get(sessionId)?.engine.allowsBackgroundReadiness(cwd) === true,
      );
    }
    if (this.baseChatManager && !this.resolveIdentity) {
      this.scopedInputs = new ScopedInputs(
        this.sessionDiskRoot,
        this.notificationMailbox,
        this.backgroundPark,
        this.wakeupsInFlight,
      );
      if (this.ownsBackgroundWakeups || options.notificationMailbox)
        this.notificationMailbox.attachWithdrawalCheck(this.scopedInputs.withdrawn);
    }
    this.legacyEngine = options.engine ?? null;
    this.settingsReader = options.settingsReader ?? null;
    this.onSettingsReload = options.onSettingsReload;
    this.readActiveGoalFromDisk = options.readActiveGoalFromDisk ?? null;
    this.updateActiveGoalOnDisk = options.updateActiveGoalOnDisk ?? null;
    this.clearActiveGoalOnDisk = options.clearActiveGoalOnDisk ?? null;
    this.admitBackground = options.backgroundRunAdmission
      ? (session, run) => this.admitBackgroundRun(session, run)
      : undefined;
    this.workspaceBridgeEnabled = options.workspaceBridge === true;
    this.onTeamSessionCreated = options.onTeamSessionCreated;
    this.panelBridgeEnabled = options.panelBridge === true;
    this.connectionId =
      options.connectionId ?? (options.clientToolGrant ? nanoid() : "legacy-agent-server");
    this.strictApprovalRouting = options.connectionId !== undefined || !!options.clientToolGrant;
    this.approvalRouter = options.approvalRouter ?? getApprovalRouter();
    if (!this.strictApprovalRouting) {
      this.approvalRouter.deregister(this.connectionId, "legacy approval host replaced");
    }
    getInteractiveApprovalBackend().clearPromptFn();

    if (!this.baseChatManager && !this.legacyEngine) {
      throw new Error("AgentServer: either chatManager or engine must be supplied");
    }

    this.transport = options.transport;
    if (options.clientToolGrant)
      this.clientTools = new ServerClientTools(this.transport, options.clientToolGrant, (route) =>
        this.approvalRouter.matches(route),
      );
    this.outputPublisher = new SessionOutputPublisher(
      (sessionId) =>
        (
          this.chatManager?.get(sessionId)?.engine?.getSessionManager?.() ??
          this.legacyEngine?.getSessionManager?.() ??
          this.diskSessions()
        ).getStorageDir(),
      "protocol",
    );
    this.sessionWorkspaceRpc = new SessionWorkspaceRpcHandlers({
      transport: this.transport,
      getChatManager: () => this.chatManager,
      getLegacyEngine: () => this.legacyEngine,
      getLastSlice: (sessionId) => this.lastSliceBySession.get(sessionId),
      rememberSessionSlice: (sessionId, slice) => this.rememberSessionSlice(sessionId, slice),
      wireInteractiveSession: (session, sessionId) =>
        this.wireInteractiveSession(session, sessionId),
    });

    this.dispatchRequest = createProtocolDispatcher({
      transport: this.transport,
      extensionHandlers: this.protocolQueryHandlers,
      handlers: {
        [Methods.Run]: (req) => this.handleRun(req),
        [Methods.ForkSession]: (req) => this.handleForkSession(req),
        [Methods.Approve]: (req) => this.handleApprove(req),
        [Methods.ApprovalKeepWaiting]: (req) =>
          this.transport.send(
            this.userDecisions.keepWaitingRpc(req, this.chatManager, (route) =>
              this.strictApprovalRouting ? this.matchesPendingRoute(route) : true,
            ),
          ),
        [Methods.Cancel]: (req) => this.handleCancel(req),
        [Methods.Configure]: (req) => this.handleConfigure(req),
        [Methods.Query]: (req) => this.handleQuery(req),
        [Methods.Inject]: (req) => this.handleInject(req),
        [Methods.Steer]: (req) => this.handleSteer(req),
        [Methods.QueuedInput]: (req) =>
          handleQueuedInputRequest(req, {
            scopedInputs: this.scopedInputs,
            transport: this.transport,
            chatManager: this.chatManager,
          }),
        [Methods.QueueFollowUp]: (req) =>
          handleQueueFollowUpRequest(req, {
            transport: this.transport,
            chatManager: this.chatManager,
            stream: (sessionId, event) => {
              this.observeSessionStream(sessionId, event);
              this.notify(Methods.StreamEvent, { sessionId, event });
            },
            boundary: (sessionId, state) => this.observeRunBoundary(sessionId, state),
            admitBackground: this.admitBackground,
          }),
        [Methods.Unsteer]: (req) => this.handleUnsteer(req),
        [Methods.CloseSession]: (req) => this.handleCloseSession(req),
        [Methods.ReleaseWorkspace]: (req) => this.sessionWorkspaceRpc.release(req),
        [Methods.SetWorkspace]: (req) => this.sessionWorkspaceRpc.set(req),
        [Methods.MigrateSessionMainRoot]: (req) => this.sessionWorkspaceRpc.migrateMainRoot(req),
        [Methods.CompleteSessionMainRootMigration]: (req) =>
          this.sessionWorkspaceRpc.completeMainRootMigration(req),
        [Methods.GoalExtend]: (req) => this.handleGoalExtend(req),
        [Methods.GoalUpdate]: (req) => this.handleGoalUpdate(req),
        [Methods.GoalDelete]: (req) => this.handleGoalClear(req, true),
        [Methods.GoalClear]: (req) => this.handleGoalClear(req),
        [Methods.GoalGet]: (req) => this.handleGoalGet(req),
        [Methods.BackgroundShells]: (req) => this.handleBackgroundShells(req),
        [Methods.PluginCommandsList]: (req) => this.handlePluginCommandsList(req),
        [Methods.PluginCommandExpand]: (req) => this.handlePluginCommandExpand(req),
      },
    });

    // Protocol surface from the compiled composition. Each contributing
    // module may attach one observer; the server calls them at every
    // lifecycle hook point and isolates per-observer failures.
    const composition =
      options.composition ?? this.legacyEngine?.getComposition?.() ?? compileComposition({});
    const protocol = composition.protocol;
    this.hasHostActivators = composition.hostActivators.length > 0;
    this.hostActivationPending = this.hasHostActivators;
    this.moduleScope = (
      this.baseChatManager?.runtime?.lifetime ?? new LifetimeScope("host", "protocol")
    ).child("host", this.connectionId);
    this.runValidators = protocol.runValidators;
    this.hiddenSessionKinds = protocol.hiddenSessionKinds.map((k) => k.key);
    const observerHost: Omit<ProtocolObserverHost, "registerQuery"> = {
      getLiveSessionSnapshot: () => this.chatManager?.getLiveSessionSnapshot().sessions ?? [],
      projectionGeneration: () => this.workerGeneration(),
      getSessionKind: (sessionId) => {
        const session = this.chatManager?.get(sessionId);
        if (!session) return undefined;
        return (
          session.engine as Engine & {
            getSessionManager?: () => { readSessionKind?: (sessionId: string) => string };
          }
        )
          .getSessionManager?.()
          .readSessionKind?.(sessionId);
      },
      isTransportDisconnected: () => this.transportDisconnected,
      notify: (method, params) => this.notify(method, params),
      requestHostAction: async (sessionId, action, args) => {
        const request = hostActionLoopback(action, args);
        const session = this.chatManager?.get(sessionId);
        if (!session) throw new Error(`session not live: ${sessionId}`);
        return this.requestHostLoopback(session, sessionId, request);
      },
    };
    this.moduleReady = attachProtocolContributions({
      composition,
      scope: this.moduleScope,
      host: observerHost,
      observers: this.protocolObservers,
      queryHandlers: this.protocolQueryHandlers,
      closeObserver: (observer) => this.closeObserver(observer),
      warn: (message) => logger.warn(message),
    }).finally(() => {
      this.hostActivationPending = false;
    });
    void this.moduleReady.catch(() => {});

    // Wire up incoming messages
    this.transport.onMessage((msg) => {
      if (isResponse(msg)) {
        this.clientTools?.receive(msg);
      } else if (isNotification(msg) && msg.method === CLIENT_TOOLS_CLOSED) {
        this.clientTools?.close();
      } else if (isRequest(msg)) {
        this.handleRequest(msg).catch((err) => {
          this.transport.send(
            createErrorResponse(msg.id, ErrorCodes.InternalError, (err as Error).message),
          );
        });
      }
    });

    this.approvalConnectionUnregister = this.approvalRouter.addConnection(
      this.connectionId,
      {
        requestApproval: (request, target, options) =>
          this.requestApprovalFromClient(request, target, undefined, options),
        ownershipLost: (targets, reason) => {
          this.clientTools?.release(targets);
          this.failClosedApprovalTargets(targets, reason);
        },
      },
      { claimUnownedSessions: !this.strictApprovalRouting },
    );

    if (this.legacyEngine) {
      // Only wire an interactive askUser when a human is present. For
      // unattended (headless) runs we leave askUser undefined so
      // AskUserQuestion hits its headless-error branch and returns immediately
      // instead of suspending until the tool-exec timeout (~300s).
      if (!this.legacyEngine.isHeadless()) {
        this.legacyEngine.setAskUser((question, opts) => {
          return this.requestAskUserFromClient(question, opts);
        });
      }
    }

    // B2.2 — forward background sub-agent completion events through the
    // protocol so Desktop / SDK / remote AgentClients see them too. The
    // bus is fed from `NotificationQueue.enqueue`, so this single
    // subscription covers every enqueue site — background sub-agents
    // (agent.ts), background shells (background-shell.ts), and video/job
    // polls (background-jobs.ts). The bus now guarantees a real sessionId
    // (no more legacy-bucket coercion to ""), so we forward whatever sid it
    // hands us.
    this.bgAgentBusUnsubscribe = agentNotificationBus.subscribe((envelope) => {
      const sessionId = envelope.to.sessionId;
      try {
        const event = notificationEnvelopeToLegacyStreamEvent(envelope);
        if (event) this.notify(Methods.StreamEvent, { sessionId, event }, envelope);
      } finally {
        // Waking the model is the durable-consumption path; forwarding the
        // legacy UI event is only an observation path. A renderer transport
        // failure after accepting the event must not strand the result in the
        // queue, so schedule the wake from finally.
        if (
          this.ownsBackgroundWakeups &&
          envelope.kind === "result" &&
          envelope.delivery === "idle-drain"
        ) {
          this.maybeWakeIdleSession(sessionId);
        }
        if (envelope.kind === "result" && envelope.delivery === "observe-only")
          this.backgroundPark?.update(sessionId);
      }
      // Background work that finishes while the session is idle (a
      // run_in_background Bash like a download, a background sub-agent, or a
      // video poll — the engine no longer parks on any of them) would otherwise
      // leave its completion sitting in the queue until the user manually sends.
      // Wake the session with one run carrying the notification so the model
      // reads "download complete" and continues on its own (the persisted goal
      // is judged that turn). If the work finishes while a run is still in
      // flight, wakeIdleSession waits for that run to settle and then queues the
      // continuation. A never-exiting dev server emits no completion, so it
      // never wakes anything (no task/service classification needed).
    });

    // Results restored from disk are deliberately not republished on the
    // observation bus: their required destination is the original chat. Feed
    // them into the same guarded wake path as live completions instead.
    if (this.ownsBackgroundWakeups) {
      for (const sessionId of this.notificationMailbox.restorePersistedSessions()) {
        // The result of a stopped goal waits for the user's next message.
        if (!isGoalLeftIdle(this.diskSessions(), sessionId)) this.maybeWakeIdleSession(sessionId);
      }
      this.backgroundPark?.restore();
    }

    // Notify client we're ready
    this.notify(Methods.Status, { status: "ready" });
  }

  /**
   * Wake an IDLE chatManager session that has pending background-completion
   * notifications, by enqueueing one turn whose task is the drained
   * notification(s). The model then sees the completion and continues; the
   * session's persisted goal (if any) is judged on that turn.
   *
   * Guards:
   * - chatManager path only (the legacy single-engine / headless path drives
   *   its own loop and has no idle-session-resume concept).
   * - Session must exist. If it is busy, keep ownership of this wake request and
   *   wait for `settled` before draining. Merely returning here loses a wake when
   *   the bus event races the run-boundary re-check: both triggers can observe
   *   the other as in-flight and leave the result queued forever.
   * - We `drainAll` exactly here and feed the items into the woken turn. This
   *   also merges a burst of near-simultaneous completions into one wakeup:
   *   the first drains all currently-pending items; subsequent bus events for
   *   the same session find it busy (or find an empty queue) and no-op.
   *
   * `wakeupsInFlight` serializes the now-async rehydrate path, so a burst of
   * completion events cannot create duplicate sessions or enqueue duplicate
   * wakeup turns while getOrCreate waits for a closing generation to settle.
   */
  private maybeWakeIdleSession(sessionId: string): void {
    if (!this.ownsBackgroundWakeups) return;
    if (this.diskSessions().readSessionState(sessionId)?.backgroundStopped) return;
    const parkedBefore = this.backgroundPark?.status(sessionId);
    if (parkedBefore === "waiting") return;
    if (this.wakeupsInFlight.has(sessionId)) return;
    // A run boundary probes even when the mailbox is empty. Reserving an
    // async wake for that no-op would hide a result arriving before its
    // promise settles. A refused or stopped wake must still stay stopped.
    if (parkedBefore !== "ready" && !this.notificationMailbox.hasWakeableResults(sessionId))
      return;
    this.wakeupsInFlight.add(sessionId);
    void this.wakeIdleSession(sessionId)
      .then((ranTurn) => {
        this.wakeupsInFlight.delete(sessionId);
        if (
          (ranTurn && this.notificationMailbox.hasWakeableResults(sessionId)) ||
          (parkedBefore !== "ready" && this.backgroundPark?.status(sessionId) === "ready")
        ) {
          this.maybeWakeIdleSession(sessionId);
        }
      })
      .catch((error) => {
        this.wakeupsInFlight.delete(sessionId);
        logger.warn("bg_wakeup.failed", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }

  private async wakeIdleSession(sessionId: string): Promise<boolean> {
    const ranTurn = await wakeSessionForBackgroundResults({
      wakeRemaining: () =>
        setImmediate(() => {
          if (!this.disconnected) this.maybeWakeIdleSession(sessionId);
        }),
      sessionId,
      manager: this.chatManager,
      rehydrate: (id) => this.rehydrateSessionForWake(id),
      approvalRouter: this.approvalRouter,
      onStream: (event) => {
        this.observeSessionStream(sessionId, event);
        this.notify(Methods.StreamEvent, { sessionId, event });
      },
      notificationMailbox: this.notificationMailbox,
      backgroundPark: this.backgroundPark,
      admitBackground: this.admitBackground,
      resolveWorkspace: this.workspaceBridgeEnabled
        ? (session) => this.resolveSessionTurnWorkspace(session, sessionId)
        : undefined,
    });
    if (ranTurn) this.observeRunBoundary(sessionId, "end");
    return ranTurn;
  }

  /**
   * The Host's permission and model for a turn no client sent. `run` is the most
   * the turn may have; without one it gets the Session's own.
   */
  private async admitBackgroundRun(session: ChatSession, run?: PermissionMode) {
    const { id } = session;
    if (!this.approvalRouter.register(id, this.connectionId).ok)
      throw Error("Background owner changed");
    const request = hostActionLoopback("session.backgroundRun", run ? { permissionMode: run } : {});
    return backgroundRunAdmission(await this.requestHostLoopback(session, id, request), run);
  }

  private async rehydrateSessionForWake(sessionId: string): Promise<ChatSession | null> {
    if (!this.chatManager) return null;
    if (this.chatManager.isUnavailable(sessionId)) return null;
    try {
      const pending = this.notificationMailbox.getSnapshot(sessionId);
      if (pending.length === 0 && this.backgroundPark?.status(sessionId) !== "ready") {
        logger.debug("bg_wakeup.rehydrate_skipped_no_pending", { sessionId });
        return null;
      }

      const slice = this.sliceForWakeRehydrate(sessionId);
      if (!slice) {
        logger.warn("bg_wakeup.rehydrate_skipped_missing_disk_session", {
          sessionId,
          pendingCount: pending.length,
          reason: "state_json_cwd_missing",
        });
        return null;
      }
      if (!this.chatManager.sessionExistsOnDisk(sessionId, slice)) {
        logger.warn("bg_wakeup.rehydrate_skipped_missing_disk_session", {
          sessionId,
          pendingCount: pending.length,
        });
        return null;
      }

      const session = await this.chatManager.getOrCreate(sessionId, slice, {
        allowReopen: false,
        restorePersistedModel: true,
      });
      this.wireInteractiveSession(session, sessionId);
      logger.debug("bg_wakeup.rehydrated_session", {
        sessionId,
        pendingCount: pending.length,
        source: this.lastSliceBySession.has(sessionId) ? "last_slice" : "state_json",
      });
      return session;
    } catch (err) {
      logger.warn("bg_wakeup.rehydrate_failed", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  private diskSessions(): SessionManager {
    return (this.diskSessionReader ??= new SessionManager(this.sessionDiskRoot));
  }

  private sliceForWakeRehydrate(sessionId: string): EngineConfigSlice | null {
    const cached = this.lastSliceBySession.get(sessionId);
    if (cached) return { ...cached };

    const cwd = this.diskSessions().readSessionMainRoot(sessionId);
    return cwd ? { cwd } : null;
  }

  private rememberSessionSlice(sessionId: string, slice: EngineConfigSlice): void {
    this.lastSliceBySession.set(sessionId, { ...slice });
  }

  private wireInteractiveSession(session: ChatSession, sid: string): void {
    if (session.engine.isHeadless()) return;
    session.wireEngine = () => this.wireInteractiveSession(session, sid);
    session.engineInUse = () =>
      this.wakeupsInFlight.has(sid) || this.backgroundPark?.needsEngine(sid) === true;
    if (this.backgroundPark) session.setBackgroundParkFence(() => this.backgroundPark?.revoke(sid));
    session.engine.setAskUser((question, opts) =>
      this.requestAskUserForSession(session, sid, question, opts),
    );
    session.engine.setAskUserAsync?.((question, opts) =>
      this.requestAskUserAsyncForSession(session, sid, question, opts),
    );
    const browserBridge = this.makeBrowserBridge(session, sid);
    session.engine.setBrowserBridge(browserBridge, "milestones");
    // A worker that exited left Host-held handoffs/downloads of this session behind.
    void reattachBrowserWork(browserBridge, sid);
    session.engine.setInjectCredential((credentialId, credentialScope, expectedApprovalIdentity) =>
      this.requestCredentialInjectForSession(
        session,
        sid,
        credentialId,
        credentialScope,
        undefined,
        expectedApprovalIdentity,
      ),
    );
    session.engine.setChildHostBindings?.((input) => {
      if (input.parentSessionId !== sid) throw new Error("child host parent identity mismatch");
      assertSafeSessionId(input.sessionId);
      const route = this.approvalRouter.current(sid);
      if (!route || route.connectionId !== this.connectionId) {
        throw new Error(
          "child host unavailable: parent approval connection no longer owns session",
        );
      }
      const backend = new InteractiveApprovalBackend();
      backend.openSession(input.sessionId);
      let active = false;
      const cancelled: ChildHostFailure = {
        failure: "cancelled",
        reason: "child run ended or was cancelled",
      };
      const scope = new ChildHostScope(
        route,
        input.sessionId,
        input.agentId,
        session.activeRunId,
        () => {
          if (input.signal?.aborted) return cancelled;
          if (this.chatManager?.get(sid) !== session) return PARENT_SESSION_CLOSED;
          if (this.disconnected || !this.approvalRouter.matches(route))
            return { failure: "owner_lost", reason: "parent host approval ownership changed" };
          return undefined;
        },
      );
      backend.setRequestGuard((request) => {
        const failure = scope.failure();
        if (failure) return { approved: false, ...failure };
        if (request.sessionId !== input.sessionId)
          return {
            approved: false,
            failure: "owner_lost",
            reason: "child approval identity mismatch",
          };
        return undefined;
      });
      backend.setPromptFn((request, options) => {
        const failure = scope.failure();
        if (failure) return Promise.resolve({ approved: false, ...failure });
        if (request.sessionId !== input.sessionId) {
          return Promise.resolve({
            approved: false,
            failure: "owner_lost",
            reason: "child approval identity mismatch",
          });
        }
        return this.requestApprovalFromClient(request, route, scope, options);
      });
      const end = (failure: ChildHostFailure) => {
        if (!scope.end(failure)) return;
        input.signal?.removeEventListener("abort", dispose);
        this.childHosts.delete(scope.bindingId);
        backend.clearSession(input.sessionId);
        if (active) clearSessionPathApprovals(input.sessionId);
        for (const id of scope.pending) {
          const entry = this.retireSessionApproval(session, id, "cancelled");
          entry?.resolve(
            entry.metadata.kind === "internal"
              ? internalCancellation(failure.failure, failure.reason)
              : { approved: false, ...failure },
          );
        }
        scope.pending.clear();
        // One-way release uses the existing private host channel; it is never
        // a model tool and never inherits a parent tab handoff grant.
        try {
          this.notify(Methods.ApprovalRequest, {
            sessionId: sid,
            requestId: nanoid(12),
            childHost: {
              sourceSessionId: input.sessionId,
              bindingId: scope.bindingId,
              release: true,
            },
            request: {
              toolName: "__browser_action__",
              args: { action: "release" },
              description: "release child browser",
              riskLevel: "low",
            },
          });
        } catch {
          /* resource owner also closes targets on host teardown */
        }
      };
      const dispose = () => end(cancelled);
      this.childHosts.set(scope.bindingId, { route, end });
      input.signal?.addEventListener("abort", dispose, { once: true });
      if (input.signal?.aborted) dispose();
      return {
        activate: () => {
          if (this.childHosts.has(scope.bindingId) && !active) {
            this.notify(Methods.ApprovalRequest, {
              sessionId: sid,
              requestId: nanoid(12),
              childHost: {
                sourceSessionId: input.sessionId,
                bindingId: scope.bindingId,
                activate: true,
              },
              request: {
                toolName: "__browser_action__",
                args: { action: "activate" },
                description: "bind child browser",
                riskLevel: "low",
              },
            });
            active = true;
            openSessionPathApprovals(input.sessionId);
          }
        },
        approvalBackend: backend,
        browserBridge: this.makeBrowserBridge(session, sid, scope),
        askUser: (question, opts) =>
          this.requestAskUserForSession(session, sid, question, opts, scope),
        injectCredentialToBrowser: (id, credentialScope, expectedApprovalIdentity) =>
          this.requestCredentialInjectForSession(
            session,
            sid,
            id,
            credentialScope,
            scope,
            expectedApprovalIdentity,
          ),
        unanswered: () => scope.unanswered,
        dispose,
      };
    });
    session.engine.setSessionMessageRouter((input) => this.routeSessionMessage(input));
    if (this.workspaceBridgeEnabled && typeof session.engine.setWorkspaceBridge === "function") {
      session.engine.setWorkspaceBridge(this.makeWorkspaceBridge(session, sid));
    }
    if (this.panelBridgeEnabled && typeof session.engine.setPanelBridge === "function") {
      session.engine.setPanelBridge(this.makePanelBridge(session, sid));
    }
  }

  /** Record a plugin message or queue a Host-originated turn in an authorized Session. */
  private async routeSessionMessage(
    input: RouteSessionMessageInput,
  ): Promise<SessionMessageReceipt> {
    input.signal?.throwIfAborted();
    const manager = this.chatManager;
    if (!manager) throw new Error("cross-Session messaging requires a multi-session host");
    const targetId = input.target.sessionId;
    const plugin = input.nativePlugin;
    if (manager.isUnavailable(targetId)) {
      throw new Error(`target Session is closing or closed: ${targetId}`);
    }
    const sourceSlice = this.lastSliceBySession.get(input.sourceSessionId);
    const sourceSession = manager.get(input.sourceSessionId);
    if (plugin && !sourceSession) throw new Error("SESSION_UNAVAILABLE");
    const assertStillAuthorized = () => {
      input.signal?.throwIfAborted();
      plugin?.assertAuthorized();
      plugin?.assertTarget();
      if (this.disconnected || manager.isUnavailable(targetId)) {
        throw new Error(`target Session is closing or closed: ${targetId}`);
      }
      if (
        sourceSession &&
        (manager.get(input.sourceSessionId) !== sourceSession ||
          sourceSession.wasCancelledSinceLastTurn())
      ) {
        throw new Error("source Session was cancelled or closed before the message was queued");
      }
    };
    if (plugin) assertStillAuthorized();
    let targetSlice: EngineConfigSlice;
    if (this.workspaceBridgeEnabled) {
      if (!sourceSession) throw new Error("source Session is no longer available");
      targetSlice = await this.resolveHostSessionWorkspace(sourceSession, targetId);
    } else {
      const sessionManager = sourceSession?.engine.getSessionManager?.() ?? this.diskSessions();
      const sourceWorkspace = sourceSession?.engine.resolveSessionRunWorkspace?.(
        input.sourceSessionId,
      );
      targetSlice = resolveSessionMessageWorkspace({
        sessionManager,
        sourceSessionId: input.sourceSessionId,
        targetSessionId: targetId,
        sourceWorkspace: {
          cwd: sourceWorkspace?.cwd ?? sourceSlice?.cwd ?? input.target.workspaceRoot,
          workspaceContext: sourceWorkspace?.workspaceContext ?? sourceSlice?.workspaceContext,
          projectTrusted: sourceSlice?.projectTrusted,
        },
      });
    }
    assertStillAuthorized();
    const targetAlreadyExists = !!plugin || manager.sessionExistsOnDisk(targetId, targetSlice);
    const targetWasResident = manager.get(targetId) !== undefined;
    const targetSession = await manager.getOrCreate(targetId, targetSlice, {
      allowReopen: false,
      signal: input.signal,
      ...(targetAlreadyExists && !targetWasResident ? { restorePersistedModel: true } : {}),
    });
    assertStillAuthorized();
    if (plugin)
      assertNativePluginSessionStorage(
        sourceSession?.engine.getSessionManager(),
        targetSession.engine.getSessionManager(),
        targetId,
      );
    const approvalRegistration = this.approvalRouter.register(targetId, this.connectionId);
    if (!approvalRegistration.ok) {
      throw new Error(`target Session ${targetId} is owned by another connection`);
    }
    if (this.workspaceBridgeEnabled) targetSession.projectTrusted = targetSlice.projectTrusted;
    this.rememberSessionSlice(targetId, targetSlice);
    this.observeSessionAttached(targetId, targetSession.lastActivityAt);
    this.wireInteractiveSession(targetSession, targetId);

    const messageId = `session-message-${nanoid(12)}`;
    const publishMessage = () =>
      publishRoutedSessionMessage(input, messageId, (event) => {
        this.observeSessionStream(targetId, event);
        this.notify(Methods.StreamEvent, { sessionId: targetId, event });
      });
    if (plugin && !plugin.wake) {
      const recorded = targetSession.atRunBoundary(() => {
        if (manager.isUnavailable(targetId)) throw new Error("SESSION_UNAVAILABLE");
        plugin.assertTarget();
        recordNativePluginSessionMessage(targetSession.engine, input, messageId);
        publishMessage();
      });
      return { messageId, status: recorded ? "completed" : "queued" };
    }
    // Neither the sending run's permission nor the target's own may be exceeded.
    const sent = sourceSession ? lastRunPermission(sourceSession, sourceSession.id) : "default";
    const admitted = (await this.admitBackground?.(targetSession, sent)) ?? {
      permissionMode: heldRunPermission(targetSession, sent),
    };
    assertStillAuthorized();
    // The background decision for an unregistered team member only has
    // defaults. Bind that member’s own approved model once, before publishing
    // the assignment. A registered peer keeps its Host-admitted settings.
    const profileModel =
      !targetAlreadyExists && input.teamId && input.target.workspaceProfile && targetSlice.cwd
        ? nativeProfileModel(targetSlice.cwd, input.target.workspaceProfile, targetSlice.projectTrusted)
        : undefined;
    const wake =
      plugin &&
      createNativePluginWakeOptions(
        plugin,
        messageId,
        () => !manager.isUnavailable(targetId) && !targetSession.wasCancelledSinceLastTurn(),
      );
    wake?.assertCanStart();
    const tracker = trackSessionMessage(input, messageId, {
      start: () => {
        if (plugin) publishMessage();
        this.observeRunBoundary(targetId, "start");
      },
      end: () => this.observeRunBoundary(targetId, "end"),
      notify: (event) => this.notify(Methods.StreamEvent, { sessionId: targetId, event }),
      enqueueResult: (result) => this.notificationMailbox.enqueue(result),
      wake: () => {
        void this.maybeWakeIdleSession(targetId);
      },
    });
    if (!plugin) publishMessage();
    // A draft dispatched by the coordinator has no renderer request id. Mint
    // its private proof only after the Host resolves the target's workspace
    // and admits its run. A conflicting or resumed run cannot emit a creation.
    const context = targetSlice.workspaceContext;
    const creation =
      !targetAlreadyExists && input.teamId && targetSlice.cwd && context && this.onTeamSessionCreated
        ? {
            sessionId: targetId,
            teamId: input.teamId,
            ...profileModel,
            projectId: context.projectId,
            rootId: context.sessionMainRootId,
            cwd: targetSlice.cwd,
            proofId: randomUUID(),
          }
        : undefined;
    const run = targetSession.enqueueTurn(input.message, {
      cwd: targetSlice.cwd,
      workspaceContext: targetSlice.workspaceContext,
      // A planned Session needs its renderer-selected initial profile. Once a
      // Session exists, omitting this field makes Engine use the target's own
      // persisted binding, so a stale source catalog cannot switch it back.
      workspaceProfile: targetAlreadyExists ? undefined : input.target.workspaceProfile,
      // Only a newly materialized peer can acquire the launch's display group.
      sessionMessageTeamId: targetAlreadyExists ? undefined : input.teamId,
      captureSessionV2Creation: creation?.proofId,
      sessionMessageOrigin: creation && !this.workspaceBridgeEnabled ? "hub" : undefined,
      sessionMessageTargets: input.catalog,
      trigger: "host_message",
      ...admittedTurnOpts(profileModel ? { ...admitted, ...profileModel } : admitted),
      ...wake,
      onStream: (event: StreamEvent) => {
        if (
          creation &&
          event.type === "session_started" &&
          !("agentId" in event) &&
          event.sessionId === targetId &&
          event.createdSessionAt !== undefined
        ) {
          this.onTeamSessionCreated?.({ ...creation, createdAt: event.createdSessionAt });
        }
        tracker.observe(event);
        this.observeSessionStream(targetId, event);
        this.notify(Methods.StreamEvent, { sessionId: targetId, event });
      },
      approvalRouter: this.approvalRouter,
    });
    return tracker.acknowledge(run);
  }

  // ─── Request Dispatch ───────────────────────────────────────────

  private async handleRequest(req: RpcRequest): Promise<void> {
    // Preserve synchronous protocol controls when there is no asynchronous activation.
    if (this.hasHostActivators) await this.moduleReady;
    if (req.method === "agent/admittedGoalControl") {
      return this.goalAdmissions.dispatch(
        req,
        this.claimGoalControl,
        this.chatManager,
        (admitted) => {
          if (this.disconnected) throw new Error("AgentServer transport is disconnected");
          return this.dispatchRequest(admitted);
        },
        () =>
          this.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.Cancelled,
              "Goal control expired or was revoked",
            ),
          ),
      );
    }
    if (this.disconnected) throw new Error("AgentServer transport is disconnected");
    await this.dispatchRequest(req);
  }

  private pluginCommandContext(
    cwd: unknown,
  ): { cwd: string; disabledPluginNames: Set<string> } | { error: string } {
    if (
      typeof cwd !== "string" ||
      cwd.trim().length === 0 ||
      cwd.length > 4_096 ||
      cwd.includes("\0")
    ) {
      return { error: "cwd must be a non-empty string of at most 4096 characters" };
    }
    const disabledPluginNames = new Set(
      computeEffectiveDisabledLists(new SettingsManager(cwd, "full"), cwd).disabledPlugins,
    );
    return { cwd, disabledPluginNames };
  }

  private handlePluginCommandsList(req: RpcRequest): void {
    const params = (req.params ?? {}) as unknown as PluginCommandsListParams;
    const context = this.pluginCommandContext(params.cwd);
    if ("error" in context) {
      this.transport.send(createErrorResponse(req.id, ErrorCodes.InvalidParams, context.error));
      return;
    }
    try {
      this.transport.send(
        createResponse(req.id, {
          commands: describePluginCommands(scanPluginCommands(), context.disabledPluginNames),
        }),
      );
    } catch (error) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InternalError, (error as Error).message),
      );
    }
  }

  private handlePluginCommandExpand(req: RpcRequest): void {
    const params = (req.params ?? {}) as unknown as PluginCommandExpandParams;
    const context = this.pluginCommandContext(params.cwd);
    if ("error" in context) {
      this.transport.send(createErrorResponse(req.id, ErrorCodes.InvalidParams, context.error));
      return;
    }
    if (
      typeof params.name !== "string" ||
      params.name.length === 0 ||
      params.name.length > 512 ||
      params.name.includes("\0")
    ) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "name must be a non-empty string of at most 512 characters",
        ),
      );
      return;
    }
    const rawArguments = params.rawArguments ?? "";
    if (
      typeof rawArguments !== "string" ||
      rawArguments.length > MAX_PLUGIN_COMMAND_ARGUMENT_CHARS
    ) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          `rawArguments must be a string of at most ${MAX_PLUGIN_COMMAND_ARGUMENT_CHARS} characters`,
        ),
      );
      return;
    }
    const command = scanPluginCommands().find(
      (candidate) =>
        candidate.name === params.name && !context.disabledPluginNames.has(candidate.pluginName),
    );
    if (!command) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          `plugin command is unavailable: ${params.name}`,
        ),
      );
      return;
    }
    try {
      this.transport.send(
        createResponse(req.id, {
          prompt: expandPluginCommandBody(command.body, rawArguments),
        }),
      );
    } catch (error) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, (error as Error).message),
      );
    }
  }

  // ─── Protocol observers ─────────────────────────────────────────
  // Domain-agnostic lifecycle dispatch. Observers run in registration order
  // and a throwing observer never breaks the protocol path or its peers.

  private forEachObserver(hook: string, fn: (observer: ProtocolObserver) => void): void {
    for (const observer of this.protocolObservers) {
      try {
        fn(observer);
      } catch (err) {
        logger.warn(`protocol observer ${hook} hook failed: ${(err as Error).message}`);
      }
    }
  }

  private observeSessionAttached(sessionId: string, lastActivityAt: number): void {
    this.forEachObserver("onSessionAttached", (observer) =>
      observer.onSessionAttached?.(sessionId, lastActivityAt),
    );
  }

  private observeSessionStream(sessionId: string, event: StreamEvent): void {
    this.forEachObserver("onSessionStream", (observer) =>
      observer.onSessionStream?.(sessionId, event),
    );
  }

  private observeRunBoundary(sessionId: string, phase: "start" | "end" | "error"): void {
    this.forEachObserver("onRunBoundary", (observer) => observer.onRunBoundary?.(sessionId, phase));
  }

  /** Observers may replace approval metadata (e.g. surfaceable overrides). */
  private observeApprovalCreated(metadata: PendingApprovalMetadata): PendingApprovalMetadata {
    for (const observer of this.protocolObservers) {
      try {
        const next = observer.onApprovalCreated?.(metadata);
        if (next) metadata = next;
      } catch (err) {
        logger.warn(`protocol observer onApprovalCreated hook failed: ${(err as Error).message}`);
      }
    }
    return metadata;
  }

  private observeApprovalTransition(metadata: PendingApprovalMetadata, status: string): void {
    this.userDecisions.hooks.retired(metadata, status);
    this.forEachObserver("onApprovalTransition", (observer) =>
      observer.onApprovalTransition?.(metadata, status),
    );
  }

  private observeSessionClosed(sessionId: string): void {
    this.forEachObserver("onSessionClosed", (observer) => observer.onSessionClosed?.(sessionId));
  }

  private observeServerClose(): void {
    this.forEachObserver("onServerClose", (observer) => this.closeObserver(observer));
  }

  private closeObserver(observer: ProtocolObserver): void {
    if (this.closedObservers.has(observer)) return;
    this.closedObservers.add(observer);
    observer.onServerClose?.();
  }

  /** Generic run-param shape checks plus each module's domain validation. */
  private validateRunInput(params: RunParams): string | null {
    const generic = runInputError(params);
    if (generic) return generic;
    for (const validator of this.runValidators) {
      const error = validator.value(params as unknown as Record<string, unknown>);
      if (error) return error;
    }
    return null;
  }

  // ─── Run ────────────────────────────────────────────────────────

  private async handleForkSession(req: RpcRequest): Promise<void> {
    const params = req.params ?? {};
    const sourceSessionId =
      typeof params.sourceSessionId === "string" ? params.sourceSessionId : "";
    const targetSessionId =
      typeof params.targetSessionId === "string" ? params.targetSessionId : undefined;
    const throughEventId =
      typeof params.throughEventId === "string" ? params.throughEventId : undefined;
    const mode = params.mode;
    const includeToolHistory = params.includeToolHistory;
    const isSideFork = params.forkKind === "side";
    if (!sourceSessionId || (mode !== "full" && mode !== "summary" && mode !== "selection")) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "forkSession requires sourceSessionId and mode=full|summary|selection",
        ),
      );
      return;
    }
    if (
      includeToolHistory !== undefined &&
      (mode !== "selection" || typeof includeToolHistory !== "boolean")
    ) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "includeToolHistory must be a boolean on a selection fork",
        ),
      );
      return;
    }
    // A summary is written by the source's own model as an ordinary turn and
    // handed in as text. This process never writes one, so it never has to
    // resolve the source's model.
    if (
      mode === "summary" &&
      (typeof params.summary !== "string" ||
        !params.summary.trim() ||
        ["fromEventId", "toEventId", "throughEventId", "forkKind", "quickChatClaimId"].some(
          (field) => params[field] !== undefined,
        ))
    ) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "summary fork requires only non-empty summary text covering the whole source",
        ),
      );
      return;
    }
    const selection =
      mode === "selection" &&
      validTurnSelection(params) &&
      ![
        "ranges",
        "fromEventId",
        "toEventId",
        "throughEventId",
        "forkKind",
        "quickChatClaimId",
        "summary",
      ].some((k) => params[k] !== undefined)
        ? { turnIds: params.turnIds, incarnation: params.incarnation, watermark: params.watermark }
        : undefined;
    if (mode === "selection" && !selection) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "selection fork requires distinct turnIds and a source snapshot",
        ),
      );
      return;
    }
    if (
      params.targetSessionId !== undefined &&
      (typeof params.targetSessionId !== "string" || params.targetSessionId.length === 0)
    ) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "targetSessionId must be a non-empty string",
        ),
      );
      return;
    }
    if (params.throughEventId !== undefined && typeof params.throughEventId !== "string") {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "throughEventId must be a string"),
      );
      return;
    }
    if (mode === "full" && (params.fromEventId !== undefined || params.toEventId !== undefined)) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "full fork does not accept summary range fields",
        ),
      );
      return;
    }
    if (
      mode === "full" &&
      params.quickChatClaimId !== undefined &&
      typeof params.quickChatClaimId !== "string"
    ) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "quickChatClaimId must be a string"),
      );
      return;
    }
    if (params.forkKind !== undefined && !isSideFork) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "forkKind must be side when present"),
      );
      return;
    }
    if (isSideFork && throughEventId !== undefined) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "side fork uses the last completed turn and cannot specify throughEventId",
        ),
      );
      return;
    }
    try {
      assertSafeSessionId(sourceSessionId);
      if (targetSessionId !== undefined) assertSafeSessionId(targetSessionId);
    } catch (err) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          err instanceof Error ? err.message : String(err),
        ),
      );
      return;
    }

    let source: ChatSession | undefined;
    try {
      source = this.chatManager?.get(sourceSessionId);
      if (!source && this.chatManager) {
        if (this.chatManager.isUnavailable(sourceSessionId)) {
          this.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.SessionClosed,
              `Session is closing or closed: ${sourceSessionId}`,
            ),
          );
          return;
        }
        source =
          (await this.chatManager.getOrCreatePersisted(
            sourceSessionId,
            this.lastSliceBySession.get(sourceSessionId),
            // No fork runs a model here, so the source's model is not restored.
            false,
          )) ?? undefined;
        if (source) {
          this.rememberSessionSlice(sourceSessionId, {
            ...this.lastSliceBySession.get(sourceSessionId),
            cwd: source.engine.getConfig().cwd,
          });
        }
      }
    } catch (err) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.Overloaded,
          err instanceof Error ? err.message : String(err),
        ),
      );
      return;
    }
    if (!isSideFork && source && (source.isBusy() || source.queueDepth() > 0)) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.Overloaded,
          "source session is still producing or has queued turns",
        ),
      );
      return;
    }
    const engine = source?.engine ?? this.legacyEngine;
    if (!engine || !engine.sessionExistsOnDisk(sourceSessionId)) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.SessionNotFound,
          `Session not found: ${sourceSessionId}`,
        ),
      );
      return;
    }
    if (targetSessionId && engine.sessionExistsOnDisk(targetSessionId)) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          `Session already exists: ${targetSessionId}`,
        ),
      );
      return;
    }
    try {
      if (mode === "summary") {
        const summary = params.summary as string;
        const published = engine.createProvidedSummaryFork(sourceSessionId, {
          targetSessionId,
          summary,
          ...(typeof params.incarnation === "string" && { incarnation: params.incarnation }),
        });
        const state = published.result.bundle.state;
        this.transport.send(
          createResponse(req.id, {
            sessionId: state.sessionId,
            mode: "summary",
            summary,
            sourceRange: published.sourceRange,
            estimatedTokens: published.estimatedTokens,
            forkedFrom: published.result.lineage,
            workspace: state.workspace ?? { root: state.cwd, kind: "main" as const },
          }),
        );
        return;
      }
      const result = selection
        ? engine.createSelectionFork(sourceSessionId, {
            targetSessionId,
            ...selection,
            ...(includeToolHistory !== undefined ? { includeToolHistory } : {}),
          })
        : engine.forkSession(
            sourceSessionId,
            isSideFork
              ? {
                  targetSessionId,
                  snapshotMode: "completed",
                  ephemeral: true,
                  // The Desktop owner commits this proof, hidden, once the fork succeeds.
                  ...(targetSessionId &&
                    isQuickChatSessionId(targetSessionId) && { creationProofId: randomUUID() }),
                }
              : { targetSessionId, throughEventId },
          );
      const workspace = result.bundle.state.workspace ?? {
        root: result.bundle.state.cwd,
        kind: "main" as const,
      };
      this.transport.send(
        createResponse(req.id, {
          sessionId: result.bundle.state.sessionId,
          mode: selection ? "selection" : "full",
          forkedFrom: result.lineage,
          workspace,
          copiedEventCount: result.copiedEventCount,
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = /not found/i.test(message)
        ? ErrorCodes.SessionNotFound
        : /still producing|queued turns|busy/i.test(message)
          ? ErrorCodes.Overloaded
          : /already exists|invalid|cursor|metadata|unfinished|orphaned|unsupported|malformed/i.test(
                message,
              )
            ? ErrorCodes.InvalidParams
            : ErrorCodes.InternalError;
      this.transport.send(createErrorResponse(req.id, code, message));
    }
  }

  private async handleRun(req: RpcRequest): Promise<void> {
    let clientTools: PreparedClientTools | undefined;
    if (req.params?.clientTools !== undefined) {
      try {
        if (!this.clientTools) throw new Error("Client tools are disabled for this connection");
        clientTools = this.clientTools.prepare(req);
      } catch (error) {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InvalidParams, (error as Error).message),
        );
        return;
      }
    }
    // ── ChatSessionManager path (multi-session) ──────────────────
    if (this.chatManager) {
      return this.handleRunMulti(req, clientTools);
    }
    // ── Legacy single-engine path ────────────────────────────────
    return this.handleRunLegacy(req, clientTools);
  }

  private async handleRunMulti(req: RpcRequest, clientTools?: PreparedClientTools): Promise<void> {
    const cm = this.chatManager!;
    const params = (req.params ?? {}) as unknown as RunParams;

    if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "sessionId is required"),
      );
      return;
    }
    const inputError = this.validateRunInput(params);
    if (inputError) {
      this.transport.send(createErrorResponse(req.id, ErrorCodes.InvalidParams, inputError));
      return;
    }

    const sessionConfig = {
      cwd: params.cwd,
      workspaceContext: params.workspaceContext,
      projectTrusted: params.projectTrusted,
      preset:
        params.preset ??
        (params.behaviorMode === ISOLATED_TASK_BEHAVIOR_MODE ? "general" : undefined),
      maxTurns: params.maxTurns,
      maxContextTokens: params.maxContextTokens,
      goal:
        typeof params.goal === "string" || (params.goal != null && typeof params.goal === "object")
          ? (params.goal as EngineConfigSlice["goal"])
          : undefined,
    } as EngineConfigSlice;

    if (params.requireExisting === true && !cm.get(params.sessionId)) {
      let existsOnDisk: boolean;
      try {
        existsOnDisk = cm.sessionExistsOnDisk(params.sessionId, sessionConfig);
      } catch (err: any) {
        const code = err.code ?? ErrorCodes.InternalError;
        this.transport.send(createErrorResponse(req.id, code, err.message));
        return;
      }
      if (!existsOnDisk) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.SessionNotFound,
            `session ${params.sessionId} does not exist`,
          ),
        );
        return;
      }
    }

    const requireUnarchived = params.requireUnarchived
      ? () => {
          if (cm.readSessionArchivedAt(params.sessionId!, sessionConfig) !== undefined)
            throw new ArchivedSessionError(`Session is archived: ${params.sessionId}`);
        }
      : undefined;
    try {
      requireUnarchived?.();
    } catch (error) {
      const code =
        error instanceof ArchivedSessionError
          ? ErrorCodes.SessionArchived
          : ErrorCodes.InternalError;
      this.transport.send(createErrorResponse(req.id, code, (error as Error).message));
      return;
    }

    const acceptance = runAcceptance(params, req.id, (payload) =>
      this.notify(Methods.RunAccepted, payload),
    );
    const start = new AbortController();
    const releaseStart = trackRunStart(cm, params.sessionId, start, params.clientMessageId);
    this.runStarts.add(start);
    if (this.disconnected) start.abort();
    const cancelledBeforeQueue = () => {
      const result: RunResult = {
        text: "",
        reason: "aborted_streaming",
        sessionId: params.sessionId,
        turnCount: 0,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
      this.transport.send(createResponse(req.id, result));
    };
    try {
      let session: ChatSession;
      try {
        this.scopedInputs?.assertCurrent(params.sessionId, params.clientMessageId);
        session = await cm.getOrCreate(params.sessionId, sessionConfig, { signal: start.signal });
        start.signal.throwIfAborted();
      } catch (err: any) {
        if (start.signal.aborted) {
          cancelledBeforeQueue();
          return;
        }
        const code = err.code ?? ErrorCodes.InternalError;
        this.transport.send(createErrorResponse(req.id, code, err.message));
        return;
      }
      const sid = params.sessionId;
      this.observeSessionAttached(sid, session.lastActivityAt);
      const approvalRegistration = this.approvalRouter.register(sid, this.connectionId);
      if (!approvalRegistration.ok) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.Overloaded,
            `Session ${sid} is owned by another connection`,
          ),
        );
        return;
      }
      this.rememberSessionSlice(params.sessionId, sessionConfig);
      session.projectTrusted = params.projectTrusted ?? session.projectTrusted;

      let modelSelection: TurnOpts["modelSelection"];
      if (params.model !== undefined || params.effort !== undefined) {
        if (
          typeof params.model !== "string" ||
          params.model.length === 0 ||
          (params.effort !== undefined &&
            (typeof params.effort !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(params.effort)))
        ) {
          this.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.InvalidParams,
              "model must be a non-empty string; effort needs an explicit model",
            ),
          );
          return;
        }
        try {
          // Idle: switch now. Busy or queued: bind to this run's own queue entry.
          modelSelection = session.selectRunModel(params.model, params.effort, params.projectTrusted);
        } catch (err) {
          this.transport.send(
            createErrorResponse(req.id, ErrorCodes.InvalidParams, (err as Error).message),
          );
          return;
        }
      }

      if (params.configuredModel && session.isBusy()) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.InvalidParams,
            "Session is busy; a configured model selection cannot be queued",
          ),
        );
        return;
      }

      // Wire AskUserQuestion and host bridges for this interactive session. The
      // chatManager path builds a fresh per-session Engine via engineFactory, so
      // these host callbacks must be installed after every create/recreate.
      this.wireInteractiveSession(session, sid);
      try {
        const displayText = typeof params.displayText === "string" ? params.displayText.trim() : "";
        const echoDisplayTextOnStart =
          !!displayText &&
          (needsInputAdmission(params) ||
            (!!params.clientMessageId && !params.injected && !params.ephemeral));
        if (displayText && !echoDisplayTextOnStart) {
          const userMessageEvent = {
            type: "session_user_message",
            text: displayText,
            ...(typeof params.clientMessageId === "string"
              ? { clientMessageId: params.clientMessageId }
              : {}),
          } satisfies StreamEvent;
          this.observeSessionStream(sid, userMessageEvent);
          this.notify(Methods.StreamEvent, {
            sessionId: sid,
            requestId: req.id,
            event: userMessageEvent,
          });
        }
        start.signal.throwIfAborted();
        const leaderId = params.clientMessageId;
        let contextArchived = false;
        const options: TurnOpts = {
          ...runOptions(params, () => session.getGoal()),
          projectTrusted: params.projectTrusted,
          registeredRunTools: clientTools?.(approvalRegistration.target),
          hostApprovalPolicy: params.hostApprovalPolicy,
          captureSessionV2Creation: params.captureSessionV2Creation,
          sessionInputToken: params.sessionInputToken,
          ...(this.backgroundPark &&
            typeof leaderId === "string" &&
            leaderId &&
            !params.injected &&
            !params.ephemeral &&
            !params.sandboxMode &&
            !params.planMode &&
            !params.toolAllowlist &&
            !params.skillAllowlist &&
            !params.behaviorMode &&
            !params.profileParams &&
            !params.disableGoal &&
            !clientTools &&
            !session.engine.isHeadless() &&
            !params.trigger && {
              prepareBackgroundPark: this.backgroundPark.prepare(sid, leaderId),
            }),
          ...(params.notifySteerReady === true && typeof leaderId === "string"
            ? {
                onSteerReady: () => {
                  if (session.matchesActiveTurn(leaderId))
                    this.notify(Methods.SteerReady, {
                      requestId: req.id,
                      sessionId: sid,
                      clientMessageId: leaderId,
                    });
                },
              }
            : {}),
          cwd: params.cwd,
          workspaceContext: params.workspaceContext,
          displayText: displayText || undefined,
          echoDisplayTextOnStart,
          injected: params.injected === true,
          attachments: Array.isArray(params.attachments) ? params.attachments : undefined,
          // Host-injected reminders are automation, not renewed user consent.
          // Explicit Goal Resume and actual asynchronous answers use their own routes.
          trigger: params.trigger ?? (params.injected === true ? "host_message" : "user"),
          onStream: (event: StreamEvent) => {
            acceptance.observe(event);
            this.observeSessionStream(sid, event);
            this.notify(Methods.StreamEvent, { sessionId: sid, requestId: req.id, event });
          },
          clientMessageId:
            typeof params.clientMessageId === "string" ? params.clientMessageId : undefined,
          operationBatchToken:
            typeof params.operationBatchToken === "string" ? params.operationBatchToken : undefined,
          archiveBeforeCurrentTurn: params.archiveBeforeCurrentTurn,
          onContextArchived: () => {
            contextArchived = true;
          },
          permissionMode: params.permissionMode,
          sandboxMode: params.sandboxMode,
          allowBackgroundShells: params.allowBackgroundShells,
          planMode: params.planMode,
          behaviorMode: params.behaviorMode,
          toolAllowlist: params.toolAllowlist,
          skillAllowlist: params.skillAllowlist,
          ephemeral: params.ephemeral,
          profileParams: params.profileParams,
          workspaceProfile: params.workspaceProfile,
          profileChoice: params.profileChoice,
          permissionCeiling: params.permissionCeiling,
          sessionBrief: params.sessionBrief,
          sessionMessagePlan: params.sessionMessagePlan,
          sessionMessageTargets: params.sessionMessageTargets,
          petRuntimeContext: params.petRuntimeContext,
          petWorkspaces: params.petWorkspaces,
          kind: params.kind,
          approvalRouter: this.approvalRouter,
          assertCanStart: () => {
            requireUnarchived?.();
            this.scopedInputs?.assertCurrent(sid, leaderId);
          },
          ...(modelSelection && { modelSelection }),
        };
        const run = session.enqueueTurn(params.task, options, params.editableQueuedInput);
        // ChatSession now owns cancellation, including turns queued behind an
        // active run. Do not let a later cancel affect a newer preparation.
        releaseStart();
        this.runStarts.delete(start);
        acceptance.queued();
        this.observeRunBoundary(sid, "start");
        const result = await run;
        this.observeRunBoundary(sid, "end");

        const extensions = contextArchived ? { ...result.extensions, contextArchived: true } : result.extensions;
        const runResult: RunResult = {
          text: result.text,
          reason: result.reason,
          ...(result.completionKind ? { completionKind: result.completionKind } : {}),
          ...(result.backgroundWaitId ? { backgroundWaitId: result.backgroundWaitId } : {}),
          ...(result.modelStop ? { modelStop: result.modelStop } : {}),
          ...(result.modelFailure === "quota" ? { modelFailure: result.modelFailure } : {}),
          sessionId: result.sessionId ?? sid,
          turnCount: result.turnCount,
          usage: result.usage,
          ...(result.runId ? { runId: result.runId } : {}),
          ...(result.replayed ? { replayed: result.replayed } : {}),
          ...(extensions && { extensions }),
          petWorkDelegation: result.petWorkDelegation,
        };
        this.transport.send(createResponse(req.id, runResult));
        // Run-boundary re-check (trigger B): normally trigger A already owns a
        // completion that arrived while this run was busy and is waiting on the
        // session's `settled` promise. Keep this check as a recovery path for a
        // missed/delayed bus event and for results committed at the run boundary.
        // Interactive path only; headless already drained its sub-agents inside
        // engine.run before returning.
        this.maybeWakeIdleSession(sid);
      } catch (err) {
        if (start.signal.aborted) {
          cancelledBeforeQueue();
          return;
        }
        this.observeRunBoundary(sid, "error");
        const code =
          err instanceof ArchivedSessionError
            ? ErrorCodes.SessionArchived
            : err instanceof ModelSelectionError
              ? ErrorCodes.InvalidParams
              : ErrorCodes.InternalError;
        this.transport.send(createErrorResponse(req.id, code, (err as Error).message));
        if (err instanceof ArchivedSessionError) return;
        // Even on a failed run the session goes idle — re-check so a background
        // completion that landed during the failed run isn't orphaned.
        this.maybeWakeIdleSession(sid);
      }
    } finally {
      acceptance.close();
      releaseStart();
      this.runStarts.delete(start);
    }
  }

  private async handleRunLegacy(req: RpcRequest, clientTools?: PreparedClientTools): Promise<void> {
    if (this.running) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.Overloaded, "Agent is already running"),
      );
      return;
    }

    const params = (req.params ?? {}) as unknown as RunParams;
    const inputError = this.validateRunInput(params);
    if (inputError) {
      this.transport.send(createErrorResponse(req.id, ErrorCodes.InvalidParams, inputError));
      return;
    }
    if (params.requireUnarchived) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "requireUnarchived needs a session manager",
        ),
      );
      return;
    }
    let registeredRunTools: ReturnType<PreparedClientTools> | undefined;
    if (typeof params.sessionId === "string" && params.sessionId.length > 0) {
      const approvalRegistration = this.approvalRouter.register(
        params.sessionId,
        this.connectionId,
      );
      if (!approvalRegistration.ok) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.Overloaded,
            `Session ${params.sessionId} is owned by another connection`,
          ),
        );
        return;
      }
      registeredRunTools = clientTools?.(approvalRegistration.target);
    }
    if (params.cwd !== undefined && (typeof params.cwd !== "string" || params.cwd.length === 0)) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "cwd must be a non-empty string"),
      );
      return;
    }

    if (params.permissionMode !== undefined) {
      const mode = params.permissionMode;
      if (!isValidPermissionMode(mode)) {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InvalidParams, `invalid permission mode: ${mode}`),
        );
        return;
      }
      this.legacyEngine!.setPermissionMode(mode);
      // setRuntimeBypass / setInPlanMode singletons were removed in T4/T5;
      // Engine.setPermissionMode now keeps this.permissionMode + this.planMode
      // in sync and tools read them via ToolContext.permissionMode/planMode.
    }

    if (params.model !== undefined) {
      if (typeof params.model !== "string" || params.model.length === 0) {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InvalidParams, "model must be a non-empty string"),
        );
        return;
      }
      try {
        this.legacyEngine!.switchModel(params.model);
      } catch (err) {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InvalidParams, (err as Error).message),
        );
        return;
      }
    }

    this.running = true;
    this.abortController = new AbortController();
    this.notify(Methods.Status, { status: "running" });

    const acceptance = runAcceptance(params, req.id, (payload) =>
      this.notify(Methods.RunAccepted, payload),
    );
    const streamToClient = (raw: StreamEvent) => {
      const event = withRunTrigger(raw, "user");
      acceptance.observe(event);
      this.notify(Methods.StreamEvent, {
        sessionId: params.sessionId ?? "",
        requestId: req.id,
        event,
      });
    };

    // TodoWrite emits task_update directly through ToolContext.streamCallback;
    // no module singleton wiring needed anymore.

    // Snapshot the controller for the catch block — `this.abortController`
    // is nulled in the `finally`, so by the time we'd want to check
    // `signal.aborted` below it's already gone.
    const runController = this.abortController!;
    try {
      const displayText = typeof params.displayText === "string" ? params.displayText.trim() : "";
      if (displayText && !needsInputAdmission(params)) {
        streamToClient({
          type: "session_user_message",
          text: displayText,
          ...(typeof params.clientMessageId === "string"
            ? { clientMessageId: params.clientMessageId }
            : {}),
        });
      }
      acceptance.queued();
      const result = await this.legacyEngine!.run(params.task, {
        ...runOptions(params, () =>
          params.sessionId ? this.legacyEngine!.getGoal(params.sessionId) : undefined,
        ),
        cwd: params.cwd,
        registeredRunTools,
        ...(registeredRunTools ? { approvalRouter: this.approvalRouter } : {}),
        workspaceContext: params.workspaceContext,
        sessionId: params.sessionId,
        displayText: displayText || undefined,
        echoOnAdmission: !!displayText && needsInputAdmission(params),
        injected: params.injected === true,
        signal: runController.signal,
        onStream: streamToClient,
        clientMessageId:
          typeof params.clientMessageId === "string" ? params.clientMessageId : undefined,
        operationBatchToken:
          typeof params.operationBatchToken === "string" ? params.operationBatchToken : undefined,
        attachments: Array.isArray(params.attachments) ? params.attachments : undefined,
        permissionMode: params.permissionMode,
        sandboxMode: params.sandboxMode,
        allowBackgroundShells: params.allowBackgroundShells,
        planMode: params.planMode,
        behaviorMode: params.behaviorMode,
        toolAllowlist: params.toolAllowlist,
        skillAllowlist: params.skillAllowlist,
        ephemeral: params.ephemeral,
        profileParams: params.profileParams,
        workspaceProfile: params.workspaceProfile,
        profileChoice: params.profileChoice,
        permissionCeiling: params.permissionCeiling,
        sessionBrief: params.sessionBrief,
        sessionMessagePlan: params.sessionMessagePlan,
        sessionMessageTargets: params.sessionMessageTargets,
        petRuntimeContext: params.petRuntimeContext,
        petWorkspaces: params.petWorkspaces,
        kind: params.kind,
      });

      const runResult: RunResult = {
        text: result.text,
        reason: result.reason,
        ...(result.completionKind ? { completionKind: result.completionKind } : {}),
        ...(result.backgroundWaitId ? { backgroundWaitId: result.backgroundWaitId } : {}),
        ...(result.modelStop ? { modelStop: result.modelStop } : {}),
        ...(result.modelFailure === "quota" ? { modelFailure: result.modelFailure } : {}),
        sessionId: result.sessionId,
        turnCount: result.turnCount,
        usage: result.usage,
        ...(result.runId ? { runId: result.runId } : {}),
        ...(result.replayed ? { replayed: result.replayed } : {}),
        ...(result.extensions ? { extensions: result.extensions } : {}),
        petWorkDelegation: result.petWorkDelegation,
      };

      this.transport.send(createResponse(req.id, runResult));
    } catch (err) {
      // ESC / Stop path. If the user cancelled, the engine's
      // in-flight LLM call or Bash spawn rejects with an AbortError
      // that bubbles up here. Don't surface it as InternalError —
      // the user already knows they pressed stop; clients should
      // just clear busy.
      const errName = (err as { name?: string }).name;
      const aborted =
        runController.signal.aborted || errName === "AbortError" || errName === "APIUserAbortError";
      if (aborted) {
        const cancelledResult: RunResult = {
          text: "",
          reason: "aborted_streaming",
          sessionId: params.sessionId ?? "",
          turnCount: 0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
        this.transport.send(createResponse(req.id, cancelledResult));
      } else {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message),
        );
      }
    } finally {
      acceptance.close();
      this.running = false;
      this.abortController = null;
      this.notify(Methods.Status, { status: "ready" });
    }
  }

  // ─── Approve ────────────────────────────────────────────────────

  /** Strict hosts accept a decision only from the exact route that owns it. */
  private matchesPendingRoute(params: Partial<ApprovalRouteTarget> & { requestId?: string }) {
    const pending =
      params.requestId === undefined
        ? undefined
        : this.pendingApprovalTargets.get(params.requestId);
    return (
      pending !== undefined &&
      params.connectionId === this.connectionId &&
      params.sessionId === pending.sessionId &&
      params.connectionId === pending.connectionId &&
      params.generation === pending.generation &&
      this.approvalRouter.matches(pending)
    );
  }

  private async handleApprove(req: RpcRequest): Promise<void> {
    const params = (req.params ?? {}) as unknown as ApproveParams & Partial<ApprovalRouteTarget>;

    if (this.strictApprovalRouting && !this.matchesPendingRoute(params)) {
      const stillPending = this.pendingApprovalTargets.has(params.requestId);
      this.transport.send(approvalRouteMismatch(req.id, stillPending));
      return;
    }

    // ChatSessionManager path: approvals are scoped by (sessionId, requestId).
    // Never fall back from a session-tagged response to the legacy global map:
    // a stale/misrouted UI response must fail closed instead of resolving a
    // pending prompt from another session.
    if (this.chatManager && typeof params.sessionId === "string") {
      const s = this.chatManager.get(params.sessionId);
      if (!s) {
        const message = `No such session: ${params.sessionId}`;
        this.transport.send(approvalNotPending(req.id, message, ErrorCodes.SessionClosed));
        return;
      }
      const entry = s.pendingApprovals.get(params.requestId);
      if (!entry) {
        const message = `No pending approval for session ${params.sessionId}: ${params.requestId}`;
        this.transport.send(approvalNotPending(req.id, message));
        return;
      }
      this.decisions.decidedOn(params.requestId, decisionSurface(params.decidedOn));
      if (entry.metadata.expiresAt !== undefined && Date.now() >= entry.metadata.expiresAt) {
        if (entry.metadata.kind === "internal") {
          this.retireSessionApproval(s, params.requestId, "expired");
          entry.resolve(internalCancellation("timed_out", "host operation timed out"));
        } else {
          this.finishSessionUserDecision(
            s,
            params.requestId,
            {
              approved: false,
              failure: "timed_out",
              reason:
                "The confirmation deadline expired without an answer. No permission was granted.",
            },
            "expired",
          );
        }
        this.transport.send(approvalNotPending(req.id, "This confirmation has expired"));
        return;
      }
      if (entry.metadata.asynchronous) {
        if (entry.submitting) {
          this.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.InvalidParams,
              "This answer is already being submitted",
            ),
          );
          return;
        }
        const decision = params.decision;
        const answer =
          typeof decision === "string"
            ? decision
            : decision && typeof decision === "object" && decision.approved
              ? decision.answer
              : undefined;
        if (answer !== undefined && (typeof answer !== "string" || !answer.trim())) {
          this.transport.send(
            createErrorResponse(req.id, ErrorCodes.InvalidParams, "A non-empty answer is required"),
          );
          return;
        }
        if (decision && typeof decision === "object" && decision.approved && answer === undefined) {
          this.transport.send(
            createErrorResponse(req.id, ErrorCodes.InvalidParams, "An answer is required"),
          );
          return;
        }
        entry.submitting = true;
        try {
          const admitted = entry.resolve(decision);
          if (admitted) await admitted;
          if (s.pendingApprovals.get(params.requestId) !== entry) {
            throw new Error("Question was cancelled before the answer was accepted");
          }
          this.retireSessionApproval(s, params.requestId, "resolved");
          this.notifyDecisionResolved(
            {
              connectionId: this.connectionId,
              sessionId: params.sessionId,
              generation: entry.metadata.routeGeneration,
              requestId: params.requestId,
            },
            decision,
            "resolved",
          );
          this.transport.send(createResponse(req.id, { ok: true }));
        } catch (error) {
          this.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.InternalError,
              error instanceof Error ? error.message : String(error),
            ),
          );
        } finally {
          entry.submitting = false;
        }
        return;
      }
      s.pendingApprovals.delete(params.requestId);
      this.observeApprovalTransition(entry.metadata, "resolved");
      this.pendingApprovalTargets.delete(params.requestId);
      this.clearApprovalTimer(params.requestId);
      entry.resolve(params.decision);
      this.transport.send(createResponse(req.id, { ok: true }));
      return;
    }

    // Legacy path
    const resolve = this.pendingApprovals.get(params.requestId);
    if (!resolve) {
      this.transport.send(approvalNotPending(req.id, `No pending approval: ${params.requestId}`));
      return;
    }

    const deadline = this.approvalDeadlines.get(params.requestId);
    if (deadline !== undefined && Date.now() >= deadline) {
      this.pendingApprovals.delete(params.requestId);
      this.pendingApprovalTargets.delete(params.requestId);
      this.clearApprovalTimer(params.requestId);
      resolve({ approved: false, failure: "timed_out", reason: "approval timed out" });
      this.transport.send(approvalNotPending(req.id, "This confirmation has expired"));
      return;
    }

    this.pendingApprovals.delete(params.requestId);
    this.pendingApprovalTargets.delete(params.requestId);
    this.clearApprovalTimer(params.requestId);
    resolve(params.decision);
    this.transport.send(createResponse(req.id, { ok: true }));
  }

  // ─── Cancel ─────────────────────────────────────────────────────

  private handleCancel(req: RpcRequest): void {
    handleCancelRequest(req, {
      scopedInputs: this.scopedInputs,
      transport: this.transport,
      chatManager: this.chatManager,
      cancelRunStarts,
      cancelBackgroundPark: (sessionId, origin) =>
        this.backgroundPark?.revoke(sessionId, origin) ?? false,
      cancelSessionApprovals: (session) =>
        this.cancelSessionApprovals(session, { keepDetached: true }),
      releaseGoal: (sessionId, session) => {
        if (session) session.engine.releaseGoalDriver?.(sessionId);
        else return releaseStoredGoal(this.diskSessions(), sessionId);
      },
      cancelLegacyRun: () => {
        if (!this.running || !this.abortController) return false;
        this.abortController.abort();
        for (const resolve of this.pendingApprovals.values()) {
          resolve({ approved: false, failure: "cancelled", reason: "cancelled" });
        }
        this.pendingApprovals.clear();
        this.clearAllApprovalTimers();
        return true;
      },
    });
  }

  /**
   * Extend a running goal's turn/budget ceilings mid-run (TODO 3.1). Routed to
   * a specific session (multi-session path). Returns the resulting effective
   * limits, or an error if no session / no active run.
   */
  private handleGoalExtend(req: RpcRequest): void {
    const outcome = goalExtendOutcome(
      req.params,
      (sessionId) => this.chatManager?.get(sessionId),
      this.legacyEngine,
    );
    this.transport.send(
      outcome.ok
        ? createResponse(req.id, { ok: true, limits: outcome.limits })
        : createErrorResponse(req.id, outcome.code, outcome.message),
    );
  }

  /** Reject destructive Goal controls owned by a different TCP connection. */
  private authorizeGoalControl(req: RpcRequest, sessionId: string): boolean {
    if (!this.strictApprovalRouting) return true;
    const owner = this.approvalRouter.current(sessionId);
    if (!owner || owner.connectionId === this.connectionId) return true;
    this.transport.send(
      createErrorResponse(
        req.id,
        ErrorCodes.Overloaded,
        `Session ${sessionId} is owned by another connection`,
      ),
    );
    return false;
  }

  /** Start a fully rebuilt Goal run for an idle or goal-less in-flight session. */
  private async queueGoalResumeTurn(
    sessionId: string,
    goal: import("../goal/lifecycle.js").GoalConfig,
    existing?: import("./chat-session.js").ChatSession,
    unasked: { interrupted?: boolean; continues?: boolean } = {},
  ): Promise<{ completion: Promise<boolean> } | null> {
    if (!this.chatManager) return null;
    return queueGoalResume({
      sessionId,
      goal,
      existing,
      ...unasked,
      admit: this.admitBackground,
      manager: this.chatManager,
      wire: (session) => this.wireInteractiveSession(session, sessionId),
      // A resident Engine keeps its own workspace unless a host decides it.
      resolveWorkspace: async (session) =>
        existing && !this.workspaceBridgeEnabled
          ? {}
          : this.resolveSessionTurnWorkspace(session, sessionId),
      onStream: (event: StreamEvent) => {
        this.observeSessionStream(sessionId, event);
        this.notify(Methods.StreamEvent, { sessionId, event });
      },
      approvalRouter: this.approvalRouter,
      onEnd: () => this.observeRunBoundary(sessionId, "end"),
    });
  }

  private reconcileFailedGoalResume(
    sessionId: string,
    goal: import("../goal/lifecycle.js").GoalConfig,
    claimedOwner: ApprovalRouteTarget | null,
    error: unknown,
  ): void {
    const patch = {
      paused: true,
      pauseReason: "start_failed" as const,
      expectedGoalId: goal.goalId,
      expectedRevision: goal.revision,
    };
    const live = this.chatManager?.get(sessionId);
    const rolledBack = live
      ? live.updateGoal(patch)
      : this.updateActiveGoalOnDisk?.(sessionId, patch);
    const authoritative = rolledBack ?? live?.getGoal() ?? this.readActiveGoalFromDisk?.(sessionId);
    if (authoritative) {
      this.notify(Methods.StreamEvent, {
        sessionId,
        event: {
          type: "goal_updated",
          goalId: authoritative.goalId,
          revision: authoritative.revision,
          objective: authoritative.objective,
          paused: authoritative.paused === true,
        },
      });
    }
    if (rolledBack && claimedOwner && this.approvalRouter.matches(claimedOwner)) {
      this.approvalRouter.release(sessionId, this.connectionId, "goal resume turn was not queued");
    }
    const detail = error instanceof Error ? error.message : String(error);
    logger.warn("goal.resume_turn_not_queued", {
      sessionId,
      goalId: goal.goalId,
      revision: goal.revision,
      error: detail,
    });
    this.notify(Methods.StreamEvent, {
      sessionId,
      event: {
        type: "error",
        error: `Goal resume could not start (${detail}); ${rolledBack ? "the Goal was paused again" : "Goal state changed before rollback"}`,
      },
    });
  }

  /** Edit or pause/resume a persisted goal without replacing its identity. */
  private async handleGoalUpdate(req: RpcRequest): Promise<void> {
    const params = (req.params ?? {}) as unknown as GoalUpdateParams;
    if (typeof params.sessionId !== "string" || !params.sessionId) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "sessionId is required"),
      );
      return;
    }
    if (params.objective === undefined && params.paused === undefined) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "objective or paused is required"),
      );
      return;
    }
    if (params.objective !== undefined && typeof params.objective !== "string") {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "objective must be a string"),
      );
      return;
    }
    if (params.objective !== undefined && !params.objective.trim()) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "objective must not be blank"),
      );
      return;
    }
    if (params.paused !== undefined && typeof params.paused !== "boolean") {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "paused must be boolean"),
      );
      return;
    }
    if (typeof params.expectedGoalId !== "string" || !params.expectedGoalId) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "expectedGoalId is required and must be a non-empty string",
        ),
      );
      return;
    }
    if (
      typeof params.expectedRevision !== "number" ||
      !Number.isInteger(params.expectedRevision) ||
      params.expectedRevision < 1
    ) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "expectedRevision is required and must be a positive integer",
        ),
      );
      return;
    }
    const patch = {
      objective: params.objective,
      paused: params.paused,
      expectedGoalId: params.expectedGoalId,
      expectedRevision: params.expectedRevision,
    };
    const session = this.chatManager?.get(params.sessionId);
    const interrupted = params.interrupted === true;
    if (
      interrupted &&
      // Nobody asked for this turn: it only replaces a run or wait that a dead
      // process left behind. A result that did arrive wakes the session itself.
      (!this.chatManager ||
        session?.isBusy() === true ||
        hasPendingRunStarts(this.chatManager, params.sessionId) ||
        this.wakeupsInFlight.has(params.sessionId) ||
        this.notificationMailbox.hasWakeableResults(params.sessionId) ||
        (this.backgroundPark?.status(params.sessionId) ?? "inactive") !== "inactive" ||
        !isCutOffGoalVersion(this.diskSessions(), params.sessionId, params))
    ) {
      this.transport.send(createResponse(req.id, { ok: true, updated: false }));
      return;
    }
    const beforeGoal =
      session?.getGoal?.() ??
      this.legacyEngine?.getGoal(params.sessionId) ??
      this.readActiveGoalFromDisk?.(params.sessionId);
    const resumeInPlace = session?.canResumeGoalInPlace?.() === true;
    // `paused:false` is also an explicit kick for an unpaused-but-idle Goal
    // left behind by ESC, a model failure, or worker restart. A live Goal run
    // consumes the update in place and must not enqueue a duplicate turn.
    const driveRequested = !!beforeGoal && params.paused === false && !resumeInPlace;
    if (!this.authorizeGoalControl(req, params.sessionId)) return;
    if (driveRequested && !this.chatManager) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          "Goal resume requires a multi-session host that can schedule a continuation turn",
        ),
      );
      return;
    }
    let claimedResumeOwner: ApprovalRouteTarget | null = null;
    if (
      this.strictApprovalRouting &&
      driveRequested &&
      !this.approvalRouter.current(params.sessionId)
    ) {
      const registration = this.approvalRouter.register(params.sessionId, this.connectionId);
      if (!registration.ok) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.Overloaded,
            `Session ${params.sessionId} is owned by another connection`,
          ),
        );
        return;
      }
      claimedResumeOwner = registration.target;
    }
    const goal = session
      ? session.updateGoal(patch)
      : this.legacyEngine
        ? this.legacyEngine.updateGoal(params.sessionId, patch)
        : this.updateActiveGoalOnDisk?.(params.sessionId, patch);
    if (!goal) {
      if (claimedResumeOwner && this.approvalRouter.matches(claimedResumeOwner)) {
        this.approvalRouter.release(
          params.sessionId,
          this.connectionId,
          "goal resume CAS did not apply",
        );
      }
      // A missing/stale goal is an ordinary optimistic-concurrency miss, not a
      // malformed request. Keep it in the result channel so Desktop, TUI and
      // the no-worker fallback share one contract.
      this.transport.send(createResponse(req.id, { ok: true, updated: false }));
      return;
    }
    this.notify(Methods.StreamEvent, {
      sessionId: params.sessionId,
      event: {
        type: "goal_updated",
        ...(goal.goalId ? { goalId: goal.goalId } : {}),
        ...(goal.revision ? { revision: goal.revision } : {}),
        ...(goal.setAtMs ? { setAtMs: goal.setAtMs } : {}),
        objective: goal.objective,
        paused: goal.paused === true,
      },
    });
    this.transport.send(
      createResponse(req.id, {
        ok: true,
        updated: true,
        goal: goal.objective,
        ...(goal.goalId ? { goalId: goal.goalId } : {}),
        ...(goal.revision ? { revision: goal.revision } : {}),
        paused: goal.paused === true,
      }),
    );
    if (driveRequested) {
      const continues = params.continues === true;
      void this.queueGoalResumeTurn(params.sessionId, goal, session, { interrupted, continues })
        .then((ticket) => {
          if (!ticket) {
            this.reconcileFailedGoalResume(
              params.sessionId,
              goal,
              claimedResumeOwner,
              "session is unavailable or headless",
            );
            return;
          }
          void ticket.completion.catch((err) => {
            this.reconcileFailedGoalResume(params.sessionId, goal, claimedResumeOwner, err);
          });
        })
        .catch((err) => {
          this.reconcileFailedGoalResume(params.sessionId, goal, claimedResumeOwner, err);
        });
    }
  }

  /**
   * Clear a session's persisted active goal (CC /goal clear). Routes to the
   * named session, falling back to the legacy single engine (mirrors
   * handleGoalExtend / handleCancel's dual path). Returns { ok, cleared }.
   */
  private handleGoalClear(req: RpcRequest, deleteAlias = false): void {
    const params = (req.params ?? {}) as {
      sessionId?: string;
      expectedGoalId?: string;
      expectedRevision?: number;
    };
    if (typeof params.sessionId !== "string" || !params.sessionId) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "sessionId is required"),
      );
      return;
    }
    const conditional =
      deleteAlias || params.expectedGoalId !== undefined || params.expectedRevision !== undefined;
    if (
      conditional &&
      (typeof params.expectedGoalId !== "string" ||
        !params.expectedGoalId ||
        typeof params.expectedRevision !== "number" ||
        !Number.isInteger(params.expectedRevision) ||
        params.expectedRevision < 1)
    ) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InvalidParams,
          `${deleteAlias ? "goalDelete" : "goalClear"} requires expectedGoalId and a positive expectedRevision`,
        ),
      );
      return;
    }
    if (!this.authorizeGoalControl(req, params.sessionId)) return;
    const expected = conditional
      ? { goalId: params.expectedGoalId, revision: params.expectedRevision }
      : undefined;
    const session =
      this.chatManager && typeof params.sessionId === "string"
        ? this.chatManager.get(params.sessionId)
        : undefined;
    if (!session && !this.legacyEngine && !this.clearActiveGoalOnDisk) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.SessionClosed,
          params.sessionId ? `No such session: ${params.sessionId}` : "sessionId is required",
        ),
      );
      return;
    }
    const clearingGoal = session
      ? session.getGoal?.()
      : params.sessionId
        ? (this.legacyEngine?.getGoal(params.sessionId) ??
          this.readActiveGoalFromDisk?.(params.sessionId))
        : undefined;
    const clearingState = (
      session?.engine?.getSessionManager?.() ??
      this.legacyEngine?.getSessionManager?.() ??
      this.diskSessions()
    ).readSessionState(params.sessionId);
    const cleared = session
      ? session.clearGoal(expected)
      : params.sessionId
        ? (this.legacyEngine?.clearGoal(params.sessionId, expected) ??
          this.clearActiveGoalOnDisk?.(params.sessionId, expected) ??
          false)
        : false;
    if (cleared && typeof params.sessionId === "string" && params.sessionId.length > 0) {
      const event: StreamEvent = {
        type: "goal_cleared",
        ...(clearingState?.runId ? { runId: clearingState.runId } : {}),
        ...(clearingState?.clientMessageId
          ? { clientMessageId: clearingState.clientMessageId }
          : {}),
        ...(clearingGoal?.goalId ? { goalId: clearingGoal.goalId } : {}),
        ...(clearingGoal?.revision ? { revision: clearingGoal.revision } : {}),
      };
      this.observeSessionStream(params.sessionId, event);
      this.notify(Methods.StreamEvent, {
        sessionId: params.sessionId,
        event,
      });
    }
    this.transport.send(
      createResponse(req.id, deleteAlias ? { ok: true, deleted: cleared } : { ok: true, cleared }),
    );
  }

  /**
   * Read a session's persisted active goal so the host can re-surface the goal
   * block + Cancel button on session load. A persistent goal lives only in
   * state.goalLifecycle and is never replayed from the transcript, so a reloaded
   * (or disk-rebuilt) session has no other way to learn it. Prefers a live
   * chatManager session, else falls through to a disk read (readActiveGoalFromDisk
   * in worker mode, or the legacy engine's disk read in single-engine mode) — the
   * bug case is an aborted/reloaded session that is NOT live. Returns { ok, goal } where goal
   * is the objective string, or null when there's no goal / unknown session.
   * Never errors on "no goal" — null is the normal "nothing to show" answer.
   */
  private handleGoalGet(req: RpcRequest): void {
    const params = (req.params ?? {}) as { sessionId?: string };
    if (typeof params.sessionId !== "string" || !params.sessionId) {
      // Missing/empty param is InvalidParams, not SessionClosed (no session was
      // ever named) — matches handleSteer/handleUnsteer/handleBackgroundShells.
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "sessionId is required"),
      );
      return;
    }
    // Prefer the live session; otherwise read straight off disk. The goal we
    // want to recover belongs to a session that is, by definition of this bug,
    // usually NOT currently live: reopening after restart doesn't create a
    // ChatSession (that only happens on a send), so chatManager.get() misses.
    // In worker (chatManager) mode there is no legacyEngine, so the disk read
    // MUST come from readActiveGoalFromDisk — relying on legacyEngine there
    // silently returned null and the UI goal block never re-surfaced.
    const live = this.chatManager ? this.chatManager.get(params.sessionId) : undefined;
    const goal = live
      ? live.getGoal()
      : (this.readActiveGoalFromDisk?.(params.sessionId) ??
        this.legacyEngine?.getGoal(params.sessionId) ??
        undefined);
    // Goal-level rounds/time live on disk with the goal (settled at run ends).
    const progress = goal ? this.diskSessions().readGoalProgress(params.sessionId) : undefined;
    this.transport.send(createResponse(req.id, goalGetPayload(goal, progress)));
  }

  /**
   * Query/control a session's background shells for the desktop UI panel (TODO
   * 3.2). Reads the singleton BackgroundShellManager directly (shells outlive
   * the run that spawned them, so we don't need a live ChatSession). Actions:
   *   - (default) list  → the session's shells
   *   - output          → full retained output of one shell
   *   - kill            → terminate one shell's process group
   * All scoped by sessionId (manager enforces ownership on output/kill).
   */
  private handleBackgroundShells(req: RpcRequest): void {
    const params = (req.params ?? {}) as {
      sessionId?: string;
      action?: "list" | "output" | "kill";
      shellId?: string;
    };
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || !sessionId) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "sessionId is required"),
      );
      return;
    }
    const action = params.action ?? "list";
    if (action === "list") {
      const shells = backgroundShellManager.listForSession(sessionId);
      this.transport.send(createResponse(req.id, { shells }));
      return;
    }
    if (!params.shellId) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "shellId is required"),
      );
      return;
    }
    if (action === "output") {
      const res = backgroundShellManager.readOutput(params.shellId, "all", sessionId);
      if (!res.ok) {
        this.transport.send(createErrorResponse(req.id, ErrorCodes.InvalidParams, res.error));
        return;
      }
      this.transport.send(createResponse(req.id, { header: res.header, text: res.text }));
      return;
    }
    if (action === "kill") {
      void backgroundShellManager.kill(params.shellId, sessionId).then((res) => {
        if (!res.ok) {
          this.transport.send(createErrorResponse(req.id, ErrorCodes.InvalidParams, res.error));
        } else {
          this.transport.send(createResponse(req.id, { ok: true }));
        }
      });
      return;
    }
    this.transport.send(
      createErrorResponse(req.id, ErrorCodes.InvalidParams, `unknown action: ${action}`),
    );
  }

  // ─── CloseSession ───────────────────────────────────────────────

  private async handleCloseSession(req: RpcRequest): Promise<void> {
    const params = (req.params ?? {}) as unknown as import("./types.js").CloseSessionParams;
    if (!validCloseSessionRequest(req, this.transport)) return;
    if (params.onlyIfIdle === true)
      return closeIdleOutputHistorySession(req, this.transport, {
        manager: this.chatManager,
        mailbox: this.notificationMailbox,
        pendingStarts:
          hasPendingRunStarts(this.chatManager, params.sessionId) ||
          this.wakeupsInFlight.has(params.sessionId) ||
          (this.backgroundPark?.status(params.sessionId) ?? "inactive") !== "inactive",
        closed: () => this.observeSessionClosed(params.sessionId),
      });
    if (this.chatManager) {
      this.backgroundPark?.revoke(params.sessionId);
      cancelRunStarts(this.chatManager, params.sessionId);
      // Its child agents keep running; what they ask for from here on nobody can answer.
      for (const child of this.childHosts.values())
        if (child.route.sessionId === params.sessionId) child.end(PARENT_SESSION_CLOSED);
      const session = this.chatManager.get(params.sessionId);
      if (session) {
        this.cancelSessionApprovals(session, {
          reason: "session closed",
          failure: "session_closed",
        });
      }
      this.approvalRouter.release(params.sessionId, this.connectionId, "session closed");
      await this.chatManager.close(params.sessionId);
      this.observeSessionClosed(params.sessionId);
    }
    // Explicit session teardown — reap that session's background shells
    // (design §6 "session 被显式删除 → killSession"). This is the RPC path
    // (agent/closeSession from the host on delete), distinct from the idle
    // sweeper's idle eviction which must NOT kill (§6). Await teardown so the
    // close RPC is a real deletion barrier for Desktop.
    await backgroundShellManager.killSession(params.sessionId);
    // Drop this session's retained background jobs too (#2/#5): finished jobs
    // are kept for the panel, so explicit teardown is where they're released.
    backgroundJobRegistry.dropForSession(params.sessionId);
    this.transport.send(createResponse(req.id, { ok: true }));
  }

  // ─── Configure ──────────────────────────────────────────────────

  private handleConfigure(req: RpcRequest): void {
    const params = (req.params ?? {}) as unknown as ConfigureParams;
    // Editing an existing SKILL.md does not change its base directory's mtime.
    // A host settings refresh must invalidate the worker's discovery cache too,
    // so Desktop/Hub edits become visible at the next turn without a restart.
    if (params.reloadSettings === true) {
      invalidateSkillCache();
      this.onSettingsReload?.();
    }

    // If a sessionId is present, mutate that specific session's engine
    if (this.chatManager && typeof params.sessionId === "string") {
      const sid = params.sessionId;
      const s = this.chatManager.get(sid);
      if (!s) {
        // Never created, or released by the idle sweeper. The next run() builds
        // it from the Host's own configuration, so this change is lost: say so.
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.SessionNotFound, `Session is not loaded: ${sid}`),
        );
        return;
      }
      if (typeof params.planMode === "boolean") s.engine.setPlanMode(params.planMode);
      if (typeof params.permissionMode === "string") {
        s.engine.setPermissionMode(
          params.permissionMode as NonNullable<EngineConfig["permissionMode"]>,
        );
      }
      if (params.clearModels) {
        this.chatManager.runtime.clearModels();
      }
      if (params.reloadModels) {
        try {
          this.chatManager.runtime.reloadModelsFromSettings();
        } catch (err) {
          this.transport.send(
            createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message),
          );
          return;
        }
      }
      // Per-session model switch — the missing piece that made model changes
      // worker-global (session-isolation research §3). requestModelSwitch
      // applies immediately when idle, defers to the run boundary when busy
      // so it never swaps the model under a running LLM client.
      if (typeof params.model === "string") {
        try {
          const entry = s.requestModelSwitch(params.model);
          this.transport.send(
            createResponse(req.id, {
              ok: true,
              model: entry.model,
              key: entry.key,
              maxContextTokens: entry.maxContextTokens,
            }),
          );
          return;
        } catch (err) {
          this.transport.send(
            createErrorResponse(req.id, ErrorCodes.InvalidParams, (err as Error).message),
          );
          return;
        }
      }
      // Hot-reload disk-default config onto this one session (layer 2).
      if (params.reloadSettings === true) {
        if (!this.settingsReader) {
          this.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.InvalidParams,
              "reloadSettings is not supported by this AgentServer: no settingsReader is wired",
            ),
          );
          return;
        }
        const config = s.engine.getConfig?.();
        const settings = this.settingsReader(config?.cwd, config?.projectTrusted);
        const version = ++this.configVersion;
        const { disabledPlugins } = s.engine.getEffectiveDisabledLists({ reread: true });
        s.engine.refreshRuntimeConfig(diskDefaultsFrom(settings, disabledPlugins), version);
      }
      this.transport.send(createResponse(req.id, { ok: true }));
      return;
    }

    // Global configure — delegate to legacyEngine if available,
    // or to any session's engine from chatManager for settings ops
    const engine = this.legacyEngine ?? this.anyEngine();

    if (params.clearModels) {
      if (this.chatManager) {
        this.chatManager.runtime.clearModels();
      } else {
        this.legacyEngine?.getModelPool().clear();
        this.globalQueryEngine?.getModelPool().clear();
      }
    }

    if (params.reloadModels) {
      try {
        if (this.chatManager) {
          this.chatManager.runtime.reloadModelsFromSettings();
        } else {
          const seen = new Set<Engine>();
          const reload = (target: Engine | null | undefined) => {
            if (!target || seen.has(target)) return;
            seen.add(target);
            target.reloadModelPool();
          };
          reload(this.legacyEngine);
          reload(this.globalQueryEngine);
          if (seen.size === 0) reload(engine);
        }
      } catch (err) {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message),
        );
        return;
      }
    }
    if (params.model !== undefined && engine) {
      try {
        const entry = engine.switchModel(params.model);
        this.transport.send(
          createResponse(req.id, {
            ok: true,
            model: entry.model,
            key: entry.key,
            maxContextTokens: entry.maxContextTokens,
          }),
        );
        return;
      } catch (err) {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InvalidParams, (err as Error).message),
        );
        return;
      }
    }
    if (params.planMode !== undefined && engine) {
      engine.setPlanMode(params.planMode);
    }

    // Config hot-reload layer 2: re-read disk settings once and push the
    // disk-default config patch (+ settings-hook reload + incremental MCP
    // connect) onto every live session. Parallel to reloadModels; no new
    // protocol method. In-flight turns are untouched — refreshRuntimeConfig
    // only mutates this.config, picked up at the next turn boundary.
    if (params.reloadSettings === true) {
      if (!this.settingsReader) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.InvalidParams,
            "reloadSettings is not supported by this AgentServer: no settingsReader is wired",
          ),
        );
        return;
      }
      if (!this.chatManager) {
        // Single-engine host (legacyEngine / anyEngine, no chatManager): there
        // are no sessions to fan out to, but the one engine must still pick up
        // the reload — otherwise we'd report ok:true while silently dropping it.
        // Mirrors how reloadModels/model/planMode above act on `engine`.
        if (engine) {
          const config = engine.getConfig?.();
          const settings = this.settingsReader(config?.cwd, config?.projectTrusted);
          const { disabledPlugins } = engine.getEffectiveDisabledLists({ reread: true });
          engine.refreshRuntimeConfig(
            diskDefaultsFrom(settings, disabledPlugins),
            ++this.configVersion,
          );
        }
        this.transport.send(createResponse(req.id, { ok: true }));
        return;
      }
      const settingsByProject = new Map<string, ValidatedSettings>();
      // The MCP merge folds each session's PROJECT capabilityOverrides (a
      // project-level "on" must override the global disabledPlugins), so the
      // patch is cwd-dependent — compute it per session, not once.
      const perSession: Array<{ apply: (version: number) => void; inputs: unknown }> = [];
      this.chatManager.forEachSession((s) => {
        const { cwd, projectTrusted } = s.engine.getConfig?.() ?? {};
        const project = JSON.stringify([cwd, projectTrusted]);
        let settings = settingsByProject.get(project);
        if (!settings) {
          settings = this.settingsReader!(cwd, projectTrusted);
          settingsByProject.set(project, settings);
        }
        const disabled = s.engine.getEffectiveDisabledLists({ reread: true });
        const patch = diskDefaultsFrom(settings, disabled.disabledPlugins);
        perSession.push({
          apply: (v) => s.engine.refreshRuntimeConfig(patch, v),
          inputs: [patch, disabled, settings.hooks],
        });
      });
      // #6: content short-circuit — keyed on what EVERY session reloads, so a
      // change visible to only one session (e.g. its project's overrides)
      // still propagates while a true no-op skips the reloadHooks churn. The
      // patch leaves out the hooks; those come from the settings and from the
      // plugins that are installed, approved and not switched off.
      const inputs = JSON.stringify([readInstalledPlugins(), ...perSession.map((p) => p.inputs)]);
      if (inputs !== this.lastBroadcastInputs) {
        this.lastBroadcastInputs = inputs;
        const version = ++this.configVersion;
        for (const p of perSession) p.apply(version);
      }
    }

    this.transport.send(createResponse(req.id, { ok: true }));
  }

  // ─── Query ──────────────────────────────────────────────────────

  /**
   * Resolve the Engine that owns a session-scoped query (compact, archive_range,
   * …). With a chatManager: materialize a persisted-but-not-live session on
   * demand, or borrow any live engine when no sessionId is given. Sends the
   * appropriate error response and returns null when the session is
   * closing/closed, unknown, or no engine is available; `label` names the query
   * in the "no engine" message. Domain-neutral — no query-specific literals.
   */
  private async resolveEngineForSessionQuery(
    req: RpcRequest,
    sessionId: string | undefined,
    fallbackEngine: Engine | null | undefined,
    label: string,
  ): Promise<Engine | null> {
    let resolved: Engine | null | undefined = fallbackEngine;

    if (this.chatManager) {
      if (sessionId) {
        if (this.chatManager.isUnavailable(sessionId)) {
          this.transport.send(
            createErrorResponse(
              req.id,
              ErrorCodes.SessionClosed,
              `Session is closing or closed: ${sessionId}`,
            ),
          );
          return null;
        }
        let session = this.chatManager.get(sessionId);
        if (!session) {
          const probeEngine = this.anyEngine();
          if (!probeEngine?.sessionExistsOnDisk(sessionId)) {
            this.transport.send(
              createErrorResponse(
                req.id,
                ErrorCodes.SessionNotFound,
                `Session not found: ${sessionId}`,
              ),
            );
            return null;
          }
          try {
            session = await this.chatManager.getOrCreate(sessionId, {
              cwd: probeEngine.getSessionManager().readSessionMainRoot(sessionId),
            } as any);
          } catch (err: any) {
            this.transport.send(
              createErrorResponse(req.id, err.code ?? ErrorCodes.InternalError, err.message),
            );
            return null;
          }
        }
        try {
          resolved = label === "compact" || label === "archive_range"
            ? this.chatManager.engineForMaintenance(session)
            : session.engine;
        } catch (err: any) {
          this.transport.send(createErrorResponse(req.id, ErrorCodes.InternalError, err.message));
          return null;
        }
      } else {
        resolved ??= this.anyEngine();
      }
    }

    if (!resolved) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.InternalError,
          `No engine available for ${label} query`,
        ),
      );
      return null;
    }
    return resolved;
  }

  private async handleQuery(req: RpcRequest): Promise<void> {
    const params = (req.params ?? {}) as unknown as QueryParams;
    if (params.type === "permission_profile")
      return this.answerQuery(req, params, this.legacyEngine);
    // Global queries use a detached manager-owned engine; session queries still
    // resolve their exact owner through the unchanged resolver below.
    if (
      !this.legacyEngine &&
      this.chatManager?.hasDynamicComposition &&
      !params.sessionId &&
      (params.type === "tools" || params.type === "hooks" || !builtinQueryHandlers.has(params.type))
    ) {
      return this.chatManager.withQueryComposition(
        () => this.detachedQueryEngine()!,
        (engine) => this.answerQuery(req, params, engine),
      );
    }
    return this.answerQuery(req, params, this.legacyEngine ?? this.detachedQueryEngine());
  }

  private async answerQuery(
    req: RpcRequest,
    params: QueryParams,
    engine: Engine | null,
  ): Promise<void> {
    const handler = builtinQueryHandlers.get(params.type);
    if (handler) {
      const getChatManager = () => this.chatManager;
      return handler(
        {
          engine,
          send: (message) => this.transport.send(message),
          resolveEngine: (request, sessionId, fallback, label) =>
            this.resolveEngineForSessionQuery(request, sessionId, fallback, label),
          // Preserve lazy identity routing: only handlers that used chatManager
          // before extraction evaluate this getter.
          get chatManager() {
            return getChatManager();
          },
          hiddenSessionKinds: this.hiddenSessionKinds,
          allowUsageAggregation: this.allowUsageAggregation,
          notify: (method, payload) => this.notify(method, payload),
        },
        req,
        params,
      );
    }
    const capability = engine
      ? await engine.queryCapability(params.type, params as unknown as Record<string, unknown>)
      : { handled: false as const };
    if (capability.handled) {
      this.transport.send(createResponse(req.id, { type: params.type, data: capability.data }));
      return;
    }
    this.transport.send(
      createErrorResponse(req.id, ErrorCodes.InvalidParams, `Unknown query type: ${params.type}`),
    );
  }

  // ─── Inject ─────────────────────────────────────────────────────

  private handleInject(req: RpcRequest): void {
    const params = (req.params ?? {}) as unknown as InjectParams;
    if (!params.content || !params.sessionId) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "content and sessionId required"),
      );
      return;
    }
    // In the chatManager path, inject into the session's engine
    if (this.chatManager) {
      if (this.chatManager.isUnavailable(params.sessionId)) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.SessionClosed,
            `Session is closing or closed: ${params.sessionId}`,
          ),
        );
        return;
      }
      const s = this.chatManager.get(params.sessionId);
      if (!s) {
        this.transport.send(
          createErrorResponse(
            req.id,
            ErrorCodes.SessionClosed,
            `No such session: ${params.sessionId}`,
          ),
        );
        return;
      }
      try {
        s.engine.injectContext(params.sessionId, params.content);
        this.transport.send(createResponse(req.id, { ok: true }));
      } catch (err) {
        this.transport.send(
          createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message),
        );
      }
      return;
    }
    try {
      this.legacyEngine!.injectContext(params.sessionId, params.content);
      this.transport.send(createResponse(req.id, { ok: true }));
    } catch (err) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message),
      );
    }
  }

  // ─── Steer ──────────────────────────────────────────────────────
  // Queue a user message into the in-flight run's turn loop (不打断). Unlike
  // Inject (appends an assistant context msg for the NEXT run), Steer feeds a
  // user message to the CURRENT run's next step. No abort, no LLM trigger by
  // itself — the running loop picks it up at its next step boundary.
  private handleSteer(req: RpcRequest): void {
    handleSteerRequest(req, {
      transport: this.transport,
      chatManager: this.chatManager,
      legacyEngine: this.legacyEngine,
    });
  }

  private handleUnsteer(req: RpcRequest): void {
    const params = (req.params ?? {}) as unknown as UnsteerParams;
    if (!params.id || !params.sessionId) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InvalidParams, "id and sessionId required"),
      );
      return;
    }
    if (this.chatManager?.isUnavailable(params.sessionId)) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.SessionClosed,
          `Session is closing or closed: ${params.sessionId}`,
        ),
      );
      return;
    }
    const engine = this.chatManager
      ? this.chatManager.get(params.sessionId)?.engine
      : this.legacyEngine;
    if (!engine) {
      this.transport.send(
        createErrorResponse(
          req.id,
          ErrorCodes.SessionClosed,
          `No such session: ${params.sessionId}`,
        ),
      );
      return;
    }
    try {
      // removed=false means the loop already consumed it — not an error, the
      // host just learns it couldn't be revoked (it will arrive as a bubble).
      const removed = engine.unsteer(params.sessionId, params.id);
      this.transport.send(createResponse(req.id, { ok: true, removed }));
    } catch (err) {
      this.transport.send(
        createErrorResponse(req.id, ErrorCodes.InternalError, (err as Error).message),
      );
    }
  }

  // ─── Client Communication ───────────────────────────────────────

  /**
   * Ask the client to approve a tool operation (legacy single-engine path).
   */
  private requestApprovalFromClient(
    request: ApprovalRequest,
    route?: ApprovalRouteTarget,
    scope?: ChildHostScope,
    options?: ApprovalRequestOptions,
  ): Promise<ApprovalResult> {
    const failure = scope?.failure();
    if (failure) return Promise.resolve({ approved: false, ...failure });
    const signal = options?.signal;
    if (signal?.aborted) return Promise.resolve(withdrawnApproval());
    let withdraw: (() => void) | undefined;
    const asked = new Promise<ApprovalResult>((resolve) => {
      const requestId = nanoid(12);
      const effectiveRoute = route ?? {
        connectionId: this.connectionId,
        sessionId: request.sessionId ?? "",
        generation: 0,
      };
      const sessionId = effectiveRoute.sessionId;
      const session = this.chatManager && sessionId ? this.chatManager.get(sessionId) : undefined;
      // Public tools cannot use __* names. Unknown reserved loopbacks stay
      // private too; only the user-question channel is meant for clients.
      const internal = request.toolName.startsWith("__") && request.toolName !== "__ask_user__";
      const timeoutMs = internal ? AgentServer.APPROVAL_TIMEOUT_MS : USER_DECISION_TIMEOUT_MS;
      const createdAt = Date.now();
      const expiresAt = createdAt + timeoutMs;

      if (this.chatManager && sessionId && !session) {
        resolve({
          approved: false,
          failure: "session_closed",
          reason: `session closed: ${sessionId}`,
        });
        return;
      }

      if (session) {
        const toolName = safeApprovalToolName(request.toolName);
        this.registerSessionApproval(
          session,
          {
            sessionId,
            requestId,
            routeGeneration: effectiveRoute.generation,
            workerGeneration: this.workerGeneration(),
            kind: internal ? "internal" : "tool_approval",
            title: internal ? "内部操作等待" : `等待批准 ${toolName}`,
            toolName,
            riskLevel: request.riskLevel,
            createdAt,
            expiresAt,
            surfaceable: !internal,
          },
          (decision: unknown) => {
            this.decisions.resolved(requestId, decision);
            resolve(decision as ApprovalResult);
          },
          scope,
        );
        if (options?.origin?.detached && signal) {
          const entry = session.pendingApprovals.get(requestId);
          if (entry) entry.detached = true;
        }
      } else {
        this.pendingApprovals.set(requestId, (decision) => {
          this.pendingApprovalTargets.delete(requestId);
          this.clearApprovalTimer(requestId);
          if (!internal) {
            this.notifyDecisionResolved({ ...effectiveRoute, requestId }, decision);
          }
          resolve(decision);
        });
      }
      this.pendingApprovalTargets.set(requestId, { ...effectiveRoute, requestId });
      this.approvalDeadlines.set(requestId, expiresAt);

      const timer = setTimeout(() => {
        const pending = session?.pendingApprovals ?? this.pendingApprovals;
        if (pending.has(requestId)) {
          const entry = session
            ? this.takeSessionApproval(session, requestId, "expired")
            : undefined;
          const legacyResolve = !session ? this.pendingApprovals.get(requestId) : undefined;
          if (!session) pending.delete(requestId);
          this.pendingApprovalTargets.delete(requestId);
          this.clearApprovalTimer(requestId);
          scope?.pending.delete(requestId);
          const decision: ApprovalResult = {
            approved: false,
            failure: "timed_out",
            reason: "approval timed out",
          };
          if (entry) entry.resolve(decision);
          else legacyResolve?.(decision);
        }
      }, timeoutMs);
      this.approvalTimers.set(requestId, timer);

      // Only a prompt a person must answer becomes history; the request's
      // executor names its tool call. Child identity comes from the parent binding.
      // Work that outlives its turn names the run that launched it: by now the
      // active run is another one, or none.
      const runId = scope ? scope.runId : (options?.origin?.runId ?? session?.activeRunId);
      const recorded =
        !!session &&
        !internal &&
        request.toolName !== "__ask_user__" &&
        !session.hostApprovalPolicy &&
        this.decisions.requested(sessionId, requestId, request, {
          runId,
          ...(options?.origin?.toolCallId && { toolCallId: options.origin.toolCallId }),
          ...(scope?.agentId && { agentId: scope.agentId }),
        });
      const item = recorded ? decisionItem({ kind: "approval", requestId, runId }) : undefined;
      this.notify(Methods.ApprovalRequest, {
        connectionId: effectiveRoute.connectionId,
        ...(sessionId ? { sessionId } : {}),
        generation: effectiveRoute.generation,
        requestId,
        expiresAt,
        request,
        ...(options?.requireExplicitApproval && { requireExplicitApproval: true }),
        ...(recorded ? { recorded: true, runId, toolCallId: options?.origin?.toolCallId } : {}),
        ...(scope && { sourceSessionId: scope.sourceSessionId, agentId: scope.agentId }),
        ...(item ? { item } : {}),
      });

      // The asker went away (a delegated worker ended): retire this one card on
      // every client. Unlike a timeout, clients cannot infer it from a deadline.
      withdraw = () => {
        const decision = withdrawnApproval();
        if (session) {
          // The entry's resolver also tells the client the card is resolved.
          this.retireSessionApproval(session, requestId, "cancelled")?.resolve(decision);
          return;
        }
        // The legacy resolver clears its own timer/target and notifies the client.
        const legacyResolve = this.pendingApprovals.get(requestId);
        if (!legacyResolve) return;
        this.pendingApprovals.delete(requestId);
        scope?.pending.delete(requestId);
        legacyResolve(decision);
      };
      signal?.addEventListener("abort", withdraw, { once: true });
    });
    if (!signal) return asked;
    return asked.finally(() => {
      if (withdraw) signal.removeEventListener("abort", withdraw);
    });
  }

  private approvalRouteEnvelope(
    sessionId: string,
    requestId: string,
  ): ApprovalRouteTarget & { requestId: string } {
    const route = this.approvalRouter.current(sessionId);
    const target = {
      ...(route?.connectionId === this.connectionId
        ? route
        : { connectionId: this.connectionId, sessionId, generation: 0 }),
      requestId,
    };
    this.pendingApprovalTargets.set(requestId, target);
    return target;
  }

  /** Register a question without holding a tool call or the current turn open. */
  private requestAskUserAsyncForSession(
    session: ChatSession,
    sessionId: string,
    question: string,
    opts?: import("../tool-system/context.js").AskUserOptions,
  ): Promise<string> {
    const manager = this.chatManager;
    const route = this.approvalRouter.current(sessionId);
    const cancellationEpoch = session.cancellationEpoch;
    const isCurrent = () =>
      !this.disconnected &&
      manager?.get(sessionId) === session &&
      !manager.isUnavailable(sessionId) &&
      session.cancellationEpoch === cancellationEpoch &&
      !session.wasCancelledSinceLastTurn() &&
      !!route &&
      route.connectionId === this.connectionId &&
      this.approvalRouter.matches(route);
    if (!isCurrent()) return Promise.reject(new Error("Question session is no longer active"));

    const requestId = nanoid(12);
    const routeEnvelope = this.approvalRouteEnvelope(sessionId, requestId);
    const createdAt = Date.now();
    const captured = session.captureFollowUpOptions();
    // What the asking turn had, not a later one that ran before the answer.
    captured.permissionMode ??= lastRunPermission(session, sessionId);
    const continuation = continuedTurnOpts(session, captured, this.admitBackground);
    const requestingRun = session.settled;
    const askingRunId = session.activeRunId;
    let answerActive = true;
    session.lastActivityAt = Date.now();
    this.userDecisions.hooks.describe(requestId, { question, header: opts?.header });
    this.registerSessionApproval(
      session,
      {
        sessionId,
        requestId,
        routeGeneration: "generation" in routeEnvelope ? routeEnvelope.generation : undefined,
        workerGeneration: this.workerGeneration(),
        kind: "ask_user",
        title: "可稍后回答的问题",
        createdAt,
        surfaceable: false, // No deadline: answerable until answered, cancelled or closed.
        asynchronous: true,
      },
      (decision) => {
        const result = decision as ApprovalResult;
        const answer =
          typeof decision === "string"
            ? decision
            : result && typeof result === "object" && result.approved
              ? result.answer
              : undefined;
        const hasAnswer = typeof answer === "string" && answer.trim().length > 0;
        // Cancellation and ownership loss retire the card; they are never
        // synthetic user answers and must not restart a stopped session.
        if (!hasAnswer) {
          if (answerActive)
            this.decisions.questionClosed(sessionId, requestId, decision, askingRunId);
          answerActive = false;
          return;
        }
        return deliverAsyncUserAnswer({
          session,
          requestId,
          question,
          answer,
          continuation: { ...continuation, approvalRouter: this.approvalRouter },
          requestingRun,
          isCurrent: () => isCurrent() && answerActive,
          resolveWorkspace: () => this.resolveSessionTurnWorkspace(session, sessionId),
          onStream: (event) => {
            this.observeSessionStream(sessionId, event);
            this.notify(Methods.StreamEvent, { sessionId, event });
          },
          onBoundary: (status) => this.observeRunBoundary(sessionId, status),
          onError: (error) => {
            if (!isCurrent()) return;
            logger.warn("ask_user_async.delivery_failed", {
              sessionId,
              requestId,
              error: String(error),
            });
            this.notify(Methods.StreamEvent, {
              sessionId,
              event: {
                type: "error",
                error: `Could not continue with your answer: ${String(error)}\n\nQuestion: ${question}\nYour answer: ${answer}`,
              },
            });
          },
        });
      },
    );
    const questionOptions = clientQuestionOptions(opts);
    try {
      this.notify(Methods.ApprovalRequest, {
        ...routeEnvelope,
        ...(askingRunId && { runId: askingRunId }),
        request: {
          toolName: "__ask_user__",
          args: { question, ...questionOptions, asynchronous: true, skippable: true },
          description: question,
          riskLevel: "low",
        },
      });
    } catch (error) {
      this.retireSessionApproval(session, requestId, "cancelled");
      return Promise.reject(error);
    }
    opts?.onOutcome?.({ status: "asked", requestId });
    return Promise.resolve(
      `Question displayed (requestId: ${requestId}). No answer has been received. ` +
        "Continue work that does not depend on the answer. The user's reply will arrive as a later user message; silence is not consent.",
    );
  }

  /** A blocking question belongs to its tool and shares one deadline across clients. */
  private requestAskUserForSession(
    session: ChatSession,
    sessionId: string,
    question: string,
    opts?: import("../tool-system/context.js").AskUserOptions,
    scope?: ChildHostScope,
  ): Promise<string> {
    const failure = scope?.failure();
    if (failure) return Promise.resolve(`(question ${failure.failure}: ${failure.reason})`);
    return this.userDecisions.askSession(
      session,
      sessionId,
      question,
      opts,
      (metadata, resolve) => this.registerSessionApproval(session, metadata, resolve, scope),
      scope?.sourceSessionId,
      scope?.agentId,
      scope ? scope.runId : session.activeRunId,
    );
  }

  /**
   * Build a BrowserBridge whose every method routes a browser action to the
   * client over the session's pendingApprovals channel (same as askUser). The
   * client (Electron main) drives the webview via CDP and replies with a JSON
   * result string we parse back into the typed result. On timeout / malformed
   * reply we degrade to a safe error result rather than throwing.
   */
  private makeBrowserBridge(
    session: import("./chat-session.js").ChatSession,
    sessionId: string,
    scope?: ChildHostScope,
  ): import("../tool-system/browser-bridge.js").BrowserBridge {
    return browserActionBridge((request, signal) =>
      this.requestBrowserActionForSession(session, sessionId, request, scope, signal),
    );
  }

  private requestBrowserActionForSession(
    session: import("./chat-session.js").ChatSession,
    sessionId: string,
    request: BrowserActionRequest,
    scope?: ChildHostScope,
    signal?: AbortSignal,
  ): Promise<any> {
    const failure = scope?.failure();
    if (failure)
      return Promise.resolve({ ok: false, failure: failure.failure, detail: failure.reason });
    if (signal?.aborted)
      return Promise.resolve(
        hostLoopbackResult(hostLoopbackFailure("browser action", "cancelled"), "detail"),
      );
    return new Promise((resolve) => {
      const requestId = nanoid(12);
      const routeEnvelope = this.approvalRouteEnvelope(sessionId, requestId);
      const callEnded = () =>
        this.retireSessionApproval(session, requestId, "cancelled")?.resolve(
          internalCancellation("cancelled", "the tool call ended"),
        );
      this.registerSessionApproval(
        session,
        this.internalPendingMetadata(sessionId, requestId, routeEnvelope, "__browser_action__"),
        (decision: unknown) => {
          this.clearApprovalTimer(requestId);
          signal?.removeEventListener("abort", callEnded);
          const result = hostLoopbackResult(
            parseHostLoopbackDecision(decision, "browser action"),
            "detail",
          );
          const unanswered = asInternalCancellation(decision);
          if (!unanswered) return resolve(result);
          const { failure, reason } = unanswered;
          // TIMEOUT tells the tool that the action may have happened all the same.
          resolve(failure === "timed_out" ? { ...(result as object), code: "TIMEOUT" } : result);
          // The host may still be holding the action back, and must drop it now.
          this.notifyDecisionResolved(routeEnvelope, { approved: false, failure, reason });
        },
        scope,
      );

      const timer = setTimeout(
        () =>
          this.retireSessionApproval(session, requestId, "expired")?.resolve(
            internalCancellation("timed_out", "host operation timed out"),
          ),
        AgentServer.APPROVAL_TIMEOUT_MS,
      );
      this.approvalTimers.set(requestId, timer);
      signal?.addEventListener("abort", callEnded, { once: true });

      this.notify(Methods.ApprovalRequest, {
        ...routeEnvelope,
        ...(scope
          ? { childHost: { sourceSessionId: scope.sourceSessionId, bindingId: scope.bindingId } }
          : {}),
        request: {
          toolName: "__browser_action__",
          args: request,
          description: `browser:${request.action}`,
          riskLevel: "low" as const,
        },
      });
    });
  }

  /**
   * Ask the client (Electron main) to inject a cookie credential into the
   * built-in browser. Same pendingApprovals channel as browser actions; main
   * calls restoreCookiesToBrowser and replies with a JSON result string we
   * parse into { ok, count?, error? }. Degrades to ok:false on timeout/malformed.
   */
  private requestCredentialInjectForSession(
    session: import("./chat-session.js").ChatSession,
    sessionId: string,
    credentialId: string,
    credentialScope: "full" | "project" = "full",
    scope?: ChildHostScope,
    expectedApprovalIdentity?: string,
  ): ReturnType<import("../tool-system/context.js").InjectCredentialFn> {
    const failure = scope?.failure();
    if (failure)
      return Promise.resolve({ ok: false, error: `${failure.failure}: ${failure.reason}` });
    return new Promise((resolve) => {
      const requestId = nanoid(12);
      const routeEnvelope = this.approvalRouteEnvelope(sessionId, requestId);
      this.registerSessionApproval(
        session,
        this.internalPendingMetadata(sessionId, requestId, routeEnvelope, "__credential_action__"),
        (decision: unknown) => {
          this.clearApprovalTimer(requestId);
          resolve(
            credentialLoopbackResult(parseHostLoopbackDecision(decision, "credential inject")),
          );
        },
        scope,
      );

      const timer = setTimeout(() => {
        if (session.pendingApprovals.has(requestId)) {
          this.retireSessionApproval(session, requestId, "expired");
          scope?.pending.delete(requestId);
          resolve(credentialLoopbackResult(hostLoopbackFailure("credential inject", "timed_out")));
        }
      }, AgentServer.APPROVAL_TIMEOUT_MS);
      this.approvalTimers.set(requestId, timer);

      this.notify(Methods.ApprovalRequest, {
        ...routeEnvelope,
        ...(scope ? { sourceSessionId: scope.sourceSessionId } : {}),
        request: {
          toolName: "__credential_action__",
          args: {
            action: "injectCookie",
            credentialId,
            credentialScope,
            ...(expectedApprovalIdentity ? { expectedApprovalIdentity } : {}),
          },
          description: `credential:inject:${credentialId}`,
          riskLevel: "low" as const,
        },
      });
    });
  }

  private makeWorkspaceBridge(
    session: import("./chat-session.js").ChatSession,
    sessionId: string,
  ): import("../tool-system/workspace-bridge.js").WorkspaceBridge {
    return {
      resolve: async () => {
        const live = await this.resolveHostSessionWorkspace(session, sessionId);
        if (!live.cwd || !live.projectTrusted) throw new Error("Session workspace not trusted");
        return { cwd: live.cwd, projectTrusted: true, workspaceContext: live.workspaceContext };
      },
      switch: (target) => this.requestWorkspaceSwitchForSession(session, sessionId, target),
    };
  }

  private makePanelBridge(
    session: import("./chat-session.js").ChatSession,
    sessionId: string,
  ): import("../tool-system/panel-bridge.js").PanelHostBridge {
    return {
      list: async () =>
        panelDiscoveryResult(
          await this.requestPanelActionForSession(session, sessionId, "list", {}),
          "panels",
        ),
      open: async (panelId) =>
        panelOpenResult(
          await this.requestPanelActionForSession(session, sessionId, "open", { panelId }),
          panelId,
        ),
      tools: async (panelId) =>
        panelDiscoveryResult(
          await this.requestPanelActionForSession(session, sessionId, "tools", { panelId }),
          "tools",
        ),
      invoke: async (panelId, toolName, args, nativePlugin) =>
        panelInvokeResult(
          await this.requestPanelActionForSession(session, sessionId, "invoke", {
            panelId,
            toolName,
            arguments: args,
            ...(nativePlugin ? { nativePlugin } : {}),
          }),
          panelId,
          toolName,
        ),
    };
  }

  private requestPanelActionForSession(
    session: import("./chat-session.js").ChatSession,
    sessionId: string,
    action: "list" | "open" | "tools" | "invoke",
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    return new Promise((resolve) => {
      const requestId = nanoid(12);
      const routeEnvelope = this.approvalRouteEnvelope(sessionId, requestId);
      this.registerSessionApproval(
        session,
        this.internalPendingMetadata(sessionId, requestId, routeEnvelope, "__panel_action__"),
        (decision: unknown) => {
          this.clearApprovalTimer(requestId);
          resolve(hostLoopbackResult(parseHostLoopbackDecision(decision, "panel action"), "error"));
        },
      );

      const timer = setTimeout(() => {
        if (session.pendingApprovals.has(requestId)) {
          this.retireSessionApproval(session, requestId, "expired");
          resolve(hostLoopbackResult(hostLoopbackFailure("panel action", "timed_out"), "error"));
        }
      }, AgentServer.APPROVAL_TIMEOUT_MS);
      this.approvalTimers.set(requestId, timer);

      this.notify(Methods.ApprovalRequest, {
        ...routeEnvelope,
        request: {
          toolName: "__panel_action__",
          args: { action, ...payload },
          description: `panel:${action}`,
          riskLevel: "low" as const,
        },
      });
    });
  }

  private async requestWorkspaceSwitchForSession(
    session: import("./chat-session.js").ChatSession,
    sessionId: string,
    target: string,
  ): Promise<import("../types.js").SessionWorkspace> {
    const request = workspaceActionLoopback("switch", target);
    return (await this.requestHostLoopback(
      session,
      sessionId,
      request,
    )) as import("../types.js").SessionWorkspace;
  }

  /** The same host authority resolves both dispatched turns and their reply wakeups. */
  /** Host-authoritative workspace for a Core-started turn on an existing Session. */
  private async resolveSessionTurnWorkspace(session: ChatSession, sessionId: string) {
    if (!this.workspaceBridgeEnabled)
      return session.engine.resolveSessionRunWorkspace?.(sessionId) ?? {};
    const workspace = await this.resolveHostSessionWorkspace(session, sessionId);
    this.rememberSessionSlice(sessionId, workspace);
    session.projectTrusted = workspace.projectTrusted;
    return workspace;
  }

  private async resolveHostSessionWorkspace(
    source: ChatSession,
    targetId: string,
  ): Promise<EngineConfigSlice> {
    const registration = this.approvalRouter.register(source.id, this.connectionId);
    if (!registration.ok)
      throw new Error(`source Session ${source.id} is owned by another connection`);
    const request = workspaceActionLoopback("resolve_session_run", targetId);
    const resolved = (await this.requestHostLoopback(source, source.id, request)) as {
      cwd?: unknown;
      workspaceContext?: unknown;
      projectTrusted?: unknown;
    };
    if (
      typeof resolved.cwd !== "string" ||
      !resolved.cwd ||
      typeof resolved.projectTrusted !== "boolean"
    ) {
      throw new Error("host returned an invalid Session workspace");
    }
    const workspaceContext =
      resolved.workspaceContext === undefined
        ? undefined
        : validateWorkspaceContext(resolved.workspaceContext);
    if (
      workspaceContext &&
      canonicalKey(workspacePrimaryRoot(workspaceContext).path) !== canonicalKey(resolved.cwd)
    ) {
      throw new Error("host Session workspace does not match its working directory");
    }
    return { cwd: resolved.cwd, workspaceContext, projectTrusted: resolved.projectTrusted };
  }

  /** Object-replying internal loopback shared by workspace and generic host actions. */
  private requestHostLoopback(
    session: ChatSession,
    sessionId: string,
    { toolName, args, label, description }: HostLoopbackRequest,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const requestId = nanoid(12);
      const routeEnvelope = this.approvalRouteEnvelope(sessionId, requestId);
      this.registerSessionApproval(
        session,
        this.internalPendingMetadata(sessionId, requestId, routeEnvelope, toolName),
        (decision: unknown) => {
          this.clearApprovalTimer(requestId);
          const outcome = parseHostLoopbackDecision(decision, label);
          try {
            resolve(settleObjectHostReply(outcome, label));
          } catch (error) {
            reject(error);
          }
        },
      );

      const timer = setTimeout(() => {
        if (session.pendingApprovals.has(requestId)) {
          this.retireSessionApproval(session, requestId, "expired");
          reject(new Error(hostLoopbackFailure(label, "timed_out").detail));
        }
      }, AgentServer.APPROVAL_TIMEOUT_MS);
      this.approvalTimers.set(requestId, timer);

      try {
        this.notify(Methods.ApprovalRequest, {
          ...routeEnvelope,
          request: { toolName, args, description, riskLevel: "low" as const },
        });
      } catch (error) {
        // Never reached the host: retire the wait now instead of at the timeout.
        this.retireSessionApproval(session, requestId, "cancelled");
        reject(error);
      }
    });
  }

  /** Legacy questions use the same cancellation and deadline contract. */
  private requestAskUserFromClient(
    question: string,
    opts?: import("../tool-system/context.js").AskUserOptions,
  ): Promise<string> {
    return this.userDecisions.askLegacy(question, opts);
  }

  /** A question raised by this Session's own tool call names that call's item. */
  private addressQuestion(params: Record<string, unknown>): Record<string, unknown> {
    const { sessionId, requestId, request, sourceSessionId } = params as {
      sessionId?: string;
      requestId?: string;
      request?: ApprovalRequest;
      sourceSessionId?: string;
    };
    if (!sessionId || !requestId || sourceSessionId || request?.toolName !== "__ask_user__")
      return params;
    const toolCallId = request.args?.toolCallId;
    const item = decisionItem({
      kind: "question",
      requestId,
      runId:
        typeof params.runId === "string"
          ? params.runId
          : this.chatManager?.get(sessionId)?.activeRunId,
      ...(typeof toolCallId === "string" ? { toolCallId } : {}),
    });
    return item ? { ...params, item } : params;
  }

  private notify(method: string, params: Record<string, unknown>, source?: object): void {
    if (method === Methods.ApprovalRequest) params = this.addressQuestion(params);
    publishProtocolNotification(this.outputPublisher, this.transport, method, params, source);
  }

  /**
   * Get any available engine — used for global query/configure ops when
   * chatManager is present but no legacyEngine was supplied. Prefer a live chat
   * session; before the first user turn, lazily build a detached engine through
   * the manager's factory so global UI surfaces (/login, model manager, model
   * selector) can query models/providers without requiring a chat session first.
   */
  private anyEngine(): Engine | null {
    if (!this.chatManager) return null;
    const live = this.chatManager.getAnyLiveEngine();
    if (live) return live;
    return this.detachedQueryEngine();
  }

  /** Neutral engine for truly global queries; never inherits a live project's cwd or policy. */
  private detachedQueryEngine(): Engine | null {
    if (!this.chatManager) return null;
    if (this.globalQueryEngine) return this.globalQueryEngine;
    this.globalQueryEngine = this.chatManager.createDetachedEngine();
    return this.globalQueryEngine;
  }

  // ─── Lifecycle ──────────────────────────────────────────────────

  close(): Promise<void> {
    if (this.closing) return this.closing;
    let resolveClose!: () => void;
    let rejectClose!: (error: unknown) => void;
    this.closing = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    this.backgroundPark?.close();
    this.disconnectTransport("server closing", false);
    // Detach the bg-agent bus subscription first so a final flurry of
    // completions during shutdown can't race the `shutdown` status
    // notify below. Safe to call repeatedly — the unsubscribe is a
    // single-shot Set.delete.
    if (this.bgAgentBusUnsubscribe) {
      try {
        this.bgAgentBusUnsubscribe();
      } catch {
        // swallow
      }
      this.bgAgentBusUnsubscribe = null;
    }

    // Close the host-supplied manager plus every identity-derived manager
    // this server lazily created (the map is empty without a resolveIdentity
    // hook, so the default path closes exactly the base manager as before).
    if (this.baseChatManager) {
      const managers = [this.baseChatManager, ...this.identityManagers.values()];
      for (const manager of managers) {
        manager.forEachSession((session) => {
          this.cancelSessionApprovals(session, {
            reason: "server closing",
            failure: "session_closed",
          });
        });
        // Awaited below after synchronous cancellation/transport teardown.
      }
    }

    // Legacy path cleanup
    if (this.abortController) {
      try {
        this.abortController.abort("server closing");
      } catch {
        // swallow
      }
    }

    for (const [, resolve] of this.pendingApprovals) {
      resolve({ approved: false, failure: "session_closed", reason: "server closing" });
    }
    this.pendingApprovals.clear();
    this.clearAllApprovalTimers();
    this.disconnectedPendingDecisions = this.getPendingDecisionSnapshot();
    this.observeServerClose();
    if (this.hostActivationPending) void this.moduleScope.dispose().catch(() => {});

    const transportErrors: unknown[] = [];
    try {
      this.notify(Methods.Status, { status: "shutdown" });
    } catch (error) {
      transportErrors.push(error);
    }
    this.transportDisconnected = true;
    try {
      this.transport.close();
    } catch (error) {
      transportErrors.push(error);
    }
    void (async () => {
      const results = await Promise.allSettled([
        ...(this.baseChatManager
          ? [this.baseChatManager, ...this.identityManagers.values()].map((manager) =>
              manager.closeAllAsync(),
            )
          : []),
        this.moduleReady,
        ...(typeof this.legacyEngine?.dispose === "function" ? [this.legacyEngine.dispose()] : []),
        ...(typeof this.globalQueryEngine?.dispose === "function"
          ? [this.globalQueryEngine.dispose()]
          : []),
      ]);
      const errors = [
        ...transportErrors,
        ...results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      ];
      try {
        await this.moduleScope.dispose();
      } catch (error) {
        errors.push(error);
      }
      this.disconnectedPendingDecisions = [];
      if (errors.length) throw new AggregateError(errors, "AgentServer shutdown failed");
    })().then(resolveClose, rejectClose);
    void this.closing.catch((error) =>
      logger.warn("agent_server.close_failed", { error: String(error) }),
    );
    return this.closing;
  }

  /** Release only this transport's approval ownership. Safe on socket close
   * even when the ChatSessionManager is shared by other TCP connections. */
  disconnect(reason = "approval connection disconnected"): void {
    this.disconnectTransport(reason, true);
  }

  private disconnectTransport(reason: string, releaseModules: boolean): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.clientTools?.close();
    if (releaseModules) this.transportDisconnected = true;
    if (this.bgAgentBusUnsubscribe) {
      this.bgAgentBusUnsubscribe();
      this.bgAgentBusUnsubscribe = null;
    }
    for (const start of this.runStarts) start.abort();
    const unregister = this.approvalConnectionUnregister;
    this.approvalConnectionUnregister = null;
    if (unregister) {
      this.approvalRouter.deregister(this.connectionId, reason);
    }
    if (releaseModules) {
      this.disconnectedPendingDecisions = this.getPendingDecisionSnapshot();
      this.observeServerClose();
      void this.moduleScope
        .dispose()
        .catch((error) =>
          logger.warn("agent_server.module_dispose_failed", { error: String(error) }),
        );
    }
  }

  /** Resolver-free metadata view for extension projections and protocol snapshots. */
  getPendingDecisionSnapshot(): readonly unknown[] {
    if (this.disconnectedPendingDecisions !== null)
      return structuredClone(this.disconnectedPendingDecisions);
    const entries: unknown[] = [];
    this.forEachObserver("snapshotPendingDecisions", (observer) => {
      const snapshot = observer.snapshotPendingDecisions?.();
      if (snapshot) entries.push(...structuredClone(snapshot));
    });
    return entries;
  }

  /** Host lifecycle generation stamped onto pending-approval metadata. */
  private workerGeneration(): number {
    return this.chatManager?.getLiveSessionSnapshot().generation ?? 0;
  }

  private notifyDecisionResolved(
    route: Partial<ApprovalRouteTarget> & { requestId: string },
    decision: unknown,
    status?: string,
  ): void {
    this.userDecisions.notifyResolved(route, decision, status);
  }

  private finishSessionUserDecision(
    session: ChatSession,
    requestId: string,
    decision: ApprovalResult,
    status: string,
  ): boolean {
    return this.userDecisions.finishSession(session, requestId, decision, status);
  }

  private registerSessionApproval(
    session: ChatSession,
    metadata: PendingApprovalMetadata,
    resolve: (decision: unknown) => void | Promise<void>,
    scope?: ChildHostScope,
  ): void {
    this.userDecisions.register(session, metadata, resolve, scope);
  }

  /** Retire a session wait: its pending entry, route target and timer/deadline. */
  private retireSessionApproval(session: ChatSession, requestId: string, status: string) {
    const entry = this.takeSessionApproval(session, requestId, status);
    this.pendingApprovalTargets.delete(requestId);
    this.clearApprovalTimer(requestId);
    return entry;
  }

  private takeSessionApproval(
    session: ChatSession,
    requestId: string,
    status: string,
  ): import("./chat-session.js").PendingApprovalEntry | undefined {
    const entry = session.pendingApprovals.get(requestId);
    if (!entry) return undefined;
    session.pendingApprovals.delete(requestId);
    this.observeApprovalTransition(entry.metadata, status);
    return entry;
  }

  private internalPendingMetadata(
    sessionId: string,
    requestId: string,
    route: ReturnType<AgentServer["approvalRouteEnvelope"]>,
    toolName: string,
  ): PendingApprovalMetadata {
    const createdAt = Date.now();
    return {
      sessionId,
      requestId,
      routeGeneration: "generation" in route ? route.generation : undefined,
      workerGeneration: this.workerGeneration(),
      kind: "internal",
      title: "内部操作等待",
      toolName,
      createdAt,
      expiresAt: createdAt + AgentServer.APPROVAL_TIMEOUT_MS,
      surfaceable: false,
    };
  }

  private clearApprovalTimer(requestId: string): void {
    this.approvalDeadlines.delete(requestId);
    const timer = this.approvalTimers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      this.approvalTimers.delete(requestId);
    }
  }

  /**
   * Resolve all of a chat session's pending approvals as cancelled and clear
   * any matching server-side approval timers. Used by handleCancel's
   * per-session path so a Stop while a tool is awaiting approval doesn't leave
   * the tool hanging. User decisions and host-loopback operations both retain
   * same-keyed timer entries so cancellation also retires their deadlines.
   */
  private cancelSessionApprovals(
    session: import("./chat-session.js").ChatSession,
    {
      reason = "cancelled",
      status = "cancelled",
      failure = "cancelled",
      keepDetached = false,
    }: {
      reason?: string;
      status?: string;
      failure?: HostLoopbackFailure;
      /** Stopping a run: prompts of background work it did not own stay up. */
      keepDetached?: boolean;
    } = {},
  ): void {
    // Two kinds of entry share this map and they must NOT settle the same way.
    //
    //  - kind "tool_approval": a real permission prompt. `{approved:false}` is
    //    the correct terminal value — the tool call does not proceed.
    //  - kind "internal": an in-flight host-loopback request (Panel / Browser /
    //    workspace / credential). `{approved:false}` here is a lie: it makes a
    //    Stop or a session close indistinguishable from the user pressing Deny,
    //    and the model is told its Panel operation was refused. These get a
    //    cancellation sentinel carrying the real cause instead.
    //
    // Internal entries settle FIRST: they need no user interaction and have a
    // determinate outcome, and draining them before the map is emptied keeps
    // every resolver reachable.
    //
    // Drain in a loop rather than over one snapshot. A resolver — or the
    // observeApprovalTransition hook called synchronously below — may register a
    // NEW pending entry while we are cancelling. Iterating a snapshot and then
    // clear()ing would delete that newcomer without ever settling it, leaving its
    // awaiting tool hung until an outer timeout (its own timer is already gone).
    // The `settled` guard keeps this terminating even if a resolver re-registers
    // the same requestId, and the iteration cap stops a pathological resolver
    // that registers a fresh id every time from spinning forever.
    const settled = new Set<string>();
    for (let pass = 0; session.pendingApprovals.size > 0 && pass < 1000; pass += 1) {
      const entries = [...session.pendingApprovals].filter(
        ([id, entry]) => !settled.has(id) && !(keepDetached && entry.detached),
      );
      if (entries.length === 0) break;
      const ordered = [
        ...entries.filter(([, entry]) => entry.metadata.kind === "internal"),
        ...entries.filter(([, entry]) => entry.metadata.kind !== "internal"),
      ];
      for (const [requestId, entry] of ordered) {
        settled.add(requestId);
        session.pendingApprovals.delete(requestId);
        this.clearApprovalTimer(requestId);
        this.pendingApprovalTargets.delete(requestId);
        this.observeApprovalTransition(entry.metadata, status);
        try {
          entry.resolve(
            entry.metadata.kind === "internal"
              ? internalCancellation(failure, reason)
              : { approved: false, failure, reason },
          );
          if (entry.metadata.asynchronous) {
            this.notifyDecisionResolved(
              {
                connectionId: this.connectionId,
                sessionId: entry.metadata.sessionId,
                generation: entry.metadata.routeGeneration,
                requestId,
              },
              { approved: false, failure, reason },
              status,
            );
          }
        } catch {
          /* a resolver must never break cancel cleanup */
        }
      }
    }
    for (const [id, entry] of session.pendingApprovals)
      if (!keepDetached || !entry.detached) session.pendingApprovals.delete(id);
  }

  private failClosedApprovalTargets(targets: ApprovalRouteTarget[], reason: string): void {
    for (const target of targets) {
      for (const child of this.childHosts.values()) {
        if (
          child.route.connectionId === target.connectionId &&
          child.route.sessionId === target.sessionId &&
          child.route.generation === target.generation
        )
          child.end({ failure: "owner_lost", reason });
      }
      const session = this.chatManager?.get(target.sessionId);
      if (session) {
        this.cancelSessionApprovals(session, {
          reason,
          status: "owner-lost",
          failure: "owner_lost",
        });
        continue;
      }
      for (const [requestId, pending] of this.pendingApprovalTargets) {
        if (
          pending.connectionId !== target.connectionId ||
          pending.sessionId !== target.sessionId ||
          pending.generation !== target.generation
        ) {
          continue;
        }
        const resolve = this.pendingApprovals.get(requestId);
        this.pendingApprovals.delete(requestId);
        this.pendingApprovalTargets.delete(requestId);
        this.clearApprovalTimer(requestId);
        resolve?.({ approved: false, failure: "owner_lost", reason });
      }
    }
  }

  private clearAllApprovalTimers(): void {
    for (const timer of this.approvalTimers.values()) {
      clearTimeout(timer);
    }
    this.approvalTimers.clear();
    this.approvalDeadlines.clear();
  }
}

function isValidPermissionMode(value: unknown): value is PermissionMode {
  return (
    value === "default" ||
    value === "acceptEdits" ||
    value === "dontAsk" ||
    value === "bypassPermissions" ||
    value === "auto" ||
    value === "plan"
  );
}
