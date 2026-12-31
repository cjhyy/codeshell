import { expect, test } from "bun:test";
import {
  sessionHostInitialize,
  sessionV3,
  sessionV3Notifications,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
  type SessionDirectoryEntry,
  type SessionTurn,
  type SessionV3NotificationName,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, type Receiver, type ClientOptions } from "./index.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function delay() {
  let resolve!: (v: unknown) => void, reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const fault = (code: number) => Object.assign(Error("rpc"), { code });
const hostId = "host",
  projectId = "p",
  sessionId = "a";
const address = { hostId, sessionId };
const row = (id: string, project = projectId, title = id): SessionDirectoryEntry => ({
  hostId,
  sessionId: id,
  projectId: project,
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  title,
  titleSource: "custom",
  createdAt: 1,
  lastActivityAt: 1,
  runState: "idle",
  settings: {},
  effective: {},
  pendingQuestions: 0,
  pendingApprovals: 0,
});
const list = (
  sessions: SessionDirectoryEntry[],
  directoryVersion = 1,
  projectId = "p",
  nextCursor?: string,
) => ({ hostId, projectId, sessions, directoryVersion, nextCursor });
const turn = (ordinal: number): SessionTurn => ({
  ordinal,
  updatedOrdinal: ordinal,
  turnId: "t" + ordinal,
  status: "completed",
  stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
});
const message = (ordinal: number, text = "ok") => ({
  turnId: "t" + ordinal,
  itemId: "m",
  ordinal,
  updatedOrdinal: ordinal,
  ordinalInFrame: 0,
  source: { channel: "native" },
  type: "agentMessage",
  status: "completed",
  text: { text },
});
const input = (sessionId = "a", projectId = "p") => ({
  sessionId,
  projectId,
  hostId,
  inputId: "in",
  operationId: "submit",
  channel: "native" as const,
  input: { text: "hello" },
});
const update = (sessionId = "a", customTitle = "new") => ({
  hostId,
  sessionId,
  operationId: sessionId + "-rename",
  customTitle,
});
const reply = (sessionId: string, title: string, directoryVersion: number) => ({
  session: row(sessionId, "p", title),
  directoryVersion,
});

// Validate all simulated wire traffic against the published contract. Reverse
// cursors include the first row. Continuations exclude the last one.
async function fixture(opts: Partial<ClientOptions> = {}, push = true) {
  const client = new SessionClient({
    profile: "desktop",
    clock: { schedule: () => () => {} },
    ...opts,
  });
  const calls: { method: string; params: any }[] = [];
  let receiver!: Receiver,
    serial = 0,
    dir = 0;
  const turns = Array.from({ length: 110 }, (_, index) => turn(index + 1));
  const page = ({ cursor, limit = 25, sortDirection }: any) => {
    const [direction, at] = cursor?.split("/") ?? [sortDirection ?? "desc", undefined];
    if (sortDirection && sortDirection !== direction) throw fault(-32602);
    const asc = direction === "asc";
    const start = Number(at ?? (asc ? 1 : turns.length));
    const rows = asc ? turns.slice(start - 1) : turns.slice(0, start).reverse();
    const data = rows
      .slice(0, limit)
      .map((t) => ({ ...t, itemsView: "full", items: [message(t.ordinal)] }));
    return {
      data,
      nextCursor: rows.length > limit ? direction + "/" + rows[limit]!.ordinal : undefined,
      backwardsCursor: data.length ? (asc ? "desc/" : "asc/") + start : undefined,
    };
  };
  const open = (id: string, project = "p") => {
    const { data, nextCursor } = page({ limit: 10 });
    return {
      session: row(id, project),
      incarnation: "inc",
      watermark: turns.length,
      turns: data,
      backwardsCursor: nextCursor,
      pending: { questions: [], approvals: [{ turnId: "t110", itemId: "m", requestId: "waiter" }] },
    };
  };
  const handlers: Record<string, (p: any) => any> = {
    "sessions/open": (p) => open(p.sessionId),
    "sessions/subscribe": () => ({
      subscriptionId: "s" + ++serial,
      epoch: "process",
      watermark: turns.length,
    }),
    "sessions/unsubscribe": () => ({}),
    "sessions/subscribeDirectory": () => ({
      subscriptionId: "d" + ++dir,
      epoch: "dir",
      directoryVersion: 1,
    }),
    "sessions/unsubscribeDirectory": () => ({}),
    "sessions/changes": (p) => ({
      reset: false,
      turns: [],
      items: [],
      removed: [],
      next: p.since,
      more: false,
    }),
    "sessions/list": (p) =>
      p.projectId === "p" ? list([row("a"), row("b")]) : list([row("z", "q")], 1, "q"),
    "turns/list": page,
    "items/list": () => ({ data: [] }),
    "sessions/submitInput": ({ hostId, projectId, sessionId, inputId, operationId }) => ({
      receipt: {
        hostId,
        projectId,
        sessionId,
        inputId,
        operationId,
        status: "accepted",
        turnId: "t110",
      },
    }),
  };
  const connect = () =>
    client.connect(
      {
        listen(r) {
          receiver = r;
          return () => {};
        },
        async request<M extends SessionV3Method>(
          m: M,
          p: SessionV3Params<M>,
        ): Promise<SessionV3Result<M>> {
          sessionV3[m].params.parse(p);
          if (m === "initialize")
            return sessionHostInitialize(
              3,
              hostId,
              p as SessionV3Params<"initialize">,
              [
                "session-v2/sessions/open",
                "session-v2/turns/list",
                "session-v2/items/list",
                "session-v2/items/read",
                "session-v2/sessions/changes",
              ],
              { push },
              push,
            ) as SessionV3Result<M>;
          const method = m.slice("session-v2/".length);
          calls.push({ method, params: p });
          const raw = await handlers[method]!(p);
          return sessionV3[m].result.parse(raw) as SessionV3Result<M>;
        },
      },
      "access",
    );
  await connect();
  function send(method: SessionV3NotificationName, params: object) {
    receiver.notice({ method, params: sessionV3Notifications[method].parse(params) } as Parameters<
      Receiver["notice"]
    >[0]);
  }
  const upsert = (
    session: SessionDirectoryEntry,
    directoryVersion: number,
    n = 1,
    subscriptionId = "d1",
  ) => send("session-v2/session/upserted", { session, directoryVersion, n, subscriptionId });
  const remove = (sessionId: string, directoryVersion: number, n = 1, subscriptionId = "d1") =>
    send("session-v2/session/removed", { hostId, sessionId, directoryVersion, n, subscriptionId });
  return {
    client,
    handlers,
    calls,
    connect,
    page,
    open,
    upsert,
    remove,
    send,
    turns,
    count: (method: string) => calls.filter((c) => c.method === method).length,
  };
}

