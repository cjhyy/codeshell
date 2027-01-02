import { expect, test } from "bun:test";
import type {
  SessionDirectoryEntry,
  SessionItem,
  SessionTurn,
  SessionV3Method,
  SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { missingReplies, sessionApproval, SessionClient, SessionQueue, type SessionTransport, type Receiver } from "./index.js";

const address = { hostId: "h", sessionId: "s" };
const row: SessionDirectoryEntry = {
  ...address,
  projectId: "p",
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  title: "first",
  titleSource: "custom",
  createdAt: 0,
  lastActivityAt: 1,
  runState: "idle",
  settings: {},
  effective: {},
  pendingQuestions: 0,
  pendingApprovals: 0,
};
const pending = { questions: [], approvals: [] };
const turn: SessionTurn = {
  turnId: "t",
  ordinal: 1,
  updatedOrdinal: 1,
  status: "inProgress",
  stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
  itemsView: "full",
  items: [],
};
const item: SessionItem = {
  turnId: "t",
  itemId: "a",
  source: { channel: "native" },
  ordinal: 1,
  ordinalInFrame: 0,
  updatedOrdinal: 1,
  status: "inProgress",
  type: "agentMessage",
  text: { text: "😀" },
};
const opened = { session: row, incarnation: "inc", watermark: 1, pending, turns: [turn] };
const changes = { reset: false, turns: [], items: [], removed: [], next: 2, more: false };
const key = { ...address, projectId: "p", inputId: "in", operationId: "op" };
const input = { ...key, channel: "native" as const, input: { text: "hello" } };
const accepted = { ...key, status: "accepted" as const, turnId: "t" };
const error = (code: number) => Object.assign(Error("rpc"), { code });
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

class Wire implements SessionTransport {
  receiver!: Receiver;
  calls: { method: string; params: any }[] = [];
  timers = new Set<() => void>();
  retries: number[] = [];
  waits: number[] = [];
  clock = {
    schedule: (ms: number, f: () => void) => {
      if (ms < 1500) {
        this.retries.push(ms);
        queueMicrotask(f);
        return () => {};
      }
      if (ms !== 1500) this.waits.push(ms);
      this.timers.add(f);
      return () => {
        this.timers.delete(f);
      };
    },
  };
  fire() {
    for (const f of [...this.timers]) {
      this.timers.delete(f);
      f();
    }
  }
  listen(r: Receiver) {
    this.receiver = r;
    return () => {
      this.detached = true;
    };
  }
  detached = false;
  sub = 0;
  directory = 0;
  methods = [
    "sessions/open",
    "sessions/changes",
    "sessions/subscribe",
    "sessions/unsubscribe",
    "sessions/list",
    "sessions/subscribeDirectory",
    "sessions/unsubscribeDirectory",
    "sessions/updateSettings",
    "sessions/updateMeta",
    "items/read",
    "items/list",
    "turns/list",
  ];
  hostId = "h";
  push = true;
  handlers: Record<string, (p: any) => any> = {};
  requests(method: string) {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }
  send(name: string, body: object, n: number, id = "sub" + this.sub, epoch = "e") {
    this.receiver.notice({
      method: "session-v2/" + name,
      params: { subscriptionId: id, n, ...body },
      epoch,
    } as Parameters<Receiver["notice"]>[0]);
  }
  async request<M extends SessionV3Method>(name: M, p: any): Promise<SessionV3Result<M>> {
    const method = name.replace("session-v2/", "");
    this.calls.push({ method, params: p });
    const defaults: Record<string, () => any> = {
      initialize: () => ({
        hostId: this.hostId,
        sessionVersion: 3,
        capabilities: {
          methods: this.methods.map((m) => "session-v2/" + m),
          push: this.push,
          maxTurnsPage: 100,
          maxItemsPage: 200,
          ordinaryInput: true,
          inputReceipts: true,
        },
      }),
      "sessions/open": () => ({
        ...opened,
        session: { ...row, hostId: this.hostId, sessionId: p.sessionId },
      }),
      "sessions/subscribe": () => ({
        subscriptionId: "sub" + ++this.sub,
        epoch: "e",
        watermark: 9,
      }),
      "sessions/subscribeDirectory": () => ({
        subscriptionId: "dir" + ++this.directory,
        epoch: "d",
        directoryVersion: 1,
      }),
      "sessions/changes": () => ({ ...changes, next: p.since }),
      "sessions/list": () => ({
        hostId: "h",
        projectId: p.projectId,
        directoryVersion: 1,
        sessions: [row],
      }),
      "items/list": () => ({ data: [] }),
      "sessions/unsubscribe": () => ({}),
      "sessions/unsubscribeDirectory": () => ({}),
    };
    const fn = this.handlers[method] ?? defaults[method];
    if (!fn) throw Error(method);
    return fn(p);
  }
}
async function setup(w = new Wire(), mobile = false) {
  const c = new SessionClient({ clock: w.clock, profile: mobile ? "mobile" : "desktop" });
  await c.connect(w, "device");
  return c;
}

test.each(["ok", "early", "closed", "revoked", "unsupported"])(
  "selection confirmation during a queue read only recovers a missing snapshot (%s)",
  async mode => {
    const wire = new Wire();
    const client = await setup(wire, true);
    const wait = deferred<void>();
    const method = "sessions/queue";
    wire.handlers[method] = async () => {
      await wait.promise;
      if (mode !== "ok" && wire.requests(method).length === 1)
        throw error(mode === "unsupported" ? -32601 : -32010);
      return { ...address, version: 1, generation: "g", paused: false, items: [] };
    };
    const queue = new SessionQueue(client, "s", () => {});
    const pending = [queue.refreshIfMissing(), queue.refreshIfMissing()];
    if (mode === "closed") queue.close();
    if (mode === "revoked") client.revoke("s");
    wait.resolve();
    await Promise.all(pending);
    expect(wire.requests(method).map(p => p.action.kind)).toEqual(
      mode === "early" ? ["read", "read"] : ["read"],
    );
    expect(!!queue.state).toBe(mode === "ok" || mode === "early");
    queue.close();
    client.dispose();
  },
);

test.each(["close", "replace", "revoke"])("queue settlement stays on the original connection after %s", async change => {
  const wire = new Wire();
  const client = new SessionClient({ profile: "desktop", clock: { schedule: () => () => {} } });
  await client.connect(wire, "device");
  const method = "sessions/queue";
  let version = 0;
  const snapshot = () => ({ ...address, version: ++version, generation: "g", paused: false, items: [] });
  wire.handlers[method] = ({ action }) =>
    ({ ...snapshot(), ...(action.kind === "claim" && { token: "t" }) });
  let notifications = 0;
  const queue = new SessionQueue(client, "s", () => notifications++);
  await queue.refresh();
  const finish = await queue.claim("x", "send");
  queue.close();
  const closedAt = notifications;
  const next = new Wire();
  next.handlers[method] = snapshot;
  if (change === "replace") await client.connect(next, "device");
  if (change === "revoke") client.revoke("s");
  if (change === "close") await finish("unconfirmed");
  else await expect(finish("unconfirmed")).rejects.toBeDefined();
  await expect(finish("queued")).rejects.toBeDefined();
  await expect(queue.cancel("x")).rejects.toBeDefined();
  const outcomes = wire.requests(method).flatMap(({ action }) => action.outcome ? [action.outcome] : []);
  expect(outcomes).toEqual(change === "close" ? ["unconfirmed"] : []);
  expect(next.requests(method)).toEqual([]);
  expect(queue.state).toBeUndefined();
  expect(notifications).toBe(closedAt);
  client.dispose();
});

const queueFields = ["waitInfo", "dispatchInfo", "accessInfo"] as const;
test.each([3, 2, 1, 0])(
  "a queue works with a Host that knows %i of its optional fields",
  async (known) => {
    const wire = new Wire();
    const client = await setup(wire);
    const method = "sessions/queue";
    const understood = queueFields.slice(queueFields.length - known);
    wire.handlers[method] = (params) => {
      const unknown = queueFields.some((field) => params[field] && !understood.includes(field));
      if (unknown || (params.action.deliver && known < 3)) throw error(-32602);
      return {
        ...address,
        version: 1,
        generation: "g",
        paused: false,
        items: [],
        ...Object.fromEntries(understood.map((field) => [field, 1])),
      };
    };
    const queue = new SessionQueue(client, "s", () => {});
    await queue.refresh();
    const before = wire.requests(method).length;
    const item = { id: "a", inputId: "a", text: "a" };
    await queue.enqueue(item, undefined, false, "current");
    // Once read, the Host is asked only what it understands, and only once.
    const sent = wire.requests(method).slice(before);
    expect(sent.map(({ action }) => action.deliver)).toEqual([known === 3 ? "current" : undefined]);
    queue.close();
    client.dispose();
  },
);

test("runtime capabilities cannot cross a replaced connection or revoked binding", async () => {
  const w = new Wire();
  const c = await setup(w);
  const read = () => c.runtimeCapabilities({ target: { sessionId: "s" }, model: "example" });
  const reply = deferred<{ hostId: string; capabilities: null }>();
  w.handlers["sessions/runtimeCapabilities"] = () => reply.promise;
  const old = read();
  await c.connect(new Wire(), "another-device");
  reply.resolve({ hostId: "h", capabilities: null });
  await expect(old).rejects.toThrow();
  c.revoke("s");
  await expect(read()).rejects.toThrow();
});

test("bind before subscribe, no checkpoint on reply or partial frame, resume with opaque cursor", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/subscribe"] = () => {
    if (++w.sub === 1) w.send("item/started", { item: { ...item, updatedOrdinal: 2 } }, 1);
    return { subscriptionId: "sub" + w.sub, epoch: "e", watermark: 9 };
  };
  w.handlers["sessions/changes"] = (p) =>
    p.since === 1
      ? { ...changes, next: "cursor", items: [item], more: true }
      : { ...changes, removed: [{ turnId: "t", itemId: "a", removedOrdinal: 2 }] };
  const s = await c.open("s");
  expect(w.requests("initialize")[0].sessionVersions).toEqual([4, 3]);
  expect(w.requests("sessions/open")[0].initialTurnsPage).toEqual({ itemsView: "full", limit: 10 });
  expect(s.state.items).toHaveLength(1);
  expect(s.state.watermark).toBe(1);
  w.send("synchronized", { watermark: 9 }, 3);
  await tick();
  expect(w.requests("sessions/changes").map((p) => p.since)).toEqual([1, "cursor"]);
  expect(w.requests("sessions/subscribe")[1]).toMatchObject({ incarnation: "inc", since: 2 });
  expect(s.state.items).toEqual([]);
  w.send("synchronized", { watermark: 9 }, 1);
  expect(s.state.watermark).toBe(9);
  c.dispose();
  expect(w.detached).toBe(true);
});
test("old page cannot revive a removal, retired reads cannot write after switching", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const slow = deferred<unknown>();
  w.handlers["items/list"] = () => slow.promise;
  const page = s.listItems({ turnId: "t" });
  w.send("item/removed", { turnId: "t", itemIds: ["a"], removedOrdinal: 2 }, 1);
  w.send("synchronized", { watermark: 2 }, 2);
  slow.resolve({ data: [item] });
  await page;
  expect(s.state.items).toEqual([]);
  const late = deferred<unknown>();
  w.handlers["items/read"] = () => late.promise;
  const read = s.readItems({ turnId: "t", itemIds: ["a"] });
  await c.open("other");
  late.resolve({ data: [{ ...item, updatedOrdinal: 4 }], missing: [] });
  await expect(read).rejects.toThrow();
  expect((await c.open("s")).state.items).toEqual([]);
});
test("summary opens lean, expansion requests deferred results and changes subscription", async () => {
  const w = new Wire(),
    c = await setup(w, true),
    s = await c.open("s");
  expect(w.requests("sessions/open")[0].initialTurnsPage).toEqual({
    itemsView: "summary",
    limit: 20,
  });
  expect(w.requests("items/list")).toEqual([]);
  await s.expand("t");
  expect(w.requests("items/list")[0]).toMatchObject({ turnId: "t", deferOutput: true });
  expect(w.requests("sessions/subscribe").at(-1)).toMatchObject({
    view: "summary",
    fullTurnIds: ["t"],
  });
});
test("only a numeric size failure splits reads and preserves repeated missing ids", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.handlers["items/read"] = ({ itemIds: ids }) => {
    if (ids.length > 1 || ids[0] === "big") throw error(-32023);
    return ids[0] === "a" ? { data: [item], missing: [] } : { data: [], missing: ids };
  };
  const result = await s.readItems({ turnId: "t", itemIds: ["a", "b", "a", "b"] });
  expect(result.data).toEqual([item, item]);
  expect(result.missing).toEqual(["b", "b"]);
  await expect(s.readItems({ turnId: "t", itemIds: ["big"] })).rejects.toThrow();
  w.handlers["items/read"] = () => {
    throw error(-32603);
  };
  await expect(s.readItems({ turnId: "t", itemIds: ["a", "b"] })).rejects.toThrow();
  expect(w.requests("items/read")).toHaveLength(9);
});
test("project watch buffers a synchronous update, and an idempotent receipt cannot roll it back", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/subscribeDirectory"] = () => {
    w.send(
      "session/upserted",
      { session: { ...row, title: "new" }, directoryVersion: 2 },
      1,
      "d1",
      "d",
    );
    return { subscriptionId: "d1", epoch: "d", directoryVersion: 1 };
  };
  const d = await c.directory(["p"]);
  expect(w.calls.slice(1, 3).map((x) => x.method)).toEqual([
    "sessions/subscribeDirectory",
    "sessions/list",
  ]);
  w.handlers["sessions/updateMeta"] = () => ({ directoryVersion: 1, session: row });
  await c.updateMeta({ ...address, operationId: "rename", customTitle: null });
  expect(d.rows("p")[0]!.title).toBe("new");
});
test("lost input reply is checked by key, accepted optimistic row yields to real history", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.handlers["sessions/submitInput"] = () => {
    throw Error("lost");
  };
  w.handlers["sessions/getInputReceipt"] = () => accepted;
  await expect(c.submitInput(input)).rejects.toThrow();
  expect(s.state.optimistic[0]?.status).toBe("unknown");
  expect((await c.submitInput(input)).receipt).toEqual(accepted);
  expect(w.requests("sessions/submitInput")).toHaveLength(1);
  w.send(
    "item/completed",
    {
      item: {
        ...item,
        type: "userMessage",
        clientMessageId: "in",
        updatedOrdinal: 2,
        status: "completed",
      },
    },
    1,
  );
  expect(s.state.optimistic).toEqual([]);
});
test("handshake attempts, host and access domains isolate in-flight reads and grants", async () => {
  const w = new Wire(),
    c = await setup(w);
  const s = await c.open("s");
  const hello = deferred<unknown>();
  w.handlers.initialize = () => hello.promise;
  const old = c.connect(w, "device");
  delete w.handlers.initialize;
  await c.connect(w, "device");
  hello.resolve({ sessionVersion: 3, hostId: "late", capabilities: {} });
  await expect(old).rejects.toThrow();
  w.handlers.initialize = () => {
    throw error(-32020);
  };
  await expect(c.connect(w, "device")).rejects.toThrow();
  expect(c.hello?.hostId).toBe("h");
  const slow = deferred<unknown>();
  w.handlers["turns/list"] = () => slow.promise;
  const late = s.listTurns();
  const next = new Wire();
  next.hostId = "h2";
  await c.connect(next, "device");
  slow.resolve({ data: [turn] });
  await expect(late).rejects.toThrow();
  expect(c.current).toBeUndefined();
  await c.open("s");
  w.receiver.unbound();
  expect(c.current?.state.session?.hostId).toBe("h2");
  await c.connect(next, "another");
  expect(c.current).toBeUndefined();
  expect(s.state.items).toEqual([]);
  next.methods = [];
  await c.connect(next, "another");
  await expect(c.open("s")).rejects.toThrow();
  expect(c.current?.state.phase).toBe("failed");
  expect(next.requests("sessions/open")).toHaveLength(1);
});
test("disposed during an offer releases the eventual subscription and ignores its messages", async () => {
  const w = new Wire(),
    c = await setup(w),
    late = deferred<unknown>();
  w.handlers["sessions/subscribe"] = () => late.promise;
  const opening = c.open("s");
  await tick();
  c.dispose();
  late.resolve({ subscriptionId: "late", epoch: "e", watermark: 1 });
  await expect(opening).rejects.toThrow();
  expect(w.requests("sessions/unsubscribe")).toEqual([{ hostId: "h", subscriptionId: "late" }]);
  expect(c.current).toBeUndefined();
});
test("a busy subscription after first publication resumes from the opened watermark", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/open"] = () => ({
    ...opened,
    turns: [],
    watermark: 0,
    incarnation: "blank",
  });
  const view = await c.watch("s");
  w.handlers["sessions/open"] = () => ({ ...opened, watermark: 3 });
  w.handlers["sessions/subscribe"] = () => {
    if (++w.sub === 2) throw error(-32012);
    return { subscriptionId: "sub" + w.sub, epoch: "e", watermark: 7 };
  };
  w.send("session/unsubscribed", { sessionId: "s", reason: "removed" }, 1);
  await tick();
  const attempts = w.requests("sessions/subscribe");
  expect(attempts.map((p) => p.since)).toEqual([0, 3, 3]);
  expect(attempts[2]).toEqual(attempts[1]);
  expect(w.requests("sessions/open")).toHaveLength(2);
  expect(view.state.watermark).toBe(3);
  w.send("item/started", { item: { ...item, ordinal: 4, updatedOrdinal: 4 } }, 1);
  w.send("synchronized", { watermark: 7 }, 2);
  expect(view.state.watermark).toBe(7);
  expect(view.state.items.map((i) => i.itemId)).toEqual(["a"]);
  expect(w.requests("sessions/submitInput")).toHaveLength(0);
  c.dispose();
});
test("a busy subscription has one bounded budget, never retries after revocation or disposal", async () => {
  for (const mode of ["busy", "revoked", "disposed"]) {
    const w = new Wire(),
      c = await setup(w);
    w.handlers["sessions/subscribe"] = () => {
      if (mode === "disposed") c.dispose();
      throw error(mode === "revoked" ? -32010 : -32012);
    };
    await expect(c.open("s")).rejects.toThrow();
    expect(w.requests("sessions/subscribe")).toHaveLength(mode === "busy" ? 4 : 1);
    expect(w.retries).toEqual(mode === "busy" ? [50, 100, 200] : []);
    if (mode === "busy") expect(c.current?.state.phase).toBe("failed");
    else expect(c.current).toBeUndefined();
    c.dispose();
  }
});
test("open and subscribe share a retry budget and no new input is posted", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/open"] = () => {
    if (w.requests("sessions/open").length < 3) throw error(-32012);
    return opened;
  };
  w.handlers["sessions/subscribe"] = () => {
    throw error(-32012);
  };
  await expect(c.open("s")).rejects.toMatchObject({ code: -32012 });
  expect(w.retries).toEqual([50, 100, 200]);
  expect(w.requests("sessions/subscribe")).toHaveLength(2);
  expect(w.requests("sessions/submitInput")).toHaveLength(0);
  c.dispose();
});
test("closing a view cancels its scheduled read and settles the pending watch", async () => {
  const w = new Wire(),
    c = await setup(w);
  let cancelled = false;
  const scheduled = deferred<void>();
  w.clock.schedule = (ms) => {
    expect(ms).toBe(50);
    scheduled.resolve();
    return () => {
      cancelled = true;
    };
  };
  w.handlers["sessions/subscribe"] = () => {
    throw error(-32012);
  };
  const pending = c.watch("s");
  await scheduled.promise;
  c.close("s");
  await expect(pending).rejects.toThrow();
  expect(cancelled).toBe(true);
  expect(w.requests("sessions/subscribe")).toHaveLength(1);
  c.dispose();
});
test("loading, unpublished, first publication, empty and failure are distinct", async () => {
  const w = new Wire(),
    c = await setup(w),
    late = deferred<unknown>();
  w.handlers["sessions/open"] = () => late.promise;
  const opening = c.open("s");
  expect(c.current?.state.phase).toBe("loading");
  late.resolve({ ...opened, turns: [], watermark: 0, incarnation: "blank" });
  const s = await opening;
  expect(s.state.phase).toBe("unpublished");
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [] });
  w.send("session/unsubscribed", { sessionId: "s", reason: "removed" }, 1);
  await tick();
  expect(s.state.incarnation).toBe("inc");
  expect(s.state.phase).toBe("empty");
  w.handlers["sessions/changes"] = () => {
    throw error(-32012);
  };
  await expect(s.refresh()).rejects.toThrow();
  expect(s.state.phase).toBe("failed");
  w.handlers["sessions/changes"] = () => {
    throw error(-32010);
  };
  await expect(s.refresh()).rejects.toThrow();
  expect(c.current).toBeUndefined();
  await expect(c.open("s")).rejects.toThrow();
});
test("a failed view reads again by itself, keeps showing the failure, and stops once it recovers", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/open"] = () => {
    throw error(-32603);
  };
  await expect(c.open("s")).rejects.toThrow();
  const s = c.current!;
  const phases = new Set<string>();
  c.observe(() => phases.add(s.state.phase));
  for (let i = 0; i < 4; i++) {
    w.fire();
    await tick();
  }
  expect([...phases]).toEqual(["failed"]);
  expect(w.waits).toEqual([2000, 5000, 15_000, 30_000, 30_000]);
  delete w.handlers["sessions/open"];
  w.fire();
  await tick();
  expect(s.state.phase).toBe("ready");
  expect(s.state.error).toBeUndefined();
  expect(s.state.pending).toBeDefined();
  expect(w.timers.size).toBe(0);
  c.dispose();
});
test("a failure that asking again cannot change is not repeated", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/open"] = () => {
    throw error(-32023);
  };
  await expect(c.open("s")).rejects.toThrow();
  expect(c.current?.state.phase).toBe("failed");
  expect(w.timers.size).toBe(0);
  c.dispose();
});
test("a polling phone paints durable output without waiting for the pending-action check", async () => {
  const w = new Wire();
  w.push = false;
  const c = await setup(w, true);
  const s = await c.open("s");
  const rowReply = deferred<unknown>();
  const delta = deferred<unknown>();
  w.handlers["sessions/open"] = () => rowReply.promise;
  w.handlers["sessions/changes"] = () => delta.promise;
  const paints: number[] = [];
  c.observe(() => paints.push(s.state.watermark ?? -1));
  w.fire();
  await tick();
  expect(w.requests("sessions/open")).toHaveLength(2);
  expect(w.requests("sessions/changes")).toHaveLength(1);
  delta.resolve({ ...changes, items: [item] });
  await tick();
  expect(paints).toContain(2);
  expect(s.state.items[0]?.itemId).toBe("a");
  expect(s.state.pending).toBeUndefined();
  expect(w.timers.size).toBe(0);
  rowReply.resolve({ ...opened, watermark: 9 });
  await tick();
  expect(s.state.watermark).toBe(2);
  expect(w.timers.size).toBe(1);
  c.dispose();
});

