import React from "react";
import { Check, Files } from "lucide-react";
import { memberDelivery } from "@cjhyy/code-shell-session-client";
import { cn } from "@/lib/utils";
import { useT } from "../i18n";
import type { TeamChat } from "./teamChat";
import { waitingForUser, type TeamParticipant } from "./teamPresentation";
import { TeamAvatar } from "./TeamAvatar";

export function MemberActivity({ member }: { member: TeamParticipant }) {
  const { t } = useT();
  const { activity } = member;
  return (
    <span
      data-member-activity={activity}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground",
        waitingForUser(member) && "text-status-warn",
        activity === "failed" && "text-destructive",
        activity === "running" && "text-status-running",
        activity === "unread" && "text-status-ok",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-1.5 rounded-full bg-current",
          activity === "running" && "motion-safe:animate-pulse",
          (activity === "draft" || activity === "idle" || activity === "unknown") && "opacity-40",
        )}
      />
      {t(`digitalHumans.chat.${activity}`)}
    </span>
  );
}

export function DeliveryLabel({
  chat,
  member,
  step,
}: {
  chat: TeamChat;
  member: TeamParticipant;
  step?: number;
}) {
  const { t } = useT();
  if (!chat.progress || member.lead) return null;
  const state = memberDelivery(chat.progress, member.profileName, step);
  // Beside the member's own activity, the same word twice says nothing.
  if (!state || (step === undefined && state === "running" && member.activity === "running"))
    return null;
  return (
    <span
      data-team-delivery={state}
      className={cn(
        "shrink-0 text-[11px] font-medium text-muted-foreground",
        state === "responded" && "text-status-ok",
        state === "failed" && "text-destructive",
        (state === "queued" ||
          state === "awaitingLead" ||
          state === "cancelled" ||
          state === "denied") &&
          "text-status-warn",
        (state === "sent" || state === "running") && "text-primary",
      )}
    >
      {t(`digitalHumans.chat.${state}`)}
    </span>
  );
}

export function TeamProgressSummary({ chat }: { chat: TeamChat }) {
  const { t } = useT();
  const { progress, run } = chat;
  if (run === null)
    return (
      <p role="status" data-team-unverified="" className="mb-3 px-2 text-xs text-muted-foreground">
        {t("digitalHumans.chat.noRecord")}
      </p>
    );
  if (!progress) return null;
  const { reports, total, failed, cancelled, planned, phase } = progress;
  const leadReplied = phase === "replied";
  const share = (count: number) => ({ width: (total ? count / total : 0) * 100 + "%" });
  const canFollowUp = !leadReplied && ["idle", "unread", "failed"].includes(chat.lead.activity);
  return (
    <div className="mb-3 space-y-2 rounded-xl bg-muted/50 p-3 text-xs">
      <div className="flex flex-wrap justify-between gap-1">
        <span className="font-medium">
          {t(planned ? "digitalHumans.chat.expected" : "digitalHumans.chat.recent")}
        </span>
        <span className="tabular-nums text-muted-foreground">
          {t("digitalHumans.chat.received", { count: reports, total })}
        </span>
      </div>
      <div className="flex h-1 overflow-hidden rounded-full bg-border/70" aria-hidden>
        <span className="bg-status-ok" style={share(reports)} />
        <span className="bg-destructive" style={share(failed)} />
        <span className="bg-status-warn" style={share(cancelled)} />
      </div>
      {(failed + cancelled > 0 || phase === "blocked") && (
        <div role="status" className="flex flex-wrap gap-x-3 gap-y-1">
          {failed > 0 && (
            <span className="text-destructive">
              {t("digitalHumans.chat.incomplete", { count: failed })}
            </span>
          )}
          {cancelled > 0 && (
            <span className="text-status-warn">
              {t("digitalHumans.chat.cancelCount", { count: cancelled })}
            </span>
          )}
          {phase === "blocked" && (
            <p data-team-blocked="" className="w-full leading-5 text-muted-foreground">
              {t(planned ? "digitalHumans.chat.stoppedPlan" : "digitalHumans.chat.blockedRound")}
            </p>
          )}
        </div>
      )}
      {(leadReplied || phase === "reports_complete") && (
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span
            role="status"
            data-team-lead-replied={leadReplied}
            className="text-muted-foreground"
          >
            {t(leadReplied ? "digitalHumans.chat.leadReplied" : "digitalHumans.chat.allReports")}
          </span>
          {canFollowUp && (
            <button
              type="button"
              data-team-summary-draft=""
              className="rounded px-1.5 py-1 text-primary hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => chat.insert({ prompt: t("digitalHumans.chat.summaryPrompt") })}
            >
              {t("digitalHumans.chat.summaryDraft")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function TeamSteps({
  chat,
  participant,
}: {
  chat: TeamChat;
  participant?: TeamParticipant;
}) {
  const { t } = useT();
  const { progress } = chat;
  return (
    <ol className="min-w-0 space-y-4 text-[13px]">
      {chat.team.steps?.map((step, index) => {
        if (participant && !step.members.includes(participant.profileName)) return null;
        const complete = progress?.planned && index < progress.steps!.finished;
        const interrupted =
          progress?.planned &&
          step.members.some((name) => {
            const state = memberDelivery(progress, name, index);
            return state === "failed" || state === "cancelled" || state === "denied";
          });
        const skipped =
          progress?.planned && progress.phase === "blocked" && index > progress.steps!.finished;
        return (
          <li className="flex gap-3" key={index} data-team-step={index + 1}>
            <span
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-xs font-semibold tabular-nums text-primary",
                complete && "bg-status-ok/10 text-status-ok",
                interrupted && "bg-status-warn/10 text-status-warn",
                skipped && "bg-muted text-muted-foreground",
              )}
            >
              {complete ? <Check size={14} aria-hidden /> : index + 1}
              {complete && (
                <span className="sr-only">
                  {t("digitalHumans.workflow.step", { number: index + 1 })}
                </span>
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1">
                {step.members.map((name) => {
                  const actor = chat.members.find((m) => m.profileName === name);
                  return (
                    <button
                      type="button"
                      key={name}
                      disabled={!actor || actor === participant}
                      onClick={() =>
                        actor && chat.show({ sessionId: actor.sessionId, from: "workflow" })
                      }
                      title={actor?.label}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium enabled:hover:bg-primary/10 enabled:hover:text-primary"
                    >
                      {actor && (
                        <TeamAvatar
                          id={actor.profileName}
                          label={actor.label}
                          compact
                          className="h-5 w-5 rounded-md text-[10px] shadow-none"
                        />
                      )}
                      <span className="truncate">
                        {actor?.label ??
                          chat.dormant.find((m) => m.profileName === name)?.label ??
                          t("digitalHumans.chat.missing")}
                      </span>
                      {actor && <DeliveryLabel chat={chat} member={actor} step={index} />}
                    </button>
                  );
                })}
                {step.members.length > 1 && (
                  <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                    <Files size={12} aria-hidden />
                    {t("digitalHumans.workflow.parallel")}
                  </span>
                )}
              </div>
              <p className="mt-1.5 whitespace-pre-wrap leading-5 [overflow-wrap:anywhere]">
                {step.task}
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
