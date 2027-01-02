import {
  teamWake,
  workOrderDecision,
  type TeamWake,
  type WorkOrderEvent,
  type WorkOrderPort,
  type WorkOrderRequest,
} from "../session/work-order.js";

export interface WorkOrderHost {
  epoch: string;
  /** Sent in order, before whatever this worker writes next. */
  notify(message: { epoch: string; event: WorkOrderEvent }): void;
}

const unanswered =
  "The Host did not confirm this dispatch. Nothing was sent. Do not resend; tell the user.";

/** The team's record as a lead's worker reaches it: one question, then facts. */
export function workOrderPort(
  { epoch, notify }: WorkOrderHost,
  ask: (sourceSessionId: string, request: WorkOrderRequest) => Promise<unknown>,
): WorkOrderPort {
  return {
    async decide(sourceSessionId, request) {
      let reply: unknown;
      try {
        reply = await ask(sourceSessionId, { ...request, epoch });
      } catch (error) {
        throw new Error(unanswered, { cause: error });
      }
      const { ok: _ok, ...decision } = (reply ?? {}) as Record<string, unknown>;
      const parsed = workOrderDecision.safeParse(decision);
      if (!parsed.success) throw new Error(unanswered);
      return parsed.data;
    },
    notify: (event) => notify({ epoch, event }),
  };
}

/** An older Host says nothing about teams. The lead then only reads the result. */
export function repliedTeamWake(reply: unknown): TeamWake | undefined {
  const parsed = teamWake.safeParse((reply as { team?: unknown } | undefined)?.team);
  return parsed.success ? parsed.data : undefined;
}
