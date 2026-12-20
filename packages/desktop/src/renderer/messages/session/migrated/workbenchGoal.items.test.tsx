// Scenarios of the old useWorkbenchFeed.goal.test.tsx (and through it the
// Goal reconciliation of useTranscriptBuckets) without the old renderer
// transcript cache: the workbench starts from an EMPTY transcripts map, as it
// will once the persisted UI projection is gone. Everything else is
// production code: the desktop Session connection and client, the workbench
// feed, the real fold/validation, SessionMessages and GoalBar. Only the Host
// transport and the Goal metadata replies (goalGet) are stand-ins.
// Mapping: docs/todo/session-v2-step6-test-migration/useWorkbenchFeed.goal.test.md
import { afterEach, expect, test } from "bun:test";
import React, { act, useEffect, useReducer, useRef } from "react";
import { createRoot } from "react-dom/client";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports
import { sessionV3, sessionV3Notifications } from "@cjhyy/code-shell-core/session-v2";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import {
  delta,
  done,
  fixture,
  project,
  user,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import { installDesktopSessions } from "../../../session-connection";
import { bucketKey } from "../../../transcripts";
import { mainChatReducer, type MainChatLocalMap } from "../../../app/mainChatLocal";
import type { ActiveGoal } from "../../../types";
import { GoalBar } from "../../../chat/GoalBar";
import { useWorkbenchFeed } from "../../../app/useWorkbenchFeed";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
});

function props(el: any) {
  return el[Object.keys(el).find((key) => key.startsWith("__reactProps$"))!] ?? {};
}
function all(el: any): any[] {
  return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
}
function content(el: any): string {
  return el.childNodes?.length
    ? Array.from(el.childNodes).map(content).join("")
    : (el.nodeValue ?? el.textContent ?? "");
}

const project_ = "p";
const A = "s";
const B = "next";
const cachedA = {
  objective: "Owned deleted cached Goal A 中文",
  goalId: "owned-goal-a-id",
  revision: 7,
  paused: true,
};
const cachedB = { ...cachedA, goalId: "owned-goal-b-id", objective: "Owned cached Goal B" };
const replyOf = (goal: {
  objective: string;
  goalId: string;
  revision: number;
  paused: boolean;
}) => ({
  ok: true,
  goal: goal.objective,
  goalId: goal.goalId,
  revision: goal.revision,
  paused: goal.paused,
});
const empty = { ok: true, goal: null, paused: false };
const goalFrame = (fields: Record<string, unknown>, type = "goal_set"): Frame =>
  ({ type, ...fields }) as Frame;

// Another file in the same process may leave the bridge non-writable.
function installBridge(value: object) {
  Object.defineProperty(window, "codeshell", { configurable: true, writable: true, value });
}

type Reply = { id: string; resolve(value: unknown): void; reject(error: unknown): void };
type Stream = { frames: Frame[]; incarnation: string };