test("the oldest visible anchor and all four incoming pages survive in one contiguous window", async () => {
  const { client, calls } = await fixture();
  const view = await client.open("a");
  const seen = new Set(view.state.turns.map((t) => t.ordinal));
  for (let n = 0; n < 4; n++) {
    const anchor = view.state.turns[0]!;
    view.setAnchor({ turnId: anchor.turnId });
    const result = await view.older();
    expect(result.data).toHaveLength(25);
    const visible = view.state.turns.map((t) => t.ordinal);
    expect(visible).toContain(anchor.ordinal);
    expect(visible.length).toBeLessThanOrEqual(80);
    for (const t of result.data) {
      expect(visible).toContain(t.ordinal);
      seen.add(t.ordinal);
    }
    expect(visible).toEqual(Array.from({ length: visible.length }, (_, i) => visible[0]! + i));
  }
  expect(seen.size).toBe(110);
  const before = calls.length;
  expect((await view.older()).data).toEqual([]);
  expect(calls).toHaveLength(before);
});

for (const code of [-32010, -32021])
  test("a current authority error survives a trim " + code, async () => {
    const { client, handlers, open } = await fixture({ historyTurns: 1, profile: "mobile" }, false);
    const view = await client.open("a");
    await client.submitInput(input());
    const late = delay();
    handlers["items/read"] = () => late.promise;
    const read = view.readItems({ turnId: "t110", itemIds: ["m"] });
    await view.older();
    handlers["sessions/open"] = () => ({ ...open("a"), incarnation: "fresh" });
    late.reject(fault(code));
    await expect(read).rejects.toMatchObject({ code });
    if (code === -32010) {
      expect(client.current).toBeUndefined();
      expect(view.state.session).toBeUndefined();
      expect(view.state.turns).toEqual([]);
      expect(view.state.pending).toBeUndefined();
      await expect(client.open("a")).rejects.toThrow();
    } else expect(view.state.incarnation).toBe("fresh");
    expect(view.state.optimistic).toEqual([]);
  });
