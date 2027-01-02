/**
 * Agent protocol — JSON-RPC-style messages for client-server communication.
 *
 * The protocol separates the agent engine (server) from the UI (client).
 * Communication is bidirectional:
 *   Client → Server: requests (run, approve, cancel, configure, query)
 *   Server → Client: notifications (stream events, approval requests)
 *   Server → Client: responses (results of requests)
 */

import type {
  InputAttachmentMeta,
  LegacyPetWorkspaceOption,
  LegacyPetWorkDelegation,
  StreamEvent,
  TokenUsage,
  TerminalReason,
  ApprovalRequest,
  ApprovalResult,
  PermissionMode,
  SessionForkLineage,
  SessionKind,
  SessionProjectBinding,
  SessionWorkspace,
} from "../types.js";
import type { RunBehaviorMode } from "../engine/run-types.js";
import type { SessionMessageTarget } from "../session/session-message.js";

export type PendingApprovalKind = "tool_approval" | "ask_user" | "internal";

/** One server-owned deadline for user decisions across every client surface. */
export const USER_DECISION_TIMEOUT_MS = 10 * 60 * 1000;

/** Resolver-free metadata retained beside a pending approval callback. */
export interface PendingApprovalMetadata {
  /** Child task that originated this request; sessionId remains its parent UI route. */
  sourceSessionId?: string;
  sessionId: string;
  requestId: string;
  routeGeneration?: number;
  workerGeneration: number;
  kind: PendingApprovalKind;
  title: string;
  toolName?: string;
  riskLevel?: "low" | "medium" | "high";
  createdAt: number;
  expiresAt?: number;
  surfaceable: boolean;
  /** A non-blocking question whose answer is delivered as later user input. */
  asynchronous?: boolean;
  /** The user may cancel this question's auto-resolve deadline and keep waiting. */
  keepWaitable?: boolean;
}

// ─── Envelope ───────────────────────────────────────────────────────

export interface RpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: unknown;
  error?: RpcError;
}

export interface RpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type RpcMessage = RpcRequest | RpcResponse | RpcNotification;

// ─── Error Codes ────────────────────────────────────────────────────

export const ErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  // Custom codes
  Overloaded: -32001,
  SessionNotFound: -32002,
  SessionClosed: -32004,
  /**
   * Run was cancelled by the user (ESC / Stop). Clients should treat
   * this as a clean terminal state, not a real error: no banner, no
   * red toast — just clear busy and stop streaming.
   */
  Cancelled: -32005,
  SessionArchived: -32006,
} as const;

// ─── Client → Server Requests ───────────────────────────────────────

// Moved to ../types.ts so the engine never imports up into protocol/.
// Re-exported here because these names are part of the protocol surface.
export type { InputAttachmentKind, InputAttachmentOrigin, InputAttachmentMeta } from "../types.js";

/** Start an agent run with a user task. */
/** UTF-16 offsets of the replaceable user input within a Host-prepared prompt. */
export interface QueuedInputRange {
  start: number;
  end: number;
}

