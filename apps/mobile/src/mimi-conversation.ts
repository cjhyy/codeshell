import type { ChatItem } from "@codeshell/web/lib/streamReducer";
import {
  mimiChatRows,
  type MimiChatAttachment,
  type MimiChatDelivery,
  type MimiChatDeliveryReason,
  type MimiChatEntry,
  type MimiChatView,
} from "./mimi-chat";

/** A message this phone sent to Mimi, shown until her chat has its row. */
export type MimiPendingInput = {
  clientMessageId: string;
  text: string;
  state: "sending" | "delivered" | "failed";
  note?: string;
};

/** A line under a bubble: what became of it. */
export type MimiRowNote = { text: string; tone: "muted" | "ok" | "warn" | "err" };

/**
 * One row of Mimi's page, drawn from one row of her chat (or a message of
 * this phone's that her chat does not show yet). A message is what
 * ChatItemView draws, with where it came from and what became of it.
 */
export type MimiPhoneRow =
  | {
      kind: "message";
      id: string;
      who: "you" | "mimi" | "system";
      item: ChatItem;
      /** Mimi's files and images (an owner message's are part of `item`). */
      attachments?: MimiChatAttachment[];
      /** What she said before a tool call. */
      progress?: true;
      /** The chat channel an owner message came from. */
      from?: string;
      notes: MimiRowNote[];
    }
  | { kind: "work"; id: string; title: string; text: string; resumed: boolean }
  | { kind: "divider"; id: string; text: string };

const CHANNEL_NAMES: Record<string, string> = {
  wechat: "微信",
  wecom: "企业微信",
  lark: "飞书",
  dingtalk: "钉钉",
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
  matrix: "Matrix",
  mattermost: "Mattermost",
  line: "LINE",
  whatsapp: "WhatsApp",
  teams: "Microsoft Teams",
};

/** "微信" for "wechat"; a channel this build does not know keeps its id. */
export function mimiChannelName(channel: string): string {
  return CHANNEL_NAMES[channel] ?? channel;
}

const REASONS: Record<MimiChatDeliveryReason, string> = {
  stale_context: "会话已过期",
  rate_limited: "发送太频繁",
  auth_expired: "登录已过期",
  unauthorized: "没有发送权限",
  rejected: "对方拒收",
  expired: "等待太久，已放弃",
  revoked: "已被撤回",
  unconfirmed: "没能确认送达",
  unknown: "原因不明",
};

function clockTime(at: number): string {
  const time = new Date(at);
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}

/** How her message to a chat channel went, in the words the desktop uses. */
export function mimiDeliveryNote(delivery: MimiChatDelivery): MimiRowNote {
  const channel = mimiChannelName(delivery.channel);
  const reason = REASONS[delivery.reason ?? "unknown"];
  switch (delivery.state) {
    case "sent":
      return {
        tone: "ok",
        text:
          delivery.sentAt !== undefined
            ? `已补发到${channel} · ${clockTime(delivery.sentAt)}`
            : `已发送到${channel}`,
      };
    case "sending":
      return { tone: "muted", text: `正在发到${channel}…` };
    case "waiting":
      return {
        tone: "warn",
        text: `${channel}暂时发不出去（${reason}），你下次在${channel}发消息时会原样补发`,
      };
    default:
      // Not a failure for sure: it may have gone out, it just was never confirmed.
      return delivery.reason === "unconfirmed"
        ? { tone: "warn", text: `可能已发到${channel}，但没能确认送达` }
        : { tone: "err", text: `没能发到${channel}（${reason}）` };
  }
}

const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;
const SOURCES_WITHOUT_LABEL = new Set(["desktop", "phone"]);

function ownerRow(entry: MimiChatEntry): MimiPhoneRow {
  // The log keeps no file sizes; the bubble does not show one.
  const attachments = entry.attachments?.map(({ name, path, mime }) => ({
    name,
    path,
    size: 0,
    ...(mime && { mime }),
  }));
  const notes: MimiRowNote[] = [];
  if (entry.input === "queued")
    notes.push({ tone: "muted", text: "已排队，将在下一个执行步骤加入当前回复" });
  else if (entry.input === "merged") notes.push({ tone: "muted", text: "已合并到这次回复" });
  return {
    kind: "message",
    id: entry.id,
    who: "you",
    item: { kind: "user", id: entry.id, text: entry.text, ...(attachments && { attachments }) },
    ...(entry.from &&
      !SOURCES_WITHOUT_LABEL.has(entry.from) && { from: mimiChannelName(entry.from) }),
    notes,
  };
}

