import React from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  AtSign,
  ChevronRight,
  Crown,
  ListOrdered,
  UsersRound,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { DeliveryLabel, MemberActivity, TeamProgressSummary, TeamSteps } from "./TeamMemberDetails";
import { sessionRowModel } from "../app/sessionModelRoute";
import { useT } from "../i18n";
import { activeFilter, type TeamChat, type TeamPanelPage } from "./teamChat";
import type { TeamParticipant } from "./teamPresentation";
import { TeamAvatar } from "./TeamAvatar";
import { TeamMemberPreview } from "./TeamMemberPreview";

function MemberRow({ member, chat }: { member: TeamParticipant; chat: TeamChat }) {
  const { t } = useT();
  const { label, lead, sessionId, profileName, row } = member;
  const modelKey = sessionRowModel(row.directory);
  const model = chat.models?.find((option) => option.key === modelKey)?.label ?? modelKey;
  const mention = t("digitalHumans.chat.mention", { name: label });
  const view = t("digitalHumans.chat.preview", { name: label });
  const open = t("digitalHumans.chat.open", { name: label });
  return (
    <li
      data-team-member={sessionId}
      className="flex min-w-0 items-center gap-0.5 rounded-xl p-1 hover:bg-muted/60"
    >
      <button
        type="button"
        title={lead ? t("digitalHumans.chat.back") : view}
        aria-label={lead ? t("digitalHumans.chat.back") : view}
        onClick={() =>
          lead ? chat.close() : chat.show({ sessionId, from: activeFilter(chat.page) })
        }
        className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-1.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring"
      >
        <TeamAvatar id={profileName} label={label} className="size-9 rounded-xl shadow-none" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <strong title={label} className="truncate text-[13px] font-medium">
              {label}
            </strong>
            {lead && (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-primary">
                <Crown size={12} aria-hidden />
                {t("digitalHumans.chat.coordinator")}
              </span>
            )}
          </div>
          <div className="mt-0.5 flex min-w-0 items-center gap-2">
            <MemberActivity member={member} />
            <DeliveryLabel chat={chat} member={member} />
            {model && (
              <span className="truncate text-[11px] text-muted-foreground" title={model}>
                {model}
              </span>
            )}
          </div>
        </div>
        {!lead && <ChevronRight aria-hidden size={13} className="shrink-0 text-muted-foreground" />}
      </button>
      {!lead &&
        chat.canMention &&
        chat.recipients.some((actor) => actor.profileName === profileName) && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 text-muted-foreground"
            aria-label={mention}
            title={mention}
            onClick={() => chat.mention(sessionId)}
          >
            <AtSign aria-hidden />
          </Button>
        )}
      {!lead && !chat.toggleActivity && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 text-muted-foreground"
          aria-label={open}
          title={open}
          onClick={() => chat.select(sessionId)}
        >
          <ArrowUpRight aria-hidden />
        </Button>
      )}
    </li>
  );
}

export function TeamPanel({ chat, page }: { chat: TeamChat; page: TeamPanelPage }) {
  const { t } = useT();
  const { lead, members, team } = chat;
  const actor = typeof page === "object" && members.find((m) => m.sessionId === page.sessionId);
  const title = t("digitalHumans.chat.roster", { count: members.length + 1 + chat.dormant.length });
  const filter = activeFilter(page);
  const back = typeof page === "object" ? page.from : undefined;
  const shown = filter ? chat[filter] : [lead, ...members];
  return (
    <div
      data-team-panel={actor ? "preview" : page === "workflow" ? "workflow" : "members"}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border/60 p-2">
        {actor ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-team-panel-back=""
            onClick={() => chat.show(back ?? "members")}
          >
            <ArrowLeft aria-hidden />
            {back === "workflow"
              ? t("digitalHumans.workflow.title")
              : filter
                ? t(`digitalHumans.chat.${filter}`)
                : t("digitalHumans.chat.all")}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              aria-pressed={page !== "workflow"}
              size="sm"
              variant="ghost"
              className="aria-pressed:bg-muted"
              onClick={() => chat.show("members")}
            >
              <UsersRound aria-hidden />
              {title}
            </Button>
            {team.steps && (
              <Button
                type="button"
                aria-pressed={page === "workflow"}
                size="sm"
                variant="ghost"
                className="aria-pressed:bg-muted"
                onClick={() => chat.show("workflow")}
              >
                <ListOrdered aria-hidden />
                {t("digitalHumans.workflow.title")}
              </Button>
            )}
          </>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="ml-auto size-8"
          aria-label={t("digitalHumans.chat.close")}
          onClick={chat.close}
        >
          <X aria-hidden />
        </Button>
      </div>
      {actor ? (
        <TeamMemberPreview actor={actor} chat={chat} />
      ) : page === "workflow" ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">
          <TeamProgressSummary chat={chat} />
          <p className="mb-5 text-xs leading-5 text-muted-foreground">
            {t("digitalHumans.chat.plan", { name: lead.label })}
          </p>
          <TeamSteps chat={chat} />
        </div>
      ) : (
        <div key={filter} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          {filter ? (
            <div
              data-team-filter={filter}
              className="mb-1 flex items-center justify-between rounded-lg bg-muted/60 py-1 pl-3 pr-1 text-xs"
            >
              <span role="status" className="flex items-center gap-1.5 font-medium">
                {t(`digitalHumans.chat.${filter}`)}
                <span className="tabular-nums text-muted-foreground">{shown.length}</span>
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={() => chat.show("members")}>
                {t("digitalHumans.chat.all")}
                <X aria-hidden />
              </Button>
            </div>
          ) : (
            <TeamProgressSummary chat={chat} />
          )}
          {!shown.length && (
            <p className="px-2 py-5 text-center text-xs text-muted-foreground">
              {t("digitalHumans.chat.filterEmpty")}
            </p>
          )}
          <ul>
            {shown.map((member) => (
              <MemberRow key={member.sessionId} member={member} chat={chat} />
            ))}
            {!filter &&
              chat.dormant.map(({ profileName, label }) => (
                <li
                  key={profileName}
                  data-team-pending={profileName}
                  className="flex min-w-0 items-center gap-2 rounded-xl px-3 py-2"
                >
                  <TeamAvatar id={profileName} label={label} className="size-8 rounded-lg" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium">{label}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {t("digitalHumans.chat.draft")}
                    </div>
                  </div>
                  {chat.canMention && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 text-muted-foreground"
                      aria-label={t("digitalHumans.chat.mention", { name: label })}
                      onClick={() => chat.insert({ mention: label })}
                    >
                      <AtSign aria-hidden />
                    </Button>
                  )}
                </li>
              ))}
          </ul>
          {!!shown.length && (
            <p className="m-2 border-t border-border/60 pt-3 text-xs leading-5 text-muted-foreground">
              {t(
                team.restored
                  ? team.usingProfileIds
                    ? "digitalHumans.chat.registeredNames"
                    : "digitalHumans.chat.restored"
                  : chat.canMention
                    ? "digitalHumans.chat.explain"
                    : "digitalHumans.chat.browse",
              )}
            </p>
          )}
          {team.unavailable && (
            <p className="mx-2 text-xs text-status-warn">
              {t("digitalHumans.chat.partial", { count: team.unavailable })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
