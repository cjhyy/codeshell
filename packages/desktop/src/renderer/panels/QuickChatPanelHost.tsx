import React from "react";

import type { ApprovalRequestEnvelope, InputAttachmentMeta } from "../../preload/types";
import type { ApproveChoice, ApprovePathScope } from "../approvals/approvalDecision";
import type { ImageAttachment } from "../chat/attachments";
import type { QuickChatImageComposer } from "../chat/useQuickChatImages";
import { useT } from "../i18n/I18nProvider";
import type { QuickChatSessionRef } from "../quickChatSession";
import type { AskUserAnswerHandler, AskUserMessage } from "../types";
import { useQuickChatFeed } from "../app/useQuickChatFeed";
import { QuickChatPanel } from "./QuickChatPanel";

interface QuickChatPanelHostProps {
  cwd: string | null;
  session?: QuickChatSessionRef;
  /** This side chat's live question cards; its history is the Session client's. */
  questions: AskUserMessage[];
  setBusyForKey: (bucket: string, busy: boolean) => void;
  busy: boolean;
  draft: string;
  attachments: ImageAttachment[];
  imageComposer?: QuickChatImageComposer;
  imageDetail?: "low" | "standard" | "high";
  onRetry: (session: QuickChatSessionRef) => void;
  onDraftChange: (session: QuickChatSessionRef, next: React.SetStateAction<string>) => void;
  onAttachmentsChange: (
    session: QuickChatSessionRef,
    next: React.SetStateAction<ImageAttachment[]>,
  ) => void;
  onSend: (
    session: QuickChatSessionRef,
    text: string,
    opts?: { attachments?: InputAttachmentMeta[]; displayText?: string },
  ) => void;
  onStop: (bucket: string) => void;
  onAskUserAnswer: AskUserAnswerHandler;
  pendingApproval?: ApprovalRequestEnvelope | null;
  onApprovalDecide?: (
    decision: "approve" | "deny",
    reason?: string,
    scope?: ApproveChoice,
    pathScope?: ApprovePathScope,
  ) => void;
}

export function QuickChatPanelHost({
  cwd,
  session,
  questions,
  setBusyForKey,
  busy,
  draft,
  attachments,
  imageComposer,
  imageDetail,
  onRetry,
  onDraftChange,
  onAttachmentsChange,
  onSend,
  onStop,
  onAskUserAnswer,
  pendingApproval,
  onApprovalDecide,
}: QuickChatPanelHostProps) {
  const { t } = useT();
  const feed = useQuickChatFeed({
    binding: session?.binding,
    busy,
    bucket: session?.bucket ?? "",
    setBusyForKey,
  });

  if (!session) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        {t("panels.quickChat.loading")}
      </div>
    );
  }

  const effectiveCwd = session.cwd ?? cwd;

  return (
    <QuickChatPanel
      sessionId={session.sessionId}
      messages={questions}
      sessionFeed={feed}
      cwd={effectiveCwd}
      busy={busy}
      creationStatus={session.status}
      creationError={session.error?.message}
      sourceTitle={session.sourceTitle}
      draft={draft}
      attachments={attachments}
      imageComposer={imageComposer}
      imageDetail={imageDetail}
      onDraftChange={(next) => onDraftChange(session, next)}
      onAttachmentsChange={(next) => onAttachmentsChange(session, next)}
      onSend={(text, opts) => onSend(session, text, opts)}
      onStop={() => onStop(session.bucket)}
      onRetry={() => onRetry(session)}
      onAskUserAnswer={(requestId, answer, skip, origin) =>
        onAskUserAnswer(requestId, answer, skip, { ...origin, bucket: session.bucket })
      }
      pendingApproval={pendingApproval}
      onApprovalDecide={onApprovalDecide}
    />
  );
}
