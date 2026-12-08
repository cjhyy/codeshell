import type {
  ExternalRuntimeKind,
  ExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { GoalConfig, StreamEvent, TerminalReason } from "@cjhyy/code-shell-core";
import type { ExternalRuntimeProfileControl } from "./external-runtime-profile-control.js";
import type { ExternalRuntimeAuthority } from "./external-runtime-authority.js";
import type {
  ExternalRuntimeSessionRecorder,
  ExternalRuntimeTurnOutcome,
} from "./external-runtime-state.js";
import type { ExternalRuntimeOperationRun } from "./external-runtime-operations.js";
import type { startExternalRuntimeTrace } from "./external-runtime-tracing.js";
import type { ExternalRuntimeStartRequest } from "./external-runtime-lifecycle.js";

/** One admitted physical runtime and its serialized logical submissions. */
export interface ExternalRuntimeLiveSession {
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
  /** Prevent a delayed native interruption callback from reaching a queued successor. */
  delegatedStop?: Promise<void>;
  pausedGoalForTurn?: GoalConfig;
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
    /** Only the running submission observes a targeted Work cancellation. */
    delegatedStopGeneration: number;
    /** Generation whose queued turns move to the runtime that replaced this one. */
    carryOver?: number;
  };
  goalToolsAvailable: boolean;
  /** Increments per start; Main compares it instead of session object identity. */
  runtimeEpoch: number;
}
