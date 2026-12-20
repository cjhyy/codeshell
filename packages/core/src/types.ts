/**
 * Core type definitions for the code-shell orchestration framework.
 */
import type { OpenAIResponsesReplay } from "./llm/openai-responses-replay.js";
export type { OpenAIResponsesReplay } from "./llm/openai-responses-replay.js";

import type { ProtocolStreamObservation, StreamEventMetadata } from "./protocol/stream-event.js";
import type { ToolFileChange, TurnDiffSnapshot } from "./session/turn-diff-types.js";
export type { ToolFileChange, TurnDiffFile, TurnDiffSnapshot } from "./session/turn-diff-types.js";
import type { GoalConfig, GoalLifecycleV1, GoalTerminal } from "./goal/lifecycle.js";
import type { ProfileChoice } from "./session/profile-choice.js";
import type {
  BackgroundWorktree,
  SessionItemEvent,
  SessionItemEventMetadata,
  UserMessageDisplayPayload,
  TurnUsage,
} from "./session/item-fold/events.js";
import type { ToolPresentation } from "./session/item-fold/limits.js";

export interface SubAgentWorktree {
  root: string;
  repositoryRoot: string;
  branch: string;
  baseRef: string;
}

export interface SubAgentDelivery {
  id: string;
  headRef: string;
  hasUncommittedChanges: boolean;
}

/** Trusted lifecycle metadata; never accepted from an Agent tool's model input. */
export interface SubAgentContinuation {
  version: 1;
  parentSessionId: string;
  /** null explicitly records an ephemeral agent, independent of later role defaults. */
  agentType: string | null;
  name?: string;
  description: string;
  maxTurns: number;
  model?: string;
  toolAllowlist?: string[];
  skillAllowlist?: string[];
  sandboxMode?: import("./tool-system/sandbox/index.js").SandboxMode;
  mcpAllowlist?: string[];
  appendSystemPrompt?: string;
  readOnlySession: boolean;
  /**
   * `parentWorkspaceRoot` is the real parent workspace root the spawner created
   * the worktree from and Git-verified it against; absent on older records.
   */
  worktree?: SubAgentWorktree & { parentWorkspaceRoot?: string };
}

// ─── Content & Messages ───────────────────────────────────────────

export interface ContentBlock {
  type: "text" | "tool_use" | "tool_result" | "image" | "reasoning";
  text?: string;
  /** Portable schema text; only a matching frozen declaration may render as a native reference. */
  discoveredTool?: { version: 1; name: string; schemaDigest: string };
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  content?: string | ContentBlock[];
  tool_use_id?: string;
  /**
   * 标记 tool_result 为出错,让 provider 据此设置 wire 层错误标志
   * (Anthropic 的 `is_error: true`)。不设的话,出错的工具只会以普通
   * content 文字回传,模型可能把超时/中断误当成成功。
   */
  is_error?: boolean;
  source?: { type: "base64"; media_type: string; data: string };
  // DeepSeek thinking-mode payload that must be echoed back verbatim
  // on the next request, alongside the assistant's content/tool_calls.
  reasoningContent?: string;
  openaiResponsesReplay?: OpenAIResponsesReplay;
  openRouterReplay?: import("./llm/openrouter-replay.js").OpenRouterReplay;
}

export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentBlock[];
  name?: string;
  tool_call_id?: string;
}

// ─── Tool Types ───────────────────────────────────────────────────

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Request-only discovery hint; never establishes execution eligibility. */
  deferLoading?: true;
  /** Omit this tool's result body from retained Goal-judge evidence. */
  sensitiveResult?: boolean;
}

export interface ToolCall {
  id: string;
  toolName: string;
  serverName?: string;
  /** Original provider-facing wrapper; execution uses the resolved toolName. */
  wireToolName?: "CallTool";
  args: Record<string, unknown>;
  /** Provider could not decode an argument object. Never execute the fallback args. */
  invalidArguments?: true;
  browser?: import("./session/item-fold/browser.js").BrowserActivity;
  /** Host-projected UI visibility. Does not affect execution or transcript retention. */
  uiVisibility?: "hidden" | "milestones" | "full";
  /** The tool definition's declared history presentation. Absent folds to `toolCall`. */
  presentation?: ToolPresentation;
}

export interface ToolResult {
  id: string;
  toolName: string;
  browser?: import("./session/item-fold/browser.js").BrowserActivity;
  /** Host-projected UI visibility. Does not affect the model-facing result. */
  uiVisibility?: "hidden" | "milestones" | "full";
  /** Echo of the call's declared presentation, for a result seen without its start. */
  presentation?: ToolPresentation;
  /**
   * The result body was removed before this event reached the Session output
   * journal (`redactEventForJournal`). History shows a placeholder only.
   */
  withheld?: true;
  /**
   * Sensitive tool results keep `result` as the model-facing value for the
   * current model round only. Persisted/displayed/streamed observers must use
   * `transcriptResult`/`displayResult` (or the standard placeholder) instead.
   */
  sensitive?: boolean;
  result?: string;
  displayResult?: string;
  transcriptResult?: string;
  /**
   * 结构化结果块(目前仅图片)。存在时优先于 `result` 用作发给 LLM 的
   * tool_result content —— view_image 用它把本地图片以 image ContentBlock
   * 回传,让 vision 模型能「看」自己生成的图。非视觉模型由 provider 的
   * stripVisionFromHistory 自动剥离,所以这里照常带图也安全。
   */
  contentBlocks?: ContentBlock[];
  error?: string;
  isError?: boolean;
  /**
   * Set by command-executing tools with sandbox visibility (Bash / background
   * shell / worktree / PowerShell) so the UI can show whether THIS call was isolated. `backend`
   * "off" means the command ran un-sandboxed (we surface it explicitly so the
   * user sees "未隔离" rather than guessing from an absent badge); "seatbelt"
   * / "bwrap" mean OS-level isolation applied. `network` is the policy that
   * was in force (absent when off). Tools with no sandbox visibility leave this
   * undefined and the UI renders no badge.
   */
  sandbox?: {
    backend: "off" | "seatbelt" | "bwrap";
    network?: "allow" | "deny";
  };
  /**
   * Set by AskUserQuestion / AskUserQuestionAsync so clients can redraw the
   * question from history. `result` stays the model-facing text and must not
   * be parsed to recover this outcome.
   */
  question?: AskUserQuestionOutcome;
  /**
   * Per-file changes the provider itself reported for this call (a Codex
   * `fileChange` item), already structured; never derived from `result` text.
   */
  fileChanges?: ToolFileChange[];
}

/**
 * How a model question ended, recorded beside its model-facing result. An
 * asynchronous question is only `asked`: its answer arrives later as the user
 * message whose client id is `ask-user-<requestId>`.
 */
export type AskUserQuestionOutcome =
  | { status: "answered"; answer: string }
  | { status: "timed_out" | "skipped" | "cancelled" }
  | { status: "asked"; requestId: string };

export type ToolSource = "builtin" | "mcp";

