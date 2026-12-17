import { expect, test } from "bun:test";
import {
  sessionHostInitialize,
  sessionV3,
  sessionV3Notifications,
  type SessionDirectoryEntry as Row,
  type SessionV3Method,
  type SessionV3Params,
  type SessionV3Result,
} from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, type Receiver } from "./index.js";

const hostId = "host";
const projectId = "work";
const address = { hostId, sessionId: "first" };
const base: Row = {
  ...address,
  projectId,
  title: "initial",
  titleSource: "generated",
  kind: "work",
  source: { runtime: "native", origin: "desktop" },
  createdAt: 1,
  lastActivityAt: 1,
  runState: "idle",
  pendingApprovals: 0,
  pendingQuestions: 0,
  settings: {},
  effective: { model: "default" },
};
const other = { ...base, sessionId: "second" };
const renamed: Row = { ...base, title: "after", titleSource: "custom", pinnedAt: 2 };
const selected = { settings: { model: "custom" }, effective: { model: "custom", effort: "high" } };
const updated = { ...renamed, ...selected };
const rename = { ...address, operationId: "title", customTitle: "after", pinned: true };
const set = { ...address, operationId: "model", model: "custom" };
const full = (session: Row, directoryVersion: number) => ({ session, directoryVersion });
const page = (sessions: Row[], directoryVersion: number, nextCursor?: string) => ({
  hostId,
  projectId,
  directoryVersion,
  sessions,
  nextCursor,
});
const snapshot = (session: Row, watermark = 28, incarnation = "stream") => ({
  session,
  incarnation,
  watermark,
  turns: [],
  pending: {
    questions: [],
    approvals: [{ turnId: "turn", itemId: "item", requestId: String(watermark) }],
  },
});
function delay() {
  let resolve!: (result: unknown) => void, reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

async function setup(push = false) {
  let receiver!: Receiver,
    watch = 0,
    subscription = 0;
  const client = new SessionClient({ profile: "desktop", clock: { schedule: () => () => {} } });
  const calls: { method: string; params: any }[] = [];
  const handlers: Record<string, (params: any) => unknown> = {
    "sessions/list": () => page([base], 1),
    "sessions/open": ({ sessionId }) => snapshot(sessionId === other.sessionId ? other : base),
    "sessions/changes": ({ since }) => ({
      reset: false,
      turns: [],
      items: [],
      removed: [],
      next: since,
      more: false,
    }),
    "sessions/subscribeDirectory": () => ({
      subscriptionId: "d" + ++watch,
      epoch: "epoch",
      directoryVersion: 1,
    }),
    "sessions/subscribe": () => ({
      subscriptionId: "s" + ++subscription,
      epoch: "epoch",
      watermark: 99,
    }),
    "sessions/unsubscribe": () => ({}),
    "sessions/unsubscribeDirectory": () => ({}),
    "sessions/updateMeta": () => full(renamed, 2),
    "sessions/updateSettings": () => ({ ...selected, directoryVersion: 3 }),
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
          calls.push({ method: name, params });
          return sessionV3[method].result.parse(
            await handlers[name]!(params),
          ) as SessionV3Result<M>;
        },
      },
      "principal",
    );
  await connect();
  function notify(session: Row, directoryVersion: number, n = 1, subscriptionId = "d1") {
    const method = "session-v2/session/upserted";
    receiver.notice({
      method,
      params: sessionV3Notifications[method].parse({
        session,
        directoryVersion,
        n,
        subscriptionId,
      }),
    });
  }
  return {
    client,
    handlers,
    connect,
    notify,
    called: (method: string) => calls.filter((c) => c.method === method).map((c) => c.params),
  };
}