async function mount(initial: Frame[]) {
  ensureMiniDom();
  // The Host's current stream. A Host restart may publish a new incarnation.
  let stream: Stream = { frames: initial, incarnation: "stream" };
  let reset = false;
  const opened = () => {
    const { open } = project(stream.frames);
    return { ...open, incarnation: stream.incarnation };
  };
  let subscriptions = 0;
  const f = await fixture(initial, {
    "session-v2/sessions/open": ({ sessionId }) => {
      const open = opened();
      return { ...open, session: { ...open.session, sessionId } };
    },
    "session-v2/sessions/subscribe": () => ({
      subscriptionId: "sub" + ++subscriptions,
      epoch: "epoch",
      watermark: opened().watermark,
    }),
    "session-v2/sessions/changes": ({ since }) =>
      reset
        ? { reset: true, watermark: opened().watermark }
        : { turns: [], items: [], removed: [], next: since, more: false, reset: false },
  });
  const replies: Reply[] = [];
  const requests: { method: string; params: any }[] = [];
  const errors: string[] = [];
  const busy: [string, boolean][] = [];
  let filesChanged = 0;
  const onFiles = () => filesChanged++;
  window.addEventListener("codeshell:files-changed", onFiles);
  let emit!: (event: any) => void;
  let order = 0;
  let subscription = "";
  const bridge = {
    listen(fn: (event: any) => void) {
      emit = fn;
      return () => {};
    },
  };
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  installBridge({
    sessionV3: bridge,
    goalGet(id: string) {
      const reply = Promise.withResolvers<unknown>();
      replies.push({ id, resolve: reply.resolve, reject: reply.reject });
      return reply.promise;
    },
  });
  const shell = installDesktopSessions(bridge as any, new EventTarget() as any);
  const connect = async () => {
    order = 0;
    emit({
      type: "ready",
      frameGeneration: 1,
      retireSession() {},
      async request(method: keyof typeof sessionV3, raw: unknown) {
        requests.push({ method, params: raw });
        try {
          const params = sessionV3[method].params.parse(raw);
          const handle = (f.handlers as any)[method];
          if (!handle) throw Error("unhandled " + method);
          const result = sessionV3[method].result.parse(await handle(params)) as any;
          if (method === "session-v2/sessions/subscribe") subscription = result.subscriptionId;
          return { ok: true, result };
        } catch (error) {
          errors.push(String(error));
          return { ok: false, code: -32012 };
        }
      },
    });
    await shell.ready();
  };
  const notify = async (method: keyof typeof sessionV3Notifications, body: object) => {
    const params = sessionV3Notifications[method].parse({
      subscriptionId: subscription,
      n: ++order,
      ...body,
    });
    await act(async () => emit({ type: "notice", notice: { method, params, epoch: "epoch" } }));
  };

  const selection = { sessionId: A };
  const steeredIdsRef = { current: new Set<string>() };
  const injectedSteerIdsRef = { current: new Set<string>() };
  const state: { mainChat?: MainChatLocalMap } = {};
  const paused: boolean[] = [];
  // No persisted UI projection: the v3 path keeps no renderer transcript cache.
  const seeded: MainChatLocalMap = {};
  function Workbench() {
    const [mainChat, dispatchMain] = useReducer(mainChatReducer, seeded);
    const mainChatRef = useRef(mainChat);
    // App mirrors the reducer state after commit, exactly like this.
    useEffect(() => {
      mainChatRef.current = mainChat;
    }, [mainChat]);
    state.mainChat = mainChat;
    const { sessionId } = selection;
    const bucket = bucketKey(project_, sessionId);
    const feed = useWorkbenchFeed({
      bucket,
      sessionId,
      projectId: project_,
      pending: false,
      setBusyForKey: (key, value) => busy.push([key, value]),
      queuedInputs: {},
      setQueuedInputs: () => {},
      steeredIdsRef,
      injectedSteerIdsRef,
      mainChatRef,
      dispatchMain,
    });
    const goal = mainChat[bucket]?.activeGoal ?? null;
    return (
      <div>
        {feed.render?.()(0, null, {}) ?? null}
        {goal && (
          <GoalBar
            goal={goal}
            busy={false}
            sessionId={sessionId}
            onPausedChange={(value) => paused.push(value)}
          />
        )}
      </div>
    );
  }
  const node = document.createElement("div");
  const root = createRoot(node);
  cleanups.push(() => {
    act(() => root.unmount());
    shell.dispose();
    f.client.dispose();
    window.removeEventListener("codeshell:files-changed", onFiles);
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  });
  await act(async () => {
    await connect();
    root.render(<Workbench />);
  });
  const settle = () => act(async () => new Promise<void>((resolve) => setImmediate(resolve)));
  await settle();
  expect(errors).toEqual([]);
  expect(shell.client.current?.state.phase).toBe("ready");

  /** What the user sees in the Goal bar, or null when no Goal is shown. */
  const bar = () => {
    const found = all(node).find((el) => props(el)["data-goal-state"] !== undefined);
    return found ? { state: props(found)["data-goal-state"], text: content(found) } : null;
  };
  /** Click the bar's pause/resume control; returns the requested paused value. */
  const togglePause = async () => {
    // No delete handler is passed: the only labelled control without
    // aria-expanded is pause/resume.
    const goalBar = all(node).find((el) => props(el)["data-goal-state"] !== undefined);
    const button = all(goalBar ?? node).find(
      (el) =>
        el.nodeName === "BUTTON" &&
        props(el)["aria-label"] !== undefined &&
        props(el)["aria-expanded"] === undefined,
    );
    if (!button) throw Error("No pause control in " + content(node));
    await act(async () => props(button).onClick());
    return paused.at(-1);
  };
  const answer = async (index: number, value: unknown) => {
    await act(async () => replies[index]!.resolve(value));
    await settle();
  };
  const fail = async (index: number, error: unknown) => {
    await act(async () => replies[index]!.reject(error));
    await settle();
  };
  return {
    client: shell.client,
    node,
    replies,
    requests,
    errors,
    busy,
    files: () => filesChanged,
    bar,
    togglePause,
    answer,
    fail,
    settle,
    notify,
    goal: (id = selection.sessionId): ActiveGoal | null | undefined =>
      state.mainChat?.[bucketKey(project_, id)]?.activeGoal,
    subscribes: () =>
      requests
        .filter((r) => r.method === "session-v2/sessions/subscribe")
        .map((r) => r.params.sessionId),
    cut: () => act(async () => emit({ type: "disconnected" })),
    reconnect: async (next?: Stream) => {
      if (next) {
        stream = next;
        reset = true;
      }
      await act(async () => connect());
      await settle();
      reset = false;
    },
    select: async (sessionId: string) => {
      selection.sessionId = sessionId;
      await act(async () => root.render(<Workbench />));
      await settle();
    },
    /** A Goal item the Host folded after the subscription's watermark. */
    goalItem: (frame: Frame) => {
      const turns = project([...stream.frames, frame]).open.turns;
      const items = turns.flatMap((turn: any) => turn.items ?? []);
      return items.at(-1);
    },
    status: (runState: "idle" | "running" = "idle") =>
      ({
        sessionId: A,
        runState,
        pending: { questions: [], approvals: [] },
        backgroundTasks: [],
      }) as const,
  };
}

