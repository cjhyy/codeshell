import type { SessionItem } from "../protocol/session-v3-items.js";
import type { TeamMemberSlot } from "./digital-human-team-briefing.js";

type TeamView = { leadSessionId: string; roster: readonly TeamMemberSlot[] };
type Actor = TeamView["roster"][number];
export type Exchange = {
  sender: Actor;
  target?: Actor;
  status: "sent" | "sending" | "queued" | "reply" | "cancelled" | "failed" | "denied";
  messageId?: string;
  body: string;
  /** Interim correspondence does not advance a workflow step. */
  coordination?: "ask" | "report" | "answer" | "edit" | "withdraw" | "invite";
  handoff?: string;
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
  if (item.type === "subAgent" && item.background && item.status === "completed" &&
      /^team-(ask|report)-[a-f0-9-]{36}$/.test(item.agentId ?? "")) {
    const id = /^Team note from Session ([\w.-]+): /.exec(item.description)?.[1];
    const sender = id && member(id);
    if (!sender || sender.sessionId === team.leadSessionId) return;
    return {
      sender, body: item.result?.text ?? "", report: item, status: "reply",
      coordination: item.agentId!.startsWith("team-ask-") ? "ask" : "report",
    };
  }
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
  const control = item.toolName === "TeamControl" ? value :
    item.toolName === "CallTool" && value.name === "TeamControl" ? value.args : undefined;
  if (control && typeof control === "object" && !Array.isArray(control) &&
      item.status === "completed" && !item.isError && !item.error && !item.cancelled) {
    const sender = member(team.leadSessionId);
    const result = item.result?.text ?? "";
    const receipt = /^(Reply delivered to|Replaced for|Withdrawn from) Session ([\w.-]+)\.(?: |$)/.exec(result);
    const target = receipt && member(receipt[2]);
    if (sender && target && sender !== target) {
      const coordination = control.action === "reply" && receipt[1] === "Reply delivered to" ? "answer" :
        control.action === "edit" && receipt[1] === "Replaced for" ? "edit" :
        control.action === "withdraw" && receipt[1] === "Withdrawn from" ? "withdraw" : undefined;
      if (coordination)
        return { sender, target, coordination, status: "sent",
          body: coordination !== "withdraw" && typeof control.message === "string" ? control.message : "" };
    }
    if (sender && control.action === "invite" && typeof control.message === "string") {
      const match = /^Message (session-message-[\w-]+) (completed in|accepted by) "[^\n]*" \(([\w.-]+)\)/.exec(result);
      const guest = match && member(match[3]);
      if (guest && guest !== sender && guest.profileName === control.profile)
        return { sender, target: guest, coordination: "invite", status: "sent",
          messageId: match[1], body: control.message,
          ...(match[2] === "completed in" && { immediate: result.slice(match[0].length + 3) }) };
    }
  }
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
  const handoff = typeof args.handoff === "string" ? args.handoff.trim() : "";
  const dispatch = { sender, target, body: args.message, ...(handoff && { handoff }) };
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