for (const source of ["receipt", "list", "push", "in order"] as const)
  test("a settings version covers only its two fields, full row from " + source, async () => {
    const { client, handlers, notify, called } = await setup(source === "push");
    const d = await client.directory([projectId]);
    const v = await client.open(address.sessionId);
    const late = delay();
    let pending: Promise<unknown> | undefined;
    if (source === "receipt") {
      handlers["sessions/updateMeta"] = () => late.promise;
      pending = client.updateMeta(rename);
    }
    if (source === "list") {
      handlers["sessions/list"] = () => late.promise;
      pending = d.refresh();
    }
    if (source === "in order") await client.updateMeta(rename);
    await client.updateSettings(set);
    if (source === "push") notify(renamed, 2);
    late.resolve(source === "list" ? page([renamed], 2) : full(renamed, 2));
    await pending;
    expect(d.rows(projectId)).toEqual([updated]);
    expect(v.state.session).toEqual(updated);
    expect(called("sessions/list")).toHaveLength(source === "list" ? 2 : 1);
    expect(called("sessions/open")).toHaveLength(1);
    expect(called("sessions/subscribeDirectory")).toHaveLength(source === "push" ? 1 : 0);
  });

test("two late metadata receipts and an older settings replay cannot erase newer fields", async () => {
  const { client, handlers } = await setup();
  const d = await client.directory([projectId]);
  const v = await client.open(address.sessionId);
  const a = delay(),
    b = delay();
  handlers["sessions/updateMeta"] = (p) =>
    p.operationId === rename.operationId ? a.promise : b.promise;
  const first = client.updateMeta(rename);
  const second = client.updateMeta({
    ...rename,
    operationId: "clear",
    customTitle: null,
    pinned: false,
  });
  handlers["sessions/updateSettings"] = () => ({ ...selected, directoryVersion: 4 });
  await client.updateSettings(set);
  const cleared = { ...base, title: "auto" };
  b.resolve(full(cleared, 3));
  await second;
  a.resolve(full(renamed, 2));
  expect(await first).toEqual(full(renamed, 2));
  handlers["sessions/updateSettings"] = () => ({
    settings: {},
    effective: base.effective,
    directoryVersion: 2,
  });
  await client.updateSettings({ ...set, operationId: "previous", model: null });
  expect(d.rows(projectId)).toEqual([{ ...cleared, ...selected }]);
  expect(v.state.session).toEqual({ ...cleared, ...selected });
});

test("a later full receipt fences both fields of an outstanding settings change", async () => {
  const { client, handlers } = await setup();
  const d = await client.directory([projectId]);
  const late = delay();
  handlers["sessions/updateSettings"] = () => late.promise;
  const waiting = client.updateSettings(set);
  handlers["sessions/updateMeta"] = () => full(renamed, 6);
  await client.updateMeta(rename);
  late.resolve({ ...selected, directoryVersion: 5 });
  await waiting;
  expect(d.rows(projectId)).toEqual([renamed]);
});

for (const ahead of [false, true])
  test("first open overlaps a project change, open ahead=" + ahead, async () => {
    const { client, handlers, notify, called } = await setup(true);
    const d = await client.directory([projectId]);
    const late = delay();
    handlers["sessions/open"] = () => late.promise;
    const opening = client.open(address.sessionId);
    await tick();
    const current = ahead ? updated : renamed;
    handlers["sessions/list"] = () => page([current], ahead ? 3 : 2);
    handlers["sessions/open"] = () => snapshot(current, 500);
    notify(renamed, 2);
    late.resolve(snapshot(ahead ? updated : base));
    const v = await opening;
    expect(v.state.session).toEqual(current);
    expect(d.rows(projectId)).toEqual([current]);
    expect(v.state.watermark).toBe(28);
    expect(v.state.pending?.approvals[0]?.requestId).toBe("28");
    expect(called("sessions/subscribe").map((p) => p.since)).toEqual([28]);
    expect(called("sessions/subscribeDirectory")).toHaveLength(1);
    expect(called("sessions/open").length + called("sessions/list").length).toBeLessThanOrEqual(3);
  });