const streaming = () => [user("Owned transcript s"), delta("partial answer")];
const completed = () => [user("Owned transcript s"), delta("answer"), done("answer")];
const goalItems = (node: any) =>
  all(node).filter((el) => props(el)["data-item-type"] === "goal").length;

// old 11.1 "a successful empty Goal read clears the cached Goal bar after the feed opens" (DIFFERS)
test("11.1 no Goal bar before the first read; an empty read keeps it absent while the chat keeps its Goal history", async () => {
  const h = await mount([
    ...streaming(),
    goalFrame(cachedA),
    goalFrame({ goalId: cachedA.goalId, revision: 8 }, "goal_cleared"),
  ]);
  expect(h.replies.map((r) => r.id)).toEqual([A]);
  expect(content(h.node)).toContain("Owned transcript s");
  // Observed: without the persisted projection nothing is shown until the read returns.
  expect(h.bar()).toBeNull();
  expect(goalItems(h.node)).toBe(2);
  await h.answer(0, empty);
  expect(h.bar()).toBeNull();
  expect(h.goal()).toBeUndefined();
  expect(content(h.node)).toContain("Owned transcript s");
  expect(h.client.current?.state.incarnation).toBe("stream");
});

// old 11.2
test("11.2 the canonical Goal read restores identity, paused bar and control", async () => {
  const h = await mount(streaming());
  await h.answer(0, replyOf(cachedA));
  expect(h.goal()).toMatchObject(cachedA);
  expect(h.bar()).toMatchObject({ state: "paused" });
  expect(h.bar()?.text).toContain(cachedA.objective);
  expect(await h.togglePause()).toBe(false);
});

