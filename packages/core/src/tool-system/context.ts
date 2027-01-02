/**
 * ToolContext — runtime services injected into every tool execution.
 *
 * Replaces the legacy module-level singleton setters used by built-ins and
 * product capabilities.
 *
 * Each Engine instance builds its own ToolContext when run() starts and
 * passes it through ToolExecutor → ToolRegistry → executor function.
 * That makes concurrent Engine instances safe: tools never see another
 * Engine's askUser handler or LLM credentials.
 *
 * Tools that don't need any context (Read/Write/Bash/...) just ignore
 * the second argument; the type is purely additive.
 */
import type {
  LLMConfig,
  StreamCallback,
  TokenUsage,
  ToolDefinition,
  ToolCall,
  ToolResult,
} from "../types.js";
import type { ModelPool } from "../llm/model-pool.js";
import type { ToolRegistry } from "./registry.js";
import type { AgentPresetName } from "../preset/index.js";
import type { SandboxBackend, SandboxMode } from "./sandbox/index.js";
import type { HookRegistry } from "../hooks/registry.js";
import type { SessionManager } from "../session/session-manager.js";
import type { SessionWorkspace } from "../types.js";
import type { ApprovalRouter } from "./permission.js";
import type { ChildWriterLease, LiveChildControl } from "./builtin/agent-registry.js";
import type { McpToolPolicy } from "./mcp-tool-policy.js";
import type { ConfiguredMcpTools } from "./session-configured-mcp.js";
import type { SessionContextNotes } from "../context/notes.js";
import type { RunToolSurface } from "./run-tool-surface.js";

/**
 * Narrow view of the owning Engine that tools are allowed to call back into.
 * Defined here (in the low-level tool-system) rather than importing the
 * concrete `Engine` type so tool-system does NOT depend on the top-level
 * engine module — that import created a tool-system ↔ engine cycle. The Engine
 * class satisfies this structurally (no `implements` needed); this interface
 * lists exactly the members tools use today (see plan.ts / worktree.ts).
 */
export interface ToolRuntimeHost {
  /** Whether the owning Engine is currently in plan mode. */
  readonly planMode: boolean;
  /** Toggle plan mode (EnterPlanMode / ExitPlanMode tools). */
  setPlanMode(value: boolean): void;
  /** Session state store used by session-scoped tools such as worktree switching. */
  getSessionManager?(): SessionManager;
}

/** One choice in a multiple-choice AskUserQuestion. */
export interface AskUserChoice {
  label: string;
  description: string;
  /**
   * Optional semantic hint for how the UI colors this choice and its resolved
   * echo — `ok` (affirmative / allow → green ✓), `danger` (negative / deny →
   * red ✕), `neutral` (no coloring). Only set by trusted first-party callers
   * with fixed option sets (e.g. the credential-use gate); the LLM-facing
   * AskUserQuestion tool strips it so model-authored prompts stay neutral.
   */
  tone?: "ok" | "danger" | "neutral";
  /** The asker's recommended choice; auto-chosen when a deadline question times out. */
  recommended?: boolean;
}

/**
 * Optional rendering hints / multiple-choice options carried alongside the
 * question. Implementations may ignore unknown fields — they're additive.
 */
export interface AskUserOptions {
  /** Runtime-only cancellation for the tool that owns a blocking question. Never sent to clients. */
  signal?: AbortSignal;
  /** Runtime-only: preserve host cancellation/expiry as an error instead of a user answer. */
  throwOnFailure?: boolean;
  /**
   * Runtime-only: continue without an answer after this many milliseconds
   * unless the user chooses to keep the question open. Omitted questions use
   * the host's ordinary decision deadline and cannot be kept open.
   */
  autoResolveMs?: number;
  /**
   * Runtime-only: receives how a question ended (or, asynchronously, that it
   * was displayed under a request id), so the owning tool
   * can record it beside its model-facing result. Never sent to clients.
   */
  onOutcome?: (outcome: import("../types.js").AskUserQuestionOutcome) => void;
  /**
   * The tool call that asked this question. Sent to clients so a live card and
   * the recorded tool call are recognized as one question.
   */
  toolCallId?: string;
  /** Short chip-style label (≤12 chars) shown above the question. */
  header?: string;
  /** Multiple-choice options. When omitted, the UI falls back to free-text. */
  options?: AskUserChoice[];
  /** Allow the user to pick more than one option. Defaults to false. */
  multiSelect?: boolean;
  /**
   * When true, the UI must offer ONLY the given `options` — no "其它…"
   * free-text escape hatch. Used by closed-set decisions (e.g. a path-permission
   * 允许本次/拒绝 prompt) where the answer is interpreted by an exact label
   * match, so a free-typed answer like "允许" would never match and silently
   * deny. Ignored unless `options` is non-empty.
   */
  optionsOnly?: boolean;
}

