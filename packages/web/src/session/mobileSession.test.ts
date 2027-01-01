import { describe, expect, test } from "bun:test";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import {
  sessionHistoryReadMethods,
  sessionHostInitialize,
  sessionV3,
  sessionV3Notifications,
  unassignedSessionProject,
} from "@cjhyy/code-shell-core/session-v2";
import { MobileSessionLink } from "./mobileSession.js";
import { MOBILE_SESSION_INFLIGHT, MobileSessionTransportError } from "./mobileTransport.js";

const hostId = "00000000-0000-4000-8000-000000000017";
const projectId = "project";
const sessionId = "work-fixture";
const dir = "session-v2/sessions/";
const row = {
  hostId,
  projectId,
  sessionId,
  kind: "work",
  source: { runtime: "native", origin: "mobile" },
  title: "Alpha",
  titleSource: "custom",
  createdAt: 1,
  lastActivityAt: 2,
  runState: "idle",
  settings: { model: "model-choice" },
  effective: { model: "model-live" },
  pendingQuestions: 0,
  pendingApprovals: 0,
};
const item = (itemId: string, type: string, extra: object, ordinal = 2) => ({
  turnId: "turn",
  itemId,
  ordinal,
  ordinalInFrame: 0,
  updatedOrdinal: ordinal,
  status: "completed",
  source: { channel: "native" },
  type,
  ...extra,
});
const user = item("u", "userMessage", { text: { text: "refactor" } }, 1);
const answer = item("a", "agentMessage", { text: { text: "done" }, final: true }, 3);
const command = item("c", "commandExecution", { command: { text: "ls" } }, 2);
const commandOutput = { ...command, result: { text: "file\n" }, exitCode: 0 };
const stats = {
  operations: 1,
  subAgents: 0,
  byType: { commandExecution: 1 },
  backgroundRunning: 0,
};
const turn = (items: unknown[]) => ({
  turnId: "turn",
  ordinal: 1,
  updatedOrdinal: 3,
  status: "completed",
  stats,
  itemsView: "summary",
  firstUserItemId: "u",
  finalAgentItemId: "a",
  items,
});
const opened = {
  session: row,
  incarnation: "inc-a",
  turns: [turn([user, answer])],
  watermark: 3,
  pending: { questions: [], approvals: [] },
};
const unchanged = { reset: false, turns: [], items: [], removed: [], next: 3, more: false };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  for (let i = 0; i < 6; i++) await tick();
};
type Read = Extract<MobileClientEvent, { type: "session.v2.read" }>;
type Payload = { result: unknown } | { error: { code: number; message: string } };

class Clock {
  timers = new Set<() => void>();
  schedule = (ms: number, callback: () => void) => {
    // The spaced read a failed view plans for itself is covered in session-client.
    if (ms > 1500) return () => {};
    expect(ms).toBe(1500);
    this.timers.add(callback);
    return () => void this.timers.delete(callback);
  };
  fire() {
    for (const callback of [...this.timers]) {
      this.timers.delete(callback);
      callback();
    }
  }
}

/** Follows the Host route: at most 8 pending reads per socket, a repeated
 * in-flight requestId is dropped, every result is a validated v3 payload. */
class Host {
  sent: MobileClientEvent[] = [];
  pending = new Map<string, Read>();
  peak = 0;
  hold = false;
  /** Methods whose replies are parked in `held` while the rest answer. */
  park = new Set<string>();
  online = true;
  held: Read[] = [];
  answers: Record<string, (params: any) => Payload>;
  port?: { observe(event: MobileServerEvent): boolean };
  constructor(
    readonly push: boolean,
    readonly helloHost = hostId,
  ) {
    const ok = (result: unknown) => () => ({ result });
    let subscription = 0;
    this.answers = {
      initialize: ok(
        sessionHostInitialize(
          3,
          helloHost,
          { inputReceipts: true, ordinaryInput: true },
          sessionHistoryReadMethods,
          { push },
          push,
        ),
      ),
      "session-v2/projects/list": ok({ hostId, projects: [{ projectId, name: "P" }] }),
      [dir + "list"]: ok({ hostId, projectId, directoryVersion: 1, sessions: [row] }),
      [dir + "open"]: (p) =>
        p.initialTurnsPage?.itemsView === "notLoaded"
          ? { result: { ...opened, turns: [] } }
          : { result: opened },
      [dir + "subscribeDirectory"]: ok({
        subscriptionId: "directory",
        epoch: "d",
        directoryVersion: 1,
      }),
      [dir + "unsubscribeDirectory"]: ok({}),
      [dir + "subscribe"]: () => ({
        result: { subscriptionId: "body" + ++subscription, epoch: "b", watermark: 3 },
      }),
      [dir + "unsubscribe"]: ok({}),
      [dir + "changes"]: ok(unchanged),
      "session-v2/items/list": ok({ data: [command] }),
      "session-v2/items/read": ok({ data: [commandOutput], missing: [] }),
    };
  }
  send = (event: MobileClientEvent) => {
    if (!this.online) return false;
    this.sent.push(structuredClone(event));
    if (event.type !== "session.v2.read") return true;
    if (this.pending.has(event.requestId)) return true;
    if (this.pending.size >= 8) {
      queueMicrotask(() => this.reply(event, { error: { code: -32012, message: "busy" } }));
      return true;
    }
    this.pending.set(event.requestId, event);
    this.peak = Math.max(this.peak, this.pending.size);
    if (this.hold || this.park.has(event.method)) this.held.push(event);
    else queueMicrotask(() => this.answer(event));
    return true;
  };
  answer(event: Read) {
    const method = event.method as keyof typeof sessionV3;
    sessionV3[method].params.parse(event.params);
    const reply = this.answers[method]?.(event.params) ?? {
      error: { code: -32601, message: "missing" },
    };
    if ("result" in reply) sessionV3[method].result.parse(reply.result);
    this.reply(event, structuredClone(reply));
  }
  reply(event: Read, payload: Payload | Record<string, unknown>) {
    this.pending.delete(event.requestId);
    this.port?.observe({
      type: "session.v2.reply",
      requestId: event.requestId,
      ...payload,
    } as never);
  }
  release() {
    for (const event of this.held.splice(0)) this.answer(event);
  }
  notify(method: string, params: Record<string, unknown>) {
    return this.port?.observe({ type: "session.v2.notification", method, params } as never);
  }
  reads(method?: string) {
    return this.sent.filter(
      (e): e is Read => e.type === "session.v2.read" && (!method || e.method === method),
    );
  }
}

