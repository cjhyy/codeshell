import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { SessionState } from "@cjhyy/code-shell-session-client";
import type { TeamView } from "../../../shared/workbench-session";

type Actor = TeamView["roster"][number];
export type Exchange = {
  sender: Actor;
  target?: Actor;
  status: "sent" | "sending" | "queued" | "reply" | "cancelled" | "failed";
  messageId?: string;
  body: string;
  report?: Extract<SessionItem, { type: "subAgent" }>;
  failure?: string;
  immediate?: string;
};

/** Read only native, top-level receipts addressed to this launch. Unknown
 * formats stay in the ordinary tool log. No display data controls dispatch. */
export function teamExchange(item: SessionItem, team: TeamView): Exchange | undefined {
  if (item.parentItemId || item.source.channel !== "native") return;
  const member = (id: unknown) => team.roster.find((m) => m.sessionId === id);
  if (item.type === "subAgent" && item.background && item.agentId?.startsWith("session-message-")) {
    const origin = /^Reply to message (session-message-[\w-]+) from Session ([\w.-]+): /.exec(
      item.description,
    );
    if (!origin || origin[1] !== item.agentId) return;
    const sender = member(origin[2]);
    if (!sender || sender.sessionId === team.leadSessionId || item.status === "inProgress") return;
    return {
      sender,
      messageId: item.agentId,
      status: item.cancelled
        ? "cancelled"
        : item.status === "completed" && !item.error
          ? "reply"
          : "failed",
      body: (item.error ?? item.result)?.text ?? "",
      report: item,
    };
  }
  if (item.type !== "toolCall" || item.withheld || !item.args || !("value" in item.args)) return;
  const value = item.args.value;
  const args =
    item.toolName === "SendMessageToSession"
      ? value
      : item.toolName === "CallTool" && value.name === "SendMessageToSession"
        ? value.args
        : undefined;
  if (!args || typeof args !== "object" || Array.isArray(args) || typeof args.message !== "string")
    return;
  const sender = member(team.leadSessionId);
  const target = member(args.target_session_id);
  if (!sender || !target || target === sender) return;
  const dispatch = { sender, target, body: args.message };
  const text = item.result?.text ?? "";
  if (item.cancelled) return { ...dispatch, status: "cancelled" };
  if (item.status === "failed" || item.isError || item.error || text.startsWith("Error:"))
    return { ...dispatch, status: "failed", failure: item.error?.text || text };
  if (item.status === "inProgress") return { ...dispatch, status: "sending" };
  const match =
    /^Message (session-message-[\w-]+) (completed in|accepted by) "[^\n]*" \(([\w.-]+)\)/.exec(
      text,
    );
  if (!match || match[3] !== target.sessionId) return;
  const rest = text.slice(match[0].length);
  const messageId = match[1];
  if (match[2] === "completed in") {
    if (!rest.startsWith(".\n\n") || item.result?.truncated) return;
    return { ...dispatch, messageId, status: "sent", immediate: rest.slice(3) };
  }
  if (rest.startsWith("; status: queued (not yet confirmed started)."))
    return { ...dispatch, messageId, status: "queued" };
  if (rest.startsWith("; status: started.")) return { ...dispatch, messageId, status: "sent" };
}

type Delivery = {
  sessionId: string;
  status: Exchange["status"];
  /** A visible assignment can be matched to a step only in a complete prefix. */
  step?: number;
};

export type TeamProgress = {
  assignments: Delivery[];
  reports: number;
  total: number;
  failed: number;
  planned: boolean;
};

type Feed = Pick<SessionState, "visibleItems" | "turns" | "hasNewer" | "hasOlder">;

/**
 * Evidence for the panel, never an input to the sender. A member being idle
 * (or talking in their own Session) says nothing about the assigned work.
 * Match each reply to a specific dispatch on the lead's visible page. Do not
 * infer advancement from prose, a collapsed history page or an old reply.
 */
export function teamProgress(feed: Feed, team: TeamView): TeamProgress | undefined {
  if (feed.hasNewer || !feed.turns.length) return;
  const items = feed.visibleItems;
  let from = items.length - 1;
  for (; from >= 0; from--) {
    const item = items[from]!;
    if (
      item.type === "userMessage" &&
      !item.parentItemId &&
      !item.steer &&
      !item.answers &&
      !item.withinRun &&
      (!item.authority || item.authority === "user")
    )
      break;
  }
  if (from < 0) return;
  const start = feed.turns.findIndex((t) => t.turnId === items[from]!.turnId);
  if (
    start < 0 ||
    feed.turns.slice(start).some((t) => t.itemsView === "summary" || t.itemsView === "notLoaded")
  )
    return;

  const assignments: Delivery[] = [];
  const receipts = new Map<string, Delivery>();
  const replies: Exchange[] = [];
  for (let i = from + 1; i < items.length; i++) {
    const exchange = teamExchange(items[i]!, team);
    if (!exchange) continue;
    if (!exchange.target) {
      replies.push(exchange);
      continue;
    }
    const { messageId, status, immediate, target } = exchange;
    if (messageId && receipts.has(messageId)) return;
    const delivery: Delivery = {
      sessionId: target.sessionId,
      status: immediate !== undefined ? "reply" : status,
    };
    if (messageId) receipts.set(messageId, delivery);
    assignments.push(delivery);
  }
  if (!assignments.length) return;
  for (const reply of replies) {
    const sent = reply.messageId && receipts.get(reply.messageId);
    if (
      sent &&
      sent.sessionId === reply.sender.sessionId &&
      (sent.status === "sent" || sent.status === "queued")
    )
      sent.status = reply.status;
  }
  const steps = team.steps;
  const planned =
    !!steps?.length && !team.unavailable && !feed.hasOlder && labelSteps(assignments, team);
  return {
    assignments,
    reports: assignments.filter((d) => d.status === "reply").length,
    failed: assignments.filter((d) => d.status === "failed" || d.status === "cancelled").length,
    total: planned ? steps!.reduce((n, step) => n + step.members.length, 0) : assignments.length,
    planned,
  };
}

// Compare the dispatch order with the saved grouping. Parallel members can
// appear in either order, and a later step may use the same person again.
function labelSteps(assignments: Delivery[], team: TeamView) {
  const matches: number[] = [];
  for (const [index, step] of team.steps!.entries()) {
    const expected = new Set(step.members);
    const current = assignments.slice(matches.length, matches.length + expected.size);
    for (const delivery of current) {
      const role = team.roster.find((m) => m.sessionId === delivery.sessionId)?.profileName;
      if (!role || !expected.delete(role)) return false;
      matches.push(index);
    }
    if (matches.length === assignments.length) break;
    if (current.some((d) => d.status !== "reply")) return false;
  }
  if (matches.length !== assignments.length) return false;
  assignments.forEach((entry, i) => {
    entry.step = matches[i];
  });
  return true;
}