export interface RunParams {
  /** Private Desktop Host creation-receipt request. */
  /** Private worker route. The unattended Host backend owns every approval on this turn. */
  hostApprovalPolicy?: true;
  captureSessionV2Creation?: boolean | string;
  /** Private Host reservation linked to the canonical input record. */
  sessionInputToken?: string;
  /** Host-attested connection for one reserved input only. */
  turnModel?: import("../engine/configured-text-model.js").TurnModelIntent;
  editableQueuedInput?: QueuedInputRange;
  /** Offered only for this turn, subject to a server-owned connection grant. */
  clientTools?: readonly import("./client-tool-contract.js").ClientToolDeclaration[];
  /** Request a private readiness receipt once this run can accept agent/steer. */
  notifySteerReady?: boolean;
  /** Diagnostic origin label only; Hosts author this independently of Panel JSON. */
  modelTraceSource?: string;
  sessionId: string; // required, client-minted
  task: string;
  /** Renderer/mobile project hint. Desktop Main resolves it to authoritative roots. */
  projectId?: string;
  /** Renderer/mobile root hint. Desktop Main resolves it within projectId. */
  rootId?: string;
  /** Trusted host-injected roots. Desktop Main strips any renderer/mobile supplied value. */
  workspaceContext?: import("../workspace/workspace-context.js").WorkspaceContext;
  /**
   * Optional user-facing representation of `task`. The model still receives
   * the full task, while session feeds and transcript replay show this text.
   * Host-owned surfaces use it to hide transport/context envelopes without
   * hiding the user's actual input.
   */
  displayText?: string;
  /** Structured input attachments. Legacy `<codeshell-image>` task blocks remain supported. */
  attachments?: InputAttachmentMeta[];
  /** Stable id for the user's submit intent; duplicate ids are idempotent. */
  clientMessageId?: string;
  /** Private Main-issued Run nonce; Desktop rejects this field on all ordinary inbound paths. */
  operationBatchToken?: string;
  /**
   * Archive the preceding history after this message is durably appended and
   * before its first model call. `clientMessageId` is the exclusive end anchor.
   */
  archiveBeforeCurrentTurn?: {
    fromClientMessageId?: string;
    segmentId?: string;
    /** Host-authored replacement for the archived span; skips the summarizer. */
    summary?: string;
    /**
     * Host-authored replacement used only when the cheap notes rollover is
     * unavailable; avoids a blocking summarizer call before the first reply.
     */
    fallbackSummary?: string;
  };
  /** Desktop host ownership generation for process-local Quick Chat runs. */
  quickChatClaimId?: string;
  /**
   * Host-generated system reminder. Persisted with an injected marker so disk
   * transcript readers hide it as a user bubble while retaining the assistant reply.
   */
  injected?: boolean;
  /** Explicit non-user input. This can only preserve, never lift, a prior Stop. */
  trigger?: "host_message";
  /**
   * Working directory for this run. When omitted, the Engine uses its
   * configured cwd.
   */
  cwd?: string;
  /**
   * Per-run permission mode supplied by desktop/composer UIs.
   * When omitted, the engine keeps its configured default; without one, an
   * existing Session keeps its last run's mode, up to accepting edits.
   */
  permissionMode?: PermissionMode;
  /**
   * Host-imposed narrow-only ceiling for this turn's tool decisions (scheduled
   * tasks resuming a Session). Intersected with the digital human's ceiling;
   * never grants anything.
   */
  permissionCeiling?: PermissionMode;
  /** Host-selected sandbox mode for this turn only; other sandbox restrictions remain. */
  sandboxMode?: import("../tool-system/sandbox/index.js").SandboxMode;
  /** False narrows this turn's policy; true cannot relax an Engine-level prohibition. */
  allowBackgroundShells?: boolean;
  /**
   * Per-run model pool key. Applied after the session exists and before the
   * turn starts, so cold desktop runs don't need a separate pre-run configure
   * request to a worker that has not been spawned yet.
   */
  model?: string;
  /** Explicit reasoning effort for `model`; refused (never dropped) when unsupported. */
  effort?: string;
  /** Host-resolved configured text connection, immutable for this run. */
  configuredModel?: import("../engine/configured-text-model.js").ConfiguredTextModelIntent;
  /**
   * Workspace trust for this run's project (`cwd`), asserted by the host
   * (desktop main from its trust-store) — never by the renderer. When false,
   * the engine withholds the project's own .code-shell settings. Omitted → the
   * host's current decision, then the Session's previous choice. On cold
   * open without a host decision only an explicit refusal is remembered.
   */
  projectTrusted?: boolean;
  /**
   * Per-run plan-mode flag. When true, the Engine enters plan mode for
   * this run; when omitted, the engine keeps its configured default.
   */
  planMode?: boolean;
  /** Named behavior profile for a product-specific per-run interaction mode. */
  behaviorMode?: RunBehaviorMode;
  /**
   * Preset used when creating this run's fresh Session. Host-owned bounded
   * Tasks use this to avoid inheriting the interactive product default.
   */
  preset?: string;
  /** Host-authorized per-run hard tool allowlist. Empty means no tools. */
  toolAllowlist?: string[];
  /** Host-authorized per-run hard Skill allowlist. Empty means no Skills. */
  skillAllowlist?: string[];
  /** Keep a fresh run Session process-local and out of normal Session pickers. */
  ephemeral?: boolean;
  /** Optional fresh-session turn ceiling used by bounded host Tasks. */
  maxTurns?: number;
  /** Optional fresh-session context ceiling used by bounded host Tasks. */
  maxContextTokens?: number;
  /**
   * Generic per-run parameters consumed by the active behavior profile
   * (delivered as non-durable run context; never appended to the task or
   * transcript).
   */
  profileParams?: Record<string, unknown>;
  /** Digital human to bind to this Work Session. */
  workspaceProfile?: string;
  profileChoice?: import("../session/profile-choice.js").ProfileChoice;
  /**
   * Standing brief for this Session, injected as a system section on every run
   * (see SessionState.sessionBrief). Set when a team is summoned; a planned
   * Session has no engine state yet, so the host resends it each turn until the
   * Session persists it.
   */
  sessionBrief?: string;
  sessionMessagePlan?: import("../types.js").SessionState["sessionMessagePlan"];
  /** Closed same-project Session catalog available to SendMessageToSession. */
  sessionMessageTargets?: SessionMessageTarget[];
  /**
   * Host-built bounded Pet world JSON for this invocation. It is delivered as
   * non-durable system context and must never be appended to the user task or
   * transcript. Valid only for an explicitly durable Pet run.
   * @deprecated Compat alias for `profileParams.runtimeContext`.
   */
  petRuntimeContext?: string;
  /**
   * Closed Workspace choices exposed to Mimi's DelegateWork tool.
   * @deprecated Compat alias for `profileParams.workspaces`.
   */
  petWorkspaces?: LegacyPetWorkspaceOption[];
  /** Durable classification used only when creating a new session. */
  kind?: SessionKind;
  /**
   * Require the target session to already exist on disk. When true and the
   * session is absent, the run is rejected with `SessionNotFound` instead of
   * silently creating a fresh empty session. Used by cron "continue this
   * conversation" jobs: if the user deleted the target session, the job must
   * fail loudly (so it can be auto-disabled) rather than run its prompt against
   * a blank context. Omitted/false → the normal resume-or-create behavior.
   */
  requireExisting?: boolean;
  /** With requireExisting, refuse archived targets at admission and when the queued turn starts. */
  requireUnarchived?: boolean;
  /**
   * Goal mode for this run. When set, the engine runs loop-until-done:
   * on each natural completion a GoalStopHook judges whether this goal is
   * met and re-prompts if not (bounded). Orthogonal to permissionMode.
   *
   * Accepts a bare objective string or a full GoalConfig (objective +
   * optional token/time budgets). Normalized at the engine run boundary.
   */
  goal?: string | import("../goal/lifecycle.js").GoalConfig;
  goalContinuation?: import("../goal/lifecycle.js").GoalContinuation;
  /** Null requires the absence of a current Goal; a version needs a reserved input. */
  mobileGoalBase?: import("../goal/lifecycle.js").GoalContinuation | null;
  /** Disable explicit, persisted, and configured Goal mode for this standalone turn. */
  disableGoal?: boolean;
}

