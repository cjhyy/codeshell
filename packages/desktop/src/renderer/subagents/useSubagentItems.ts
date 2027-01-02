import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import type { SessionClient, SessionView } from "@cjhyy/code-shell-session-client";
import { useWatchedSession } from "../app/useWatchedSession";
import { workbenchClient } from "../session-connection";
import { linkedAgent, type LinkedAgent, type SubagentSelection } from "./SubagentNavigation";

export function useParentSession(id: string, active: boolean) {
  const client = workbenchClient();
  const observe = useCallback(
    (notify: () => void) => client?.observe(notify) ?? (() => {}),
    [client],
  );
  const selected = useSyncExternalStore(observe, () =>
    client?.selectedSessionId === id ? client.current : undefined,
  );
  // The task inbox can be viewing a parent other than the selected conversation.
  const watch = useWatchedSession(id, active && !selected);
  const view = selected ?? watch.view;
  const hello = useSyncExternalStore(observe, () => client?.hello);
  const incarnation = useSyncExternalStore(observe, () => view?.state.incarnation);
  return {
    client,
    view: hello && incarnation && view?.state.session?.sessionId === id ? view : undefined,
    hello,
    incarnation,
    failure: watch.failure,
    retry: watch.retry,
  };
}

export type Screen = { target: SubagentSelection; list: boolean };
type Page = {
  agent?: LinkedAgent;
  /** The place a list shows. */
  siblings?: { turnId?: string; parentItemId?: string };
  rows: SessionItem[];
  next?: string;
  partial?: boolean;
};
type Result = { page?: Page; error?: string; loading: boolean };

async function resolveAgent(view: SessionView, target: SubagentSelection, current: () => boolean) {
  const { turnId, agentId, childSessionId, parentItemId } = target;
  // An inbox record has a child Session id only. Look up its verified item
  // without assuming the original agent id was reused by the new run.
  if (!turnId && !agentId) {
    const { items, complete } = await view.subAgents();
    if (!current()) return;
    const matches = items.filter(
      (row) => linkedAgent(row) && row.childSessionId === childSessionId,
    );
    // Multiple launches: the record cannot identify a turn.
    return complete && matches.length === 1 ? (matches[0] as LinkedAgent) : undefined;
  }
  if (!turnId || !agentId) return;
  // Revalidate even on a retained dock or an old click after a grant changed.
  const { data } = await view.readItems({ turnId, itemIds: [agentId] });
  const row = data[0];
  return row &&
    linkedAgent(row) &&
    row.parentItemId === parentItemId &&
    row.childSessionId === childSessionId
    ? row
    : undefined;
}

export function useSubagentItems(view: SessionView, screen: Screen) {
  const { target, list } = screen;
  const [result, set] = useState<Result>({ loading: true });
  const [revision, refresh] = useState(0);
  const [cursor, more] = useState<string>();
  const seen = useMemo(() => new Set<string>(), [revision]);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const agent = list ? undefined : await resolveAgent(view, target, () => alive);
      if (!alive) return;
      if (!list && !agent) {
        set({ loading: false });
        return;
      }
      if (!agent) {
        const { parentItemId } = target;
        const siblings = { turnId: parentItemId ? target.turnId : undefined, parentItemId };
        const { items, complete } = await view.subAgents(siblings);
        if (alive)
          set({
            loading: false,
            page: { siblings, rows: items.filter(linkedAgent), partial: !complete },
          });
        return;
      }
      const { turnId, itemId: parentItemId } = agent;
      const page = await view.listItems({ turnId, parentItemId, cursor });
      if (!alive) return;
      const next = page.nextCursor;
      if (next && seen.has(next)) throw Error("Repeated item cursor");
      if (next) seen.add(next);
      const { data } = page;
      set((old) => ({
        loading: false,
        page: { agent, rows: cursor ? [...(old.page?.rows ?? []), ...data] : data, next },
      }));
    };
    set((old) => ({ loading: true, page: old.page }));
    void load().catch((error) => {
      if (alive)
        set({ loading: false, error: error instanceof Error ? error.message : String(error) });
    });
    return () => {
      alive = false;
    };
  }, [view, target, list, cursor, seen]);
  return {
    ...result,
    refresh: () => {
      more(undefined);
      refresh((n) => n + 1);
    },
    more,
  };
}

// SessionView owns live updates and removals. The requested page also covers
// older turns outside the main chat's bounded window. Never move its anchor.
function key(row: { turnId: string; itemId: string }) {
  return JSON.stringify([row.turnId, row.itemId]);
}

function visiblePage(view: SessionView, page: Page): SessionItem[] {
  const { agent } = page;
  const state = view.state;
  const relevant = state.items.filter((i) =>
    agent ? i.turnId === agent.turnId : i.type === "subAgent",
  );
  const current = new Map(relevant.map((i) => [key(i), i]));
  const removed = new Set(state.removed.map(key));
  if (agent) {
    const owner = current.get(key(agent));
    if (
      removed.has(key(agent)) ||
      (owner && (!linkedAgent(owner) || owner.childSessionId !== agent.childSessionId))
    )
      return [];
  }
  const rows = new Map<string, SessionItem>();
  for (const row of page.rows) {
    const id = key(row);
    if (removed.has(id)) continue;
    const live = current.get(id);
    // Text deltas retain the published ordinal until the next watermark.
    const item =
      live &&
      (live.updatedOrdinal > row.updatedOrdinal ||
        (agent && live.updatedOrdinal === row.updatedOrdinal))
        ? live
        : row;
    if (item.parentItemId !== row.parentItemId || (!agent && !linkedAgent(item))) continue;
    rows.set(id, item);
  }
  if (page.siblings) {
    // One started after the list was read.
    const { turnId, parentItemId } = page.siblings;
    for (const item of relevant)
      if (
        linkedAgent(item) &&
        item.parentItemId === parentItemId &&
        (!turnId || item.turnId === turnId) &&
        !removed.has(key(item)) &&
        !rows.has(key(item))
      )
        rows.set(key(item), item);
  }
  if (agent) {
    for (const item of relevant) {
      if (!item.parentItemId || rows.has(key(item))) continue;
      // Include nested pages loaded by the shared Item disclosure. Only
      // append a live tail once the last direct page has been reached.
      if (item.parentItemId === agent.itemId) {
        if (page.next || item.updatedOrdinal <= agent.updatedOrdinal) continue;
      } else if (!rows.has(JSON.stringify([item.turnId, item.parentItemId]))) continue;
      rows.set(key(item), item);
    }
  }
  return [...rows.values()];
}

export function useProcessRows(client: SessionClient, view: SessionView, page?: Page) {
  const store = useMemo(() => {
    const sample = () => (page ? visiblePage(view, page) : []);
    let snapshot = sample();
    return {
      get: () => snapshot,
      subscribe(notify: () => void) {
        const update = () => {
          const rows = sample();
          if (rows.length === snapshot.length && rows.every((row, n) => row === snapshot[n]))
            return;
          snapshot = rows;
          notify();
        };
        const off = client.observe(update);
        update();
        return off;
      },
    };
  }, [client, view, page]);
  return useSyncExternalStore(store.subscribe, store.get);
}
