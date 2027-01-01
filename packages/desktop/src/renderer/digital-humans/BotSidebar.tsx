import React, { useLayoutEffect, useRef, useState } from "react";
import {
  ChevronDown,
  CircleAlert,
  Folder,
  History,
  LoaderCircle,
  MessageSquarePlus,
  MessagesSquare,
  Pin,
  Search,
  SquareTerminal,
  UsersRound,
  X,
} from "lucide-react";
import { useT } from "../i18n";
import { projectLabel, type TrackedProject } from "../projects";
import type { SessionStatus } from "../sessionStatus";
import type { SessionSummary } from "../../shared/workbench-session";
import { ChatExcerpt } from "./ChatExcerpt";
import { GroupPortrait, TeamAvatar } from "./TeamAvatar";
import { botPage, chatTime, filterBots } from "./botDirectory";
import { teamSidebarSignal } from "./teamSidebar";
import type { BotWorkspace } from "./useBotWorkspace";

export function ModeSwitch({ bot, change }: { bot: boolean; change(next: boolean): void }) {
  const { t } = useT();
  return (
    <div role="group" aria-label={t("digitalHumans.bot.mode")} className="cs-mode-switch">
      {[false, true].map((value) => {
        const Icon = value ? MessagesSquare : SquareTerminal;
        return (
          <button
            key={String(value)}
            type="button"
            aria-pressed={bot === value}
            data-navigation-mode={value ? "bot" : "session"}
            onClick={() => change(value)}
          >
            <Icon size={15} aria-hidden />
            {value ? "Bot" : "Session"}
          </button>
        );
      })}
    </div>
  );
}

