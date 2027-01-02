import React, { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDown, ChevronDown, ChevronUp, LoaderCircle } from "lucide-react";
import type { SessionClient, SessionState, SessionView } from "@cjhyy/code-shell-session-client";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { useT } from "../../i18n/I18nProvider";
import { useStickToBottom } from "../../chat/stickToBottom";
import { TranscriptScrollContext } from "../../chat/TranscriptScrollContext";
import {
  SessionScope,
  current,
  linkClass,
  useRead,
  useScope,
  type SessionMessageActions,
} from "./scope";
import { useContextSelection } from "./ContextSelection";
import { BackgroundTasks } from "./BackgroundTasks";
import { Turn } from "./Turn";
import { Optimistic } from "./Item";
import { useTeamChat } from "../../digital-humans/teamChat";
import { groupEntries } from "./groupEntries";

export type { SessionMessageActions, TurnSelection, ToolPresentationRequest } from "./scope";

// SessionView.state returns a new immutable projection on every read. Sample
// once per notification, including the subscription race at first mount.
function observe(client: SessionClient, inspection?: SessionView) {
  let generation = 0;
  function sample() {
    const view = inspection ?? client.current;
    return { view, state: view?.state, hello: client.hello, generation };
  }
  let snapshot = sample();
  return {
    retired: false,
    get: () => snapshot,
    subscribe(notify: () => void) {
      const update = () => {
        const next = sample();
        if (
          next.view !== snapshot.view ||
          next.hello !== snapshot.hello ||
          next.state?.incarnation !== snapshot.state?.incarnation ||
          (next.state?.syncing && !snapshot.state?.syncing)
        )
          next.generation = ++generation;
        snapshot = next;
        notify();
      };
      const stop = client.observe(update);
      update();
      return stop;
    },
  };
}
const none: SessionMessageActions = {};

// Every non-ready view fills the same space as the ready Feed, so the composer
// below never moves while a Session opens, fails or waits for its first output.
const fill = "relative flex h-full min-h-0 min-w-0 flex-1 flex-col";

// Announced at once; drawn only after a short delay so a fast open never flashes.
function Loading({ phase = "loading", inline }: { phase?: string; inline?: boolean }) {
  const { t } = useT();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 200);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div
      role="status"
      data-phase={phase}
      className={
        inline
          ? "flex justify-center py-10 text-muted-foreground"
          : fill + " items-center justify-center text-muted-foreground"
      }
    >
      <span className="sr-only">{t("sessionItems.loading")}</span>
      {visible && <LoaderCircle size={18} aria-hidden className="motion-safe:animate-spin" />}
    </div>
  );
}