// old 11.3 / 11.4: the Host publishes a newer Goal while the first read is pending.
for (const [name, frame, newer] of [
  [
    "11.3 a pending empty read cannot clear a newer Goal identity",
    goalFrame({
      goalId: "owned-new-goal-id",
      revision: 1,
      objective: "New Goal after lookup began",
      paused: false,
    }),
    {
      goalId: "owned-new-goal-id",
      revision: 1,
      objective: "New Goal after lookup began",
      paused: false,
    },
  ],
  [
    "11.4 a pending empty read cannot clear a newer revision of the same Goal",
    goalFrame(
      { ...cachedA, revision: 8, objective: "Edited after lookup began", paused: false },
      "goal_updated",
    ),
    { ...cachedA, revision: 8, objective: "Edited after lookup began", paused: false },
  ],
] as const) {
  for (const order of ["stale-first", "fresh-first"] as const)
    test(`${name} (${order})`, async () => {
      const h = await mount(streaming());
      await h.notify("session-v2/item/completed", { item: h.goalItem(frame) });
      // The chat shows the Host's Goal row at once; the bar follows its read.
      expect(goalItems(h.node)).toBe(1);
      expect(h.replies.map((r) => r.id)).toEqual([A, A]);
      if (order === "stale-first") {
        await h.answer(0, empty);
        expect(h.bar()).toBeNull();
      }
      await h.answer(1, replyOf(newer));
      if (order === "fresh-first") await h.answer(0, empty);
      expect(h.goal()).toMatchObject(newer);
      expect(h.bar()?.text).toContain(newer.objective);
      expect(h.bar()?.state).toBe("active");
      expect(await h.togglePause()).toBe(true);
    });
}

// old 11.4 (second test of that name)
test("11.4 an older revision answer cannot replace the newer revision", async () => {
  const h = await mount(streaming());
  const newer = { ...cachedA, revision: 8, objective: "Edited after lookup began", paused: false };
  await h.notify("session-v2/item/completed", {
    item: h.goalItem(goalFrame(newer, "goal_updated")),
  });
  await h.answer(1, replyOf(newer));
  await h.answer(0, replyOf(cachedA));
  expect(h.goal()).toMatchObject({ revision: 8, paused: false });
  expect(h.bar()?.text).toContain(newer.objective);
});

// old 11.5
test("11.5 a new stream and its Goal survive the old connection's answer", async () => {
  const h = await mount(streaming());
  const fresh = {
    goalId: "owned-new-epoch-goal",
    revision: 1,
    objective: "New epoch Goal",
    paused: false,
  };
  await h.cut();
  await h.reconnect({ frames: [...streaming(), goalFrame(fresh)], incarnation: "stream-2" });
  expect(h.errors).toEqual([]);
  expect(h.client.current?.state.incarnation).toBe("stream-2");
  expect(goalItems(h.node)).toBe(1);
  expect(h.replies.map((r) => r.id)).toEqual([A, A]);
  await h.answer(0, replyOf(cachedA));
  expect(h.bar()).toBeNull();
  await h.answer(1, replyOf(fresh));
  expect(h.goal()).toMatchObject(fresh);
  expect(h.bar()?.text).toContain(fresh.objective);
});

// old 11.6
test("11.6 a new stream protects the same Goal identity and revision from an old empty read", async () => {
  const h = await mount(streaming());
  await h.answer(0, replyOf(cachedA));
  const shown = h.goal();
  await h.notify("session-v2/session/status", { status: h.status("running") });
  expect(h.replies).toHaveLength(2);
  await h.cut();
  await h.reconnect({
    frames: [...streaming(), goalFrame({ ...cachedA, objective: "Same Goal in the new stream" })],
    incarnation: "stream-2",
  });
  expect(h.client.current?.state.incarnation).toBe("stream-2");
  expect(h.replies).toHaveLength(3);
  // The pending read of the old connection answers empty: ignored.
  await h.answer(1, empty);
  expect(h.goal()).toBe(shown);
  expect(h.bar()?.text).toContain(cachedA.objective);
  await h.answer(2, replyOf({ ...cachedA, objective: "Same Goal in the new stream" }));
  expect(h.bar()?.text).toContain("Same Goal in the new stream");
  expect(h.bar()?.state).toBe("paused");
});

// old 11.7
for (const order of ["B-first", "A-first"] as const)
  test(`11.7 a late answer from A cannot reach the newly selected B (${order})`, async () => {
    const h = await mount(streaming());
    await h.select(B);
    expect(h.replies.map((r) => r.id)).toEqual([A, B]);
    expect(h.client.selectedSessionId).toBe(B);
    if (order === "B-first") await h.answer(1, replyOf(cachedB));
    await h.answer(0, replyOf(cachedA));
    if (order === "A-first") {
      expect(h.bar()).toBeNull();
      await h.answer(1, replyOf(cachedB));
    }
    expect(h.goal(B)).toMatchObject({ goalId: cachedB.goalId });
    expect(h.bar()?.text).toContain(cachedB.objective);
    // A's stale answer was not applied to A either.
    expect(h.goal(A)).toBeUndefined();
  });

