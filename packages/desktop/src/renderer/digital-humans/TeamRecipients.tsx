import React from "react";
import { AtSign, X } from "lucide-react";
import { useT } from "../i18n";
import { cn } from "@/lib/utils";
import { TeamAvatar } from "./TeamAvatar";
import { BotChatContext } from "./botChatContext";
import type { TeamChat } from "./teamChat";
import { removeTeamMention, teamMentions, teamMentionToken } from "./teamMentions";

export function TeamRecipients({
  chat,
  draft,
  busy,
  onChange,
}: {
  chat: TeamChat;
  draft: string;
  busy: boolean;
  onChange(text: string): void;
}) {
  const { t } = useT();
  const bot = React.useContext(BotChatContext);
  const roster = chat.lead.row.teamView ?? chat.team;
  const selection = teamMentions(roster, draft);
  if (!selection) return null;
  const { members, ambiguous, mentions } = selection;
  const missing = members.some((m) => !chat.members.some((row) => row.sessionId === m.sessionId));
  const warning = ambiguous || missing;
  // Bot shows the names inline and a count on the picker. Never hide a
  // routing warning or a notice about already running assignments.
  if (bot && !warning && !busy) return null;
  return (
    <div data-team-recipients="" className="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
      <span
        role="status"
        className={cn(
          "inline-flex min-w-0 items-center gap-1 text-muted-foreground",
          warning && "text-status-warn",
        )}
      >
        <AtSign className="shrink-0" size={13} aria-hidden />
        {t(
          ambiguous
            ? "digitalHumans.chat.ambiguous"
            : missing
              ? "digitalHumans.chat.unavailableRecipient"
              : busy
                ? "digitalHumans.chat.mentionedBusy"
                : "digitalHumans.chat.recipients",
        )}
      </span>
      {members.map((member) => {
        const name = teamMentionToken(roster, member);
        const title = t("digitalHumans.chat.removeRecipient", { name });
        return (
          <button
            key={member.sessionId}
            type="button"
            data-team-recipient={member.sessionId}
            aria-label={title}
            title={title}
            onClick={() => onChange(removeTeamMention(draft, mentions, member.sessionId))}
            className="inline-flex min-w-0 max-w-[13rem] items-center gap-1 rounded-full bg-primary/[0.07] py-0.5 pl-0.5 pr-2 text-primary hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <TeamAvatar
              id={member.profileName}
              label={member.label}
              compact
              className="size-5 rounded-full text-[10px] shadow-none"
            />
            <span className="truncate">{name}</span>
            <X size={12} className="shrink-0" aria-hidden />
          </button>
        );
      })}
    </div>
  );
}
