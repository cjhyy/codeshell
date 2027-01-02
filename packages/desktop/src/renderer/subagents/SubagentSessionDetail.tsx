import React, { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import {
  subAgentState,
  type SessionClient,
  type SessionView,
} from "@cjhyy/code-shell-session-client";
import { useT } from "../i18n/I18nProvider";
import { ChildItems } from "../messages/session/Item";
import {
  itemKey,
  linkClass,
  SessionScope,
  TurnPages,
  type PageRoute,
} from "../messages/session/scope";
import { linkedAgent, openChild, selection, type SubagentSelection } from "./SubagentNavigation";
import { SubagentList, type SubagentListItem } from "./SubagentList";
import {
  useParentSession,
  useProcessRows,
  useSubagentItems,
  type Screen,
} from "./useSubagentItems";

type Props = SubagentSelection & { active?: boolean; onBack?: () => void };

export function SubagentSessionDetail(props: Props) {
  const { parentSessionId, turnId, agentId, parentItemId, childSessionId, navigationNonce } = props;
  const { t } = useT();
  if (!parentSessionId || !childSessionId)
    return (
      <section className="p-4 text-sm text-muted-foreground">
        {props.onBack && (
          <button type="button" onClick={props.onBack}>
            {t("msg.agent.back")}
          </button>
        )}
        <button
          type="button"
          aria-label={t("msg.agent.refresh")}
          disabled
          data-subagent-action="refresh"
        >
          <RefreshCw className="size-4 opacity-50" />
        </button>
        <p>{t("msg.agent.openFromChat")}</p>
      </section>
    );
  return (
    <Navigation
      key={JSON.stringify([
        parentSessionId,
        turnId,
        agentId,
        parentItemId,
        childSessionId,
        navigationNonce,
      ])}
      target={props}
      parent={parentSessionId}
      active={props.active !== false}
      onBack={props.onBack}
    />
  );
}

function Navigation({
  target,
  parent,
  active,
  onBack,
}: {
  target: SubagentSelection;
  parent: string;
  active: boolean;
  onBack?: () => void;
}) {
  const { t } = useT();
  const [trail, setTrail] = useState<Screen[]>([{ target, list: false }]);
  const screen = trail.at(-1)!;
  const { client, view, hello, incarnation, failure, retry } = useParentSession(parent, active);
  const section = useRef<HTMLElement>(null);
  const focus = useRef(false);
  const navigate = (next: Screen[]) => {
    focus.current = true;
    setTrail(next);
  };
  const before = trail.slice(0, -1);
  const back = !screen.list
    ? () => navigate([...before, { ...screen, list: true }])
    : before.length
      ? () => navigate(before)
      : onBack;
  useLayoutEffect(() => {
    if (!active || !focus.current) return;
    const node = section.current?.querySelector<HTMLElement>(
      screen.list ? "[data-subagent-list]" : '[data-subagent-action="back-to-list"]',
    );
    if (node) {
      node.focus({ preventScroll: true });
      focus.current = false;
    }
  }, [screen, active, view]);

  return (
    <section
      ref={section}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      inert={!active || undefined}
      aria-label={t(screen.list ? "msg.agent.listTitle" : "msg.agent.transcript")}
    >
      {active && client && hello && view ? (
        <Content
          key={JSON.stringify([
            incarnation,
            trail.length,
            screen.list,
            screen.target.turnId,
            screen.target.agentId,
          ])}
          client={client}
          view={view}
          screen={screen}
          back={back}
          select={(next) => navigate([...before, { target: next, list: false }])}
          enter={(next) => navigate([...trail, { target: next, list: false }])}
        />
      ) : (
        active && (
          <div className="p-4 text-sm text-muted-foreground">
            {onBack && (
              <button type="button" className={linkClass} onClick={onBack}>
                {t("msg.agent.back")}
              </button>
            )}
            {!hello ? (
              t("sessionItems.offline")
            ) : failure ? (
              <button type="button" className={linkClass} onClick={retry}>
                {t("sessionItems.retry")}
              </button>
            ) : (
              t("msg.agent.loadingTranscript")
            )}
          </div>
        )
      )}
    </section>
  );
}

function Content({
  client,
  view,
  screen,
  back,
  select,
  enter,
}: {
  client: SessionClient;
  view: SessionView;
  screen: Screen;
  back?: () => void;
  select: (next: SubagentSelection) => void;
  enter: (next: SubagentSelection) => void;
}) {
  const { t } = useT();
  const { target, list } = screen;
  const { page, loading, error, refresh, more } = useSubagentItems(view, screen);
  const rows = useProcessRows(client, view, page);
  const [routes] = useState(() => new Map<string, PageRoute>());
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A request can appear or be answered without changing the sub-agent's own row.
  useSyncExternalStore(
    useCallback((notify) => client.observe(notify), [client]),
    () =>
      list ? rows.map((row) => linkedAgent(row) && subAgentState(row, view.state)).join() : "",
  );
  const { session, status } = view.state;
  if (!session) return null;
  const hello = client.hello;
  const active = () =>
    mounted.current &&
    !!hello &&
    client.hello === hello &&
    view.state.session?.sessionId === session.sessionId;
  const agent = page?.agent;
  const childRows = new Map<string, SessionItem[]>();
  for (const row of rows) {
    if (!row.parentItemId || row.parentItemId === agent?.itemId) continue;
    const key = JSON.stringify([row.turnId, row.parentItemId]);
    const group = childRows.get(key);
    if (group) group.push(row);
    else childRows.set(key, [row]);
  }
  const members = list ? rows.filter(linkedAgent) : [];
  const items: SubagentListItem[] = members.map((i) => ({
    id: i.itemId,
    key: itemKey(i),
    title: i.name || i.description || i.itemId,
    status: subAgentState(i, view.state),
    startedAt: i.startedAt,
    endedAt: i.completedAt,
  }));
  const next = page?.next && (
    <button
      type="button"
      className={linkClass}
      disabled={loading}
      data-load-items={agent?.itemId ?? "siblings"}
      onClick={() => {
        if (active()) more(page.next);
      }}
    >
      {t("sessionItems.more")}
    </button>
  );
  return (
    <>
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2">
        {back && (
          <button
            type="button"
            onClick={back}
            data-subagent-action={list ? "back-to-parent" : "back-to-list"}
            aria-label={t(list ? "msg.agent.back" : "msg.agent.backToList")}
            className="rounded p-1 text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowLeft className="size-4" />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">
            {list
              ? t("msg.agent.listTitle")
              : agent?.name || agent?.description || target.label || t("msg.agent.transcript")}
          </div>
          {!list && (
            <div className="text-xs text-muted-foreground">{t("msg.agent.transcript")}</div>
          )}
        </div>
        <button
          type="button"
          data-subagent-action="refresh"
          onClick={refresh}
          disabled={loading}
          aria-label={t("msg.agent.refresh")}
          className="rounded p-1 text-muted-foreground hover:bg-accent disabled:opacity-50"
        >
          <RefreshCw className={`size-4${loading ? " animate-spin" : ""}`} />
        </button>
      </div>
      {list ? (
        <>
          <SubagentList
            items={items}
            loading={loading}
            error={error}
            onSelect={(key) => {
              const row = members.find((i) => itemKey(i) === key);
              if (active() && row) select(selection(session.sessionId, row));
            }}
          />
          {page?.partial && (
            <p role="status" className="px-4 pb-3 text-xs text-muted-foreground">
              {t("msg.agent.listPartial")}
            </p>
          )}
        </>
      ) : error ? (
        <div role="alert" className="break-words px-4 py-3 text-sm text-status-err">
          {t("msg.agent.transcriptError", { error })}
        </div>
      ) : !agent || !rows.length ? (
        <div className="p-4 text-sm text-muted-foreground">
          {t(loading ? "msg.agent.loadingTranscript" : "msg.agent.emptyTranscript")}
        </div>
      ) : (
        <SessionScope.Provider
          value={{
            view,
            identity: session,
            active,
            status,
            replies: new Set(),
            actions: { onChild: openChild(enter) },
          }}
        >
          <TurnPages.Provider value={routes}>
            <div
              className="min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto p-3"
              data-subagent-process={agent.itemId}
            >
              <ChildItems
                rows={rows.filter((row) => row.parentItemId === agent.itemId)}
                childRows={childRows}
              />
              {next}
            </div>
          </TurnPages.Provider>
        </SessionScope.Provider>
      )}
    </>
  );
}
