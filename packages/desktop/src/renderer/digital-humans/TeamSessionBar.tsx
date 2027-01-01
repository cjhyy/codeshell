import React from "react";
import {
  ArrowLeft,
  CircleAlert,
  ListOrdered,
  LoaderCircle,
  MessageCircle,
  PanelRight,
  TriangleAlert,
  UsersRound,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "../i18n";
import { BotChatContext } from "./botChatContext";
import { GroupPortrait, TeamAvatar } from "./TeamAvatar";
import { activeFilter, type TeamChat } from "./teamChat";

const control =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function TeamSessionBar({ chat, ordinal }: { chat: TeamChat; ordinal?: number }) {
  const { t, lang } = useT();
  const bot = React.useContext(BotChatContext);
  const { team, lead, active, members, page } = chat;
  const progress = chat.progress?.total ? chat.progress : undefined;
  const seats = [lead, ...members, ...chat.dormant];
  const participants =
    bot && active.lead
      ? seats.map((person) => ({ id: person.profileName, label: person.label }))
      : undefined;
  const count = t("digitalHumans.chat.roster", { count: seats.length });
  const steps =
    team.steps?.length && t("digitalHumans.workflow.count", { count: team.steps.length });
  const group = t("digitalHumans.chat.group");
  const reports =
    progress &&
    t("digitalHumans.chat.received", {
      count: progress.reports,
      total: progress.total,
    });
  const filter = activeFilter(page);
  const open = !!page && page !== "workflow" && !filter;
  return (
    <nav
      data-team-sessions=""
      aria-label={team.name}
      className="flex min-h-12 shrink-0 items-center gap-1 border-b border-border/70 bg-background px-2 py-1.5 @min-[560px]/team:gap-2 @min-[560px]/team:px-4"
    >
      {active.lead ? (
        <>
          <div
            aria-current="page"
            className="flex min-w-0 flex-1 items-center gap-2"
            title={team.name}
          >
            {participants ? (
              <>
                {team.leadOnly ? (
                  <TeamAvatar id={lead.profileName} label={lead.label} className="size-9" />
                ) : (
                  <GroupPortrait people={participants} />
                )}
                <div className="min-w-0">
                  <strong className="block truncate text-sm font-semibold">{team.name}</strong>
                  <span className="block truncate text-xs text-muted-foreground">
                    {team.leadOnly
                      ? t("digitalHumans.chat.leadOnly", { name: lead.label })
                      : participants
                          .map((person) => person.label)
                          .join(lang === "zh" ? "、" : ", ")}
                  </span>
                </div>
              </>
            ) : (
              <>
                <UsersRound aria-hidden size={16} className="shrink-0 text-primary" />
                <span className="hidden shrink-0 text-xs text-muted-foreground @min-[620px]/team:block">
                  {group}
                </span>
                <span className="hidden h-3 shrink-0 border-l @min-[620px]/team:block" />
                <strong className="truncate text-[13px] font-semibold">{team.name}</strong>
              </>
            )}
            {ordinal && (
              <span
                data-team-ordinal={ordinal}
                className="shrink-0 text-xs tabular-nums text-muted-foreground"
              >
                #{ordinal}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center" aria-live="polite">
            {(
              [
                ["waiting", chat.waiting, CircleAlert, "text-status-warn"],
                ["failed", chat.failed, TriangleAlert, "text-destructive"],
                ["running", chat.running, LoaderCircle, "text-status-running"],
                ["unread", chat.unread, MessageCircle, "text-primary"],
              ] as const
            ).map(([kind, actors, Icon, color]) => {
              if (!actors.length) return null;
              const label = t(`digitalHumans.chat.${kind}`);
              const focused =
                typeof page === "object" &&
                !page.from &&
                actors.length === 1 &&
                actors[0]!.sessionId === page.sessionId;
              const title = `${label} · ${actors.map((m) => m.label).join("、")}`;
              return (
                <button
                  key={kind}
                  type="button"
                  data-team-count={kind}
                  title={title}
                  aria-label={title}
                  aria-expanded={filter === kind || focused}
                  onClick={() => {
                    if (page === kind || focused) chat.close();
                    else if (actors.length === 1 && filter !== kind)
                      chat.show({ sessionId: actors[0]!.sessionId });
                    else chat.show(kind);
                  }}
                  className={cn(
                    control,
                    "gap-1 px-1.5 tabular-nums",
                    color,
                    (filter === kind || focused) && "bg-muted",
                  )}
                >
                  <Icon
                    size={13}
                    aria-hidden
                    className={kind === "running" ? "motion-safe:animate-spin" : ""}
                  />
                  {actors.length}
                  <span className="hidden @min-[860px]/team:inline">{label}</span>
                </button>
              );
            })}
          </div>
          {chat.toggleActivity && (
            <button
              type="button"
              className={cn(control, !chat.activityHidden && "bg-primary/10 text-primary")}
              data-team-activity=""
              aria-expanded={!chat.activityHidden}
              onClick={chat.toggleActivity}
            >
              <ListOrdered size={15} aria-hidden />
              {t(
                chat.activityHidden
                  ? "digitalHumans.chat.activity"
                  : "digitalHumans.chat.hideActivity",
              )}
              {progress && (
                <span className="tabular-nums">
                  {progress.reports}/{progress.total}
                </span>
              )}
            </button>
          )}
          {!chat.toggleActivity && (steps || reports) && (
            <button
              type="button"
              data-team-progress={progress && `${progress.reports}/${progress.total}`}
              aria-expanded={page === (steps ? "workflow" : "members")}
              title={[steps, reports].filter(Boolean).join(" · ")}
              aria-label={[steps, reports].filter(Boolean).join(" · ")}
              className={cn(
                control,
                "tabular-nums",
                page === "workflow" && "bg-primary/10 text-primary",
                (!!progress?.cancelled || progress?.phase === "blocked") && "text-status-warn",
                !!progress?.failed && "text-destructive",
              )}
              onClick={() => {
                const key = steps ? "workflow" : "members";
                if (page === key) chat.close();
                else chat.show(key);
              }}
            >
              <ListOrdered size={15} aria-hidden />
              <span className="hidden @min-[455px]/team:inline">{reports ?? steps}</span>
            </button>
          )}
          <button
            type="button"
            title={count}
            aria-label={count}
            aria-expanded={open}
            data-team-members=""
            onClick={() => (open ? chat.close() : chat.show("members"))}
            className={cn(control, "text-foreground", open && "bg-primary/10 text-primary")}
          >
            <div className="isolate mr-0.5 hidden -space-x-1.5 @min-[530px]/team:flex">
              {seats.slice(0, 3).map((actor) => (
                <div
                  key={actor.profileName}
                  className="rounded-full bg-background ring-2 ring-background"
                >
                  <TeamAvatar
                    id={actor.profileName}
                    label={actor.label}
                    compact
                    className="h-6 w-6 rounded-full text-[11px] shadow-none"
                  />
                </div>
              ))}
            </div>
            <span className="hidden @min-[355px]/team:inline">{count}</span>
            <PanelRight size={14} aria-hidden />
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={() => chat.select(lead.sessionId)}
            title={team.name}
            className={cn(control, "text-primary")}
          >
            <ArrowLeft size={14} aria-hidden />
            {t("digitalHumans.chat.back")}
            {ordinal && <span className="tabular-nums">#{ordinal}</span>}
          </button>
          <span className="mx-1 h-4 shrink-0 border-l" />
          <TeamAvatar
            id={active.profileName}
            label={active.label}
            className="h-6 w-6 rounded-lg text-[10px] shadow-none"
          />
          <strong
            aria-current="page"
            className="truncate text-[13px] font-semibold"
            title={active.label}
          >
            {active.label}
          </strong>
          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {t("digitalHumans.chat.privateLabel")}
          </span>
          <span className="ml-auto hidden truncate pl-2 text-xs text-muted-foreground @min-[675px]/team:block">
            {t("digitalHumans.chat.private")}
          </span>
        </>
      )}
    </nav>
  );
}
