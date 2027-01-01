import React from "react";
import { ArrowUpRight, AtSign, ChevronRight, Crown, MessageCircle, Split } from "lucide-react";
import { useT } from "../i18n";
import { TeamAvatar } from "./TeamAvatar";
import { useTeamChat } from "./teamChat";

/** An unsent team draft. Even the starter actions only edit the current input. */
export function TeamWelcome() {
  const { t } = useT();
  const chat = useTeamChat();
  if (!chat) return null;
  const { active, lead, team, members } = chat;
  if (!active.lead)
    return (
      <section
        data-team-welcome="private"
        className="mb-3 flex w-full max-w-2xl flex-col items-center gap-3 px-3 text-center"
      >
        <TeamAvatar
          id={active.profileName}
          label={active.label}
          className="size-14 rounded-2xl text-base"
        />
        <h2 className="max-w-full break-words text-xl font-semibold">{active.label}</h2>
        <p className="max-w-sm text-[13px] leading-5 text-muted-foreground">
          {t("digitalHumans.chat.private")}
        </p>
      </section>
    );
  const steps = team.steps;
  return (
    <section data-team-welcome="group" className="@container/welcome w-full min-w-0 max-w-2xl px-3">
      <div className="flex flex-col items-center gap-2 text-center">
        <div className="mb-2 flex max-w-full items-center justify-center -space-x-1.5">
          {[lead, ...members.slice(0, 4)].map((m) => (
            <div
              key={m.sessionId}
              className="relative rounded-2xl bg-background ring-[3px] ring-background"
            >
              <TeamAvatar
                id={m.profileName}
                label={m.label}
                className="size-11 rounded-2xl text-sm shadow-none"
              />
              {m.lead && (
                <span className="absolute -left-1 -top-1.5 rounded-full bg-primary p-1 text-primary-foreground ring-2 ring-background">
                  <Crown aria-hidden size={11} />
                </span>
              )}
            </div>
          ))}
          {members.length > 4 && (
            <span className="relative rounded-xl bg-muted p-2 text-xs text-muted-foreground ring-2 ring-background">
              +{members.length - 4}
            </span>
          )}
        </div>
        <h2
          title={team.name}
          className="line-clamp-2 max-w-full text-[22px] font-semibold leading-7 tracking-tight [overflow-wrap:anywhere]"
        >
          {team.name}
        </h2>
        <p className="max-w-lg text-[13px] leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          {t(
            team.leadOnly
              ? "digitalHumans.chat.leadChat"
              : team.restored
                ? "digitalHumans.chat.restored"
                : chat.dispatchUnavailable
                  ? "digitalHumans.chat.leadOnly"
                  : steps
                    ? "digitalHumans.chat.lead"
                    : "digitalHumans.chat.hint",
            { name: lead.label },
          )}
        </p>
      </div>
      {steps ? (
        <button
          type="button"
          className="mt-5 flex w-full min-w-0 items-center gap-3 rounded-2xl border border-border/80 bg-muted/25 px-4 py-3 text-left hover:border-primary/40 hover:bg-muted/60"
          onClick={() => chat.show("workflow")}
        >
          <div className="min-w-0 flex-1 space-y-2">
            {steps.slice(0, 3).map((step, index) => (
              <div key={index} className="flex min-w-0 items-center gap-2.5">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-primary/10 text-[11px] font-semibold text-primary">
                  {index + 1}
                </span>
                <span className="max-w-[42%] truncate text-xs font-medium">
                  {step.members
                    .map(
                      (id) =>
                        members.find((m) => m.profileName === id)?.label ??
                        t("digitalHumans.chat.missing"),
                    )
                    .join(" · ")}
                </span>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                  {step.task}
                </span>
              </div>
            ))}
            {steps.length > 3 && (
              <p className="pl-8 text-xs text-muted-foreground">
                {t("digitalHumans.chat.showAll", { count: steps.length })}
              </p>
            )}
          </div>
          <ChevronRight aria-hidden size={15} className="shrink-0 text-muted-foreground" />
        </button>
      ) : (
        chat.canMention &&
        members.length > 0 && (
          <>
            <div className="mt-4 flex min-w-0 flex-wrap justify-center gap-1.5">
              {members.map((actor) => (
                <button
                  type="button"
                  key={actor.sessionId}
                  aria-label={t("digitalHumans.chat.mention", { name: actor.label })}
                  title={t("digitalHumans.chat.mention", { name: actor.label })}
                  onClick={() => chat.mention(actor.sessionId)}
                  className="inline-flex max-w-[13rem] min-w-0 items-center gap-1 rounded-full border border-border/80 px-2.5 py-1.5 text-xs hover:border-primary/30 hover:bg-primary/5 hover:text-primary"
                >
                  <AtSign aria-hidden size={12} className="shrink-0 text-primary" />
                  <span className="truncate">{actor.label}</span>
                </button>
              ))}
            </div>
            <div className="mt-5 hidden gap-2 @min-[420px]/welcome:flex">
              {(["discuss", "divide"] as const).map((mode) => {
                const Icon = mode === "discuss" ? MessageCircle : Split;
                const prompt = t(`digitalHumans.chat.${mode}Prompt`);
                return (
                  <button
                    key={mode}
                    type="button"
                    title={prompt}
                    data-team-starter={mode}
                    onClick={() => chat.insert({ prompt })}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded-xl bg-muted/60 px-3 py-2.5 text-xs font-medium hover:bg-muted hover:text-primary"
                  >
                    <Icon size={14} aria-hidden className="shrink-0 text-primary" />
                    <span className="truncate">{t(`digitalHumans.chat.${mode}`)}</span>
                    <ArrowUpRight
                      size={13}
                      aria-hidden
                      className="ml-auto shrink-0 text-muted-foreground"
                    />
                  </button>
                );
              })}
            </div>
          </>
        )
      )}
    </section>
  );
}