export function SessionLoading() {
  return <Loading />;
}
export function SessionMessages({
  client,
  inspection,
  actions = none,
  sendEpoch,
  target,
  trailing,
  onRetry,
  sending,
}: {
  target?: { sessionId: string; projectId: string };
  trailing?: React.ReactNode;
  onRetry?: (id: string) => void;
  /** The sending window still knows the file names behind its input's upload ids. */
  sending?: { clientMessageId: string; uploads: readonly { name: string }[] } | null;
  client: SessionClient;
  inspection?: SessionView;
  actions?: SessionMessageActions;
  sendEpoch?: number;
}) {
  const { t } = useT();
  const teamChat = useTeamChat();
  const [owner, setOwner] = useState(() => ({
    client,
    inspection,
    store: observe(client, inspection),
    serial: 0,
  }));
  const { store, serial } = owner;
  // Two clients can address the very same journal. Their in-flight reads,
  // disclosures and command handlers must never be shared.
  if (owner.client !== client || owner.inspection !== inspection)
    setOwner({ client, inspection, store: observe(client, inspection), serial: serial + 1 });

  useLayoutEffect(() => {
    store.retired = false;
    return () => {
      store.retired = true;
    };
  }, [store]);
  const { view, state, hello, generation } = useSyncExternalStore(
    store.subscribe,
    store.get,
    store.get,
  );
  const offline = (
    <div role="status" data-phase="offline" className={fill + " " + noticeClass}>
      {t("sessionItems.offline")}
    </div>
  );
  // A live secondary watch must continue to prove the requested address.
  // The main selection and its local inputs never stand in for that peer.
  if (
    target &&
    inspection &&
    state?.session &&
    (state.session.sessionId !== target.sessionId ||
      state.session.projectId !== target.projectId ||
      state.session.hostId !== hello?.hostId ||
      state.session.kind !== "work" ||
      state.session.parentSessionId ||
      state.session.source.origin === "cli-room")
  )
    return hello ? (
      <div role="alert" className={fill + " " + noticeClass}>
        {t("sessionItems.failed")}
      </div>
    ) : (
      offline
    );
  if (target && !inspection) {
    const same =
      state?.session?.sessionId === target.sessionId &&
      state.session.projectId === target.projectId &&
      state.session.kind === "work" &&
      !state.session.parentSessionId &&
      state.session.source.origin !== "cli-room";
    if (!same) {
      const entries = client.localInputs(target.sessionId, target.projectId);
      if (entries.length)
        return (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto max-w-4xl py-4">
              {client.selectedSessionId === target.sessionId &&
                state?.phase === "failed" &&
                hello &&
                view && (
                  <button
                    className={linkClass}
                    type="button"
                    onClick={() => {
                      if (!store.retired && client.current === view && client.hello === hello)
                        void view.refresh().catch(() => {});
                    }}
                  >
                    {t("sessionItems.retry")}
                  </button>
                )}
              {entries.map((entry) => (
                <Optimistic
                  key={entry.clientMessageId}
                  entry={entry}
                  onRetry={hello ? onRetry : undefined}
                />
              ))}
            </div>
          </div>
        );
      if (!view || !state || state.session) {
        if (!hello) return offline;
        // Until the client has switched, it still holds the previous Session:
        // that is loading. Only this Session's own failure, a closed selection,
        // or a record that cannot be shown here is a failure.
        const selected = client.selectedSessionId === target.sessionId;
        const failed =
          state?.session?.sessionId === target.sessionId ||
          (selected && (!view || state?.phase === "failed"));
        if (!failed) return <Loading />;
        return (
          <div role="alert" data-phase="failed" className={fill + " " + noticeClass}>
            {t("sessionItems.failed")}
            {selected && view && (
              <button
                type="button"
                className={linkClass}
                onClick={() => {
                  if (!store.retired && client.current === view && client.hello === hello)
                    void view.refresh().catch(() => {});
                }}
              >
                {t("sessionItems.retry")}
              </button>
            )}
          </div>
        );
      }
    }
  }
  if (!view || !state) return <div className={fill} />;
  const session = state.session;
  const phase = state.phase;
  // Without a published page there is nothing but a failure to report.
  if (!session && phase !== "failed") return hello ? <Loading /> : offline;
  // A Session registered without published output yet (usually just
  // created): its local input, if any, is the transcript; otherwise loading.
  const waiting =
    phase === "unpublished" ? (
      state.optimistic.length ? null : (
        <Loading phase="unpublished" inline />
      )
    ) : undefined;
  const notice = (
    <div
      className={
        session ? "p-5 text-center text-sm text-muted-foreground" : fill + " " + noticeClass
      }
      data-phase={phase}
      role={phase === "failed" ? "alert" : "status"}
    >
      {phase !== "ready" && t(`sessionItems.${phase}`)}
      {phase === "failed" && hello && (
        <button
          type="button"
          className={linkClass}
          onClick={() => {
            if (!store.retired && (inspection ?? client.current) === view)
              void view.refresh().catch(() => {});
          }}
        >
          {t("sessionItems.retry")}
        </button>
      )}
    </div>
  );
  if (!session) return notice;
  const { hostId, projectId, sessionId } = session;
  const identity = { hostId, projectId, sessionId };
  // A question and the user item that answers it can belong to different
  // turns. Require both ends of that link before suppressing the inline answer.
  const replies = new Set<string>();
  for (const item of state.visibleItems) {
    if (item.type === "userMessage" && !item.parentItemId && item.answers && item.text.text)
      replies.add(JSON.stringify([item.answers, item.itemId]));
  }
  const bound = inspection
    ? () => !!hello && client.hello === hello && inspection === view
    : current(client, view);
  const active = () => !store.retired && bound() && store.get().generation === generation;
  const key = JSON.stringify([hostId, projectId, sessionId, state.incarnation, serial, generation]);
  const group = !inspection && actions.team?.leadSessionId === sessionId ? actions.team : undefined;
  return (
    <SessionScope.Provider
      key={key}
      value={{
        identity,
        view,
        actions: inspection ? none : actions,
        active,
        status: state.status,
        replies,
        teamEntries: group && groupEntries(state.visibleItems, group, teamChat),
        browserReady: !!hello && phase === "ready" && !state.syncing,
      }}
    >
      <Feed
        state={state}
        sendEpoch={sendEpoch}
        trailing={trailing}
        onRetry={active() ? onRetry : undefined}
        sending={sending}
      >
        {!hello ? (
          <p role="status" className="p-2 text-center text-muted-foreground">
            {t("sessionItems.offline")}
          </p>
        ) : (
          phase !== "ready" && (waiting === undefined ? notice : waiting)
        )}
      </Feed>
    </SessionScope.Provider>
  );
}

