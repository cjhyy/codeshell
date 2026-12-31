/** The commands, results and Host services of Mimi's manager dispatch. */
import type {
  PetLongTask,
  PetLongTaskClosureDecision,
  PetClosureClaim,
  PetLongTaskContinuationDecision,
  PetLongTaskCompletionTarget,
  PetWorkExecutionBackend,
  PetExecutionTarget,
  PetExecutionBinding,
  PetExecutionOption,
  PetFollowUpItem,
  PetFollowUpWake,
  PetOutboundTargetOption,
  PetContextOriginRef,
  PetGroundedTaskRef,
} from "../index.js";
import type { PetPersonalization } from "../browser/pet-settings.js";
import type { PetChatAttachment } from "../browser/pet-chat-attachments.js";
import type {
  MimiReferenceStatus,
  MimiSessionSelection,
} from "../browser/mimi-session-references.js";
import type { SessionDirectoryReader } from "../index.disclosure.js";
import type {
  InputAttachmentMeta,
  HostWorkerRequestOptions,
  TaskInboxPetView,
  TaskInboxPetViewOptions,
} from "./host-contracts.js";
import type { PetChatAttachmentContext } from "./pet-chat-attachment-context.js";
import type { PetContextLinkStore } from "./pet-context-links.js";
import type { PetWorldContextInput } from "./pet-dispatch-helpers.js";
import type { PetHostActionReceiptStore } from "./pet-host-action-receipts.js";
import type * as noticeGate from "./pet-notice-turn-gate.js";
import type { PetNoticeStateSource, PetRecentProactiveSource } from "./pet-notice-world.js";
import type { PetSegmentClosed, PetSegmentTurnStart } from "./pet-segment-controller.js";
import type {
  PetNavigationRequest,
  PetNavigationResult,
  DesktopPetProjectionSnapshot,
} from "./pet-state-aggregator.js";

/** Proof that an external engine accepted one delegated input. */
export interface PetExternalRuntimeReceipt {
  operationId: string;
  sessionId: string;
  /** The canonical accepted input event and the output journal's logical run ID. */
  turnId: string;
  outputReferenced?: true;
}

/** The exact live external run that owns one delegated input. */
export interface PetExternalWorkGeneration {
  runtimeEpoch: number;
  runId: string;
}

/** Controls over delegated work running in an external engine. */
export interface PetExternalWork {
  workGeneration(
    sessionId: string,
    clientMessageId: string,
    runId?: string,
  ): PetExternalWorkGeneration | undefined;
  controlDelegatedWork(
    sessionId: string,
    clientMessageId: string,
    expected: PetExternalWorkGeneration,
    action: "append" | "cancel",
    inputId: string,
    text: string,
  ): Promise<boolean>;
}

export interface PetAutoDelegation {
  estimatedMinutes?: number;
  /** Shared Mimi turn for distinct launches issued together. */
  requestClientMessageId?: string;
  clientMessageId: string;
  task: string;
  workspacePath: string | null;
  /** Host-selected source attachments; model-provided paths never grant access. */
  inputAttachments?: {
    cwd: string;
    sessionId: string;
    attachments: InputAttachmentMeta[];
  };
  /** Explicit backend selected from DelegateWork; omitted means CodeShell. */
  executionBackend?: PetWorkExecutionBackend;
  executionTarget?: PetExecutionTarget;
  /** Only the Host task journal can pin a previously resolved model. */
  executionBinding?: PetExecutionBinding;
  /** Existing host-validated Work Session to continue; absent means create. */
  targetSessionId?: string;
  /** Original user objective, separate from a continuation's recovery prompt. */
  originalObjective?: string;
  /** Original durable Goal objective when `task` is a resume/recovery instruction. */
  goalObjective?: string;
  /** Arm `goalObjective` only while the Session has no current Goal. */
  requireNoGoal?: true;
  /** Original launch id when retrying a new Work Session refused before first admission. */
  retryCreationOf?: string;
  /** Only explicit resume of a cold external runtime can unpause the checked version. */
  goalContinuation?: { goalId: string; revision: number; resumePaused?: true };
  /** Host-validated route for the eventual proactive completion receipt. */
  completionTarget?: PetLongTaskCompletionTarget;
  /** Bounded autonomous manager-continuation depth. */
  continuationDepth?: number;
  /**
   * Host re-drive of an accepted delegation (manager continuation, resume,
   * retry): the Session already received Mimi's delegation brief.
   */
  redrive?: boolean;
}

export type PetStartedDelegation = Omit<
  PetAutoDelegation,
  | "targetSessionId"
  | "originalObjective"
  | "goalObjective"
  | "requireNoGoal"
  | "retryCreationOf"
  | "goalContinuation"
  | "completionTarget"
  | "continuationDepth"
  | "redrive"
  | "inputAttachments"
  | "executionBinding"
