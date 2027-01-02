import type { BackgroundResultDelivery } from "./background-continuation.js";
import type {
  WorkOrderEvent,
  WorkOrderOutcome,
  WorkOrderPort,
  WorkOrderReport,
} from "./work-order.js";

/** The sending turn ended before its message reached the target. */
export class SourceSessionCancelled extends Error {}

/**
 * Follows one order from the lead's tool call to the target's queue, so that
 * an error on the way is recorded for what it is. It only reports facts: it
 * never sends, retries or decides anything.
 */
export class WorkOrderDispatch {
  private phase: "deciding" | "routing" | "admission" | "queued" = "deciding";

  constructor(
    readonly order: {
      messageId: string;
      sourceSessionId: string;
      targetSessionId: string;
      sourceRunId: string;
      toolCallId?: string;
    },
    private readonly notify: WorkOrderPort["notify"],
  ) {}

  accepted() {
    this.phase = "routing";
  }
  admitting() {
    this.phase = "admission";
  }
  admitted() {
    this.phase = "routing";
  }
  queued() {
    this.phase = "queued";
    this.notify({ kind: "queued", ...this.order });
  }
  started(targetRunId?: string) {
    this.notify({ kind: "started", ...(targetRunId && { targetRunId }), ...this.order });
  }
  /** The member waits for the lead's answer, until `answered` whatever ends it. */
  asked() {
    this.notify({ kind: "asked", ...this.order });
  }
  answered() {
    this.notify({ kind: "answered", ...this.order });
  }
  /** `reported` when the tool call itself returned this result to the lead. */
  finished(outcome: WorkOrderOutcome, reported: boolean) {
    this.notify({
      kind: "finished",
      ...outcome,
      ...(reported && { reported }),
      ...this.order,
    } as WorkOrderEvent);
  }

  /** A router took the message and confirmed nothing. Its fate is unknown. */
  unacknowledged() {
    this.phase = "queued";
    this.finished({ status: "failed", reason: "start_failed" }, false);
  }

  /**
   * The dispatch ended without a receipt. Also sent when the Host's answer
   * never came: it may have accepted the order, which must not stay open.
   */
  dropped(error: unknown, signal?: AbortSignal) {
    // From here on the target's own run reports how it ended.
    if (this.phase === "queued") return;
    if (signal?.aborted || error instanceof SourceSessionCancelled)
      this.finished({ status: "cancelled", reason: "source_cancelled" }, false);
    else
      this.notify({
        kind: "refused",
        reason: this.phase === "routing" ? "member_unavailable" : "admission_refused",
        ...this.order,
      });
  }
}

/** Replies to this Session's own messages, matched by envelope and never by text. */
export function deliveredReports(
  sessionId: string,
  delivery: BackgroundResultDelivery | undefined,
): WorkOrderReport[] {
  return (delivery?.results ?? []).flatMap(
    ({ from, to, correlationId, payload }): WorkOrderReport[] => {
      if (
        !correlationId ||
        /^team-(ask|report)-/.test(correlationId) ||
        to.sessionId !== sessionId ||
        from.authority !== "agent" ||
        to.authority !== "system" ||
        payload.workId !== correlationId ||
        payload.workKind !== "agent"
      )
        return [];
      const order = { messageId: correlationId, targetSessionId: from.sessionId };
      // The envelope outlives the worker that wrote it, but not its reason code.
      if (payload.status === "completed") return [{ ...order, status: payload.status }];
      return payload.status === "failed"
        ? [{ ...order, status: payload.status, reason: "run_failed" as const }]
        : [{ ...order, status: payload.status, reason: "stopped" as const }];
    },
  );
}