export type ToolPathPolicyOperation =
  | "read"
  | "write"
  | {
      /** Argument whose value decides whether this invocation reads or writes. */
      fromArg: string;
      /** Values that classify the operation as a read. */
      readValues?: string[];
      /** Values that classify the operation as a write. */
      writeValues?: string[];
      /** Fallback when the argument is absent or does not match either list. */
      default: "read" | "write";
    };

export interface ToolPathPolicy {
  kind: "arg";
  /** Argument containing a file or directory path. */
  arg: string;
  operation: ToolPathPolicyOperation;
  /** Use ctx.cwd when the argument is omitted. Useful for Glob/Grep roots. */
  defaultToCwd?: boolean;
}

/** Capability-owned resolver for compound inputs that reference multiple paths. */
export interface ToolPathResolver {
  operation: "read" | "write";
  resolve(args: Record<string, unknown>, cwd: string): readonly string[];
}

export interface RegisteredTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  source: ToolSource;
  serverName?: string;
  /** Server-supplied display label for a connection-owned tool. */
  clientHosted?: import("./tool-system/permission.js").ClientHostedToolAuthority;
  /** Original, unprefixed MCP tool name used by per-server allow/deny policy. */
  mcpToolName?: string;
  /**
   * Declarative UI/metadata hint for hosts, docs, and capability listings.
   * It is not an execution-policy input: PermissionClassifier does not read
   * RegisteredTool and runtime decisions come from explicit rules, permission
   * mode, approval backend, and tool-specific gates.
   */
  permissionDefault: PermissionDecision;
  isConcurrencySafe?: boolean;
  isReadOnly?: boolean;
  /**
   * Keep executing when an earlier call in the same model batch already
   * committed the authoritative host reply. Only for trusted bookkeeping tools
   * whose later calls the committed reply may describe (Mimi's DelegateWork);
   * every other sequential call after a committed reply is skipped.
   */
  runsAfterCommittedReply?: boolean;
  /** Used when file targets cannot be described as one direct schema argument. */
  pathResolver?: ToolPathResolver;
  /** Declaratively marks result bodies as sensitive for retained Goal evidence. */
  sensitiveResult?: boolean;
  /** How Session history presents this tool's calls. Undeclared tools are `toolCall`. */
  presentation?: ToolPresentation;
  /**
   * Calling this tool is communication or bookkeeping (asking the user,
   * arranging a notice, loading a tool schema), not work on the task. A run
   * that only called such tools reports `turn_complete.outcome.didWork: false`.
   */
  bookkeeping?: boolean;
  /**
   * Declarative file-path safety metadata. ToolExecutor enforces this before
   * dispatching the tool, so file access cannot depend on each tool handler
   * remembering to call path-policy manually.
   */
  pathPolicy?: ToolPathPolicy[];
  /**
   * Explicitly marks a path-looking tool as intentionally outside the file
   * policy layer. Used by tests/audits so new file tools fail closed unless
   * they either declare pathPolicy or document an exemption.
   */
  pathPolicyExempt?: boolean;
  /**
   * Override the default tool execution timeout (ms).
   * Falls back to DEFAULT_TOOL_TIMEOUT_MS (120s) if unset.
   * The caller of executeTool() can still override via options.timeoutMs.
   */
  timeoutMs?: number;
}

// ─── Transcript Events ────────────────────────────────────────────

export interface ArchiveAnchors {
  toClientMessageId: string;
  fromClientMessageId?: string;
  segmentId?: string;
}

export interface ArchiveRangeResult {
  before: number;
  after: number;
  /** This call wrote a new range marker to a persistent transcript. */
  persisted: boolean;
}

export type TranscriptEventType =
  | "model_request_boundary"
  | "model_request_attempt"
  | "message"
  | "tool_use"
  | "tool_result"
  | "summary"
  | "context_transfer"
  // Agent-written continuation notes are audit-only. A host-built checkpoint
  // replaces the model context without removing the original transcript.
  | "context_note"
  | "context_checkpoint"
  // A contiguous message span was archived into a summary. Written by
  // Engine.archiveTurnRange / appendArchiveMarker. Anchored by client message
  // ids (NOT indices — indices shift across restarts). toMessages() REPLACES
  // the [fromClientMessageId, toClientMessageId) span with the summary; this
  // is what makes topic-segment archival survive a process restart.
  // data = { summary, toClientMessageId, fromClientMessageId?, segmentId? }
  | "range_archive"
  | "content_replace"
  | "file_history"
  | "plan_operation"
  | "session_meta"
  // A sub-agent was spawned this turn. Written at spawn time (regardless of
  // whether it later completes, is interrupted, or still runs) so replay can
  // rebuild its card by reading sessions/<agentId>/ — without it a backgrounded
  // sub-agent leaves no trace in the parent transcript and vanishes on reopen.
  // data = { agentId, name, description }; agentId === the sub-agent's session
  // id (agent_id===childSid), the key to fetch that session's state + result.
  | "subagent"
  // Files attributed to a completed external DriveAgent run. Persisted in the
  // parent transcript so desktop replay rebuilds the same per-user-turn file
  // summary as the live background_agent_completed stream event.
  | "external_file_changes"
  // Execution-owned cumulative file changes; display evidence, never model context.
  | "turn_diff"
  | "turn_boundary"
  // Durable response receipt for a host-supplied clientMessageId. It is never
  // added to model context; duplicate submits replay the original EngineResult
  // instead of returning a synthetic empty response.
  | "run_result"
  /** Host receipt for a logical external run, anchored to its accepted user event. */
  | "external_run_result"
  | "run_input_admitted"
  | "goal_progress"
  // User interrupted the in-flight turn (pressed Stop). Persisted so a resume
  // can rebuild the renderer's "stopped" marker — without it the interrupted
  // turn loses its stopped flag on reload and wrongly folds behind the
  // "已处理 Xs ⌄" process-card header.
  | "turn_stopped"
  // A user_prompt_submit hook rewrote the prompt of an earlier message event.
  // Model replay uses the rewrite; display keeps the original. data = { messageEventId, content }
  // (session/prompt-rewrites.ts).
  | "prompt_rewrite"
  | "error";

export interface TranscriptEvent {
  id: string;
  type: TranscriptEventType;
  timestamp: number;
  turnNumber: number;
  data: Record<string, unknown>;
}

// ─── Session ──────────────────────────────────────────────────────

/**
 * Session lifecycle state persisted in state.json. `"active"` means a run is
 * currently in flight (or was, at the moment of the last heartbeat);
 * `"paused"` is a non-terminal hold (not a {@link TerminalReason}). Every
 * other value matches the TerminalReason the last run returned, so callers can
 * distinguish a user-cancelled session (`"aborted_streaming"`) from an actual
 * error (`"model_error"`, `"prompt_too_long"`, ...).
 */
export type SessionStatus = "active" | "paused" | TerminalReason;