test("a running phone poll counts elapsed time, never overlaps and backs off on error", async () => {
  const w = new Wire();
  w.push = false;
  let time = 0;
  const delays: number[] = [];
  const clock = {
    now: () => time,
    schedule(ms: number, f: () => void) {
      delays.push(ms);
      w.timers.add(f);
      return () => {
        w.timers.delete(f);
      };
    },
  };
  const c = new SessionClient({ clock, profile: "mobile" });
  await c.connect(w, "device");
  const s = await c.open("s");
  const slow = deferred<unknown>();
  w.handlers["sessions/changes"] = () => slow.promise;
  const paints: number[] = [];
  c.observe(() => paints.push(s.state.watermark ?? -1));
  w.fire();
  await tick();
  time += 2000;
  w.fire();
  expect(w.requests("sessions/changes")).toHaveLength(1);
  slow.resolve({ ...changes, items: [item] });
  await tick();
  expect(delays).toEqual([1500, 250]);
  expect(paints).toEqual([2]); // The row is already here. Do not flash the pending cards.
  w.handlers["sessions/changes"] = () => {
    time += 800;
    throw error(-32012);
  };
  w.fire();
  await tick();
  expect(delays).toEqual([1500, 250, 1500]);
  c.dispose();
  expect(w.timers.size).toBe(0);
});

test.each([false, true])(
  "a parallel row denial only revokes its live watch (replaced=%s)",
  async (replaced) => {
    const w = new Wire();
    w.push = false;
    const c = await setup(w, true);
    await c.open("s");
    const rowReply = deferred<void>();
    const delta = deferred<unknown>();
    w.handlers["sessions/changes"] = () => delta.promise;
    w.handlers["sessions/open"] = async () => {
      await rowReply.promise;
      throw error(-32010);
    };
    w.fire();
    await tick();
    if (replaced) {
      c.close("s");
      delete w.handlers["sessions/changes"];
      delete w.handlers["sessions/open"];
      await c.open("s");
    }
    rowReply.resolve();
    await tick();
    expect(c.isRevoked("s")).toBe(!replaced);
    expect(!!c.current).toBe(replaced);
    delta.resolve({ ...changes, items: [item] });
    await tick();
    expect(c.current?.state.watermark).toBe(replaced ? 1 : undefined);
    c.dispose();
  },
);

test("reopening a mobile cache reads pending actions in parallel and fences a late answer", async () => {
  const w = new Wire();
  w.push = false;
  const c = await setup(w, true);
  await c.open("s");
  c.close("s");
  const delta = deferred<unknown>();
  const rowReply = deferred<unknown>();
  w.handlers["sessions/changes"] = () => delta.promise;
  w.handlers["sessions/open"] = () => rowReply.promise;
  const reopening = c.open("s").catch(() => undefined);
  await tick();
  expect(w.requests("sessions/open")).toHaveLength(2);
  expect(w.requests("sessions/changes")).toHaveLength(1);
  c.revoke("s");
  rowReply.resolve(opened);
  delta.resolve({ ...changes, items: [item] });
  await reopening;
  expect(c.current).toBeUndefined();
  expect(w.timers.size).toBe(0);
  c.dispose();
});

