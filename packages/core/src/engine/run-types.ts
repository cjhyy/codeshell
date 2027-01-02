import type { SessionKind, SessionRunTrigger, StreamCallback, TokenUsage } from "../types.js";
import type { InputAttachmentMeta } from "../types.js";
import type { ApprovalRouter } from "../tool-system/permission.js";
import type { GoalConfig } from "../goal/lifecycle.js";
import type { EngineConfig, EngineResult } from "./types.js";
import type { LiveChildState } from "../tool-system/builtin/agent-registry.js";
import type { LegacyPetWorkspaceOption } from "../types.js";
import type { SessionMessageTarget } from "../session/session-message.js";
import type { RegisteredTool } from "../types.js";
import type { BuiltinToolFn } from "../tool-system/builtin/index.js";

export interface RunToolRegistration {
  definition: RegisteredTool;
  execute: BuiltinToolFn;
}

/**
 * Open string id naming a registered {@link RunBehaviorProfile}. The literal
 * "quickChatRestricted" (and, transitionally, "pet") remain valid values —
 * the type is a string so hosts can register their own profiles.
 */
export type RunBehaviorMode = string;

export type RunContextReminder =
  | string
  | {
      text: string;
      status: string;
      /** Project superseded, engine-marked reminders only. The transcript stays verbatim. */
      projectSuperseded?: (text: string) => string | undefined;
    };

/**
 * A named, domain-agnostic per-run behavior profile. Engine resolves at most
 * one active profile per run (by behaviorMode or session kind) and applies
 * its constraints generically — core carries no knowledge of what the
 * profile is for. Product domains (e.g. the desktop Pet manager) define
 * profile instances and register them via EngineConfig.behaviorProfiles or
 * ExtensionModule.behaviorProfiles.
 */
