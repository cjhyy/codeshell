import { useWorkbenchLanguage } from "./workbench-i18n.js";
import React from "react";
import { basename, relativeTime } from "../src/lib/format.js";
import type { SessionSummary } from "./protocol.js";
import "./session-sidebar-tools.css";

/**
 * Sidebar conversation search and pinning, matching Desktop's sidebar search
 * box and "置顶" group. Search filters the conversations this browser has
 * already loaded; pins are a per-browser, per-workspace preference (Desktop
 * also keeps pins locally), so neither needs a protocol change.
 */
export const PIN_STORAGE_PREFIX = "codeshell.web.pinnedSessions:";
const MAX_PINS = 50;

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

export function loadPinnedSessions(scope: string, storage = defaultStorage()): string[] {
  try {
    const raw = JSON.parse(storage?.getItem(PIN_STORAGE_PREFIX + scope) ?? "[]");
    return Array.isArray(raw)
      ? [...new Set(raw.filter((id): id is string => typeof id === "string" && !!id))].slice(
          0,
          MAX_PINS,
        )
      : [];
  } catch {
    return []; // A corrupt entry must not break the sidebar; the next pin rewrites it.
  }
}

export function savePinnedSessions(scope: string, ids: string[], storage = defaultStorage()) {
  try {
    if (ids.length) storage?.setItem(PIN_STORAGE_PREFIX + scope, JSON.stringify(ids));
    else storage?.removeItem(PIN_STORAGE_PREFIX + scope);
  } catch {
    /* Pins still apply for this page when storage is unavailable. */
  }
}

/** Newest pin first; unpinning removes it. */
export function togglePinned(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [id, ...ids].slice(0, MAX_PINS);
}

function searchableText(session: SessionSummary, project?: string): string {
  return [session.customTitle, session.title, session.preview, session.sessionId, project]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

/** Every whitespace-separated term must appear in the title, preview or ID. */
export function filterSessions(
  sessions: readonly SessionSummary[],
  query: string,
  projectName?: (session: SessionSummary) => string | undefined,
): SessionSummary[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...sessions];
  return sessions.filter((session) => {
    const text = searchableText(session, projectName?.(session));
    return terms.every((term) => text.includes(term));
  });
}

/** Cloud history shows titles only. An ID fragment like "12" must not
 * outrank or crowd out the matching title in the first 50 results. */
export function filterCloudHistory(
  sessions: readonly SessionSummary[],
  query: string,
  unnamed: string,
): SessionSummary[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...sessions];
  const terms = normalized.split(/\s+/);
  return sessions.filter(({ customTitle, title, sessionId }) => {
    const label = (customTitle || title || unnamed).toLowerCase();
    return sessionId.toLowerCase() === normalized || terms.every((term) => label.includes(term));
  });
}

/** Pinned rows (in pin order) are lifted out of the regular list. */
export function splitPinned(
  sessions: readonly SessionSummary[],
  pinned: readonly string[],
): { pinned: SessionSummary[]; rest: SessionSummary[] } {
  const byId = new Map(sessions.map((session) => [session.sessionId, session]));
  const lifted = pinned.flatMap((id) => byId.get(id) ?? []);
  const set = new Set(lifted.map((session) => session.sessionId));
  return { pinned: lifted, rest: sessions.filter((session) => !set.has(session.sessionId)) };
}

export function useSessionSidebar(
  scope: string,
  sessions: readonly SessionSummary[],
  navigationSessions: readonly SessionSummary[],
) {
  const [query, setQuery] = React.useState("");
  const [pins, setPins] = React.useState(() => loadPinnedSessions(scope));
  React.useEffect(() => {
    setPins(loadPinnedSessions(scope));
    setQuery("");
  }, [scope]);
  React.useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === null || event.key === PIN_STORAGE_PREFIX + scope)
        setPins(loadPinnedSessions(scope));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [scope]);
  const toggle = React.useCallback(
    (id: string) =>
      setPins((current) => {
        const next = togglePinned(current, id);
        savePinnedSessions(scope, next);
        return next;
      }),
    [scope],
  );
  const lists = React.useMemo(() => {
    const flat = splitPinned(filterSessions(sessions, query), pins);
    const grouped = splitPinned(filterSessions(navigationSessions, query), pins);
    // Pinned rows come from the full catalog so they survive the flat/grouped switch.
    return { pinned: grouped.pinned, sessions: flat.rest, navigationSessions: grouped.rest };
  }, [sessions, navigationSessions, query, pins]);
  return { query, setQuery, isPinned: (id: string) => pins.includes(id), toggle, ...lists };
}

export type SessionSidebar = ReturnType<typeof useSessionSidebar>;

