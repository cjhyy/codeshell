import React, { useEffect, useState } from "react";
import { MoreHorizontal, UserRound, UserRoundX } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { Button } from "../components/ui/button";
import { useT } from "../i18n";
import { IconButton } from "../ui/IconButton";
import type { SessionProfileChoice } from "../sessionProfileChoice";

export interface SessionDigitalHumanProfile {
  name: string;
  label: string;
  description?: string;
}

interface Props {
  sessionId?: string | null;
  profile?: string | null;
  profiles: ReadonlyArray<SessionDigitalHumanProfile>;
  disabled?: boolean;
  /** Legacy name-only callback: a name binds, "" follows the project default. */
  onProfileChange?: (name: string) => void;
  /**
   * Three-state Session choice. When present it wins over `profile` for the
   * badge, and the menu offers "no digital human" as its own outcome.
   */
  choice?: SessionProfileChoice;
  onChoiceChange?: (choice: SessionProfileChoice) => void;
}

/** The library is an action source; only a Session binding earns an identity badge. */
export function SessionDigitalHumanControl({
  sessionId,
  profile: profileProp,
  profiles,
  disabled = false,
  onProfileChange: legacyProfileChange,
  choice,
  onChoiceChange,
}: Props) {
  const { t } = useT();
  const [openForSession, setOpenForSession] = useState<string | null>(null);
  const kind = choice?.kind ?? (profileProp ? "profile" : "inherit");
  const profile = choice ? (choice.kind === "profile" ? choice.name : null) : profileProp;
  const none = kind === "none";
  useEffect(() => setOpenForSession(null), [sessionId, profile, kind]);
  const current = profiles.find((candidate) => candidate.name === profile);
  const label = current?.label ?? profile;
  const onProfileChange =
    onChoiceChange || legacyProfileChange
      ? (name: string) => {
          if (!onChoiceChange) return legacyProfileChange?.(name);
          onChoiceChange(name ? { kind: "profile", name } : { kind: "inherit" });
        }
      : undefined;

  if (!sessionId) return null;
  if (!profile && !none && (!onProfileChange || profiles.length === 0)) return null;

  return (
    <DropdownMenu
      open={openForSession === sessionId}
      onOpenChange={(open) => setOpenForSession(open ? sessionId : null)}
    >
      <DropdownMenuTrigger asChild>
        {profile ? (
          <button
            type="button"
            data-session-profile="true"
            aria-label={t("digitalHumans.sessionBinding.view", { name: label ?? profile })}
            className="flex min-w-0 max-w-[min(10rem,100%)] items-center gap-1 rounded-full border border-primary/15 bg-primary/5 px-2 py-1 text-[11px] text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <UserRound size={11} className="shrink-0" aria-hidden="true" />
            <span className="truncate">{label}</span>
          </button>
        ) : none ? (
          <Button
            type="button"
            variant="ghost"
            data-session-profile-none="true"
            aria-label={t("digitalHumans.sessionBinding.noneBadge")}
            className="flex h-auto min-w-0 max-w-[min(10rem,100%)] items-center gap-1 rounded-full border border-border bg-muted px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <UserRoundX size={11} className="shrink-0" aria-hidden="true" />
            <span className="truncate">{t("digitalHumans.sessionBinding.noneBadge")}</span>
          </Button>
        ) : (
          <IconButton
            label={t("digitalHumans.sessionBinding.actions")}
            data-session-actions="true"
            disabled={disabled}
          >
            <MoreHorizontal size={14} />
          </IconButton>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={profile || none ? "start" : "end"}
        className="w-64"
        aria-label={t("digitalHumans.sessionBinding.actions")}
      >
        {profile && (
          <>
            <DropdownMenuLabel>{t("digitalHumans.sessionBinding.current")}</DropdownMenuLabel>
            <div className="space-y-1 px-2 pb-2">
              <p className="text-sm font-medium text-foreground">{label}</p>
              <p className="text-xs text-muted-foreground">
                {current?.description ||
                  (!current ? t("digitalHumans.sessionBinding.unavailable") : null)}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("digitalHumans.sessionBinding.changeHint")}
              </p>
            </div>
            <DropdownMenuSeparator />
          </>
        )}
        {onProfileChange && profiles.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={disabled}>
              <UserRound size={14} aria-hidden="true" />
              {t(
                profile
                  ? "digitalHumans.sessionBinding.change"
                  : "digitalHumans.sessionBinding.use",
              )}
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent aria-label={t("digitalHumans.sessionBinding.pick")}>
                <DropdownMenuRadioGroup
                  value={profile ?? ""}
                  onValueChange={(name) => {
                    if (!disabled && name !== profile) onProfileChange(name);
                  }}
                >
                  {profiles.map((candidate) => (
                    <DropdownMenuRadioItem
                      key={candidate.name}
                      value={candidate.name}
                      disabled={disabled}
                    >
                      {candidate.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
        )}
        {(profile || none) && onProfileChange && (
          <DropdownMenuItem
            disabled={disabled}
            onSelect={() => {
              if (!disabled) onProfileChange("");
            }}
          >
            <div>
              <p>{t("digitalHumans.sessionBinding.followDefault")}</p>
              <p className="text-xs text-muted-foreground">
                {t("digitalHumans.sessionBinding.clearHint")}
              </p>
            </div>
          </DropdownMenuItem>
        )}
        {onChoiceChange && !none && (
          <DropdownMenuItem
            data-session-profile-choice="none"
            disabled={disabled}
            onSelect={() => {
              if (!disabled) onChoiceChange({ kind: "none" });
            }}
          >
            <div>
              <p>{t("digitalHumans.sessionBinding.none")}</p>
              <p className="text-xs text-muted-foreground">
                {t("digitalHumans.sessionBinding.noneHint")}
              </p>
            </div>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
