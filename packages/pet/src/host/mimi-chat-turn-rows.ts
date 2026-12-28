import type {
  MimiChatAttachment,
  MimiChatDelivery,
  MimiChatEntryInput,
  MimiChatWork,
} from "../browser/mimi-chat.js";
import type { PetLongTask } from "../index.js";
import type { PetStartedDelegation } from "./pet-dispatch-service.js";

/** A reply as the host rendered it (text plus validated files). */
export interface MimiRenderedReply {
  text: string;
  attachments?: readonly { kind: string; name: string; path: string; mimeType?: string }[];
  button?: { text: string; url: string };
}

export interface MimiTurnRowsInput {
  /** The owner message the turn answers; every row of the turn points back to it. */
  answers: string;
  /** What Mimi said along the way, read from her transcript; omitted for IM turns. */
  progress?: { progress: string[]; trailing?: string } | null;
  /** Work Sessions the turn started. */
  delegations?: readonly PetStartedDelegation[];
  /** The host-confirmed reply. */
  reply?: MimiRenderedReply;
  /** Where the reply goes besides this chat. */
  delivery?: MimiChatDelivery;
  /** The owner stopped the turn. */
  stopped?: boolean;
  /** The turn failed: what the owner reads, and the raw error. */
  failure?: { text: string; error: string };
  /** The turn failed and `reply` is the host's word on it, not hers. */
  failed?: boolean;
}

/**
 * The first row of a chat that starts after Mimi already talked with the
 * owner (the update that introduced this log): her memory is unchanged, only
 * the old bubbles are not shown.
 */
export const MIMI_CHAT_HISTORY_NOTE: MimiChatEntryInput = Object.freeze({
  id: "divider:history",
  who: "system",
  kind: "divider",
  text: "更早的对话不在这里，Mimi 自己仍记得。",
});

const STOPPED_REASONS: ReadonlySet<string> = new Set(["aborted_streaming", "aborted_tools"]);
export const MIMI_CHAT_TOO_LONG = "对话太长，这一轮没能回复。可以发 /clear 开始新话题。";
const FAILED_REASONS: Readonly<Record<string, string>> = {
  model_error: "模型出错了，这一轮没有回复。",
  prompt_too_long: MIMI_CHAT_TOO_LONG,
  image_error: "图片没能读取，这一轮没有回复。",
  replay_incomplete: "这一轮的结果没有保存下来，请再发一次。",
};

/** How a finished run ended, from its terminal reason. */
export function mimiRunEnding(
  reason: unknown,
): { stopped: true } | { failure: { text: string; error: string } } | undefined {
  if (typeof reason !== "string") return undefined;
  if (STOPPED_REASONS.has(reason)) return { stopped: true };
  const text = FAILED_REASONS[reason];
  return text ? { failure: { text, error: reason } } : undefined;
}

function chatAttachments(reply: MimiRenderedReply | undefined): MimiChatAttachment[] | undefined {
  const attachments = (reply?.attachments ?? []).flatMap((item): MimiChatAttachment[] =>
    item.path && item.name
      ? [
          {
            kind: item.kind === "image" ? "image" : "file",
            name: item.name,
            path: item.path,
            ...(item.mimeType && { mime: item.mimeType }),
          },
        ]
      : [],
  );
  return attachments.length ? attachments : undefined;
}

function replyText(reply: MimiRenderedReply | undefined): string {
  const text = reply?.text.trim() ?? "";
  if (!reply?.button) return text;
  const link = `${reply.button.text}：${reply.button.url}`;
  return text ? `${text}\n\n${link}` : link;
}

/**
 * A host-rendered message from Mimi as one row (a closure, a report): text,
 * its link and its files. Undefined when there is nothing to show.
 */