export interface RunResult {
  /** The result is a stored transcript receipt. It carries no fresh execution authority. */
  replayed?: true;
  runId?: string;
  text: string;
  reason: TerminalReason;
  completionKind?: import("../types.js").TurnCompletionKind;
  backgroundWaitId?: string;
  /** Safe provider failure category, never the provider's response text. */
  modelFailure?: "quota";
  modelStop?: import("../types.js").TurnOutcome["modelStop"];
  sessionId: string;
  turnCount: number;
  usage: TokenUsage;
  /** Structured results reported by the active behavior profile. */
  extensions?: Record<string, unknown>;
  petWorkDelegation?: LegacyPetWorkDelegation;
}

export interface FullForkSessionParams {
  sourceSessionId: string;
  targetSessionId?: string;
  mode: "full";
  /** Ephemeral side fork: snapshot only the last completed conversation turn. */
  forkKind?: "side";
  /** Inclusive source event cursor; omitted freezes the current tail. */
  throughEventId?: string;
  /** Desktop host ownership generation; ignored by protocol-only hosts. */
  quickChatClaimId?: string;
}

/**
 * Start from a summary of the whole source that its own main model already
 * wrote as an ordinary turn. No model runs here, so the source's model does
 * not have to be one this process can resolve.
 */
export interface SummaryForkSessionParams {
  sourceSessionId: string;
  targetSessionId?: string;
  mode: "summary";
  summary: string;
}

