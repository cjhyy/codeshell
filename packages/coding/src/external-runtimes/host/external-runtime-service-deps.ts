import type { ExternalRuntimeMainCallbackPort } from "./external-runtime-main-callbacks.js";
import type {
  ExternalRuntimeAdmission,
  ExternalRuntimeDescriptor,
  startExternalRuntimeSession,
} from "../index.js";
import type { ExternalRuntimeMainAuthority } from "./external-runtime-authority.js";
import type {
  AdmitExternalRun,
  ExternalImmediateDelegation,
  ExternalRunAutoApproves,
  ExternalRuntimeMimi,
  ExternalRuntimeMimiHost,
  ExternalSessionCreation,
  ExternalSessionTitles,
} from "./external-runtime-host-contracts.js";
import type { ExternalApprovalDecision } from "./external-runtime-approval-request.js";
import type {
  StreamEvent,
  FeatureFlagOverrides,
  ToolContext,
} from "@cjhyy/code-shell-core/extension";
import type { NotificationResultClaim } from "@cjhyy/code-shell-core/extension/host";
import type { RuntimeLaunch } from "./external-runtime-launch.js";
import type { ExternalRuntimeMemory } from "./external-runtime-memory.js";
import type { writeExternalRuntimeBinding } from "./external-runtime-binding.js";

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
  listRunning?(sessionId: string): Array<{ kind: string; label: string; id?: string }>;
  /** Abort jobs and clear queued results when their owning Session closes. */
  dropSession(sessionId: string): void;
}

export interface ExternalMemoryIndexInput {
  projectDir: string;
  profileDir?: string;
}

export interface ExternalRuntimeServiceDeps {
  admitRun?: AdmitExternalRun;
  /** Required where another process holds the operation ledger's key. */
  operationLedger?: import("./external-runtime-operations.js").ExternalOperationLedger;
  titles?: ExternalSessionTitles;
  creation?: ExternalSessionCreation;
  /** Host-only, never crosses the renderer or device boundary. */
  writerChanged?(id: string, conflict?: import("./writer-recovery.js").WriterConflict): void;
  immediateDelegation?: ExternalImmediateDelegation;
  mimiSessionsRead?: import("./external-runtime-tool-presets.js").ExternalMimiSessionsRead;
  /** Mimi's tools and manager profile; a Host without Mimi leaves it out. */
  mimi?: ExternalRuntimeMimi;

  readMemoryIndex?(input: ExternalMemoryIndexInput): Promise<string | null>;
  /** Resolved feature flags for this workspace. */
  featureFlags: () => FeatureFlagOverrides;
  /** Main callbacks that start requests and submissions name by token. */
  mainCallbacks?: ExternalRuntimeMainCallbackPort;
  /** Whether the owner renderer still exists; omitted means it does. */
  ownerAlive?: (webContentsId: number) => boolean;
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
  emit: (sessionId: string, event: StreamEvent, queuedAtTerminal?: number) => void;
  /** Resolve stable project authority from Desktop's main-owned registry. */
  readMainAuthority: (mainRoot: string, sessionId?: string) => ExternalRuntimeMainAuthority;
  /** Keep renderer-side Stop routing in sync even when main starts the runtime. */
  sessionStateChanged?: (sessionId: string, active: boolean, ownerWebContentsId?: number) => void;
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
    options?: {
      signal?: AbortSignal;
      /** Asked by a background worker: stopping a turn leaves the prompt up. */
      detached?: boolean;
      attempt?: import("./external-runtime-approval-turn.js").ExternalApprovalAttempt;
      promptOrigin?: import("./external-runtime-approval-turn.js").ExternalPromptOrigin;
    },
  ) => Promise<ExternalApprovalDecision>;
  /** A message somebody sent was accepted: per-request host state starts over. */
  userTurnInterrupted?: (sessionId: string) => void;
  userTurnStarted?: (sessionId: string) => void;
  /**
   * Throws while another producer (the native worker) still runs this Session.
   * A new external run would otherwise claim `runId` from under it.
   */
  assertRunAdmissible?: (sessionId: string) => void;
  /** Drop any prompt still on screen for a session that is going away. */
  cancelApprovals?: (sessionId: string, options?: { keepDetached?: boolean }) => void;
  /** Mimi's work-session reporting and owner-turn notice handlers, bound at runtime start. */
  mimiTools?: () => ExternalRuntimeMimiHost | undefined;
  /** Enables real DriveAgent background delivery for external runtimes. */
  backgroundWork?: ExternalRuntimeBackgroundWorkDelivery;
  /** Injectable sidecar writer; failure must never orphan an otherwise-live runtime. */
  writeBinding?: typeof writeExternalRuntimeBinding;
  /** Resolve the executable before reserving resources; injectable for tests. */
  prepareRuntimeLaunch?: (
    cwd: string,
    descriptor: ExternalRuntimeDescriptor,
  ) => Promise<RuntimeLaunch>;
  admitRuntime?: (
    id: string,
    cwd: string,
    validate: (descriptor: ExternalRuntimeDescriptor) => void,
  ) => Promise<ExternalRuntimeAdmission>;
  /** Proof minted by Main on the scope's private port, separate from workspace authorization. */
  isLocalRuntimeOwner?: (
    request: import("./external-runtime-lifecycle.js").ExternalRuntimeStartRequest,
  ) => boolean;
  runtimeDirectory?: Pick<
    import("./external-runtime-directory.js").ExternalRuntimeDirectory,
    "resolveBuiltin" | "models" | "approvedRuntime"
  >;
  /** Start the provider runtime; injectable for tests (production: the real CLI). */
  startSession?: typeof startExternalRuntimeSession;
  providerFactories?: Parameters<typeof startExternalRuntimeSession>[0]["providerFactories"];
  codexThreadWriter?: Parameters<typeof startExternalRuntimeSession>[0]["codexThreadWriter"];
  /** Separate background maintenance; never lends the foreground CLI or tool lease. */
  memory?: Pick<ExternalRuntimeMemory, "schedule" | "cancel" | "dispose">;
}

/** Host and native composition supply the authority belonging to the process that owns the Session. */
export interface ExternalRuntimeLifecycleDeps extends Omit<
  ExternalRuntimeServiceDeps,
  | "registerSession"
  | "releaseSession"
  | "userTurnStarted"
  | "userTurnInterrupted"
  | "assertRunAdmissible"
> {
  assertRunAdmissible?(sessionId: string): void | Promise<void>;
  registerSession(sessionId: string, cwd: string, owner?: number): void | Promise<void>;
  releaseSession(sessionId: string): void | Promise<void>;
  userTurnStarted?(sessionId: string): void | Promise<void>;
  beforeInterrupt(sessionId: string, keepGoal: boolean): void | Promise<void>;
  captureHistoryWrite(sessionId: string): () => void;
  /** The Host's rule for answering an approval without a person. */
  runProofAutoApproves: ExternalRunAutoApproves;
  /** Acquire native effects for exactly one physical provider round. */
  openProviderTurn?(sessionId: string, signal: AbortSignal): Promise<() => Promise<void>>;
  createMainToolDispatch: typeof import("./external-runtime-interactive-tools.js").createExternalMainToolDispatch;
}