export function mimiReplyRow(
  id: string,
  reply: MimiRenderedReply,
  extra: Pick<MimiChatEntryInput, "answers" | "delivery" | "work"> = {},
): MimiChatEntryInput | undefined {
  const text = replyText(reply);
  const attachments = chatAttachments(reply);
  if (!text && !attachments) return undefined;
  return {
    id,
    who: "mimi",
    kind: "text",
    text,
    ...(extra.answers && { answers: extra.answers }),
    ...(attachments && { attachments }),
    ...(extra.work && { work: extra.work }),
    ...(extra.delivery && { delivery: extra.delivery }),
  };
}

/** The Work Session a delegated task ran in, as a row refers to it. */
export function mimiTaskWork(
  task: Pick<PetLongTask, "id" | "sessionId" | "objective" | "workspacePath">,
): MimiChatWork {
  return {
    sessionId: task.sessionId,
    title: workTitle(task.objective),
    taskId: task.id,
    ...(task.workspacePath && { workspace: task.workspacePath }),
  };
}

/** The closure row a delegated task's attempt wrote. */
export function mimiClosureRowId(task: Pick<PetLongTask, "id" | "attempt">): string {
  return `closure:${task.id}:${task.attempt}`;
}

/**
 * A closed task whose result was corrected afterwards (a late Goal verdict, the
 * final run payload): the result its closure row now shows.
 */
export function mimiCorrectedResult(
  task: Pick<PetLongTask, "status" | "attempt" | "events" | "resultSummary" | "lastError">,
): string | undefined {
  if (task.status !== "completed" && task.status !== "failed") return undefined;
  if (
    !task.events.some((event) => event.kind === "result-updated" && event.attempt === task.attempt)
  )
    return undefined;
  const summary =
    task.status === "failed" ? (task.lastError ?? task.resultSummary) : task.resultSummary;
  return summary?.trim() ? summary : undefined;
}

function workTitle(task: string): string {
  const line = task.trim().split("\n", 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

/**
 * The rows one finished owner turn adds, in the order they were said. Always
 * at least one row points back to the owner message, so a reader knows the
 * turn is over even when Mimi had nothing to show.
 */
export function mimiTurnRows(input: MimiTurnRowsInput): MimiChatEntryInput[] {
  const { answers } = input;
  const rows: MimiChatEntryInput[] = [];
  const reply = replyText(input.reply);
  const attachments = chatAttachments(input.reply);
  const said = [...(input.progress?.progress ?? [])];
  // A stopped or failed turn has no reply of its own: her last words were still said.
  if ((input.stopped || input.failure || input.failed) && input.progress?.trailing)
    said.push(input.progress.trailing);
  said.forEach((text, index) => {
    if (text.trim() && text.trim() !== reply)
      rows.push({
        id: `progress:${answers}:${index}`,
        who: "mimi",
        kind: "progress",
        text,
        answers,
      });
  });
  for (const delegation of input.delegations ?? []) {
    rows.push({
      id: `work:${delegation.clientMessageId}`,
      who: "mimi",
      kind: "work",
      text: delegation.task,
      answers,
      work: {
        sessionId: delegation.sessionId,
        title: workTitle(delegation.task),
        ...(delegation.taskId && { taskId: delegation.taskId }),
        ...(delegation.workspacePath && { workspace: delegation.workspacePath }),
        ...(delegation.reusedSession && { resumed: true as const }),
      },
    });
  }
  if (input.failure) {
    rows.push({
      id: `error:${answers}`,
      who: "system",
      kind: "text",
      text: input.failure.text,
      error: input.failure.error,
      answers,
    });
  } else if (input.stopped) {
    rows.push({ id: `stopped:${answers}`, who: "system", kind: "text", text: "已停止", answers });
  } else if (reply || attachments) {
    rows.push(
      mimiReplyRow(`reply:${answers}`, input.reply!, {
        answers,
        ...(input.delivery && { delivery: input.delivery }),
      })!,
    );
  } else if (!rows.length) {
    rows.push({
      id: `reply:${answers}`,
      who: "system",
      kind: "text",
      text: "这一轮没有回复内容。",
      answers,
    });
  }
  return rows;
}