/** Copy hand-picked source ranges. No model runs. */
export interface SelectionForkSessionParams {
  sourceSessionId: string;
  targetSessionId?: string;
  mode: "selection";
  turnIds: string[];
  incarnation: string;
  watermark: number;
  /** Keep tool calls and results unless explicitly disabled. */
  includeToolHistory?: boolean;
}

export type ForkSessionParams =
  | FullForkSessionParams
  | SummaryForkSessionParams
  | SelectionForkSessionParams;

export interface FullForkSessionResult {
  sessionId: string;
  mode: "full";
  forkedFrom: SessionForkLineage;
  workspace: SessionWorkspace;
  copiedEventCount: number;
  titleSuggestion?: string;
}

export interface SummaryForkSessionResult {
  sessionId: string;
  mode: "summary";
  summary: string;
  sourceRange: { fromEventId: string; toEventId: string };
  estimatedTokens: number;
  forkedFrom: SessionForkLineage;
  workspace: SessionWorkspace;
  titleSuggestion?: string;
}

export interface SelectionForkSessionResult {
  sessionId: string;
  mode: "selection";
  forkedFrom: SessionForkLineage;
  workspace: SessionWorkspace;
  copiedEventCount: number;
  titleSuggestion?: string;
}

export type ForkSessionResult =
  | FullForkSessionResult
  | SummaryForkSessionResult
  | SelectionForkSessionResult;

/** Respond to an approval request from the server. */
export interface ApproveParams {
  sessionId: string;
  /** Connection owner echoed from ApprovalRequestNotification when present. */
  connectionId?: string;
  /** Session-owner generation echoed from ApprovalRequestNotification when present. */
  generation?: number;
  requestId: string;
  decision: ApprovalResult;
  /**
   * Where a person gave this answer, or `host` when a host policy answered for
   * nobody. Recorded with the approval; never trusted for access.
   */
  decidedOn?: "desktop" | "mobile" | "hub" | "tui" | "im" | "other" | "host";
}

/** Keep a pending question open past its auto-resolve deadline. */
export interface ApprovalKeepWaitingParams {
  sessionId: string;
  connectionId?: string;
  generation?: number;
  requestId: string;
}

/** Cancel a running agent turn. */
export interface CancelParams {
  /** Also prevent late delivery of this exact input and its background results. */
  withdrawInput?: boolean;
  sessionId: string;
  reason?: string;
  /** Cancel only the matching active input; preserve other queued turns. */
  expectedClientMessageId?: string;
  /**
   * With `expectedClientMessageId`, also require this exact physical run.
   * Alone: stop the whole session, unless a newer run already replaced this one
   * (then nothing changes and the reply is `stopped: false`).
   */
  expectedRunId?: string;
}

/** Close (destroy) a session. */
export interface CloseSessionParams {
  sessionId: string;
  /** Host checkpoint preparation: refuse live work and preserve retained job history. */
  onlyIfIdle?: boolean;
}