export function BotSidebar({
  bot,
  projects,
  projectId,
  activeId,
  local,
  selectProject,
  addProject,
  onGroup,
  onHistory,
  onLibrary,
  order,
  draftFor,
  statusFor,
}: {
  bot: BotWorkspace;
  projects: TrackedProject[];
  projectId: string | null;
  activeId: string | null;
  local: boolean;
  selectProject(id: string): void;
  addProject(): void;
  onGroup(): void;
  onHistory(id: string): void;
  onLibrary(): void;
  order: React.MutableRefObject<{ projectId: string; ids: string[] } | undefined>;
  draftFor(id: string): string | undefined;
  statusFor(id: string): SessionStatus | undefined;
}) {
  const { t, lang } = useT();
  const [filter, setFilter] = useState<"all" | "groups" | "people">("all");
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const { groups, people } = filterBots(bot.directory, filter, query);
  const activeGeneral = bot.directory.personal.find((s) => s.id === activeId);
  const general =
    filter !== "groups" &&
    activeGeneral &&
    ("CodeShell " + activeGeneral.title)
      .toLocaleLowerCase()
      .includes(query.trim().toLocaleLowerCase())
      ? activeGeneral
      : undefined;
  const shownGroups = botPage(groups, limit, (g) => g.row.id === activeId);
  const shownPeople = botPage(people, limit, (p) => p.current?.row.id === activeId);
  const visibleIds = [
    ...shownGroups.map((g) => g.row.id),
    ...shownPeople.map((p) => p.current?.row.id),
    general?.id,
  ].filter((id): id is string => !!id);
  useLayoutEffect(() => {
    if (!local || !projectId) return;
    const value = { projectId, ids: visibleIds };
    order.current = value;
    return () => {
      if (order.current === value) order.current = undefined;
    };
  }, [order, projectId, local, visibleIds]);
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
    setLimit(50);
  }, [query, filter]);
  useLayoutEffect(() => {
    const el = list.current?.querySelector('[aria-current="page"]');
    if (el && !query) el.scrollIntoView({ block: "nearest" });
  }, [activeId, filter, query, bot.loading, shownGroups.length, shownPeople.length]);
  const project = projects.find((p) => p.id === projectId);
  const canGroup = local && bot.profiles.length >= 2;
  const title = t("digitalHumans.bot.group");
  const row = (
    id: string,
    label: string,
    avatar: React.ReactNode,
    sub: string,
    session: SessionSummary | undefined,
    activity: SessionSummary[],
    open: () => void,
    history?: () => void,
  ) => {
    const signal = teamSidebarSignal(activity, statusFor);
    const isGroup = id.startsWith("group:");
    const runningPeers =
      isGroup && signal?.kind === "running"
        ? teamSidebarSignal(activity.slice(1), statusFor)?.count
        : undefined;
    const active = !!session && session.id === activeId;
    const draft = session && draftFor(session.id)?.trim();
    const status = signal && t(`digitalHumans.bot.${signal.kind}`);
    return (
      <div key={id} className="cs-bot-row" data-active={active || undefined}>
        <button
          type="button"
          data-bot-row={id}
          aria-current={active ? "page" : undefined}
          onClick={open}
          disabled={bot.busy && !session}
        >
          <span className="relative shrink-0">
            {avatar}
            {signal && <span data-bot-signal={signal.kind} aria-label={status} />}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <strong className="min-w-0 flex-1 truncate text-[14px] font-semibold">{label}</strong>
              {session?.pinned && <Pin size={11} className="text-muted-foreground" aria-hidden />}
              {session && !session.pendingFirstRun && (
                <span className="cs-bot-clock">{chatTime(session.updatedAt, lang)}</span>
              )}
            </span>
            <span className="mt-1 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {signal && (
                <span className="cs-bot-state" data-state={signal.kind}>
                  {signal.kind === "running" && (
                    <LoaderCircle className="motion-safe:animate-spin" size={12} />
                  )}
                  {signal.kind === "waiting" && <CircleAlert size={12} />}
                  {status}
                  {(runningPeers ?? signal.count) > 1 ? " " + (runningPeers ?? signal.count) : ""}
                </span>
              )}
              {!!draft && (
                <span className="shrink-0 text-destructive">[{t("digitalHumans.bot.draft")}]</span>
              )}
              <span className="truncate" title={draft || sub}>
                {draft ||
                  (session && !signal && (!session.teamId || isGroup) ? (
                    <ChatExcerpt row={session} fallback={sub} />
                  ) : (
                    sub
                  ))}
              </span>
            </span>
          </span>
        </button>
        {history && (
          <button
            type="button"
            className="cs-bot-history"
            onClick={history}
            title={t("digitalHumans.bot.history")}
            aria-label={t("digitalHumans.bot.historyOf", { name: label })}
          >
            <History size={15} />
          </button>
        )}
      </div>
    );
  };
  return (
    <div className="cs-bot-list" data-bot-list="">
      <div className="flex items-center gap-1 px-3 pt-3 pb-2">
        <label className="relative flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 py-1.5 text-[13px] font-medium hover:bg-muted focus-within:ring-2 focus-within:ring-ring">
          <Folder size={15} className="shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">
            {project ? projectLabel(project) : t("digitalHumans.bot.choose")}
          </span>
          <ChevronDown className="shrink-0" size={13} />
          <select
            className="absolute inset-0 w-full cursor-pointer opacity-0"
            aria-label={t("digitalHumans.bot.choose")}
            value={projectId ?? ""}
            onChange={(e) => selectProject(e.target.value)}
          >
            {!projectId && (
              <option value="" disabled>
                {t("digitalHumans.bot.choose")}
              </option>
            )}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {projectLabel(p)}
              </option>
            ))}
          </select>
        </label>
        {local && (
          <button
            type="button"
            className="cs-bot-start"
            disabled={bot.busy || bot.loading}
            onClick={canGroup ? onGroup : onLibrary}
            title={canGroup ? title : t("digitalHumans.bot.addPeople")}
            data-bot-create=""
          >
            <MessageSquarePlus size={15} />
            {canGroup || bot.loading ? title : t("digitalHumans.title")}
          </button>
        )}
      </div>
      {!local ? (
        <div className="cs-bot-empty">
          <UsersRound className="mx-auto mb-3" size={26} />
          {t("digitalHumans.bot.local")}
          <button className="mt-3 block w-full text-primary" onClick={addProject}>
            {t("sidebar.addProject")}
          </button>
        </div>
      ) : (
        <>
          <div className="cs-bot-query">
            <Search size={15} aria-hidden />
            <input
              ref={input}
              aria-label={t("digitalHumans.bot.search")}
              placeholder={t("digitalHumans.bot.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "Escape" && query) {
                  e.stopPropagation();
                  e.preventDefault();
                  setQuery("");
                }
                if (e.key === "Enter" || e.key === "ArrowDown") {
                  e.preventDefault();
                  const first = list.current?.querySelector<HTMLButtonElement>("[data-bot-row]");
                  if (e.key === "Enter") first?.click();
                  else first?.focus();
                }
              }}
            />
            {query && (
              <button
                type="button"
                aria-label={t("digitalHumans.bot.clear")}
                onClick={() => {
                  setQuery("");
                  input.current?.focus();
                }}
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="cs-bot-tabs">
            {(["all", "groups", "people"] as const).map((key) => (
              <button
                type="button"
                key={key}
                aria-pressed={key === filter}
                data-bot-filter={key}
                onClick={() => setFilter(key)}
              >
                {t(`digitalHumans.bot.${key}`)}
              </button>
            ))}
          </div>
          <div
            ref={list}
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3"
            onKeyDown={(e) => {
              if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
              const buttons = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>("[data-bot-row]"),
              );
              const i = buttons.indexOf(e.target as HTMLButtonElement);
              if (i < 0) return;
              e.preventDefault();
              if (i === 0 && e.key === "ArrowUp") input.current?.focus();
              else buttons[i + (e.key === "ArrowUp" ? -1 : 1)]?.focus();
            }}
          >
            {bot.failed && (
              <div role="alert" className="px-2 py-2 text-xs text-muted-foreground">
                {t("digitalHumans.bot.unavailable")}{" "}
                <button className="text-primary" onClick={bot.retry}>
                  {t("ext.common.retry")}
                </button>
              </div>
            )}
            {!!groups.length && (
              <div className="cs-bot-caption">
                <UsersRound size={13} />
                {t("digitalHumans.bot.groups")} · {groups.length}
              </div>
            )}
            {shownGroups.map((group) =>
              row(
                "group:" + group.row.id,
                group.label,
                <GroupPortrait people={group.people} />,
                group.people.map((actor) => actor.label).join(lang === "zh" ? "、" : ", "),
                group.row,
                group.people.map((p) => p.row),
                () => bot.select(group.row.id),
              ),
            )}
            {!!people.length && (
              <div className="cs-bot-caption">
                <MessagesSquare size={13} />
                {t("digitalHumans.bot.people")} · {people.length}
              </div>
            )}
            {shownPeople.map((person) => {
              const thread = person.current;
              const detail = thread?.group
                ? t("digitalHumans.bot.inGroup", { name: thread.group })
                : thread?.row.title && thread.row.title !== person.label
                  ? thread.row.title
                  : person.profile?.description ||
                    (thread ? t("digitalHumans.bot.personal") : t("digitalHumans.bot.start"));
              return row(
                "person:" + person.id,
                person.label,
                <TeamAvatar
                  tone={person.tone}
                  {...person.portrait}
                  id={person.id}
                  label={person.label}
                  className="size-10 rounded-[11px] text-[13px] shadow-none"
                />,
                detail,
                thread?.row,
                person.threads
                  .filter((item) => !item.group || item === thread)
                  .map((item) => item.row),
                () => bot.open(person),
                person.threads.length ? () => onHistory(person.id) : undefined,
              );
            })}
            {general &&
              row(
                "session:" + general.id,
                "CodeShell",
                <span className="grid size-10 place-items-center rounded-xl bg-primary/10 text-primary">
                  <SquareTerminal size={19} />
                </span>,
                general.title,
                general,
                [general],
                () => bot.select(general.id),
              )}
            {(groups.length > shownGroups.length || people.length > shownPeople.length) && (
              <button
                type="button"
                className="w-full py-3 text-xs text-primary"
                onClick={() => setLimit((n) => n + 50)}
              >
                {t("digitalHumans.bot.more")}
              </button>
            )}
            {!groups.length && !people.length && !general && (
              <div className="cs-bot-empty">
                {bot.loading ? (
                  <LoaderCircle size={18} className="mx-auto motion-safe:animate-spin" />
                ) : query ? (
                  t("digitalHumans.bot.none")
                ) : filter === "groups" ? (
                  t(canGroup ? "digitalHumans.bot.createFirst" : "digitalHumans.bot.addPeople")
                ) : (
                  t("digitalHumans.bot.emptyText")
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className="cs-bot-library"
            title={t("digitalHumans.bot.manageHint")}
            onClick={onLibrary}
          >
            <UsersRound size={16} />
            {t("digitalHumans.bot.manage")}
          </button>
        </>
      )}
    </div>
  );
}
