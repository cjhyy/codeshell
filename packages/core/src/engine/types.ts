/**
 * Public Engine configuration & result types.
 *
 * Extracted out of engine/engine.ts so consumers (protocol server, run
 * factory, product layer, engine/disk-defaults, SDK index) can import the
 * Engine's *types* without importing the 3000-line Engine *implementation* —
 * which would pull the whole engine module (and its transitive deps) into a
 * type-only consumer and make engine.ts a "type water tower". engine.ts
 * re-exports these names, so existing `import { EngineConfig } from
 * "../engine/engine.js"` callers keep working; new callers should prefer
 * `engine/types.js`.
 */

import type {
  ClientDefaults,
  LLMConfig,
  SessionOrigin,
  TerminalReason,
  TokenUsage,
  TurnCompletionKind,
  TurnOutcome,
} from "../types.js";
import type { AgentPresetName } from "../preset/index.js";
import type { GoalConfig, GoalTerminationReason } from "../goal/lifecycle.js";
import type { ApprovalBackend, ApprovalRouter } from "../tool-system/permission.js";
import type { SandboxConfig } from "../tool-system/sandbox/index.js";
import type { CostStateStore } from "./cost-store.js";
import type { AskUserFn, AskUserAsyncFn } from "../tool-system/builtin/ask-user.js";
import type { SettingsScope } from "../settings/manager.js";
import type { EngineRuntime } from "./runtime.js";
import type { HookEventName } from "../hooks/events.js";
import type { HookHandler } from "../hooks/registry.js";
import type { AgentModule, ResolvedComposition } from "../composition/types.js";
import type { RunBehaviorProfile } from "./run-types.js";
import type { LegacyPetWorkDelegation } from "../types.js";

/** Per-run host capabilities. Each child owns its resources and approval identity. */
export interface ChildHostBindings {
  browserBridge?: EngineConfig["browserBridge"];
  askUser?: AskUserFn;
  askUserAsync?: AskUserAsyncFn;
  injectCredentialToBrowser?: EngineConfig["injectCredentialToBrowser"];
  approvalBackend?: ApprovalBackend;
  /** Called only after the child obtains its live transcript writer lease. */
  activate?(): void;
  /** Why something the child asked for was refused without anyone being there to answer. */
  unanswered?(): string | undefined;
  dispose(): void;
}

export type ChildHostBindingsFactory = (input: {
  /** Owner in the parent stream. A resumed child's session id can be different. */
  agentId?: string;
  parentSessionId: string;
  sessionId: string;
  signal?: AbortSignal;
}) => ChildHostBindings;