const auth = (device = "device-a", host: string | null = hostId) =>
  ({
    type: "auth.ok",
    device: { id: device, name: "Phone" },
    ...(host && { sessionReadHostId: host }),
  }) as Extract<MobileServerEvent, { type: "auth.ok" }>;

async function connected(push: boolean, clock = new Clock(), host = new Host(push)) {
  const link = new MobileSessionLink({ clock });
  host.port = link.connect(auth(), host.send);
  await settle();
  return { link, host, clock };
}

const upsert = (n: number, title: string) => ({
  subscriptionId: "directory",
  n,
  directoryVersion: 1 + n,
  session: { ...row, title },
});

describe("mobile Session v3 link over phone events", () => {
  for (const push of [true, false])
    test(`summary first screen, expansion and details push=${push}`, async () => {
      const { link, host, clock } = await connected(push);
      expect(host.reads("initialize").map((e) => e.params)).toEqual([
        { sessionVersions: [4, 3], inputReceipts: true, ordinaryInput: true },
      ]);
      expect(link.getSnapshot()).toMatchObject({
        phase: "ready",
        hostId,
        deviceId: "device-a",
        push,
      });
      await link.refreshCatalog();
      const methods = host.reads().map((e) => e.method);
      if (push)
        expect(methods.indexOf(dir + "subscribeDirectory")).toBeLessThan(
          methods.indexOf(dir + "list"),
        );
      else expect(methods).not.toContain(dir + "subscribeDirectory");
      expect(link.getSnapshot().sessions).toMatchObject([
        { sessionId, settings: row.settings, effective: row.effective },
      ]);
      const view = await link.select(sessionId);
      await settle();
      expect(host.reads(dir + "open")[0].params).toMatchObject({
        hostId,
        sessionId,
        initialTurnsPage: { itemsView: "summary" },
      });
      expect(host.reads(dir + "subscribe").map((e) => e.params.view)).toEqual(
        push ? ["summary"] : [],
      );
      expect(view.state.items.map((i) => i.type).sort()).toEqual(["agentMessage", "userMessage"]);
      expect(host.reads().some((e) => e.method.startsWith("session-v2/items/"))).toBe(false);
      expect(link.getSnapshot().session?.session).toMatchObject({
        settings: { model: "model-choice" },
        effective: { model: "model-live" },
      });
      expect(clock.timers.size).toBe(push ? 0 : 1);

      await view.expand("turn");
      expect(host.reads("session-v2/items/list").map((e) => e.params)).toEqual([
        expect.objectContaining({ turnId: "turn", deferOutput: true }),
      ]);
      expect(host.reads("session-v2/items/read")).toEqual([]);
      const detail = await view.readItems({ turnId: "turn", itemIds: ["c"] });
      expect(detail.data[0]).toMatchObject({ itemId: "c", exitCode: 0 });
      expect(host.reads("session-v2/items/read")[0].params).toMatchObject({ itemIds: ["c"] });
      link.dispose();
    });

  test("never sends anything but validated v3 reads", async () => {
    const { link, host } = await connected(true);
    await link.refreshCatalog();
    await link.select(sessionId);
    await settle();
    for (const event of host.sent) {
      expect(event.type).toBe("session.v2.read");
      const read = event as Read;
      expect(Object.hasOwn(sessionV3, read.method)).toBe(true);
      expect(read.method).not.toMatch(/resolve|readOutput|readItem$/);
    }
    expect(new Set(host.sent.map((e) => (e as Read).requestId)).size).toBe(host.sent.length);
    link.dispose();
  });

  test("early directory push is held until the list and malformed frames stay out", async () => {
    const host = new Host(true);
    host.answers[dir + "list"] = () => {
      host.notify("session-v2/session/upserted", upsert(1, "Early"));
      return { result: { hostId, projectId, directoryVersion: 1, sessions: [row] } };
    };
    const { link } = await connected(true, new Clock(), host);
    await link.refreshCatalog();
    expect(link.getSnapshot().sessions.map((s) => s.title)).toEqual(["Early"]);
    expect(host.notify("session-v2/session/upserted", { ...upsert(2, "Forged"), extra: 1 })).toBe(
      true,
    );
    expect(host.notify("session-v2/bogus", upsert(2, "Bogus"))).toBe(true);
    expect(
      host.notify("session-v2/session/upserted", {
        ...upsert(2, "Bad"),
        session: { ...row, hostId: 7 },
      }),
    ).toBe(true);
    await settle();
    expect(link.getSnapshot().sessions.map((s) => s.title)).toEqual(["Early"]);
    host.notify("session-v2/session/upserted", upsert(2, "Valid"));
    await settle();
    expect(link.getSnapshot().sessions.map((s) => s.title)).toEqual(["Valid"]);
    link.dispose();
  });

  test("malformed, duplicate, foreign and out-of-order replies", async () => {
    const { link, host } = await connected(false);
    host.hold = true;
    const projects = link.client.projects();
    const second = link.client.projects();
    await tick();
    const [first, next] = host.held.splice(0);
    host.reply(next, { result: { hostId, projects: [{ projectId: "late", name: "L" }] } });
    host.reply(first, { result: { hostId, projects: [{ projectId: 7 }] } });
    host.reply(first, { result: { hostId, projects: [] } });
    expect(link.getSnapshot().phase).toBe("ready");
    await expect(projects).rejects.toMatchObject({ code: -32603 });
    await expect(second).resolves.toEqual([{ projectId: "late", name: "L" }]);
    expect(
      host.port?.observe({ type: "session.v2.reply", requestId: "other-1", result: {} } as never),
    ).toBe(false);
    const broken = link.client.projects();
    await tick();
    host.reply(host.held.shift()!, {
      result: { hostId, projects: [] },
      error: { code: 1, message: "x" },
    });
    await expect(broken).rejects.toMatchObject({ code: -32603 });
    const failed = link.client.projects();
    await tick();
    host.reply(host.held.shift()!, { error: { code: -32099, message: "Host said no" } });
    await expect(failed).rejects.toMatchObject({ code: -32099, message: "Host said no" });
    link.dispose();
  });

  test("keeps at most eight reads on the socket and separates unsent from unknown", async () => {
    const { link, host } = await connected(false);
    host.hold = true;
    const reads = Array.from({ length: 12 }, () => link.client.projects());
    await tick();
    expect(host.pending.size).toBe(MOBILE_SESSION_INFLIGHT);
    host.release();
    await settle();
    host.release();
    await Promise.all(reads);
    expect(host.peak).toBe(8);
    expect(host.reads("session-v2/projects/list")).toHaveLength(12);

    const flying = link.client.projects();
    await tick();
    host.online = false;
    const unsent = link.client.projects();
    await expect(unsent).rejects.toMatchObject({ delivery: "notSent" });
    host.online = true;
    link.disconnect();
    const lost = await flying.catch((e) => e);
    expect(lost).toBeInstanceOf(MobileSessionTransportError);
    expect(lost.delivery).toBe("unknown");
    expect(link.getSnapshot().phase).toBe("offline");
    link.dispose();
  });

  test("polls changes every 1.5 seconds in the foreground only without push", async () => {
    const { link, host, clock } = await connected(false);
    await link.select(sessionId);
    await settle();
    const before = host.reads(dir + "changes").length;
    clock.fire();
    await settle();
    expect(host.reads(dir + "changes").length).toBe(before + 1);
    expect(clock.timers.size).toBe(1);
    link.setForeground(false);
    expect(clock.timers.size).toBe(0);
    link.setForeground(true);
    await settle();
    expect(clock.timers.size).toBe(1);
    link.disconnect();
    expect(clock.timers.size).toBe(0);
    link.dispose();
  });

  test("a session push that arrives before its subscribe reply is applied in order", async () => {
    const host = new Host(true);
    const subscribe = host.answers[dir + "subscribe"];
    const edited = { ...answer, updatedOrdinal: 4, text: { text: "edited" } };
    host.answers[dir + "subscribe"] = (p) => {
      const reply = subscribe(p) as { result: { subscriptionId: string } };
      const id = reply.result.subscriptionId;
      host.notify("session-v2/item/updated", { subscriptionId: id, n: 1, item: edited });
      return reply;
    };
    const { link } = await connected(true, new Clock(), host);
    const view = await link.select(sessionId);
    await settle();
    expect(view.state.items.find((i) => i.itemId === "a")).toMatchObject({
      text: { text: "edited" },
    });
    link.dispose();
  });

  test("push resync and session revocation", async () => {
    const { link, host } = await connected(true);
    await link.select(sessionId);
    await settle();
    const subscriptions = host.reads(dir + "subscribe").length;
    expect(host.notify("host/streamResync", { sessionIds: [], extra: true })).toBe(true);
    await settle();
    expect(host.reads(dir + "subscribe").length).toBe(subscriptions);
    host.notify("host/streamResync", { sessionIds: [] });
    await settle();
    expect(host.reads(dir + "changes").length).toBeGreaterThan(0);
    expect(host.reads(dir + "subscribe").length).toBe(subscriptions + 1);

    host.answers[dir + "changes"] = () => ({ error: { code: -32010, message: "revoked" } });
    host.notify("host/streamResync", { sessionIds: [] });
    await settle();
    expect(link.client.current).toBeUndefined();
    await expect(link.select(sessionId)).rejects.toThrow("Session access revoked");
    link.dispose();
  });

  test("same-source reconnect reuses the cache; late frames from the old socket are ignored", async () => {
    const { link, host } = await connected(true);
    await link.select(sessionId);
    await settle();
    const old = host.port!;
    host.hold = true;
    const stale = link.client.projects();
    await tick();
    const late = host.held.splice(0);
    link.disconnect();
    await expect(stale).rejects.toMatchObject({ delivery: "unknown" });

    const next = new Host(true);
    next.hold = false;
    next.port = link.connect(auth(), next.send);
    expect(link.getSnapshot().phase).toBe("connecting");
    expect(link.getSnapshot().session?.items.length).toBe(2);
    host.port = old;
    for (const event of late) host.reply(event, { result: { hostId, projects: [] } });
    expect(
      old.observe({
        type: "session.v2.notification",
        method: "host/streamResync",
        params: { sessionIds: [] },
      } as never),
    ).toBe(true);
    await settle();
    expect(link.getSnapshot().phase).toBe("ready");
    expect(next.reads(dir + "changes").length + next.reads(dir + "open").length).toBeGreaterThan(0);
    expect(link.getSnapshot().session?.phase).toBe("ready");
    link.dispose();
  });

  test("a repeated hello on the same socket does not handshake twice", async () => {
    const host = new Host(true);
    const link = new MobileSessionLink({ clock: new Clock() });
    const port = link.connect(auth(), host.send);
    host.port = port;
    expect(link.connect(auth(), host.send)).toBe(port);
    await settle();
    expect(host.reads("initialize")).toHaveLength(1);
    link.dispose();
  });

  test("another device or Host never sees the previous cache", async () => {
    const { link } = await connected(true);
    await link.refreshCatalog();
    await link.select(sessionId);
    await settle();
    const other = new Host(true);
    other.hold = true;
    other.port = link.connect(auth("device-b"), other.send);
    expect(link.getSnapshot()).toMatchObject({
      phase: "connecting",
      deviceId: "device-b",
      sessions: [],
    });
    expect(link.getSnapshot().session).toBeUndefined();
    other.release();
    await settle();
    expect(other.reads(dir + "open")).toEqual([]);
    link.dispose();
  });

  for (const mode of ["wrongHost", "old", "capabilities", "noHost"] as const)
    test(`refuses to upgrade without data: ${mode}`, async () => {
      const host = new Host(
        true,
        mode === "wrongHost" ? "00000000-0000-4000-8000-000000000018" : hostId,
      );
      if (mode === "old")
        host.answers.initialize = () => ({ error: { code: -32020, message: "upgrade" } });
      if (mode === "capabilities")
        host.answers.initialize = () => ({
          result: sessionHostInitialize(3, hostId, {}, ["session-v2/sessions/open"], {
            push: true,
          }),
        });
      const link = new MobileSessionLink({ clock: new Clock() });
      host.port = link.connect(auth("device-a", mode === "noHost" ? null : hostId), host.send);
      await settle();
      expect(host.reads().map((e) => e.method)).toEqual(mode === "noHost" ? [] : ["initialize"]);
      expect(link.getSnapshot()).toMatchObject({
        phase: mode === "wrongHost" ? "denied" : "upgrade",
        sessions: [],
      });
      await expect(link.refreshCatalog()).rejects.toThrow();
      expect(host.reads().length).toBeLessThanOrEqual(1);
      link.dispose();
    });

  test("device revocation clears every cached session", async () => {
    const { link, host } = await connected(true);
    await link.refreshCatalog();
    await link.select(sessionId);
    await settle();
    link.revoke();
    expect(link.getSnapshot()).toMatchObject({ phase: "idle", sessions: [] });
    expect(link.getSnapshot().session).toBeUndefined();
    expect(host.notify("session-v2/session/upserted", upsert(1, "After"))).toBe(true);
    expect(link.getSnapshot().sessions).toEqual([]);
    link.dispose();
  });

  test("fixture payloads conform to the production protocol", () => {
    for (const push of [true, false]) {
      const host = new Host(push);
      for (const [method, answer] of Object.entries(host.answers)) {
        const reply = answer({ initialTurnsPage: { itemsView: "summary" } });
        if ("result" in reply)
          sessionV3[method as keyof typeof sessionV3].result.parse(reply.result);
      }
    }
    sessionV3Notifications["session-v2/session/upserted"].parse(upsert(1, "x"));
  });
});