const noticeClass =
  "items-center justify-center gap-1 p-5 text-center text-sm text-muted-foreground";

function firstVisible(el: HTMLElement, reverse = false) {
  const turns = Array.from(el.querySelectorAll<HTMLElement>("[data-turn-id]"));
  const bounds = el.getBoundingClientRect();
  return (reverse ? turns.reverse() : turns).find((node) => {
    const box = node.getBoundingClientRect();
    return box.bottom > bounds.top && box.top < bounds.bottom;
  });
}

function Feed({
  state,
  children,
  sendEpoch,
  trailing,
  onRetry,
  sending,
}: {
  trailing?: React.ReactNode;
  onRetry?: (id: string) => void;
  sending?: { clientMessageId: string; uploads: readonly { name: string }[] } | null;
  state: SessionState;
  children: React.ReactNode;
  sendEpoch?: number;
}) {
  const { view, active, teamEntries: entries } = useScope(),
    { t } = useT();
  const { read, phase } = useRead();
  const [direction, setDirection] = useState<"older" | "newer">();
  const exhausted = useRef(new Set<string>());
  const {
    ref,
    holdHistoryAnchor,
    preserveScrollOnChange,
    showJump,
    scrollToBottom,
    following,
    isFollowing,
  } = useStickToBottom<HTMLDivElement>({
    trigger: state,
    sendEpoch,
    historyStartKey: state.turns[0]?.turnId,
    onReadEarlier: () => move("older"),
  });
  const team = useTeamChat();
  const hidden = team?.active.lead && entries ? team.activityHidden : undefined;
  const previous = useRef(hidden);
  const returnToEnd = useRef(false);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = hidden;
    if (before === hidden) return;
    const feed = ref.current;
    if (before === false && hidden && returnToEnd.current) scrollToBottom();
    returnToEnd.current = false;
    if (!feed || !before || hidden !== false || !isFollowing()) return;
    // The last report can be an entire screen above a long lead reply.
    const records = feed.querySelectorAll<HTMLElement>("[data-team-exchange]");
    const row = records[records.length - 1];
    if (!row) return;
    const offset = row.getBoundingClientRect().top - feed.getBoundingClientRect().top;
    if (offset < 0 || offset > feed.clientHeight - 64) {
      feed.scrollTop += offset - 12;
      holdHistoryAnchor(row);
      returnToEnd.current = true;
    }
  }, [hidden, ref, scrollToBottom, isFollowing, holdHistoryAnchor]);
  function move(dir: "older" | "newer") {
    if (
      !ref.current ||
      (phase !== "idle" && phase !== "error") ||
      !active() ||
      !(dir === "older" ? state.hasOlder : state.hasNewer)
    )
      return;
    const edge = dir === "older" ? state.turns[0] : state.turns.at(-1);
    const key = JSON.stringify([dir, edge?.turnId, state.watermark]);
    if (exhausted.current.has(key)) return;
    const anchor = firstVisible(ref.current, dir === "newer");
    if (anchor) {
      view.setAnchor({ turnId: anchor.dataset.turnId! });
      holdHistoryAnchor(anchor);
    }
    setDirection(dir);
    void read(
      () => view[dir](),
      (page) => {
        if (!page.data.length) exhausted.current.add(key);
        else exhausted.current.clear();
      },
    );
  }
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (restored.current || !ref.current || !state.turns.length) return;
    restored.current = true;
    if (!state.anchor) return;
    const el = ref.current;
    const target = Array.from(el.querySelectorAll<HTMLElement>("[data-turn-id]")).find(
      (r) => r.dataset.turnId === state.anchor?.turnId,
    );
    if (target) {
      el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top;
      holdHistoryAnchor(target);
    }
  }, [state, ref, holdHistoryAnchor]);
  // Only a paused reader has a place to return to. While following, the view
  // belongs at the live bottom: a scroll event can still report a position
  // above it (content grew after the snap), and recording that row made the
  // next remount (every resync) restore it and stop following.
  function remember() {
    const el = ref.current;
    if (!el || !active()) return;
    const atEnd = isFollowing() || el.scrollHeight - el.clientHeight - el.scrollTop < 2;
    if (atEnd && !state.hasNewer) view.setAnchor();
    else {
      const row = firstVisible(el);
      if (row) view.setAnchor({ turnId: row.dataset.turnId! });
    }
  }
  function edge(dir: "older" | "newer") {
    const here = direction === dir;
    return (
      <div className="flex justify-center">
        <button
          type="button"
          data-page={dir}
          disabled={phase === "loading" || !active()}
          className={linkClass + " inline-flex items-center gap-1"}
          onClick={() => move(dir)}
        >
          {dir === "older" ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          {t(
            here && phase === "error"
              ? "sessionItems.retry"
              : here && phase === "loading"
                ? "sessionItems.loading"
                : `sessionItems.${dir}`,
          )}
        </button>
      </div>
    );
  }
  const picker = useContextSelection(state);
  const { byTurn, childRows } = visibleRows(state.visibleItems);
  return (
    <TranscriptScrollContext.Provider value={preserveScrollOnChange}>
      <div className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col">
        {picker?.header}
        <div
          ref={ref}
          role="region"
          tabIndex={0}
          aria-label={t("sessionItems.history")}
          data-session-feed=""
          data-session-id={state.session?.sessionId}
          aria-busy={state.syncing}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain -outline-offset-1 outline-ring/40 [overflow-anchor:none] focus-visible:outline-1"
          onScroll={remember}
          onWheel={(event) => {
            const el = event.currentTarget;
            if (event.deltaY > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 80)
              move("newer");
          }}
        >
          <div className="mx-auto w-full max-w-4xl space-y-4 py-4">
            {children}
            {state.hasOlder && edge("older")}
            {picker?.empty}
            {state.turns.map((turn) => {
              const row = (
                <Turn
                  key={turn.turnId}
                  turn={turn}
                  items={byTurn.get(turn.turnId) ?? []}
                  childRows={childRows}
                />
              );
              return picker ? picker.wrap(turn.turnId, row) : row;
            })}
            {state.hasNewer ? edge("newer") : !picker && <BackgroundTasks state={state} />}
            {state.optimistic.map((entry) => (
              <Optimistic
                key={entry.clientMessageId}
                entry={
                  sending?.clientMessageId === entry.clientMessageId && sending.uploads.length
                    ? {
                        ...entry,
                        input: {
                          ...entry.input,
                          attachments: sending.uploads.map(({ name }) => ({ name })),
                        },
                      }
                    : entry
                }
                onRetry={onRetry}
              />
            ))}
            {trailing}
          </div>
        </div>
        {picker?.footer}
        {!picker && showJump && !state.hasNewer && !following && (
          <button
            className="absolute bottom-3 left-1/2 rounded-full border bg-card p-2 shadow-sm"
            type="button"
            aria-label={t("sessionItems.bottom")}
            onClick={() => {
              view.setAnchor();
              scrollToBottom();
            }}
          >
            <ArrowDown size={16} />
          </button>
        )}
      </div>
    </TranscriptScrollContext.Provider>
  );
}