test("a retired subscription and a disconnected read cannot revoke their replacements", async () => {
  const { client, handlers, connect } = await fixture();
  const offer = delay(),
    late = delay();
  handlers["sessions/subscribe"] = () => offer.promise;
  const first = client.open("a");
  await tick();
  handlers["sessions/subscribe"] = () => ({ subscriptionId: "new", epoch: "e", watermark: 110 });
  const view = await client.open("a");
  offer.reject(fault(-32010));
  await expect(first).rejects.toThrow();
  handlers["items/read"] = () => late.promise;
  const old = view.readItems({ turnId: "t110", itemIds: ["m"] });
  await connect();
  late.reject(fault(-32010));
  await expect(old).rejects.toThrow();
  expect(view.state.session?.sessionId).toBe("a");
});
test("invalid cursor reopens with a safe identity", async () => {
  const { client, handlers, count } = await fixture({ profile: "mobile" });
  const view = await client.open("a");
  handlers["turns/list"] = () => {
    throw fault(-32602);
  };
  await expect(view.listTurns({ cursor: view.state.olderCursor })).rejects.toThrow();
  expect(view.state.watermark).toBe(110);
  expect(count("sessions/open")).toBe(2);
});
test("mobile reopen reads no detail again and keeps the step in its place", async () => {
  const { client, handlers, count } = await fixture({ profile: "mobile" });
  const tool = {
    ...message(110),
    itemId: "tool",
    type: "toolCall",
    text: undefined,
    result: { text: "detail" },
  };
  const { text: _text, ...body } = tool;
  handlers["items/read"] = () => ({ data: [body], missing: [] });
  const s = await client.open("a");
  await s.expand("t110");
  await s.readItems({ turnId: "t110", itemIds: ["tool"] });
  await s.collapse("t110");
  client.close("a");
  const cached = await client.open("a");
  expect(cached.state.items.some((i) => i.itemId === "tool")).toBe(true);
  expect(cached.state.visibleItems.some((i) => i.itemId === "tool")).toBe(true);
  expect(cached.state.expanded).toEqual([]);
  expect(count("items/read")).toBe(1);
});
test("denying a project drops off-page views, snapshots and in-flight operations only in that project", async () => {
  const { client, handlers, open, count } = await fixture({}, false);
  handlers["sessions/open"] = (p) => open(p.sessionId, p.sessionId === "z" ? "q" : "p");
  const directory = await client.directory(["p", "q"]);
  const other = await client.watch("z");
  await client.open("cached");
  const active = await client.open("unlisted");
  await client.submitInput(input("unlisted"));
  const late = delay(),
    lookup = delay(),
    writing = delay();
  handlers["items/list"] = () => late.promise;
  handlers["sessions/getInputReceipt"] = () => lookup.promise;
  handlers["sessions/updateMeta"] = () => writing.promise;
  const pending = Promise.allSettled([
    active.listItems(),
    client.updateMeta(update("unlisted")),
    client.getInputReceipt({
      hostId,
      projectId,
      sessionId: "unlisted",
      inputId: "x",
      operationId: "receipt",
    }),
  ]);
  const read = handlers["sessions/list"]!;
  handlers["sessions/list"] = (p) => {
    if (p.projectId === "p") throw fault(-32010);
    return read(p);
  };
  await directory.refresh().catch(() => {});
  late.resolve({ data: [] });
  writing.resolve(reply("unlisted", "late", 3));
  lookup.resolve({
    hostId,
    projectId,
    sessionId: "unlisted",
    inputId: "x",
    operationId: "receipt",
    status: "missing",
  });
  expect((await pending).map((r) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
  expect(active.state.session).toBeUndefined();
  expect(active.state.pending).toBeUndefined();
  expect(active.state.optimistic).toEqual([]);
  expect(client.current).toBeUndefined();
  expect(directory.rows("p")).toEqual([]);
  const cached = client.open("cached");
  expect(client.current?.state.session).toBeUndefined();
  await expect(cached).rejects.toThrow();
  expect(count("sessions/changes")).toBe(0);
  expect(other.state.session?.projectId).toBe("q");
  expect(directory.rows("q")).toHaveLength(1);
  handlers["sessions/updateMeta"] = () => ({ session: row("z", "q", "ok"), directoryVersion: 2 });
  await client.updateMeta(update("z", "ok"));
  expect(directory.rows("q")[0]?.title).toBe("ok");
  await other.refresh();
});
test("a project denial during an initial open retires the response before publication", async () => {
  const { client, handlers, open } = await fixture();
  const d = await client.directory(["p"]);
  const late = delay();
  handlers["sessions/open"] = () => late.promise;
  const opening = client.open("new");
  handlers["sessions/list"] = () => {
    throw fault(-32010);
  };
  await d.refresh().catch(() => {});
  late.resolve(open("new"));
  await expect(opening).rejects.toThrow();
  expect(client.current?.state.session).toBeUndefined();
});
test("a surviving global directory still receives live changes after another project is denied", async () => {
  const { client, handlers, upsert, open } = await fixture();
  handlers["sessions/open"] = () => open("z", "q");
  const d = await client.directory(["p", "q"]);
  const v = await client.open("z");
  const list = handlers["sessions/list"]!;
  handlers["sessions/list"] = (p) => {
    if (p.projectId === "p") throw fault(-32010);
    return list(p);
  };
  await d.refresh().catch(() => {});
  upsert(row("z", "q", "current"), 203, 1, "d2");
  expect(v.state.session?.title).toBe("current");
  expect(d.rows("q")[0]?.title).toBe("current");
  expect(d.rows("p")).toEqual([]);
});
test("a list asked for after a refusal gives the Session back, an earlier answer does not", async () => {
  const { client, handlers } = await fixture();
  const d = await client.directory(["p"]);
  await client.open("a");
  client.revoke("a");
  expect(d.rows("p").map((r) => r.sessionId)).toEqual(["b"]);
  await expect(client.open("a")).rejects.toThrow();
  const late = delay();
  handlers["sessions/list"] = () => late.promise;
  const refreshing = d.refresh();
  await tick();
  client.revoke("b");
  late.resolve(list([row("a"), row("b")], 2));
  await refreshing;
  expect(d.rows("p").map((r) => r.sessionId)).toEqual(["a"]);
  expect([client.isRevoked("a"), client.isRevoked("b")]).toEqual([false, true]);
  expect((await client.open("a")).state.turns).not.toEqual([]);
  await expect(client.open("b")).rejects.toThrow();
  handlers["sessions/list"] = () => list([row("a"), row("b")], 3);
  await d.refresh();
  expect(d.rows("p").map((r) => r.sessionId)).toEqual(["a", "b"]);
  expect((await client.open("b")).state.turns).not.toEqual([]);
});
test("a list asked for before a refusal stays without that Session after another list names it", async () => {
  const { client, handlers } = await fixture();
  const one = await client.directory(["p"]),
    two = await client.directory(["p"]);
  const late = delay();
  handlers["sessions/list"] = () => late.promise;
  const older = two.refresh();
  await tick();
  client.revoke("a");
  handlers["sessions/list"] = () => list([row("a", "p", "current")], 1);
  await one.refresh();
  expect(client.isRevoked("a")).toBe(false);
  late.resolve(list([row("a", "p", "before"), row("b")], 2));
  await older;
  expect(two.rows("p").map((r) => r.sessionId)).toEqual(["b"]);
  expect(one.rows("p").map((r) => r.title)).toEqual(["current"]);
});
for (const projects of [["p"], ["p", "q"]])
  test(
    "a refused project is asked for again by the same directory of " + projects.length,
    async () => {
      const { client, handlers, upsert, count } = await fixture();
      const d = await client.directory(projects);
      await client.open("a");
      const read = handlers["sessions/list"]!;
      handlers["sessions/list"] = (p) => {
        if (p.projectId === "p") throw fault(-32010);
        return read(p);
      };
      const refused = d.refresh();
      if (projects.length === 1) {
        await expect(refused).rejects.toMatchObject({ code: -32010 });
        expect(d.error).toMatchObject({ code: -32010 });
      } else await refused;
      expect(d.rows("p")).toEqual([]);
      expect(d.version("p")).toBeUndefined();
      expect(client.current).toBeUndefined();
      await expect(client.open("a")).rejects.toThrow();
      handlers["sessions/list"] = (p) => (p.projectId === "p" ? list([row("a")], 5) : read(p));
      await d.refresh();
      expect(d.error).toBeUndefined();
      expect(d.rows("p").map((r) => r.sessionId)).toEqual(["a"]);
      expect((await client.open("a")).state.session?.projectId).toBe("p");
      // Not in that list, so still refused.
      await expect(client.open("b")).rejects.toThrow();
      upsert(row("a", "p", "live"), 300, 1, "d" + count("sessions/subscribeDirectory"));
      expect(d.rows("p")[0]?.title).toBe("live");
    },
  );
for (const closed of [false, true])
  test("a directory removal retires snapshots before a new open, closed=" + closed, async () => {
    const { client, handlers, remove, upsert, open, count } = await fixture();
    const d = await client.directory(["p"]);
    const first = await client.open("a");
    const late = delay();
    handlers["items/list"] = () => late.promise;
    const old = first.listItems();
    await client.submitInput(input());
    if (closed) client.close("a");
    remove("a", 2);
    expect(d.rows("p").some((r) => r.sessionId === "a")).toBe(false);
    expect(first.state.pending).toBeUndefined();
    const renewal = delay();
    handlers["sessions/open"] = () => renewal.promise;
    const pending = client.open("a");
    expect(client.current?.state.session).toBeUndefined();
    expect(client.current?.state.optimistic).toEqual([]);
    upsert(row("a", "p", "again"), 3, 2);
    renewal.resolve({ ...open("a"), incarnation: "replacement" });
    late.resolve({ data: [message(110)] });
    await expect(old).rejects.toThrow();
    const fresh = await pending;
    expect(fresh.state.incarnation).toBe("replacement");
    expect(count("sessions/changes")).toBe(0);
    client.revoke("a");
    upsert(row("a"), 4, 3);
    await expect(client.open("a")).rejects.toThrow();
  });

for (const push of [false, true])
  test(
    "a later receipt for B cannot swallow settings or metadata for A, push=" + push,
    async () => {
      const { client, handlers, upsert } = await fixture({}, push);
      const d = await client.directory(["p"]);
      const late = delay();
      handlers["sessions/updateSettings"] = () => late.promise;
      handlers["sessions/updateMeta"] = () => reply("b", "B", 3);
      const a = client.updateSettings({ ...address, operationId: "settings", model: "new" });
      await client.updateMeta(update("b", "B"));
      late.resolve({
        directoryVersion: 2,
        settings: { model: "new" },
        effective: { model: "new" },
      });
      await a;
      expect(d.rows("p")[0]?.settings.model).toBe("new");
      if (push) upsert({ ...row("a", "p", "A"), settings: { model: "new" } }, 2);
      else {
        handlers["sessions/updateMeta"] = () => reply("a", "A", 3);
        await client.updateMeta(update());
      }
      expect(d.rows("p").map((r) => r.title)).toEqual(["A", "B"]);
      handlers["sessions/updateMeta"] = () => reply("a", "stale", 1);
      await client.updateMeta(update());
      expect(d.rows("p")[0]?.title).toBe("A");
    },
  );
test("project notifications for A may trail a later write for B", async () => {
  const { client, handlers, upsert, remove } = await fixture();
  const d = await client.directory(["p"]);
  handlers["sessions/updateMeta"] = () => reply("b", "B", 3);
  await client.updateMeta(update("b"));
  upsert(row("a", "p", "A"), 2);
  upsert(row("b", "p", "B"), 3, 2);
  expect(d.rows("p").map((r) => r.title)).toEqual(["A", "B"]);
  remove("a", 4, 3);
  handlers["sessions/updateMeta"] = () => reply("a", "stale", 3);
  await client.updateMeta(update());
  expect(d.rows("p").map((r) => r.title)).toEqual(["B"]);
});
for (const stalePage of [false, true])
  test(
    "overlapping global push and first page reconcile once in the affected project, stale page=" +
      stalePage,
    async () => {
      const { client, handlers, upsert, remove, count } = await fixture();
      const late = delay();
      let reads = 0;
      handlers["sessions/list"] = (p) =>
        p.projectId === "q"
          ? list([row("z", "q")], 1, "q")
          : ++reads === 1
            ? late.promise
            : list([row("a", "p", "latest")], 3);
      const opening = client.directory(["p", "q"]);
      await tick();
      upsert(row("a", "p", stalePage ? "latest" : "old"), 202);
      remove("b", 203, 2);
      late.resolve(list([row("a", "p", stalePage ? "old" : "latest")], stalePage ? 2 : 3));
      const d = await opening;
      expect(d.rows("p").map((r) => r.title)).toEqual(["latest"]);
      expect(reads).toBe(2);
      expect(count("sessions/list")).toBe(3);
      expect(count("sessions/subscribeDirectory")).toBe(1);
      upsert(row("a", "p", "after"), 204, 3);
      expect(d.rows("p")[0]?.title).toBe("after");
      expect(d.version("p")).toBe(3);
    },
  );
test("an acknowledged write after a global push can advance the same row without replaying an older receipt", async () => {
  const { client, handlers, upsert } = await fixture();
  const d = await client.directory(["p", "q"]);
  upsert(row("a", "p", "pushed"), 200);
  handlers["sessions/list"] = () => list([row("a", "p", "changed"), row("b")], 3);
  handlers["sessions/updateMeta"] = () => reply("a", "changed", 3);
  await client.updateMeta(update());
  expect(d.rows("p")[0]?.title).toBe("changed");
  handlers["sessions/updateMeta"] = () => reply("a", "stale", 2);
  await client.updateMeta(update());
  expect(d.rows("p")[0]?.title).toBe("changed");
});

test("oldest to newest through inclusive reverse cursors, a live tail and a same-stream reset", async () => {
  const { client, handlers, turns, send, count } = await fixture({ historyTurns: 32 });
  const s = await client.open("a");
  for (let i = 0; i < 4; i++) {
    s.setAnchor({ turnId: s.state.turns[0]!.turnId });
    await s.older();
  }
  expect(s.state.turns[0]?.ordinal).toBe(1);
  s.setAnchor({ turnId: "t1", itemId: "m" });
  turns.push(turn(111));
  send("session-v2/turn/completed", { subscriptionId: "s1", n: 1, turn: turn(111) });
  send("session-v2/synchronized", { subscriptionId: "s1", n: 2, watermark: 111 });
  expect(s.state.turns.at(-1)?.ordinal).toBe(32);
  expect(s.state.watermark).toBe(111);
  handlers["sessions/changes"] = () => ({ reset: true, watermark: 111 });
  await s.refresh();
  expect(s.state.anchor?.turnId).toBe("t1");
  expect(s.state.items.some((i) => i.turnId === "t1")).toBe(true);
  const seen = new Set<number>();
  for (let i = 0; i < 15; i++) {
    const before = s.state.turns;
    for (const t of before) seen.add(t.ordinal);
    if (before.at(-1)?.ordinal === 111) break;
    s.setAnchor({ turnId: before.at(-1)!.turnId });
    const result = await s.newer();
    expect(result.data.length).toBeGreaterThan(0);
    const ids = s.state.turns.map((t) => t.ordinal);
    expect(ids.length).toBeLessThanOrEqual(32);
    expect(ids).toContain(before.at(-1)!.ordinal);
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => ids[0]! + i));
    expect(s.state.items.every((i) => s.state.turns.some((t) => t.turnId === i.turnId))).toBe(true);
  }
  expect(seen.size).toBe(111);
  const reads = count("turns/list");
  expect((await s.newer()).data).toEqual([]);
  expect(count("turns/list")).toBe(reads);
});
test("initial byte eviction and detail pressure preserve a contiguous path in both directions", async () => {
  const { client, handlers, open } = await fixture({ historyBytes: 1800 });
  handlers["sessions/open"] = () => ({
    ...open("a"),
    turns: open("a").turns.map((t) => ({ ...t, items: [message(t.ordinal, "大".repeat(350))] })),
  });
  const s = await client.open("a");
  expect(s.state.evicted).toBe(true);
  expect(s.state.turns.at(-1)?.ordinal).toBe(110);
  for (const dir of ["older", "newer"] as const) {
    const seen = new Set<number>();
    for (let i = 0; i < 125; i++) {
      const current = s.state.turns;
      for (const t of current) seen.add(t.ordinal);
      const anchor = dir === "older" ? current[0]! : current.at(-1)!;
      s.setAnchor({ turnId: anchor.turnId, itemId: "m" });
      const result = await s[dir]();
      if (!result.data.length) break;
      const ids = s.state.turns.map((t) => t.ordinal);
      expect(ids).toContain(anchor.ordinal);
      expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => ids[0]! + i));
      expect(ids.length).toBeLessThan(15);
    }
    expect(seen.size).toBe(110);
  }
});
test("a trimmed in-flight child page cannot add orphan items after eviction", async () => {
  const { client, handlers } = await fixture({ historyTurns: 30 });
  const s = await client.open("a");
  const late = delay();
  handlers["items/list"] = () => late.promise;
  const children = s.listItems({ turnId: "t110", parentItemId: "parent" });
  s.setAnchor({ turnId: "t101" });
  await s.older();
  late.resolve({ data: [{ ...message(110), itemId: "child", parentItemId: "parent" }] });
  await expect(children).rejects.toThrow();
  expect(s.state.items.some((i) => i.itemId === "child")).toBe(false);
  const prior = s.state.turns[0]!;
  s.setAnchor({ turnId: prior.turnId });
  await s.older();
  expect(s.state.turns[0]!.ordinal).toBe(prior.ordinal - 25);
});
test("a project list in flight cannot roll an overlapping watch or open session back", async () => {
  const { client, handlers, upsert } = await fixture();
  const local = await client.directory(["p"]);
  const view = await client.open("a");
  const late = delay();
  handlers["sessions/list"] = (p) => (p.projectId === "p" ? late.promise : list([], 1, "q"));
  const global = client.directory(["p", "q"]);
  await tick();
  upsert(row("a", "p", "current"), 4);
  late.resolve(list([row("a", "p", "old"), row("b")], 2));
  expect((await global).rows("p")[0]?.title).toBe("current");
  expect(local.rows("p")[0]?.title).toBe("current");
  expect(view.state.session?.title).toBe("current");
});
test("a global removal followed by visibility in Q cannot make that row belong to denied P", async () => {
  const { client, handlers, remove, upsert, open } = await fixture();
  const d = await client.directory(["p", "q"]);
  remove("z", 202);
  upsert(row("z", "q"), 203, 2);
  handlers["sessions/open"] = () => open("z", "q");
  const v = await client.open("z");
  const read = handlers["sessions/list"]!;
  handlers["sessions/list"] = (p) => {
    if (p.projectId === "p") throw fault(-32010);
    return read(p);
  };
  await d.refresh().catch(() => {});
  expect(v.state.session?.sessionId).toBe("z");
  expect(d.rows("q")).toHaveLength(1);
});
test("a live removal revokes visibility immediately while a global list is outstanding", async () => {
  const { client, handlers, remove } = await fixture();
  const d = await client.directory(["p", "q"]);
  const view = await client.open("a");
  const late = delay();
  handlers["sessions/list"] = (p) => (p.projectId === "p" ? late.promise : list([], 1, "q"));
  const refresh = d.refresh();
  await tick();
  remove("a", 52, 1, "d2");
  expect(view.state.session).toBeUndefined();
  expect(d.rows("p").map((r) => r.sessionId)).toEqual(["b"]);
  late.resolve(list([row("b")], 2));
  await refresh;
  expect(d.rows("p").map((r) => r.sessionId)).toEqual(["b"]);
});
test("an unrelated global upsert cannot cancel same-row confirmation of a write", async () => {
  const { client, handlers, upsert } = await fixture();
  const d = await client.directory(["p", "q"]);
  upsert(row("a", "p", "push"), 100);
  const late = delay();
  handlers["sessions/list"] = () => late.promise;
  handlers["sessions/updateMeta"] = () => reply("a", "answer", 3);
  const write = client.updateMeta(update());
  await tick();
  upsert(row("b", "p", "other"), 101, 2);
  late.resolve(list([row("a", "p", "answer"), row("b")], 3));
  await write;
  expect(d.rows("p").map((t) => t.title)).toEqual(["answer", "other"]);
});
test("a buffered removal still hides a row outside the authoritative reread page", async () => {
  const { client, handlers, upsert, remove } = await fixture();
  const late = delay();
  let reads = 0;
  handlers["sessions/list"] = (p) =>
    p.projectId === "p"
      ? ++reads === 1
        ? late.promise
        : list([row("a", "p", "current")], 3, "p", "next")
      : list([], 1, "q");
  const b = await client.open("b");
  const pending = client.directory(["p", "q"]);
  await tick();
  upsert(row("a", "p", "old"), 102);
  remove("b", 103, 2);
  late.resolve(list([row("a", "p", "current")], 3, "p", "next"));
  const d = await pending;
  expect(b.state.session).toBeUndefined();
  handlers["sessions/list"] = () => list([row("b")], 3);
  await d.next("p");
  expect(d.rows("p").map((r) => r.sessionId)).toEqual(["a"]);
});
test("a concurrent append behind the reading window does not lose the new tail", async () => {
  const { client, handlers, send, turns, page } = await fixture({ historyTurns: 25 });
  const view = await client.open("a");
  view.setAnchor({ turnId: "t101" });
  await view.older();
  const late = delay();
  let first = true;
  handlers["turns/list"] = (p) => {
    if (first) {
      first = false;
      return late.promise;
    }
    return page(p);
  };
  view.setAnchor({ turnId: view.state.turns.at(-1)!.turnId });
  const oldTail = page({ cursor: "asc/100", limit: 25 });
  const pending = view.newer();
  turns.push(turn(111));
  send("session-v2/turn/completed", { subscriptionId: "s1", n: 1, turn: turn(111) });
  send("session-v2/synchronized", { subscriptionId: "s1", n: 2, watermark: 111 });
  late.resolve(oldTail);
  await pending;
  if (view.state.hasNewer) await view.newer();
  expect(view.state.turns.at(-1)?.ordinal).toBe(111);
});
test("a direct read from the opposite end never fabricates a gap in the visible range", async () => {
  const { client, count } = await fixture();
  const view = await client.open("a");
  await view.listTurns({ sortDirection: "asc", limit: 8 });
  expect(view.state.turns.map((t) => t.ordinal)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  const before = count("turns/list");
  expect((await view.older()).data).toEqual([]);
  expect(count("turns/list")).toBe(before);
  await view.newer();
  expect(view.state.turns.at(-1)?.ordinal).toBe(33);
});
test("a global write for a paged row can be confirmed past the first page", async () => {
  const { client, handlers, upsert, count } = await fixture();
  const d = await client.directory(["p", "q"], { limit: 1 });
  upsert(row("b", "p", "pushed"), 200);
  handlers["sessions/list"] = (p) =>
    p.cursor ? list([row("b", "p", "final")], 4) : list([row("a")], 4, "p", "next");
  handlers["sessions/updateSettings"] = () => ({
    settings: { model: "v" },
    effective: { model: "v" },
    directoryVersion: 3,
  });
  await client.updateSettings({ hostId, sessionId: "b", operationId: "change", model: "v" });
  expect(d.rows("p").find((r) => r.sessionId === "b")?.title).toBe("final");
  expect(count("sessions/list")).toBe(4);
});
test("an old in-flight poll cannot rewind a more recent directory write", async () => {
  const timers: (() => void)[] = [];
  const { client, handlers, open } = await fixture(
    {
      clock: {
        schedule: (_ms, fire) => {
          timers.push(fire);
          return () => {};
        },
      },
    },
    false,
  );
  await client.directory(["p"]);
  const s = await client.open("a");
  const late = delay();
  handlers["sessions/open"] = () => late.promise;
  timers.shift()!();
  await tick();
  handlers["sessions/updateMeta"] = () => reply("a", "changed", 3);
  await client.updateMeta(update());
  late.resolve(open("a"));
  await tick();
  expect(s.state.session?.title).toBe("changed");
});
test("a removal on a different address cannot disrupt list alignment when the reread is in flight", async () => {
  const { client, handlers, upsert, remove } = await fixture();
  const first = delay(),
    second = delay();
  let reads = 0;
  handlers["sessions/list"] = (p) =>
    p.projectId === "q" ? list([], 1, "q") : (++reads === 1 ? first : second).promise;
  const opening = client.directory(["p", "q"]);
  await tick();
  upsert(row("a", "p", "buffered"), 101);
  first.resolve(list([row("a", "p", "prior")], 2));
  await tick();
  upsert(row("a", "p", "last"), 102, 2);
  remove("b", 103, 3);
  second.resolve(list([row("a", "p", "confirmed"), row("b")], 3));
  const d = await opening;
  expect(d.rows("p").map((r) => r.title)).toEqual(["last"]);
  expect(reads).toBe(2);
});
test("a concurrent removal followed by a fresh upsert survives the alignment read", async () => {
  const { client, handlers, upsert, remove } = await fixture();
  const first = delay(),
    second = delay();
  let reads = 0;
  handlers["sessions/list"] = () => (++reads === 1 ? first : second).promise;
  const opening = client.directory(["p"], { global: true });
  await tick();
  upsert(row("a", "p", "old"), 101);
  first.resolve(list([row("a", "p", "different")], 2));
  await tick();
  remove("a", 102, 2);
  upsert(row("a", "p", "again"), 103, 3);
  second.resolve(list([row("a", "p", "before-removal")], 3));
  const d = await opening;
  expect(d.rows("p")[0]?.title).toBe("again");
  expect(reads).toBe(2);
});
test("a global push matching an already current page needs no extra read", async () => {
  const { client, handlers, upsert, count } = await fixture();
  const page = delay();
  handlers["sessions/list"] = () => page.promise;
  const opening = client.directory(["p"], { global: true });
  await tick();
  upsert(row("a"), 202);
  page.resolve(list([row("a")], 4));
  const d = await opening;
  expect(d.rows("p")[0]?.title).toBe("a");
  expect(count("sessions/list")).toBe(1);
});
test("a version 2 notification cannot rewind the same row’s version 3 settings", async () => {
  const { client, handlers, upsert } = await fixture();
  const d = await client.directory(["p"]);
  handlers["sessions/updateSettings"] = () => ({
    directoryVersion: 3,
    settings: { model: "changed" },
    effective: { model: "changed" },
  });
  await client.updateSettings({ ...address, operationId: "model", model: "changed" });
  upsert(row("a", "p", "renamed"), 2);
  expect(d.rows("p")[0]?.settings.model).toBe("changed");
  upsert({ ...row("a", "p", "renamed"), settings: { model: "changed" } }, 3, 2);
  expect(d.rows("p")[0]?.title).toBe("renamed");
});
test("a late page containing a retracted item is refreshed before entering the window", async () => {
  const { client, handlers, page, send } = await fixture();
  const s = await client.open("a");
  const late = delay();
  let reads = 0;
  handlers["turns/list"] = (p) => {
    if (++reads === 1) return late.promise;
    const current = page(p);
    current.data[0]!.items = [];
    return current;
  };
  const loading = s.older();
  send("session-v2/item/removed", {
    subscriptionId: "s1",
    n: 1,
    turnId: "t100",
    itemIds: ["m"],
    removedOrdinal: 111,
  });
  send("session-v2/synchronized", { subscriptionId: "s1", n: 2, watermark: 111 });
  late.resolve(page({ cursor: "desc/100" }));
  await loading;
  expect(reads).toBe(2);
  expect(s.state.turns.some((t) => t.turnId === "t100")).toBe(true);
  expect(s.state.items.some((i) => i.turnId === "t100")).toBe(false);
  expect(s.state.watermark).toBe(111);
});

test("a global notification racing a separate project list cannot be rewound by the old page", async () => {
  const { client, handlers, upsert } = await fixture();
  const global = await client.directory(["p", "q"]);
  const view = await client.open("a");
  const late = delay();
  let reads = 0;
  handlers["sessions/list"] = () =>
    ++reads === 1 ? late.promise : list([row("a", "p", "current")], 3);
  const opening = client.directory(["p"]);
  await tick();
  upsert(row("a", "p", "current"), 101);
  late.resolve(list([row("a", "p", "old")], 2));
  const local = await opening;
  expect(global.rows("p")[0]?.title).toBe("current");
  expect(local.rows("p")[0]?.title).toBe("current");
  expect(view.state.session?.title).toBe("current");
  expect(reads).toBe(2);
});

test("global removals cover rows disclosed by other list handles on the same connection", async () => {
  const { client, handlers, open, remove } = await fixture();
  const global = await client.directory(["p"], { global: true });
  const local = await client.directory(["q"]);
  handlers["sessions/open"] = () => open("z", "q");
  const view = await client.open("z");
  remove("z", 102);
  expect(view.state.session).toBeUndefined();
  expect(local.rows("q")).toEqual([]);
  expect(global.rows("p")).toHaveLength(2);
  expect((await client.open("z")).state.session?.sessionId).toBe("z");
});

test("a verified history reset reopens without presenting retired watermarks", async () => {
  const { client, handlers, count } = await fixture({ profile: "mobile" });
  const view = await client.open("a");
  handlers["sessions/changes"] = () => {
    throw fault(-32010);
  };
  await view.refresh({ reopen: true });
  expect(count("sessions/open")).toBe(2);
  expect(count("sessions/changes")).toBe(0);
  expect(client.current).toBe(view);
});

test("sending from a trimmed history reopens the newest page without following the old anchor", async () => {
  const { client, count, turns } = await fixture({ historyTurns: 25 });
  const view = await client.open("a");
  view.setAnchor({ turnId: "t101" });
  await view.older();
  expect(view.state.hasNewer).toBe(true);
  view.setAnchor({ turnId: view.state.turns[0]!.turnId });
  turns.push(turn(111));
  await client.submitInput(input());
  await tick();
  expect(view.state.hasNewer).toBe(false);
  expect(view.state.turns.at(-1)?.ordinal).toBe(111);
  expect(count("sessions/submitInput")).toBe(1);
});