test("directory-only push polls once per foreground interval, never overlapping, and refreshes pending", async () => {
  const w = new Wire();
  w.methods = w.methods.filter((m) => m !== "sessions/subscribe");
  const c = await setup(w),
    s = await c.open("s");
  await c.directory(["p"]);
  expect(w.directory).toBe(1);
  expect(w.sub).toBe(0);
  const slow = deferred<unknown>();
  w.handlers["sessions/changes"] = () => slow.promise;
  const waiter = { turnId: "t", itemId: "q", requestId: "r" };
  const q = { ...item, type: "question", itemId: "q", toolCallId: "t1" };
  w.handlers["sessions/open"] = () => ({
    ...opened,
    watermark: 10,
    pending: { questions: [waiter], approvals: [] },
  });
  w.fire();
  w.fire();
  expect(w.requests("sessions/changes")).toHaveLength(1);
  slow.resolve({ ...changes, items: [q] });
  await tick();
  expect(s.state.watermark).toBe(2);
  expect(s.action(s.state.items[0]!)).toEqual(waiter);
  expect(w.requests("sessions/open").at(-1).initialTurnsPage).toEqual({
    itemsView: "notLoaded",
    limit: 1,
  });
  w.receiver.foreground(false);
  w.fire();
  expect(w.timers.size).toBe(0);
  expect(s.action(s.state.items[0]!)).toBeUndefined();
  w.receiver.foreground(true);
  await tick();
  expect(w.requests("sessions/changes")).toHaveLength(2);
  w.methods.push("sessions/subscribe");
  await c.connect(w, "device");
  expect(w.timers.size).toBe(0);
  expect(w.sub).toBe(1);
  w.send("session/status", { status: { sessionId: "s", pending, runState: "idle" } }, 1);
  expect(s.action(s.state.items[0]!)).toBeUndefined();
});
test("session-only push, isolated subscription counters, epoch change and shared resync", async () => {
  const w = new Wire();
  w.methods = w.methods.filter((m) => m !== "sessions/subscribeDirectory");
  const c = await setup(w);
  await c.directory(["p"]);
  const s = await c.open("s"),
    other = await c.watch("other");
  expect(w.directory).toBe(0);
  w.send("synchronized", { watermark: 4 }, 1, "sub1");
  w.send("synchronized", { watermark: 3 }, 1, "sub2");
  w.send("synchronized", { watermark: 9 }, 2, "sub1", "different");
  await tick();
  expect(w.requests("sessions/changes").map((p) => p.since)).toEqual([4]);
  expect(other.state.watermark).toBe(3);
  w.receiver.notice({ method: "host/streamResync", params: { sessionIds: [] } });
  await tick();
  expect(w.requests("sessions/changes").map((p) => p.since)).toEqual([4, 4, 3]);
  expect(w.requests("sessions/list")).toHaveLength(2);
  expect(s.state.watermark).toBe(4);
});
test("remote eviction moves the first view to polling without an eviction loop", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/subscribe"] = () => ({
    subscriptionId: "sub" + ++w.sub,
    epoch: "e",
    watermark: 1,
    ...(w.sub === 5 && { evicted: "s1" }),
  });
  for (let i = 1; i <= 5; i++) await c.watch("s" + i);
  w.send("session/unsubscribed", { sessionId: "s1", reason: "limit" }, 1, "sub1");
  await tick();
  w.fire();
  await tick();
  expect(w.sub).toBe(5);
  expect(w.requests("sessions/changes").map((p) => p.sessionId)).toEqual(["s1", "s1"]);
  c.dispose();
  expect(w.timers.size).toBe(0);
});
test("expired changes cursor restarts from the last barrier, reset and stream change reopen", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  let n = 0;
  w.handlers["sessions/changes"] = () => {
    if (++n === 1) return { ...changes, items: [item], more: true, next: "opaque" };
    if (n === 2) throw error(-32602);
    return changes;
  };
  await s.refresh();
  expect(w.requests("sessions/changes").map((p) => p.since)).toEqual([1, "opaque", 1]);
  expect(s.state.items).toEqual([]);
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 30 });
  await s.refresh();
  expect(s.state.watermark).toBe(1);
  w.handlers["sessions/changes"] = () => {
    throw error(-32021);
  };
  w.handlers["sessions/open"] = () => ({ ...opened, incarnation: "inc2" });
  await s.refresh();
  expect(s.state.incarnation).toBe("inc2");
  w.handlers["sessions/subscribe"] = () => {
    throw error(-32021);
  };
  await expect(s.refresh()).rejects.toThrow();
  expect(w.requests("sessions/open").length).toBeLessThan(6);
});
test("UTF-16 overlaps, missing slices and speculative starts stay out of cached history", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/open"] = (p) => ({
    ...opened,
    session: { ...row, sessionId: p.sessionId },
    turns: [{ ...turn, items: [item] }],
  });
  const s = await c.open("s");
  const delta = (offset: number, delta: string, n: number) =>
    w.send("item/agentMessage/delta", { turnId: "t", itemId: "a", delta, offset }, n);
  delta(0, "😀你", 1);
  delta(2, "你好", 2);
  expect(s.state.items[0]).toMatchObject({ text: { text: "😀你好" } });
  const repair = deferred<unknown>();
  w.handlers["items/read"] = () => repair.promise;
  delta(5, "!", 3);
  w.send("synchronized", { watermark: 3 }, 4);
  expect(s.state.watermark).toBe(1);
  repair.resolve({
    data: [{ ...item, text: { text: "😀你好啊" }, updatedOrdinal: 3 }],
    missing: [],
  });
  await tick();
  expect(s.state.items[0]).toMatchObject({ text: { text: "😀你好啊!" } });
  expect(s.state.watermark).toBe(3);
  w.send("item/started", { item: { ...item, itemId: "provisional", updatedOrdinal: 3 } }, 5);
  expect(s.state.items).toHaveLength(2);
  await c.open("other");
  const cached = c.open("s");
  expect(c.current?.state.items).toMatchObject([{ itemId: "a", text: { text: "😀你好啊" } }]);
  await cached;
});
test("command suppression, cumulative args, patch replacement and definitive completion", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const command = {
    ...item,
    type: "commandExecution" as const,
    toolCallId: "call",
    updatedOrdinal: 2,
  };
  w.send("item/started", { item: command }, 1);
  w.send(
    "item/started",
    {
      item: {
        ...item,
        itemId: "f",
        type: "fileChange",
        files: [{ path: "f", diffDeferred: true }],
        updatedOrdinal: 2,
      },
    },
    2,
  );
  w.send("synchronized", { watermark: 2 }, 3);
  const ref = { turnId: "t", itemId: "a", offset: 0 };
  w.send("item/commandExecution/outputDelta", { ...ref, delta: "文" }, 4);
  w.send(
    "item/commandExecution/outputDelta",
    { ...ref, offset: 1, delta: "", suppressedBytes: 300000 },
    5,
  );
  w.send("item/toolCall/argsDelta", { ...ref, args: { value: { old: 1 } } }, 6);
  w.send("item/toolCall/argsDelta", { ...ref, args: { value: { x: 2 } } }, 7);
  w.send(
    "item/fileChange/patchUpdated",
    { turnId: "t", itemId: "f", path: "f", diff: { text: "diff" } },
    8,
  );
  expect(s.state.items[0]).toMatchObject({ result: { text: "文" }, args: { value: { x: 2 } } });
  expect([...s.state.suppressed.values()]).toEqual([300000]);
  expect(s.state.items[1]).toMatchObject({ files: [{ path: "f", diff: { text: "diff" } }] });
  const final = {
    ...command,
    updatedOrdinal: 4,
    status: "completed" as const,
    result: { text: "ok" },
  };
  w.send("item/completed", { item: final }, 9);
  expect(s.state.items[0]).toEqual(final);
  expect(s.state.suppressed.size).toBe(0);
});
test("range advances by returned UTF-8 bytes and keeps missing and archived separate", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const range = { field: "text" as const, offset: 0, length: 100 };
  w.handlers["items/read"] = (p) => ({
    data: [item],
    missing: [],
    range: p.range.offset
      ? { status: "archived" }
      : { ...range, status: "ok", text: "😀你", totalLength: 11, end: false },
  });
  const { next } = await s.readRange("t", "a", range);
  expect(next?.offset).toBe(7);
  expect((await s.readRange("t", "a", next!)).part.status).toBe("archived");
});
test("turn and child pages sort by first position and binary id; old summary cannot downgrade detail", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const data = ["😀", "\ue001", "x"].map((itemId, i) => ({
    ...item,
    itemId,
    ordinalInFrame: i === 2 ? 0 : 1,
    parentItemId: "parent",
  }));
  w.handlers["items/list"] = () => ({ data, nextCursor: "later", backwardsCursor: "reverse" });
  const p = await s.listItems({ turnId: "t", parentItemId: "parent" });
  expect(p.backwardsCursor).toBe("reverse");
  expect(s.state.items.map((i) => i.itemId)).toEqual(["x", "\ue001", "😀"]);
  w.handlers["turns/list"] = () => ({
    data: [
      { ...turn, turnId: "earlier", ordinal: 0 },
      { ...turn, itemsView: "summary", items: [item] },
    ],
    backwardsCursor: "rev",
  });
  w.handlers["items/read"] = () => ({ data: [{ ...item, text: { text: "whole" } }], missing: [] });
  await s.readItems({ turnId: "t", itemIds: ["a"] });
  await s.listTurns({ sortDirection: "asc" });
  expect(s.state.turns.map((t) => t.turnId)).toEqual(["earlier", "t"]);
  expect(s.state.items[0]).toMatchObject({ text: { text: "whole" } });
});
test("LRU and authority invalidation survive late pages, including a directory request in flight", async () => {
  const w = new Wire(),
    c = await setup(w);
  for (let i = 1; i <= 9; i++) await c.open("s" + i);
  await c.open("s2");
  expect(w.requests("sessions/changes").length).toBe(1);
  await c.open("s1");
  expect(w.requests("sessions/open").length).toBe(10);
  const late = deferred<unknown>();
  w.handlers["sessions/list"] = () => late.promise;
  const opening = c.directory(["p"]);
  await tick();
  w.receiver.notice({ method: "session-v2/accessRevoked", params: { sessionId: "s1" } });
  late.resolve({
    hostId: "h",
    projectId: "p",
    directoryVersion: 1,
    sessions: [{ ...row, sessionId: "s1" }],
  });
  const d = await opening;
  expect(d.rows("p")).toEqual([]);
  expect(c.current).toBeUndefined();
});
test("a global sequence cannot become a project version; old directory pages and removals are fenced", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/subscribeDirectory"] = () => ({
    subscriptionId: "all",
    directoryVersion: 400,
    epoch: "d",
  });
  w.handlers["sessions/list"] = (p) => ({
    hostId: "h",
    projectId: p.projectId,
    directoryVersion: 2,
    sessions: p.projectId === "p" ? [row] : [],
    nextCursor: "old",
  });
  const d = await c.directory(["p", "q"]);
  const late = deferred<unknown>();
  w.handlers["sessions/list"] = () => late.promise;
  const page = d.next("p");
  w.send(
    "session/upserted",
    { session: { ...row, title: "later" }, directoryVersion: 401 },
    1,
    "all",
    "d",
  );
  w.send(
    "session/upserted",
    { session: { ...row, sessionId: "q1", projectId: "q" }, directoryVersion: 401 },
    2,
    "all",
    "d",
  );
  late.resolve({ hostId: "h", projectId: "p", directoryVersion: 2, sessions: [row] });
  await page;
  expect(d.version("p")).toBe(2);
  expect(d.rows("p")[0]?.title).toBe("later");
  w.send("session/removed", { hostId: "h", sessionId: "s", directoryVersion: 402 }, 3, "all", "d");
  expect(d.rows("p")).toEqual([]);
  expect(d.rows("q")).toHaveLength(1);
  w.send(
    "session/upserted",
    { session: { ...row, archivedAt: 0 }, directoryVersion: 403 },
    4,
    "all",
    "d",
  );
  expect(d.rows("p")).toEqual([]);
});
test("accepted history before a delayed receipt never duplicates; disconnect only queries receipts", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const late = deferred<unknown>();
  w.handlers["sessions/submitInput"] = () => late.promise;
  const request = c.submitInput(input);
  expect(s.state.optimistic).toHaveLength(1);
  w.send(
    "item/completed",
    { item: { ...item, type: "userMessage", clientMessageId: "in", updatedOrdinal: 2 } },
    1,
  );
  w.send("synchronized", { watermark: 2 }, 2);
  expect(s.state.optimistic).toEqual([]);
  w.receiver.disconnected();
  w.handlers["sessions/getInputReceipt"] = () => accepted;
  await c.connect(w, "device");
  late.resolve({ receipt: accepted });
  await expect(request).rejects.toThrow();
  expect((await c.submitInput(input)).receipt).toEqual(accepted);
  expect(w.requests("sessions/submitInput")).toHaveLength(1);
  expect(w.requests("sessions/getInputReceipt")).toEqual([key]);
});
test("same-tick deliveries at both sides of the subscribe promise keep their order", async () => {
  const w = new Wire(),
    c = await setup(w);
  const ready = deferred<unknown>();
  w.handlers["sessions/subscribe"] = () => ready.promise;
  const opening = c.open("s");
  await tick();
  w.send("item/updated", { item: { ...item, updatedOrdinal: 2 } }, 1, "early");
  ready.resolve({ subscriptionId: "early", epoch: "e", watermark: 2 });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  w.send("synchronized", { watermark: 2 }, 2, "early");
  const view = await opening;
  expect(view.state.watermark).toBe(2);
  expect(view.state.items).toHaveLength(1);
  expect(w.requests("sessions/changes").length).toBe(0);
});
test("settings preserve null vs omission and newer project writes fence a late page", async () => {
  const w = new Wire(),
    c = await setup(w);
  const d = await c.directory(["p"]);
  const late = deferred<unknown>();
  w.handlers["sessions/list"] = () => late.promise;
  const refresh = d.refresh();
  await tick();
  const patch = { ...address, operationId: "clear", permission: null };
  w.handlers["sessions/updateSettings"] = () => ({
    settings: {},
    effective: { permission: "default" },
    directoryVersion: 4,
  });
  await c.updateSettings(patch);
  expect(w.requests("sessions/updateSettings")).toEqual([patch]);
  late.resolve({ hostId: "h", projectId: "p", directoryVersion: 2, sessions: [row] });
  await refresh;
  expect(d.rows("p")[0]?.effective).toEqual({ permission: "default" });
});
test("reset preserves anchor and expansion on the same stream and drops both on replacement", async () => {
  const w = new Wire(),
    c = new SessionClient({ clock: w.clock, profile: "mobile", historyTurns: 2 });
  await c.connect(w, "device");
  const t = (n: number) => ({ ...turn, turnId: "t" + n, ordinal: n, updatedOrdinal: n });
  w.handlers["sessions/open"] = () => ({
    ...opened,
    turns: [t(4)],
    watermark: 4,
    backwardsCursor: "three",
  });
  w.handlers["turns/list"] = (p) =>
    p.cursor === "three" ? { data: [t(3)], nextCursor: "two" } : { data: [t(2), t(1)] };
  const s = await c.open("s");
  await s.older();
  s.setAnchor({ turnId: "t3" });
  await s.older();
  expect(s.state.turns.map((t) => t.turnId)).toContain("t3");
  expect(s.state.evicted).toBe(true);
  await s.expand("t3");
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 99 });
  await s.refresh();
  expect(s.state.turns.map((t) => t.turnId)).toContain("t3");
  expect(s.state.expanded).toEqual(["t3"]);
  w.handlers["sessions/open"] = () => ({ ...opened, incarnation: "replacement" });
  await s.refresh();
  expect(s.state.anchor).toBeUndefined();
  expect(s.state.expanded).toEqual([]);
});
test("recovery never turns a summary into an eager list of tool bodies", async () => {
  const w = new Wire();
  w.push = false;
  const c = await setup(w, true),
    s = await c.open("s");
  w.handlers["sessions/changes"] = () => ({
    ...changes,
    items: [{ ...item, type: "toolCall", result: { text: "detail" } }],
  });
  w.fire();
  await tick();
  // The step has its place and state in the folded turn, without what it returned.
  expect(s.state.items).toHaveLength(1);
  expect(s.state.items[0]).toMatchObject({ itemId: "a", type: "toolCall", status: "inProgress" });
  expect(s.state.items[0]).not.toHaveProperty("result");
  expect(w.requests("items/list")).toEqual([]);
  expect(w.requests("items/read")).toEqual([]);
  c.dispose();
});
test("disconnect discards a late poll and a page from an earlier incarnation", async () => {
  const w = new Wire();
  w.push = false;
  const c = await setup(w),
    s = await c.open("s");
  const poll = deferred<unknown>(),
    page = deferred<unknown>();
  w.handlers["sessions/changes"] = () => poll.promise;
  w.handlers["items/list"] = () => page.promise;
  w.fire();
  const late = s.listItems();
  w.receiver.disconnected();
  const next = new Wire();
  next.handlers["sessions/changes"] = () => {
    throw error(-32021);
  };
  next.handlers["sessions/open"] = () => ({ ...opened, incarnation: "new" });
  await c.connect(next, "device");
  poll.resolve({ ...changes, items: [item] });
  page.resolve({ data: [item] });
  await expect(late).rejects.toThrow();
  await tick();
  expect(s.state.incarnation).toBe("new");
  expect(s.state.items).toEqual([]);
  expect(s.state.watermark).toBe(1);
});
test("a summary preview with a real offset gap repairs once and never splices over missing characters", async () => {
  const w = new Wire(),
    c = await setup(w, true);
  w.handlers["sessions/open"] = () => ({
    ...opened,
    turns: [
      {
        ...turn,
        itemsView: "summary",
        items: [{ ...item, text: { text: "A", truncated: true, totalLength: 4 } }],
      },
    ],
  });
  w.handlers["items/read"] = () => ({ data: [{ ...item, text: { text: "ABCD" } }], missing: [] });
  const s = await c.open("s");
  w.send("item/agentMessage/delta", { turnId: "t", itemId: "a", delta: "EF", offset: 4 }, 1);
  await tick();
  expect(w.requests("items/read").length).toBe(1);
  expect(s.state.items[0]).toMatchObject({ text: { text: "ABCDEF" } });
});
test("waiter snapshots cannot authorize after reconnect even when the item is unchanged", async () => {
  const w = new Wire(),
    c = await setup(w);
  const request = { requestId: "r", itemId: "q", turnId: "t" };
  const pending = { questions: [], approvals: [request] };
  w.handlers["sessions/open"] = () => ({
    ...opened,
    pending,
    turns: [
      {
        ...turn,
        items: [{ ...item, itemId: "q", type: "approval", requestId: "r", status: "waiting" }],
      },
    ],
  });
  const s = await c.open("s"),
    old = s.state.items[0]!;
  expect(s.action(old)).toEqual(request);
  w.receiver.disconnected();
  expect(s.action(old)).toBeUndefined();
  await c.connect(w, "device");
  w.send("session/status", { status: { sessionId: "s", runState: "waiting", pending } }, 1);
  expect(s.action(old)).toBeUndefined();
  expect(s.action(s.state.items[0]!)).toEqual(request);
});
test("a receipt confirmed independently or real history prevents a new send", async () => {
  const w = new Wire(),
    c = await setup(w);
  await c.open("s");
  w.handlers["sessions/getInputReceipt"] = () => accepted;
  await c.getInputReceipt(key);
  expect((await c.submitInput(input)).receipt).toEqual(accepted);
  expect(w.requests("sessions/submitInput")).toEqual([]);
});
test.each(["missing", "accepted", "unknown", "released"])(
  "manual queue retry needs its own claim and a final missing receipt: %s", async proof => {
    const wire = new Wire();
    const client = await setup(wire);
    const work = { ...key, channel: "work" as const, input: { task: "hello" } };
    const submit = "sessions/submitInput";
    const missing = { ...key, status: "missing" };
    wire.handlers[submit] = () => ({ receipt: { ...key, status: "unknown" } });
    wire.handlers["sessions/getInputReceipt"] = () => missing;
    await client.submitInput(work);
    wire.handlers["sessions/queue"] = ({ action }) => ({
      ...address, version: 1, generation: "g", paused: false,
      token: action.kind === "claim" ? "held" : undefined,
      items: [{ id: "draft", mine: true, inputId: key.inputId, text: "hello",
        status: action.kind === "retry" ? "queued" : "unconfirmed" }],
    });
    const fence = { id: "draft", generation: "g", expected: 0 };
    await client.queue("s", { kind: "retry", ...fence });
    await client.submitInput(work);
    expect(wire.requests(submit)).toHaveLength(1);
    await client.queue("s", { kind: "claim", ...fence, mode: "send" });
    if (proof === "released") await client.queue("s", {
      kind: "resolve", id: "draft", generation: "g", token: "held", outcome: "unconfirmed",
    });
    wire.handlers["sessions/getInputReceipt"] = () => proof === "accepted" ? accepted :
      proof === "unknown" ? { ...key, status: "unknown" } : missing;
    const result = await client.submitInput(work);
    expect(result.receipt.status).toBe(proof === "accepted" ? "accepted" : "unknown");
    await client.submitInput(work);
    expect(wire.requests(submit)).toHaveLength(proof === "missing" ? 2 : 1);
    client.dispose();
  },
);

