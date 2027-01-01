import React, { lazy, Suspense } from "react";
import {
  Check,
  ChevronRight,
  History,
  MessageCircle,
  PenSquare,
  SquareTerminal,
  UsersRound,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useT } from "../i18n";
import { TeamAvatar } from "./TeamAvatar";
import { ChatExcerpt } from "./ChatExcerpt";
import type { BotWorkspace } from "./useBotWorkspace";
import { chatTime } from "./botDirectory";
import { teamSidebarSignal } from "./teamSidebar";
import type { SessionStatus } from "../sessionStatus";

const QuickGroup = lazy(() =>
  import("./DigitalHumansView").then((m) => ({ default: m.TeamDialog })),
);

export function BotDialogs({
  bot,
  activeId,
  draftFor,
  statusFor,
}: {
  statusFor(id: string): SessionStatus | undefined;
  bot: BotWorkspace;
  activeId: string | null;
  draftFor: (id: string) => string | undefined;
}) {
  const { t, lang } = useT();
  const overlay = bot.overlay;
  if (!overlay) return null;
  const onOpenChange = (open: boolean) => {
    if (!open && !bot.busy) bot.show(undefined);
  };
  if (overlay.kind === "group")
    return (
      <Suspense fallback={null}>
        <QuickGroup
          open
          quick
          profiles={bot.profiles}
          busy={bot.busy}
          onOpenChange={onOpenChange}
          onSave={(team, leadOnly) => {
            if (team.lead)
              void bot.launch({
                kind: "team",
                leadOnly,
                id: team.id,
                label: team.name,
                members: team.members,
                mode: team.mode,
                team,
              });
          }}
        />
      </Suspense>
    );
  const contact = bot.directory.people.find((p) => p.id === overlay.id);
  if (!contact) return null;
  const p = contact.profile;
  const history = overlay.kind === "history";
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[27rem] gap-4 rounded-2xl p-5" data-bot-dialog={overlay.kind}>
        <div className="flex min-w-0 items-center gap-3 pr-6">
          <TeamAvatar
            tone={contact.tone}
            {...contact.portrait}
            id={contact.id}
            label={contact.label}
          />
          <div className="min-w-0">
            <DialogTitle className="truncate text-base">
              {history ? t("digitalHumans.bot.historyOf", { name: contact.label }) : contact.label}
            </DialogTitle>
            <DialogDescription className="mt-1 text-xs">
              {history ? t("digitalHumans.bot.historyHint") : "@" + contact.id}
            </DialogDescription>
          </div>
        </div>
        {history ? (
          <div className="min-w-0 max-h-[55dvh] overflow-y-auto overscroll-contain space-y-1">
            {contact.threads.map(({ row, group }, index) => {
              const draft = draftFor(row.id)?.trim();
              const signal = teamSidebarSignal([row], statusFor);
              return (
                <button
                  key={row.id}
                  type="button"
                  data-bot-thread={row.id}
                  aria-current={row.id === activeId ? "page" : undefined}
                  className="flex w-full min-w-0 items-center gap-3 rounded-xl px-3 py-3 text-left hover:bg-muted aria-[current=page]:bg-primary/10 aria-[current=page]:text-primary"
                  onClick={() => bot.select(row.id)}
                >
                  {group ? (
                    <UsersRound className="shrink-0" size={16} />
                  ) : (
                    <MessageCircle className="shrink-0" size={16} />
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">
                      {draft ? (
                        <>
                          <span className="text-destructive">
                            [{t("digitalHumans.bot.draft")}]{" "}
                          </span>
                          {draft}
                        </>
                      ) : (
                        <ChatExcerpt row={row} fallback={row.title} />
                      )}
                    </span>
                    <span className="mt-1 block truncate text-xs text-muted-foreground">
                      {group
                        ? t("digitalHumans.bot.inGroup", { name: group })
                        : t("digitalHumans.bot.personal")}{" "}
                      · {chatTime(row.updatedAt, lang, true)} · #{contact.threads.length - index}
                    </span>
                  </span>
                  {signal && (
                    <span className="cs-bot-state text-xs" data-state={signal.kind}>
                      {t(`digitalHumans.bot.${signal.kind}`)}
                    </span>
                  )}
                  {row.id === activeId ? (
                    <Check size={15} />
                  ) : (
                    <ChevronRight size={14} className="text-muted-foreground" />
                  )}
                </button>
              );
            })}
            {!contact.threads.length && (
              <p className="text-sm text-muted-foreground">{t("digitalHumans.bot.historyEmpty")}</p>
            )}
          </div>
        ) : (
          p && (
            <>
              {p.description && <p className="break-words text-sm leading-6">{p.description}</p>}
              <dl className="space-y-2.5 rounded-xl bg-muted/60 p-4 text-[13px]">
                {(
                  [
                    [
                      t("digitalHumans.bot.memory"),
                      t(p.portableMemory ? "digitalHumans.bot.yes" : "digitalHumans.bot.no"),
                    ],
                    [t("digitalHumans.bot.skills"), p.skills.join(", ")],
                    [t("digitalHumans.bot.plugins"), p.plugins.join(", ")],
                    ["MCP", p.mcp.join(", ")],
                  ] as const
                ).map(([key, value]) => (
                  <div key={key} className="flex justify-between gap-4">
                    <dt className="shrink-0 text-muted-foreground">{key}</dt>
                    <dd className="min-w-0 break-words text-right">{value || "—"}</dd>
                  </div>
                ))}
              </dl>
            </>
          )
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {!history && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => bot.show({ kind: "history", id: contact.id })}
            >
              <History size={14} />
              {t("digitalHumans.bot.history")}
            </Button>
          )}
          {p && (
            <Button size="sm" disabled={bot.busy} onClick={() => bot.start(contact)}>
              <PenSquare size={14} />
              {t("digitalHumans.bot.new")}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function BotDirectBar({ bot }: { bot: BotWorkspace }) {
  const { t } = useT();
  const contact = bot.directory.active;
  const title = contact?.current?.row.title;
  const hint = title && title !== contact?.label ? title : contact?.profile?.description;
  return (
    <div className="cs-bot-bar" data-bot-direct={contact?.id ?? ""}>
      {contact ? (
        <button
          type="button"
          className="flex min-w-0 items-center gap-2.5 text-left"
          title={t("digitalHumans.bot.profile")}
          onClick={() => bot.show({ kind: "profile", id: contact.id })}
        >
          <TeamAvatar
            tone={contact.tone}
            {...contact.portrait}
            id={contact.id}
            label={contact.label}
            className="size-9 rounded-[10px] shadow-none"
          />
          <span className="min-w-0">
            <strong className="block truncate text-sm font-semibold">{contact.label}</strong>
            <span className="block truncate text-xs text-muted-foreground">
              {hint || t("digitalHumans.bot.personal")}
            </span>
          </span>
        </button>
      ) : (
        <span className="flex items-center gap-2 text-sm font-semibold">
          <SquareTerminal size={17} />
          CodeShell
        </span>
      )}
      {contact && (
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-bot-switch=""
            onClick={() => bot.show({ kind: "history", id: contact.id })}
            title={t("digitalHumans.bot.history")}
            aria-label={t("digitalHumans.bot.history")}
          >
            <History size={16} />
            <span>{t("digitalHumans.bot.history")}</span>
          </button>
          {contact.profile && (
            <button
              type="button"
              data-bot-new=""
              disabled={bot.busy}
              onClick={() => bot.start(contact)}
              title={t("digitalHumans.bot.new")}
              aria-label={t("digitalHumans.bot.new")}
            >
              <PenSquare size={15} />
              <span>{t("digitalHumans.bot.new")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function BotWelcome({ bot, onLibrary }: { bot: BotWorkspace; onLibrary(): void }) {
  const { t } = useT();
  const person = bot.directory.active;
  const choices = bot.directory.people
    .filter((contact) => contact.profile || contact.current)
    .slice(0, 4);
  if (!person)
    return (
      <section
        data-bot-start=""
        className="flex max-w-md flex-col items-center gap-4 px-4 text-center"
      >
        <h2 className="text-xl font-semibold">{t("digitalHumans.bot.welcome")}</h2>
        <p className="text-[13px] leading-6 text-muted-foreground">
          {t(
            choices.length || bot.loading
              ? "digitalHumans.bot.generalHint"
              : "digitalHumans.bot.emptyText",
          )}
        </p>
        {!!choices.length && (
          <div className="flex flex-wrap justify-center gap-1">
            {choices.map((contact) => (
              <button
                key={contact.id}
                type="button"
                data-bot-contact={contact.id}
                title={contact.label}
                disabled={bot.busy}
                onClick={() => bot.open(contact)}
                className="flex w-20 min-w-0 flex-col items-center gap-2 rounded-xl px-1 py-2 text-xs hover:bg-background focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
              >
                <TeamAvatar
                  tone={contact.tone}
                  {...contact.portrait}
                  id={contact.id}
                  label={contact.label}
                  className="size-12 rounded-[14px] text-sm shadow-none"
                />
                <span className="max-w-full truncate">{contact.label}</span>
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap justify-center gap-2">
          {bot.profiles.length >= 2 && (
            <Button size="sm" disabled={bot.busy} onClick={() => bot.show({ kind: "group" })}>
              <UsersRound size={15} />
              {t("digitalHumans.bot.group")}
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={onLibrary}>
            {t("digitalHumans.bot.manage")}
          </Button>
        </div>
      </section>
    );
  return (
    <section
      data-bot-welcome=""
      className="flex max-w-md flex-col items-center gap-3 px-4 text-center"
    >
      <TeamAvatar
        tone={person.tone}
        {...person.portrait}
        id={person.id}
        label={person.label}
        className="size-16 rounded-[18px] text-lg"
      />
      <h2 className="max-w-full break-words text-lg font-semibold">{person.label}</h2>
      <p className="max-w-full break-words text-[13px] leading-6 text-muted-foreground">
        {person.profile?.description || t("digitalHumans.bot.newHint", { name: person.label })}
      </p>
    </section>
  );
}
