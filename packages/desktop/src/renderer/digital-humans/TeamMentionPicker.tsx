import React, { useEffect, useRef, useState } from "react";
import { AtSign, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useT } from "../i18n";
import { TeamAvatar } from "./TeamAvatar";
import { BotChatContext } from "./botChatContext";
import { MemberActivity } from "./TeamMemberDetails";
import type { TeamChat } from "./teamChat";
import { editTeamMentions, teamMentions } from "./teamMentions";

/** Changes stay in the popover until the user commits them to this draft.
 * Membership changes invalidate a pending selection, activity updates do not. */
export function TeamMentionPicker({
  chat,
  draft,
  onChange,
}: {
  chat: TeamChat;
  draft: string;
  onChange(next: string): void;
}) {
  const { t } = useT();
  const [edit, setEdit] = useState<{ draft: string; picked: Set<string> }>();
  const applied = useRef(false);
  useEffect(() => {
    if (edit && edit.draft !== draft) setEdit(undefined);
  }, [draft, edit]);
  const roster = chat.mentionTeam;
  const bot = React.useContext(BotChatContext);
  const selection = bot ? teamMentions(roster, draft) : undefined;
  const count =
    selection &&
    !selection.ambiguous &&
    selection.members.every((m) =>
      chat.recipients.some((person) => person.sessionId === m.sessionId),
    )
      ? selection.members.length
      : 0;
  const label = t("digitalHumans.chat.chooseRecipients");
  const triggerLabel = count
    ? label + " · " + t("digitalHumans.chat.selectedCount", { count })
    : label;
  return (
    <Popover
      open={!!edit && draft === edit.draft}
      onOpenChange={(open) => {
        if (!open) return setEdit(undefined);
        applied.current = false;
        const current = selection ?? teamMentions(roster, draft);
        const picked = new Set(current?.members.map((m) => m.sessionId));
        setEdit({
          draft,
          picked: new Set(
            chat.recipients.filter((m) => picked.has(m.sessionId)).map((m) => m.sessionId),
          ),
        });
      }}
    >
      <PopoverTrigger asChild>
        <Button
          data-team-choose=""
          type="button"
          variant="ghost"
          size="icon"
          className={cn(
            "size-8 shrink-0 text-muted-foreground data-[state=open]:bg-accent data-[state=open]:text-primary",
            bot ? "relative" : "@max-[395px]/composer-controls:hidden",
            count > 0 && "text-primary",
          )}
          aria-label={triggerLabel}
          title={triggerLabel}
        >
          <AtSign aria-hidden />
          {count > 0 && (
            <span
              aria-hidden
              data-bot-mentions={count}
              className="absolute -top-0.5 right-0 grid size-[15px] place-items-center rounded-full bg-primary text-[10px] font-semibold text-primary-foreground ring-2 ring-card"
            >
              {count}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      {edit && (
        <PopoverContent
          side="top"
          align="start"
          sideOffset={8}
          aria-label={label}
          data-team-chooser=""
          className="flex w-80 flex-col overflow-hidden rounded-xl shadow-lg"
          onCloseAutoFocus={(event) => {
            if (applied.current) event.preventDefault();
          }}
        >
          <div className="px-3.5 pb-2 pt-3">
            <div className="flex items-center justify-between text-[13px] font-semibold">
              {label}
              <span
                role="status"
                className="text-xs font-normal tabular-nums text-muted-foreground"
              >
                {t("digitalHumans.chat.selectedCount", { count: edit.picked.size })}
              </span>
            </div>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              {t("digitalHumans.chat.pickHint")}
            </p>
          </div>
          <div className="min-h-0 overflow-y-auto px-1.5 pb-1.5">
            {chat.recipients.map((member) => {
              const actor = chat.members.find((m) => m.profileName === member.profileName);
              const id = member.sessionId;
              const selected = edit.picked.has(id);
              return (
                <button
                  type="button"
                  key={id}
                  title={member.label}
                  aria-pressed={selected}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-[13px] hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    selected && "bg-primary/5 text-primary",
                  )}
                  onClick={() => {
                    const picked = new Set(edit.picked);
                    if (selected) picked.delete(id);
                    else picked.add(id);
                    setEdit({ draft, picked });
                  }}
                >
                  <TeamAvatar
                    id={member.profileName}
                    label={member.label}
                    className="size-7 rounded-lg text-[11px]"
                  />
                  <span className="min-w-0 flex-1 truncate font-medium">{member.label}</span>
                  {actor ? (
                    <MemberActivity member={actor} />
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {t("digitalHumans.chat.draft")}
                    </span>
                  )}
                  <span
                    className={cn(
                      "flex size-4 items-center justify-center rounded border border-input",
                      selected && "border-primary bg-primary text-primary-foreground",
                    )}
                  >
                    {selected && <Check aria-hidden size={13} />}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="flex justify-between border-t p-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!edit.picked.size}
              onClick={() => setEdit({ draft, picked: new Set() })}
            >
              {t("digitalHumans.chat.clearPicks")}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                applied.current = true;
                setEdit(undefined);
                onChange(editTeamMentions(roster, draft, chat.recipients, edit.picked));
              }}
            >
              {t("digitalHumans.chat.applyPicks")}
            </Button>
          </div>
        </PopoverContent>
      )}
    </Popover>
  );
}