test("a missing work receipt after handoff is not permission to replay the input", async () => {
  const w = new Wire();
  const c = await setup(w);
  await c.open("s");
  const work = { ...key, channel: "work" as const, input: { task: "hello" } };
  w.handlers["sessions/submitInput"] = () => ({ receipt: { ...key, status: "unknown" } });
  await c.submitInput(work);
  w.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "missing" });
  const repeats = await Promise.all([c.submitInput(work), c.submitInput(work)]);
  expect(repeats.map(r => r.receipt.status)).toEqual(["unknown", "unknown"]);
  expect(c.current?.state.optimistic.map(i => i.status)).toEqual(["unknown"]);
  w.handlers["sessions/getInputReceipt"] = () => accepted;
  expect((await c.submitInput(work)).receipt).toEqual(accepted);
  expect(w.requests("sessions/submitInput")).toHaveLength(1);
  c.dispose();
});

test("retry requires a missing receipt; repeated unknown and pending sends are not sent again", async () => {
  const w = new Wire(),
    c = await setup(w);
  await c.open("s");
  const late = deferred<unknown>();
  w.handlers["sessions/submitInput"] = () => late.promise;
  const first = c.submitInput(input),
    second = c.submitInput(input);
  late.resolve({ receipt: { ...key, status: "unknown" } });
  await Promise.all([first, second]);
  w.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "unknown" });
  await c.submitInput(input);
  expect(w.requests("sessions/submitInput")).toHaveLength(1);
  w.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "missing" });
  w.handlers["sessions/submitInput"] = () => ({ receipt: accepted });
  await Promise.all([c.submitInput(input), c.submitInput(input)]);
  expect(w.requests("sessions/submitInput")).toHaveLength(2);
  expect(c.current?.state.optimistic.map((i) => i.status)).toEqual(["accepted"]);
});
test("an expired turns cursor reopens safely; an old view cannot trigger a read or alter expanded ids", async () => {
  const w = new Wire(),
    c = await setup(w, true),
    s = await c.open("s");
  w.handlers["turns/list"] = () => {
    throw error(-32602);
  };
  w.handlers["sessions/open"] = () => ({ ...opened, incarnation: "replacement" });
  await expect(s.listTurns({ cursor: "expired" })).rejects.toThrow();
  expect(s.state.incarnation).toBe("replacement");
  c.close("s");
  await expect(s.expand("t")).rejects.toThrow();
  expect(s.state.expanded).toEqual([]);
});
test("a current turn survives the historical byte budget; the retained view reports eviction", async () => {
  const w = new Wire(),
    c = new SessionClient({ clock: w.clock, profile: "desktop", historyBytes: 1200 });
  await c.connect(w, "device");
  const s = await c.open("s");
  s.setAnchor({ turnId: "t", itemId: "a" });
  w.handlers["items/list"] = () => ({
    data: [
      item,
      ...Array.from({ length: 8 }, (_, i) => ({
        ...item,
        itemId: "i" + i,
        text: { text: "字".repeat(250) },
      })),
    ],
  });
  await s.listItems({ turnId: "t" });
  expect(s.state.evicted).toBe(true);
  expect(s.state.items.map((i) => i.itemId)).toContain("a");
  expect(s.state.items.length).toBeLessThan(3);
});
test("a directory gap and resync both re-subscribe before new pages; an old watch is ignored", async () => {
  const w = new Wire(),
    c = await setup(w);
  const d = await c.directory(["p"]);
  w.send("session/removed", { hostId: "h", sessionId: "s", directoryVersion: 3 }, 2, "dir1", "d");
  await tick();
  w.receiver.notice({ method: "host/streamResync", params: { sessionIds: [] } });
  await tick();
  w.send("session/removed", { hostId: "h", sessionId: "s", directoryVersion: 3 }, 1, "dir1", "d");
  expect(w.directory).toBe(3);
  expect(
    w.calls
      .filter((a) => a.method === "sessions/list" || a.method === "sessions/subscribeDirectory")
      .map((a) => a.method),
  ).toEqual(Array(3).fill(["sessions/subscribeDirectory", "sessions/list"]).flat());
  expect(d.rows("p")).toEqual([row]);
  d.close();
  expect(w.requests("sessions/unsubscribeDirectory")).toHaveLength(3);
});
test("a collapsed turn keeps every top-level text, errors and pending children", async () => {
  const w = new Wire(),
    c = await setup(w, true),
    s = await c.open("s");
  const items = [
    item,
    { ...item, itemId: "b", ordinalInFrame: 1 },
    { ...item, itemId: "e", ordinalInFrame: 2, type: "notice", level: "error" },
    {
      ...item,
      itemId: "c",
      ordinalInFrame: 3,
      parentItemId: "p",
      type: "question",
      status: "waiting",
    },
  ];
  w.handlers["sessions/changes"] = () => ({ ...changes, items });
  await s.refresh();
  expect(s.state.visibleItems.map((i) => i.itemId)).toEqual(["a", "b", "e", "c"]);
  const final = { ...turn, status: "completed", finalAgentItemId: "a", updatedOrdinal: 3 };
  w.send("turn/completed", { turn: final }, 1);
  w.send("synchronized", { watermark: 3 }, 2);
  expect(s.state.visibleItems.map((i) => i.itemId)).toEqual(["a", "b", "e", "c"]);
  const { stats } = s.state.turns[0]!;
  const counted = { ...s.state.turns[0]!, stats: { ...stats, byType: { agentMessage: 5 } } };
  expect(missingReplies(counted, s.state.visibleItems)).toBe(3);
  expect(missingReplies(s.state.turns[0]!, s.state.visibleItems)).toBe(0);
});
test("reset restores the reader's item in a downgraded turn without retaining obsolete bodies", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.handlers["items/list"] = () => ({ data: [item] });
  await s.listItems({ turnId: "t" });
  s.setAnchor({ turnId: "t", itemId: "a" });
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, itemsView: "notLoaded" }] });
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 20 });
  const fresh = { ...item, text: { text: "current" } };
  w.handlers["items/read"] = () => ({ data: [fresh], missing: [] });
  await s.refresh();
  expect(s.state.items).toEqual([fresh]);
});
test("failed reopen after an expired stream cannot offer the previous incarnation", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.handlers["sessions/changes"] = () => {
    throw error(-32021);
  };
  w.handlers["sessions/open"] = () => {
    throw error(-32012);
  };
  await expect(s.refresh()).rejects.toThrow();
  expect(s.state.watermark).toBeUndefined();
  expect(s.state.turns).toEqual([]);
  expect(s.state.phase).toBe("failed");
});
test("a same-frame removal supersedes its earlier row and does not hide a later recreation", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.send("item/updated", { item: { ...item, updatedOrdinal: 2 } }, 1);
  w.send("item/removed", { turnId: "t", itemIds: ["a"], removedOrdinal: 2 }, 2);
  w.send("synchronized", { watermark: 2 }, 3);
  expect(s.state.items).toEqual([]);
  w.send("item/started", { item: { ...item, ordinal: 3, updatedOrdinal: 3 } }, 4);
  w.send("synchronized", { watermark: 3 }, 5);
  expect(s.state.items[0]?.ordinal).toBe(3);
  expect(s.state.removed).toEqual([]);
});
test("directory resync during its first list keeps the replacement alive and fences the old page", async () => {
  const w = new Wire(),
    c = await setup(w);
  const offer = deferred<unknown>();
  w.handlers["sessions/list"] = () => offer.promise;
  const initial = c.directory(["p"]);
  await tick();
  delete w.handlers["sessions/list"];
  w.receiver.notice({ method: "host/streamResync", params: { sessionIds: [] } });
  await tick();
  offer.resolve({
    hostId: "h",
    projectId: "p",
    directoryVersion: 8,
    sessions: [{ ...row, title: "retired" }],
  });
  const d = await initial;
  expect(d.rows("p")).toEqual([row]);
  w.send("session/removed", { hostId: "h", sessionId: "s", directoryVersion: 2 }, 1, "dir2", "d");
  expect(d.rows("p")).toEqual([]);
});
test("switching while subscribe is pending never attaches a late watch to its successor", async () => {
  const w = new Wire(),
    c = await setup(w);
  const reply = deferred<unknown>();
  w.handlers["sessions/subscribe"] = () => reply.promise;
  const old = c.open("s");
  await tick();
  delete w.handlers["sessions/subscribe"];
  const active = await c.open("next");
  w.send("synchronized", { watermark: 20 }, 1, "late");
  reply.resolve({ subscriptionId: "late", epoch: "e", watermark: 20 });
  await expect(old).rejects.toThrow();
  expect(w.requests("sessions/unsubscribe").at(-1)?.subscriptionId).toBe("late");
  expect(active.state.watermark).toBe(1);
});
test("conditional details and settings never cross a lost grant during renegotiation", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const d = await c.directory(["p"]);
  w.methods = w.methods.filter((m) => m !== "sessions/list" && m !== "sessions/open");
  await c.connect(w, "device");
  expect(s.state.session).toBeUndefined();
  expect(d.rows("p")).toEqual([]);
  expect(w.requests("sessions/changes")).toEqual([]);
});
test("finalized history overrides a provisional delta even while an older repair is outstanding", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const repair = deferred<unknown>();
  w.handlers["items/read"] = () => repair.promise;
  w.send("item/reasoning/delta", { turnId: "t", itemId: "a", delta: "tail", offset: 3 }, 1);
  const final = {
    ...item,
    type: "reasoning" as const,
    status: "completed" as const,
    updatedOrdinal: 2,
    text: { text: "whole" },
  };
  w.send("item/completed", { item: final }, 2);
  w.send("synchronized", { watermark: 2 }, 3);
  expect(s.state.watermark).toBe(1);
  repair.resolve({ data: [{ ...item, type: "reasoning", text: { text: "old" } }], missing: [] });
  await tick();
  expect(s.state.watermark).toBe(2);
  expect(s.state.items).toEqual([final]);
});
test("revocation retires only the affected lookups and writes", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/getInputReceipt"] = () => accepted;
  w.handlers["sessions/updateMeta"] = () => ({ session: row, directoryVersion: 2 });
  const call = () =>
    Promise.allSettled([
      c.getInputReceipt(key),
      c.updateMeta({ ...address, operationId: "op", customTitle: "first" }),
    ]);
  const other = call();
  c.revoke("another");
  expect((await other).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  const own = call();
  c.revoke("s");
  expect((await own).map((r) => r.status)).toEqual(["rejected", "rejected"]);
});
test("oversized single gap repair fails once without restarting the stream", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.handlers["items/read"] = () => {
    throw error(-32023);
  };
  w.send("item/agentMessage/delta", { turnId: "t", itemId: "a", offset: 8, delta: "end" }, 1);
  await tick();
  expect(w.requests("items/read")).toHaveLength(1);
  expect(w.sub).toBe(1);
  expect(s.state.phase).toBe("failed");
});
test("a permanently truncated preview tracks UTF-16 offsets and UTF-8 bytes after one repair", async () => {
  const w = new Wire(),
    c = await setup(w);
  const preview: SessionItem = {
    ...item,
    text: { text: "A", truncated: true, totalLength: 7, utf16Length: 5 },
  };
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, items: [preview] }] });
  w.handlers["items/read"] = () => ({ data: [preview], missing: [] });
  const s = await c.open("s");
  const delta = (offset: number, delta: string, n: number) =>
    w.send("item/agentMessage/delta", { turnId: "t", itemId: "a", offset, delta }, n);
  delta(5, "\ud83d", 1);
  delta(6, "\ude00", 2);
  delta(5, "😀!", 3);
  await tick();
  expect(w.requests("items/read")).toHaveLength(1);
  expect(s.state.items[0]).toMatchObject({
    text: { text: "A", truncated: true, totalLength: 12, utf16Length: 8 },
  });
  // A lost connection keeps the live text on screen; the next read replaces it.
  w.receiver.disconnected();
  expect(s.state.items[0]).toMatchObject({ text: { utf16Length: 8 } });
  await c.connect(w, "device");
  expect(s.state.items[0]).toEqual(preview);
});
test("a position read during an interrupted open survives into the page that lands", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, items: [item] }] });
  const s = await c.open("s");
  w.receiver.disconnected();
  const parked = deferred<unknown>();
  const open = w.handlers["sessions/open"]!;
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 9 });
  w.handlers["sessions/open"] = () => parked.promise;
  const back = c.connect(w, "device").catch(() => {});
  await tick();
  s.setAnchor({ turnId: "t" });
  w.receiver.disconnected();
  parked.resolve(opened);
  await back;
  w.handlers["sessions/open"] = open;
  await c.connect(w, "device");
  expect(s.state).toMatchObject({ phase: "ready", syncing: false, anchor: { turnId: "t" } });
});
test("a disconnect and a replaced stream keep the shown turns until the next read lands", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, items: [item] }] });
  const s = await c.open("s");
  const shown = s.state.items.map((i) => i.itemId);
  expect(shown.length).toBeGreaterThan(0);
  w.receiver.disconnected();
  expect(s.state).toMatchObject({ phase: "ready", pending: undefined });
  expect(s.state.items.map((i) => i.itemId)).toEqual(shown);
  // The Host no longer serves this stream: the page is opened again.
  const again = deferred<unknown>();
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 9 });
  w.handlers["sessions/open"] = () => again.promise;
  const back = c.connect(w, "device");
  await tick();
  expect(s.state).toMatchObject({ phase: "ready", syncing: true });
  expect(s.state.items.map((i) => i.itemId)).toEqual(shown);
  // The reader may scroll meanwhile.
  s.setAnchor({ turnId: "t" });
  expect(s.state.anchor).toEqual({ turnId: "t" });
  // The network drops once more before the answer. Still nothing is lost.
  w.receiver.disconnected();
  again.resolve(opened);
  await back.catch(() => {});
  expect(s.state.items.map((i) => i.itemId)).toEqual(shown);
  w.handlers["sessions/open"] = () => ({
    ...opened,
    incarnation: "next",
    turns: [{ ...turn, items: [{ ...item, itemId: "new" }] }],
  });
  await c.connect(w, "device");
  expect(s.state.items.map((i) => i.itemId)).toEqual(["new"]);
  c.unbind();
  expect(s.state.items).toEqual([]);
});
test("unchanged polls do not trigger renders or invalidate current authority", async () => {
  const w = new Wire();
  w.push = false;
  const c = await setup(w);
  await c.open("s");
  let changes = 0;
  c.observe(() => changes++);
  w.fire();
  await tick();
  expect(changes).toBe(0);
  expect(w.timers.size).toBe(1);
});
test("collapsed turns never repair or request tool detail from stray live output", async () => {
  const w = new Wire(),
    c = await setup(w, true),
    s = await c.open("s");
  w.send(
    "item/commandExecution/outputDelta",
    { turnId: "t", itemId: "tool", offset: 1, delta: "x" },
    1,
  );
  w.send("synchronized", { watermark: 2 }, 2);
  expect(w.requests("items/read")).toEqual([]);
  expect(s.state.watermark).toBe(2);
});
test("a failed reset cannot carry input or expansion to a replacement stream", async () => {
  const w = new Wire(),
    c = await setup(w, true),
    s = await c.open("s");
  await s.expand("t");
  w.handlers["sessions/submitInput"] = () => ({ receipt: accepted });
  await c.submitInput(input);
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 2 });
  w.handlers["sessions/open"] = () => {
    throw error(-32012);
  };
  await expect(s.refresh()).rejects.toThrow();
  w.handlers["sessions/open"] = () => ({ ...opened, incarnation: "different" });
  await s.refresh();
  expect(s.state.expanded).toEqual([]);
  expect(s.state.optimistic).toEqual([]);
});
test("UTF-8 preview retains only complete code points up to the history field limit", async () => {
  const w = new Wire(),
    c = await setup(w);
  const prefix = "a".repeat(65533);
  w.handlers["sessions/open"] = () => ({
    ...opened,
    turns: [{ ...turn, items: [{ ...item, text: { text: prefix } }] }],
  });
  const s = await c.open("s");
  w.send(
    "item/agentMessage/delta",
    { turnId: "t", itemId: "a", offset: prefix.length, delta: "😀" },
    1,
  );
  const value = s.state.items[0]!;
  if (value.type !== "agentMessage") throw Error(value.type);
  expect(value.text.text.length).toBe(prefix.length);
  expect(value.text.totalLength).toBe(65537);
  expect(value.text.utf16Length).toBe(65535);
});
test("a confirmed live removal supersedes even a richer historical item while paging", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.handlers["items/read"] = () => ({ data: [{ ...item, updatedOrdinal: 5 }], missing: [] });
  await s.readItems({ turnId: "t", itemIds: ["a"] });
  w.send("item/removed", { turnId: "t", itemIds: ["a"], removedOrdinal: 8 }, 1);
  w.send("synchronized", { watermark: 8 }, 2);
  w.send("item/removed", { turnId: "t", itemIds: ["a"], removedOrdinal: 7 }, 3);
  expect(s.state.removed[0]?.removedOrdinal).toBe(8);
});
test("a barrier immediately followed by a gap on every offer cannot cause an unbounded reconnect loop", async () => {
  const w = new Wire(),
    c = await setup(w);
  w.handlers["sessions/subscribe"] = () => {
    w.sub++;
    w.send("synchronized", { watermark: 1 }, 1);
    if (w.sub < 6) w.send("synchronized", { watermark: 2 }, 3);
    return { subscriptionId: "sub" + w.sub, epoch: "e", watermark: 1 };
  };
  const s = await c.open("s");
  await tick();
  expect(w.sub).toBeLessThan(6);
  expect(s.state.phase).toBe("failed");
});
test("a same-stream reset refills visible expanded summaries with deferred tool lists", async () => {
  const w = new Wire(),
    c = await setup(w, true);
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, itemsView: "summary" }] });
  w.handlers["items/list"] = () => ({ data: [{ ...item, type: "toolCall", itemId: "tool" }] });
  const s = await c.open("s");
  await s.expand("t");
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 2 });
  await s.refresh();
  expect(s.state.visibleItems.map((i) => i.itemId)).toEqual(["tool"]);
  expect(w.requests("items/list").map((p) => p.deferOutput)).toEqual([true, true]);
  expect(w.requests("items/read")).toHaveLength(0);
});