// Entries are already in journal order. A summary can contain a child
// decision without its parent. Surface waiters outside folded subtrees,
// retaining their original address for SessionView.action.
function visibleRows(items: SessionState["visibleItems"]) {
  const byTurn = new Map<string, SessionItem[]>(),
    childRows = new Map<string, SessionItem[]>();
  const parents = new Set<string>();
  const expired = new Set<SessionItem>(),
    warnings = new Map<string, SessionItem>();
  for (const item of items) {
    if (item.type === "subAgent") parents.add(JSON.stringify([item.turnId, item.itemId]));
    if (item.type === "goal" && item.goalId) {
      const key = JSON.stringify([item.parentItemId, item.goalId, item.revision]);
      if (
        item.progress === "approaching_limit" ||
        item.progress === "met" ||
        item.progress === "exhausted" ||
        item.event === "cleared"
      ) {
        const old = warnings.get(key);
        if (old) expired.add(old);
        if (item.progress === "approaching_limit") warnings.set(key, item);
        else warnings.delete(key);
      }
    }
  }
  for (const item of items) {
    if (expired.has(item)) continue;
    const decision = item.type === "approval" || item.type === "question";
    const waiting = decision && (item.status === "waiting" || item.status === "inProgress");
    const parent = item.parentItemId && JSON.stringify([item.turnId, item.parentItemId]);
    const nested = parent && !waiting && (!decision || parents.has(parent));
    const map = nested ? childRows : byTurn;
    const id = nested ? parent : item.turnId;
    const list = map.get(id);
    if (list) list.push(item);
    else map.set(id, [item]);
  }
  return { byTurn, childRows };
}
