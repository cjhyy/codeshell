import React, { useState } from "react";
import { Check, Crown, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useT } from "../i18n";
import {
  DIGITAL_HUMAN_TEAM_MEMBER_MAX,
  DIGITAL_HUMAN_TEAM_MEMBER_MIN,
} from "../../shared/digital-human-team";
import { TeamAvatar } from "./TeamAvatar";

type Option = {
  id: string;
  label: string;
  missing: boolean;
  disabled?: boolean;
  description?: string;
};

export function TeamRosterPicker({
  options,
  members,
  lead,
  toggle,
}: {
  options: Option[];
  members: Set<string>;
  lead: string;
  toggle: (id: string) => void;
}) {
  const { t } = useT();
  const [query, setQuery] = useState("");
  const showSearch = options.length > 6;
  const needle = showSearch ? query.trim().toLocaleLowerCase() : "";
  const filtered = options.filter(
    (m) =>
      m.missing ||
      [m.label, m.id, m.description].some((value) => value?.toLocaleLowerCase().includes(needle)),
  );
  const full = members.size >= DIGITAL_HUMAN_TEAM_MEMBER_MAX;
  const roster = [...members];
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="flex w-full flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-sm font-medium">{t("digitalHumans.team.members")}</span>
        <span className="text-xs tabular-nums text-muted-foreground">
          {t("digitalHumans.team.memberCount", {
            count: members.size,
            min: DIGITAL_HUMAN_TEAM_MEMBER_MIN,
            max: DIGITAL_HUMAN_TEAM_MEMBER_MAX,
          })}
        </span>
      </legend>
      {showSearch && (
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
            size={14}
            aria-hidden
          />
          <Input
            type="search"
            className="h-8 pl-8 text-xs"
            value={query}
            placeholder={t("digitalHumans.team.find")}
            aria-label={t("digitalHumans.team.find")}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
            }}
          />
        </div>
      )}
      <div className="grid max-h-60 gap-1.5 overflow-y-auto px-0.5 py-0.5">
        {!filtered.length && (
          <p role="status" className="py-2 text-xs text-muted-foreground">
            {t("digitalHumans.team.none")}
          </p>
        )}
        {filtered.map((profile) => {
          const selected = members.has(profile.id);
          const coordinator = lead === profile.id;
          return (
            <Button
              key={profile.id}
              type="button"
              variant="outline"
              className={cn(
                "h-auto min-w-0 justify-start rounded-xl p-2 text-left",
                selected && "border-primary/35 bg-primary/5",
                profile.missing && "border-destructive/50 bg-destructive/5",
              )}
              data-team-option={profile.id}
              title={profile.description || profile.id}
              aria-pressed={selected}
              aria-label={t("digitalHumans.team.memberToggle", {
                name: profile.label,
                state: selected
                  ? t("digitalHumans.team.memberSelected")
                  : t("digitalHumans.team.memberNotSelected"),
              })}
              disabled={(full || profile.disabled) && !selected}
              onClick={() => toggle(profile.id)}
            >
              <TeamAvatar
                id={profile.id}
                label={profile.label}
                roster={roster}
                lead={lead}
                className="size-8 rounded-lg text-[11px] shadow-none"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium">{profile.label}</span>
                <span
                  className={cn(
                    "block truncate text-[11px] font-normal text-muted-foreground",
                    profile.missing && "text-destructive",
                  )}
                >
                  {profile.missing
                    ? t("digitalHumans.team.memberMissing")
                    : profile.description || profile.id}
                </span>
              </span>
              {coordinator && (
                <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-primary">
                  <Crown className="size-3" aria-hidden />
                  {t("digitalHumans.team.leadLabel")}
                </span>
              )}
              <span
                aria-hidden
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded border border-border",
                  selected && "border-primary bg-primary text-primary-foreground",
                )}
              >
                {selected && <Check className="size-3" />}
              </span>
            </Button>
          );
        })}
      </div>
      {full && (
        <p className="text-xs text-status-warn">
          {t("digitalHumans.team.memberLimit", { max: DIGITAL_HUMAN_TEAM_MEMBER_MAX })}
        </p>
      )}
    </fieldset>
  );
}
