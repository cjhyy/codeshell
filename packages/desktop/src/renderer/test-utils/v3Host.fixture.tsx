// Shared v3 Host stand-in for migrated tests (copied from
// useTranscriptBuckets.items.test.tsx): real core fold + public v3 schemas,
// several Sessions, paging, changes/reset, items/read, numbered notifications,
// reconnect. UI = real SessionClient + SessionMessages. Test-only.
import { afterEach } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
// Test-only Host stand-in: real fold and public v3 schemas, as scripts/session-items-fixture.
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import {
  sessionHostInitialize,
  sessionHistoryReadMethods,
  sessionV3,
  sessionV3Notifications,
  type SessionV3Method,
  type SessionV3NotificationName,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import {
  SessionClient,
  type Notice,
  type Receiver,
  type SessionTransport,
} from "@cjhyy/code-shell-session-client";
import { ensureMiniDom } from "./renderHook";
import {
  delta,
  done,
  project,
  user,
  type Frame,
} from "../../../scripts/session-items-fixture";
import { SessionMessages } from "../messages/session/SessionMessages";

export const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});

export function props(el: any) {
  return el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!] ?? {};
}
export function all(el: any): any[] {
  return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
}
export function content(el: any): string {
  return el.childNodes?.length
    ? Array.from(el.childNodes).map(content).join("")
    : (el.nodeValue ?? el.textContent ?? "");
}
export function delayed<T = unknown>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
export const turnOf = (frames: Frame[], runId: string) => frames.map((f) => ({ ...f, runId }));
/** A finished conversation turn with its own run id. */
export const exchange = (runId: string, ask: string, answer: string) =>
  turnOf([user(ask, runId), delta(answer), done(answer)], runId);

type Handle = (p: any) => unknown;
type Stream = { frames: Frame[]; incarnation: string };

/**
 * A v3 Host over several Sessions. Every read is computed from the current
 * frames with the real fold. `page` limits the first page (newest turns) and
 * serves older ones through `turns/list`. Notifications follow the published
 * schema, numbered per subscription; `reconnect` binds a new transport.
 */