export interface RunBehaviorProfile {
  /** Profile-owned diagnostic event emitted for foreground provider dispatches when locally enabled. */
  contextSizeEvent?: string;
  /** A verified full-history archive can bound model replay while audit readers keep every event. */
  transcriptReplay?: "full" | "after-archive";
  id: string;
  /**
   * The preset this profile's runs need. It wins over the Engine's configured
   * preset: an Engine may have been opened for maintenance or a wakeup by a
   * caller that knew only the Session's folder.
   */
  preset?: string;
  /** Default context policy; explicit Engine/settings choices take precedence. */
  contextStrategy?: "summary" | "notes";
  /**
   * Notes strategy only. When a run starts after the prompt cache expired and
   * an unused continuation note exists, switch to it before the first request
   * if the context holds at least this many tokens: a cold request pays for
   * the whole context anyway, so switching first pays only for the note.
   */
  notesRolloverWhenColdTokens?: number;
  /** Volatile reads: only the run that queried them may replay their calls and results. */
  runScopedLookupTools?: ReadonlySet<string>;
  /** Use local progress labels for any batch containing a listed tool. Never send
   * the arguments/results of such a batch to an auxiliary summarization model. */
  localToolSummaryLabels?: ReadonlyMap<string, string>;
  /** Read-only lookup results that older turns can reference via same-session SearchHistory. */
  historyLookupTools?: ReadonlySet<string>;
  /** On a cold prompt, replace accumulated ledger updates with a fresh snapshot sooner. */
  coldLedgerUpdateTokens?: number;
  /** Appended to the system prompt after config.appendSystemPrompt. */
  systemPromptAppend?: string;
  /** Hard tool allowlist for the run (model visibility + execution gate). */
  allowedToolNames?: ReadonlySet<string>;
  /** Optional fixed subset of the allowed tools to declare up front. Requires
   * ToolSearch in the eligible catalog. Without discovery, keep all tools eager. */
  initialToolNames?: readonly string[];
  /** Stable revision of this profile's fixed declarations. Bump only when an
   * existing Session must adopt a new declaration set within the same build. */
  toolCacheRevision?: number;
  /**
   * Positive safe-integer ceiling on model/tool turns. Clamps the existing
   * resolved config/Goal limit, including during live Goal edits/extensions.
   * Invalid values are ignored. The existing no-tools final summary may run
   * once after this ceiling is reached.
   */
  maxTurns?: number;
  /** When set, the run's permission mode is locked to this value. */
  forcePermissionMode?: NonNullable<EngineConfig["permissionMode"]>;
  /** When true, per-run planMode requests are ignored. */
  disablePlanMode?: boolean;
  /** When true, MCP servers are neither connected nor exposed for the run. */
  disableMcp?: boolean;
  /** Skip repository/user instruction discovery for this run. */
  disableInstructions?: boolean;
  /** Skip persistent-memory injection for this run. */
  disableMemoryContext?: boolean;
  /** Skip capability-owned volatile context providers for this run. */
  disableCapabilityContext?: boolean;
  /** Skip bound-source metadata injection for this run. */
  disableSourcesContext?: boolean;
  /** Ignore the project's default digital-human profile for this run. */
  disableWorkspaceProfile?: boolean;
  /** Skip SessionStart/UserPromptSubmit/SessionEnd hooks for this run. */
  disableHooks?: boolean;
  /** Skip auxiliary title generation for this run. */
  disableSessionTitle?: boolean;
  /** Skip the post-run memory pipeline (extraction, session memory, auto-dream). Reading memory is unaffected. */
  disableMemoryPipeline?: boolean;
  /**
   * When true, the injected persistent-memory index is trimmed to this run's
   * project: global-layer project-type / dream-scope records tied to other
   * projects are dropped. Meant for manager-style profiles whose runs never
   * work inside other repos.
   */
  memoryCurrentProjectOnly?: boolean;
  /**
   * Wrapper tag for host-provided runtime context (e.g. "pet-world").
   * A profile that does not build a run reminder appends its tagged string
   * from profileParams.runtimeContext to the system prompt.
   */
  runtimeContextTag?: string;
  /** Optional owner-configured, bounded section shared by all turns using these preferences. */
  stableContextTag?: string;
  /** Heading line above the runtime-context block. */
  runtimeContextHeading?: string;
  /**
   * Build the model-visible status for this run. The profile owns projection
   * and escaping. History is append-only: the engine persists the reminder
   * after the run's user task, retains it through a within-run rollover, and
   * lets the profile project obsolete status out of later requests. If the
   * latest reminder has the same `status` nothing is appended, so `text` may carry
   * what `status` leaves out (the time it was captured). A plain string is
   * both text and status.
   */
  buildRunContextReminder?: (
    profileParams: Readonly<Record<string, unknown>>,
  ) => RunContextReminder | undefined;
  /** Model-only context. The prefix precedes history, fresh data precedes
   * this run's input. Neither enters the system/tool key, transcript or checkpoints. */
  buildRequestContext?: (
    profileParams: Readonly<Record<string, unknown>>,
  ) => { prefix?: string; beforeInput?: string } | undefined;
  /** This run's system-prompt section. Never added to transcript messages or the context ledger. */
  buildTransientContext?: (profileParams: Readonly<Record<string, unknown>>) => string | undefined;
  /**
   * Per-run services injected into ToolContext.runScopedServices for tools
   * that share the profile's domain conventions. reportResult(key, value)
   * surfaces structured run output under EngineResult.extensions[profile.id].
   */
  createRunServices?: (opts: {
    profileParams: Readonly<Record<string, unknown>>;
    reportResult: (key: string, value: unknown) => void;
  }) => Record<string, unknown>;
  /**
   * Called with this run's services after each new steered user message is
   * persisted, before its injection event and the next model step. Profiles
   * may invalidate deferred drafts that answered an earlier input revision.
   * Initial input, queued/revoked steers and duplicate messages do not call it.
   */
  onUserInputChanged?: (services: Record<string, unknown>) => void;
  /**
   * Per-run metadata exposed to builtin availability guards / definition
   * rewriters via ToolVisibilityContext.profileMeta.
   */
  buildVisibilityMeta?: (
    profileParams: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown> | undefined;
  /** Auto-activate this profile for these persisted session kinds. */
  activateForSessionKinds?: readonly string[];
}

export {
  QUICK_CHAT_RESTRICTED_SYSTEM_PROMPT,
  QUICK_CHAT_RESTRICTED_PROFILE,
  ISOLATED_TASK_BEHAVIOR_MODE,
  ISOLATED_TASK_SYSTEM_PROMPT,
  ISOLATED_TASK_PROFILE,
} from "../composition/behavior-profiles.js";

export interface EngineRunOptions {
  captureSessionV2Creation?: boolean | string;
  /** Private Host reservation linked to the canonical input record. */
  sessionInputToken?: string;
  /** Trusted host limits for this invocation, including continuations and children. */
  modelBudget?: import("../llm/model-attempt-budget.js").RunModelBudget;
  /** A trusted host may park between model rounds while the user owns a resource.
   * The tool result has already been recorded and its execution timer has ended. */
  pendingHostInput?: (
    signal?: AbortSignal,
  ) => Promise<{ input: string } | { cancelled: true }> | undefined;
  prepareBackgroundPark?: import("../runtime/background-wait.js").PrepareBackgroundPark;
  /** Park origin for a host-synthesized run that carries no user message id. */
  backgroundParkOrigin?: string;
  /** Host-owned implementations discarded with this turn. */
  registeredRunTools?: readonly RunToolRegistration[];
  /** The top-level loop now accepts steering for this exact run. */
  onSteerReady?: () => void;
  /** Host-resolved configured text connection, immutable for this run. */
  configuredModel?: import("../engine/configured-text-model.js").ConfiguredTextModelIntent;
  cwd?: string;
  /** Diagnostic origin label only; grants no workspace or storage authority. */
  modelTraceSource?: string;
  /** Trusted Host provenance for one admitted native plugin wake. */
  nativePluginId?: string;
  /** Trusted run-scoped root authorization. Protocol hosts must strip untrusted values. */
  workspaceContext?: import("../workspace/workspace-context.js").WorkspaceContext;
  onStream?: StreamCallback;
  signal?: AbortSignal;
  sessionId?: string;
  /** User-facing text persisted beside the full model-facing task. */
  displayText?: string;
  /** Internal protocol echo, sent only once the pending input is committed. */
  echoOnAdmission?: boolean;
  permissionMode?: NonNullable<EngineConfig["permissionMode"]>;
  /** `permissionMode` goes on from an earlier run, so it is no choice for the Session. */
  continues?: true;
  /** Host-selected sandbox mode for this turn only; other sandbox restrictions remain. */
  sandboxMode?: import("../tool-system/sandbox/index.js").SandboxMode;
  /** False narrows this turn's policy; true cannot relax an Engine-level prohibition. */
  allowBackgroundShells?: boolean;
  planMode?: boolean;
  approvalRouter?: ApprovalRouter;
  goal?: string | GoalConfig;
  mobileGoalBase?: import("../goal/lifecycle.js").GoalContinuation | null;
  /** Captured by Engine before asynchronous setup, never accepted from RPC. */
  goalWrite?: import("../session/goal-write.js").GoalWriteCondition;
  goalContinuation?: import("../goal/lifecycle.js").GoalContinuation;
  /** Run this standalone turn without explicit, persisted, or configured Goal mode. */
  disableGoal?: boolean;
  injected?: boolean;
  /** Internal receipt ids for a synthetic wake or a held result accompanying new input. */
  backgroundDelivery?: import("../session/background-continuation.js").BackgroundResultDelivery;
  /** The Host's own view of a team for the wake that delivers a member's result. Never from RPC. */
  teamWake?: import("../session/work-order.js").TeamWake;
  recoveredResults?: { ids: string[]; message: string };
  /** Why this run started; a background wake may end parked on remaining work. */
  trigger?: SessionRunTrigger;
  clientMessageId?: string;
  /** Private Main-issued Run nonce; Desktop rejects this field on all ordinary inbound paths. */
  operationBatchToken?: string;
  /** Called only after the requested reset is durable. */
  onContextArchived?: () => void;
  /**
   * Host-requested history boundary to archive after this run's user message
   * has been appended, but before the first model call. The current
   * `clientMessageId` is the exclusive end anchor.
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
  attachments?: InputAttachmentMeta[];
  /** Named per-run behavior profile supplied by interactive product surfaces. */
  behaviorMode?: RunBehaviorMode;
  /** Per-run hard tool allowlist. An empty list exposes no tools. */
  toolAllowlist?: readonly string[];
  /** Per-run hard Skill allowlist. An empty list exposes no Skills. */
  skillAllowlist?: readonly string[];
  /** Keep a fresh Session in process memory only and omit it from Session pickers. */
  ephemeral?: boolean;
  /**
   * Generic per-run parameters consumed by the active behavior profile
   * (createRunServices / buildVisibilityMeta / runtime-context injection).
   * Never persisted; never part of `task`.
   */
  profileParams?: Record<string, unknown>;
  /** Digital human bound to this Work Session; persisted on first use. */
  workspaceProfile?: string;
  /** Explicit choice for this Work Session. Omission retains its saved choice. */
  profileChoice?: import("../session/profile-choice.js").ProfileChoice;
  /**
   * Host-imposed narrow-only ceiling for this run's tool decisions, intersected
   * with the digital human's ceiling. Never grants anything.
   */
  permissionCeiling?: import("../permission-mode.js").PermissionMode;
  /**
   * Standing brief for this Session, injected as a system section every turn and
   * persisted on first use (see SessionState.sessionBrief).
   */
  sessionBrief?: string;
  /** Narrow the native message tool to team peers and optional steps. */
  sessionMessagePlan?: import("../types.js").SessionState["sessionMessagePlan"];
  /** Internal first delivery to a new recipient. Never a public Run parameter. */
  sessionMessageTeamId?: string;
  /** One delivery by the team router, including follow-ups. Never a standing role or grant. */
  teamAssignment?: true;
  teamContact?: import("../session/team-coordination.js").MemberContact;
  /** The lead Session's live questions and queued orders. They outlive this Engine. */
  teamCoordination?: import("../session/team-coordination.js").TeamCoordination;
  /** Private Host origin of a newly materialized group member. */
  sessionMessageOrigin?: "hub";
  /**
   * Host-authorized Sessions in the same project that this run may message.
   * The Engine validates the closed set against the source workspace
   * before exposing it to the model.
   */
  sessionMessageTargets?: readonly SessionMessageTarget[];
  /**
   * @deprecated Compat alias for `profileParams.runtimeContext` — bounded host
   * Pet world JSON; model-visible for this run, never persisted.
   */
  petRuntimeContext?: string;
  /**
   * @deprecated Compat alias for `profileParams.workspaces` — closed Workspace
   * choices available to DelegateWork for this Pet turn.
   */
  petWorkspaces?: readonly LegacyPetWorkspaceOption[];
  /** Durable classification requested only when creating a new session. */
  kind?: SessionKind;
  /** Trusted metadata for an interrupt redrive initiated by agent direction. */
  agentDirection?: {
    envelopeIds: string[];
    correlationIds: string[];
  };
  /** Trusted child writer generation used to fence mailbox drains. */
  runtimeGeneration?: number;
  /** Trusted child spawn snapshot; model/tool schemas never expose this field. */
  subAgentContinuation?: import("../types.js").SubAgentContinuation;
  /** Trusted runtime-only progress events; never model/tool input. */
  onAgentProgress?: (event: AgentRuntimeProgressEvent) => void;
}

export type AgentRuntimeProgressEvent =
  | {
      type: "phase";
      phase: "starting" | "model" | "tool" | "waiting-permission" | "compacting" | "finalizing";
      toolName?: string;
    }
  | { type: "usage"; usage: TokenUsage };

export interface ChildEngineRuntime {
  /** Release child-local resources after the entire supervised lifetime settles. */
  dispose?(): void | Promise<void>;
  run(task: string, options?: EngineRunOptions): Promise<EngineResult>;
  setAgentControlStateListener(listener: ((state: LiveChildState) => void) | undefined): void;
  setAgentDirectionsDeliveredListener?(
    listener: ((envelopeIds: string[]) => void) | undefined,
  ): void;
}

export interface ChildEngineRunner {
  createChild?(config: EngineConfig): ChildEngineRuntime;
  runChild(
    config: EngineConfig,
    task: string,
    options: Pick<
      EngineRunOptions,
      "signal" | "onStream" | "sessionId" | "subAgentContinuation" | "toolAllowlist" | "modelBudget"
    >,
  ): Promise<
    Pick<EngineResult, "text" | "sessionId" | "usage"> & Partial<Pick<EngineResult, "reason">>
  >;
}

export interface RunScopedDisposer {
  dispose(): void | Promise<void>;
}