test("expanding a long turn reads it to the end, and so does the next reopen", async () => {
  const w = new Wire(),
    c = await setup(w, true);
  const long = Array.from({ length: 450 }, (_, n) => ({
    ...item,
    itemId: "i" + String(n).padStart(3, "0"),
    ordinal: n + 1,
  }));
  const stats = { ...turn.stats, byType: { agentMessage: long.length } };
  const summary = { ...turn, stats, itemsView: "summary", items: long.slice(-2) };
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [summary] });
  w.handlers["items/list"] = ({ cursor = "0", limit }) => {
    const end = Number(cursor) + limit;
    return {
      data: long.slice(Number(cursor), end),
      ...(end < long.length && { nextCursor: String(end) }),
    };
  };
  const s = await c.open("s");
  expect(missingReplies(s.state.turns[0]!, s.state.visibleItems)).toBe(448);
  await s.expand("t");
  expect(s.state.visibleItems.map((i) => i.itemId)).toEqual(long.map((i) => i.itemId));
  expect(missingReplies(s.state.turns[0]!, s.state.visibleItems)).toBe(0);
  w.handlers["sessions/changes"] = () => ({ reset: true, watermark: 2 });
  await s.refresh();
  expect(s.state.visibleItems).toHaveLength(450);
});

const notPosted = () => Object.assign(Error("transport"), { delivery: "not_sent" });

test("concurrent callers share one unsent attempt and a new explicit send can reuse its identity", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  const late = deferred<void>();
  w.handlers["sessions/submitInput"] = async () => {
    await late.promise;
    throw notPosted();
  };
  const attempts = [c.submitInput(input), c.submitInput(input)].map((p) => p.catch((e) => e));
  expect(s.state.optimistic.map((i) => i.status)).toEqual(["sending"]);
  late.resolve();
  for (const result of await Promise.all(attempts))
    expect(result).toMatchObject({ delivery: "not_sent" });
  expect(s.state.optimistic).toEqual([]);
  w.receiver.disconnected();
  const next = new Wire();
  await c.connect(next, "device");
  expect(next.requests("sessions/getInputReceipt")).toHaveLength(0);
  expect(next.requests("sessions/submitInput")).toHaveLength(0);
  next.handlers["sessions/submitInput"] = () => ({ receipt: accepted });
  expect((await c.submitInput({ ...input, input: { text: "edited" } })).receipt).toEqual(accepted);
  expect(next.requests("sessions/submitInput")).toHaveLength(1);
  expect(w.requests("sessions/submitInput")).toHaveLength(1);
});

test("a failed retry cannot erase a prior uncertain delivery; reconnect only asks for the receipt", async () => {
  const w = new Wire(),
    c = await setup(w),
    s = await c.open("s");
  w.handlers["sessions/submitInput"] = () => {
    throw Object.assign(Error("transport"), { delivery: "unknown" });
  };
  await expect(c.submitInput(input)).rejects.toThrow();
  w.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "missing" });
  w.handlers["sessions/submitInput"] = () => {
    throw notPosted();
  };
  await expect(c.submitInput(input)).rejects.toThrow();
  expect(s.state.optimistic.map((i) => i.status)).toEqual(["unknown"]);
  await expect(c.submitInput({ ...input, input: { text: "other" } })).rejects.toThrow();
  expect(w.requests("sessions/submitInput")).toHaveLength(2);
  w.receiver.disconnected();
  const next = new Wire();
  next.handlers["sessions/getInputReceipt"] = () => accepted;
  await c.connect(next, "device");
  expect(next.requests("sessions/getInputReceipt")).toEqual([key]);
  expect(next.requests("sessions/submitInput")).toHaveLength(0);
  expect(s.state.optimistic.map((i) => i.status)).toEqual(["accepted"]);
});

test.each([
  ["missing", "not_sent", []],
  ["unknown", undefined, ["unknown"]],
  ["unreadable", undefined, ["unknown"]],
] as const)(
  "invalid parameters free the input only on the Host's own record (%s)",
  async (record, delivery, left) => {
    const w = new Wire(),
      c = await setup(w),
      s = await c.open("s");
    w.handlers["sessions/submitInput"] = () => {
      throw Object.assign(Error("invalid"), { code: -32602 });
    };
    w.handlers["sessions/getInputReceipt"] = () => {
      if (record === "unreadable") throw Object.assign(Error("busy"), { code: -32603 });
      return { ...key, status: record };
    };
    const error = await c.submitInput(input).catch((e) => e);
    expect([error.code, error.delivery]).toEqual([-32602, delivery]);
    expect(s.state.optimistic.map((i) => i.status)).toEqual([...left]);
    expect(w.requests("sessions/submitInput")).toHaveLength(1);
  },
);

test.each(["receipt", "history"])(
  "a late not_sent cannot remove earlier %s evidence",
  async (evidence) => {
    const w = new Wire(),
      c = await setup(w),
      s = await c.open("s");
    const late = deferred<void>();
    w.handlers["sessions/submitInput"] = async () => {
      await late.promise;
      throw notPosted();
    };
    w.handlers["sessions/getInputReceipt"] = () => accepted;
    const pending = c.submitInput(input).catch((e) => e);
    if (evidence === "receipt") expect(await c.getInputReceipt(key)).toEqual(accepted);
    else {
      w.send(
        "item/completed",
        {
          item: {
            ...item,
            type: "userMessage",
            clientMessageId: key.inputId,
            updatedOrdinal: 2,
            status: "completed",
          },
        },
        1,
      );
      w.send("synchronized", { watermark: 2 }, 2);
    }
    late.resolve();
    expect(await pending).toMatchObject({ delivery: "not_sent" });
    expect(s.state.optimistic.map((i) => i.status)).toEqual(
      evidence === "history" ? [] : ["accepted"],
    );
    expect((await c.submitInput(input)).receipt).toEqual(accepted);
    expect(w.requests("sessions/submitInput")).toHaveLength(1);
  },
);

test.each([false, true])(
  "a disconnected local failure retires only its own attempt (explicit retry %s)",
  async (retry) => {
    const w = new Wire(),
      c = await setup(w),
      s = await c.open("s");
    const late = deferred<void>();
    w.handlers["sessions/submitInput"] = async () => {
      await late.promise;
      throw notPosted();
    };
    const pending = c.submitInput(input).catch((e) => e);
    w.receiver.disconnected();
    const next = new Wire();
    next.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "missing" });
    const second = deferred<void>();
    next.handlers["sessions/submitInput"] = async () => {
      await second.promise;
      return { receipt: accepted };
    };
    await c.connect(next, "device");
    expect(next.requests("sessions/submitInput")).toHaveLength(0);
    const explicit = retry ? c.submitInput(input) : undefined;
    if (retry) await tick();
    late.resolve();
    expect(await pending).toMatchObject({ delivery: "not_sent" });
    expect(s.state.optimistic.map((i) => i.status)).toEqual(retry ? ["sending"] : []);
    second.resolve();
    if (explicit) expect((await explicit).receipt).toEqual(accepted);
    expect(next.requests("sessions/submitInput")).toHaveLength(retry ? 1 : 0);
  },
);