/**
 * Function the host UI / server uses to ask the user a question.
 *
 * Second argument is optional for backwards compatibility — callers that
 * only need free text can omit it; backends that don't support options
 * should ignore the field and prompt for free text.
 *
 * Return value:
 *   - Free-text mode: the user's typed answer (or "(user declined to answer)").
 *   - Multiple-choice mode: the selected label, or comma-separated labels for
 *     multiSelect, or "Other: <typed>" when the user picks the implicit
 *     Other... entry.
 */
export type AskUserFn = (question: string, opts?: AskUserOptions) => Promise<string>;

/**
 * Display a question without waiting for an answer. Resolves once the host
 * accepts the question, with a delivery receipt (never the user's answer).
 * The host delivers a later answer as user input to the originating session.
 */
export type AskUserAsyncFn = (question: string, opts?: AskUserOptions) => Promise<string>;

/** Spawn a sub-agent. Returns the produced text or throws. */
export interface SubAgentSpawnRequest {
  agentId: string;
  description: string;
  prompt: string;
  maxTurns: number;
  signal: AbortSignal;
  /**
   * Per-call override for where the spawned child Engine's stream events go.
   * Defaults to `spawner.parentStream` (the parent UI). Background sub-agents
   * pass a transcriptSink here so per-event detail is captured in the agent's
   * transcript instead of leaking into the main feed; the main feed still
   * gets `agent_start` / `agent_end` markers via `spawner.parentStream`.
   */
  streamOverride?: StreamCallback;
  /**
   * Optional ModelPool key for the child Engine's LLM (e.g. "flash").
   * Undefined → child inherits the parent's model (current behavior).
   */
  model?: string;
  /**
   * Optional tool-name allowlist for the child. When set, the child's tool
   * pool is restricted to these names (still minus the nested-agent tools).
   * Undefined → child inherits the parent's full tool set (current behavior).
   */
  toolAllowlist?: string[];
  /**
   * Optional skill-name allowlist for the child (hard isolation). When set,
   * the child only sees/invokes these skills in its system prompt and Skill
   * tool. Undefined → child inherits the parent's full skill pool.
   */
  skillAllowlist?: string[];
  /** Optional role-level sandbox mode. Undefined → inherit the parent sandbox. */
  sandboxMode?: SandboxMode;
  /** Optional MCP server allowlist. Undefined → inherit all; [] → no MCP. */
  mcpAllowlist?: string[];
  /**
   * Optional per-call system prompt appended to the child Engine's prompt
   * (the role definition's Markdown body). Undefined → child inherits only
   * the parent's appendSystemPrompt (current behavior).
   */
  appendSystemPrompt?: string;
  /** True for read-only reviewer/researcher children; tunes investigation guard reminders. */
  readOnlySession?: boolean;
  /**
   * Resume an existing child session instead of cold-starting a new one.
   * When set, the child Engine runs with `sessionId: resumeSessionId`, which
   * loads that session's full transcript (all prior tool calls + results) and
   * appends this turn's prompt — i.e. transcript replay, the CC model. When
   * omitted, the child cold-starts under its own `agentId` as the session id
   * (so `agentId === childSid`, enabling later resume with no extra mapping).
   * See AgentSendInput in builtin/agent.ts.
   */
  resumeSessionId?: string;
  /** Frozen trusted spawn metadata, persisted only when the child session is created. */
  continuation?: import("../types.js").SubAgentContinuation;
  /** Trusted live-runtime generation; never exposed in the Agent tool schema. */
  runtimeGeneration?: number;
  /** Bind the existing child runtime to the registry's single-writer lease. */
  bindLiveControl?: (
    control: LiveChildControl,
    ownerToken: string,
  ) => ChildWriterLease | true | false;
  /** Atomically close intake before the child publishes its terminal result. */
  closeLiveControl?: (control: LiveChildControl, lease?: ChildWriterLease) => boolean | void;
  /** Raw child stream tap used to deterministically reduce structured progress. */
  onProgressEvent?: (event: Parameters<StreamCallback>[0]) => void;
  onAgentProgress?: import("../engine/run-types.js").EngineRunOptions["onAgentProgress"];
}