export async function host(sessions: Record<string, Frame[]>, page?: number) {
  const streams: Record<string, Stream> = {};
  for (const [id, frames] of Object.entries(sessions))
    streams[id] = { frames, incarnation: "stream" };
  const reset = new Set<string>();
  const calls: { method: SessionV3Method; params: any }[] = [];
  const subscriptions = new Map<string, { id: string; n: number }>();
  let serial = 0;
  const opened = (id: string) => {
    const s = streams[id]!;
    const { open } = project(s.frames, id);
    return { ...open, incarnation: s.incarnation };
  };
  const handlers: Partial<Record<SessionV3Method, Handle>> = {
    initialize: (p) =>
      sessionHostInitialize(3, "host", p, sessionHistoryReadMethods, { push: true }, true),
    "session-v2/sessions/open": ({ sessionId, initialTurnsPage }) => {
      const open = opened(sessionId);
      const limit = Math.min(page ?? Infinity, initialTurnsPage?.limit ?? Infinity);
      if (open.turns.length <= limit) return open;
      return { ...open, turns: open.turns.slice(0, limit), backwardsCursor: "desc/" + limit };
    },
    "session-v2/turns/list": ({ sessionId, cursor, limit = 25 }) => {
      const turns = opened(sessionId).turns;
      const start = Number(String(cursor ?? "desc/0").split("/")[1]);
      const data = turns.slice(start, start + limit);
      return {
        data,
        nextCursor: turns.length > start + limit ? "desc/" + (start + limit) : undefined,
      };
    },
    "session-v2/sessions/subscribe": ({ sessionId }) => {
      const sub = { id: "sub" + ++serial, n: 0 };
      subscriptions.set(sessionId, sub);
      return { subscriptionId: sub.id, epoch: "epoch", watermark: opened(sessionId).watermark };
    },
    "session-v2/sessions/unsubscribe": () => ({}),
    "session-v2/sessions/changes": ({ sessionId, since }) => {
      if (reset.has(sessionId)) {
        reset.delete(sessionId);
        return { reset: true, watermark: opened(sessionId).watermark };
      }
      const open = opened(sessionId);
      if (since === open.watermark)
        return { turns: [], items: [], removed: [], next: since, more: false, reset: false };
      const order = (a: any, b: any) =>
        a.updatedOrdinal - b.updatedOrdinal ||
        (a.turnId < b.turnId ? -1 : a.turnId > b.turnId ? 1 : 0) ||
        (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0);
      return {
        turns: open.turns
          .map(({ items: _items, itemsView: _view, ...turn }) => turn)
          .filter((t) => t.updatedOrdinal > since)
          .sort(order),
        items: open.turns
          .flatMap((turn) => turn.items ?? [])
          .filter((i) => i.updatedOrdinal > since)
          .sort(order),
        removed: [],
        next: open.watermark,
        more: false,
        reset: false,
      };
    },
    "session-v2/items/list": ({ sessionId, turnId, parentItemId }) => ({
      data: project(streams[sessionId]!.frames, sessionId).children(turnId, parentItemId),
    }),
    "session-v2/items/read": ({ sessionId, turnId, itemIds }) => ({
      data: opened(sessionId)
        .turns.flatMap((turn) => turn.items ?? [])
        .filter((item) => item.turnId === turnId && itemIds.includes(item.itemId)),
    }),
  };
  let receiver!: Receiver;
  const wire = (): SessionTransport => ({
    listen(r) {
      receiver = r;
      return () => {};
    },
    async request<M extends SessionV3Method>(method: M, raw: any) {
      const params = sessionV3[method].params.parse(raw);
      calls.push({ method, params });
      const handle = handlers[method];
      if (!handle) throw new Error("Unexpected request " + method);
      return sessionV3[method].result.parse(await handle(params)) as SessionV3Result<M>;
    },
  });
  const client = new SessionClient({
    profile: "desktop",
    historyTurns: 80,
    clock: {
      schedule(ms: number) {
        // A failed view plans one spaced read of its own; anything sooner is polling.
        if (ms > 1500) return () => {};
        throw Error("Unexpected polling");
      },
    },
  });
  await client.connect(wire(), "test");
  const send = (sessionId: string, method: SessionV3NotificationName, params: object) => {
    const sub = subscriptions.get(sessionId)!;
    const data = sessionV3Notifications[method].parse({
      subscriptionId: sub.id,
      n: ++sub.n,
      ...params,
    });
    receiver.notice({ method, params: data, epoch: "epoch" } as Notice);
  };
  /** The Host appends frames and pushes every changed row, then a barrier. */
  const append = (sessionId: string, frames: Frame[]) => {
    const s = streams[sessionId]!;
    const before = new Map(
      opened(sessionId).turns.flatMap((t) => (t.items ?? []).map((i) => [i.itemId + t.turnId, i])),
    );
    s.frames = [...s.frames, ...frames];
    const open = opened(sessionId);
    for (const { items, ...turn } of [...open.turns].reverse()) {
      const changed = (items ?? []).filter(
        (i) => JSON.stringify(before.get(i.itemId + i.turnId)) !== JSON.stringify(i),
      );
      if (!changed.length && turn.updatedOrdinal <= open.watermark - frames.length) continue;
      send(
        sessionId,
        turn.status === "inProgress" ? "session-v2/turn/started" : "session-v2/turn/completed",
        { turn },
      );
      for (const item of changed)
        send(
          sessionId,
          item.status === "inProgress" ? "session-v2/item/updated" : "session-v2/item/completed",
          { item },
        );
    }
    send(sessionId, "session-v2/synchronized", { watermark: open.watermark });
  };
  return {
    client,
    wire,
    calls,
    handlers,
    streams,
    send,
    append,
    count: (method: SessionV3Method, sessionId?: string) =>
      calls.filter(
        (c) => c.method === method && (sessionId === undefined || c.params.sessionId === sessionId),
      ).length,
    /** The Host replaces a stream (new incarnation); the next `changes` says reset. */
    replace(sessionId: string, frames: Frame[], incarnation: string) {
      streams[sessionId] = { frames, incarnation };
      reset.add(sessionId);
    },
    subscription: (sessionId: string) => subscriptions.get(sessionId)?.id,
    receiver: () => receiver,
    reconnect: () => client.connect(wire(), "test"),
  };
}

export async function mount(sessions: Record<string, Frame[]>, page?: number, first = "s") {
  ensureMiniDom();
  const h = await host(sessions, page);
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => {
    act(() => root.unmount());
    h.client.dispose();
  });
  await act(async () => {
    root.render(<SessionMessages client={h.client} />);
    await h.client.open(first);
  });
  const find = (key: string, value?: string) =>
    all(el).filter((x) =>
      value === undefined ? props(x)[key] !== undefined : props(x)[key] === value,
    );
  const click = async (key: string, value?: string) => {
    const node = find(key, value)[0];
    if (!node) throw Error("No " + key + " " + value + " in " + content(el));
    await act(async () => {
      props(node).onClick({ currentTarget: node, stopPropagation() {} });
      await tick();
    });
  };
  const button = (label: string) =>
    all(el).find((n) => n.nodeName === "BUTTON" && content(n) === label);
  return {
    ...h,
    el,
    text: () => content(el),
    find,
    click,
    button,
    /** Occurrences of a literal in the rendered chat. */
    times: (literal: string) => content(el).split(literal).length - 1,
    select: (id: string) =>
      act(async () => {
        await h.client.open(id).catch(() => {});
        await tick();
      }),
    act: (fn: () => unknown) =>
      act(async () => {
        await fn();
        await tick();
      }),
  };
}