test("image ranges require the current item and never join fragments across revisions", async () => {
  const w = new Wire(),
    c = await setup(w);
  const tool = {
    ...item,
    type: "toolCall",
    toolCallId: "a",
    imageCount: 1,
    images: [{ mediaType: "image/png", totalLength: 96 }],
  };
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, items: [tool] }] });
  const view = await c.open("s");
  const range = { field: "image" as const, imageIndex: 0, updatedOrdinal: 1, offset: 0, length: 4 };
  const part = {
    status: "ok",
    field: "image",
    imageIndex: 0,
    updatedOrdinal: 1,
    offset: 0,
    text: "iVBO",
    end: false,
    totalLength: 96,
  };
  const answer = { data: [tool], missing: [], range: part };
  for (const extra of [{ imageIndex: 1 }, { updatedOrdinal: 2 }, { path: "file" }, { offset: 97 }])
    await expect(view.readRange("t", "a", { ...range, ...extra })).rejects.toThrow();
  expect(w.requests("items/read")).toHaveLength(0);
  w.handlers["items/read"] = () => answer;
  expect((await view.readRange("t", "a", range)).next).toEqual({ ...range, offset: 4 });
  for (const bad of [
    { text: "" },
    { field: "text" },
    { imageIndex: 1 },
    { updatedOrdinal: 3 },
    { offset: 1 },
    { end: true },
    { totalLength: 4 },
    { text: "iVBORw" },
    { text: "<svg" },
  ]) {
    w.handlers["items/read"] = () => ({ ...answer, range: { ...part, ...bad } });
    await expect(view.readRange("t", "a", range)).rejects.toThrow();
  }
  for (const bad of [
    { toolCallId: "b" },
    { parentItemId: "other" },
    { images: [{ mediaType: "image/jpeg", totalLength: 96 }] },
    { withheld: true },
  ]) {
    w.handlers["items/read"] = () => ({ ...answer, data: [{ ...tool, ...bad }] });
    await expect(view.readRange("t", "a", range)).rejects.toThrow();
  }
  w.handlers["items/read"] = () => answer;
  await expect(view.readItems({ turnId: "t", itemIds: ["a"] })).rejects.toThrow();
  const wait = deferred<typeof answer>();
  w.handlers["items/read"] = () => wait.promise;
  const read = view.readRange("t", "a", range);
  w.send("item/updated", { item: { ...tool, updatedOrdinal: 2 } }, 1);
  wait.resolve(answer);
  await expect(read).rejects.toThrow();
  expect(JSON.stringify(view.state)).not.toContain(part.text);
  c.dispose();
});

test("image continuation keeps the prefix, checks each page and drops retired responses", async () => {
  const w = new Wire(),
    c = await setup(w);
  const png = { mediaType: "image/png", totalLength: 96 };
  const images = Array(12).fill(png);
  const tool = { ...item, type: "toolCall", toolCallId: "a", images, imageCount: 25 };
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, items: [tool] }] });
  const view = await c.open("s");
  const page = { offset: 24, updatedOrdinal: 1 };
  const read = (imagePage = page) => view.readItems({ turnId: "t", itemIds: ["a"], imagePage });
  for (const extra of [{ offset: 0 }, { offset: 23 }, { offset: 36 }, { updatedOrdinal: 2 }])
    await expect(read({ ...page, ...extra })).rejects.toThrow();
  expect(w.requests("items/read")).toHaveLength(0);
  const last = { mediaType: "image/jpeg", totalLength: 120 } as const;
  const imagePage = { status: "ok" as const, ...page, images: [last] };
  const answer = { data: [tool], missing: [], imagePage };
  w.handlers["items/read"] = () => answer;
  expect((await read()).imagePage).toEqual(imagePage);
  expect(view.state.items[0]).toMatchObject({ imageCount: 25, images });
  await expect(view.readItems({ turnId: "t", itemIds: ["a"] })).rejects.toThrow();
  for (const bad of [
    { offset: 12 },
    { updatedOrdinal: 2 },
    { images: [] },
    { images: [last, last] },
    { images: [{ ...last, data: "raw" }] },
    { images: [{ ...last, mediaType: "image/svg+xml" }] },
    { images: [{ ...last, totalLength: 3 }] },
  ]) {
    w.handlers["items/read"] = () => ({ ...answer, imagePage: { ...imagePage, ...bad } });
    await expect(read()).rejects.toThrow();
  }
  for (const bad of [
    { images: Array(12).fill(last) },
    { imageCount: 26 },
    { source: { channel: "native", agentId: "child" } },
    { updatedOrdinal: 2 },
    { itemId: "other" },
  ]) {
    w.handlers["items/read"] = () => ({ ...answer, data: [{ ...tool, ...bad }] });
    await expect(read()).rejects.toThrow();
  }
  const target = { field: "image" as const, imageIndex: 24, updatedOrdinal: 1, offset: 0 };
  const range = { ...target, length: 4 };
  w.handlers["items/read"] = () => ({
    data: [tool],
    missing: [],
    range: { ...target, status: "ok", text: "/9j/", totalLength: 120, end: false },
  });
  expect((await view.readRange("t", "a", range)).next).toEqual({ ...range, offset: 4 });
  await expect(view.readRange("t", "a", { ...range, imageIndex: 25 })).rejects.toThrow();
  const wait = deferred<typeof answer>();
  w.handlers["items/read"] = () => wait.promise;
  const late = read();
  w.send("item/updated", { item: { ...tool, updatedOrdinal: 2 } }, 1);
  wait.resolve(answer);
  await expect(late).rejects.toThrow();
  expect(view.state.items[0]).toMatchObject({ updatedOrdinal: 2, images });
  const revoked = deferred<unknown>();
  w.handlers["items/read"] = () => revoked.promise;
  const pending = read({ ...page, updatedOrdinal: 2 });
  w.receiver.notice({ method: "session-v2/accessRevoked", params: { sessionId: "s" } });
  revoked.resolve({
    data: [{ ...tool, updatedOrdinal: 2 }],
    missing: [],
    imagePage: { ...imagePage, updatedOrdinal: 2 },
  });
  await expect(pending).rejects.toThrow();
  expect(c.current).toBeUndefined();
  c.dispose();
});

test("a manual history reader neither selects nor retires a workbench watch, even for the same id", async () => {
  const wire = new Wire(),
    client = await setup(wire);
  const main = await client.open("s"),
    peer = await client.watch("peer");
  const inspector = client.inspect("s", "p");
  await inspector.view.refresh();
  expect(inspector.view).not.toBe(main);
  expect(inspector.view.state.turns).toHaveLength(1);
  wire.handlers["sessions/changes"] = () => {
    throw error(-32012);
  };
  await expect(inspector.view.refresh()).rejects.toThrow("rpc");
  expect(inspector.view.state.turns).toHaveLength(1);
  inspector.close();
  expect(inspector.view.state.turns).toEqual([]);
  expect(client.current).toBe(main);
  expect(peer.state.session?.sessionId).toBe("peer");
  expect(wire.sub).toBe(2);
  expect(wire.requests("sessions/unsubscribe")).toHaveLength(0);
  expect(wire.timers.size).toBe(0);
  const again = client.inspect("s", "p");
  await again.view.refresh();
  client.revoke("s");
  expect(again.view.state.turns).toEqual([]);
  client.dispose();
});

test("two global readers share a single Host subscription, independently page and release", async () => {
  const wire = new Wire(),
    client = await setup(wire);
  const first = await client.directory(["p"], { global: true });
  let active = 0,
    peak = 0;
  wire.handlers["sessions/list"] = async ({ projectId, cursor, limit, includeArchived }) => {
    expect(limit).toBe(64);
    expect(includeArchived).toBe(true);
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    return {
      hostId: "h",
      projectId,
      directoryVersion: 1,
      sessions: [{ ...row, projectId, sessionId: projectId + (cursor ?? "") }],
      nextCursor: cursor ? undefined : "next",
    };
  };
  const ids = Array.from({ length: 12 }, (_, i) => "p" + i);
  const second = await client.directory(ids, {
    global: true,
    complete: true,
    includeArchived: true,
    limit: 64,
  });
  expect(peak).toBeLessThanOrEqual(4);
  expect(second.rows("p11")).toHaveLength(2);
  expect(wire.directory).toBe(1);
  second.close();
  wire.send(
    "session/upserted",
    { directoryVersion: 2, session: { ...row, title: "updated" } },
    1,
    "dir1",
    "d",
  );
  expect(first.rows("p")[0].title).toBe("updated");
  expect(wire.requests("sessions/unsubscribeDirectory")).toHaveLength(0);
  first.close();
  expect(wire.requests("sessions/unsubscribeDirectory")).toHaveLength(1);
});

test("a manual reader fences old pages across an incarnation reset, a failed reopen and a disconnect", async () => {
  const w = new Wire(),
    client = await setup(w);
  w.handlers["sessions/open"] = () => ({ ...opened, backwardsCursor: "more" });
  const { view } = client.inspect("s", "p");
  await view.refresh();
  const delayed = deferred<{ data: SessionTurn[] }>();
  w.handlers["turns/list"] = () => delayed.promise;
  const late = view.older().then(
    () => false,
    () => true,
  );
  w.handlers["sessions/changes"] = () => {
    throw error(-32021);
  };
  w.handlers["sessions/open"] = () => {
    throw error(-32012);
  };
  await expect(view.refresh()).rejects.toThrow();
  expect(view.state.turns).toEqual([]);
  w.handlers["sessions/open"] = () => ({
    ...opened,
    incarnation: "new",
    turns: [{ ...turn, turnId: "new" }],
  });
  await view.refresh();
  delayed.resolve({ data: [turn] });
  expect(await late).toBe(true);
  expect(view.state.turns.map((t) => t.turnId)).toEqual(["new"]);
  w.receiver.disconnected();
  expect(view.state.turns).toEqual([]);
  await expect(view.refresh()).rejects.toThrow();
  client.dispose();
});

test("complete directories bound expired and cyclic cursors without replacing readable rows", async () => {
  const w = new Wire(),
    client = await setup(w);
  const d = await client.directory(["p"], { complete: true });
  let expires = true;
  w.handlers["sessions/list"] = ({ cursor }) => {
    if (cursor && expires) {
      expires = false;
      throw error(-32021);
    }
    return {
      hostId: "h",
      projectId: "p",
      directoryVersion: 2,
      sessions: [{ ...row, title: "incomplete" }],
      nextCursor: "again",
    };
  };
  await expect(d.refresh()).rejects.toThrow("Invalid directory cursor");
  expect(w.requests("sessions/list").length).toBe(5);
  expect(d.rows("p")).toEqual([row]);
  client.dispose();
});

test("same-scope consumers recover together from a stream gap and cancel the last pending offer", async () => {
  const w = new Wire(),
    client = await setup(w);
  const left = await client.directory(["p"]);
  const right = await client.directory(["p"], { includeArchived: true });
  w.send("session/removed", { hostId: "h", sessionId: "s", directoryVersion: 3 }, 2, "dir1", "d");
  await tick();
  expect(w.directory).toBe(2);
  w.send(
    "session/upserted",
    { session: { ...row, title: "current" }, directoryVersion: 4 },
    1,
    "dir2",
    "d",
  );
  for (const d of [left, right]) {
    expect(d.rows("p")[0].title).toBe("current");
    d.close();
  }
  const pending = deferred<object>();
  w.handlers["sessions/subscribeDirectory"] = () => pending.promise;
  const next = client.createDirectory(["p"]);
  const refreshing = next.refresh();
  await tick();
  next.close();
  pending.resolve({ subscriptionId: "late", epoch: "d", directoryVersion: 4 });
  await expect(refreshing).rejects.toThrow();
  expect(w.requests("sessions/unsubscribeDirectory").map((p) => p.subscriptionId)).toEqual([
    "dir1",
    "dir2",
    "late",
  ]);
  client.dispose();
});

test("manual refresh without changes retains the last page only for temporary failures", async () => {
  const w = new Wire();
  w.methods = w.methods.filter((m) => m !== "sessions/changes");
  const client = await setup(w);
  const { view } = client.inspect("s", "p");
  await view.refresh();
  const previous = view.state.turns;
  expect(previous.map((t) => t.turnId)).toEqual(["t"]);
  w.handlers["sessions/open"] = () => {
    throw error(-32012);
  };
  await expect(view.refresh()).rejects.toThrow();
  expect(view.state.turns).toEqual(previous);
  w.handlers["sessions/open"] = () => {
    throw error(-32010);
  };
  await expect(view.refresh()).rejects.toThrow();
  expect(view.state.turns).toEqual([]);
  client.dispose();
});

test("a minimal refresh cannot carry inspected turns into a different project or child session", async () => {
  for (const change of [{ projectId: "another" }, { parentSessionId: "parent" }]) {
    const w = new Wire(),
      client = await setup(w);
    const current = await client.open("other");
    const reader = client.inspect("s", "p");
    await reader.view.refresh();
    expect(reader.view.state.turns).toHaveLength(1);
    w.handlers["sessions/open"] = () => ({ ...opened, session: { ...row, ...change } });
    await expect(reader.view.refresh()).rejects.toThrow();
    expect(reader.view.state.turns).toEqual([]);
    expect(client.current).toBe(current);
    reader.close();
    client.dispose();
  }
});

test("a staged desktop input survives navigation, can only be retried explicitly and merges by identity", async () => {
  const w = new Wire();
  const c = await setup(w);
  const request = { ...input, input: { task: "original", attachments: [{ name: "file" }] } };
  const first = c.stageInput(request);
  expect(c.localInputs("s", "p")[0]?.status).toBe("sending");
  expect(c.localInputs("s", "other")).toEqual([]);
  expect(c.localInputs("other", "p")).toEqual([]);
  expect(w.requests("sessions/open")).toHaveLength(0);
  const reader = c.inspect("s", "p");
  await reader.view.refresh();
  expect(reader.view.state.optimistic).toEqual([]);
  reader.close();
  first.unsent();
  await c.open("other");
  const view = await c.open("s");
  expect(view.state.optimistic).toEqual([
    { clientMessageId: "in", input: request.input, status: "unsent" },
  ]);
  expect(c.retryInput(key)).toEqual(request);
  const retry = c.stageInput(request);
  first.unsent();
  expect(c.retryInput(key)).toBeUndefined();
  expect(() => c.stageInput(request)).toThrow();
  expect(view.state.optimistic[0]?.status).toBe("sending");
  retry.posted();
  w.send(
    "item/completed",
    {
      item: {
        ...item,
        type: "userMessage",
        status: "completed",
        updatedOrdinal: 2,
        clientMessageId: "in",
        text: { text: "original" },
      },
    },
    1,
  );
  w.send("synchronized", { watermark: 2 }, 2);
  expect(view.state.optimistic).toEqual([]);
  retry.unsent();
  expect(c.retryInput(key)).toBeUndefined();
  expect(w.requests("sessions/submitInput")).toEqual([]);
});