export interface EngineConfig {
  llm: LLMConfig;
  /** An explicit launch connection supersedes the Session's saved model on first use. */
  overrideSessionModel?: boolean;
  /** Native Host reverse-RPC custody; never loaded from Settings or tool arguments. */
  /** Trusted Host injection. The public Agent protocol never accepts a ledger transport. */
  operationLedger?: import("../operations/host-transport.js").OperationLedgerTransport;
  /** The parent Run's external writes, set in memory by the spawner so a child's count there too. */
  operationAttempts?: import("../operations/controller.js").OperationAttempts;
  operationBatchAuthority?: (
    input: import("../operations/desktop-batch-authority-client.js").DesktopOperationBatchAuthorityInput,
    options: { signal?: AbortSignal },
  ) => Promise<
    import("../operations/desktop-batch-authority-client.js").DesktopOperationBatchAuthorityResult
  >;
  /**
   * Cross-model runtime knobs (temperature/timeout/retryMaxAttempts/imageDetail).
   * Stays stable across hot model switches — only `llm` rotates. When omitted,
   * Engine reads settings.json (model.temperature, images.detail) on construction.
   */
  clientDefaults?: ClientDefaults;
  cwd?: string;
  /** Trusted host-provided root authorization for runs created by this Engine. */
  workspaceContext?: import("../workspace/workspace-context.js").WorkspaceContext;
  maxTurns?: number;
  /**
   * Override the goal-mode consecutive-stop-block cap (TODO 3.1). Falls back to
   * goal.maxStopBlocks, then GOAL_DEFAULT_MAX_STOP_BLOCKS. See resolveMaxStopBlocks.
   */
  maxStopBlocks?: number;
  maxToolCallsPerTurn?: number;
  permissionMode?: "default" | "acceptEdits" | "dontAsk" | "bypassPermissions" | "auto" | "plan";
  preset?: AgentPresetName;
  enabledBuiltinTools?: string[];
  disabledBuiltinTools?: string[];
  /**
   * Precompiled composition from the host root — the single source of truth
   * for module contributions. Mutually exclusive with modules / capabilities
   * / extensionModules.
   */
  composition?: ResolvedComposition;
  /** AgentModules for library consumers; Engine compiles them once. */
  modules?: readonly AgentModule[];
  /**
   * Named per-run behavior profiles selectable via EngineRunOptions.behaviorMode
   * or a profile's activateForSessionKinds. Merged (by id, later wins) over the
   * core defaults and any ExtensionModule.behaviorProfiles.
   */
  behaviorProfiles?: readonly RunBehaviorProfile[];
  /**
   * When false, `Bash(run_in_background=true)` is rejected and the
   * background-shell tools are disabled (design §5.5). Set false by
   * unattended automation/cron hosts — no one is there to reap a long-lived
   * dev server. Defaults to true (interactive sessions allow it).
   */
  allowBackgroundShells?: boolean;
  /** Trusted host snapshots for an isolated, fresh Engine. Never accepted from model/RPC input. */
  instructionSnapshots?: readonly import("../skills/instruction-bindings.js").InstructionSnapshot[];
  customSystemPrompt?: string;
  appendSystemPrompt?: string;
  responseLanguage?: string;
  userProfile?: string;
  instructions?: { compatClaude?: boolean; compatCodex?: boolean };
  /**
   * Goal mode: when set, the engine registers a GoalStopHook on `on_stop`
   * so the turn loop runs until the session model judges this goal met
   * (bounded by maxStopBlocks + maxTurns). Orthogonal to permissionMode —
   * the desktop UI defaults permission to bypass when a goal is set, but
   * the engine treats the two independently.
   *
   * Accepts a raw string (objective only) or a full GoalConfig (objective +
   * optional token/time budgets); the run boundary normalizes it once.
   */
  goal?: string | GoalConfig;
  sessionStorageDir?: string;
  /** Borrowed Host custody, inherited by children; caller owns disposal. Node defaults to 0600 keys. */
  modelRequestSigner?: import("../model-request-boundary/types.js").ModelRequestSigner;
  maxContextTokens?: number;
  /** Override settings.context.strategy and the active behavior profile's default. */
  contextStrategy?: "summary" | "notes";
  approvalBackend?: ApprovalBackend;
  /** Bind child resources to this interactive host without sharing a browser target. */
  createChildHostBindings?: ChildHostBindingsFactory;
  /** Connection-scoped permission approval router supplied by an interactive host. */
  approvalRouter?: ApprovalRouter;
  hooks?: EngineHookConfig[];
  askUser?: AskUserFn;
  /** Display questions immediately; deliver later answers as session input. */
  askUserAsync?: AskUserAsyncFn;
  /** Trusted host policy for native browser tools, captured at run start. */
  browserVisibility?: "hidden" | "milestones" | "full";
  /** Browser automation bridge (browser_* tools). Wired by the host (desktop)
   *  after construction via setBrowserBridge. Undefined → tools degrade. */
  browserBridge?: import("../tool-system/browser-bridge.js").BrowserBridge;
  /** Trusted Host PDF parser Node resolver; cannot be set through protocol settings. */
  documentParserExecutable?: import("../tool-system/context.js").ToolContext["documentParserExecutable"];
  /** Host-backed workspace switch bridge (desktop only). */
  workspaceBridge?: import("../tool-system/workspace-bridge.js").WorkspaceBridge;
  /** Host-backed panel discovery/focus bridge (interactive Desktop only). */
  panelBridge?: import("../tool-system/panel-bridge.js").PanelHostBridge;
  /** Inject a cookie credential into the built-in browser (InjectCredential
   *  tool). Wired by the host after construction via setInjectCredential.
   *  Undefined → the tool degrades with a clear "no browser" error. */
  injectCredentialToBrowser?: import("../tool-system/context.js").InjectCredentialFn;
  mcpServers?: Record<string, import("../types.js").MCPServerConfig>;
  /**
   * Optional opaque store for per-session cost/usage state. When provided,
   * Engine calls `restore()` on session resume and `serialize()` at the end
   * of each `run()` and stores the blob on the session. Without this the
   * Engine doesn't persist cost state — it's a UI concern.
   */
  costStore?: CostStateStore;
  /** Request-based accounting owner; children inherit it without importing aggregate totals. */
  usageLedger?: import("../cost-ledger/store.js").UsageLedger;
  /**
   * True when the Engine runs in a no-UI / one-shot context (e.g. the `run`
   * command). Currently controls InvestigationGuard soft-mode: in headless
   * we never hard-block a tool call because there is no human to retry.
   * Defaults to false.
   */
  headless?: boolean;
  /**
   * When true, treat like headless for InvestigationGuard soft-mode — a
   * read-only session should never be hard-blocked for repeated reads.
   */
  readOnlySession?: boolean;
  /**
   * Sandbox configuration for shell-tool execution. When omitted, headless
   * runs default to "auto" (Seatbelt on macOS / bwrap on Linux when
   * available) and interactive runs default to "off" because a human is in
   * the loop to approve commands.
   */
  sandbox?: SandboxConfig;
  /**
   * True when this Engine is itself a sub-agent (spawned by another
   * Engine's Agent tool). Threaded into ToolContext so the Agent tool can
   * refuse re-entry — defense in depth against the tool-list strip in
   * spawn(): if a tool registry regression ever leaks Agent into a child's
   * pool, the runtime check still blocks the call.
   */
  isSubAgent?: boolean;
  /** Trusted native Agent context captured from the parent run. */
  childProfileScope?: import("./run-setup.js").ChildProfileScope;
  /**
   * Top-level parent Session id of a sub-agent, set in memory by the spawner
   * (never read from disk). Sub-agents cannot nest, so the parent is the root.
   */
  parentSessionId?: string;
  /**
   * Hard skill isolation for a sub-agent. When set, this Engine only lists
   * and invokes skills in this allowlist (applied on top of disabledSkills).
   * Set by the spawn() closure from the role definition's `skills:`
   * frontmatter. Undefined → inherit the parent's full skill pool.
   */
  skillAllowlist?: string[];
  /**
   * Host/context that created this Engine's sessions — written to state.json's
   * `origin` so the desktop disk-rebuild can filter the sidebar (desktop +
   * automation shown; tui hidden). Sub-agents override to "subagent".
   */
  origin?: SessionOrigin;
  /**
   * Host-specific builtin tool surface. Desktop replaces the legacy core
   * worktree tools with SwitchSessionWorkspace because Electron main owns the
   * authoritative workspace switch service and UI refresh path.
   */
  builtinToolHost?: string;
  /**
   * Optional shared EngineRuntime providing pre-constructed shared resources
   * (modelPool, toolRegistry, etc.). When provided, Engine uses these instead
   * of constructing its own. Existing callers that omit this field continue to
   * work unchanged — T11 will migrate them.
   */
  runtime?: EngineRuntime;
  /** Optional explicit host owner for an Engine created without a shared Runtime. */
  lifetimeScope?: import("../composition/lifetime.js").LifetimeScope;
  /**
   * Which disk config layers this Engine may read. Defaults to 'project' —
   * the safe default: a library/SDK embedding never silently inherits the
   * host user's personal ~/.code-shell config (keys, models, MCP, hooks); it
   * only reads the project-level ${cwd}/.code-shell that travels with a repo.
   * Host-terminal entrypoints (TUI/desktop/CLI) pass 'full' to restore the
   * managed+user+project+local behavior. 'isolated' reads no disk at all.
   * Subagents inherit the parent Engine's scope. See SettingsScope.
   */
  settingsScope?: SettingsScope;
  /**
   * Workspace trust for the project directory (`cwd`). When `false`, the
   * project's own `.code-shell/settings.{json,local.json}` contribute only the
   * fields reviewed in settings/project-trust.ts. The user/managed layers are
   * never gated.
   *
   * Undefined asks the host's registered decision. When the Session manager
   * reopens a Session without one it honors the last explicit refusal, if any.
   * Other projects default to trusted. Desktop hosts pass the decision from their
   * per-directory trust store; when it's "unknown" they should pass `false`
   * (fail-closed) until the user grants trust.
   */
  projectTrusted?: boolean;
}

