import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { SessionState } from "@cjhyy/code-shell-session-client";
import type { TeamView } from "../../../shared/workbench-session";

type Actor = TeamView["roster"][number];
export type Exchange = {
  sender: Actor;
  target?: Actor;
  status: "sent" | "sending" | "queued" | "reply" | "cancelled" | "failed" | "denied";
  messageId?: string;
  body: string;
  report?: Extract<SessionItem, { type: "subAgent" }>;
  failure?: string;
  refusal?: "deniedDetail" | "orderDetail" | "pendingDetail" | "closedDetail";
  immediate?: string;
  /** Only paired, visible receipts have a jump destination. */
  paired?: "reply" | "failed" | "cancelled";
};

// Only explicit refusals before routing. Unknown transport errors or a
// missing receipt may follow a real dispatch and must remain visible failures.
function refusedBeforeSend(text: string): Exchange["refusal"] {
  if (text === "Error: target Session is not in the host-authorized project list")
    return "deniedDetail";
  if (/^Error: Step \d+: send once to each assigned Session and wait for all replies\.$/.test(text))
    return "orderDetail";
  if (text === "Error: Wait for this member's reply before following up.") return "pendingDetail";
  if (
    text === "Error: Workflow finished. Summarize the results without sending again." ||
    text === "Error: Workflow blocked. Report the failed step to the user."
  )
    return "closedDetail";
}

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
  const refusal = refusedBeforeSend(item.error?.text || text);
  if (refusal) return { ...dispatch, status: "denied", refusal };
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

export type TeamEntries = ReadonlyMap<SessionItem, Exchange>;

/** Match within this rendered page, including earlier requests, so every
 * dispatch has at most one jump target. Never pair by name or text. */
export function teamEntries(items: readonly SessionItem[], team: TeamView): TeamEntries {
  const entries = new Map<SessionItem, Exchange>();
  const byId = new Map<string, Exchange[]>();
  for (const item of items) {
    const entry = teamExchange(item, team);
    if (!entry) continue;
    entries.set(item, entry);
    if (!entry.messageId) continue;
    const rows = byId.get(entry.messageId) ?? [];
    rows.push(entry);
    byId.set(entry.messageId, rows);
  }
  for (const rows of byId.values()) {
    if (rows.length !== 2) continue;
    const sent = rows.find((e) => e.target);
    const result = rows.find((e) => e.report);
    if (
      !sent?.target ||
      !result ||
      sent.immediate !== undefined ||
      sent.target.sessionId !== result.sender.sessionId
    )
      continue;
    if (result.status === "reply" || result.status === "failed" || result.status === "cancelled") {
      result.paired = sent.paired = result.status;
    }
  }
  return entries;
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
    if (!exchange || exchange.status === "denied") continue;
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