test("only a posted operation with unknown delivery is checked on reconnect", async () => {
  const w = new Wire();
  const c = await setup(w);
  const first = c.stageInput(input);
  first.posted();
  const other = { ...input, sessionId: "other" };
  const cancelled = c.stageInput(other);
  cancelled.unsent();
  c.disconnect();
  const next = new Wire();
  next.handlers["sessions/getInputReceipt"] = () => accepted;
  await c.connect(next, "device");
  expect(next.requests("sessions/getInputReceipt")).toEqual([key]);
  expect(next.requests("sessions/submitInput")).toEqual([]);
  expect(c.localInputs("s", "p")[0]?.status).toBe("accepted");
  expect(c.retryInput(key)).toBeUndefined();
  expect(c.retryInput(other)).toEqual(other);
  c.revoke("other");
  // Refused access must not swallow text that was never sent, nor send it.
  expect(c.localInputs("other", "p").map((i) => i.status)).toEqual(["unsent"]);
  expect(() => c.stageInput(other)).toThrow();
  await c.connect(new Wire(), "new-access");
  expect(c.localInputs("s", "p")).toEqual([]);
});

test.each(["submit", "lookup", "notice"])(
  "a Session refused by a %s keeps the unanswered message and drops the rest",
  async (from) => {
    const w = new Wire(),
      c = await setup(w);
    await c.open("s");
    w.handlers["sessions/submitInput"] = (p) => ({
      receipt: { ...accepted, inputId: p.inputId, operationId: p.operationId },
    });
    await c.submitInput({ ...input, inputId: "done", operationId: "done" });
    const refuse = () => {
      throw Object.assign(Error("refused"), { code: -32010 });
    };
    w.handlers["sessions/submitInput"] = refuse;
    w.handlers["sessions/getInputReceipt"] = refuse;
    if (from === "submit")
      await expect(c.submitInput(input)).rejects.toMatchObject({ code: -32010 });
    else {
      const staged = c.stageInput(input);
      staged.posted();
      if (from === "notice") c.revoke("s");
      staged.unknown();
    }
    await tick();
    expect(c.isRevoked("s")).toBe(true);
    expect(c.current).toBeUndefined();
    const rows = () => c.localInputs("s", "p").map((i) => [i.clientMessageId, i.status]);
    expect(rows()).toEqual([[input.inputId, "unknown"]]);
    const submits = w.requests("sessions/submitInput").length;
    // Asked again once access is back, and never sent again on its own.
    const next = new Wire();
    next.handlers["sessions/getInputReceipt"] = () => accepted;
    await c.connect(next, "device");
    expect(rows()).toEqual([[input.inputId, "accepted"]]);
    expect(next.requests("sessions/submitInput")).toHaveLength(0);
    expect(w.requests("sessions/submitInput")).toHaveLength(submits);
  },
);

test.each(["submit", "lookup"])(
  "a %s refused before the first input registers its Session revokes nothing",
  async (from) => {
    const w = new Wire(),
      c = await setup(w);
    const directory = await c.directory(["p"]);
    const first = { ...input, sessionId: "new" };
    const refuse = () => {
      throw error(-32010);
    };
    w.handlers["sessions/submitInput"] = refuse;
    w.handlers["sessions/getInputReceipt"] = refuse;
    if (from === "submit")
      await expect(c.submitInput(first)).rejects.toMatchObject({ code: -32010 });
    const { channel: _channel, input: _input, ...asked } = first;
    await expect(c.getInputReceipt(asked)).rejects.toMatchObject({ code: -32010 });
    expect(c.isRevoked("new")).toBe(false);
    // The input was only late. Its Session is listed, opens, and can be revoked from then on.
    w.handlers["sessions/getInputReceipt"] = () => ({ ...accepted, sessionId: "new" });
    expect(await c.getInputReceipt(asked)).toMatchObject({ status: "accepted" });
    w.send(
      "session/upserted",
      { session: { ...row, sessionId: "new" }, directoryVersion: 2 },
      1,
      "dir1",
      "d",
    );
    expect(directory.rows("p").map((r) => r.sessionId)).toContain("new");
    await c.open("new");
    w.handlers["sessions/getInputReceipt"] = refuse;
    await expect(c.getInputReceipt({ ...asked, inputId: "next" })).rejects.toThrow();
    expect(c.isRevoked("new")).toBe(true);
    c.dispose();
  },
);

test("a narrower project scope drops open, cached and pending work without blocking a later grant", async () => {
  const w = new Wire(),
    c = await setup(w, true);
  const project = (id: string) => (id.startsWith("q") ? "q" : "p");
  w.handlers["sessions/open"] = (p) => ({
    ...opened,
    session: { ...row, sessionId: p.sessionId, projectId: project(p.sessionId) },
  });
  w.handlers["sessions/list"] = (p) => ({
    hostId: "h",
    projectId: p.projectId,
    directoryVersion: 1,
    sessions: [{ ...row, sessionId: p.projectId === "q" ? "q1" : "s", projectId: p.projectId }],
  });
  w.handlers["sessions/getInputReceipt"] = () => accepted;
  const both = await c.directory(["p", "q"]);
  await c.open("s");
  await c.open("q1");
  const late = deferred<unknown>();
  w.handlers["sessions/open"] = (p) =>
    p.sessionId === "s3"
      ? late.promise
      : { ...opened, session: { ...row, sessionId: p.sessionId, projectId: project(p.sessionId) } };
  const pendingOpen = c.watch("s3");
  await tick();
  const opens = w.requests("sessions/open").length;

  c.retainProjects(["q"]);
  expect(c.current?.state.session?.sessionId).toBe("q1");
  expect(both.rows("p")).toEqual([]);
  expect(both.rows("q")).toEqual([]);
  expect(w.requests("sessions/unsubscribeDirectory").length).toBe(1);
  late.resolve({ ...opened, session: { ...row, sessionId: "s3", projectId: "p" } });
  await expect(pendingOpen).rejects.toThrow();
  await expect(c.getInputReceipt(key)).rejects.toThrow();
  await expect(c.directory(["p"])).rejects.toThrow();
  expect(c.isRevoked("s")).toBe(false);
  expect((await c.directory(["q"])).rows("q").map((r) => r.sessionId)).toEqual(["q1"]);

  // Back in scope: read again from the Host, not from the purged cache.
  c.retainProjects(["p", "q"]);
  await c.open("s");
  expect(w.requests("sessions/open").length).toBe(opens + 1);
  expect(c.current?.state.session?.projectId).toBe("p");
  await expect(c.getInputReceipt(key)).resolves.toMatchObject({ status: "accepted" });
});
test("a reconnect settles every restore before reporting its first failure", async () => {
  for (const failing of ["sessions/list", "sessions/changes"]) {
    const w = new Wire(),
      c = await setup(w, true);
    await c.directory(["p"]);
    await c.open("s");
    c.disconnect();
    const next = new Wire();
    const other = failing === "sessions/list" ? "sessions/changes" : "sessions/list";
    const slow = deferred<void>();
    const fallback = next.handlers[other];
    next.handlers[failing] = () => Promise.reject(error(-32012));
    next.handlers[other] = async (p) => {
      await slow.promise;
      return other === "sessions/list"
        ? { hostId: "h", projectId: p.projectId, directoryVersion: 1, sessions: [row] }
        : (fallback?.(p) ?? { ...changes, next: p.since });
    };
    let settled = false;
    const connecting = c.connect(next, "device").finally(() => (settled = true));
    connecting.catch(() => {});
    for (let i = 0; i < 5; i++) await tick();
    expect(next.requests(failing).length).toBe(1);
    expect(settled).toBe(false);
    slow.resolve();
    await expect(connecting).rejects.toMatchObject({ code: -32012 });
    expect(c.hello?.hostId).toBe("h");
    // Busy is not a revocation: the Session and its grant survive for a retry.
    expect(c.isRevoked("s")).toBe(false);
    expect(c.current?.state.session?.sessionId).toBe("s");
  }
});

test("narrowing the project scope releases manual readers and unposted drafts", async () => {
  const c = await setup(new Wire());
  const reader = c.inspect("s", "p");
  await reader.view.refresh();
  expect(reader.view.state.turns).toHaveLength(1);
  const draft = { ...input, sessionId: "draft", projectId: "other" };
  c.stageInput(draft);
  expect(c.localInputs("draft", "other")).toHaveLength(1);
  c.retainProjects(["q"]);
  expect(reader.view.state.turns).toEqual([]);
  expect(c.localInputs("draft", "other")).toEqual([]);
  expect(() => c.inspect("s", "p")).toThrow();
  expect(() => c.stageInput(draft)).toThrow();
  c.dispose();
});
test("a missing mobile receipt alone cannot replay a posted input", async () => {
  const w = new Wire();
  const client = await setup(w);
  const request = { ...input, channel: "mobile" as const };
  w.handlers["sessions/submitInput"] = () => ({ receipt: { ...key, status: "unknown" } });
  w.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "missing" });
  await client.submitInput(request);
  await client.submitInput(request);
  expect(w.requests("sessions/submitInput")).toHaveLength(1);
  client.dispose();
});
test("a person can resend a message the Host has no record of, once per press and under its key", async () => {
  const w = new Wire();
  const client = await setup(w);
  const submit = "sessions/submitInput";
  const scope = { ...key, operationId: key.inputId };
  const file = { clientId: "f", name: "a.pdf", mime: "application/pdf", size: 4, transport: "upload" };
  const request = { ...scope, channel: "mobile" as const,
    input: { text: "hello", permissionMode: "default", attachments: [{ ...file, uploadId: "1" }] } };
  w.handlers[submit] = () => ({ receipt: { ...scope, status: "unknown" } });
  const receipt = { status: "unknown" };
  w.handlers["sessions/getInputReceipt"] = () => ({ ...scope, ...receipt });
  await client.submitInput(request);
  // Anything but "missing" only answers. The permission shown now and the ticket
  // of the repeated upload may differ; it is still the same message.
  const again = { ...request, input: { ...request.input, permissionMode: "plan",
    attachments: [{ ...file, uploadId: "2" }] } };
  const resend = () => client.submitInput(again, { previouslyPosted: false, resend: true });
  expect((await resend()).receipt.status).toBe("unknown");
  expect(w.requests(submit)).toHaveLength(1);
  receipt.status = "missing";
  w.handlers[submit] = () => ({ receipt: { ...scope, status: "accepted", turnId: "t" } });
  const results = await Promise.all([resend(), resend()]);
  expect(results.map((result) => result.receipt.status)).toEqual(["accepted", "accepted"]);
  expect(w.requests(submit)).toHaveLength(2);
  expect(w.requests(submit)[1]).toMatchObject(again);
  await resend();
  expect(w.requests(submit)).toHaveLength(2);
  client.dispose();
});
/** A mobile input whose reply was lost and whose receipt the Host then reported missing. */
async function missingMobileInput() {
  const wire = new Wire();
  const client = await setup(wire);
  const scope = { ...key, operationId: key.inputId };
  const file = { clientId: "f", name: "a.pdf", mime: "application/pdf", size: 4, transport: "upload" };
  const request = { ...scope, channel: "mobile" as const,
    input: { text: "hello", permissionMode: "default", modelKey: "m", attachments: [{ ...file, uploadId: "1" }] } };
  const submit = "sessions/submitInput";
  wire.handlers[submit] = () => ({ receipt: { ...scope, status: "unknown" } });
  wire.handlers["sessions/getInputReceipt"] = () => ({ ...scope, status: "missing" });
  await client.submitInput(request);
  await client.getInputReceipt(scope);
  const items: Record<string, unknown>[] = [];
  wire.handlers["sessions/queue"] = ({ action }) => {
    if (action.kind === "enqueue") items.push({ ...action.item, mine: true, status: "queued" });
    if (action.kind === "claim") items[0]!.status = "unconfirmed";
    if (action.kind === "cancel") items.shift();
    return { ...address, version: 1, generation: "g", paused: false,
      token: action.kind === "claim" ? "claim" : undefined, items: items.map((item) => ({ ...item })) };
  };
  const sent = () => wire.requests(submit).length;
  const enqueue = (input: Record<string, unknown>, resend = true) =>
    client.queue("s", { kind: "enqueue", generation: "g",
      item: { id: key.inputId, inputId: key.inputId, text: "hello", payload: input as never } }, resend);
  const claim = () => client.queue("s",
    { kind: "claim", id: key.inputId, generation: "g", expected: 1, mode: "send" });
  return { wire, client, scope, file, request, sent, enqueue, claim };
}
const otherContent: [string, object][] = [
  ["text", { text: "other" }],
  ["model", { modelKey: "n" }],
  ["an added command", { command: { name: "/compact", revision: "r" } }],
  ["an added Goal", { goalInput: { action: "create", revision: "r" } }],
  ["another file", { attachments: [{ clientId: "g", name: "a.pdf", mime: "application/pdf", size: 4, transport: "upload", uploadId: "1" }] }],
  ["no file", { attachments: [] }],
];
test.each(otherContent)("a resend cannot put other content under the original key: %s", async (_name, change) => {
  const { wire, client, request, sent, enqueue } = await missingMobileInput();
  const input = { ...request.input, ...change };
  await expect(
    client.submitInput({ ...request, input } as never, { previouslyPosted: true, resend: true }),
  ).rejects.toThrow("Input identity conflict");
  await expect(enqueue(input)).rejects.toThrow("Input identity conflict");
  expect(wire.requests("sessions/queue")).toHaveLength(0);
  expect(sent()).toBe(1);
  client.dispose();
});
test("only a mobile input the client itself recorded can be resent", async () => {
  const wire = new Wire();
  const client = await setup(wire);
  wire.handlers["sessions/submitInput"] = () => ({ receipt: { ...key, status: "unknown" } });
  wire.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "missing" });
  const resend = { previouslyPosted: true, resend: true };
  for (const channel of ["work", "session"] as const) {
    const request = { ...key, inputId: channel, operationId: channel, channel, input: { text: "hello", task: "hello" } };
    await expect(client.submitInput(request, resend)).rejects.toThrow("Input identity conflict");
  }
  const mobile = { ...key, operationId: key.inputId, channel: "mobile" as const, input: { text: "hello" } };
  await expect(client.submitInput({ ...mobile, operationId: "elsewhere" }, resend)).rejects.toThrow("Input identity conflict");
  await expect(client.submitInput(mobile, resend)).rejects.toThrow("Input awaits confirmation");
  expect(wire.requests("sessions/submitInput")).toHaveLength(0);
  client.dispose();
});
test.each(["resent", "ordinary", "disconnected", "withdrawn", "changed", "accepted"])(
  "a queued resend is sent once, by its own claim: %s", async (scenario) => {
    const { wire, client, scope, file, request, sent, enqueue, claim } = await missingMobileInput();
    const input = { ...request.input, permissionMode: "plan", attachments: [{ ...file, uploadId: "2" }] };
    // Without a request to resend, the queue holds the message exactly as first sent.
    const payload = scenario === "ordinary" ? request.input : input;
    await enqueue(payload, scenario !== "ordinary");
    const submit = (value: object = payload) =>
      client.submitInput({ ...request, input: value } as never, { previouslyPosted: true });
    // Queued is not sent: only the claim opens the way.
    expect((await submit()).receipt.status).toBe("unknown");
    expect(sent()).toBe(1);
    if (scenario === "withdrawn")
      await client.queue("s", { kind: "cancel", id: key.inputId, generation: "g", expected: 1 });
    else await claim();
    if (scenario === "disconnected") {
      wire.receiver.disconnected();
      await client.connect(wire, "device");
    }
    if (scenario === "accepted")
      wire.handlers["sessions/getInputReceipt"] = () => ({ ...scope, status: "accepted", turnId: "t" });
    const results = await Promise.allSettled([
      submit(scenario === "changed" ? { ...input, permissionMode: "default" } : undefined), submit(),
    ]);
    if (scenario === "resent" || scenario === "changed") {
      expect(sent()).toBe(2);
      expect(wire.requests("sessions/submitInput")[1]).toMatchObject({ input });
    } else expect(sent()).toBe(1);
    if (scenario === "changed" || scenario === "withdrawn") expect(results[0]!.status).toBe("rejected");
    if (scenario === "ordinary" || scenario === "disconnected")
      expect(results).toMatchObject(Array(2).fill({ value: { receipt: { status: "unknown" } } }));
    await Promise.allSettled([submit()]);
    expect(sent()).toBe(scenario === "resent" || scenario === "changed" ? 2 : 1);
    client.dispose();
  },
);
test.each(["history", "resolve", "disconnect", "concurrent"])(
  "a manual mobile retry rechecks its claim after receipt lookup (%s)", async scenario => {
    const wire = new Wire();
    const client = await setup(wire);
    await client.open("s");
    const scope = { ...key, operationId: key.inputId };
    const request = { ...scope, channel: "mobile" as const, input: { text: "hello" } };
    const fence = { id: "draft", generation: "g", expected: 1 };
    const held = deferred<unknown>();
    const method = "sessions/submitInput";
    wire.handlers[method] = () => ({ receipt: { ...scope, status: "unknown" } });
    wire.handlers["sessions/getInputReceipt"] = () => held.promise;
    wire.handlers["sessions/queue"] = ({ action }) => ({
      ...address, version: 1, generation: "g", paused: false,
      token: action.kind === "claim" ? "claim" : undefined,
      items: [{ id: fence.id, mine: true, inputId: key.inputId, text: "hello", payload: request.input,
        status: action.kind === "retry" ? "queued" : "unconfirmed" }],
    });
    await client.queue("s", { ...fence, kind: "retry" });
    await client.queue("s", { ...fence, kind: "claim", mode: "send" });
    const retry = () => client.submitInput(request, { previouslyPosted: true });
    const attempts = [retry()];
    expect(wire.requests("sessions/getInputReceipt")).toHaveLength(1);
    if (scenario === "history") {
      wire.send("item/completed", { item: {
        ...item, type: "userMessage", clientMessageId: key.inputId, updatedOrdinal: 2,
      } }, 1);
      wire.send("synchronized", { watermark: 2 }, 2);
    }
    if (scenario === "resolve") await client.queue("s", {
      id: fence.id, generation: fence.generation, kind: "resolve", token: "claim", outcome: "unconfirmed",
    });
    if (scenario === "disconnect") wire.receiver.disconnected();
    if (scenario === "concurrent") attempts.push(retry());
    held.resolve({ ...scope, status: "missing" });
    const results = await Promise.allSettled(attempts);
    expect(results[0]!.status).toBe(scenario === "disconnect" ? "rejected" : "fulfilled");
    expect(wire.requests(method)).toHaveLength(scenario === "concurrent" ? 1 : 0);
    client.dispose();
  },
);

