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
      provider?: "claude-code";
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
