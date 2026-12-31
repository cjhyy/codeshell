import React, { useState } from "react";
import { AtSign, ChevronDown, UsersRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "../i18n";
import type { SessionStatus } from "../sessionStatus";
import type { SessionSummary, TeamView } from "../../shared/workbench-session";

/** The lead transcript doubles as the team conversation. Selecting a teammate
 * opens the same Session shown in the sidebar, including its own composer. */
export function TeamSessionBar({
  team,
  activeId,
  sessions,
  statusFor,
  onSelect,
  onMention,
}: {
  team: TeamView;
  activeId: string;
  sessions: SessionSummary[];
  statusFor(id: string): SessionStatus | undefined;
  onSelect(id: string): void;
  onMention(name: string): void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const group = team.leadSessionId === activeId;
  const lead = team.roster.find((m) => m.sessionId === team.leadSessionId);
  const members = team.roster.filter((m) => m !== lead);
  if (!lead) return null;
  return (
    <nav
      data-team-sessions=""
      aria-label={team.name}
      className="shrink-0 border-b border-border/70 bg-background px-3 py-2"
    >
      <div className="flex items-start gap-2">
        <div className="flex max-h-20 min-w-0 flex-1 flex-wrap gap-1.5 overflow-y-auto">
          {[lead, ...members].map(({ sessionId, label }) => {
            const row = sessions.find((s) => s.id === sessionId && !s.archived);
            const status = statusFor(sessionId);
            const state = !row
              ? "missing"
              : status === "asking" || row.runStatus === "waiting"
                ? "waiting"
                : status === "running" || row.runStatus === "running"
                  ? "running"
                  : row.runStatus === "failed"
                    ? "failed"
                    : status === "unread"
                      ? "unread"
                      : row.pendingFirstRun
                        ? "draft"
                        : row.runStatus === "idle"
                          ? "idle"
                          : "unknown";
            const isLead = sessionId === team.leadSessionId;
            const active = activeId === sessionId;
            const caption = isLead ? t("digitalHumans.chat.group") : label;
            return (
              <div
                key={sessionId}
                className={cn(
                  "flex shrink-0 items-center rounded-lg border text-xs",
                  active ? "border-primary/20 bg-primary/10 text-primary" : "border-border/70",
                )}
              >
                <button
                  type="button"
                  disabled={!row}
                  aria-current={active ? "page" : undefined}
                  onClick={() => onSelect(sessionId)}
                  title={isLead ? team.name : label}
                  className="flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 hover:bg-muted disabled:opacity-50"
                >
                  {isLead && <UsersRound size={14} aria-hidden="true" />}
                  <span className="max-w-36 truncate font-medium">{caption}</span>
                  <span
                    className={cn(
                      "text-[11px] text-muted-foreground",
                      state === "running" && "text-primary motion-safe:animate-pulse",
                      (state === "failed" || state === "waiting") && "text-destructive",
                    )}
                  >
                    {t(`digitalHumans.chat.${state}`)}
                  </span>
                </button>
                {!isLead && group && !team.steps && row && (
                  <button
                    type="button"
                    className="mr-1 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-primary"
                    aria-label={t("digitalHumans.chat.mention", { name: label })}
                    title={t("digitalHumans.chat.mention", { name: label })}
                    onClick={() => onMention(label)}
                  >
                    <AtSign size={13} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted"
        >
          {team.steps
            ? t("digitalHumans.workflow.count", { count: team.steps.length })
            : t("digitalHumans.chat.flexible")}
          <ChevronDown size={13} className={open ? "rotate-180" : ""} aria-hidden="true" />
        </button>
      </div>
      <p className="mt-1.5 break-words px-1 text-xs text-muted-foreground">
        {group
          ? t(team.steps ? "digitalHumans.chat.lead" : "digitalHumans.chat.hint", {
              name: lead.label,
            })
          : t("digitalHumans.chat.private")}
      </p>
      {open && (
        <div className="mt-2 max-h-[25vh] space-y-2 overflow-y-auto rounded-lg bg-muted/50 p-3 text-xs leading-5">
          <p className="break-words font-medium">
            {team.name} · {t("digitalHumans.detail.leadRole")} · {lead.label}
          </p>
          {team.steps?.map((step, index) => (
            <div key={index} className="flex gap-2">
              <span className="shrink-0 font-semibold tabular-nums text-primary">{index + 1}</span>
              <div className="min-w-0 break-words">
                <span className="font-medium">
                  {step.members
                    .map((name) => members.find((m) => m.profileName === name)?.label ?? name)
                    .join(" + ")}
                </span>
                <p className="whitespace-pre-wrap text-muted-foreground">{step.task}</p>
              </div>
            </div>
          ))}
          {!team.steps && <p>{t("digitalHumans.chat.explain")}</p>}
          <p className="text-muted-foreground">{t("digitalHumans.workflow.start")}</p>
        </div>
      )}
    </nav>
  );
}
