import type { SessionDirectoryEntry, SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import type { SessionSummary } from "../protocol.js";
import { appendUserMessage, type ChatState } from "../../src/lib/streamReducer.js";
import type { SubmittedDraft } from "../drafts.js";
import { captureApiScope, type ApiScope } from "../api-context.js";
import type { HubOptimisticInput } from "./types.js";
/** A Hub directory row as the shared sidebar shows it. */
export function hubSummary(row: SessionDirectoryEntry): SessionSummary {
  return {
    sessionId: row.sessionId,
    title: row.title,
    ...(row.titleSource === "custom" && { customTitle: row.title }),
    lastActiveAt: row.lastActivityAt,
    startedAt: row.createdAt,
    cwd: row.workspace?.root ?? "",
    model: row.settings.model ?? row.effective.model ?? "",
    status: row.runState,
    running: row.runState === "running",
    turnCount: 0,
  };
}
export function optimisticInput(submission: InputSubmission, status: HubOptimisticInput["status"]) {
  const { text, files } = submission.draft.draft;
  return {
    clientMessageId: submission.clientMessageId,
    text: text.trim(),
    ...(files.length && { attachmentNames: files.map((file) => file.name) }),
    status,
  } satisfies HubOptimisticInput;
}
export type InputSubmission = {
  clientMessageId: string;
  draft: SubmittedDraft;
  scope: ApiScope;
  accepted: boolean;
  sessionStreamed?: boolean;
  key?: SessionInputKey;
};

export function currentInputScope(scope: ApiScope): boolean {
  const current = captureApiScope();
  return current.projectId === scope.projectId && current.workspace === scope.workspace;
}

export function persistedUserInput(
  transcript: readonly Record<string, unknown>[],
  clientMessageId: string,
): boolean {
  return (
    transcript.filter((row) => {
      if (
        row.type !== "message" ||
        typeof row.id !== "string" ||
        !row.id ||
        !row.data ||
        typeof row.data !== "object"
      )
        return false;
      const data = row.data as Record<string, unknown>;
      return (
        data.role === "user" &&
        data.clientMessageId === clientMessageId &&
        !data.injected &&
        data.authority !== "agent" &&
        data.authority !== "system" &&
        data.authority !== "policy" &&
        (typeof data.content === "string" || Array.isArray(data.content))
      );
    }).length === 1
  );
}

export function showsInput(chat: ChatState, inputId: string): boolean {
  return chat.items.some((item) => item.kind === "user" && item.clientMessageId === inputId);
}

export function showSubmission(chat: ChatState, submission: InputSubmission): ChatState {
  if (showsInput(chat, submission.clientMessageId)) return chat;
  const { text, files } = submission.draft.draft;
  return appendUserMessage(
    chat,
    text.trim(),
    files.map(({ name, mimeType, size }) => ({ name, mime: mimeType, size })),
    submission.clientMessageId,
  );
}
