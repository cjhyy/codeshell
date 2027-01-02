import type { WorkOrderDispatch } from "./work-order-dispatch.js";

/** A host-authorized project Session that may receive a model-sent message. */
export interface SessionMessageTarget {
  sessionId: string;
  title: string;
  workspaceRoot: string;
  workspaceProfile?: string;
}

export interface RouteSessionMessageInput {
  sourceSessionId: string;
  target: SessionMessageTarget;
  message: string;
  /** Sender tool cancellation; never serialized or supplied by the model. */
  signal?: AbortSignal;
  /** Full same-project catalog so the target can send a later message onward. */
  catalog: readonly SessionMessageTarget[];
  /** Display grouping from the sender's admitted plan. Never supplied by a tool argument. */
  teamId?: string;
  /** Worker-private binding for this exact team assignment. */
  teamPort?: import("./team-coordination.js").TeamAssignmentPort;
  /** The tool call that sends this message. Supplied by the executor, never by the model. */
  toolCallId?: string;
  /** The Host's record of this dispatch. Only a team lead's messages have one. */
  workOrder?: WorkOrderDispatch;
  /** Worker-owned source and admission checks for a native plugin request. */
  nativePlugin?: {
    id: string;
    wake: boolean;
    assertAuthorized(): void;
    assertTarget(): void;
  };
}

/** One dispatch acknowledgement, not a subscription to future target turns. */
export interface SessionMessageReceipt {
  messageId: string;
  status: "queued" | "started" | "completed";
  /** Present when the target finished before the dispatch returned. */
  result?: { text: string; reason: import("../types.js").TerminalReason };
}

export type SessionMessageRouter = (
  input: RouteSessionMessageInput,
) => Promise<SessionMessageReceipt | void>;

export interface SessionMessageToolService {
  targets: readonly SessionMessageTarget[];
  send(input: {
    targetSessionId: string;
    message: string;
    toolCallId?: string;
    signal?: AbortSignal;
  }): Promise<SessionMessageTarget & { receipt?: SessionMessageReceipt }>;
}