/** Reset a live session's workspace binding back to main. */
export interface ReleaseWorkspaceParams {
  sessionId: string;
}

/** Persist and rebase a session workspace through its owning Engine. */
export interface SetWorkspaceParams {
  sessionId: string;
  workspace: SessionWorkspace;
}

/** Atomically rebind every main-root field through the live Session owner. */
export interface MigrateSessionMainRootParams {
  /** Optional Desktop document grant checked inside the resident Session state write. */
  commitTicket?: string;
  sessionId: string;
  project: SessionProjectBinding;
  mainRoot: string;
  /** Main-resolved target authority used to construct the replacement Engine. */
  workspaceContext: import("../workspace/workspace-context.js").WorkspaceContext;
  /** Trust decision for the target main root, resolved by the host trust store. */
  projectTrusted: boolean;
  /** Main-minted nonce used to fence and later release a non-resident handoff. */
  ownershipToken: string;
}

/**
 * Proven ownership result for a Session main-root migration.
 *
 * `not-resident` is the only result that authorizes a durable host fallback.
 * The ownership token fences a concurrent getOrCreate until the host reports
 * that its atomic disk commit (or failed attempt) has finished.
 */
export type MigrateSessionMainRootResult =
  | { status: "migrated"; workspace: SessionWorkspace }
  | { status: "not-resident"; ownershipToken: string }
  | { status: "failed"; error: string };

/** Release the non-resident ownership fence after Main's durable attempt. */
export interface CompleteSessionMainRootMigrationParams {
  sessionId: string;
  ownershipToken: string;
}

/** Inject context into a session transcript. */
export interface InjectParams {
  sessionId: string;
  content: string;
}

/** Steer an in-flight run: queue a user message for the next turn-loop step. */
export interface SteerParams {
  sessionId: string;
  text: string;
  /** Identity of the active input to steer, distinct from this new input. */
  expectedClientMessageId?: string;
  /** If supplied, also require this exact physical run. */
  expectedRunId?: string;
  /** Structured input attachments that should ride with this queued steer. */
  attachments?: InputAttachmentMeta[];
  /** Stable host-side id for this queued draft. Rides through to the
   *  steer_injected event and is the handle Unsteer uses to revoke it. */
  id?: string;
  /** Stable submit-intent id, distinct from the queued steer id. */
  clientMessageId?: string;
}

/** Admit one follow-up to the exact active turn, preserving its authority. */
export interface QueueFollowUpParams {
  expectedQueueRevision?: string;
  sessionId: string;
  expectedClientMessageId: string;
  expectedRunId?: string;
  clientMessageId: string;
  text: string;
}

/** Revoke a still-pending steer entry by id (before the loop consumes it). */
export interface UnsteerParams {
  sessionId: string;
  id: string;
}

/** Discover renderer-safe metadata for enabled installed plugin commands. */
export interface PluginCommandsListParams {
  cwd: string;
}

export interface ProtocolPluginCommandDescriptor {
  name: string;
  pluginName: string;
  description: string;
  argumentHint?: string;
}

export interface PluginCommandsListResult {
  commands: ProtocolPluginCommandDescriptor[];
}

/** Expand one enabled command inside the trusted host; command bodies stay server-side. */
export interface PluginCommandExpandParams {
  cwd: string;
  name: string;
  rawArguments?: string;
}

export interface PluginCommandExpandResult {
  prompt: string;
}

/** Edit or pause/resume a persisted goal without replacing its identity. */
export interface GoalUpdateParams {
  sessionId: string;
  objective?: string;
  paused?: boolean;
  expectedGoalId: string;
  expectedRevision: number;
  /** With `paused: false`: continue only a Goal whose driving process died (no user asked). */
  interrupted?: true;
  /** With `paused: false`: no user asked, so the turn also keeps to the last run's permission. */
  continues?: true;
}