/** Known first-party session origins. Hosts may contribute stable names of their own. */
export type BuiltinSessionOrigin = "desktop" | "tui" | "automation" | "subagent";
/**
 * Which host/context created a session. This is intentionally open: core
 * persists the provenance label but product hosts decide how to group/filter
 * it, so extension packages never need to add a literal back into core.
 */
export type SessionOrigin = BuiltinSessionOrigin | (string & {});
/**
 * Persisted session kind. "work" is the core default; extensions may own
 * additional kinds (e.g. the pet extension's "pet") — the open string form
 * keeps literal inference/autocomplete for "work" while allowing extension
 * kinds without a core enum change.
 */
export type SessionKind = "work" | (string & {});

export interface SessionWorkspace {
  /** Current execution root used when this session resumes. */
  root: string;
  kind: "main" | "worktree";
  worktree?: {
    path: string;
    branch: string;
    baseRef: string;
    createdBy: "codeshell";
  };
}

export interface SessionProjectBinding {
  projectId: string;
  mainRootId: string;
}

export interface ContextUsageAnchor {
  promptTokens: number;
  messageCount: number;
  estimateAtAnchor?: number;
  recordedAt: number;
  provider?: string;
  model?: string;
  toolSchemaDigest?: string;
}

/** Provenance for a user-visible session fork. Optional on legacy sessions. */
export interface SessionForkLineage {
  sessionId: string;
  /** `selection` copies hand-picked source ranges verbatim; they may be non-adjacent. */
  mode: "full" | "summary" | "selection";
  fromEventId?: string;
  throughEventId?: string;
  sourceEventCount: number;
  createdAt: number;
}

export interface SessionToolSelection {
  version: 2;
  /** Ordered top-level tools, frozen for the current prompt-cache cycle. */
  names: string[];
  /** Tools discovered in appended messages; eligibility still gates execution. */
  discovered: string[];
  /** Frozen schemas retain the prefix even when a tool is unavailable on resume. */
  frozenDefinitions?: ToolDefinition[];
  /** Complete frozen deferred catalog for native discovery; an empty array is authoritative. */
  deferredDefinitions?: ToolDefinition[];
  /** Cycle-start eligible catalog for behavior-section gates, independent of eager listings. */
  behaviorToolNames?: string[];
  /** Core version that captured this cycle's tool definitions. */
  cacheVersion?: string;
  /** Start time of the latest successful primary request, in Unix milliseconds. */
  lastRequestAt?: number;
  /** Model, provider and endpoint identity defining the current cache cycle. */
  cacheIdentity?: string;
}