> & {
  sessionId: string;
  taskId?: string;
  receipt?: PetExternalRuntimeReceipt;
  reusedSession: boolean;
};

export interface PetLongTaskClosureReport {
  text: string;
  replyTo?: PetLongTaskClosureDecision["replyTo"];
  /** The durable task has moved to a different attempt or terminal state. */
  superseded?: true;
  /** True when Mimi successfully started one bounded autonomous follow-up. */
  continued: boolean;
  delegation?: PetStartedDelegation;
  delegationError?: string;
  /** Host-validated outcomes for actions Mimi explicitly requested in the closure turn. */
  hostActions?: PetHostActionExecution[];
}

export interface PetSessionReport {
  reportId: string;
  sourceSessionId: string;
  message: string;
  attachmentPaths?: string[];
  deliveryRequest?: { channel: string };
}

export interface PetSessionReportResult {
  text: string;
  routedToOrigin: boolean;
  hostActions?: PetHostActionExecution[];
}

export interface PetReusableSessionCandidate {
  sessionId: string;
  workspacePath: string | null;
  title: string;
  updatedAt: number;
  status?: "active" | "paused" | "completed" | "failed" | "cancelled";
}

export interface PetHostActionContext {
  originClientMessageId: string;
  /** Host-authored slot within the persisted manager result. */
  actionIndex?: number;
  /** Host clock captured before Mimi begins composing this turn. */
  requestedAt: number;
  /** Host-authenticated route of the current IM turn, never model supplied. */
  completionTarget?: PetLongTaskCompletionTarget;
  /**
   * Host-authenticated sender within the target. completionTarget addresses a
   * conversation for delivery, but binding also needs to know WHO is speaking:
   * a group target is shared, so routing by target alone would let one
   * member's binding capture another member's messages.
   */
  senderId?: string;
  /** Adapter-authenticated private-chat signal; unknown conversations cannot bind. */
  isDirectMessage?: boolean;
  originRef?: PetContextOriginRef;
  groundedTasks?: PetGroundedTaskRef[];
}

/** Host-side executor for one Mimi host-action kind; throws to signal failure. */
export type PetHostActionExecutor = (
  payload: Record<string, unknown>,
  context?: PetHostActionContext,
) => Promise<Record<string, unknown>>;

/** Outcome of executing one host action Mimi requested this turn. */
export interface PetHostActionExecution {
  kind: string;
  payload: Record<string, unknown>;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: string;
}

export type PetDispatchCommand =
  | { type: "get_global_status" }
  | { type: "list_pending" }
  | { type: "stop_chat"; clientMessageId?: string }
  | { type: "open_session"; target: PetNavigationRequest }
  | {
      type: "chat";
      message: string;
      clientMessageId?: string;
      /** Per-Pet-session model-pool key selected by the user. */
      model?: string;
      preferredProjectPath?: string;
      recentSessions?: MimiSessionSelection;
      attachments?: InputAttachmentMeta[];
      /** Main-only wake authority; renderer IPC deliberately rejects this field. */
      hostWake?: PetFollowUpWake;
      /** In-process callback for the admitted foreground gateway turn. */
      onAdmitted?(): void;
      /**
       * Main-only: the owner's paired phone app. Its turns keep desktop
       * semantics (no Gateway route); only the stated source differs.
       */
      entrance?: "mobile-app";
      source?: {
        kind: "im-gateway";
        /** Original inbound text before a host handoff adds other context. */
        originalMessage?: string;
        unstableMessageId?: true;
        accountId?: string;
        threadId?: string;
        channel: string;
        target?: string;
        /** Authenticated sender within the target (important for group chats). */
        senderId?: string;
        isDirectMessage?: boolean;
        capabilities: PetImChannelCapabilities;
        channels?: readonly PetImGatewayChannel[];
      };
    };

export interface PetImGatewayChannel {
  channel: string;
  capabilities: PetImChannelCapabilities;
}

export interface PetImChannelCapabilities {
  inbound: {
    text: true;
    attachments: readonly ("image" | "file" | "audio" | "video")[];
  };
  outbound: {
    text: true;
    plainText?: boolean;
    maxTextLength?: number;
    button: "native" | "link";
    attachments: readonly ("image" | "file" | "audio" | "video")[];
    maxAttachments?: number;
    maxAttachmentBytes?: number;
  };
}