test("interrupted desktop retry preflight cannot make a posted input unsent", async () => {
  const wire = new Wire();
  const client = await setup(wire);
  const request = { ...key, channel: "work" as const, input: { text: "same" } };
  wire.handlers["sessions/getInputReceipt"] = () => ({ ...key, status: "missing" });
  const first = client.stageInput(request);
  first.posted();
  first.unknown();
  wire.handlers["sessions/queue"] = ({ action }) => ({
    ...address, version: 1, generation: "g", paused: false,
    token: action.kind === "claim" ? "claim" : undefined,
    items: [{ id: "draft", mine: true, inputId: key.inputId, text: "same",
      status: action.kind === "retry" ? "queued" : "unconfirmed" }],
  });
  const fence = { id: "draft", generation: "g", expected: 0 };
  await client.queue("s", { kind: "retry", ...fence });
  await client.queue("s", { kind: "claim", ...fence, mode: "send" });
  const stage = client.stageInput(request);
  stage.unsent();
  expect(client.retryInput(key)).toBeUndefined();
  expect(() => client.stageInput(request)).toThrow();
  expect(client.localInputs("s", "p")[0]?.status).toBe("unknown");
  client.dispose();
});

test("approval transports carry only the prompt address and explicit decision", () => {
  const route = { sessionId: "s", connectionId: "owner", generation: 0 };
  const prompt = { ...route, requestId: "r", request: { secret: "private" }, manual: true };
  const answer = sessionApproval(prompt, {
    approved: true, scope: "session", pathScope: "file", answer: "ok", reason: "unused",
  });
  expect(answer.worker()).toEqual({
    ...route, requestId: "r",
    decision: { approved: true, always: true, scope: "session", pathScope: "file", answer: "ok" },
  });
  expect(answer.paired()).toEqual({
    ...route, type: "approval.respond", approvalId: "r",
    decision: "approve", scope: "session", pathScope: "file", answer: "ok",
  });
  const deny = sessionApproval(prompt, {
    approved: false, reason: "no", answer: "unused", scope: "project",
  });
  expect(deny.local()).toEqual({ requestId: "r", approved: false, reason: "no" });
  expect(deny.paired()).toEqual({
    ...route, type: "approval.respond", approvalId: "r", decision: "reject", reason: "no",
  });
  const wait = sessionApproval(prompt, "keepWaiting");
  expect(wait.worker()).toEqual({ ...route, requestId: "r" });
  expect(wait.paired()).toEqual({ ...route, approvalId: "r", type: "approval.keepWaiting" });
  expect(() => wait.local()).toThrow();
});

test("mobile summaries keep steers and their replies even before turn counts catch up", async () => {
  const w = new Wire();
  const c = await setup(w, true);
  w.handlers["sessions/open"] = () => ({
    ...opened,
    turns: [
      {
        ...turn,
        itemsView: "summary",
        firstUserItemId: "prompt",
        finalAgentItemId: "last",
        items: [
          { ...item, type: "userMessage", itemId: "prompt", ordinal: 1 },
          { ...item, itemId: "first", ordinal: 2 },
          { ...item, itemId: "child", ordinal: 3, parentItemId: "nested" },
          { ...item, type: "userMessage", itemId: "steer", steer: true, ordinal: 4 },
          { ...item, itemId: "last", ordinal: 5 },
        ],
      },
    ],
  });
  const view = await c.open("s");
  expect(view.state.visibleItems.map((i) => i.itemId)).toEqual([
    "prompt",
    "first",
    "steer",
    "last",
  ]);
  expect(w.requests("items/list")).toEqual([]);
});

test("a cached excerpt is read-only and disappears on revocation or project change", async () => {
  const w = new Wire();
  w.handlers["sessions/open"] = () => ({
    ...opened,
    turns: [
      {
        ...turn,
        status: "completed",
        finalAgentItemId: item.itemId,
        items: [{ ...item, status: "completed", text: { text: "### **Done.**\n\nReviewed." } }],
      },
    ],
  });
  const c = await setup(w);
  expect(c.cachedReplyExcerpt(row)).toBeUndefined();
  await c.open("s");
  expect(c.cachedReplyExcerpt(row)).toBe("Done. Reviewed.");
  c.close("s");
  const requests = w.calls.length;
  expect(c.cachedReplyExcerpt(row)).toBe("Done. Reviewed.");
  for (const change of [
    { hostId: "another" },
    { projectId: "another" },
    { createdAt: 1 },
    { archivedAt: 3 },
    { parentSessionId: "parent" },
  ])
    expect(c.cachedReplyExcerpt({ ...row, ...change })).toBeUndefined();
  expect(c.current).toBeUndefined();
  expect(w.calls.length).toBe(requests);
  c.revoke("s");
  expect(c.cachedReplyExcerpt(row)).toBeUndefined();
});

test("an unfinished turn cannot supply a Bot list preview", async () => {
  const w = new Wire();
  w.handlers["sessions/open"] = () => ({ ...opened, turns: [{ ...turn, items: [item] }] });
  const c = await setup(w);
  await c.open("s");
  expect(c.cachedReplyExcerpt(row)).toBeUndefined();
  c.disconnect();
  expect(c.cachedReplyExcerpt(row)).toBeUndefined();
});

test("Bot catalog binds every page to the current Host, revision and project grant", async () => {
  const wire = new Wire();
  const c = await setup(wire, true);
  const result = { kind: "catalog", hostId: "h", projectId: "p", revision: "012", teams: [] };
  const first = { ...result, contacts: [{ name: "a", label: "A" }], next: 1 };
  const next = { ...result, contacts: [{ name: "b", label: "B" }] };
  wire.handlers["sessions/bots"] = ({ offset }) => offset ? next : first;
  expect((await c.botCatalog("p")).contacts.map((c) => c.name)).toEqual(["a", "b"]);
  expect(wire.requests("sessions/bots")[1]).toMatchObject({ offset: 1, revision: "012" });
  for (const bad of [{ ...next, revision: "bad" }, { ...next, projectId: "another" },
    { ...next, hostId: "bad" }, first]) {
    wire.handlers["sessions/bots"] = ({ offset }) => offset ? bad : first;
    await expect(c.botCatalog("p")).rejects.toThrow();
  }
  const held = deferred<unknown>();
  wire.handlers["sessions/bots"] = () => held.promise;
  const stale = c.botCatalog("p");
  c.retainProjects([]);
  c.retainProjects(["p"]);
  held.resolve(next);
  await expect(stale).rejects.toThrow();
});

test("late or foreign Bot group details never bind to another Session", async () => {
  const wire = new Wire();
  const c = await setup(wire, true);
  const lead = { ...row, team: { role: "lead" as const, id: "team.a" } };
  const group = { kind: "group" as const, hostId: "h", projectId: "p", sessionId: "s", teamId: "team.a", group: null, unavailable: [] };
  wire.handlers["sessions/bots"] = () => group;
  expect(await c.botGroup(lead)).toEqual(group);
  wire.handlers["sessions/bots"] = () => ({ ...group, teamId: "team.b" });
  await expect(c.botGroup(lead)).rejects.toThrow();
  const held = deferred<unknown>();
  wire.handlers["sessions/bots"] = () => held.promise;
  const pending = c.botGroup(lead);
  c.revoke("s");
  held.resolve(group);
  await expect(pending).rejects.toThrow();
});

test("lost guide acknowledgement refreshes the queue without cancelling or posting twice", async () => {
  const wire = new Wire();
  const client = await setup(wire, true);
  const method = "sessions/queue";
  wire.handlers[method] = ({ action }) => {
    if (action.kind !== "read") throw error(-32012);
    return { ...address, version: 3, generation: "g", paused: false, items: [] };
  };
  const queue = new SessionQueue(client, "s", () => {});
  await queue.refreshIfMissing();
  await expect(queue.guide("visible-turn")).rejects.toBeDefined();
  await queue.refresh();
  expect(wire.requests(method).map(p => p.action).filter(a => a.kind !== "read")).toEqual([
    { kind: "guide", expectedRunId: "visible-turn", generation: "g", expected: 3 },
  ]);
  expect(wire.requests("sessions/control")).toHaveLength(0);
  expect(wire.requests("sessions/submitInput")).toHaveLength(0);
  queue.close();
  client.dispose();
});

test("a summary shows a browser still waiting for somebody, and reads nothing else for it", async () => {
  const w = new Wire(),
    c = await setup(w, true);
  const place = { ordinal: 1, ordinalInFrame: 0 };
  const index = (open?: string[]) => ({
    through: 3,
    groups: [{ itemId: "a", ...place, count: 2, byType: { toolCall: 2 }, ...(open && { open }) }],
  });
  w.handlers["sessions/open"] = () => ({
    ...opened,
    turns: [
      { ...turn, status: "completed", itemsView: "summary", steps: index(["hand"]) },
      { ...turn, turnId: "u", status: "completed", itemsView: "summary", steps: index() },
      { ...turn, turnId: "v", status: "inProgress", itemsView: "summary", steps: index(["ls"]) },
    ],
  });
  const takeover = { id: "h", reason: "login", state: "waiting" };
  w.handlers["items/read"] = () => ({
    data: [
      {
        ...item,
        type: "toolCall",
        itemId: "hand",
        ordinal: 2,
        status: "completed",
        browser: { operation: "request_takeover", milestone: true, takeover },
      },
    ],
    missing: [],
  });
  const s = await c.open("s");
  await tick();
  expect(s.state.visibleItems).toMatchObject([{ itemId: "hand", browser: { takeover } }]);
  expect(w.requests("items/read")).toMatchObject([{ turnId: "t", itemIds: ["hand"] }]);
});
