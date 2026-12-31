import { type PhoneMessageKey, phoneText, type PhoneTranslate } from "./phone-messages";
import type { ChatItem, UserAttachmentSummary } from "@codeshell/web/lib/streamReducer";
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
  attachments?: UserAttachmentSummary[];
  note?: string;
};

/** A line under a bubble: what became of it. */
export type MimiRowNote = { text: string; tone: "muted" | "ok" | "warn" | "err" };

/** A visible conversation bubble or an unconfirmed message from this phone. */
export type MimiPhoneRow = {
  kind: "message";
  id: string;
  who: "you" | "mimi";
  item: ChatItem;
  attachments?: MimiChatAttachment[];
  progress?: true;
  from?: string;
  notes: MimiRowNote[];
};

const CHANNEL_NAMES: Record<string, string> = {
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
export function mimiChannelName(channel: string, t: PhoneTranslate = phoneText): string {
  switch (channel) {
    case "wechat":
      return t("mimiWeChat");
    case "wecom":
      return t("mimiWeCom");
    case "lark":
      return t("mimiLark");
    case "dingtalk":
      return t("mimiDingTalk");
  }
  return CHANNEL_NAMES[channel] ?? channel;
}

const REASONS: Record<MimiChatDeliveryReason, PhoneMessageKey> = {
  stale_context: "mimiSessionExpired",
  rate_limited: "mimiRateLimited",
  auth_expired: "mimiAuthExpired",
  unauthorized: "mimiUnauthorized",
  rejected: "mimiRejected",
  expired: "mimiExpired",
  revoked: "mimiRevoked",
  unconfirmed: "mimiUnconfirmed",
  unknown: "mimiUnknownReason",
};

function clockTime(at: number): string {
  const time = new Date(at);
  return `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
}

/** How her message to a chat channel went, in the words the desktop uses. */
export function mimiDeliveryNote(
  delivery: MimiChatDelivery,
  t: PhoneTranslate = phoneText,
): MimiRowNote {
  const channel = mimiChannelName(delivery.channel, t);
  const reason = t(REASONS[delivery.reason ?? "unknown"]);
  switch (delivery.state) {
    case "sent":
      return {
        tone: "ok",
        text:
          delivery.sentAt !== undefined
            ? t("mimiResent", { channel, time: clockTime(delivery.sentAt) })
            : t("mimiSent", { channel }),
      };
    case "sending":
      return { tone: "muted", text: t("mimiSending", { channel }) };
    case "waiting":
      return {
        tone: "warn",
        text: t("mimiRetry", { channel, reason }),
      };
    default:
      // Not a failure for sure: it may have gone out, it just was never confirmed.
      return delivery.reason === "unconfirmed"
        ? { tone: "warn", text: t("mimiUncertain", { channel }) }
        : { tone: "err", text: t("mimiFailed", { channel, reason }) };
  }
}

const IMAGE_MIME = /^image\/(png|jpeg|webp|gif)$/;
const SOURCES_WITHOUT_LABEL = new Set(["desktop", "phone"]);

function ownerRow(entry: MimiChatEntry, t: PhoneTranslate): MimiPhoneRow {
  // The log keeps no file sizes; the bubble does not show one.
  const attachments = entry.attachments?.map(({ name, path, mime }) => ({
    name,
    path,
    size: 0,
    ...(mime && { mime }),
  }));
  const notes: MimiRowNote[] = [];
  if (entry.input === "queued") notes.push({ tone: "muted", text: t("mimiMessageQueued") });
  else if (entry.input === "merged") notes.push({ tone: "muted", text: t("mimiMessageMerged") });
  return {
    kind: "message",
    id: entry.id,
    who: "you",
    item: { kind: "user", id: entry.id, text: entry.text, ...(attachments && { attachments }) },
    ...(entry.from &&
      !SOURCES_WITHOUT_LABEL.has(entry.from) && { from: mimiChannelName(entry.from, t) }),
    notes,
  };
}

function mimiRow(entry: MimiChatEntry, t: PhoneTranslate): MimiPhoneRow {
  const notes: MimiRowNote[] = [];
  if (entry.edited) notes.push({ tone: "muted", text: t("mimiMessageEdited") });
  if (entry.delivery) notes.push(mimiDeliveryNote(entry.delivery, t));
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

/** Apply the same visibility rule to the transcript and the attachment picker. */
export function visibleMimiMessage(entry: MimiChatEntry): boolean {
  if (entry.hidden || (!entry.text.trim() && !entry.attachments?.length)) return false;
  if (entry.who === "you") return entry.kind === "text";
  return entry.who === "mimi" && (entry.kind === "text" || entry.kind === "progress");
}

function pendingRow(input: MimiPendingInput, t: PhoneTranslate): MimiPhoneRow {
  const note =
    input.state === "sending"
      ? { tone: "muted" as const, text: t("mimiPending") }
      : input.state === "failed"
        ? { tone: "err" as const, text: input.note ?? t("mimiPendingUnknown") }
        : undefined;
  return {
    kind: "message",
    id: input.clientMessageId,
    who: "you",
    item: {
      kind: "user",
      id: input.clientMessageId,
      text: input.text,
      ...(input.attachments && { attachments: input.attachments }),
    },
    notes: note ? [note] : [],
  };
}

/**
 * One bubble per visible message, in log order,
 * then this phone's messages her chat does not show yet. Briefs and notices
 * are on their own page (mimiNotices), not in the conversation.
 */
export function mimiPhoneRows(
  view: MimiChatView,
  pending: readonly MimiPendingInput[] = [],
  t: PhoneTranslate = phoneText,
): MimiPhoneRow[] {
  const rows = mimiChatRows(view)
    .filter(visibleMimiMessage)
    .map((entry) => (entry.who === "you" ? ownerRow(entry, t) : mimiRow(entry, t)));
  for (const input of pending)
    if (!view.entries.has(input.clientMessageId)) rows.push(pendingRow(input, t));
  return rows;
}

/** The rows' kinds as mimiTurnStarts reads them: her avatar heads each of her turns. */
export function mimiTurnKinds(rows: readonly MimiPhoneRow[]): { id: string; kind: string }[] {
  return rows.map((row) => ({
    id: row.id,
    kind: row.item.kind,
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
export function mimiNotices(view: MimiChatView, t: PhoneTranslate = phoneText): MimiNotice[] {
  return mimiChatRows(view)
    .filter((entry) => !entry.hidden && entry.kind === "notice")
    .map((entry) => {
      const text = entry.text.trim();
      const end = text.indexOf("】");
      const titled = text.startsWith("【") && end > 1 && !text.slice(1, end).includes("\n");
      return {
        id: entry.id,
        title: titled ? text.slice(1, end) : t("mimiReminder"),
        body: titled ? text.slice(end + 1).trim() : text,
        at: entry.at,
        ...(entry.delivery && { note: mimiDeliveryNote(entry.delivery, t) }),
      };
    })
    .reverse();
}

/** Only explicit work links belong here. A progress line is conversation, not a task state. */
export function mimiWork(view: MimiChatView) {
  const seen = new Set<string>();
  return mimiChatRows(view)
    .reverse()
    .flatMap(({ hidden, who, kind, work, at, text }) => {
      if (
        hidden ||
        who !== "mimi" ||
        (kind !== "work" && kind !== "text") ||
        !work ||
        seen.has(work.sessionId)
      )
        return [];
      seen.add(work.sessionId);
      return [{ ...work, at, text, ...(kind === "text" && { reply: true }) }];
    });
}
