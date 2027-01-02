import type { SessionItem, SessionItemOf } from "@cjhyy/code-shell-core/session-v2";
import type { SessionState } from "./session.js";

export type SubAgentItem = SessionItemOf<"subAgent">;
/** Every sub-agent in one place of the record. Incomplete: more exist than one list reads. */
export type SubAgentList = { items: SubAgentItem[]; complete: boolean };

/** The state every client groups by, in display order. */
export const subAgentStates = ["waiting", "active", "completed", "failed", "cancelled"] as const;
export type SubAgentState = (typeof subAgentStates)[number];

/** `waiting`: this sub-agent asked for something a person can still answer. */
export function subAgentState(
  item: SubAgentItem,
  state?: Pick<SessionState, "pending" | "items">,
): SubAgentState {
  if (item.cancelled) return "cancelled";
  if (item.status === "completed") return "completed";
  if (item.status !== "inProgress" && item.status !== "waiting") return "failed";
  const pending = state?.pending;
  const asked = (request: { turnId: string; itemId: string }) =>
    request.turnId === item.turnId &&
    state!.items.some(
      (row: SessionItem) =>
        row.turnId === request.turnId &&
        row.itemId === request.itemId &&
        row.parentItemId === item.itemId,
    );
  return pending && [...pending.approvals, ...pending.questions].some(asked) ? "waiting" : "active";
}