/** A Host with several authorized projects and one Session row in each. */
function scoped(host: Host, ids: string[]) {
  const scope = { ids, versions: new Map<string, number>() };
  const rowOf = (project: string) => ({
    ...row,
    projectId: project,
    sessionId:
      project === projectId
        ? sessionId
        : project === unassignedSessionProject
          ? "s-loose"
          : "s-" + project,
    title: project,
  });
  host.answers["session-v2/projects/list"] = () => ({
    result: { hostId, projects: scope.ids.map((id) => ({ projectId: id, name: id })) },
  });
  host.answers[dir + "list"] = (p) =>
    scope.ids.includes(p.projectId)
      ? {
          result: {
            hostId,
            projectId: p.projectId,
            directoryVersion: scope.versions.get(p.projectId) ?? 1,
            sessions: [rowOf(p.projectId)],
          },
        }
      : { error: { code: -32010, message: "revoked" } };
  host.answers[dir + "open"] = (p) => {
    const project =
      p.sessionId === sessionId
        ? projectId
        : p.sessionId === "s-loose"
          ? unassignedSessionProject
          : p.sessionId.slice(2);
    if (project !== unassignedSessionProject && !scope.ids.includes(project))
      return { error: { code: -32010, message: "revoked" } };
    const body = { ...opened, session: rowOf(project) };
    return {
      result: p.initialTurnsPage?.itemsView === "notLoaded" ? { ...body, turns: [] } : body,
    };
  };
  return { scope, rowOf };
}
const view = (link: MobileSessionLink) => {
  const s = link.getSnapshot();
  return {
    projects: s.projects.map((p) => p.projectId),
    sessions: s.sessions.map((r) => r.sessionId),
    selected: s.selected,
    session: s.session?.session?.sessionId,
    current: link.client.current?.state.session?.sessionId,
  };
};
const empty = {
  projects: [],
  sessions: [],
  selected: undefined,
  session: undefined,
  current: undefined,
};

