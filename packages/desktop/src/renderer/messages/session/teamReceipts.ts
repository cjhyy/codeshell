import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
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
