// Scenarios of the old useTranscriptBuckets.goal-null.test.tsx on the v3 read
// path. The old hook restored a cached Goal projection and reconciled it with
// goalGet. On v3 the Session's Goal record is the Host-folded `goal` item
// (journal frames → real fold → SessionClient → SessionMessages); the separate
// Goal bar read is tested with the workbench in workbenchGoal.items.test.tsx.
// Mapping: docs/todo/session-v2-step6-test-migration/useTranscriptBuckets.goal-null.test.md
import { afterEach, expect, test } from "bun:test";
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
import { ensureMiniDom } from "../../../test-utils/renderHook";
import { project, user, type Frame } from "../../../../../scripts/session-items-fixture";
import { SessionMessages } from "../SessionMessages";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});

function props(el: any) {
  return el[Object.keys(el).find((k) => k.startsWith("__reactProps$"))!] ?? {};
}
function all(el: any): any[] {
  return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
}
function content(el: any): string {
  return el.childNodes?.length
    ? Array.from(el.childNodes).map(content).join("")
    : (el.nodeValue ?? el.textContent ?? "");
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

type Handle = (p: any) => unknown;
type Stream = { frames: Frame[]; incarnation: string };

/**
 * A v3 Host over several Sessions. Every read is computed from the current
 * frames with the real fold. `page` limits the first page (newest turns) and
 * serves older ones through `turns/list`. Notifications follow the published
 * schema, numbered per subscription; `reconnect` binds a new transport.
 */
async function host(sessions: Record<string, Frame[]>, page?: number) {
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

async function mount(sessions: Record<string, Frame[]>, page?: number, first = "s") {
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

const A = "owned-goal-a",
  B = "owned-goal-b";
const cachedGoal = {
  objective: "Owned deleted cached Goal A 中文",
  goalId: "owned-goal-a-id",
  revision: 7,
  paused: true,
};
const goal = (fields: object, type = "goal_set"): Frame => ({ type, ...fields }) as Frame;
const opened = (id: string, extra: Frame[] = []) => [
  { ...user(`Owned transcript ${id}`, "u-" + id), sessionId: id },
  goal(
    id === A
      ? cachedGoal
      : { ...cachedGoal, goalId: "owned-goal-b-id", objective: "Owned cached Goal B" },
  ),
  ...extra,
];
/** The Session's current Goal record: its newest top-level goal row. */
const record = (f: { client: SessionClient }) =>
  (f.client.current!.state.items.filter((i) => i.type === "goal" && !i.parentItemId) as any[]).at(
    -1,
  );
const goalRows = (f: { find(k: string, v?: string): any[] }) =>
  f.find("data-item-type", "goal").length;

// old: "successful null clears an old cached Goal after real replay hydration"
test("a Goal the Host cleared is shown as cleared on open; no cached Goal survives", async () => {
  const f = await mount(
    { [A]: opened(A, [goal({ goalId: cachedGoal.goalId, revision: 8 }, "goal_cleared")]) },
    undefined,
    A,
  );
  expect(f.text()).toContain(`Owned transcript ${A}`);
  expect(record(f)).toMatchObject({ event: "cleared", goalId: cachedGoal.goalId });
  expect(f.client.current!.state.incarnation).toBe("stream");
  expect(goalRows(f)).toBe(2);
});

// old: "the same canonical Goal still restores its identity and pause projection"
test("the Host's Goal keeps its identity, revision and pause on open", async () => {
  const f = await mount({ [A]: opened(A) }, undefined, A);
  expect(record(f)).toMatchObject({
    event: "set",
    goalId: cachedGoal.goalId,
    revision: 7,
    paused: true,
    objective: { text: cachedGoal.objective },
  });
  expect(f.text()).toContain("已暂停");
  expect(f.text()).toContain(cachedGoal.objective);
});

// old: "a pending null lookup cannot clear a newer goal identity"
// old: "a pending null lookup cannot clear a newer revision of the same Goal"
for (const [name, frame, expected] of [
  [
    "a newer Goal identity",
    goal({ goalId: "owned-new-goal-id", revision: 1, objective: "New Goal after lookup began" }),
    { goalId: "owned-new-goal-id", revision: 1 },
  ],
  [
    "a newer revision of the same Goal",
    goal({ ...cachedGoal, revision: 8, objective: "Edited after lookup began" }, "goal_updated"),
    { goalId: cachedGoal.goalId, revision: 8 },
  ],
] as const)
  test(`${name} pushed live becomes the current record at once`, async () => {
    const f = await mount({ [A]: opened(A) }, undefined, A);
    await f.act(() => f.append(A, [frame]));
    expect(record(f)).toMatchObject(expected);
    expect(f.text()).toContain((frame as any).objective);
    expect(goalRows(f)).toBe(2);
  });

// old: "a different live epoch and its Goal survive the old lookup"
// old: "a new epoch protects the same Goal identity and revision from an old null"
for (const same of [false, true])
  test(`a new stream ${same ? "with the same Goal identity" : "and its own Goal"} replaces the record; the retired subscription cannot touch it`, async () => {
    const f = await mount({ [A]: opened(A) }, undefined, A);
    const retired = f.subscription(A)!;
    const next = same
      ? { ...cachedGoal, objective: "Same Goal active in the new epoch" }
      : { goalId: "owned-new-epoch-goal", revision: 1, objective: "New epoch Goal" };
    f.replace(A, [{ ...user("again", "u2"), sessionId: A }, goal(next)], "stream-2");
    await f.act(() => f.client.current!.refresh());
    expect(f.client.current!.state.incarnation).toBe("stream-2");
    const shown = record(f);
    expect(shown).toMatchObject({ goalId: next.goalId, revision: next.revision });
    expect(f.text()).toContain(next.objective);
    expect(f.text()).not.toContain(`Owned transcript ${A}`);
    // A clear delivered on the old stream's subscription is ignored.
    const clear = project(
      [...opened(A), goal({ goalId: next.goalId, revision: next.revision }, "goal_cleared")],
      A,
    ).open.turns[0]!.items!.at(-1)!;
    await f.act(() =>
      f.receiver().notice({
        method: "session-v2/item/completed",
        params: sessionV3Notifications["session-v2/item/completed"].parse({
          subscriptionId: retired,
          n: 99,
          item: clear,
        }),
        epoch: "epoch",
      } as Notice),
    );
    expect(record(f)).toEqual(shown);
  });

// old: "a late null from A cannot clear the newly selected B"
test("output for A arriving after B is selected never changes B's Goal", async () => {
  const f = await mount({ [A]: opened(A), [B]: opened(B) }, undefined, A);
  const subA = f.subscription(A)!;
  await f.select(B);
  expect(record(f)).toMatchObject({ goalId: "owned-goal-b-id" });
  const clear = project(
    [...opened(A), goal({ goalId: cachedGoal.goalId, revision: 8 }, "goal_cleared")],
    A,
  ).open.turns[0]!.items!.at(-1)!;
  await f.act(() =>
    f.receiver().notice({
      method: "session-v2/item/completed",
      params: sessionV3Notifications["session-v2/item/completed"].parse({
        subscriptionId: subA,
        n: 99,
        item: clear,
      }),
      epoch: "epoch",
    } as Notice),
  );
  expect(record(f)).toMatchObject({ goalId: "owned-goal-b-id", event: "set" });
  expect(f.text()).toContain("Owned cached Goal B");
  await f.select(A);
  expect(record(f)).toMatchObject({ goalId: cachedGoal.goalId, event: "set" });
});

// old: "a rejected Goal metadata reply does not clear the cached projection"
// old: "a failed Goal metadata read does not clear the cached projection"
for (const kind of ["rejected", "failed"] as const)
  test(`a ${kind} reconcile keeps the Session's Goal rows visible`, async () => {
    const f = await mount({ [A]: opened(A), [B]: opened(B) }, undefined, A);
    await f.select(B);
    f.handlers["session-v2/sessions/changes"] = () => {
      throw kind === "rejected"
        ? Object.assign(Error("rpc"), { code: -32603 })
        : Error("Owned Goal metadata failure");
    };
    await f.select(A);
    expect(f.find("data-phase", "failed")).toHaveLength(1);
    expect(record(f)).toMatchObject({ goalId: cachedGoal.goalId, paused: true });
    expect(f.text()).toContain(cachedGoal.objective);
  });