describe("mobile catalog follows the newest authorized project list", () => {
  for (const push of [true, false]) {
    test(`a late first page cannot restore a revoked phone directory push=${push}`, async () => {
      const host = new Host(push);
      scoped(host, [projectId, "other"]);
      const { link } = await connected(push, new Clock(), host);
      host.park.add(dir + "list");
      const loading = link.refreshCatalog().catch(() => {});
      await settle();
      expect(host.held).toHaveLength(2);
      host.answer(host.held.shift()!);
      await settle();
      expect(view(link).sessions).toEqual([sessionId]);
      link.revoke("denied");
      expect(view(link)).toEqual(empty);
      host.release();
      await loading;
      expect(view(link)).toEqual(empty);
      link.dispose();
    });

    test(`an empty project list drops rows, selection and every cache push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, [projectId, "other"]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      await link.select("s-other");
      await link.select(sessionId);
      await settle();
      expect(view(link).sessions.sort()).toEqual(["s-other", sessionId].sort());
      scope.ids = [];
      await link.refreshCatalog();
      expect(view(link)).toEqual(empty);
      // Late pushes and polls for the removed projects do not bring them back.
      host.notify("session-v2/session/upserted", upsert(5, "Late"));
      if (!push) new Clock().fire();
      await settle();
      expect(view(link)).toEqual(empty);
      // A later authorization reads again instead of reusing the purged cache.
      scope.ids = ["other"];
      await link.refreshCatalog();
      expect(view(link).sessions).toEqual(["s-other"]);
      const opens = host.reads(dir + "open").length;
      host.hold = true;
      const reopening = link.select("s-other");
      expect(link.getSnapshot().session?.items ?? []).toEqual([]);
      host.hold = false;
      host.release();
      await reopening;
      await settle();
      expect(host.reads(dir + "open").length).toBe(opens + 1);
      expect(view(link).session).toBe("s-other");
      link.dispose();
    });

    test(`the scope applies before session pages and survives a busy page push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, ["stays", projectId]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      await link.select(sessionId);
      await settle();
      scope.ids = ["stays"];
      const list = host.answers[dir + "list"];
      host.answers[dir + "list"] = () => ({ error: { code: -32012, message: "busy" } });
      host.answers["session-v2/projects/list"] = () => {
        // The page read stays parked until the scope is visible.
        host.hold = true;
        return { result: { hostId, projects: [{ projectId: "stays", name: "stays" }] } };
      };
      const refresh = link.refreshCatalog().catch((e) => e);
      await settle();
      const during = view(link);
      expect(during).toEqual({
        projects: ["stays"],
        sessions: ["s-stays"],
        selected: undefined,
        session: undefined,
        current: undefined,
      });
      host.hold = false;
      host.release();
      expect(await refresh).toMatchObject({ code: -32012 });
      expect(view(link)).toEqual(during);
      // A later success updates the kept rows.
      host.answers[dir + "list"] = list;
      host.answers["session-v2/projects/list"] = () => ({
        result: { hostId, projects: [{ projectId: "stays", name: "Renamed" }] },
      });
      scope.versions.set("stays", 2);
      await link.refreshCatalog();
      expect(link.getSnapshot().projects).toEqual([{ projectId: "stays", name: "Renamed" }]);
      expect(view(link).sessions).toEqual(["s-stays"]);
      link.dispose();
    });

    test(`a busy project list is not a revocation push=${push}`, async () => {
      const host = new Host(push);
      scoped(host, [projectId]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      await link.select(sessionId);
      await settle();
      const before = view(link);
      host.answers["session-v2/projects/list"] = () => ({
        error: { code: -32012, message: "busy" },
      });
      await expect(link.refreshCatalog()).rejects.toMatchObject({ code: -32012 });
      expect(view(link)).toEqual(before);
      expect(before.session).toBe(sessionId);
      link.dispose();
    });

    test(`an older list answered last never restores a project push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, [projectId, "other"]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      await link.select(sessionId);
      await settle();
      host.hold = true;
      const older = link.refreshCatalog();
      const newer = link.refreshCatalog();
      await tick();
      const [first, second] = host.held.splice(0);
      host.hold = false;
      scope.ids = ["other"];
      host.answer(second);
      await newer;
      const after = view(link);
      expect(after).toMatchObject({ projects: ["other"], sessions: ["s-other"] });
      expect(after.current).toBeUndefined();
      host.reply(first, {
        result: {
          hostId,
          projects: [
            { projectId, name: projectId },
            { projectId: "other", name: "other" },
          ],
        },
      });
      await older;
      await settle();
      expect(view(link)).toEqual(after);
      link.dispose();
    });

    test(`concurrent refreshes keep one live directory push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, [projectId]);
      const { link } = await connected(push, new Clock(), host);
      await Promise.all([link.refreshCatalog(), link.refreshCatalog()]);
      expect(view(link).sessions).toEqual([sessionId]);
      expect(link.getSnapshot().directory?.error).toBeUndefined();
      if (push) {
        const last = host.reads(dir + "subscribeDirectory").length;
        expect(host.reads(dir + "unsubscribeDirectory").length).toBe(last - 1);
        host.notify("session-v2/session/upserted", upsert(1, "Live"));
        await settle();
        expect(link.getSnapshot().sessions.map((s) => s.title)).toEqual(["Live"]);
      } else {
        scope.versions.set(projectId, 2);
        host.answers[dir + "list"] = () => ({
          result: {
            hostId,
            projectId,
            directoryVersion: 2,
            sessions: [{ ...row, title: "Live" }],
          },
        });
        await link.refreshCatalog();
        expect(link.getSnapshot().sessions.map((s) => s.title)).toEqual(["Live"]);
      }
      link.dispose();
    });

    test(`a project-less session keeps its own authorization push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, [projectId, unassignedSessionProject]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      const loose = "s-loose";
      await link.select(loose);
      await settle();
      expect(view(link).session).toBe(loose);
      scope.ids = [projectId];
      await link.refreshCatalog();
      expect(view(link)).toMatchObject({
        projects: [projectId],
        sessions: [sessionId],
        selected: loose,
        session: loose,
        current: loose,
      });
      link.dispose();
    });
  }

  test("calls before the Session reader is ready reject without reads", async () => {
    const host = new Host(true);
    host.hold = true;
    const link = new MobileSessionLink({ clock: new Clock() });
    await expect(link.refreshCatalog()).rejects.toThrow();
    await expect(link.select(sessionId)).rejects.toThrow();
    host.port = link.connect(auth(), host.send);
    await expect(link.refreshCatalog()).rejects.toThrow();
    await expect(link.select(sessionId)).rejects.toThrow();
    expect(host.reads().map((e) => e.method)).toEqual(["initialize"]);
    expect(link.getSnapshot()).toMatchObject({ phase: "connecting", sessions: [] });
    expect(link.getSnapshot().selected).toBeUndefined();
    link.dispose();
  });
});

/** Every snapshot a subscriber receives, as plain data. */
function frames(link: MobileSessionLink) {
  const seen: ReturnType<typeof view>[] = [];
  const off = link.subscribe(() => seen.push(view(link)));
  return { seen, off };
}
const projectOf = (id: string | undefined) =>
  id === undefined ? undefined : id === sessionId ? projectId : id.slice(2);

describe("each published snapshot agrees with the applied scope", () => {
  for (const push of [true, false]) {
    test(`an empty list publishes no old project, row or selection push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, [projectId]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      await link.select(sessionId);
      await settle();
      scope.ids = [];
      const { seen, off } = frames(link);
      await link.refreshCatalog();
      off();
      expect(seen.length).toBeGreaterThan(0);
      for (const frame of seen) expect(frame).toEqual(empty);
      link.dispose();
    });

    test(`a partial shrink with a busy page keeps allowed rows in every frame push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, ["stays", projectId, unassignedSessionProject]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      await link.select("s-stays");
      await settle();
      scope.ids = ["stays", unassignedSessionProject];
      host.park.add(dir + "list");
      const { seen, off } = frames(link);
      const refresh = link.refreshCatalog().catch((e) => e);
      await settle();
      expect(host.held.length).toBeGreaterThan(0);
      for (const event of host.held.splice(0))
        host.reply(event, { error: { code: -32012, message: "busy" } });
      host.park.clear();
      expect(await refresh).toMatchObject({ code: -32012 });
      await settle();
      off();
      expect(seen.length).toBeGreaterThan(0);
      for (const frame of seen) {
        expect(frame.projects).toEqual(["stays", unassignedSessionProject]);
        expect(frame.sessions.sort()).toEqual(["s-loose", "s-stays"]);
        expect(frame.selected).toBe("s-stays");
        expect(frame.session === undefined || frame.session === "s-stays").toBe(true);
      }
      expect(view(link).session).toBe("s-stays");
      link.dispose();
    });

    test(`a selected session in a removed project leaves every frame at once push=${push}`, async () => {
      const host = new Host(push);
      const { scope } = scoped(host, ["stays", projectId]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      await link.select(sessionId);
      await settle();
      scope.ids = ["stays"];
      const { seen, off } = frames(link);
      await link.refreshCatalog();
      off();
      for (const frame of seen) {
        expect(frame.projects).toEqual(["stays"]);
        expect(frame.sessions.every((id) => projectOf(id) === "stays")).toBe(true);
        expect([frame.selected, frame.session, frame.current]).toEqual([
          undefined,
          undefined,
          undefined,
        ]);
      }
      expect(view(link).sessions).toEqual(["s-stays"]);
      link.dispose();
    });
  }
});

/** Reconnects the same device; the given methods stay parked on the new Host. */
async function reconnect(link: MobileSessionLink, push: boolean, park: string[], device?: string) {
  link.disconnect();
  const next = new Host(push);
  scoped(next, [projectId]);
  for (const method of park) next.park.add(method);
  next.port = link.connect(auth(device), next.send);
  await settle();
  return next;
}
async function opened2(push: boolean) {
  const host = new Host(push);
  scoped(host, [projectId]);
  const { link } = await connected(push, new Clock(), host);
  await link.refreshCatalog();
  await link.select(sessionId);
  await settle();
  return { link, host };
}
const attempt = async (link: MobileSessionLink, host: Host) => {
  const before = host.sent.length;
  const selected = link.getSnapshot().selected;
  const results = await Promise.allSettled([link.refreshCatalog(), link.select("s-other")]);
  return {
    statuses: results.map((r) => r.status),
    sent: host.sent.length - before,
    selected: link.getSnapshot().selected === selected,
  };
};
const refused = { statuses: ["rejected", "rejected"], sent: 0, selected: true };

describe("reads wait for the Session reader to be ready", () => {
  for (const push of [true, false]) {
    test(`restoring after a reconnect refuses reads until both restores end push=${push}`, async () => {
      const { link } = await opened2(push);
      const next = await reconnect(link, push, [dir + "list", dir + "changes"]);
      expect(next.reads("initialize")).toHaveLength(1);
      expect(next.held.length).toBe(2);
      expect(link.getSnapshot().phase).toBe("connecting");
      expect(await attempt(link, next)).toEqual(refused);
      expect(link.getSnapshot().selected).toBe(sessionId);
      const [first, second] = next.held.splice(0);
      next.park.clear();
      next.answer(first);
      await settle();
      expect(link.getSnapshot().phase).toBe("connecting");
      expect(await attempt(link, next)).toEqual(refused);
      next.answer(second);
      await settle();
      expect(link.getSnapshot()).toMatchObject({ phase: "ready", error: undefined });
      await link.refreshCatalog();
      await link.select(sessionId);
      await settle();
      expect(view(link).session).toBe(sessionId);
      link.dispose();
    });

    for (const failing of ["directory", "history"] as const)
      test(`${failing} failing first still waits for the other restore push=${push}`, async () => {
        const { link } = await opened2(push);
        const next = await reconnect(link, push, [dir + "list", dir + "changes"]);
        const phases: string[] = [];
        const off = link.subscribe(() => phases.push(link.getSnapshot().phase));
        const failed = failing === "directory" ? dir + "list" : dir + "changes";
        const held = next.held.splice(0);
        next.park.clear();
        for (const event of held.filter((e) => e.method === failed))
          next.reply(event, { error: { code: -32012, message: "busy" } });
        await settle();
        expect(link.getSnapshot().phase).toBe("connecting");
        expect(phases).not.toContain("ready");
        expect(await attempt(link, next)).toEqual(refused);
        for (const event of held.filter((e) => e.method !== failed)) next.answer(event);
        await settle();
        off();
        // The error stays visible, busy is not a revocation, and reads can retry.
        expect(link.getSnapshot()).toMatchObject({ phase: "ready", error: { code: -32012 } });
        expect(view(link).selected).toBe(sessionId);
        await link.refreshCatalog();
        expect(view(link).sessions).toEqual([sessionId]);
        await link.select(sessionId);
        await settle();
        expect(link.getSnapshot().session?.phase).toBe("ready");
        link.dispose();
      });

    test(`a restore cut off by another disconnect never reports later push=${push}`, async () => {
      const { link } = await opened2(push);
      const stale = await reconnect(link, push, [dir + "list", dir + "changes"]);
      const held = stale.held.splice(0);
      const next = await reconnect(link, push, [dir + "list"]);
      // The old socket's late replies and failures are ignored.
      for (const event of held) stale.reply(event, { error: { code: -32012, message: "late" } });
      await settle();
      expect(link.getSnapshot()).toMatchObject({ phase: "connecting", error: undefined });
      expect(await attempt(link, next)).toEqual(refused);
      next.park.clear();
      next.release();
      await settle();
      expect(link.getSnapshot()).toMatchObject({ phase: "ready", error: undefined });
      await link.refreshCatalog();
      expect(view(link).sessions).toEqual([sessionId]);
      link.dispose();
    });

    test(`switching device or unbinding during a restore refuses and forgets push=${push}`, async () => {
      const { link } = await opened2(push);
      const stale = await reconnect(link, push, [dir + "list", dir + "changes"]);
      const held = stale.held.splice(0);
      const other = await reconnect(link, push, [], "device-b");
      for (const event of held) stale.answer(event);
      expect(link.getSnapshot()).toMatchObject({ deviceId: "device-b", sessions: [] });
      expect(link.getSnapshot().selected).toBeUndefined();
      await settle();
      expect(link.getSnapshot().phase).toBe("ready");
      expect(other.reads(dir + "open")).toEqual([]);
      await link.refreshCatalog();
      expect(view(link).sessions).toEqual([sessionId]);

      link.revoke();
      const before = other.sent.length;
      expect(link.getSnapshot().phase).toBe("idle");
      await expect(link.refreshCatalog()).rejects.toThrow();
      await expect(link.select(sessionId)).rejects.toThrow();
      expect(other.sent.length).toBe(before);
      expect(link.getSnapshot().selected).toBeUndefined();
      link.dispose();
    });
  }
});

describe("a reconnect reuses the directory it already restored", () => {
  for (const push of [true, false]) {
    test(`the same project scope reads the project list, not the pages again push=${push}`, async () => {
      const { link } = await opened2(push);
      const next = await reconnect(link, push, []);
      expect(link.getSnapshot().phase).toBe("ready");
      expect(next.reads(dir + "list")).toHaveLength(1);
      await link.refreshCatalog({ reconnected: true });
      expect(next.reads("session-v2/projects/list")).toHaveLength(1);
      expect(next.reads(dir + "list")).toHaveLength(1);
      expect(view(link).sessions).toEqual([sessionId]);
      // An explicit refresh still reads every page again.
      await link.refreshCatalog();
      expect(next.reads(dir + "list")).toHaveLength(2);
      link.dispose();
    });

    test(`a scope that grew while offline reads the new directory push=${push}`, async () => {
      const { link } = await opened2(push);
      link.disconnect();
      const next = new Host(push);
      scoped(next, [projectId, "added"]);
      next.port = link.connect(auth(), next.send);
      await settle();
      expect(next.reads(dir + "list").map((e) => e.params.projectId)).toEqual([projectId]);
      await link.refreshCatalog({ reconnected: true });
      expect(next.reads(dir + "list").filter((e) => e.params.projectId === "added")).toHaveLength(
        1,
      );
      expect(view(link).sessions.sort()).toEqual(["s-added", sessionId].sort());
      link.dispose();
    });

    test(`a scope that shrank while offline drops the removed project at once push=${push}`, async () => {
      const host = new Host(push);
      scoped(host, [projectId, "gone"]);
      const { link } = await connected(push, new Clock(), host);
      await link.refreshCatalog();
      expect(view(link).sessions.sort()).toEqual(["s-gone", sessionId].sort());
      link.disconnect();
      const next = new Host(push);
      const { scope } = scoped(next, [projectId, "gone"]);
      next.port = link.connect(auth(), next.send);
      await settle();
      scope.ids = [projectId];
      await link.refreshCatalog({ reconnected: true });
      expect(view(link).sessions).toEqual([sessionId]);
      link.dispose();
    });

    test(`a restored directory that failed is read again push=${push}`, async () => {
      const { link } = await opened2(push);
      const next = await reconnect(link, push, [dir + "list"]);
      for (const event of next.held.splice(0))
        next.reply(event, { error: { code: -32012, message: "busy" } });
      next.park.clear();
      await settle();
      expect(link.getSnapshot()).toMatchObject({ phase: "ready", error: { code: -32012 } });
      await link.refreshCatalog({ reconnected: true });
      expect(next.reads(dir + "list")).toHaveLength(2);
      expect(view(link).sessions).toEqual([sessionId]);
      link.dispose();
    });
  }
});
