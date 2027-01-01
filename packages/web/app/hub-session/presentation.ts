import type { ChatState } from "../../src/lib/streamReducer.js";
import { sessionTitle } from "../chat.js";
import type { SessionDrafts } from "../drafts.js";
import type { SessionSummary } from "../protocol.js";
import type { HubSessionFeed, HubOptimisticInput } from "./types.js";
import { currentInputScope, optimisticInput, type InputSubmission } from "./submission.js";

/** One row per input in the current scope. A receipt takes precedence over sending. */
export function localInputs(
  verified: ReadonlyMap<string, InputSubmission> | undefined,
  uncertain: InputSubmission | undefined,
  sending: InputSubmission | undefined,
): HubOptimisticInput[] {
  const rows = new Map<string, HubOptimisticInput>();
  for (const item of verified?.values() ?? []) {
    if (currentInputScope(item.scope))
      rows.set(item.clientMessageId, optimisticInput(item, "accepted"));
  }
  if (uncertain && currentInputScope(uncertain.scope))
    rows.set(uncertain.clientMessageId, optimisticInput(uncertain, "unknown"));
  if (sending && !rows.has(sending.clientMessageId) && currentInputScope(sending.scope))
    rows.set(sending.clientMessageId, optimisticInput(sending, "sending"));
  return [...rows.values()];
}

export function unpublishedDrafts(
  drafts: SessionDrafts,
  uncertain: ReadonlyMap<string, InputSubmission>,
  sessions: readonly SessionSummary[],
) {
  const local = new Map(drafts.unsent().map(({ sessionId, draft }) => [sessionId, draft]));
  for (const [id, submission] of uncertain)
    if (!local.has(id)) local.set(id, submission.draft.draft);
  return [...local].flatMap(([sessionId, draft]) =>
    sessions.some((session) => session.sessionId === sessionId) ? [] : [{ sessionId, draft }],
  );
}

export function hubSessionHeader(
  chat: ChatState,
  activeId: string,
  sessions: readonly SessionSummary[],
  configuredPath: string | undefined,
  sessionFeed: HubSessionFeed | undefined,
  hasApprovals: boolean,
  loading: boolean,
  unread: boolean,
) {
  const workspaceCwd =
    configuredPath ??
    sessions.find((item) => item.sessionId === activeId)?.cwd ??
    sessions[0]?.cwd ??
    null;
  const workspaceName = workspaceCwd?.split(/[\\/]/).filter(Boolean).pop() ?? "服务端工作区";
  const empty =
    (sessionFeed
      ? sessionFeed.phase === "empty" &&
        !sessionFeed.items.length &&
        !sessionFeed.optimistic?.length
      : chat.items.length === 0) && !hasApprovals;
  const activeSession = sessions.find((item) => item.sessionId === activeId);
  // An existing conversation whose history is not read is not a new one.
  const title =
    empty && !loading && !unread
      ? "新对话"
      : activeSession?.customTitle ||
        chat.title ||
        activeSession?.title ||
        activeSession?.preview?.trim() ||
        sessionTitle(
          chat,
          loading ? "正在加载会话…" : unread ? "记录未读取的会话" : (activeId ?? "新对话"),
        );
  return { title, workspaceCwd, workspaceName, activeSession };
}