export interface EngineHookConfig {
  event: HookEventName;
  handler: HookHandler;
  priority?: number;
  name?: string;
}

export interface EngineResult {
  /** Returned from the transcript for this client message without executing another turn. */
  replayed?: true;
  /** Physical request accounting identity of this execution; replay keeps it. */
  runId?: string;
  text: string;
  reason: TerminalReason;
  completionKind?: TurnCompletionKind;
  backgroundWaitId?: string;
  /** Safe provider failure category, never the provider's response text. */
  modelFailure?: "quota";
  modelStop?: TurnOutcome["modelStop"];
  /** Startup refused this synthetic input before provider dispatch. Only an edit
   * of this same active Goal permits one fresh queued attempt. */
  goalContinuationHeld?: { retryGoalId?: string };
  /** Goal-specific stop outcome; omitted for ordinary completion/met verdicts. */
  goalTermination?: GoalTerminationReason;
  sessionId: string;
  turnCount: number;
  usage: TokenUsage;
  /**
   * Structured results reported by the run's active behavior profile, keyed by
   * profile id (each profile's reportResult(key, value) calls land under
   * extensions[profileId][key]). Absent when no profile reported anything.
   */
  extensions?: Record<string, unknown>;
  /**
   * Present only when Mimi successfully invoked DelegateWork during this run.
   * @deprecated Compat mirror of `extensions.pet?.workDelegation`.
   */
  petWorkDelegation?: LegacyPetWorkDelegation;
}
