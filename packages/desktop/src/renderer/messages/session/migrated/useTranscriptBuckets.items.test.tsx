// Scenarios of the old useTranscriptBuckets.test.tsx (three-stage hydrate:
// local cache → output journal / transcript page → snapshot replay) moved to
// the shared v3 read path: synthetic journal frames → the real core fold →
// SessionClient over a v3 transport → React SessionMessages. Each test names
// the old scenario it replaces; the mapping lives in
// docs/todo/session-v2-step6-test-migration/useTranscriptBuckets.test.md.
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
// The journal the real Engine wrote (test-only).
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import {
  delta,
  done,
  project,
  user,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import {
  outputForwardedInputFixture,
  outputUserInputFixture,
} from "../../../../../../../tests/fixtures/output-journal-user-input.js";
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
function delayed<T = unknown>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const turnOf = (frames: Frame[], runId: string) => frames.map((f) => ({ ...f, runId }));
/** A finished conversation turn with its own run id. */
const exchange = (runId: string, ask: string, answer: string) =>
  turnOf([user(ask, runId), delta(answer), done(answer)], runId);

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

const PREVIOUS = exchange("r1", "Previous conversation", "previous answer");
const EARLIER = exchange("r0", "Earlier conversation", "earlier answer");

// ── old: "explicit recovery ignores old cache and cursors, keeps failure locked, and joins every new page"
test("a replaced history shows only the new stream; output on the retired subscription and a reselect cannot bring back the old one", async () => {
  const f = await mount({
    s: exchange("run", "source-0", "complete-0"),
    other: exchange("o", "Other session", "other answer"),
  });
  expect(f.text()).toContain("complete-0");
  const retired = f.subscription("s")!;
  f.replace("s", exchange("run", "source-1", "complete-1"), "stream-2");
  await f.act(() => f.client.current!.refresh());
  expect(f.client.current!.state.incarnation).toBe("stream-2");
  expect(f.text()).toContain("complete-1");
  expect(f.text()).not.toContain("complete-0");
  expect(f.text()).not.toContain("source-0");
  const restored = f.text();
  // A delivery tagged with the retired subscription is not applied.
  const old = project(exchange("run", "source-0", "OLD"), "s").open.turns[0]!.items!.at(-1)!;
  await f.act(() =>
    f.receiver().notice({
      method: "session-v2/item/completed",
      params: sessionV3Notifications["session-v2/item/completed"].parse({
        subscriptionId: retired,
        n: 99,
        item: old,
      }),
      epoch: "epoch",
    } as Notice),
  );
  expect(f.text()).toBe(restored);
  await f.select("other");
  expect(f.text()).toContain("other answer");
  await f.select("s");
  expect(f.text()).toContain("complete-1");
  expect(f.text()).not.toContain("complete-0");
});

// ── old: "another window's checkpoint retires {active,inactive} cursors and preserves local pending input"
for (const background of [false, true])
  test(`a Host checkpoint replaces the ${background ? "inactive" : "active"} history; a staged input of this window is dropped with the old stream`, async () => {
    const f = await mount({
      s: exchange("run", "question", "answer-0"),
      other: exchange("o", "Other session", "other answer"),
    });
    const key = { hostId: "host", projectId: "p", sessionId: "s", inputId: "local-pending" };
    const staged = f.client.stageInput({
      ...key,
      operationId: "op",
      channel: "native",
      input: { text: "this window's queued input" },
    });
    staged.posted();
    await f.act(() => {});
    expect(f.find("data-optimistic")).toHaveLength(1);
    if (background) await f.select("other");
    f.replace("s", exchange("run", "question", "answer-1"), "stream-2");
    if (background) await f.select("s");
    else await f.act(() => f.client.current!.refresh());
    expect(f.client.current!.state.incarnation).toBe("stream-2");
    expect(f.text()).toContain("answer-1");
    expect(f.text()).not.toContain("answer-0");
    expect(f.find("data-phase", "failed")).toHaveLength(0);
    // Observed (DIFFERS): the replacement stream does not carry the input.
    expect(f.client.current!.state.optimistic).toEqual([]);
    expect(f.text()).not.toContain("this window's queued input");
  });

// ── old: "existing hydration recovers a long prefix and reconnects through the v2 journal without duplicating output"
test("a long streaming reply continues across a reconnect and a resync without a duplicate", async () => {
  const parts = Array.from({ length: 12 }, (_, i) => `${i}汉🙂`);
  const f = await mount({
    s: [user("question", "client"), ...parts.map(delta)],
    other: exchange("o", "Other session", "other answer"),
  });
  expect(f.text()).toContain(parts.join(""));
  expect(f.client.current!.state.turns.at(-1)?.status).toBe("inProgress");
  // Output the Host published while this window was disconnected.
  await f.act(() => f.client.disconnect());
  f.streams.s!.frames.push(
    ...[" A", " B", " C", " D"].map(delta),
    done(parts.join("") + " A B C D"),
  );
  await f.act(() => f.reconnect());
  expect(f.client.current!.state.turns.at(-1)?.status).toBe("completed");
  expect(f.times(parts.join("") + " A B C D")).toBe(1);
  expect(f.find("data-turn-id")).toHaveLength(1);
  // A resync names no Session on v3: every open view reconciles by `changes`.
  const before = f.count("session-v2/sessions/changes", "s");
  f.streams.s!.frames.push(...turnOf([user("again", "client-2"), delta("withheld")], "run-2"));
  await f.act(() => f.receiver().notice({ method: "host/streamResync" } as unknown as Notice));
  expect(f.count("session-v2/sessions/changes", "s")).toBeGreaterThan(before);
  expect(f.text()).toContain("withheld");
  expect(f.times(parts.join("") + " A B C D")).toBe(1);
  expect(f.find("data-turn-id")).toHaveLength(2);
});

// ── old: "joins independent live output exactly once (recent page timing: early | late | after-join)"
for (const when of ["early", "late", "after-join"] as const)
  test(`live output that races the first page is shown exactly once (${when})`, async () => {
    const history = [
      ...exchange("r0", "Older durable request", "older"),
      ...exchange("r1", "Recent saved request", "recent"),
    ];
    const live = turnOf([user("Live request", "live"), delta("Live answer while opening")], "r2");
    ensureMiniDom();
    const f = await mount({ s: [], other: [] }, undefined, "other");
    f.streams.s!.frames = history;
    const gate = delayed();
    const open = f.handlers["session-v2/sessions/open"]!;
    f.handlers["session-v2/sessions/open"] = async (p) => {
      if (when !== "early") await gate.promise;
      // late: the live turn is already in the first page and is pushed again.
      if (when === "late") f.streams.s!.frames = [...history, ...live];
      return open(p);
    };
    let opening!: Promise<unknown>;
    await f.act(() => {
      opening = f.client.open("s").catch(() => {});
    });
    if (when !== "early") {
      expect(f.find("data-phase", "loading")).toHaveLength(1);
      gate.resolve(undefined);
    }
    await f.act(() => opening);
    if (when === "late") {
      // The same rows again, as a notification after the page.
      const turn = project(f.streams.s!.frames, "s").open.turns[0]!;
      const { items, ...row } = turn;
      f.send("s", "session-v2/turn/started", { turn: row });
      for (const item of items!) f.send("s", "session-v2/item/updated", { item });
      await f.act(() => {});
    } else if (when === "early") await f.act(() => f.append("s", live));
    else {
      f.streams.s!.frames = [...history, ...live];
      await f.act(() => f.client.current!.refresh());
      await f.act(() => f.append("s", []));
    }
    const text = f.text();
    for (const literal of [
      "Older durable request",
      "Recent saved request",
      "Live request",
      "Live answer while opening",
    ])
      expect(f.times(literal)).toBe(1);
    expect(text.indexOf("Recent saved request")).toBeLessThan(text.indexOf("Live request"));
  });

// ── old: "existing hydration preserves actual Engine {mode} input display after RAM eviction"
for (const mode of [
  "normal",
  "attachment-only",
  "injected",
  "agent",
  "steer",
  "steer-text",
] as const)
  test(`real Engine ${mode} input is shown from the journal the same way as live`, async () => {
    const fixture = await outputUserInputFixture(mode);
    cleanup.push(fixture.cleanup);
    // What the Host folds: the journal the real Engine wrote, not raw callbacks.
    const frames = readOutputJournal(fixture.sessionRoot, "saved").frames.map(
      // Each journal frame carries the run it was written under.
      (frame) => ({ ...frame.event, runId: frame.runId }),
    ) as unknown as Frame[];
    const f = await mount({ saved: frames }, undefined, "saved");
    const users = f.client
      .current!.state.items.filter((i) => i.type === "userMessage" && !i.parentItemId)
      .map((i: any) => i);
    expect(f.text()).not.toContain("PRIVATE_MACHINE_INPUT");
    if (mode === "injected" || mode === "agent") {
      // Machine input never becomes a visible user bubble.
      expect(users.filter((u) => u.text?.text)).toEqual([]);
      expect(f.find("data-item-type", "userMessage")).toHaveLength(0);
      return;
    }
    const steering = mode === "steer" || mode === "steer-text";
    expect(users).toHaveLength(steering ? 2 : 1);
    const last = users.at(-1)!;
    expect(last.clientMessageId).toBe(steering ? "fixture-steer-client" : "fixture-input");
    if (steering) {
      expect(last.steer).toBe(true);
      expect(last.text.text).toBe(fixture.prompt);
      // The steer is shown inside the running turn, after the first reply.
      expect(new Set(users.map((u) => u.turnId)).size).toBe(1);
      expect(f.find("data-turn-id")).toHaveLength(1);
    } else expect(last.text.text).toBe(fixture.prompt);
    if (fixture.prompt) expect(f.times(fixture.prompt)).toBe(1);
    // Observed (DIFFERS from the old hydrate, which listed both attachments
    // with path, size and mime): the journal records the attachments as
    // unavailable, so the row says so and lists no file.
    expect(last.attachments).toBeUndefined();
    if (mode === "normal" || mode === "attachment-only") {
      expect(last.attachmentsUnavailable).toBe(true);
      expect(f.text()).toContain("附件已不可用");
    } else expect(last.attachmentsUnavailable).toBeUndefined();
    expect(f.text()).not.toContain("notes.txt");
    // Live delivery folds to the same user row as a cold open.
    const g = await mount({ saved: [] }, undefined, "saved");
    await g.act(() => g.append("saved", frames));
    const again = g.client.current!.state.items.filter(
      (i) => i.type === "userMessage" && !i.parentItemId,
    );
    expect(again).toEqual(users);
  });

// ── old: "real child forwarding preserves input origin without changing the parent user feed"
test("input forwarded to a child agent never adds a user message to the parent feed", async () => {
  const forwarded = outputForwardedInputFixture() as unknown as Frame[];
  const f = await mount({
    s: [user("parent question", "parent-submit"), ...forwarded],
  });
  const top = f.client.current!.state.items.filter(
    (i) => i.type === "userMessage" && !i.parentItemId,
  );
  expect(top.map((i: any) => i.text.text)).toEqual(["parent question"]);
  expect(f.times("parent question")).toBe(1);
  expect(f.text()).not.toContain("child guidance");
});

// ── old: "loads history even when a background session_started already created an empty bucket"
test("a notice before the first open does not stand in for history; reselecting reconciles by changes", async () => {
  const f = await mount(
    { s: PREVIOUS, other: exchange("o", "Other session", "x") },
    undefined,
    "other",
  );
  // A status for an unopened Session has no subscription and changes nothing.
  expect(f.subscription("s")).toBeUndefined();
  await f.select("s");
  expect(f.text()).toContain("Previous conversation");
  expect(f.count("session-v2/sessions/open", "s")).toBe(1);
  f.send("s", "session-v2/session/status", {
    status: { sessionId: "s", runState: "idle", pending: { questions: [], approvals: [] } },
  });
  await f.act(() => {});
  expect(f.count("session-v2/sessions/open", "s")).toBe(1);
  await f.select("other");
  await f.select("s");
  expect(f.text()).toContain("Previous conversation");
  // The cached Session is reconciled rather than read again from the start.
  expect(f.count("session-v2/sessions/open", "s")).toBe(1);
  expect(f.count("session-v2/sessions/changes", "s")).toBe(1);
});

// ── old: "preserves live batches during disk, snapshot, and goal reads without replaying the live turn"
// ── old: "retains the snapshot prefix and a first live delta while goal metadata is pending"
test("live deltas extend the streaming reply of the open page once, without replaying it", async () => {
  const f = await mount({
    s: [...PREVIOUS, ...turnOf([user("go", "go"), delta("first")], "live")],
  });
  const item = f.client.current!.state.items.find(
    (i) => i.type === "agentMessage" && i.turnId === "live",
  )!;
  for (const [offset, text] of [
    [5, " second"],
    [12, " third"],
  ] as const)
    await f.act(() =>
      f.send("s", "session-v2/item/agentMessage/delta", {
        turnId: "live",
        itemId: item.itemId,
        offset,
        delta: text,
      }),
    );
  // The streaming renderer rate-limits repaints; let its timer settle.
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(f.times("first second third")).toBe(1);
  expect(f.text()).toContain("Previous conversation");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
  expect(f.count("session-v2/sessions/open")).toBe(1);
  expect(f.count("session-v2/items/read")).toBe(0);
});

// ── old: "recovers a missing stream prefix when a live delta arrives before the subscription snapshot"
test("a live delta for text the window has not seen is repaired by one item read", async () => {
  const f = await mount({ s: turnOf([user("go", "go")], "live") });
  f.streams.s!.frames.push(delta("Snapshot prefix"));
  const item = project(f.streams.s!.frames, "s").open.turns[0]!.items!.find(
    (i) => i.type === "agentMessage",
  )!;
  // The turn is known; its reply is not (published after this barrier). The
  // Host's current row already holds the tail the delta carries.
  f.streams.s!.frames.push(delta(" and live tail"));
  await f.act(() =>
    f.send("s", "session-v2/item/agentMessage/delta", {
      turnId: "live",
      itemId: item.itemId,
      offset: "Snapshot prefix".length,
      delta: " and live tail",
    }),
  );
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(f.count("session-v2/items/read")).toBe(1);
  expect(f.times("Snapshot prefix and live tail")).toBe(1);
});

// ── old: "a cancelled hydration cannot advance the replay cursor after a session switch"
// ── old: "a switched-away recovery completes only its retained raw tail in the background"
test("an open that settles after switching away cannot show its Session; returning shows it complete", async () => {
  const f = await mount(
    {
      s: turnOf([user("go", "go"), delta("prefix"), delta(" and tail")], "recovered"),
      other: exchange("o", "Other session", "other answer"),
    },
    undefined,
    "other",
  );
  const gate = delayed();
  const open = f.handlers["session-v2/sessions/open"]!;
  f.handlers["session-v2/sessions/open"] = async (p) => {
    if (p.sessionId === "s") await gate.promise;
    return open(p);
  };
  let pending!: Promise<unknown>;
  await f.act(() => {
    pending = f.client.open("s").catch((e) => e);
  });
  await f.select("other");
  await f.act(async () => {
    gate.resolve(undefined);
    await pending;
  });
  expect(f.client.selectedSessionId).toBe("other");
  expect(f.text()).toContain("other answer");
  expect(f.text()).not.toContain("prefix");
  expect(f.subscription("s")).toBeUndefined();
  await f.select("s");
  expect(f.times("prefix and tail")).toBe(1);
});

// ── old: "a failed subscription leaves the raw live tail available to a manual retry"
test("a failed subscription shows a retry that brings back everything published since", async () => {
  const f = await mount(
    { other: [], s: turnOf([user("go", "go"), delta("Snapshot prefix")], "r") },
    undefined,
    "other",
  );
  const subscribe = f.handlers["session-v2/sessions/subscribe"]!;
  f.handlers["session-v2/sessions/subscribe"] = () => {
    throw Error("worker connection unavailable");
  };
  await f.select("s");
  expect(f.find("data-phase", "failed")).toHaveLength(1);
  expect(f.text()).not.toContain("worker connection unavailable");
  f.handlers["session-v2/sessions/subscribe"] = subscribe;
  f.streams.s!.frames.push(delta(" and live tail"));
  await f.act(() => props(f.button("重试")).onClick());
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(f.find("data-phase", "failed")).toHaveLength(0);
  expect(f.times("Snapshot prefix and live tail")).toBe(1);
});

// ── old: "a non-revocation snapshot failure is not retried"
// ── old: "allows retrying a failed initial page without a session switch or an automatic loop"
// ── old: "keeps the cache and avoids a retry loop when the authoritative history read fails"
test("a failed first read is shown once with an explicit retry and never loops", async () => {
  const f = await mount({ other: [], s: PREVIOUS }, undefined, "other");
  const open = f.handlers["session-v2/sessions/open"]!;
  let fail = true;
  f.handlers["session-v2/sessions/open"] = (p) => {
    if (fail && p.sessionId === "s") throw Error("Unavailable");
    return open(p);
  };
  await f.select("s");
  expect(f.find("data-phase", "failed")).toHaveLength(1);
  await f.act(() => new Promise((r) => setTimeout(r, 150)));
  expect(f.count("session-v2/sessions/open", "s")).toBe(1);
  fail = false;
  await f.act(() => props(f.button("重试")).onClick());
  expect(f.count("session-v2/sessions/open", "s")).toBe(2);
  expect(f.find("data-phase", "failed")).toHaveLength(0);
  expect(f.times("Previous conversation")).toBe(1);
});

test("a failed reconcile of a cached Session keeps its rows visible with a retry and no loop", async () => {
  const f = await mount({ s: PREVIOUS, other: [] });
  await f.select("other");
  f.handlers["session-v2/sessions/changes"] = () => {
    throw Error("temporarily unavailable");
  };
  await f.select("s");
  expect(f.find("data-phase", "failed")).toHaveLength(1);
  expect(f.text()).toContain("Previous conversation");
  await f.act(() => new Promise((r) => setTimeout(r, 150)));
  expect(f.count("session-v2/sessions/changes", "s")).toBe(1);
});

// ── old: "a journal that is not ready yet is loaded again quietly instead of shown as failed"
test("a registered Session without published output says so, then shows its first answer when pushed", async () => {
  const f = await mount({ s: [] });
  expect(f.find("data-phase", "unpublished")).toHaveLength(1);
  expect(f.find("data-phase", "failed")).toHaveLength(0);
  await f.act(() =>
    f.append("s", turnOf([user("ask", "ask"), delta("first answer")], "first-reply")),
  );
  expect(f.find("data-phase", "unpublished")).toHaveLength(0);
  expect(f.times("first answer")).toBe(1);
});

// ── old: "a journal that never becomes readable is reported only once its retries run out" (DIFFERS)
test("a Session that never publishes stays 'unpublished' — no retries, never shown as failed", async () => {
  const f = await mount({ s: [] });
  await f.act(() => new Promise((r) => setTimeout(r, 300)));
  expect(f.find("data-phase", "unpublished")).toHaveLength(1);
  expect(f.find("data-phase", "failed")).toHaveLength(0);
  expect(f.count("session-v2/sessions/open", "s")).toBe(1);
});

// ── old: "reads only a bounded recent page, then expands history on demand without duplicates"
test("only the newest page is read; 'earlier messages' adds the older turn once, then disappears", async () => {
  const f = await mount({ s: [...EARLIER, ...PREVIOUS] }, 1);
  expect(f.text()).toContain("Previous conversation");
  expect(f.text()).not.toContain("Earlier conversation");
  expect(f.find("data-page", "older")).toHaveLength(1);
  await f.click("data-page", "older");
  expect(f.count("session-v2/turns/list")).toBe(1);
  const text = f.text();
  expect(f.times("Earlier conversation")).toBe(1);
  expect(f.times("Previous conversation")).toBe(1);
  expect(text.indexOf("Earlier conversation")).toBeLessThan(text.indexOf("Previous conversation"));
  expect(f.find("data-page", "older")).toHaveLength(0);
  expect(f.client.current!.state.hasOlder).toBe(false);
});

// ── old: "keeps a live user and assistant while an earlier-page read is pending"
test("a live turn arriving while an earlier page loads stays; a double click reads once", async () => {
  const f = await mount({ s: [...EARLIER, ...PREVIOUS] }, 1);
  const gate = delayed();
  const list = f.handlers["session-v2/turns/list"]!;
  f.handlers["session-v2/turns/list"] = async (p) => {
    await gate.promise;
    return list(p);
  };
  await f.click("data-page", "older");
  expect(props(f.find("data-page", "older")[0]).disabled).toBe(true);
  await f.click("data-page", "older");
  await f.act(() => f.append("s", turnOf([user("New request", "new"), delta("Working")], "live")));
  expect(f.text()).toContain("Working");
  await f.act(async () => {
    gate.resolve(undefined);
  });
  expect(f.count("session-v2/turns/list")).toBe(1);
  const text = f.text();
  const order = ["Earlier conversation", "Previous conversation", "New request", "Working"].map(
    (t) => text.indexOf(t),
  );
  expect(order.every((at) => at >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
});

// ── old: "a failed earlier page preserves the loaded window and can be retried"
test("a failed earlier page keeps the loaded turns and offers a retry that succeeds", async () => {
  const f = await mount({ s: [...EARLIER, ...PREVIOUS] }, 1);
  const list = f.handlers["session-v2/turns/list"]!;
  f.handlers["session-v2/turns/list"] = () => {
    throw Error("Unavailable");
  };
  await f.click("data-page", "older");
  expect(f.text()).toContain("Previous conversation");
  expect(content(f.find("data-page", "older")[0])).toBe("重试");
  f.handlers["session-v2/turns/list"] = list;
  await f.click("data-page", "older");
  expect(f.times("Earlier conversation")).toBe(1);
  expect(f.times("Previous conversation")).toBe(1);
  expect(f.find("data-page", "older")).toHaveLength(0);
});

// ── old: "an older-page result stays in its own bucket after switching conversations"
test("an earlier page that settles after switching never enters the other Session", async () => {
  const f = await mount(
    { s: [...EARLIER, ...PREVIOUS], other: exchange("o", "Other session", "other answer") },
    1,
  );
  const gate = delayed();
  const list = f.handlers["session-v2/turns/list"]!;
  f.handlers["session-v2/turns/list"] = async (p) => {
    await gate.promise;
    return list(p);
  };
  await f.click("data-page", "older");
  await f.select("other");
  await f.act(async () => gate.resolve(undefined));
  expect(f.text()).toContain("Other session");
  expect(f.text()).not.toContain("Earlier conversation");
  expect(f.text()).not.toContain("Previous conversation");
  f.handlers["session-v2/turns/list"] = list;
  await f.select("s");
  expect(f.times("Previous conversation")).toBe(1);
  // Observed: the retired page is not kept for the cached Session.
  expect(f.text()).not.toContain("Earlier conversation");
  await f.click("data-page", "older");
  expect(f.times("Earlier conversation")).toBe(1);
});

// ── old: "starts the snapshot and canonical page reads together and retains the saved user tail"
test("a staged input not yet in history shows after the history, then merges with its real row", async () => {
  const f = await mount({ other: [], s: PREVIOUS }, undefined, "other");
  const key = { hostId: "host", projectId: "p", sessionId: "s", inputId: "saved-input" };
  f.client
    .stageInput({
      ...key,
      operationId: "op",
      channel: "native",
      input: { text: "Saved input waiting for disk" },
    })
    .posted();
  await f.select("s");
  const text = f.text();
  expect(text.indexOf("Previous conversation")).toBeLessThan(
    text.indexOf("Saved input waiting for disk"),
  );
  expect(f.find("data-optimistic")).toHaveLength(1);
  await f.act(() =>
    f.append("s", turnOf([user("Saved input waiting for disk", "saved-input")], "next")),
  );
  expect(f.find("data-optimistic")).toHaveLength(0);
  expect(f.times("Saved input waiting for disk")).toBe(1);
});