/** Update runtime configuration. */
export interface ConfigureParams {
  /**
   * When present, configure that specific chat session, which must be loaded:
   * otherwise the request fails with `SessionNotFound`. Absent: worker-global.
   */
  sessionId?: string;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  bypassPermissions?: boolean;
  effort?: string;
  /** Switch active model by pool key (e.g. "sonnet", "haiku", "gpt"). */
  model?: string;
  /**
   * Re-read settings (providers[]/models[]) into the engine's ModelPool before
   * any model switch. Set after onboarding/login persists new entries so the
   * running engine picks them up without a process restart.
   */
  reloadModels?: boolean;
  /** Clear the live model pool, used after logout removes saved credentials. */
  clearModels?: boolean;
  /**
   * Re-read disk settings and hot-push the disk-default config fields (preset /
   * customSystemPrompt / appendSystemPrompt / personalization / mcpServers) +
   * settings hooks onto ALREADY-RUNNING sessions ("config hot-reload layer 2").
   * No sessionId → applies to every live session; with sessionId → that one.
   * Applied at the next turn boundary; in-flight turns are not interrupted.
   */
  reloadSettings?: boolean;
}

/** Query server state. */
export interface QueryParams {
  /** Bounded usage query; Session ownership is resolved by the host. */
  scope?: "runtime" | "session" | "store";
  includeChildren?: boolean;
  since?: number;
  until?: number;
  limit?: number;
  cursor?: string;
  /** Usage only: adds per-time-bucket rows; see `UsageQuery`. */
  bucketMs?: number;
  bucketOffsetMs?: number;
  /** Session output recovery: exclusive durable cursor and frozen upper bound. */
  after?: string;
  through?: string;
  maxBytes?: number;
  maxFrames?: number;
  runId?: string;
  /** Built-in query name or a trusted CapabilityModule query contribution. */
  type: string;
  sessionId?: string;
  /** Used by config_set / permission_set: dotted key path or mode field */
  key?: string;
  /** Used by config_set / permission_set: new value */
  value?: unknown;
  /** Used by provider_add: full ProviderConfig payload */
  provider?: unknown;
  /** Used by model_add: the new model entry */
  model?: unknown;
  /** Used by archive_range: half-open message-index window start (inclusive). */
  start?: unknown;
  /** Used by archive_range: half-open message-index window end (exclusive). */
  end?: unknown;
  /**
   * Used by archive_range (optional) and archive_marker (required): the
   * clientMessageId the archived/marked span ends at. archive_range only
   * persists a boundary when this anchor is supplied and resolves to a live
   * message; without it, archive_range behaves exactly as before (in-memory
   * compaction only, no persisted range_archive event).
   */
  toClientMessageId?: string;
  /** Used by archive_range / archive_marker: optional start-of-span anchor. */
  fromClientMessageId?: string;
  /** Used by archive_range / archive_marker: optional idempotency key. */
  segmentId?: string;
  /** Used by archive_marker: the summary text to persist without a model call. */
  summary?: string;
}

export interface QueryResult {
  type: string;
  data: unknown;
}

/** List / get session info. */
export interface SessionListResult {
  sessions: Array<{
    sessionId: string;
    cwd: string;
    startedAt: number;
    model: string;
    status: string;
    turnCount: number;
  }>;
}

export interface ToolListResult {
  tools: Array<{
    name: string;
    description: string;
  }>;
}

/** Shape of a model-pool entry returned by query("models"). */
export interface ProtocolModelEntry {
  key: string;
  label: string;
  model: string;
  /**
   * Protocol the LLM client speaks ("openai" or "anthropic"). DeepSeek,
   * Mistral, etc. all use "openai" since they're OpenAI-compatible.
   * NOT the brand/vendor — that's providerKey below.
   */
  protocol: string;
  /**
   * Pool entry's reference into settings.providers[]. Used by ModelManager
   * to derive each provider's modelCount client-side ("how many models
   * point at me"). Optional because auto-populated entries (autoPopulatePool)
   * don't go through the wizard and have no providers[] row.
   */
  providerKey?: string;
  active: boolean;
  /** Max output tokens (0 or undefined = unknown). */
  maxOutputTokens?: number;
  /** Max context window size (0 or undefined = unknown). */
  maxContextTokens?: number;
}

