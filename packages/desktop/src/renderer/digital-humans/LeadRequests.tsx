import React from "react";
import type { ApprovalRequestEnvelope } from "../../preload/types";
import type { PendingQuestion, QuestionHolders } from "../app/questionCards";
import type { QuestionDrafts } from "../app/useQuestionDrafts";
import { ApprovalCard } from "../approvals/ApprovalCard";
import { approvalKey } from "../approvals/approvalRecords";
import { useT } from "../i18n";
import { AskUserMessageView } from "../messages/AskUserMessageView";
import { bucketKey } from "../transcripts";
import type { AskUserAnswerHandler } from "../types";
import { useTeamChat } from "./teamChat";
import { relayedByLead } from "./teamPresentation";
import { TeamAvatar } from "./TeamAvatar";

type Props = {
  drafts: QuestionDrafts;
  questions: readonly PendingQuestion[];
  holders: QuestionHolders;
  approvalForBucket(bucket: string): ApprovalRequestEnvelope | null;
  onDecide(
    envelope: ApprovalRequestEnvelope,
    ...args: Parameters<React.ComponentProps<typeof ApprovalCard>["onDecide"]>
  ): Promise<void>;
  onAnswer: AskUserAnswerHandler;
};

/** The lead is a presentation surface. Only live requests from the approval
 * channel are actionable. Neither a model reply nor a transcript grants permission. */
export function LeadRequests({
  drafts,
  questions,
  holders,
  approvalForBucket,
  onDecide,
  onAnswer,
}: Props) {
  const chat = useTeamChat();
  const { t } = useT();
  const lead = chat?.lead.row.directory;
  if (
    !chat?.active.lead ||
    !chat.team.leadOnly ||
    !lead ||
    lead.team?.role !== "lead" ||
    lead.team.id !== chat.team.launchId
  )
    return null;
  const cards: React.ReactNode[] = [];
  for (const member of chat.members) {
    const row = member.row.directory;
    if (
      !row ||
      row.hostId !== lead.hostId ||
      row.projectId !== lead.projectId ||
      row.team?.role !== "member" ||
      row.team.id !== lead.team.id ||
      row.sessionId !== member.sessionId ||
      !relayedByLead(chat.team, member)
    )
      continue;
    const id = row.sessionId;
    const bucket = bucketKey(row.projectId, id);
    const label =
      [chat.lead, ...chat.members].filter((actor) => actor.label === member.label).length > 1
        ? member.label + " · @" + member.profileName
        : member.label;
    const header = (
      <div className="mb-1.5 flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
        <TeamAvatar id={chat.lead.profileName} label={chat.lead.label} compact className="size-6" />
        <span className="truncate">
          {t("digitalHumans.chat.viaLead", { lead: chat.lead.label, member: label })}
        </span>
      </div>
    );
    const approval = approvalForBucket(bucket);
    if (approval?.sessionId === id) {
      cards.push(
        <section key={approvalKey(approval)} data-lead-request="approval">
          {header}
          <ApprovalCard
            envelope={approval}
            allowScopes={false}
            onDecide={(...args) => onDecide(approval, ...args)}
          />
        </section>,
      );
    }
    for (const pending of questions) {
      if (pending.bucket !== bucket || pending.sessionId !== id) continue;
      const message = holders[bucket]?.messages.find(
        (m) =>
          m.kind === "ask_user" &&
          m.engineSessionId === id &&
          m.requestId === pending.requestId &&
          m.answer === undefined,
      );
      if (message?.kind !== "ask_user") continue;
      cards.push(
        <section
          key={pending.key}
          data-lead-request="question"
          data-question-request={pending.requestId}
        >
          {header}
          <AskUserMessageView
            message={message}
            submitLabel={t("msg.ask.answer")}
            {...drafts(bucket, message)}
            onAnswer={(requestId, answer, skip) =>
              onAnswer(requestId, answer, skip, { bucket, engineSessionId: id })
            }
            onKeepWaiting={async () => {
              const response = (await window.codeshell.keepWaitingForQuestion(
                id,
                pending.requestId,
              )) as { error?: { message?: string } } | undefined;
              if (response?.error) throw Error(response.error.message || "keep waiting failed");
            }}
          />
        </section>,
      );
    }
  }
  return cards.length ? (
    <div className="mx-auto max-h-[38vh] w-full max-w-4xl shrink-0 space-y-3 overflow-y-auto px-4 py-2">
      {cards}
    </div>
  ) : null;
}
