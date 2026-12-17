import { expect, test } from "bun:test";
import {
  sessionV3,
  sessionV3Notifications,
  sessionHostInitialize,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
  type SessionDirectoryEntry as Row,
  type SessionV3NotificationName,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, type Receiver } from "./index.js";

const hostId = "host",
  projectId = "project",
  sessionId = "selected";
const address = { hostId, sessionId };
const row: Row = {
  ...address,
  projectId,
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  title: "before",
  titleSource: "custom",
  createdAt: 1,
  lastActivityAt: 2,
  runState: "idle",
  settings: {},
  effective: { model: "standard" },
  pendingApprovals: 0,
  pendingQuestions: 0,
};
const other = { ...row, sessionId: "other", title: "unchanged" };
const renamed = { ...row, title: "receipt" };
const model = { settings: { model: "picked" }, effective: { model: "picked" } };
const meta = { ...address, operationId: "rename", customTitle: "receipt" };
const settings = { ...address, operationId: "choose", model: "picked" };
const opened = (session: Row, watermark = 12, incarnation = "stream") => ({
  session,
  watermark,
  incarnation,
  turns: [
    {
      turnId: "turn-" + watermark,
      ordinal: watermark,
      updatedOrdinal: watermark,
      status: "completed",
      stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
      itemsView: "full",
      items: [],
    },
  ],
  pending: { questions: [], approvals: [] },
});
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function deferred() {
  let resolve!: (v: unknown) => void, reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const denied = () => Object.assign(Error("denied"), { code: -32010 });

async function setup({ push = true, sync = true, offPage = false } = {}) {
  let receiver!: Receiver,
    serial = 0;
  const calls: { name: string; params: any }[] = [];
  const timers: number[] = [];
  const client = new SessionClient({
    profile: "desktop",
    clock: {
      schedule: (ms) => {
        timers.push(ms);
        return () => {};
      },
    },
  });
  function send(method: SessionV3NotificationName, params: object) {
    receiver.notice({ method, params: sessionV3Notifications[method].parse(params) } as Parameters<
      Receiver["notice"]
    >[0]);
  }
  const handlers: Record<string, (p: any) => unknown> = {
    "sessions/open": (p) => opened(p.sessionId === sessionId ? row : other),
    "sessions/updateMeta": () => ({ session: renamed, directoryVersion: 2 }),
    "sessions/updateSettings": () => ({ ...model, directoryVersion: 2 }),
    "sessions/list": () => ({
      hostId,
      projectId,
      sessions: [other],
      directoryVersion: 1,
      nextCursor: "page",
    }),
    "sessions/subscribeDirectory": () => ({
      subscriptionId: "dir",
      epoch: "epoch",
      directoryVersion: 1,
    }),
    "sessions/unsubscribeDirectory": () => ({}),
    "sessions/changes": (p) => ({
      turns: [],
      items: [],
      removed: [],
      next: p.since,
      more: false,
      reset: false,
    }),
    "sessions/subscribe": (p) => {
      const subscriptionId = "sub" + ++serial;
      if (sync) {
        send("session-v2/session/status", {
          subscriptionId,
          n: 1,
          status: {
            sessionId: p.sessionId,
            runState: "waiting",
            pending: {
              questions: [],
              approvals: [{ turnId: "turn-12", itemId: "card", requestId: subscriptionId }],
            },
          },
        });
        send("session-v2/synchronized", { subscriptionId, n: 2, watermark: p.since });
      }
      return { subscriptionId, epoch: "epoch", watermark: 100 };
    },
    "sessions/unsubscribe": () => ({}),
  };
  const connect = () =>
    client.connect(
      {
        listen(r) {
          receiver = r;
          return () => {};
        },
        async request<M extends SessionV3Method>(
          method: M,
          params: SessionV3Params<M>,
        ): Promise<SessionV3Result<M>> {
          sessionV3[method].params.parse(params);
          if (method === "initialize")
            return sessionHostInitialize(
              3,
              hostId,
              params as SessionV3Params<"initialize">,
              ["session-v2/sessions/open", "session-v2/sessions/changes"],
              { push },
              push,
            ) as SessionV3Result<M>;
          const name = method.slice("session-v2/".length);
          calls.push({ name, params });
          return sessionV3[method].result.parse(
            await handlers[name]!(params),
          ) as SessionV3Result<M>;
        },
      },
      "access",
    );
  await connect();
  if (offPage) await client.directory([projectId], { limit: 1 });
  const view = await client.open(sessionId);
  const count = (name: string) => calls.filter((c) => c.name === name).map((c) => c.params);
  const reads = () =>
    count("sessions/open")
      .filter((p) => p.sessionId === sessionId)
      .map((p) => p.initialTurnsPage);
  async function begin(kind: "model" | "title" = "title") {
    const old = deferred(),
      started = deferred();
    handlers["sessions/open"] = () => {
      started.resolve(true);
      return old.promise;
    };
    const writing = kind === "model" ? client.updateSettings(settings) : client.updateMeta(meta);
    await started.promise;
    return { old, writing };
  }
  return { client, handlers, send, view, reads, begin, count, timers, connect };
}
const minimal = { limit: 1, itemsView: "notLoaded" };
for (const transition of ["switch", "refresh", "off page", "before sync", "poll"] as const)
  test("a verified session row follows the cached history across " + transition, async () => {
    const push = transition !== "poll",
      sync = transition !== "before sync";
    const { client, view, handlers, begin, reads, count, timers } = await setup({
      push,
      sync,
      offPage: transition === "off page",
    });
    const { old, writing } = await begin();
    const current = { ...row, title: "current Host value" };
    handlers["sessions/open"] = (p) =>
      p.sessionId === sessionId ? opened(current, 80) : opened(other);
    if (transition === "refresh") await view.refresh();
    else {
      const next = await client.open(other.sessionId);
      expect(next.state.session).toEqual(other);
      const entering = client.open(sessionId);
      expect(client.current?.state.turns[0]?.turnId).toBe("turn-12");
      expect(client.current?.state.watermark).toBe(12);
      await entering;
    }
    const active = client.current!;
    expect(active.state.syncing).toBe(false);
    if (push && sync) {
      await tick();
      expect(active.state.session).toEqual(current);
      expect(active.state.pending?.approvals[0]?.requestId).toBe(
        transition === "refresh" ? "sub2" : "sub3",
      );
    }
    old.resolve(opened(renamed, 99));
    expect(await writing).toEqual({ session: renamed, directoryVersion: 2 });
    await tick();
    expect(active.state.session).toEqual(current);
    expect(active.state.watermark).toBe(12);
    expect(active.state.turns.map((t) => t.turnId)).toEqual(["turn-12"]);
    expect(reads().slice(1)).toEqual([minimal, minimal]);
    await active.refresh();
    expect(active.state.session).toEqual(current);
    expect(count("sessions/list")).toHaveLength(transition === "off page" ? 1 : 0);
    if (push) {
      expect(timers).toEqual([]);
      expect(reads()).toHaveLength(3);
      expect(count("sessions/subscribe").every((p) => p.since === 12)).toBe(true);
    }
  });
test("a model change survives refresh without taking its replayed value or replacing live waiters", async () => {
  const { view, handlers, begin, reads } = await setup();
  const { old, writing } = await begin("model");
  const actual = { ...row, settings: { model: "latest" }, effective: { model: "effective" } };
  handlers["sessions/open"] = () => opened(actual, 81);
  await view.refresh();
  old.reject(denied());
  expect(await writing).toEqual({ ...model, directoryVersion: 2 });
  await tick();
  expect(view.state.session).toEqual(actual);
  expect(view.state.pending?.approvals[0]?.requestId).toBe("sub2");
  expect(view.state.watermark).toBe(12);
  expect(reads().slice(1)).toEqual([minimal, minimal]);
});
test("stable views, completed checks and unrelated watches need no additional open", async () => {
  const { client, view, handlers, begin, reads, count } = await setup();
  const { old, writing } = await begin();
  handlers["sessions/open"] = () => opened(other);
  const side = await client.watch(other.sessionId);
  await side.refresh();
  old.resolve(opened(renamed));
  await writing;
  await view.refresh();
  await view.refresh();
  expect(side.state.session).toEqual(other);
  expect(view.state.session).toEqual(renamed);
  expect(reads()).toHaveLength(2);
  expect(count("sessions/open")).toHaveLength(3);
});

test("several generations can hand off one row without blocking a new selection or doubling checks", async () => {
  const { client, view, handlers, begin, reads, send } = await setup();
  const { old, writing } = await begin();
  const first = deferred(),
    second = deferred();
  handlers["sessions/open"] = () => first.promise;
  await view.refresh();
  send("session-v2/synchronized", { subscriptionId: "sub2", n: 3, watermark: 13 });
  expect(reads()).toHaveLength(3);
  handlers["sessions/open"] = () => second.promise;
  await view.refresh();
  expect(reads()).toHaveLength(4);
  handlers["sessions/open"] = (p) =>
    p.sessionId === sessionId ? opened({ ...renamed, title: "current" }, 400) : opened(other);
  await client.open(other.sessionId);
  const next = await client.open(sessionId);
  await tick();
  expect(next.state.watermark).toBe(13);
  expect(next.state.session?.title).toBe("current");
  old.reject(denied());
  first.resolve(opened({ ...row, title: "old" }, 80, "retired"));
  second.reject(denied());
  await writing;
  await tick();
  expect(next.state.session?.title).toBe("current");
  expect(next.state.pending?.approvals[0]?.requestId).toBe("sub5");
  await next.refresh();
  expect(reads()).toHaveLength(5);
});

for (const source of ["push", "write"] as const)
  test("a newer " + source + " wins over both of the outstanding row reads", async () => {
    const { client, view, handlers, send, begin, reads } = await setup({
      offPage: source === "push",
    });
    const { old, writing } = await begin();
    const fresh = deferred();
    handlers["sessions/open"] = () => fresh.promise;
    await view.refresh();
    const latest = { ...row, title: "newer" };
    if (source === "push")
      send("session-v2/session/upserted", {
        subscriptionId: "dir",
        n: 1,
        session: latest,
        directoryVersion: 4,
      });
    else {
      handlers["sessions/updateMeta"] = () => ({ session: latest, directoryVersion: 4 });
      handlers["sessions/open"] = () => opened(latest);
      await client.updateMeta({ ...meta, operationId: "newer", customTitle: "newer" });
    }
    fresh.resolve(opened(renamed, 250));
    old.resolve(opened(renamed, 300));
    await writing;
    await tick();
    expect(view.state.session).toEqual(latest);
    expect(view.state.watermark).toBe(12);
    await view.refresh();
    expect(reads()).toHaveLength(source === "push" ? 3 : 4);
  });

test("the new check enforces a current denial without dropping a different watch", async () => {
  const { client, view, handlers, begin } = await setup();
  const side = await client.watch(other.sessionId);
  const { old, writing } = await begin();
  const outcome = writing.catch((e) => e);
  const check = deferred();
  handlers["sessions/open"] = () => check.promise;
  await view.refresh();
  check.reject(denied());
  await tick();
  expect(client.current).toBeUndefined();
  expect(view.state.pending).toBeUndefined();
  expect(view.state.turns).toEqual([]);
  old.resolve(opened(renamed));
  expect((await outcome).session).toBeUndefined();
  expect(side.state.session).toEqual(other);
  await expect(client.open(sessionId)).rejects.toThrow();
});

test("retiring a view before reuse cannot revoke its cached history", async () => {
  const { client, handlers, begin, reads } = await setup();
  const { old, writing } = await begin();
  client.close(sessionId);
  old.reject(denied());
  expect(await writing).toEqual({ session: renamed, directoryVersion: 2 });
  handlers["sessions/open"] = () => opened(renamed, 500);
  const opening = client.open(sessionId);
  expect(client.current?.state.watermark).toBe(12);
  const v = await opening;
  await tick();
  expect(v.state.session).toEqual(renamed);
  expect(v.state.watermark).toBe(12);
  expect(reads().slice(1)).toEqual([minimal, minimal]);
});

test("if the old response settles during recovery the replacement still verifies its own row", async () => {
  const { view, handlers, begin, reads } = await setup({ sync: false });
  const { old, writing } = await begin();
  const recovery = deferred();
  handlers["sessions/changes"] = () => recovery.promise;
  handlers["sessions/open"] = () => opened({ ...row, title: "current" });
  const refreshing = view.refresh();
  old.resolve(opened(renamed));
  await writing;
  recovery.resolve({ reset: false, turns: [], items: [], removed: [], more: false, next: 13 });
  await refreshing;
  await tick();
  expect(view.state.session?.title).toBe("current");
  expect(view.state.watermark).toBe(13);
  expect(reads().slice(1)).toEqual([minimal, minimal]);
});

for (const transition of ["unbind", "reset", "reconnect"] as const)
  test("outstanding checks cannot leak through " + transition, async () => {
    const { client, view, handlers, begin, connect, reads } = await setup();
    const { old, writing } = await begin();
    const outcome = writing.catch((e) => e);
    const check = deferred();
    handlers["sessions/open"] = () => check.promise;
    await view.refresh();
    expect(reads()).toHaveLength(3);
    const current = { ...row, title: "next" };
    handlers["sessions/open"] = () =>
      opened(current, 43, transition === "reconnect" ? "stream" : "replacement");
    if (transition === "unbind") {
      client.unbind();
      await connect();
      await client.open(sessionId);
    } else if (transition === "reset") {
      handlers["sessions/changes"] = () => ({ reset: true, watermark: 43 });
      await view.refresh();
    } else await connect();
    check.resolve(opened(renamed, 99));
    old.reject(denied());
    await outcome;
    await tick();
    expect(client.current?.state.session).toEqual(current);
    expect(client.current?.state.watermark).toBe(transition === "reconnect" ? 12 : 43);
    expect(client.current?.state.incarnation).toBe(
      transition === "reconnect" ? "stream" : "replacement",
    );
  });