// old 11.8 / 11.9: a shown Goal, then a second read (status change) that fails.
for (const [label, settle] of [
  ["rejected", (h: any) => h.answer(1, { ok: false, goal: null })],
  ["failed", (h: any) => h.fail(1, new Error("Owned Goal metadata failure"))],
] as const)
  test(`11.${label === "rejected" ? 8 : 9} a ${label} Goal read keeps the shown Goal bar`, async () => {
    const h = await mount(streaming());
    await h.answer(0, replyOf(cachedA));
    await h.notify("session-v2/session/status", { status: h.status("running") });
    expect(h.replies).toHaveLength(2);
    await settle(h);
    expect(h.goal()).toMatchObject(cachedA);
    expect(h.bar()?.text).toContain(cachedA.objective);
    expect(h.replies).toHaveLength(2);
  });

// Reconnection: same Session, same watermark, nothing new from the Host.
const fresh = { ...cachedA, objective: "Read on the new connection", paused: false };
for (const [frames, label] of [
  [streaming, "streaming"],
  [completed, "completed"],
] as const)
  for (const order of ["gap", "late", "fresh-first"] as const)
    test(`reconnect rereads the Goal once (${label}, old answer ${order})`, async () => {
      const h = await mount(frames());
      const initial = h.client.current!.state;
      const busy = [...h.busy];
      const files = h.files();
      const hello = h.client.hello;
      await h.cut();
      // The old connection's answer names a different Goal: never shown.
      if (order === "gap") await h.answer(0, replyOf(cachedA));
      expect(h.replies).toHaveLength(1);
      await h.reconnect();
      expect(h.errors).toEqual([]);
      expect(h.client.hello).not.toBe(hello);
      const now = h.client.current!.state;
      expect(now.phase).toBe("ready");
      expect(now.watermark).toBe(initial.watermark);
      expect(now.turns.at(-1)?.status).toBe(initial.turns.at(-1)?.status);
      expect(h.subscribes()).toEqual([A, A]);
      expect(h.replies.map((r) => r.id)).toEqual([A, A]);
      if (order === "late") await h.answer(0, replyOf(cachedA));
      expect(h.bar()).toBeNull();
      await h.answer(1, replyOf(fresh));
      if (order === "fresh-first") await h.answer(0, replyOf(cachedA));
      expect(h.bar()).toMatchObject({ state: "active" });
      expect(h.bar()?.text).toContain(fresh.objective);
      expect(h.replies).toHaveLength(2);
      expect(h.busy).toEqual(busy);
      expect(h.files()).toBe(files);
      expect(content(h.node)).toContain("Owned transcript s");
    });

test("an empty answer on the new connection clears the Goal after a completed turn", async () => {
  const h = await mount(completed());
  await h.answer(0, replyOf(cachedA));
  expect(h.bar()?.text).toContain(cachedA.objective);
  await h.cut();
  await h.reconnect();
  await h.answer(1, empty);
  expect(h.bar()).toBeNull();
});

test("a failed read on the new connection keeps the Goal and is not retried", async () => {
  const h = await mount(streaming());
  await h.answer(0, replyOf(cachedA));
  await h.cut();
  await h.reconnect();
  expect(h.replies).toHaveLength(2);
  await h.fail(1, new Error("fixture"));
  await h.settle();
  expect(h.bar()?.text).toContain(cachedA.objective);
  expect(h.replies).toHaveLength(2);
});

test("two consecutive reconnections read once each and drop old answers in any order", async () => {
  const h = await mount(streaming());
  for (let i = 0; i < 2; i++) {
    await h.cut();
    await h.reconnect();
    expect(h.client.current?.state.phase).toBe("ready");
  }
  expect(h.errors).toEqual([]);
  expect(h.subscribes()).toEqual([A, A, A]);
  expect(h.replies.map((r) => r.id)).toEqual([A, A, A]);
  await h.answer(1, replyOf(fresh));
  await h.answer(2, replyOf({ ...fresh, objective: "Newest connection", paused: true }));
  await h.answer(0, replyOf(cachedA));
  expect(h.bar()).toMatchObject({ state: "paused" });
  expect(h.bar()?.text).toContain("Newest connection");
  expect(h.replies).toHaveLength(3);
});

