import { ChevronRight } from "lucide-react";
import React, { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import type {
  SessionItem,
  SessionItemOf,
  SessionDirectoryEntry,
} from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient, SessionView, SessionState } from "@cjhyy/code-shell-session-client";
import { useT } from "../../i18n/I18nProvider";
import { useAnchoredLayoutChange } from "../../chat/TranscriptScrollContext";

type Identity = Pick<SessionDirectoryEntry, "hostId" | "projectId" | "sessionId">;
type Target<T extends SessionItem["type"]> = Identity & { item: SessionItemOf<T> };
type Waiter = { request: NonNullable<ReturnType<SessionView["action"]>> };
export type UserAttachment = NonNullable<SessionItemOf<"userMessage">["attachments"]>[number];
export interface SessionMessageActions {
  team?: import("../../../shared/workbench-session").TeamView;
  contextSelection?: import("../../contextSelection").ContextSelectionActions;
  browser?: import("./browserActions").BrowserPeer;
  onExtendGoal?(opts: import("../GoalProgressView").GoalExtendOpts): void;
  onAttachment?(target: Target<"userMessage"> & { attachment: UserAttachment }): void;
  /** A small preview of an image attachment; undefined when it cannot be shown. */
  thumbnail?(
    target: Target<"userMessage"> & { attachment: UserAttachment },
    tile: { width: number; height: number },
    wanted: () => boolean,
  ): Promise<string | undefined>;
  onQuestion?(target: Target<"question"> & Waiter): void;
  onApproval?(target: Target<"approval"> & Waiter): void;
  onReview?(target: Target<"fileChange"> & { path: string }): void;
  onChild?(target: Target<"subAgent"> & { childSessionId: string }): void;
}
// Future Host operations require independently verified event ranges and display grants.
export type TurnSelection = Identity & { turnIds: readonly string[]; includeTools: boolean };
export type ToolPresentationRequest = Target<"toolCall" | "mcpToolCall">;
export type Scope = {
  view: SessionView;
  identity: Identity;
  actions: SessionMessageActions;
  active: () => boolean;
  browserReady?: boolean;
  status?: SessionState["status"];
  replies: ReadonlySet<string>;
  teamEntries?: import("./teamReceipts").TeamEntries;
};
export const SessionScope = createContext<Scope | null>(null);
export const useScope = () => useContext(SessionScope)!;
export function itemKey(item: SessionItem) {
  return JSON.stringify([item.turnId, item.parentItemId, item.itemId]);
}
export function current(client: SessionClient, view: SessionView) {
  const connection = client.hello;
  return () => !!connection && client.hello === connection && client.current === view;
}
export const linkClass =
  "rounded-md px-2 py-1 text-xs font-medium text-primary hover:bg-accent focus-visible:ring-2 disabled:opacity-60";

// Local disclosure and pending state only. Row ownership stays with SessionView.
export function useRead() {
  const { active } = useScope();
  const mounted = useRef(false),
    busy = useRef(false);
  const [phase, set] = useState<"idle" | "loading" | "error">("idle");
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function read<T>(load: () => Promise<T>, apply: (result: T) => void) {
    if (!active() || !mounted.current || busy.current) return;
    busy.current = true;
    set("loading");
    try {
      const value = await load();
      if (mounted.current && active()) {
        apply(value);
        set("idle");
      }
    } catch {
      if (mounted.current && active()) set("error");
    } finally {
      busy.current = false;
    }
  }
  return { read, phase };
}