export interface SubAgentSpawner {
  prepareWorktree?(
    agentId: string,
    signal?: AbortSignal,
  ): Promise<NonNullable<import("../types.js").SubAgentContinuation["worktree"]>>;
  /** Remove a prepared worktree the child never ran in; resolves true when removed. */
  discardUnusedWorktree?(worktree: import("../types.js").SubAgentWorktree): Promise<boolean>;
  /**
   * Run a sub-agent synchronously. Returns its text output and the child's
   * session id. The session id equals the request's `agentId` on a cold start
   * (or `resumeSessionId` when resuming), so the parent can address follow-up
   * input at the same session via AgentSendInput (transcript replay).
   */
  spawn(req: SubAgentSpawnRequest): Promise<SubAgentSpawnResult>;
  /**
   * Whether a child session id exists on disk. Lets AgentSendInput resume an
   * agent across a process restart (when the in-memory registry is empty but
   * the session transcript is still persisted). Optional for legacy callers.
   */
  sessionExists?(sessionId: string): boolean;
  /** Persisted direct-parent metadata used to authorize cross-restart continuation. */
  getSessionParentId?(sessionId: string): string | null | undefined;
  /** Frozen original role/capability scope; undefined is not authority to widen it. */
  getSessionContinuation?(
    sessionId: string,
  ): import("../types.js").SubAgentContinuation | undefined;
  /** Stream callback to forward sub-agent events back to the parent UI. */
  parentStream?: StreamCallback;
  /** Static config used to describe what the spawned engine looks like. */
  describe(): {
    cwd: string;
    preset?: AgentPresetName;
    permissionMode: string;
  };
}

export interface SubAgentSpawnResult {
  text: string;
  sessionId: string;
  /** How the child run ended; absent means completed. */
  reason?: import("../types.js").TerminalReason;
  /** The last error the child run showed. */
  error?: string;
  /** Complete billed usage returned by the child Engine run. */
  usage?: TokenUsage;
  deliveryId?: string;
  /** The child left uncommitted work in its worktree; the delivery covers commits only. */
  uncommittedChanges?: boolean;
  /** Why nobody could answer the child: its task is not done, whatever `text` says. */
  unanswered?: string;
}

/**
 * The full context object handed to every tool invocation.
 *
 * Optional fields are filled in by Engine.run(); some headless paths may
 * leave them undefined (e.g. running without UI → no askUser).
 */
export interface ToolVisibilityContext {
  cwd: string;
  /** Resolved native context strategy; omitted for external runtimes. */
  contextStrategy?: "summary" | "notes";
  workspace?: import("../workspace/workspace-context.js").WorkspaceContext;
  hasGoal: boolean;
  /** Resolved Session identity for per-session extension-tool visibility. */
  sessionId?: string;
  settingsScope?: import("../settings/manager.js").SettingsScope;
  /** See {@link ToolContext.projectTrusted}. */
  projectTrusted?: boolean;
  host?: string;
  /** A browser bridge is wired for this run, independent of the host's name. */
  hasBrowserAutomation?: boolean;
  configuredMcpHost?: boolean;
  isSubAgent?: boolean;
  /** Top-level Session this run belongs to: its own id, or the parent's for a sub-agent. */
  rootSessionId?: string;
  behaviorProfile?: string;
  teamRole?: "lead" | "member";
  /** Host-authorized targets available to the cross-Session messaging builtin. */
  sessionMessageTargets?: readonly import("../session/session-message.js").SessionMessageTarget[];
  /**
   * Per-run metadata produced by the active behavior profile's
   * buildVisibilityMeta. Availability guards / definition rewriters that share
   * the profile's domain read their conventional keys from here.
   */
  profileMeta?: Readonly<Record<string, unknown>>;
}

export interface ExternalFileChangesRecord {
  jobId: string;
  description: string;
  cli: "claude" | "codex";
  cwd: string;
  status: "completed" | "failed" | "cancelled";
  changedFiles: string[];
  provenance?: import("../session/external-file-provenance.js").ExternalChangedFilesProvenance;
  originClientMessageId?: string;
}

export type ToolRunYieldReason = "background_notification" | "reply_committed";
export type ToolRunYieldReceipt = boolean | { waitId: string };

/**
 * Run-scoped handoff from a trusted tool to the owning turn loop. Distinct
 * reasons accumulate independently: one batch may both commit a host reply
 * and launch background work, and the loop decides boundary precedence.
 */
export interface ToolRunYieldController {
  request(reason: ToolRunYieldReason): void;
  /** Inspect without clearing so the loop can prioritize an accepted steer. */
  peek(reason: ToolRunYieldReason): boolean;
  /** Clear one pending reason; true if it was pending. */
  consume(reason: ToolRunYieldReason): boolean;
  /** Committed durable waits also return their Host-issued identity. */
  consumeWithReceipt?(reason: ToolRunYieldReason): ToolRunYieldReceipt;
}

