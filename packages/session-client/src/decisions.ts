import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { SessionView } from "./session.js";

type Approval = Extract<SessionItem, { type: "approval" }>;

/** What became of one approval or question, as the Host tells it. */
export type DecisionState =
  /** Still offered: the earlier answer did not count, and a person may answer. */
  | { state: "waiting" }
  /** An answer is on its way to the producer. Only its ending may follow. */
  | { state: "submitted" }
  | {
      state: "resolved";
      decision?: Approval["decision"];
      decidedBy?: Approval["decidedBy"];
      decidedAt?: number;
    }
  /** The Host could not say, or keeps no record of this request. */
  | { state: "unknown" };

/**
 * A failed answer that may still have been taken. Only a reply that refuses it
 * lets the same card offer its buttons again without asking the Host first.
 */
export function decisionUnconfirmed(error: unknown): boolean {
  const { code, delivery, data, kind } = (error ?? {}) as {
    code?: unknown;
    delivery?: unknown;
    data?: { delivery?: unknown };
    kind?: unknown;
  };
  const told = delivery ?? data?.delivery;
  if (told === "not_sent" || kind === "not-sent") return false;
  return told === "unknown" || typeof code !== "number";
}

/**
 * Asks what became of a request, and never answers it again. The Host's list
 * of waiting requests is read before its history, so a request that ends in
 * between reads as resolved.
 */
export async function readDecision(
  view: Pick<SessionView, "refresh" | "state" | "readItems">,
  request: { requestId: string; item?: { turnId: string; itemId: string } },
): Promise<DecisionState> {
  const { requestId } = request;
  await view.refresh();
  const { pending, items } = view.state;
  if (!pending) return { state: "unknown" };
  if ([...pending.approvals, ...pending.questions].some((p) => p.requestId === requestId))
    return { state: "waiting" };
  const address = request.item ?? items.find((i) => "requestId" in i && i.requestId === requestId);
  if (!address) return { state: "unknown" };
  const { turnId, itemId } = address;
  const [item] = (await view.readItems({ turnId, itemIds: [itemId] })).data;
  if (item?.type !== "approval" && item?.type !== "question") return { state: "unknown" };
  if (item.type === "question")
    return item.outcome !== undefined || item.status === "completed"
      ? { state: "resolved", decidedAt: item.completedAt }
      : { state: "submitted" };
  return item.decision === undefined
    ? { state: "submitted" }
    : {
        state: "resolved",
        decision: item.decision,
        decidedBy: item.decidedBy,
        decidedAt: item.completedAt,
      };
}
