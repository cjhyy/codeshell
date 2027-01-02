import type { SessionState } from "@cjhyy/code-shell-session-client";
import type { TeamView } from "../../../shared/workbench-session";

import {
  teamExchange,
  type TeamEntries,
  type Exchange,
} from "@cjhyy/code-shell-core/browser/session";
export {
  teamEntries,
  teamExchange,
  type TeamEntries,
  type Exchange,
} from "@cjhyy/code-shell-core/browser/session";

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
  cancelled: number;
  planned: boolean;
  /** A final lead message was actually published after all matched replies. */
  leadReplied: boolean;
};

type Feed = Pick<SessionState, "visibleItems" | "turns" | "hasNewer" | "hasOlder">;

/**
 * Evidence for the panel, never an input to the sender. A member being idle
 * (or talking in their own Session) says nothing about the assigned work.
 * Match each reply to a specific dispatch on the lead's visible page. Do not
 * infer advancement from prose, a collapsed history page or an old reply.
 */
export function teamProgress(
  feed: Feed,
  team: TeamView,
  entries?: TeamEntries,
): TeamProgress | undefined {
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
  const replies: { exchange: Exchange; at: number }[] = [];
  let latest = 0;
  for (let i = from + 1; i < items.length; i++) {
    const item = items[i]!;
    const exchange = entries ? entries.get(item) : teamExchange(item, team);
    if (!exchange || exchange.status === "denied" ||
        (exchange.coordination && exchange.coordination !== "invite")) continue;
    if (!exchange.target) {
      replies.push({ exchange, at: item.updatedOrdinal });
      continue;
    }
    const { messageId, status, immediate, target } = exchange;
    if (immediate !== undefined) latest = Math.max(latest, item.updatedOrdinal);
    if (messageId && receipts.has(messageId)) return;
    const delivery: Delivery = {
      sessionId: target.sessionId,
      status: immediate !== undefined ? "reply" : status,
    };
    if (messageId) receipts.set(messageId, delivery);
    assignments.push(delivery);
  }
  if (!assignments.length) return;
  for (const { exchange: reply, at } of replies) {
    const sent = reply.messageId && receipts.get(reply.messageId);
    if (
      sent &&
      sent.sessionId === reply.sender.sessionId &&
      (sent.status === "sent" || sent.status === "queued")
    ) {
      sent.status = reply.status;
      latest = Math.max(latest, at);
    }
  }
  const steps = team.steps;
  const planned =
    !!steps?.length && !team.unavailable && !feed.hasOlder && labelSteps(assignments, team);
  const reports = assignments.filter((d) => d.status === "reply").length;
  const total = planned
    ? steps!.reduce((n, step) => n + step.members.length, 0)
    : assignments.length;
  // Reports are attached to the turn that launched the work. They may be
  // listed *before* an earlier "waiting for replies" in the rendered page.
  // Compare the journal ordinals, not the visual order or message text.
  const last = feed.turns.at(-1)!;
  const leadReplied =
    reports === total &&
    last.status === "completed" &&
    !last.modelStop &&
    !last.completionKind &&
    last.trigger !== "hostMessage" &&
    items.some(
      (item) =>
        item.turnId === last.turnId &&
        item.type === "agentMessage" &&
        !item.parentItemId &&
        item.itemId === last.finalAgentItemId &&
        item.ordinal > latest &&
        !!item.text.text.trim(),
    );
  return {
    assignments,
    reports,
    failed: assignments.filter((d) => d.status === "failed").length,
    cancelled: assignments.filter((d) => d.status === "cancelled").length,
    total,
    planned,
    leadReplied,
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