export interface ToolContext {
  runSandboxProfile?: import("../session/run-permission-profile.js").RunSandboxProfile;
  instructionSnapshots?: readonly import("../skills/instruction-bindings.js").InstructionSnapshot[];
  /** Trusted Host resolver for an isolated PDF Node process; never model/settings input. */
  documentParserExecutable?: (signal?: AbortSignal) => Promise<string>;
  /** Host-owned durable write control; never populated from model arguments. */
  operations?: {
    /** Host custody recheck for adapter-internal awaits before physical IO. */
    assertAuthorized?: () => void;
    controller: import("../operations/controller.js").OperationController;
    resolver: import("../operations/resolver.js").CapabilityResolver;
    sessionId: string;
    runId: string;
    /** Trusted run-lifetime failure notification; never model arguments. */
    onToolFailure?: () => Promise<void>;
    batchAuthority?: (
      phase: "resolve" | "check",
      connectionId: string,
      parameters: Record<string, unknown>,
    ) => Promise<
      import("../operations/desktop-batch-authority-client.js").DesktopOperationBatchAuthorityResult
    >;
  };
  /** Executor-stamped physical tool invocation, distinct from user-intent identity. */
  toolCallId?: string;
  /**
   * Executor-stamped `binding` from the approval this call itself prompted for;
   * undefined when no prompt was answered for this call. Never inherited.
   */
  approvalBinding?: unknown;
  /** Forecast only; actual dispatch must still pass executor hooks/approval/live guards. */
  previewToolPermission?(
    toolName: string,
    args: Record<string, unknown>,
  ): import("../types.js").PermissionDecision;
  /** Active working directory for this Engine. */
  cwd: string;
  /** Resolved strategy for the current session's model context. */
  contextStrategy?: "summary" | "notes";
  /** Session-local working notes and history; never a cross-session memory store. */
  contextNotes?: Pick<SessionContextNotes, "save" | "requestRollover" | "search" | "read">;
  /**
   * True when this call belongs to an external Agent Runtime rather than the
   * native Engine loop.
   */
  externalRuntime?: boolean;
  /**
   * The external-runtime host can route notificationQueue completions back into
   * this business Session as an injected continuation turn. Async tools must
   * require this capability before detaching work: `externalRuntime` alone says
   * who owns the turn, not whether anybody can deliver a later result.
   */
  externalRuntimeBackgroundDelivery?: boolean;
  /**
   * Active digital-human profile's portable memory root. Present only when
   * the resolved WorkspaceProfile enables portableMemory for this run.
   * Memory tools use it for location:"profile"; other tools should treat the
   * path as trusted run metadata, not as model-supplied input.
   */
  profileMemoryDir?: string;
  /** Trusted run Profile identity, never accepted from tool arguments. */
  workspaceProfileName?: string;
  /** Host-imposed narrow-only ceiling for this run (see EngineRunOptions). */
  runPermissionCeiling?: import("../permission-mode.js").PermissionMode;
  /** Revalidate the live Session pin/project selection before returning source data. */
  isSourceProfileCurrent?(): boolean;
  /** Run-owned model access. Only the native plugin bridge supplies the trusted source. */
  completePluginModel?(
    pluginId: string,
    input: import("../plugin-sdk.js").PluginModelInput,
    signal: AbortSignal,
  ): Promise<import("../plugin-sdk.js").PluginModelResult>;
  readonly pluginSessions?: {
    list(): import("../plugin-sdk.js").PluginSessionSummary[];
    read(sessionId: string): import("../plugin-sdk.js").PluginSessionTranscript;
  };
  injectPluginSession?(
    plugin: { id: string; name: string },
    request: import("../plugin-sdk.js").PluginSessionInjectionOptions & { text: string },
    signal: AbortSignal,
    assertAuthorized: () => void,
  ): Promise<import("../plugin-sdk.js").PluginSessionInjectionReceipt>;
  /** Executor-owned nested call: preserves permission/hooks/audit and pins input. */
  executeBoundTool?(
    call: ToolCall,
    options?: {
      signal?: AbortSignal;
      assertAuthorized?: () => void;
      /** A wrapper that declared these traits must retain them for nested handlers. */
      requireReadOnly?: boolean;
      requireConcurrencySafe?: boolean;
      /** Trusted per-call services keyed by private symbols; never model or hook input. */
      privateServices?: ReadonlyMap<symbol, unknown>;
      /** Trusted requester label shown on this call's approval prompt. */
      origin?: string;
    },
  ): Promise<ToolResult>;
  /**
   * Ask the owning Session's approval path about an operation a delegated
   * external worker wants to perform with its OWN tool (not a CodeShell tool).
   * Honors the Session's permission mode exactly as a CodeShell tool ask would:
   * full access approves, a non-prompting mode denies, anything else reaches the
   * Session's approval UI. May be called after the launching tool call returned,
   * for as long as the Session lives. Undefined → no approval path; callers must
   * fail closed and report the denial.
   */
  /** Keep an admitted worker's approval prompts routable until that worker settles. */
  openDelegatedApprovalScope?(
    request: NonNullable<ToolContext["requestDelegatedToolApproval"]>,
  ): Promise<{ request: NonNullable<ToolContext["requestDelegatedToolApproval"]>; close(): void }>;
  requestDelegatedToolApproval?(request: {
    toolName: string;
    args: Record<string, unknown>;
    /** Shown to the user: who is asking, on behalf of which task. */
    reason: string;
    /** Ask even in full-access mode: the request creates standing authority. */
    requireExplicitApproval?: boolean;
    /**
     * Abort when the worker no longer awaits the answer (it ended, was stopped
     * or timed out): the prompt is withdrawn from every client.
     */
    signal?: AbortSignal;
    /**
     * The worker can outlive the turn that launched it, so stopping a turn does
     * not withdraw this prompt. Requires `signal`: it alone ends the wait.
     */
    detached?: boolean;
  }): Promise<{
    approved: boolean;
    reason?: string;
    /** Why there was no approval, when nobody refused it (for example `cancelled`). */
    failure?: Extract<import("../types.js").ApprovalResult, { approved: false }>["failure"];
  }>;
  /** Executor-owned services for this bound invocation only; not inherited by nested calls. */
  boundToolServices?: ReadonlyMap<symbol, unknown>;
  /** Explicit root for project/global memory; portable profile storage stays separate. */
  memoryBaseDir?: string;
  /** Mutate the owning live context cwd. Worktree switching intentionally does not use this. */
  setCwd?(cwd: string): void;
  /** Mutate/rebase the owning live session state after a workspace switch. */
  setSessionWorkspace?(workspace: SessionWorkspace, stateRevision?: number): void;
  /** LLM credentials/endpoint for tools that need to make their own calls. */
  llmConfig: LLMConfig;
  /**
   * Host-declared image-input capability of the model reading tool results.
   * Set by a host whose model is not described by `llmConfig` (an external
   * Agent Runtime). Absent → derive from `llmConfig`. Read it through
   * `toolContextSupportsVision()`, never directly.
   */
  modelSupportsVision?: boolean;
  /** Active model pool for model-aware tools and product capabilities. */
  modelPool?: ModelPool;
  /** Tool registry (ToolSearch reads this to enumerate available tools). */
  toolRegistry: ToolRegistry;
  /**
   * Complete eligible catalog after availability guards, feature flags,
   * behavior-profile allowlists, plan-mode filtering, and definition rewrites.
   * ToolSearch must prefer this list over the worker-shared registry so it
   * cannot advertise a tool the current Session cannot actually call.
   */
  searchableToolDefinitions?: readonly ToolDefinition[];
  /** Run-local discovery state; never narrows the registry or permission allowlist. */
  runToolSurface?: RunToolSurface;
  /** Refresh the eligible catalog and freeze the next model step's active definitions. */
  refreshRunTools?(): ToolDefinition[];
  /** Revalidate current capability eligibility without changing the model step's advertised tools. */
  refreshRunToolEligibility?(): void;
  /** Tools advertised for the current model step, fixed through retries and its tool batch. */
  modelToolNames?: ReadonlySet<string>;
  /** Live Goal authority, rechecked after hooks and approvals. */
  hasActiveGoal?(): boolean;
  /** Opaque services contributed by capability modules, keyed by capability id. */
  capabilityServices?: Readonly<Record<string, unknown>>;
  /**
   * Run-scoped services produced by the active behavior profile's
   * createRunServices. Tools that share the profile's domain conventions read
   * their keys from here (e.g. DelegateWork reads the pet profile's
   * petWorkspaces / requestPetWorkDelegation entries).
   */
  runScopedServices?: Readonly<Record<string, unknown>>;
  /** UI-backed AskUserQuestion handler. Undefined → headless mode. */
  askUser?: AskUserFn;
  /** Pause the owning tool's execution budget while a host waits for its user's decision. */
  beginUserDecisionWait?: () => { signal: AbortSignal; finish(): void };
  /** When this call times out, in epoch milliseconds. Undefined without a limit and during such a pause. */
  executionDeadline?: () => number | undefined;
  /** Nonblocking question delivery. Undefined → this host does not support it. */
  askUserAsync?: AskUserAsyncFn;
  /** Sub-agent spawner (Agent tool). Undefined → Agent tool unavailable. */
  subAgentSpawner?: SubAgentSpawner;
  /**
   * Reusable sub-agent role definitions (loaded from .code-shell/agents/*.md).
   * The Agent tool reads this to resolve `agent_type`. Undefined → only the
   * ephemeral (inline prompt) mode is available.
   */
  agentDefinitions?: import("../agent/agent-definition-registry.js").AgentDefinitionRegistry;
  /**
   * True when this Engine is itself a sub-agent. Set from EngineConfig.
   * The Agent tool refuses to spawn when this is true — runtime check
   * layered on top of the tool-list strip in Engine.spawn so a registry
   * regression can't leak nested spawns.
   */
  isSubAgent?: boolean;
  /**
   * Active sandbox backend for the Bash tool. Undefined falls back to "off"
   * (plain spawn). Headless runs default to an OS-level sandbox; the REPL
   * defaults to off because a human is in the loop to approve commands.
   */
  sandbox?: SandboxBackend;
  /** Optional cancellation signal for the whole turn. */
  signal?: AbortSignal;
  /**
   * Engine-owned HookRegistry. Tools that emit lifecycle hooks
   * (notification, file_changed for non-Write/Edit paths, custom
   * tool-defined events) use this. Undefined for legacy callers /
   * standalone tests; tools must tolerate absence.
   */
  hooks?: HookRegistry;
  /**
   * Per-turn stream sink (engine.run's `onStream`). Tools that need to
   * push UI events independently of their return value use this — e.g.
   * TodoWrite emits a `task_update` so the desktop pinned panel and
   * tui task list refresh immediately rather than waiting for the LLM
   * to surface the snapshot in the next turn. Undefined in
   * headless/test mode; tools must tolerate absence.
   */
  streamCallback?: StreamCallback;
  /**
   * Report provider usage produced by a tool or child Engine into the owning
   * session and run-scoped Goal budget. This must not invoke the process-wide
   * billing hook again; the originating provider client already did that.
   */
  recordBilledUsage?: (usage: TokenUsage) => void;
  /** Unique external request billing; Host supplies Session/Runtime ownership. */
  recordExternalBilledUsage?: (
    input: import("../cost-ledger/types.js").ExternalBilledUsage,
  ) => void;
  /** Connection-scoped approval owner router supplied by the protocol host. */
  approvalRouter?: ApprovalRouter;
  /** Whether the owning Engine is currently in plan mode. Replaces the
   *  removed module-level `isInPlanMode()` singleton. */
  planMode: boolean;
  /** Restrict the current run temporarily. False means planning was imposed by the Host. */
  setRunPlanning?(active: boolean): boolean;
  /**
   * The owning Engine's permission mode. Path policy reads this so that
   * `bypassPermissions` (the user's "完全访问") skips the path-approval prompt
   * entirely — matching the tool-permission backend and CC, where bypass
   * skips ALL checks including path validation. Undefined → treat as
   * "default" (always enforce). */
  permissionMode?: string;
  /**
   * File-path authority granted by the trusted host. External runtimes keep
   * their tool classifier active to honor explicit deny rules, but the user's
   * full-access selection must still authorize sensitive and external paths.
   * Absent / "default" preserves path approval. This does not grant tools or
   * disable plan mode, hooks, or an explicitly configured OS sandbox.
   */
  pathAccess?: "default" | "full";
  /** The Engine that built this context, as the narrow {@link ToolRuntimeHost}
   *  view. Lets tools call back into the engine (e.g. ctx.engine.setPlanMode)
   *  without a module-level singleton — and without tool-system depending on
   *  the concrete Engine type (which would re-introduce the import cycle). */
  engine: ToolRuntimeHost;
  /**
   * sessionId of the Engine.run() turn this context was built for. Tools
   * that emit session-scoped side effects (today: background-agent
   * completion notifications) attribute the event by this. Undefined for
   * ad-hoc contexts built outside Engine.run() — e.g. memory.auto_dream's
   * narrow context, or standalone tool tests. (B2 — Gate 1, standard §S3.)
   */
  sessionId?: string;
  /** Top-level Session id: own id, or the spawner-provided parent for a sub-agent (unset if unknown). */
  rootSessionId?: string;
  teamControl?: import("../session/team-coordination.js").TeamControl;
  /** Engine-owned, run-scoped cross-Session message sender. */
  sessionMessages?: import("../session/session-message.js").SessionMessageToolService;
  /** Stable id of the real user turn that owns async work launched here. */
  originClientMessageId?: string;
  /**
   * Persist file attribution from an async external DriveAgent completion in
   * the owning CodeShell transcript. The callback closes over the live parent
   * transcript, so a background job can record its files after the run that
   * launched it has already returned.
   */
  recordExternalFileChanges?: (record: ExternalFileChangesRecord) => void;
  /**
   * A tool that launched asynchronous work can yield the current model loop.
   * The completion notification will wake the same Session later, avoiding
   * model-authored status polling while no new evidence can exist yet.
   */
  runYield?: ToolRunYieldController;
  /** Park origin of a host-synthesized run; a later steer's message id wins. */
  backgroundParkOrigin?: string;
  armBackgroundPark?: (
    request: import("../runtime/background-wait.js").BackgroundParkRequest,
  ) => string | undefined;
  /**
   * Increments before each model request of this run. Calls that see the same
   * value come from one model response, so a tool can tell whether the model
   * has already seen an earlier result.
   */
  modelStep?: number;
  /**
   * Skill names the user has hidden from the LLM (full namespaced names
   * for plugin skills, e.g. "docs:pdf"). The skill builtin tool uses
   * this to refuse direct invocation of a disabled skill so the UI
   * toggle is honored at dispatch time, not just in the prompt listing.
   * Populated from `settings.disabledSkills` by Engine.run().
   */
  disabledSkills?: string[];
  /**
   * Plugin names the user has totally disabled. Every skill whose
   * namespaced name starts with `${pluginName}:` is hidden from the
   * LLM and rejected at dispatch by the skill builtin tool with a
   * distinct "disabled plugin" message. Populated from
   * `settings.disabledPlugins` by Engine.run().
   */
  disabledPlugins?: string[];
  /**
   * Sub-agent skill allowlist (hard isolation). When set, this sub-agent may
   * only see/invoke skills in this list — applied on top of the disabled
   * lists. Undefined → inherit the parent's full pool (current behavior).
   * Comes from the agent role definition's `skills:` frontmatter, threaded
   * through SubAgentSpawnRequest.skillAllowlist into the child Engine.
   */
  skillAllowlist?: string[];
  prepareShellTask?: import("../runtime/background-shell-delivery.js").PrepareShellTask;
  /** Only the executor sets this on the approved invocation's detached context. */
  shellTaskApproved?: boolean;
  /**
   * Background-shell manager (Bash run_in_background + BashOutput / KillShell
   * / ListShells). Undefined → the tools fall back to the process-local
   * `backgroundShellManager` singleton. Threaded explicitly so tests (and
   * any future per-engine isolation) can inject their own instance.
   */
  backgroundShells?: import("../runtime/background-shell.js").BackgroundShellManager;
  /**
   * False in unattended automation/cron runs — `Bash(run_in_background=true)`
   * is rejected and the three background-shell tools are stripped (design
   * §5.5): no one is watching to reap a long-lived dev server. Defaults to
   * true (interactive sessions allow it).
   */
  allowBackgroundShells?: boolean;
  /**
   * Builtin tool names the project's capabilityOverrides marked `off` for
   * this cwd. Engine.run() already HIDES these from the LLM-visible tool
   * list, but the model can still NAME a hidden builtin (hallucinated, or
   * remembered from an earlier turn when it was visible). The executor reads
   * this set and rejects such a call — turning `off` into a real execution
   * gate, not just a prompt-visibility filter. Empty/undefined for
   * sub-agents and no-cwd contexts (same as readBuiltinOverride).
   */
  disabledBuiltins?: Set<string>;
  /** Run-profile execution allowlist; omitted keeps the normal tool surface. */
  allowedToolNames?: ReadonlySet<string>;
  /** Trusted Host argument restrictions, rechecked after hooks and approvals. */
  validateToolArguments?(toolName: string, args: Record<string, unknown>): string | undefined;
  /**
   * Per-turn context used by builtin availability guards. Engine.run() uses the
   * same object to hide tools from the model; ToolExecutor reuses it to reject
   * direct calls to tools that are not available in the current runtime state.
   */
  toolVisibility?: ToolVisibilityContext;
  /**
   * MCP servers THIS session's merged config enables (keys of
   * config.mcpServers, enabled!==false). The pool + registry are
   * worker-shared (B1), so tools registered by another project's session live
   * in the same registry — the engine hides them from this session's tool
   * list and the executor rejects calls to them via this set. Undefined =
   * no gating (sub-agents / tests whose registries carry no MCP tools).
   */
  allowedMcpServers?: Set<string>;
  /** Host-owned configured MCP operations bound to one tool invocation. */
  configuredMcpTools?: ConfiguredMcpTools;
  /** Host-controlled initialization failures for this run's workspace only. */
  mcpServerFailures?: ReadonlyMap<string, string>;
  /**
   * Exact per-server MCP tool policy for this run. The engine uses the same
   * map for model visibility, ToolSearch, and the executor's direct-call gate.
   */
  mcpToolPolicies?: ReadonlyMap<string, McpToolPolicy>;
  /**
   * The engine's settings scope, so tools that read disk config directly (e.g.
   * the credential tools) can honor host-isolation instead of always merging
   * the host user's ~/.code-shell. "full" = host app (user + project); "project"
   * / "isolated" = must not surface host user credentials or autoApprove.
   * Undefined = legacy/no-cwd → treated as "full" by consumers for compat.
   */
  settingsScope?: import("../settings/manager.js").SettingsScope;
  /**
   * The run's trust decision for its project, for tools that read settings from
   * disk: an untrusted project's own files must not answer for the user.
   * Undefined = no decision was given; SettingsManager then asks the host.
   */
  projectTrusted?: boolean;
  /**
   * Project-scoped extra environment variables (the user's
   * `localEnvironment.env` KEY=VALUE pairs for this cwd). Layered on top of
   * the shell env that the Bash tool and background shells build, so a project
   * can inject e.g. `DATABASE_URL` / `NODE_ENV` into every command it runs.
   * Unlike the sandbox allowlist, these bypass the deny regex — the user put
   * them in project settings deliberately. Undefined for sub-agents and
   * no-cwd contexts (populated from settings by Engine.buildToolContext()).
   */
  shellEnv?: Record<string, string>;
  /**
   * Browser automation bridge (browser_snapshot / click / type / navigate /
   * scroll). The renderer implements it on top of the webview's CDP
   * (Accessibility.getFullAXTree + Input.dispatchMouseEvent). Undefined →
   * headless / no browser panel → the browser tools degrade with a clear error.
   * See tool-system/browser-bridge.ts.
   */
  browser?: import("./browser-bridge.js").BrowserBridge;
  /** The reviewed browser tools execute on an interactive host outside this context. */
  delegatedBrowserAvailable?: boolean;
  /**
   * Host-backed workspace switch bridge. Desktop wires this to Electron main so
   * the model's SwitchSessionWorkspace tool goes through the same path as the UI
   * switcher. Undefined outside hosts that can switch this conversation's
   * session workspace.
   */
  workspaceBridge?: import("./workspace-bridge.js").WorkspaceBridge;
  /** Immutable roots authorized for this run. */
  workspace?: import("../workspace/workspace-context.js").WorkspaceContext;
  /** Host panel discovery/focus bridge. Undefined in non-Desktop/headless engines. */
  panels?: import("./panel-bridge.js").PanelHostBridge;
  /**
   * Inject a stored cookie credential into the built-in browser (restore its
   * login state so the AI can drive the page as that account). The host
   * (desktop main) implements it on top of `restoreCookiesToBrowser`. Undefined
   * → headless / no browser → the InjectCredential tool degrades with a clear
   * error. Mirrors the askUser cross-process callback shape. The credentialId
   * names a `type:"cookie"` credential; result counts cookies written.
   */
  injectCredentialToBrowser?: InjectCredentialFn;
}

