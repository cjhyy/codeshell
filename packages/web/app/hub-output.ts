import type { OutputJournalPage } from "@cjhyy/code-shell-core/internal";
import type { SessionOutputPage } from "@cjhyy/code-shell-core/session-v2";
import type { FramedOutputPage, HubHistoryPrefix, RecoveredHubInput } from "../src/session-v2.js";
import { applyOutputJournalPage, type OutputJournalRecovery } from "../src/lib/outputJournalRecovery.js";
import { initialChatState, reduceStream, runStateForReason, type ChatItem, type ChatState } from "../src/lib/streamReducer.js";
import { transcriptUserDisplay } from "../src/lib/userMessageDisplay.js";

export type HubOutputScope = Pick<SessionOutputPage, "hostId" | "projectId" | "sessionId">;

/** Only the active conversation keeps materialized frames, so an older page
 * can be joined before reducing tools or UTF-8 fragments crossing its edge. */
export interface HubOutputView {
  scope: HubOutputScope;
  pages: OutputJournalPage[];
  bytes: number;
  chat: ChatState;
  progress: OutputJournalRecovery;
  state: SessionOutputPage["state"];
  earlier?: string;
  historicalGap: boolean;
  historyPrefix?: HubHistoryPrefix;
}

function recoveredItem(input: RecoveredHubInput): Extract<ChatItem, { kind: "user" }> {
  return {
    kind: "user",
    id: `receipt:${input.turnId}`,
    clientMessageId: input.inputId,
    text: input.display ? transcriptUserDisplay(input.display).text : input.text,
    ...(input.attachments.length && { attachments: input.attachments }),
  };
}

export function withRecoveredHubInputs(chat: ChatState, inputs: readonly RecoveredHubInput[]) {
  if (!inputs.length) return chat;
  const recovered = new Map(inputs.map((input) => [input.inputId, input]));
  const items = chat.items.map((item) => {
    if (item.kind !== "user" || !item.clientMessageId) return item;
    const input = recovered.get(item.clientMessageId);
    recovered.delete(item.clientMessageId);
    return input?.attachments.length && !item.attachments?.length
      ? { ...item, attachments: input.attachments }
      : item;
  });
  const prefix = [...recovered.values()].map(recoveredItem);
  return { ...chat, items: [...prefix, ...items] };
}

/** The frozen prefix predates every journal page, including a later copy of
 * a user frame. Keep its original position and the journal order around it. */
export function withHubHistoryPrefix(chat: ChatState, prefix: HubHistoryPrefix): ChatState {
  if (!prefix.items.length) return chat;
  const recovered = prefix.items.map(recoveredItem);
  const inputIds = new Set(recovered.map((item) => item.clientMessageId));
  const turnIds = new Set(recovered.map((item) => item.id));
  const rest = chat.items.filter((item) =>
    item.kind !== "user" || (!inputIds.has(item.clientMessageId) && !turnIds.has(item.id)),
  );
  return { ...chat, items: [...recovered, ...rest] };
}

function fold(
  page: OutputJournalPage,
  chat: ChatState,
  progress: OutputJournalRecovery,
  following: boolean,
) {
  const start = progress.cursor === undefined;
  if (start) progress.cursor = page.from;
  const complete = applyOutputJournalPage(
    progress,
    page,
    (event, frame) => {
      chat = reduceStream(chat, { ...event, ...(frame.runId && { runId: frame.runId }) });
    },
    { leadingPartial: start && (page.earlier === true || page.historicalGap === true),
      trailingPartial: following },
  );
  if (progress.incomplete) throw new Error("无法验证会话输出的连续性。");
  if (complete || following) progress.through = undefined;
  return chat;
}

export function applyHubOutput(
  previous: HubOutputView | undefined,
  { projection, page, historyPrefix }: FramedOutputPage,
  older = false,
): HubOutputView {
  if (projection.journal.status !== "ok") throw new Error("无法验证会话输出。");
  const { sessionId, hostId, projectId, state, journal } = projection;
  const pages = previous ? [...previous.pages] : [];
  let bytes = previous?.bytes ?? 0;
  // An empty forward poll can update state but adds no new render data.
  if (page.frames.length || !pages.length) {
    bytes += new TextEncoder().encode(JSON.stringify(page.frames)).length;
    if (bytes > 64 * 1024 * 1024 || pages.length >= 2048)
      throw new Error("已到当前会话的读取上限。");
    if (older) pages.unshift(page);
    else pages.push(page);
  }
  const progress: OutputJournalRecovery = older ? { incomplete: false } :
    { ...(previous?.progress ?? { incomplete: false }) };
  let chat = older ? initialChatState() : previous?.chat ?? initialChatState();
  if (older) {
    for (const [i, part] of pages.entries())
      chat = fold(part, chat, progress, i + 1 < pages.length);
  } else chat = fold(page, chat, progress, false);
  const latest = previous && (previous.state.stateVersion > state.stateVersion || older)
    ? previous.state : state;
  if (latest.status.kind === "terminal" && !progress.through)
    chat = { ...chat, run: runStateForReason(latest.status.reason) };
  return {
    scope: { hostId, projectId, sessionId },
    pages,
    bytes,
    chat: { ...chat, sessionId },
    progress,
    state: latest,
    earlier: older || !previous ? (journal.earlier ? journal.from : undefined) : previous.earlier,
    historicalGap: previous?.historicalGap === true || journal.historicalGap,
    historyPrefix: previous?.historyPrefix ?? historyPrefix,
  };
}

export function hubHistoryNote(view: HubOutputView): string | null {
  if (view.historicalGap) return "较早的运行记录已超出保留范围。";
  if (view.progress.legacyBaseThroughEventId && view.historyPrefix?.complete !== true)
    return "部分较早的记录无法核验，已显示可验证的内容。";
  return null;
}