export function Disclosure({
  label,
  children,
  kind,
  initial = false,
  plain = false,
  tone = "card",
  preview,
  action,
  foot,
  empty = false,
}: {
  /** A label may leave out what its open body already shows. */
  label: React.ReactNode | ((open: boolean) => React.ReactNode);
  children: React.ReactNode;
  kind: string;
  initial?: boolean;
  plain?: boolean;
  /** `group` and `row` sit inside the process card and stay visually quiet. */
  tone?: "card" | "group" | "row";
  preview?: React.ReactNode;
  /** A control beside the label; a button cannot hold another one. */
  action?: React.ReactNode;
  /** Always visible inside the frame, open or closed. */
  foot?: React.ReactNode;
  /** Nothing to open: keep the row, offer no control. */
  empty?: boolean;
}) {
  const id = React.useId(),
    [choice, set] = useState<boolean>();
  // Until the user chooses, the row follows its default as that changes.
  const open = choice ?? initial;
  const anchor = useAnchoredLayoutChange();
  return (
    <div
      className={
        plain
          ? "min-w-0"
          : "min-w-0 border bg-card text-xs " +
            (tone === "card"
              ? "rounded-lg border-border/60"
              : tone === "group"
                ? "rounded-md border-border/40"
                : "rounded-md " +
                  (open ? "border-border/50" : "border-transparent hover:border-border/40"))
      }
    >
      {!plain && (
        <div className="flex min-w-0 items-center">
          {empty ? (
            <div className="flex min-h-8 min-w-0 flex-1 items-center gap-2 py-1.5 pl-7 pr-2">
              {typeof label === "function" ? label(false) : label}
            </div>
          ) : (
            <button
              className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/60"
              type="button"
              aria-expanded={open}
              aria-controls={id}
              data-disclosure={kind}
              onClick={(e) => {
                anchor(e.currentTarget, () => set(!open));
              }}
            >
              <ChevronRight
                aria-hidden
                size={12}
                className={"shrink-0 text-muted-foreground" + (open ? " rotate-90" : "")}
              />
              {typeof label === "function" ? label(open) : label}
            </button>
          )}
          {action && <span className="flex shrink-0 items-center pr-1">{action}</span>}
        </div>
      )}
      <div
        id={id}
        hidden={!plain && !open}
        className={
          plain
            ? "min-w-0 space-y-2"
            : tone === "group"
              ? "min-w-0 space-y-0.5 px-1 pb-1"
              : "min-w-0 space-y-2 px-3 pb-3"
        }
      >
        {!empty && (plain || open) && children}
      </div>
      {!open && preview}
      {foot}
    </div>
  );
}

// The turn owns only the Host-issued continuation and its outstanding read.
// Closing a disclosure can unmount its contents while a page is in flight.
export type PageRoute = { cursor?: string | null; seen: Set<string>; pending?: Promise<void> };
export const TurnPages = createContext<Map<string | undefined, PageRoute> | null>(null);
export function ItemPages({ turnId, parentItemId }: { turnId: string; parentItemId?: string }) {
  const { view, active } = useScope(),
    { t } = useT();
  const routes = useContext(TurnPages)!;
  const { read, phase } = useRead();
  const route = routes.get(parentItemId);
  const load = () =>
    read(
      async () => {
        const target: PageRoute = routes.get(parentItemId) ?? { seen: new Set() };
        routes.set(parentItemId, target);
        if (target.cursor === null) return;
        target.pending ??= view
          .listItems({ turnId, parentItemId, cursor: target.cursor })
          .then((page) => {
            const next = page.nextCursor;
            target.cursor = page.data.length && next && !target.seen.has(next) ? next : null;
            if (next) target.seen.add(next);
          })
          .finally(() => {
            target.pending = undefined;
          });
        await target.pending;
      },
      () => {},
    );
  React.useEffect(() => {
    if (parentItemId && (!routes.has(parentItemId) || routes.get(parentItemId)?.pending))
      void load();
  }, [parentItemId, routes]);
  if (route?.cursor === null || !active()) return null;
  return (
    <button
      type="button"
      className={linkClass}
      data-load-items={parentItemId ?? turnId}
      disabled={phase === "loading"}
      onClick={load}
    >
      {t(
        phase === "loading"
          ? "sessionItems.loading"
          : phase === "error"
            ? "sessionItems.retry"
            : route?.cursor || parentItemId
              ? "sessionItems.more"
              : "sessionItems.load",
      )}
    </button>
  );
}