/**
 * Where an injected credential went. Optional: older hosts report only `count`.
 * Writing cookies is not signing in; these fields let the tool say which jar
 * was written and how much of the credential actually landed there.
 */
export interface CredentialInjectReport {
  /** Electron partition (cookie jar) written. */
  partition?: string;
  /** "panel-tab": through a mounted BrowserPanel tab; "partition-only": no tab was mounted. */
  target?: "panel-tab" | "partition-only";
  /** Cookies skipped because they had already expired. */
  expired?: number;
  /** Cookies the browser refused. */
  failed?: number;
  failures?: { name: string; domain: string; reason: string }[];
  /** Written cookies read back from the jar afterwards. */
  verified?: number;
  /** Chat workspaces whose panel tabs on this jar were reloaded. */
  reloadedPanels?: number;
}

/** Inject a cookie credential into the built-in browser (host-implemented). */
export type InjectCredentialFn = (
  credentialId: string,
  credentialScope?: "full" | "project",
  expectedApprovalIdentity?: string,
) => Promise<{ ok: boolean; count?: number; error?: string } & CredentialInjectReport>;

/**
 * Per-Engine container that produces a fresh ToolContext on demand.
 * Engine creates one of these in run() and passes it to ToolExecutor.
 */
export class ServiceContainer {
  constructor(private readonly base: ToolContext) {}

  /** Snapshot of the context at this moment. */
  get(): ToolContext {
    return this.base;
  }

  /** Create a derived context with overridden fields (e.g. per-call signal). */
  withSignal(signal: AbortSignal): ToolContext {
    return { ...this.base, signal };
  }
}