export interface SessionState {
  sessionId: string;
  /** Durable local classification. Missing on legacy state and normalized to `work`. */
  kind?: SessionKind;
  /** Durable session choice. Legacy states may have only a named workspaceProfile. */
  profileChoice?: ProfileChoice;
  /** Legacy name for a session-bound digital human. */
  workspaceProfile?: string;
  /**
   * Standing brief for this Session, injected as system context on every run.
   *
   * Set when a team is summoned: the member's role, its teammates' Session ids
   * and the lead's playbook. It used to be pre-filled into the composer instead,
   * which read as if the *user* had typed a specification — and one stray edit or
   * Enter lost it. This is configuration for the agent, so it belongs in the
   * prompt, not the input box.
   */
  sessionBrief?: string;
  /** Prompt-cache tool state survives run boundaries without granting authority. */
  toolSelection?: SessionToolSelection;
  /**
   * Monotonic whole-state revision used by SessionManager.saveState as a CAS
   * token. Absent only on legacy state files; the first successful save
   * upgrades them. Detached writers with an older revision are rejected.
   */
  stateRevision?: number;
  /** Legacy persisted main-project root. Kept byte-compatible in state.json. */
  cwd: string;
  /** Current main/worktree execution pointer. Absent only on legacy state.json files. */
  workspace?: SessionWorkspace;
  /** Stable Desktop project identity. Absent on legacy/no-repo sessions. */
  project?: SessionProjectBinding;
  startedAt: number;
  model: string;
  provider: string;
  /** Desktop's last negotiated ACP binding, including evidence if its sidecar is lost. */
  externalAcpBinding?: { runtimeId: string; cwd: string; sessionIdDigest: string };
  /** Explicit configured text connection for this Session; never inferred from model labels. */
  modelConnectionId?: string;
  /**
   * Legacy/model-scoped usage summary. Some flows reset this accounting window
   * (for example model switches), so it must not drive whole-session metrics.
   */
  tokenUsage: TokenUsage;
  /**
   * Last provider-reported prompt-token count for the current context window.
   * Separate from cumulative tokenUsage; used only to seed context-size estimates
   * before the next provider response.
   */
  contextUsageAnchor?: ContextUsageAnchor;
  /**
   * What the prompt-submit hook said for the latest prompt (empty when it
   * said nothing). A hook reminder is repeated unless the hook said the same
   * for the prompt just before — see engine/run-context-ledger.ts.
   */
  promptSubmitHookMessages?: string[];
  /**
   * Exceptional boundary for the most recently persisted completed run.
   * Absent means `status === "completed"` is an ordinary final answer.
   */
  lastCompletionKind?: TurnCompletionKind;
  lastModelStop?: TurnOutcome["modelStop"];
  /** Time of the most recent run or status transition; metadata edits keep it stable. */
  runActivityAt?: number;
  /** Creation proof for admitted v2 workbench Sessions. Old state has no receipt. */
  sessionV2CreatedAt?: number;
  sessionV2Creation?: import("./session/creation.js").SessionCreationProof;
  /** Current run's durable user-message identity; optional on historical state. */
  runId?: string;
  /** Host checkpoint for accepting a recorded external Goal reply. */
  externalGoalReply?: {
    /** Canonical transcript event for the reply, also its public turn ID. */
    runId: string;
    /** A live reply was first recorded inside this preceding run's journal. */
    sourceRunId?: string;
    operationId: string;
    questionDigest: string;
    inputDigest: string;
    deviceId?: string;
    decision?: "Agree" | "Disagree";
    /** Journal head before the input/start pair, for cold verification. */
    after?: string;
    phase: "recording" | "accepted" | "delivered";
  };
  runPermissionProfile?: import("./session/run-permission-profile.js").RunPermissionProfile;
  /** Sticky recovery barrier after an output persistence/budget failure. */
  outputRecoveryIncomplete?: boolean;
  /** Immutable journal header pin, committed before any output cursor is published. */
  outputJournalIdentity?: string;
  /** Durable publication proof; v3 binds the sidecar across device renumbering. */
  outputJournalHead?: import("./session/output-journal-head.js").OutputHeadPin;
  outputJournalBinding?: import("./session/output-journal-binding.js").OutputJournalBinding;
  /** Explicit offline recovery evidence; historical gaps are never silently cleared. */
  outputIdentityRecovery?: Record<string, unknown>;
  outputHistoryRecovery?: import("./session/output-history-gap.js").OutputHistoryRecoveryRecord;
  /** Host-owned segmented storage admission, preserving the original cursor domain. */
  outputJournalStorage?: import("./session/output-journal-storage.js").OutputStoragePin;
  /** Host-only coverage proof; never authorizes a run or claims no-run output persistence. */
  outputCoverageIdentity?: string;
  outputCoverage?: import("./session/output-coverage-state.js").PersistedOutputCoverage;
  clientMessageId?: string;
  /**
   * Monotonic foreground prompt-cache counters, excluding auxiliary requests.
   * Separate from billed tokenUsage, which includes every request purpose.
   * Optional on legacy state.json files; SessionManager normalizes them on load.
   */
  /** Version 1 excludes auxiliary usage; legacy counters are migrated on load. */
  cacheUsageVersion?: 1;
  cumulativePromptTokens?: number;
  cumulativeCacheReadTokens?: number;
  cumulativeCacheCreationTokens?: number;
  turnCount: number;
  /**
   * Conversation-turn counter where ONE user message = one turn (incremented in
   * engine.run before the message hits the LLM). Distinct from `turnCount`,
   * which counts turn-loop iterations (a single user message can span many).
   * Tags file-history snapshots so turn-level `/undo` can revert exactly what
   * the last user message changed. Absent on legacy sessions → treated as 0.
   */
  turnSeq?: number;
  /**
   * Inclusive transcript cursor for the last naturally completed conversation
   * turn. It advances only when Engine.run finishes with reason="completed",
   * so a side fork can exclude a newer user message already persisted by an
   * in-flight run. Absent on legacy sessions and before the first completion.
   */
  completedThroughEventId?: string;
  /**
   * Presence distinguishes sessions written by the completed-snapshot cursor
   * implementation from legacy sessions. Version 1 with no cursor means the
   * latest completion could not establish a durable snapshot (for example a
   * transcript flush failure) and must fail closed instead of using the tail.
   */
  completedSnapshotVersion?: 1;
  /**
   * How far this session's conversation has been read for memories. A memory
   * closure reads only what follows it. Written by a detached field update
   * after a closure, never by a run's final state. Absent before the first
   * closure and on legacy sessions, where the whole transcript counts as unread.
   */
  memoryCursor?: import("./services/memory-closure.js").MemoryCursor;
  /** Frozen host-authorized instruction bindings; an empty array freezes the original version. */
  instructionContextStartEventId?: string;
  instructionContextRevisions?: string[];
  instructionSnapshots?: import("./skills/instruction-bindings.js").InstructionSnapshot[];
  invokedSkills: string[];
  /**
   * Owning parent session for a sub-agent run; `null` explicitly marks a
   * top-level session (post-create marker). Absent only on legacy sessions
   * written before this field existed — the desktop disk-rebuild uses
   * "key present && null" to tell a new top-level session apart from legacy.
   */
  parentSessionId?: string | null;
  /** Frozen, trusted sub-agent spawn scope used for continuation after restart. */
  subAgentContinuation?: SubAgentContinuation;
  subAgentDeliveries?: SubAgentDelivery[];
  /**
   * Durable archival timestamp (ms). Absent = not archived. Generic session
   * lifecycle marker: list surfaces filter it out by default. Set/cleared via
   * SessionManager.setSessionArchived.
   */
  archivedAt?: number;
  /** User-fork lineage; deliberately separate from sub-agent ownership. */
  forkedFrom?: SessionForkLineage;
  /**
   * Temporary child sessions live only in process memory. Ordinary
   * resume/session pickers omit them, and closing/expiry forgets them instead
   * of publishing state or transcript files. Absent on legacy sessions;
   * desktop also recognizes its historical `qchat-*` namespace.
   */
  ephemeral?: boolean;
  /**
   * Which host/context created this session. Desktop disk-rebuild shows only
   * `desktop` + `automation`. Absent on legacy sessions.
   */
  origin?: SessionOrigin;
  status: SessionStatus;
  /** Short summary derived from the first user message */
  summary?: string;
  /**
   * LLM-generated one-line title (auxModel, after the first turn). Distinct from
   * `summary` (the raw first-message fallback). Persisted so the sidebar shows
   * it after a localStorage wipe / disk rebuild — without this it lived only in
   * the renderer's localStorage index and was lost on reset.
   */
  title?: string;
  /** Persisted cost tracking state (survives process restart). */
  costState?: Record<string, unknown>;
  /** Canonical persisted and runtime Goal state. */
  goalLifecycle?: GoalLifecycleV1;
  /**
   * Legacy persisted input only. Runtime hydration removes this field and new writers omit it.
   * Active persistent goal (CC `/goal` style). Set once, it survives across
   * messages AND manual interrupts until the judge says it's met or the user
   * clears it. Absent → no active goal. When a run supplies a new goal it
   * REPLACES this (one active goal per session). The judge's `met` verdict and
   * `agent/goalClear` both clear it. Persisted so it survives resume/refresh;
   * on resume the objective carries over but the run-scoped turn/token/time
   * baselines reset (matching CC). See engine.run goal-resolution.
   */
  activeGoal?: GoalConfig;
  /**
   * Legacy persisted input only. Runtime hydration removes this field and new writers omit it.
   * Latest terminal goal instance (legacy/single-marker view). Kept alongside
   * the bounded goalTerminals identity set for backward-compatible readers.
   * Optional for backward compatibility with pre-tombstone state.json files.
   */
  goalTerminal?: GoalTerminal;
  /** Legacy persisted terminal history input; runtime hydration removes it. */
  goalTerminals?: GoalTerminal[];
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

// ─── Input Compilation ────────────────────────────────────────────

export interface CompiledInput {
  messages: Message[];
  rawText: string;
  options: InputOptions;
}

export interface InputOptions {
  slashCommand?: string;
  attachments?: Attachment[];
  mentionedFiles?: string[];
  images?: ImageAttachment[];
  allowedTools?: string[];
  modelOverride?: string;
}

export interface Attachment {
  path: string;
  content: string;
  mimeType: string;
}

export interface ImageAttachment {
  data: string;
  mediaType: string;
}

// ─── Permission ───────────────────────────────────────────────────

export type PermissionDecision = "allow" | "deny" | "ask";

export type PermissionMode = import("./permission-mode.js").PermissionMode;
export type { RunPermissionProfile } from "./session/run-permission-profile.js";

export interface PermissionRule {
  tool: string;
  argsPattern?: Record<string, string | RegExp>;
  decision: PermissionDecision;
  reason?: string;
}

export interface ApprovalRequest {
  clientHosted?: true;
  /** Originating engine session. Hosts use this only to route the prompt UI. */
  sessionId?: string;
  toolName: string;
  args: Record<string, unknown>;
  description: string;
  riskLevel: "low" | "medium" | "high";
}

/**
 * Scope of an "always allow" decision.
 *   "once"    — this single call only (default when always not set)
 *   "session" — remembered for the rest of the REPL session (in-memory)
 *   "project" — persisted to <cwd>/.code-shell/settings.local.json so it
 *               survives restart for the current project. Not committed.
 */
export type ApprovalScope = "once" | "session" | "project";

/**
 * Path granularity for a remembered file-tool grant (Write/Edit). Narrows the
 * remembered rule so "allow Write src/foo.ts for this session" doesn't become
 * "allow Write to ANY path".
 *   "file" — only this exact file
 *   "dir"  — this file's directory and its subdirectories
 *   "tool" — every path (the legacy tool-wide behavior)
 * Omitted → "tool" (back-compat). Ignored for non-file tools.
 */
export type ApprovalPathScope = "file" | "dir" | "tool";

export type ApprovalResult =
  | {
      approved: true;
      permanent?: boolean;
      always?: boolean;
      scope?: ApprovalScope;
      pathScope?: ApprovalPathScope;
      /** Used by AskUserQuestion to carry the user's free-text answer. */ answer?: string;
      /**
       * Approver-defined description of what this one prompt approved. The
       * executor passes it only to the same call's tool context, so the host
       * that runs the tool can refuse when it no longer matches. It never
       * grants anything and is not remembered with a session or project rule.
       */
      binding?: unknown;
    }
  | {
      approved: false;
      reason?: string;
      /** A host/policy failure is distinct from an explicit user denial. */
      failure?:
        | "denied"
        | "cancelled"
        | "session_closed"
        | "owner_lost"
        | "timed_out"
        | "unavailable"
        | "policy_denied";
      always?: boolean;
      scope?: ApprovalScope;
    };

// ─── Turn Loop ────────────────────────────────────────────────────

export type TurnPhase =
  | "pre_check"
  | "model_call"
  | "post_check"
  | "tool_exec"
  | "context_mgmt"
  | "hook_notify"
  | "complete"
  | "error";

export interface TurnResult {
  text: string;
  toolCalls: ToolCall[];
  status: "completed" | "tool_use" | "error" | "max_turns" | "aborted";
  error?: string;
}

export type TerminalReason =
  | "completed"
  | "stop_hook_prevented"
  | "hook_stopped"
  | "prompt_too_long"
  | "model_error"
  /** The input exists, but no durable result is available to replay safely. */
  | "replay_incomplete"
  /** A claimed external write is pending, uncertain, or failed independent verification. */
  | "unverified_write"
  /** A Native-approved batch ended before every fixed item was independently verified. */
  | "batch_incomplete"
  | "aborted_streaming"
  | "aborted_tools"
  | "max_turns"
  | "goal_budget_exhausted"
  | "image_error";

// ─── Streaming ────────────────────────────────────────────────────

export interface TaskInfo {
  id: string;
  subject: string;
  activeForm?: string;
  status: "pending" | "in_progress" | "completed" | "stopped";
}

export type PromptTokenSource =
  | "provider_usage"
  | "anchor_delta"
  | "anchor_rescale"
  | "calibrated_estimate"
  | "heuristic_estimate"
  | "session_cumulative";

export type PromptTokenConfidence = "high" | "medium" | "low";

/**
 * Why a syntactically completed engine run did not finish its logical task.
 * Absent means the model reached an ordinary final response. Consumers that
 * manage durable work can use this to avoid treating an async handoff or a
 * Goal-control boundary as objective completion.
 */
export type TurnCompletionKind = "background_wait" | "goal_control_stop" | "limit_stop";

/** Why a run started; see `session_started.trigger`. */
export type SessionRunTrigger = "user" | "host_message" | "background_wake";

/**
 * What a top-level run did, reported on its `turn_complete`. Optional and
 * additive: sub-agent runs do not report one, and hosts fall back to reading
 * the event stream when it is absent.
 */
export interface TurnOutcome {
  /** The provider ended this reply with an explicit policy stop. */
  modelStop?: "refused" | "filtered";
  /**
   * The run called at least one tool that is real work (not one declared
   * `bookkeeping`), or was started by a background wake.
   */
  didWork: boolean;
  /**
   * What the run is stopped on, when it cannot continue by itself:
   * - `user`: the Goal paused until the user replies (the judge asked a
   *   question, or the continuation cap was reached);
   * - `goal_exhausted`: the Goal ran out of budget or turns and was closed
   *   (`goal_progress` status `exhausted`);
   * - `limit`: the run's own token budget stopped it (`limit_stop`).
   */
  blockedOn?: "user" | "limit" | "goal_exhausted";
  /** The last thing that happened to the Goal in this run. `paused` means parked, still active. */
  goal?: "met" | "cleared" | "paused";
  /** The run yielded to background work that will wake the Session (`background_wait`). */
  backgroundPending: boolean;
  /** Why the run started, when the host that queued it said. */
  trigger?: SessionRunTrigger;
}

export type StreamEvent = StreamEventMetadata & SessionItemEventMetadata & StreamEventPayload;

type StreamEventPayload =
  | ({ type: "turn_diff"; agentId?: string } & TurnDiffSnapshot)
  // Emitted once per run() as soon as the Engine has resolved the session
  // id (resume vs. create). Lets the client know the authoritative sid
  // *before* run() resolves, which matters for mid-turn `/sid` lookups.
  | {
      type: "session_started";
      sessionId: string;
      /** Creation receipt emitted only by the run that created a durable project session. */
      createdSessionAt?: number;
      /** Persisted run identity replaced when this run opened the session. */
      previousRunId?: string;
      /** Start of the whole logical submission, before run preparation. */
      startedAt?: number;
      /**
       * Why this run started, when the host knows. Optional and additive:
       * `user` is the attached client's own submit (including an answer to
       * an earlier question), `host_message` an ordinary user message another
       * Session or host queued (SendMessageToSession), and `background_wake`
       * core waking an idle Session to act on finished background work.
       */
      trigger?: SessionRunTrigger;
      /** Finished background work this `background_wake` run continues from. */
      backgroundWorkIds?: string[];
      promptTokens: number;
      promptTokensSource?: PromptTokenSource;
      promptTokensConfidence?: PromptTokenConfidence;
    }
  // A host queued an ordinary user turn in this Session (for example through
  // SendMessageToSession). Engine persists the same text as a normal user
  // message; this event lets live clients render the bubble immediately.
  | ({
      type: "session_user_message";
      text: string;
      clientMessageId?: string;
      sessionId?: string;
      injected?: boolean;
      /**
       * The user's answer to a Goal question, taken into the run that asked it.
       * It is shown, but it continues that run instead of starting a turn.
       */
      withinRun?: boolean;
      authority?: "user" | "agent" | "system" | "policy";
    } & UserMessageDisplayPayload)
  // Emitted once, fire-and-forget, after the FIRST turn of a session
  // completes: an LLM-generated one-line title for the sidebar. Best-effort
  // — absent on failure / when aux model unavailable.
  | { type: "session_title"; sessionId: string; title: string }
  /**
   * The preceding deltas are durable under this cursor. A timer checkpoint
   * only announces a cursor. An automatic summary can commit a checkpoint
   * of its own. Neither creates a history row or restores live activity.
   */
  | {
      type: "output_checkpoint";
      agentId?: string;
      autoCompact?: import("./protocol/stream-event.js").AutoCompactProgress;
    }
  | { type: "stream_request_start"; turnNumber: number; messageId?: string; agentId?: string }
  // A host-queued user message was spliced into the running turn at the
  // turn-loop step boundary (Engine.enqueueSteer / 引导不打断注入). The client
  // uses this to flip a queued "待注入" chip to "已注入". `id` echoes the host's
  // queue-entry id so it can remove exactly that pending draft from its panel
  // (insert-time and bubble-display are decoupled — the panel item lives until
  // THIS event confirms the engine actually consumed it).
  | ({
      type: "steer_injected";
      text: string;
      id?: string;
      /** New producers bind the queued input identity to this Session. */
      sessionId?: string;
    } & UserMessageDisplayPayload)
  | { type: "text_delta"; text: string; tokens?: number; agentId?: string }
  | { type: "tool_use_start"; toolCall: ToolCall; agentId?: string }
  | {
      type: "tool_use_args_delta";
      toolCallId: string;
      args: Record<string, unknown>;
      agentId?: string;
    }
  | { type: "tool_result"; result: ToolResult; agentId?: string }
  | { type: "assistant_message"; message: Message; messageId?: string; agentId?: string }
  | {
      type: "turn_complete";
      reason: TerminalReason;
      /** Final run result, after tool/steer/Goal continuations have settled. */
      text?: string;
      completionKind?: TurnCompletionKind;
      backgroundWaitId?: string;
      outcome?: TurnOutcome;
      agentId?: string;
      /** Whole logical submission timing, independent of individual tool spans. */
      startedAt?: number;
      completedAt?: number;
      /** Monotonic elapsed milliseconds; unaffected by wall-clock adjustments. */
      durationMs?: number;
      /** This run's own usage, never the Session's cumulative counters. */
      usage?: TurnUsage;
    }
  // Goal mode visibility: emitted each time the goal judge re-prompts the
  // model ("not_met", carries the judge's `gaps` + the running round count),
  // when the goal is finally judged complete ("met", round = total rounds),
  // and when the continuation cap / run budget forces a stop ("exhausted").
  // The UI renders one marker bar per event so the user can count rounds.
  // No extra LLM call — `gaps` reuses the verdict the judge already produced.
  | {
      type: "goal_progress";
      /** Concrete goal instance; absent only on legacy replayed events. */
      goalId?: string;
      /** Edit/pause/resume revision for stale-event fencing. */
      revision?: number;
      status: "not_met" | "met" | "exhausted" | "approaching_limit";
      round: number;
      gaps?: string;
      /** For "approaching_limit": turns left before the maxTurns cap (TODO 3.1). */
      turnsRemaining?: number;
      /** For "approaching_limit": consecutive blocks left before maxStopBlocks (TODO 3.1). */
      stopBlocksRemaining?: number;
      /** For "approaching_limit": which ceiling is closest — drives UI copy + extend default. */
      nearest?: "turns" | "stopBlocks";
      /** The Goal stopped to wait for the user's answer to this question (wait_for_user). */
      waitingForUser?: string;
      /**
       * Structure of that question: whether it needs the user's explicit
       * consent, and for a choice 1-3 short questions with mutually exclusive
       * options (recommended first; `default` names another one the agent
       * would take). `waitingForUser` stays the plain-text form, so clients
       * that ignore this field still show the question.
       */
      waitingForUserDetail?: {
        level: "preference" | "consent";
        questions?: Array<{
          id: string;
          header?: string;
          question: string;
          options: Array<{ label: string; description?: string }>;
          default?: string;
        }>;
      };
      /**
       * A question shown to the user while the Goal keeps running (an external
       * runtime's non-blocking wait_for_user). Unlike `waitingForUser` it does
       * not stop the Goal or its clock; a marker that parks on it carries
       * `waitingForUser` instead. Repeated on every marker while unanswered.
       */
      openQuestion?: string;
      /** Structure of `openQuestion`, shaped like `waitingForUserDetail`. */
      openQuestionDetail?: {
        level: "preference" | "consent";
        questions?: Array<{
          id: string;
          header?: string;
          question: string;
          options: Array<{ label: string; description?: string }>;
          default?: string;
        }>;
      };
      /**
       * The Goal paused with this marker, and why: one of its limits ran out,
       * or the user stopped it. `gaps` restates it for people; code that
       * branches on the cause (notices, clients) reads this field.
       */
      pauseReason?: "time_budget" | "token_budget" | "turn_limit" | "no_progress" | "user_stop";
      /**
       * The Goal parked on finite background work instead of being judged
       * unmet: the run ends and the work's completion wakes it. `tasks` are
       * display-only, already-sanitized labels (untrusted text).
       */
      waiting?: {
        kind: "background_work";
        sinceMs: number;
        tasks?: Array<{ kind: string; label: string; id?: string }>;
      };
      /**
       * Goal-level accounting as of `atMs`: `rounds` (= `round`) counts judged
       * attempts across every run of this goal; `activeMs` is running plus
       * background-wait time, excluding paused/user-wait time.
       */
      progress?: { rounds: number; activeMs: number; atMs: number };
      agentId?: string;
    }
  // Persistent goal lifecycle (CC /goal style). `goal_set` fires when a send
  // establishes or REPLACES the session's active goal (`replaced` true on
  // replace). `goal_cleared` fires on explicit clear (agent/goalClear) — the
  // judge-met path emits goal_progress(met) instead. The UI keeps an
  // "active goal" per session from these + goal_progress.
  | {
      type: "goal_set";
      goalId?: string;
      revision?: number;
      objective: string;
      replaced: boolean;
      paused?: boolean;
      /** When the objective was set (epoch ms); drives the elapsed-time display. */
      setAtMs?: number;
    }
  | {
      type: "goal_updated";
      goalId?: string;
      revision?: number;
      objective: string;
      paused: boolean;
      setAtMs?: number;
    }
  | { type: "goal_cleared"; goalId?: string; revision?: number }
  | { type: "error"; error: string; agentId?: string }
  | { type: "tombstone"; messageId: string; agentId?: string }
  | Extract<
      SessionItemEvent,
      {
        type:
          | "approval_requested"
          | "approval_resolved"
          | "question_closed"
          | "background_work_started"
          | "background_work_updated";
      }
    >
  | ProtocolStreamObservation
  | { type: "task_update"; tasks: TaskInfo[]; agentId?: string }
  // 记忆被召回(用户拍板可见性):MemoryRead 命中一条记忆时发出,渲染端显示
  // 「📖 读取了记忆 X」,让用户肉眼看到持久记忆真的被用上了。usageCount 记账
  // 在工具内做,本事件仅为 UI 可见性。
  | {
      type: "memory_recalled";
      name: string;
      scope: "user" | "dream";
      location: "global" | "project" | "profile";
      agentId?: string;
    }
  | { type: "thinking_delta"; text: string; agentId?: string }
  | {
      type: "agent_start";
      agentId: string;
      name?: string;
      description: string;
      agentType?: string;
      /** The tool call that spawned this agent, when the producer knows it. */
      toolCallId?: string;
      /** The agent that spawned this one, for nested sub-agents. */
      parentAgentId?: string;
    }
  | {
      // A sync sub-agent crossed the auto-background threshold and was detached
      // (handoffToBackground): still RUNNING, just no longer blocking the parent
      // turn. The UI uses this to render "转后台 · 运行中" and to keep the agent out
      // of turn_complete's done-sweep (it's not an orphan). Distinct from
      // agent_start (foreground running) and agent_end (finished).
      type: "agent_backgrounded";
      agentId: string;
      name?: string;
      description: string;
      agentType?: string;
    }
  | {
      type: "agent_end";
      agentId: string;
      name?: string;
      description: string;
      text?: string;
      error?: string;
      agentType?: string;
      delivery?: { childSessionId: string; id: string };
    }
  | {
      // Periodic liveness ping for backgrounded agents (B). The worker emits
      // every ~30s with the agentIds still running, so the UI knows they're
      // alive (vs stuck/dead) even during long LLM requests where no other
      // event fires.
      type: "agent_heartbeat";
      agentIds: string[];
      ts: number;
    }
  | { type: "tool_summary"; summary: string; toolCallIds?: string[]; agentId?: string }
  | {
      type: "context_compact";
      strategy:
        | "micro"
        | "summary"
        | "window"
        | "snip"
        | "emergency"
        | "compacted"
        | "range"
        | "notes";
      before: number;
      after: number;
      agentId?: string;
    }
  | {
      /** Persisted summary-only history transferred into a newly forked session. */
      type: "context_transfer";
      summary: string;
      sourceSessionId: string;
      fromEventId: string;
      toEventId: string;
      sourceEventCount: number;
      estimatedTokens: number;
    }
  | {
      type: "usage_update";
      promptTokens: number;
      promptTokensSource?: PromptTokenSource;
      promptTokensConfidence?: PromptTokenConfidence;
      /**
       * Provider-reported prompt-cache counts, forwarded so the UI can show a
       * cache hit rate in the context-ring tooltip. Present only when the LLM
       * response carried them (authoritative-usage emits); omitted on the
       * message-estimate emits that fire between LLM calls.
       */
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      /** Foreground-only cache counter semantics, including migrated history. */
      cacheUsageVersion?: 1;
      /**
       * Accumulated prompt-cache metrics for the current user submission/run.
       * These include foreground model/tool steps and max-token continuations, and
       * reset for the next submission rather than each model response.
       */
      singleTurnPromptTokens?: number;
      singleTurnCacheReadTokens?: number;
      singleTurnCacheCreationTokens?: number;
      singleTurnCacheHitRate?: number;
      /**
       * Whole-session monotonic prompt-cache counters/rate. Unlike the legacy
       * session* fields below, these are not derived from the resettable
       * tokenUsage accounting window.
       */
      cumulativePromptTokens?: number;
      cumulativeCacheReadTokens?: number;
      cumulativeCacheCreationTokens?: number;
      cumulativeCacheHitRate?: number;
      /**
       * Legacy aliases of foreground cumulative cache counts across runs.
       * These drive the "本会话累计命中率" tooltip independently of the billed
       * tokenUsage window and the per-response provider counts above.
       */
      sessionCacheReadTokens?: number;
      sessionCacheCreationTokens?: number;
      sessionPromptTokens?: number;
      /** Provider-reported completion tokens for the latest and whole thread. */
      completionTokens?: number;
      cumulativeCompletionTokens?: number;
      agentId?: string;
    }
  // B2.2 — background sub-agent/job finished (completed | failed | cancelled). Mirrors the
  // shape of NotificationItem in tool-system/builtin/agent-notifications.ts
  // so adapters between the two paths are trivial. Sub-agent cancellation stays
  // silent, but DriveAgent cancellation enqueues a cancelled event so the
  // detached external CLI job does not leave a session waiting forever.
  | {
      type: "background_agent_completed";
      browserWork?: import("./session/item-fold/browser.js").BrowserWork;
      agentId: string;
      name?: string;
      description: string;
      status: "completed" | "failed" | "cancelled";
      /**
       * What kind of background work this was. Lets UIs localize the
       * completion toast (e.g. a shell shows "命令完成" not the raw English
       * description, which is written for the agent's wakeup notification).
       * Absent for legacy sub-agent notifications (treated as "agent").
       */
      workKind?: "agent" | "shell" | "video" | "cc";
      /** For workKind === "shell": the command that ran (for a friendly label). */
      command?: string;
      /** Background shell process exit code, absent when terminated by a signal. */
      exitCode?: number;
      /** Background shell termination signal. This does not imply user cancellation. */
      signal?: string;
      /** Final assistant text (status === "completed" only). */
      finalText?: string;
      /** Error message (status === "failed" or "cancelled" only). */
      error?: string;
      /** External Claude/Codex session id, when workKind === "cc". */
      ccSessionId?: string;
      /** Files attributed to an external DriveAgent transcript. */
      changedFiles?: string[];
      changedFilesProvenance?: import("./session/external-file-provenance.js").ExternalChangedFilesProvenance;
      /** Working directory used to canonicalize relative/absolute path aliases. */
      cwd?: string;
      /** Client id of the real user turn that launched this background work. */
      originClientMessageId?: string;
      /** Operations refused by permissions; "completed" then means degraded. */
      permissionDenials?: number;
      /** Operations the worker's sandbox refused without asking; also degraded. */
      sandboxBlocked?: number;
      /** Isolated worktree the work ran in, and what happened to it. */
      worktree?: BackgroundWorktree;
      /**
       * Closes a foreground DriveAgent's start/completion pair. The caller got
       * the answer as its tool result, so this is a journal record, not a wake.
       */
      foreground?: true;
      /** When the bg agent finished (Date.now() value). */
      enqueuedAt: number;
    };

/**
 * Convenience extraction so SDK consumers and tests can import the
 * `background_agent_completed` payload shape without re-destructuring
 * the StreamEvent union themselves.
 */
export type BackgroundAgentCompletedEvent = Extract<
  StreamEvent,
  { type: "background_agent_completed" }
>;

export type StreamCallback = (event: StreamEvent) => void | Promise<void>;

// ─── LLM ──────────────────────────────────────────────────────────

export type { ClientDefaults, LLMConfig, LLMResponse, LLMStreamChunk } from "./llm/types.js";

// ─── MCP ──────────────────────────────────────────────────────────

export type MCPTransport = "stdio" | "sse" | "streamable-http" | "inprocess";

export interface MCPServerConfig {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: MCPTransport;
  headers?: Record<string, string>;
  /**
   * (stdio) NAMES of env vars to forward from the parent process to the
   * spawned server. The value is read from `process.env` at connect time —
   * the secret itself is never stored in config. Explicit `env` overrides.
   */
  envVars?: string[];
  /**
   * (HTTP) NAME of an env var whose value is sent as
   * `Authorization: Bearer <value>`. Read from `process.env` at connect time.
   */
  bearerTokenEnvVar?: string;
  /**
   * (HTTP) Map of header-name → env-var-NAME. Each header's value is read
   * from the named env var at connect time, keeping secrets out of config.
   */
  envHeaders?: Record<string, string>;
  /**
   * (HTTP) id of a stored credential (token/link/oauth) to use as Bearer auth.
   * OAuth credentials inject their current access token. Resolved at connect
   * time via CredentialStore; the secret is never stored in MCP config. Wins
   * over bearerTokenEnvVar.
   */
  credentialRef?: string;
  /**
   * Toggle a server off without deleting its config (mirrors Codex's
   * `enabled` field). Absent or `true` → connected; only the literal
   * `false` disables it. Filtered in MCPManager.connectAll so the
   * connection is never attempted; the entry stays in settings so the
   * UI toggle can flip it back on. See connectAll().
   */
  enabled?: boolean;
  /** Stop a native Run if this enabled server fails to initialize. */
  required?: boolean;
  /**
   * Exact MCP tool-name allowlist. Undefined exposes every discovered tool;
   * an empty list exposes none. `disabledTools` is applied afterwards.
   */
  allowedTools?: string[];
  /** Exact MCP tool-name denylist, applied after `allowedTools`. */
  disabledTools?: string[];
  /** Per-attempt initialization timeout; defaults to 30 seconds (maximum 120 seconds). */
  connectTimeoutMs?: number;
  /** Additional attempts after initialization timeouts only; defaults to 1 (maximum 2). */
  connectRetries?: number;
  /**
   * Return MCP `image` content to a vision-capable model as image blocks
   * instead of spilling it to ~/.code-shell/mcp_images. Opt-in per server
   * because screenshots cost tokens; meant for computer-use servers whose
   * observations are only useful when the model sees the pixels. Non-vision
   * models and oversized images still fall back to the spill path.
   */
  inlineImages?: boolean;
  /** Use a dedicated Run connection for user-confirmed MCP forms. */
  elicitation?: "form" | "url" | "form-and-url";
}

/**
 * User-supplied supplement for a PLUGIN-provided MCP server, keyed by the
 * server's `<plugin>:<server>` name. Stored globally under
 * `settings.mcpServerOverrides` and layered onto the plugin's config at merge
 * time (see mergePluginMcpServers). Only user-controlled server/tool policy
 * and env/credential fields are allowed — command/args/url/transport stay
 * owned by the plugin manifest so an update is never shadowed by a stale copy.
 */
export interface MCPServerOverride {
  /** Per-server user policy. Allows one server to be disabled without disabling its owner plugin. */
  enabled?: boolean;
  /** Stop a native Run if this enabled plugin server fails to initialize. */
  required?: boolean;
  /** User policy layered over the plugin server's reviewed connection identity. */
  allowedTools?: string[];
  disabledTools?: string[];
  connectTimeoutMs?: number;
  connectRetries?: number;
  env?: Record<string, string>;
  envVars?: string[];
  /** (HTTP) id of a stored token/link/oauth credential used as Bearer auth. */
  credentialRef?: string;
  bearerTokenEnvVar?: string;
  envHeaders?: Record<string, string>;
}

// ─── Settings ─────────────────────────────────────────────────────

/**
 * Shell-hook configuration entry from settings.json. Each entry binds
 * a hook event to a shell command. The command runs as a child process
 * on every emit (filtered by `matcher` when present), receives ctx
 * JSON on stdin, and returns a HookResult JSON on stdout. See
 * src/hooks/shell-runner.ts for the protocol spec.
 */
export interface SettingsHookConfig {
  event: string;
  command: string;
  /**
   * Optional regex (matched with new RegExp(matcher).test(toolName)) to
   * filter which tools fire this hook. Currently honored for
   * pre_tool_use / post_tool_use / on_tool_start / on_tool_end /
   * on_permission_check / file_changed. Ignored for events without a
   * meaningful toolName (session/turn/prompt/notification/compact).
   */
  matcher?: string;
  /** Per-hook timeout in milliseconds. Defaults to 60_000. */
  timeout_ms?: number;
  /**
   * Optional working directory for the spawned command. Defaults to
   * Engine.cwd. Useful for hooks that need to run in a sibling repo.
   */
  cwd?: string;
}

export interface Settings {
  model: {
    provider: string;
    name: string;
    apiKey?: string;
    baseUrl?: string;
    temperature?: number;
    maxTokens?: number;
  };
  permissions: {
    defaultMode: PermissionMode;
    rules: PermissionRule[];
  };
  context: {
    maxTokens: number;
    compactAtRatio: number;
    summarizeAtRatio: number;
    microcompactFloorRatio: number;
  };
  session: {
    storageDir: string;
    maxHistory: number;
  };
  mcpServers: Record<string, MCPServerConfig>;
  instructions: {
    fileName: string;
    scanDirs: string[];
  };
  output: {
    format: "text" | "json" | "jsonl" | "stream-json";
  };
  /**
   * Optional shell-hook entries. Engine reads on construction and
   * registers a wrapper handler per entry that spawns the command and
   * parses the HookResult. Empty / missing = no shell hooks.
   */
  hooks?: SettingsHookConfig[];
}

// ─── Input attachments ───────────────────────────────────────────────
// Shared shape used by both the engine (run input, steer queue, image
// policy) and the protocol layer (RunParams / stream events). Lives here
// so engine code never has to reach up into protocol/.

export type InputAttachmentKind = "image" | "file" | "directory";

export type InputAttachmentOrigin =
  | "paste"
  | "os-drop"
  | "file-panel"
  | "picker"
  | "mention"
  | "generated"
  | "mobile"
  | "im-gateway"
  | "tool";

export interface InputAttachmentMeta {
  id: string;
  sessionId: string;
  kind: InputAttachmentKind;
  origin: InputAttachmentOrigin;
  path: string;
  absPath: string;
  relPath?: string;
  mime?: string;
  size: number;
  sha256: string;
  originalName?: string;
  createdAt: number;
  sourcePath?: string;
  width?: number;
  height?: number;
  vision?: {
    include: boolean;
    mediaPath?: string;
    detail?: "low" | "standard" | "high";
  };
  directory?: {
    treePath?: string;
    truncated?: boolean;
    entryCount?: number;
  };
}

// ─── Legacy pet wire aliases ─────────────────────────────────────────
// Structural mirrors of @cjhyy/code-shell-pet's delegation shapes. They keep
// the deprecated petWorkspaces / petWorkDelegation wire fields typed without
// core importing the pet domain. New clients send RunParams.profileParams and
// read RunResult.extensions instead.

export interface LegacyPetWorkspaceOption {
  id: string;
  name: string;
  description?: string;
}

export interface LegacyPetWorkDelegation {
  workspaceId: string;
  objective: string;
  reusableSessionId?: string;
}

export type {
  ExternalChangedFilesProvenance,
  ExternalChangedFileRef,
  ExternalGitBlobRef,
} from "./session/external-file-provenance.js";