export interface ProtocolProviderEntry {
  key: string;
  label: string;
  kind: string;
  modelCount: number;
  cachedModels?: number;
  cachedAt?: string;
}

export interface ConfigResult {
  permissionMode: PermissionMode;
  planMode: boolean;
  preset?: string;
  model: string;
  cwd: string;
  maxContextTokens?: number;
}

// ─── Server → Client Notifications ─────────────────────────────────

/** Stream event forwarded from the engine (legacy, no sessionId). */
export interface StreamEventNotification {
  event: StreamEvent;
}

/** Multi-session stream event envelope — carries the originating sessionId. */
export interface AgentStreamEventNotification {
  sessionId: string;
  /** Present on output produced by a particular agent/run request, including child events. */
  requestId?: string | number;
  event: StreamEvent;
}

/** The run that raised a request carries out an assignment of this team's lead. */
export interface RequestAssignment {
  teamId: string;
}

/** Server requests approval from the client (UI). */
export interface ApprovalRequestNotification {
  /** Originating engine session when known. */
  sessionId?: string;
  /** Connection owner required by strict multi-connection hosts. */
  connectionId?: string;
  /** Monotonic owner generation required by strict multi-connection hosts. */
  generation?: number;
  requestId: string;
  /** Absolute server deadline; clients must not restart it on replay. */
  expiresAt?: number;
  request: ApprovalRequest;
  /** A policy cannot answer a request for personal confirmation. */
  requireExplicitApproval?: true;
  /** True when this approval is in the Session's history as `approval_requested`. */
  recorded?: true;
  /** The history item of this request, when the asking run is known. */
  item?: { turnId: string; itemId: string };
  /**
   * Where to show it: a lead-only team shows it in its lead's chat. Never a
   * grant. Whoever relays an answer asks the Host, which knows the run. Absent
   * for the member's own turns, and when the Host was not told the run.
   */
  assignment?: RequestAssignment;
}

/** Server tells clients a pending approval/ask has been resolved elsewhere. */
export interface ApprovalResolvedNotification {
  /** Originating engine session when known. */
  sessionId?: string;
  connectionId?: string;
  generation?: number;
  requestId: string;
  status?: "resolved" | "expired" | "cancelled" | "owner-lost";
  approved?: boolean;
  answer?: string;
  reason?: string;
  failure?: Extract<ApprovalResult, { approved: false }>["failure"];
  /** The ending event the Session's history lacks: writing it failed. */
  unwritten?: object;
}

/** Server status changed. */
export interface StatusNotification {
  status: "ready" | "running" | "error" | "shutdown";
  message?: string;
}

/** Server accepted and queued an agent/run request after synchronous validation. */
export interface RunAcceptedNotification {
  requestId: string | number;
  sessionId: string;
}

// ─── Method Names ───────────────────────────────────────────────────