/** Search box plus the "置顶" group; renders nothing until there is something to search. */
export function SessionSidebarHeader({
  sidebar,
  total,
  grouped,
  quickSearch,
  renderSession,
}: {
  sidebar: SessionSidebar;
  total: number;
  /** Whether the project-grouped catalog (not the flat list) is shown below. */
  grouped: boolean;
  quickSearch?: boolean;
  renderSession: (session: SessionSummary) => React.ReactNode;
}) {
  const { translate } = useWorkbenchLanguage();
  if (!total && !sidebar.query) return null;
  const empty =
    !!sidebar.query &&
    !sidebar.pinned.length &&
    !(grouped ? sidebar.navigationSessions : sidebar.sessions).length;
  return (
    <>
      {(!quickSearch || sidebar.query) && (
        <div className="session-search">
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
            <circle cx="11" cy="11" r="6.5" />
            <path d="m16 16 4 4" />
          </svg>
          <input
            type="search"
            aria-label={translate("searchConversations")}
            placeholder={translate("searchConversations")}
            value={sidebar.query}
            onChange={(event) => sidebar.setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && sidebar.query) {
                event.stopPropagation();
                sidebar.setQuery("");
              }
            }}
          />
        </div>
      )}
      {empty ? (
        <p className="session-search-empty" role="status">
          {translate("noMatchingQuery", { query: sidebar.query.trim() })}
        </p>
      ) : null}
      {sidebar.pinned.length ? (
        <>
          <div className="rail-section-label history-label pinned-label">
            <span>{translate("pinned")}</span>
            <span>{sidebar.pinned.length}</span>
          </div>
          <ul className="sessions pinned-sessions" aria-label={translate("pinnedConversations")}>
            {sidebar.pinned.map(renderSession)}
          </ul>
        </>
      ) : null}
    </>
  );
}

/**
 * Hover/focus pin control placed after a session row (never nested inside its
 * button). Its name deliberately omits the title so row-name queries stay unique.
 */
export function SessionPinButton({ pinned, onToggle }: { pinned: boolean; onToggle: () => void }) {
  const { translate } = useWorkbenchLanguage();
  return (
    <button
      type="button"
      className="session-pin"
      aria-pressed={pinned}
      aria-label={pinned ? translate("unpinThisConversation") : translate("pinThisConversation")}
      title={translate(pinned ? "unpin" : "pin")}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
    >
      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
        <path d="M9 4h6l-1 6 3 3H7l3-3-1-6ZM12 13v7" />
      </svg>
    </button>
  );
}

/** Like the desktop project tree, a preview never selects a session or fetches history. */
export function WebSessionRow({
  item,
  title,
  active,
  status,
  unread,
  waiting,
  pinned,
  onOpen,
  onPin,
}: {
  item: SessionSummary;
  title: string;
  active: boolean;
  status: string;
  unread: boolean;
  waiting: boolean;
  pinned: boolean;
  onOpen: () => void;
  onPin: () => void;
}) {
  const { language, translate: t } = useWorkbenchLanguage();
  const id = React.useId();
  const [position, place] = React.useState<{ left: number; top: number }>();
  const timer = React.useRef<number | undefined>(undefined);
  function close() {
    window.clearTimeout(timer.current);
    place(undefined);
  }
  function schedule(anchor: HTMLElement) {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const box = anchor.getBoundingClientRect();
      if (!box.width) return;
      place({
        left: box.right + 10,
        top: Math.max(10, Math.min(box.top, window.innerHeight - 178)),
      });
    }, 350);
  }
  React.useEffect(() => () => window.clearTimeout(timer.current), []);
  React.useEffect(() => {
    if (!position) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true);
    document.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
      document.removeEventListener("keydown", dismiss);
    };
  }, [position]);
  const state = waiting
    ? "waiting"
    : item.running || item.status === "running"
      ? "running"
      : unread
        ? "unread"
        : undefined;
  const date = item.lastActiveAt ?? item.startedAt;
  return (
    <li
      className="web-session-row"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") schedule(event.currentTarget);
      }}
      onPointerLeave={close}
      onBlur={close}
    >
      <button
        className={active ? "session active" : "session"}
        aria-current={active ? "page" : undefined}
        aria-describedby={position ? id : undefined}
        onFocus={(event) => {
          if (event.currentTarget.matches(":focus-visible")) schedule(event.currentTarget);
        }}
        onClick={() => {
          close();
          onOpen();
        }}
      >
        <span className="session-title">{title}</span>
        {state && (
          <span
            className="session-signal"
            data-state={state}
            aria-label={state === "unread" ? t("unread") : status}
            role="img"
          />
        )}
      </button>
      <SessionPinButton pinned={pinned} onToggle={onPin} />
      {position && (
        <div role="tooltip" id={id} className="web-session-preview" style={position}>
          <strong>{title}</strong>
          <div>
            {basename(item.cwd) || item.model}{" "}
            {date ? relativeTime(date, Date.now(), language) : null}
          </div>
          {item.preview && <p>{item.preview}</p>}
          <small>
            {status}
            {item.model && item.cwd ? " · " + item.model : ""}
          </small>
        </div>
      )}
    </li>
  );
}
