import React from "react";
import { Files } from "lucide-react";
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

export function TeamSteps({
  chat,
  participant,
}: {
  chat: TeamChat;
  participant?: TeamParticipant;
}) {
  const { t } = useT();
  return (
    <ol className="min-w-0 space-y-4 text-[13px]">
      {chat.team.steps?.map((step, index) => {
        if (participant && !step.members.includes(participant.profileName)) return null;
        return (
          <li className="flex gap-3" key={index}>
            <span className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-xs font-semibold tabular-nums text-primary">
              {index + 1}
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
                      onClick={() => actor && chat.show({ sessionId: actor.sessionId })}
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
                        {actor?.label ?? t("digitalHumans.chat.missing")}
                      </span>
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
