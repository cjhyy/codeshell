import type { ChatItem } from "@codeshell/web/lib/streamReducer";

/** A message this phone sent to Mimi, kept until her Session shows it. */
export type MimiPendingInput = {
  clientMessageId: string;
  text: string;
  state: "sending" | "delivered" | "failed";
  note?: string;
};

/**
 * What the desktop said about one delivered message once its turn ended:
 * her final text, nothing of its own to show, a failed turn, or no answer
 * within the phone's waiting time.
 */
export type MimiReplyOutcome =
  | { kind: "reply"; text: string }
  | { kind: "none" }
  | { kind: "failed" }
  | { kind: "timeout" };

export const MIMI_REPLY_FAILED = "Mimi 这次没有回复成功，请再发一次。";
export const MIMI_REPLY_TIMEOUT = "暂时没有收到 Mimi 的回复。";

type AssistantItem = Extract<ChatItem, { kind: "assistant" }>;

const CHANNEL_NAMES: Record<string, string> = {
  wechat: "微信",
  wecom: "企业微信",
  lark: "飞书",
  dingtalk: "钉钉",
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
};

/** The chat channel a message came from, by its `im:<channel>:` input id. */
export function mimiChannelName(clientMessageId: string | undefined): string | undefined {
  if (!clientMessageId?.startsWith("im:")) return undefined;
  const channel = clientMessageId.split(":", 3)[1];
  return channel ? (CHANNEL_NAMES[channel] ?? channel) : undefined;
}

/** A row's tie to a chat channel: a message from it, or a reply sent back to it. */
export type MimiChannelMark = { channel: string; direction: "from" | "to" };

function gatewayReplyText(item: ChatItem): string | undefined {
  if (item.kind !== "tool" || item.agentId || item.name !== "GatewayReply" || item.error)
    return undefined;
  const text = item.args?.text;
  return typeof text === "string" && text.trim() ? text : undefined;
}

function isReply(item: ChatItem): item is AssistantItem {
  return item.kind === "assistant" && !item.agentId && (!!item.text.trim() || !!item.textDetailRef);
}

/**
 * Mimi's turns do not stream the owner's message, so the phone keeps its own
 * echo until the Session (after a history read) contains the same input id.
 */
export function unsettledMimiInputs(
  pending: readonly MimiPendingInput[],
  items: ReadonlyArray<{ kind: string; clientMessageId?: string }>,
): MimiPendingInput[] {
  const shown = new Set(
    items.flatMap((item) =>
      item.kind === "user" && item.clientMessageId ? [item.clientMessageId] : [],
    ),
  );
  return pending.filter((input) => !shown.has(input.clientMessageId));
}

/** Input ids whose message the Session shows with a reply of Mimi's after it. */
export function repliedMimiInputs(items: readonly ChatItem[]): ReadonlySet<string> {
  const replied = new Set<string>();
  let owner: string | undefined;
  for (const item of items) {
    if (item.kind === "user") owner = item.clientMessageId;
    else if (owner && isReply(item)) replied.add(owner);
  }
  return replied;
}

/**
 * Mimi's page is a conversation, not a view of her work: the owner's messages
 * and the last top-level reply text of each of her turns, without reasoning,
 * tools, subagents or intermediate notes. Errors stay visible. When the
 * Session has no reply after one of this phone's messages, the desktop's
 * answer for it (its final text, or a failure) takes that place; once the
 * Session shows a reply there, that answer is no longer used. A merged message
 * shares its turn's reply, so a text already shown is not repeated.
 */
export function mimiConversation(
  items: readonly ChatItem[],
  outcomes: Readonly<Record<string, MimiReplyOutcome>> = {},
): ChatItem[] {
  return mimiConversationRows(items, outcomes).rows;
}

/**
 * The conversation plus channel marks: a message from a chat channel is marked
 * as such, and so is the reply that turn sent back. The reply sent is her
 * GatewayReply text when she used it (her own text after it is not what the
 * channel received), otherwise her last reply.
 */
export function mimiConversationRows(
  items: readonly ChatItem[],
  outcomes: Readonly<Record<string, MimiReplyOutcome>> = {},
): { rows: ChatItem[]; marks: ReadonlyMap<string, MimiChannelMark> } {
  const rows: ChatItem[] = [];
  const marks = new Map<string, MimiChannelMark>();
  let channel: string | undefined;
  let sent: { id: string; text: string } | undefined;
  const shown = new Set(items.flatMap((item) => (isReply(item) ? [item.text.trim()] : [])));
  let owner: string | undefined;
  let reply: AssistantItem | undefined;
  let errors: ChatItem[] = [];
  const close = () => {
    if (channel && sent) {
      rows.push({
        kind: "assistant",
        id: "gateway:" + sent.id,
        text: sent.text,
        reasoning: "",
        done: true,
      });
      marks.set("gateway:" + sent.id, { channel, direction: "to" });
    } else if (reply) {
      const { reasoningDetailRef: _hidden, ...text } = reply;
      rows.push({ ...text, reasoning: "" });
      if (channel) marks.set(reply.id, { channel, direction: "to" });
    } else if (owner) {
      const outcome = outcomes[owner];
      if (outcome?.kind === "reply") {
        if (!shown.has(outcome.text.trim()))
          rows.push({
            kind: "assistant",
            id: "mimi-reply:" + owner,
            text: outcome.text,
            reasoning: "",
            done: true,
          });
        shown.add(outcome.text.trim());
      } else if (outcome?.kind === "failed")
        rows.push({ kind: "system_error", id: "mimi-failed:" + owner, text: MIMI_REPLY_FAILED });
      else if (outcome?.kind === "timeout")
        rows.push({ kind: "system", id: "mimi-timeout:" + owner, text: MIMI_REPLY_TIMEOUT });
    }
    rows.push(...errors);
    reply = undefined;
    sent = undefined;
    errors = [];
  };
  for (const item of items) {
    if (item.kind === "user") {
      close();
      rows.push(item);
      owner = item.clientMessageId;
      channel = mimiChannelName(owner);
      if (channel) marks.set(item.id, { channel, direction: "from" });
    } else if (isReply(item)) reply = item;
    else if (item.kind === "system_error") errors.push(item);
    else {
      const text = gatewayReplyText(item);
      if (text) sent = { id: item.id, text: sent ? sent.text + "\n\n" + text : text };
    }
  }
  close();
  return { rows, marks };
}

/**
 * What to show under each message the Session does not show yet: its outcome,
 * except a reply text that the conversation (or an earlier message sharing
 * the same merged turn) already shows.
 */
export function mimiPendingAnswers(
  unsettled: readonly MimiPendingInput[],
  outcomes: Readonly<Record<string, MimiReplyOutcome>>,
  conversation: readonly ChatItem[],
): Record<string, MimiReplyOutcome> {
  const shown = new Set(
    conversation.flatMap((item) => (item.kind === "assistant" ? [item.text.trim()] : [])),
  );
  const answers: Record<string, MimiReplyOutcome> = {};
  for (const input of unsettled) {
    const outcome = outcomes[input.clientMessageId];
    if (!outcome || outcome.kind === "none") continue;
    if (outcome.kind === "reply") {
      if (shown.has(outcome.text.trim())) continue;
      shown.add(outcome.text.trim());
    }
    answers[input.clientMessageId] = outcome;
  }
  return answers;
}