export type PetDispatchResult =
  | {
      ok: false;
      code: "unsupported-in-phase-1" | "invalid-command" | "worker-error";
      message?: string;
      /** The turn of this message id is recorded as failed; the same id only replays it. */
      settled?: true;
      referenceStatus?: MimiReferenceStatus;
    }
  | {
      ok: true;
      type: "global_status";
      version: number;
      generation: number;
      observedAt: number;
      workerState: DesktopPetProjectionSnapshot["workerState"];
      petSessionId: string;
      runningCount: number;
      queuedCount: number;
      pendingCount: number;
      sessions: DesktopPetProjectionSnapshot["sessions"];
      taskInbox?: TaskInboxPetView;
      chatInputs?: Array<{
        clientMessageId: string;
        message: string;
        attachments?: PetChatAttachment[];
        createdAt: number;
        pending: boolean;
      }>;
    }
  | {
      ok: true;
      type: "pending_list";
      pending: DesktopPetProjectionSnapshot["pending"];
      taskInbox?: TaskInboxPetView;
    }
  | { ok: true; type: "chat_stopped"; stopped: boolean }
  | { ok: true; type: "open_session"; result: PetNavigationResult }
  | {
      ok: true;
      type: "chat";
      petSessionId: string;
      result: unknown;
      /**
       * Host-authored reply after a launch or incomplete run outcome is known.
       * Consumers use this instead of the model's speculative status and
       * persist it as a replacement in Mimi's visible transcript.
       */
      authoritativeReply?: string;
      /** True when the host handled /clear without calling the manager model. */
      contextCleared?: boolean;
      referenceStatus?: MimiReferenceStatus;
      /** How this input entered Mimi's durable Session. */
      inputDisposition?: "turn" | "steered";
      /** The input joined another in-flight turn, so this request owns no separate reply. */
      suppressReply?: boolean;
      delegation?: PetStartedDelegation;
      delegations?: PetStartedDelegation[];
      /**
       * Present when Mimi decided to delegate but the Work Session could not be
       * launched. The chat turn still succeeds (her reply is in `result`); this
       * only records the delegation side effect that failed.
       */
      delegationError?: string;
      /** Present when Mimi requested host actions this turn; one outcome each. */
      hostActions?: PetHostActionExecution[];
    };