function mimiRow(entry: MimiChatEntry): MimiPhoneRow {
  const notes: MimiRowNote[] = [];
  if (entry.edited) notes.push({ tone: "muted", text: "结果已更新" });
  if (entry.delivery) notes.push(mimiDeliveryNote(entry.delivery));
  return {
    kind: "message",
    id: entry.id,
    who: "mimi",
    item: { kind: "assistant", id: entry.id, text: entry.text, reasoning: "", done: true },
    ...(entry.attachments && { attachments: entry.attachments }),
    ...(entry.kind === "progress" && { progress: true as const }),
    notes,
  };
}

function entryRow(entry: MimiChatEntry): MimiPhoneRow {
  if (entry.who === "you") return ownerRow(entry);
  if (entry.kind === "divider") return { kind: "divider", id: entry.id, text: entry.text };
  if (entry.kind === "work" && entry.work)
    return {
      kind: "work",
      id: entry.id,
      title: entry.work.title,
      text: entry.text,
      resumed: entry.work.resumed === true,
    };
  if (entry.who === "system")
    return {
      kind: "message",
      id: entry.id,
      who: "system",
      item: { kind: entry.error ? "system_error" : "system", id: entry.id, text: entry.text },
      notes: [],
    };
  return mimiRow(entry);
}

function pendingRow(input: MimiPendingInput): MimiPhoneRow {
  const note =
    input.state === "sending"
      ? { tone: "muted" as const, text: "发送中…" }
      : input.state === "failed"
        ? { tone: "err" as const, text: input.note ?? "未能确认发送状态" }
        : undefined;
  return {
    kind: "message",
    id: input.clientMessageId,
    who: "you",
    item: { kind: "user", id: input.clientMessageId, text: input.text },
    notes: note ? [note] : [],
  };
}

/**
 * Mimi's page: one row per row of her chat, in the order they were written,
 * then this phone's messages her chat does not show yet. Briefs and notices
 * are on their own page (mimiNotices), not in the conversation.
 */
export function mimiPhoneRows(
  view: MimiChatView,
  pending: readonly MimiPendingInput[] = [],
): MimiPhoneRow[] {
  const rows = mimiChatRows(view).flatMap((entry) =>
    entry.kind === "notice" ? [] : [entryRow(entry)],
  );
  for (const input of pending)
    if (!view.entries.has(input.clientMessageId)) rows.push(pendingRow(input));
  return rows;
}

/** The rows' kinds as mimiTurnStarts reads them: her avatar heads each of her turns. */
export function mimiTurnKinds(rows: readonly MimiPhoneRow[]): { id: string; kind: string }[] {
  return rows.map((row) => ({
    id: row.id,
    kind:
      row.kind === "divider"
        ? "system"
        : row.kind === "work"
          ? "assistant"
          : row.who === "you"
            ? "user"
            : row.who === "system"
              ? "system"
              : "assistant",
  }));
}

/** Images among a row's files, as the chat draws them inline. */
export function isMimiImage(attachment: { name: string; mime?: string }): boolean {
  return IMAGE_MIME.test(attachment.mime ?? "") || /\.(png|jpe?g|gif|webp)$/i.test(attachment.name);
}

/** A brief or notice for Mimi's notices page. */
export type MimiNotice = {
  id: string;
  title: string;
  body: string;
  at: number;
  note?: MimiRowNote;
};

/**
 * Her briefs and notices, newest first. A brief is written as `【name】` and
 * its text on the next line; that name is its title.
 */
export function mimiNotices(view: MimiChatView): MimiNotice[] {
  return mimiChatRows(view)
    .filter((entry) => entry.kind === "notice")
    .map((entry) => {
      const text = entry.text.trim();
      const end = text.indexOf("】");
      const titled = text.startsWith("【") && end > 1 && !text.slice(1, end).includes("\n");
      return {
        id: entry.id,
        title: titled ? text.slice(1, end) : "提醒",
        body: titled ? text.slice(end + 1).trim() : text,
        at: entry.at,
        ...(entry.delivery && { note: mimiDeliveryNote(entry.delivery) }),
      };
    })
    .reverse();
}
