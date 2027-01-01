import { workSelectionRunning } from "../src/hooks/mobileSessionReads.js";
import type { RemoteApp } from "../src/hooks/remoteAppTypes.js";
import type { HubSessionFeed } from "./hub-session/types.js";

type Read = RemoteApp["workSessionRead"];
type Phase = NonNullable<Read["selection"]>["phase"];

/** Why a selected Session shows nothing; each state keeps its own wording. */
const refused: Partial<Record<Phase, string>> = {
  unregistered: "这个会话未在电脑上登记，无法读取记录。",
  denied: "已无权读取这个会话。",
  delisted: "会话暂时不在列表中，恢复后会自动重新读取。",
  upgrade: "电脑端版本不支持读取这个会话，请更新后重试。",
  disconnected: "连接已断开，重新连接后会继续读取。",
};

/**
 * The paired browser's v3 view of the selected work Session, in the shape the
 * Hub transcript renders. It is read through the same Session client as the
 * phone; nothing falls back to a legacy history.
 */
export function remoteSessionFeed(read: Read, sessionId?: string): HubSessionFeed | undefined {
  const selection = read.selection;
  if (!sessionId || selection?.sessionId !== sessionId) return undefined;
  const hostId = read.hostId ?? selection.session?.session?.hostId ?? "";
  const base = { hostId, sessionId, turns: [], items: [] };
  const state = selection.session;
  if (selection.phase === "fresh") return { ...base, generation: "fresh", phase: "empty" };
  if (selection.phase === "loading" || (selection.phase === "ready" && !state))
    return { ...base, generation: "loading", phase: "loading" };
  if (selection.phase === "error")
    return {
      ...base,
      generation: "error",
      phase: "failed",
      error: selection.error ?? "读取会话失败。",
      retry: () => void read.retry(),
    };
  if (selection.phase !== "ready" || !state)
    return {
      ...base,
      generation: selection.phase,
      phase: "failed",
      error: refused[selection.phase] ?? "读取会话失败。",
    };
  return {
    hostId,
    sessionId,
    generation: state.incarnation ?? "open",
    phase: state.phase,
    ...(state.phase === "failed" && {
      error: "读取会话失败。",
      retry: () => void read.retry(),
    }),
    turns: state.turns,
    items: state.visibleItems.filter((item) => !item.parentItemId),
    optimistic: state.optimistic
      .filter((input) => input.status !== "accepted" || !input.turnId)
      .map((input) => ({
        clientMessageId: input.clientMessageId,
        text: String(input.input.displayText ?? input.input.task ?? ""),
        status: input.status,
      })),
    hasOlder: state.hasOlder,
    loadLatest: state.hasNewer ? read.loadLatest : undefined,
    loadOlder: () => read.loadEarlier(),
    expandTurn: (turnId) => read.expand(turnId),
    collapseTurn: (turnId) => read.collapse(turnId),
    readRange: read.readRange,
    readItems: async ({ turnId, itemIds }) => ({
      data: await Promise.all(itemIds.map((itemId) => read.readItem(turnId, itemId))),
      missing: [],
    }),
  };
}

/**
 * Whether the selected work Session is running. The legacy chat run state
 * never receives a v3 Session's events.
 */
export function remoteSessionRunning(read: Read, sessionId?: string) {
  return workSelectionRunning(read.selection, sessionId);
}