for (const offPage of [false, true])
  test(
    "writes refresh an unversioned open and preserve raw replays, paged out=" + offPage,
    async () => {
      const { client, handlers, called } = await setup();
      handlers["sessions/list"] = () => page([other], 1, "more");
      const d = offPage ? await client.directory([projectId], { limit: 1 }) : undefined;
      const v = await client.open(address.sessionId);
      let current = renamed;
      handlers["sessions/open"] = () => snapshot(current, 600);
      await client.updateMeta(rename);
      expect(v.state.session).toEqual(renamed);
      current = updated;
      await client.updateSettings(set);
      expect(v.state.session).toEqual(updated);
      expect(await client.updateMeta(rename)).toEqual(full(renamed, 2));
      expect(v.state.session).toEqual(updated);
      expect(v.state.watermark).toBe(28);
      expect(v.state.pending?.approvals[0]?.requestId).toBe("28");
      if (d) expect(d.rows(projectId)).toEqual([other]);
      expect(called("sessions/list")).toHaveLength(offPage ? 1 : 0);
      expect(
        called("sessions/open")
          .slice(1)
          .every(
            (p) => p.initialTurnsPage.limit === 1 && p.initialTurnsPage.itemsView === "notLoaded",
          ),
      ).toBe(true);
    },
  );
test("an old receipt cannot replace a newer unversioned open even on its first use", async () => {
  const { client, handlers } = await setup();
  handlers["sessions/open"] = () => snapshot(updated);
  const view = await client.open(address.sessionId);
  expect(await client.updateMeta(rename)).toEqual(full(renamed, 2));
  expect(view.state.session).toEqual(updated);
});

test("an equivalent clear still fences settings against late archived and pinned rows", async () => {
  const { client, handlers, notify, called } = await setup(true);
  const hidden = await client.directory([projectId]);
  const all = await client.directory([projectId], { global: true, includeArchived: true });
  const view = await client.open(address.sessionId);
  const patch = { ...set, model: null };
  handlers["sessions/updateSettings"] = () => ({
    settings: base.settings,
    effective: base.effective,
    directoryVersion: 5,
  });
  await client.updateSettings(patch);
  const archived = { ...renamed, archivedAt: 2 };
  notify({ ...archived, ...selected }, 4);
  expect(hidden.rows(projectId)).toEqual([]);
  expect(all.rows(projectId)).toEqual([archived]);
  expect(view.state.session).toEqual(archived);
  handlers["sessions/updateMeta"] = () => full({ ...updated, title: "replay" }, 3);
  await client.updateMeta(rename);
  expect(all.rows(projectId)).toEqual([archived]);
  expect(called("sessions/updateSettings")).toEqual([patch]);
  expect(called("sessions/list")).toHaveLength(2);
});

test("a delayed global notification has no project version to displace a settings receipt", async () => {
  const { client, handlers, notify, called } = await setup(true);
  const global = await client.directory([projectId], { global: true });
  const local = await client.directory([projectId]);
  const view = await client.open(address.sessionId);
  await client.updateSettings(set);
  handlers["sessions/list"] = () => page([updated], 3);
  notify(renamed, 100);
  expect(view.state.session?.settings).toEqual(selected.settings);
  await tick();
  expect(global.rows(projectId)).toEqual([updated]);
  expect(local.rows(projectId)).toEqual([updated]);
  expect(view.state.session).toEqual(updated);
  expect(called("sessions/list")).toHaveLength(3);
  notify({ ...updated, title: "next" }, 101, 2);
  expect(view.state.session?.title).toBe("next");
});

test("an unlisted write during the very first page cannot be erased by that old list", async () => {
  const { client, handlers } = await setup();
  const view = await client.open(address.sessionId);
  const late = delay();
  handlers["sessions/list"] = () => late.promise;
  const loading = client.directory([projectId]);
  await tick();
  handlers["sessions/open"] = () => snapshot(renamed);
  handlers["sessions/list"] = () => page([renamed], 2);
  await client.updateMeta(rename);
  late.resolve(page([base], 1));
  const d = await loading;
  expect(d.rows(projectId)).toEqual([renamed]);
  expect(view.state.session).toEqual(renamed);
});

