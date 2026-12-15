/** Observational only. Attempts are numbered within one top-level run. */
export interface AutoCompactProgress {
  sessionId: string;
  attempt: number;
  phase: "started" | "completed" | "failed" | "cancelled";
}

export type StreamEventMetadata = {
  /** Source wall-clock time (Unix milliseconds), retained across durable replay. */
  timestamp?: number;
  /** Transcript user-message event id that opened this run; scoped to the session. */
  runId?: string;
  clientMessageId?: string;
  /** Opaque Session-owned output cursor, independent of Host transport epochs. */
  outputCursor?: string;
  /** Original child cursor when a parent journals a forwarded mirror. */
  outputOriginCursor?: string;
  outputRecovery?: "incomplete";
};

/** Display-only external thread observations. They cannot authorize an action or wake a session. */
export type RuntimeThreadObservation =
  | {
      type: "runtime_thread_status";
      provider?: string;
      runtimeLabel?: string;
      status: "waiting_approval" | "waiting_input" | "active" | "system_error";
    }
  | {
      type: "runtime_background_tasks";
      tasks: { id: string; kind: "shell" | "subagent" | "other" }[];
      waiting: boolean;
      hasMore: boolean;
    }
  | {
      type: "runtime_background_terminals";
      terminals: { processId: string; pid?: number }[];
      hasMore: boolean;
    };

/** Execution settlement is observational. The canonical tool result follows separately. */
export type ToolExecutionOutcome = "completed" | "failed" | "denied" | "skipped" | "cancelled";

export interface ToolExecutionSettlement {
  outcome: ToolExecutionOutcome;
  settledAt: number;
  elapsedMs: number;
}

export type ToolExecutionSettledEvent = {
  type: "tool_execution_settled";
  toolCallId: string;
  batchId: string;
  agentId?: string;
} & ToolExecutionSettlement;

export type ProtocolStreamObservation = RuntimeThreadObservation | ToolExecutionSettledEvent;