export interface PetDispatchOptions {
  metadata: { ensure(): Promise<{ petSessionId: string }> };
  aggregator: {
    getSnapshot(): DesktopPetProjectionSnapshot | Promise<DesktopPetProjectionSnapshot>;
    resolveNavigation(request: PetNavigationRequest): Promise<PetNavigationResult>;
    refreshCatalog?(emit?: boolean, opts?: { full?: boolean }): Promise<void>;
  };
  worker: {
    requestWorker(
      method: string,
      params: Record<string, unknown>,
      options: HostWorkerRequestOptions,
    ): Promise<
      { ok: true; result: unknown } | { ok: false; message: string; code?: number; settled?: true }
    >;
    /** Optional live stream tap used to confirm that a queued steer was actually consumed. */
    subscribeOutbound?(
      listener: (line: string, snapshotEntry?: { sessionId: string; event: unknown }) => void,
    ): () => void;
  };
  /** Host adapter retaining the same Pet profile/result contract for external managers. */
  externalRuntime?: {
    run(
      params: Record<string, unknown>,
    ): Promise<
      | { ok: true; result: unknown }
      | { ok: false; message: string; code?: number; settled?: true; archived?: true }
    >;
    stop(sessionId: string): Promise<unknown>;
    resetContext?(sessionId: string): Promise<void>;
  };
  externalWork?: PetExternalWork;
  hostCwd: string;
  /** Bounded source-scoped attachment context retained across follow-up messages. */
  attachmentContext?: Pick<PetChatAttachmentContext, "remember" | "list" | "clear">;
  /** On-disk sessions root backing Mimi's read-only Sessions disclosure tool. */
  sessionsRootDir?: string;
  sessionsDirectory?: SessionDirectoryReader;
  /** Mimi manager model used when a channel does not provide an explicit override. */
  managerModel?(): Promise<string | null>;
  /**
   * An owner message waits behind a running reply (queued), joined it
   * (merged), or started its own turn after waiting (null).
   */
  chatInputState?(clientMessageId: string, state: "queued" | "merged" | null): void;
  /** Owner-authored settings applied only to Mimi manager turns. */
  personalization?(): Promise<PetPersonalization> | PetPersonalization;
  voiceContext?(): Promise<string>;
  listExecutionTargets?(): Promise<
    Array<{ workspacePath: string | null; targets: PetExecutionOption[] }>
  >;
  listWorkspaces?(): Promise<Array<{ path: string; name: string }>>;
  listReusableSessions?(): Promise<PetReusableSessionCandidate[]>;
  /** A preview for Sessions this turn may name. Never used for authorizing a run. */
  sessionPermissions?(sessionIds: string[]): Promise<ReadonlyMap<string, string>>;
  /** The same actionable items shown in the desktop Needs follow-up section. */
  listFollowUps?(managerModel?: string | null): Promise<PetFollowUpItem[]>;
  /** Opaque, host-authorized proactive owner destinations. */
  listOutboundTargets?(): Promise<PetOutboundTargetOption[]>;
  /**
   * Exact lookup used only to add host-owned follow-up sources to the reusable
   * candidate set before the manager prompt is built. Model output validation
   * never calls this resolver or expands that disclosed set.
   */
  resolveReusableSessionBySelector?(
    selectorId: string,
  ): Promise<PetReusableSessionCandidate | null>;
  /** Absolute roots the host accepts for explicit outbound attachment replies. */
  replyAttachmentRoots?(): Promise<string[]>;
  startWorkSession?(delegation: PetAutoDelegation): Promise<{
    sessionId: string;
    cwd: string;
    taskId?: string;
    receipt?: PetExternalRuntimeReceipt;
  }>;
  /** Revalidate delayed authority immediately before launch, after manager admission/model work. */
  validateFollowUpContinuation?(item: PetFollowUpWake): Promise<void> | void;
  /**
   * Atomic CodeShell capabilities executed on Mimi's behalf after her turn,
   * keyed by host-action kind (e.g. mobileRemote, longTaskControl, memory).
   * The key set is declared to the worker so only wired tools become visible.
   */
  hostActions?: Record<string, PetHostActionExecutor>;
  /**
   * Durable log of already-executed host actions, keyed by
   * (petSessionId, clientMessageId, actionIndex).
   *
   * Engine replays a stored `run_result` for a repeated `clientMessageId` without
   * re-running the model; without this log the dispatcher would re-execute the
   * side effects in that replayed result (a second follow-up mutation, a second
   * proactive message). Optional: when absent, behaviour is the pre-existing at-least-once
   * one.
   */
  hostActionReceipts?: Pick<PetHostActionReceiptStore, "claim" | "record"> &
    Partial<Pick<PetHostActionReceiptStore, "delegationReceipts" | "prepareDelegation" | "find">>;
  /** Mimi's own recent briefs / heartbeat for the conversation a chat turn answers. */
  recentProactive?: PetRecentProactiveSource;
  /** What the owner can still act on in that conversation, and what they just answered there. */
  noticeState?: PetNoticeStateSource;
  /** Whose turn it is, for Mimi's notice tools (shown and readable only in the owner's). */
  noticeTurns?: noticeGate.PetNoticeTurnGate;
  /** Extra bounded world fields (memories, tunnel status, ...) for each turn. */
  worldContext?(
    input: PetWorldContextInput,
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
  /** Read-only source/task view over the shared owner conversation; no routing authority. */
  contextLinks?: Pick<PetContextLinkStore, "record" | "query">;
  /**
   * Same rebuilt local read model as the task center; absence/failure retains the ledger fallback.
   * Implementations must apply `options.statuses` before the cut: list_pending relies on it.
   */
  taskInbox?(options?: TaskInboxPetViewOptions): Promise<TaskInboxPetView> | TaskInboxPetView;
  /**
   * Topic-segment controller. beginTurn (before each chat turn) may return a
   * carryover brief to inject into the runtime context; onDelegationClosed
   * records a work-memory entry when a delegated Work Session launches.
   */
  segmentController?: {
    beginTurn(clientMessageId?: string): Promise<PetSegmentTurnStart | undefined>;
    requestContextClear?(): Promise<void>;
    requestRolloverBoundary?(): void;
    completeSegmentClosure(closed: PetSegmentClosed): Promise<void>;
    onDelegationClosed(closure: {
      objective: string;
      outcome: "completed" | "pending-decided" | "failed";
      workspace?: string;
      sessionRef?: string;
      turnRange?: { start: number; end: number };
    }): Promise<void>;
  };
  /** Durable Pet task continuity injected into every manager turn. */
  longTasks?: {
    context(): unknown;
    get?(id: string): Promise<PetLongTask | undefined>;
    recordQueuedInput?(
      id: string,
      attempt: number,
      clientMessageId: string,
      version: number,
      objective?: string,
    ): Promise<void>;
    hasClosureReply?(key: string): Promise<boolean>;
    changeClosureClaim?(
      taskId: string,
      kind: "closure-claimed" | "closure-released",
      claim: PetClosureClaim,
      expectedRevision?: number,
    ): Promise<PetLongTask>;
    recordClosureDecision?(
      taskId: string,
      decision: Pick<PetLongTaskClosureDecision, "key" | "text"> & {
        claim?: PetClosureClaim;
        expectedRevision?: number;
        replyAttachmentPaths?: string[];
        replyButton?: { text: string; url: string };
        continuation?: PetLongTaskContinuationDecision;
      },
    ): Promise<PetLongTask>;
    recordContinuationStarted?(
      taskId: string,
      key: string,
      launch: { sessionId: string; taskId?: string },
    ): Promise<PetLongTask>;
  };
}