test("an unrelated row or an identical row during open needs no extra RPC", async () => {
  const { client, handlers, notify, called } = await setup(true);
  await client.directory([projectId]);
  const late = delay();
  handlers["sessions/open"] = () => late.promise;
  const opening = client.open(address.sessionId);
  notify({ ...other, title: "unrelated" }, 2);
  notify(renamed, 3, 2);
  late.resolve(snapshot(renamed));
  expect((await opening).state.session).toEqual(renamed);
  expect(called("sessions/open")).toHaveLength(1);
  expect(called("sessions/list")).toHaveLength(1);
});

test("a second row change during open verification survives the stale check", async () => {
  const { client, handlers, notify, called } = await setup(true);
  const d = await client.directory([projectId]);
  const late = delay(),
    verification = delay();
  handlers["sessions/open"] = () => late.promise;
  const opening = client.open(address.sessionId);
  notify(renamed, 2);
  handlers["sessions/open"] = () => verification.promise;
  late.resolve(snapshot(base));
  await tick();
  notify(updated, 3, 2);
  verification.resolve(snapshot(renamed, 444));
  const view = await opening;
  expect(view.state.session).toEqual(updated);
  expect(d.rows(projectId)).toEqual([updated]);
  expect(called("sessions/open")).toHaveLength(2);
  expect(view.state.pending?.approvals[0]?.requestId).toBe("28");
});

test("a retired verification cannot revoke a reopened session", async () => {
  const { client, handlers, notify } = await setup(true);
  await client.directory([projectId]);
  const late = delay(),
    verification = delay();
  handlers["sessions/open"] = () => late.promise;
  const waiting = client.open(address.sessionId);
  notify(renamed, 2);
  handlers["sessions/open"] = () => verification.promise;
  late.resolve(snapshot(base));
  await tick();
  client.close(address.sessionId);
  handlers["sessions/open"] = () => snapshot(updated, 3, "new");
  const current = await client.open(address.sessionId);
  verification.reject(Object.assign(Error("denied"), { code: -32010 }));
  await expect(waiting).rejects.toThrow();
  expect(client.current).toBe(current);
  expect(current.state.session).toEqual(updated);
});

test("closing a view while its write is in flight refreshes just that cached row", async () => {
  const { client, handlers } = await setup(true);
  await client.open(address.sessionId);
  const late = delay();
  handlers["sessions/updateMeta"] = () => late.promise;
  const applying = client.updateMeta(rename);
  const next = await client.open(other.sessionId);
  handlers["sessions/open"] = () => snapshot(renamed, 500);
  late.resolve(full(renamed, 2));
  await applying;
  expect(next.state.session).toEqual(other);
  const back = client.open(address.sessionId);
  expect(client.current?.state.session).toEqual(renamed);
  expect((await back).state.watermark).toBe(28);
});

test("a write accepted during the first unlisted open is rechecked once", async () => {
  const { client, handlers, called } = await setup();
  const late = delay();
  handlers["sessions/open"] = () => late.promise;
  const opening = client.open(address.sessionId);
  await client.updateMeta(rename);
  handlers["sessions/open"] = () => snapshot(renamed, 200);
  late.resolve(snapshot(base));
  const v = await opening;
  expect(v.state.session).toEqual(renamed);
  expect(v.state.watermark).toBe(28);
  expect(called("sessions/open")).toHaveLength(2);
});

test("late unlisted confirmations cannot rewind a newer check", async () => {
  const { client, handlers } = await setup();
  const view = await client.open(address.sessionId);
  const late = delay();
  handlers["sessions/open"] = () => late.promise;
  const write = client.updateMeta(rename);
  await tick();
  handlers["sessions/open"] = () => snapshot(updated, 900);
  await client.updateSettings(set);
  late.resolve(snapshot(renamed));
  await write;
  expect(view.state.session).toEqual(updated);
  expect(view.state.watermark).toBe(28);
});

test("a transient follow-up failure cannot turn a committed receipt into an unknown write", async () => {
  const { client, handlers } = await setup();
  await client.open(address.sessionId);
  client.close(address.sessionId);
  handlers["sessions/open"] = () => {
    throw Object.assign(Error("busy"), { code: -32012 });
  };
  expect(await client.updateMeta(rename)).toEqual(full(renamed, 2));
  handlers["sessions/open"] = () => snapshot(renamed);
  const opening = client.open(address.sessionId);
  expect(client.current?.state.session).toBeUndefined();
  expect((await opening).state.session).toEqual(renamed);
});

