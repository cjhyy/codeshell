import React from "react";
import { ArrowUpRight, AtSign, ChevronDown, ChevronLeft, ChevronRight, Clock3 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useWatchedSession } from "../app/useWatchedSession";
import { useT } from "../i18n";
import { SessionLoading, SessionMessages } from "../messages/session/SessionMessages";
import { TeamAvatar } from "./TeamAvatar";
import { MemberActivity, TeamSteps } from "./TeamMemberDetails";
import type { TeamChat } from "./teamChat";
import { relayedByLead, waitingForUser, type TeamParticipant } from "./teamPresentation";

function MemberFeed({ actor }: { actor: TeamParticipant }) {
  const { t } = useT();
  const row = actor.row.directory!;
  const { client, view, failure, retry } = useWatchedSession(row.sessionId, row.hostId);
  if (!client?.hello)
    return (
      <p role="status" className="p-6 text-center text-xs text-muted-foreground">
        {t("sessionItems.offline")}
      </p>
    );
  if (failure || client.hello.hostId !== row.hostId) {
    return (
      <div role="alert" className="space-y-2 p-5 text-center text-xs text-muted-foreground">
        <p>{t("sessionItems.failed")}</p>
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          {t("sessionItems.retry")}
        </Button>
      </div>
    );
  }
  if (!view) return <SessionLoading />;
  return (
    <SessionMessages
      client={client}
      target={{ sessionId: row.sessionId, projectId: row.projectId }}
      inspection={view}
    />
  );
}

export function TeamMemberPreview({ actor, chat }: { actor: TeamParticipant; chat: TeamChat }) {
  const { t } = useT();
  const { label, sessionId, profileName, row } = actor;
  const waiting = waitingForUser(actor);
  const failed = actor.activity === "failed";
  const viaLead = !!chat.toggleActivity && (!waiting || relayedByLead(chat.team, actor));
  const tasks = chat.team.steps?.filter((step) => step.members.includes(profileName));
  const index = chat.members.indexOf(actor);
  const switchTo = (offset: number) => {
    const next = chat.members[(index + offset + chat.members.length) % chat.members.length]!;
    chat.show({
      sessionId: next.sessionId,
      from: typeof chat.page === "object" ? chat.page.from : undefined,
    });
  };
  return (
    <>
      <div className="flex min-w-0 shrink-0 items-center gap-2.5 border-b border-border/60 px-4 py-3">
        <TeamAvatar id={profileName} label={label} className="size-9 shadow-none" />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold" title={label}>
            {label}
          </h3>
          <div className="flex items-center gap-2">
            <MemberActivity member={actor} />
            <span className="truncate text-[11px] text-muted-foreground">
              {t("digitalHumans.chat.readOnly")}
            </span>
          </div>
        </div>
        {chat.members.length > 1 && (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={t("digitalHumans.chat.previous")}
              onClick={() => switchTo(-1)}
            >
              <ChevronLeft aria-hidden />
            </Button>
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {index + 1} / {chat.members.length}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={t("digitalHumans.chat.next")}
              onClick={() => switchTo(1)}
            >
              <ChevronRight aria-hidden />
            </Button>
          </div>
        )}
      </div>
      {(waiting || failed) && (
        <p
          className={cn(
            "shrink-0 px-4 py-2 text-xs leading-5",
            waiting ? "bg-status-warn/10 text-status-warn" : "bg-destructive/10 text-destructive",
          )}
        >
          {t(
            viaLead && waiting
              ? "digitalHumans.team.withLeadHint"
              : actor.activity === "approval"
                ? "digitalHumans.chat.approvalRequired"
                : actor.activity === "question"
                  ? "digitalHumans.chat.answerRequired"
                  : waiting
                    ? "digitalHumans.chat.actionRequired"
                    : "digitalHumans.chat.runFailed",
          )}
        </p>
      )}
      {!!tasks?.length && (
        <details
          key={sessionId}
          open={!row.directory}
          className="group max-h-[35%] shrink-0 overflow-y-auto border-b border-border/60 bg-muted/20"
        >
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2.5 text-xs font-medium">
            {t("digitalHumans.chat.tasks", { count: tasks.length })}
            <ChevronDown size={14} className="group-open:rotate-180" aria-hidden />
          </summary>
          <div className="px-4 pb-4">
            <TeamSteps chat={chat} participant={actor} />
          </div>
        </details>
      )}
      <div
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        data-team-inspection={sessionId}
      >
        {row.directory ? (
          <MemberFeed
            key={JSON.stringify([row.directory.hostId, row.directory.projectId, sessionId])}
            actor={actor}
          />
        ) : (
          <div className="my-auto flex flex-col items-center gap-2 overflow-y-auto px-8 py-4 text-center">
            <Clock3 size={20} className="text-muted-foreground" aria-hidden />
            <strong className="text-sm font-medium">{t("digitalHumans.chat.draft")}</strong>
            <p className="max-w-64 text-xs leading-5 text-muted-foreground">
              {t("digitalHumans.chat.noHistory")}
            </p>
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-border/60 p-3">
        {chat.canMention && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-w-0 flex-1"
            aria-label={t("digitalHumans.chat.mention", { name: label })}
            onClick={() => chat.mention(sessionId)}
          >
            <AtSign aria-hidden />
            {t("digitalHumans.chat.mentionShort")}
          </Button>
        )}
        <Button
          type="button"
          variant={waiting ? "solid" : "default"}
          size="sm"
          className="min-w-0 flex-1"
          data-team-open-private=""
          onClick={() => (viaLead ? chat.close() : chat.select(sessionId))}
        >
          {t(
            viaLead
              ? "digitalHumans.team.openLead"
              : actor.activity === "approval"
                ? "digitalHumans.chat.openApproval"
                : actor.activity === "question"
                  ? "digitalHumans.chat.openQuestion"
                  : waiting
                    ? "digitalHumans.chat.process"
                    : "digitalHumans.chat.openShort",
          )}
          <ArrowUpRight aria-hidden />
        </Button>
      </div>
    </>
  );
}