test("identical notices on one connection do not multiply Goal reads", async () => {
  const h = await mount(streaming());
  await h.notify("session-v2/session/status", { status: h.status() });
  expect(h.replies).toHaveLength(2);
  for (let i = 0; i < 8; i++) await h.notify("session-v2/session/status", { status: h.status() });
  expect(h.replies).toHaveLength(2);
  await h.answer(0, replyOf(cachedA));
  expect(h.bar()).toBeNull();
  await h.answer(1, replyOf(fresh));
  expect(h.bar()?.text).toContain(fresh.objective);
});

test("no Goal read while offline; the new connection reads the selected Session only", async () => {
  const h = await mount(streaming());
  await h.cut();
  await h.select(B);
  expect(h.replies.map((r) => r.id)).toEqual([A]);
  await h.reconnect();
  expect(h.errors).toEqual([]);
  expect(h.client.selectedSessionId).toBe(B);
  expect(h.replies.map((r) => r.id)).toEqual([A, B]);
  expect(h.subscribes()).toEqual([A, B]);
  await h.answer(0, replyOf(cachedA));
  await h.answer(1, empty);
  expect(h.goal(A)).toBeUndefined();
  expect(h.goal(B)).toBeUndefined();
  expect(h.bar()).toBeNull();
  expect(h.replies).toHaveLength(2);
});

test("a revoked Session ignores its pending Goal read", async () => {
  const h = await mount(streaming());
  await h.notify("session-v2/session/unsubscribed", { sessionId: A, reason: "revoked" });
  await h.settle();
  await h.answer(0, replyOf(cachedA));
  expect(h.goal()).toBeUndefined();
  expect(h.bar()).toBeNull();
  expect(h.replies).toHaveLength(1);
});

// old useTranscriptBuckets: "does not restore stale running status after a live completion during goal lookup"
test("a Goal read pending across a live completion cannot make the Session busy again", async () => {
  const h = await mount(streaming());
  expect(h.busy.at(-1)).toEqual([bucketKey(project_, A), true]);
  const turn = project(completed()).open.turns[0]!;
  const { items, ...row } = turn;
  for (const item of items!) await h.notify("session-v2/item/completed", { item });
  await h.notify("session-v2/turn/completed", { turn: row });
  expect(h.busy.at(-1)).toEqual([bucketKey(project_, A), false]);
  const marks = h.busy.length;
  for (const reply of h.replies.splice(0)) reply.resolve(replyOf(cachedA));
  await h.settle();
  expect(h.busy).toHaveLength(marks);
  expect(h.busy.at(-1)).toEqual([bucketKey(project_, A), false]);
});

// The Goal record itself (not the bar) is the Host's folded item: the
// control state the workbench can rely on without any read.
test("the Session's own Goal rows follow the Host: newest identity, revision and pause", async () => {
  const h = await mount([
    ...streaming(),
    goalFrame(cachedA),
    goalFrame({ ...cachedA, revision: 8, paused: false }, "goal_updated"),
  ]);
  const goals = h.client.current!.state.items.filter(
    (i) => i.type === "goal" && !i.parentItemId,
  ) as any[];
  expect(goals.at(-1)).toMatchObject({
    goalId: cachedA.goalId,
    revision: 8,
    event: "updated",
    objective: { text: cachedA.objective },
    paused: false,
  });
  expect(goalItems(h.node)).toBe(2);
});

// AppQuickChat "restores busy when the remount snapshot contains an unfinished turn" and the
// other snapshot busy cases (see App-main-chat.test.md): busy now follows the Host's turn.
test("opening a Session whose last turn is still in progress marks it busy", async () => {
  const h = await mount(streaming());
  expect(h.busy).toContainEqual([bucketKey(project_, A), true]);
});

test("opening a Session whose last turn completed never marks it busy", async () => {
  const h = await mount(completed());
  expect(h.busy.filter(([, value]) => value)).toEqual([]);
});