test("an equivalent clear overtaking an unlisted read still retires its old result", async () => {
  const { client, handlers } = await setup();
  const v = await client.open(address.sessionId);
  const checked = delay();
  handlers["sessions/open"] = () => checked.promise;
  const applying = client.updateSettings(set);
  await tick();
  handlers["sessions/open"] = () => snapshot(base);
  handlers["sessions/updateSettings"] = () => ({
    settings: base.settings,
    effective: base.effective,
    directoryVersion: 4,
  });
  await client.updateSettings({ ...set, operationId: "reset", model: null });
  checked.resolve(snapshot({ ...base, ...selected }));
  await applying;
  expect(v.state.session).toEqual(base);
});

test("same-row project confirmations resolve by version after a global notification", async () => {
  const { client, handlers, notify } = await setup(true);
  const d = await client.directory([projectId], { global: true });
  notify({ ...base, title: "before" }, 100);
  const title = delay(),
    model = delay();
  handlers["sessions/list"] = () => title.promise;
  const first = client.updateMeta(rename);
  await tick();
  handlers["sessions/list"] = () => model.promise;
  const second = client.updateSettings(set);
  await tick();
  title.resolve(page([renamed], 2));
  await first;
  model.resolve(page([updated], 3));
  await second;
  expect(d.rows(projectId)).toEqual([updated]);
});

test("a retired write check cannot revoke a new view of the same cached history", async () => {
  const { client, handlers } = await setup(true);
  await client.open(address.sessionId);
  const late = delay();
  handlers["sessions/open"] = () => late.promise;
  const writing = client.updateMeta(rename);
  await tick();
  client.close(address.sessionId);
  const fresh = await client.open(address.sessionId);
  late.reject(Object.assign(Error("denied"), { code: -32010 }));
  await writing.catch(() => {});
  expect(client.current).toBe(fresh);
  expect(fresh.state.session).toEqual(base);
});

test("a current unlisted write confirmation still enforces access revocation", async () => {
  const { client, handlers } = await setup();
  const view = await client.open(address.sessionId);
  handlers["sessions/open"] = () => {
    throw Object.assign(Error("denied"), { code: -32010 });
  };
  await expect(client.updateMeta(rename)).rejects.toThrow();
  expect(client.current).toBeUndefined();
  expect(view.state.pending).toBeUndefined();
  await expect(client.open(address.sessionId)).rejects.toThrow();
});

test("an active refresh before an idempotent replay preserves the latest observed row", async () => {
  const { client, handlers } = await setup();
  const d = await client.directory([projectId]);
  const v = await client.open(address.sessionId);
  handlers["sessions/open"] = () => snapshot(updated, 42);
  handlers["sessions/list"] = () => page([updated], 3);
  await v.refresh();
  expect(await client.updateMeta(rename)).toEqual(full(renamed, 2));
  expect(v.state.session).toEqual(updated);
  expect(d.rows(projectId)).toEqual([updated]);
  expect(v.state.watermark).toBe(28);
});

test("the first list completing inside an unlisted write check must respect the acknowledged revision", async () => {
  const { client, handlers, called } = await setup();
  const view = await client.open(address.sessionId);
  const late = delay(),
    checked = delay();
  handlers["sessions/list"] = () => late.promise;
  const loading = client.directory([projectId]);
  await tick();
  handlers["sessions/open"] = () => checked.promise;
  handlers["sessions/list"] = () => page([renamed], 2);
  const write = client.updateMeta(rename);
  await tick();
  late.resolve(page([base], 1));
  const d = await loading;
  checked.resolve(snapshot(renamed));
  await write;
  expect(view.state.session).toEqual(renamed);
  expect(d.rows(projectId)).toEqual([renamed]);
  expect(called("sessions/list")).toHaveLength(2);
});
