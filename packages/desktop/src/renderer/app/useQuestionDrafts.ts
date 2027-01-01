import { useLayoutEffect, useMemo, useState } from "react";
import { approvalIdentity } from "../approvals/approvalRecords";
import type { AskUserMessage } from "../types";
import type { PendingQuestion } from "./questionCards";

/** The feed may briefly withdraw its controls while checking the Host's
 * pending items. Keep unsent text for the lifetime of the original request,
 * independent of which view shows it. Never cache a selection or decision. */
export function useQuestionDrafts(questions: readonly PendingQuestion[]) {
  const [drafts] = useState(() => new Map<string, string>());
  const live = useMemo(
    () => new Set(questions.map((q) => JSON.stringify([q.bucket, q.key]))),
    [questions],
  );
  useLayoutEffect(() => {
    for (const key of drafts.keys()) if (!live.has(key)) drafts.delete(key);
  }, [drafts, live]);

  return (bucket: string | undefined, message: AskUserMessage) => {
    if (!bucket || !message.engineSessionId || message.answer !== undefined) return;
    const identity = approvalIdentity(message.engineSessionId, message.requestId);
    const key = JSON.stringify([bucket, identity]);
    if (!live.has(key)) return;
    return {
      initialDraft: drafts.get(key),
      onDraftChange(text: string) {
        if (text) drafts.set(key, text);
        else drafts.delete(key);
      },
    };
  };
}

export type QuestionDrafts = ReturnType<typeof useQuestionDrafts>;