export const Methods = {
  // Client → Server
  /** Handshake. Unprefixed on purpose: it is the Protocol v2 entry point (ch.16 §4.1). */
  Initialize: "initialize",
  Run: "agent/run",
  ForkSession: "agent/forkSession",
  Approve: "agent/approve",
  /** Cancel a pending question's auto-resolve deadline; it then waits for an answer. */
  ApprovalKeepWaiting: "agent/approvalKeepWaiting",
  Cancel: "agent/cancel",
  Configure: "agent/configure",
  Query: "agent/query",
  /** Inject context into transcript without triggering LLM. */
  Inject: "agent/inject",
  /** Steer an in-flight run: queue a user message spliced at the next step (不打断). */
  Steer: "agent/steer",
  QueueFollowUp: "agent/queueFollowUp",
  QueuedInput: "agent/queuedInput",
  /** Revoke a still-pending steer entry by id (撤回, before the loop consumes it). */
  Unsteer: "agent/unsteer",
  /** Close (destroy) a session. */
  CloseSession: "agent/closeSession",
  /** Reset a session's workspace binding to main without closing it. */
  ReleaseWorkspace: "agent/releaseWorkspace",
  /** Persist a workspace pointer through the live session owner. */
  SetWorkspace: "agent/setWorkspace",
  /** Atomically migrate a Session's main-root authority through its live owner. */
  MigrateSessionMainRoot: "agent/migrateSessionMainRoot",
  /** Release a non-resident migration fence after Main's durable attempt. */
  CompleteSessionMainRootMigration: "agent/completeSessionMainRootMigration",
  /** Extend a running goal's turn/budget ceilings mid-run (TODO 3.1). */
  GoalExtend: "agent/goalExtend",
  /** Edit or pause/resume a session's persisted goal. */
  GoalUpdate: "agent/goalUpdate",
  /** Delete a persisted goal (explicit alias of goalClear). */
  GoalDelete: "agent/goalDelete",
  /** Clear a session's persisted active goal (CC /goal clear). */
  GoalClear: "agent/goalClear",
  /** Read a session's persisted active goal, to re-surface it on session load. */
  GoalGet: "agent/goalGet",
  /** Query/control a session's background shells for the UI panel (TODO 3.2). */
  BackgroundShells: "agent/backgroundShells",
  /** Unified listing of a session's background work (shells + sub-agents + jobs)
   *  for the desktop background panel. Output/kill of a shell still goes through
   *  BackgroundShells by shellId; this is list-only across all three kinds. */
  BackgroundWork: "agent/backgroundWork",
  /** Host-authorized cancellation, scoped to a source Session and attempt. */
  BackgroundWorkCancel: "agent/backgroundWorkCancel",
  SubagentControl: "agent/subagentControl",
  /** Read-only bounded Pet projection plus the ordered-delta cursor. */
  GetPetProjectionSnapshot: "agent/getPetProjectionSnapshot",
  /** Discover enabled plugin slash commands without exposing their source bodies or file paths. */
  PluginCommandsList: "pluginCommands/list",
  /** Expand one enabled plugin command into a reviewable prompt draft. */
  PluginCommandExpand: "pluginCommands/expand",

  // Server → Client (notifications, no id)
  RunAccepted: "agent/runAccepted",
  SteerReady: "agent/steerReady",
  StreamEvent: "agent/streamEvent",
  ApprovalRequest: "agent/approvalRequest",
  /** Server-initiated resolution of a pending approval/ask (e.g. a goal-mode
   *  AskUserQuestion that timed out) so every client can dismiss its stale card
   *  without a user decision. Same envelope the desktop main broadcasts. */
  ApprovalResolved: "agent/approvalResolved",
  /** A worker-side settings resource changed on disk and mounted clients
   * should invalidate their cached settings/catalog reads. */
  SettingsChanged: "agent/settingsChanged",
  PetProjectionDelta: "agent/petProjectionDelta",
  Status: "agent/status",
} as const;

// ─── Helpers ────────────────────────────────────────────────────────

let _nextId = 1;

export function createRequest(method: string, params?: Record<string, unknown>): RpcRequest {
  return { jsonrpc: "2.0", id: _nextId++, method, params };
}

export function createResponse(id: string | number, result: unknown): RpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function createErrorResponse(
  id: string | number,
  code: number,
  message: string,
  data?: unknown,
): RpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

export function createNotification(
  method: string,
  params?: Record<string, unknown>,
): RpcNotification {
  return { jsonrpc: "2.0", method, params };
}

export function isRequest(msg: RpcMessage): msg is RpcRequest {
  return "method" in msg && "id" in msg;
}

export function isResponse(msg: RpcMessage): msg is RpcResponse {
  return "id" in msg && !("method" in msg);
}

export function isNotification(msg: RpcMessage): msg is RpcNotification {
  return "method" in msg && !("id" in msg);
}
