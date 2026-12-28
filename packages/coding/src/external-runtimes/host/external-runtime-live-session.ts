import type {
  ExternalRuntimeAdmission,
  ExternalRuntimeKind,
  ExternalRuntimeSession,
} from "../index.js";
import type { GoalConfig } from "@cjhyy/code-shell-core/extension/host";
import type { StreamEvent, TerminalReason } from "@cjhyy/code-shell-core/extension";
import type { ExternalRuntimeProfileControl } from "./external-runtime-profile-control.js";
import type { ExternalRuntimeAuthority } from "./external-runtime-authority.js";
import type { ExternalRuntimeOperationRun } from "./external-runtime-operations.js";
import type { startExternalRuntimeTrace } from "./external-runtime-tracing.js";
import type {
  ExternalRuntimeSessionRecorder,
  ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";
import type { ExternalRuntimeStartRequest } from "./external-runtime-lifecycle.js";
import type { ExternalRuntimeQueuedTurn } from "./external-runtime-turn-queue.js";

/** One admitted physical runtime and its serialized logical submissions. */
export interface ExternalRuntimeLiveSession {
  session: ExternalRuntimeSession;
  recorder: ExternalRuntimeSessionRecorder;
  kind: ExternalRuntimeKind;
  cwd: string;
  modelKey?: string;
  model?: string;
  developerInstructions: string;
  initialContext?: string;
  /** Whether the Host may add Session history to what this provider is told. */
  addsHistory: boolean;
  /** Last run this provider conversation knows of; other engines may have run later ones. */
  seenRunId?: string;
  /** Shown to the user once, ahead of the next run's output. */
  notice?: string;
  /** Persisted ProfileChoice key this runtime's instructions and tools were built for. */
  profileKey: string;
  /** Static persona basis (choice + instructions) this instance was started with. */
  profileBasis?: string;
  routingKey: string;
  /** Shared only by uninterrupted physical replacements of the same delivery target. */
  submissionTarget: string;
  configurationKey: string;
  submissionConfiguration: string;
  continuationConfiguration: Pick<
    ExternalRuntimeStartRequest,
    | "runtimeId"
    | "planMode"
    | "hasGoal"
    | "developerInstructions"
    | "workspaceProfile"
    | "permissionMode"
    | "toolProfile"
  >;
  authority: ExternalRuntimeAuthority;
  admission?: ExternalRuntimeAdmission;
  unsubscribeAdmission?: () => void;
  ownerWebContentsId?: number;
  forwardEvent: (event: StreamEvent) => AbortSignal | true | void;
  flushOutput: () => void;
  /** Fence output after a failure; see bindExternalRuntimeOutput for `afterTerminal`. */
  outputFailure: (
    site?: string,
    error?: unknown,
    options?: { afterTerminal?: "ignore" },
  ) => ExternalRuntimeTurnOutcome;
  operations: { current?: ExternalRuntimeOperationRun };
  finalizeOperations: (reason: TerminalReason) => TerminalReason;
  toolTurnAbort?: AbortController;
  providerTurn?: symbol;
  /** Prevent a delayed native interruption callback from reaching a queued successor. */
  delegatedStop?: Promise<void>;
  pausedGoalForTurn?: GoalConfig;
  profileControl?: ExternalRuntimeProfileControl;
  modelTrace?: ReturnType<typeof startExternalRuntimeTrace>;
  /** Serializes turns so one recorder can never be reset by an overlapping send. */
  turnTail: Promise<void>;
  /** Submissions waiting for a writer slot, including cancellable background wakes. */
  queuedTurns: Set<ExternalRuntimeQueuedTurn>;
  /** Outstanding submissions, including input preparation before a provider run opens. */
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
    /** Only the running submission observes a targeted Work cancellation. */
    delegatedStopGeneration: number;
    /** Generation whose queued turns move to the runtime that replaced this one. */
    carryOver?: number;
  };
  goalToolsAvailable: boolean;
  /** Increments per start; Main compares it instead of session object identity. */
  runtimeEpoch: number;
}
