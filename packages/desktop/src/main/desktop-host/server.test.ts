import { EventEmitter } from "node:events";
import { describe, expect, spyOn, test } from "bun:test";
import {
  type SessionHistoryReadMethod,
  sessionV3,
  sessionV3ReadMethods,
  validateSessionV3HostResult,
} from "@cjhyy/code-shell-core/session-v2";
import {
  DesktopHostErrors,
  type DesktopHostIdentity,
  type RpcNotification,
  type RpcResponse,
} from "../../shared/desktop-host-protocol.js";
import { hostSessionVisible } from "../../shared/disk-session-query.js";
import * as desktopLogger from "../desktop-logger.js";
import { outputMethods } from "./output-methods.js";
import {
  DesktopHostServer,
  desktopHostMethods,
  MAX_UNACKED_STREAM_FRAMES,
  type DesktopHostMethod,
} from "./server.js";

import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { SessionDirectoryService, type RestoreProgress } from "@cjhyy/code-shell-host/session-v2";
import { workbenchRoomMethods } from "../../host/rooms/workbench-methods.js";
import { workbenchMemoryPromotion } from "../../host/composition/workbench-memory-promotion.js";
import { workbenchMemoryEdits } from "../../host/composition/workbench-memory-edits.js";
import { memoryOperations } from "../../host/composition/memory.js";
import type { HostDreamJobs } from "../../host/composition/dream-jobs.js";
import { workbenchCatalogEdits } from "../../host/composition/workbench-catalog-edits.js";
import { workbenchSettings } from "../../host/composition/workbench-settings.js";
import { claimBusinessCommit } from "../../host/composition/business-calls.js";

type PortMessage =
  | RpcResponse
  | RpcNotification
  | { jsonrpc: "2.0"; id: null; error: { code: -32600; message: string } };

class TestPort extends EventEmitter {
  messages: PortMessage[] = [];
  closed = false;
  started = false;

  start() {
    this.started = true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  postMessage(message: PortMessage) {
    this.messages.push(message);
    if ("result" in message) this.emit("result");
  }

  request(id: string | number, method: string, params?: Record<string, unknown>) {
    this.emit("message", {
      data: { jsonrpc: "2.0", id, method, ...(params && { params }) },
      ports: [],
    });
  }

  responses(id: string | number) {
    return this.messages.filter((msg): msg is RpcResponse => "id" in msg && msg.id === id);
  }
}

const sessionId = "session";
const revoked = DesktopHostErrors.revoked;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function frame(webContentsId: number, frameGeneration = 1): DesktopHostIdentity {
  return {
    webContentsId,
    frameGeneration,
    frameToken: `f-${webContentsId}-${frameGeneration}`,
    windowKind: "workbench",
  };
}

function connect(server: DesktopHostServer, identity: DesktopHostIdentity) {
  const port = new TestPort();
  server.bind(identity, port);
  port.request(0, "initialize", { protocolVersions: ["2.0"] });
  expect(port.responses(0)[0]).toHaveProperty("result.protocolVersion", "2.0");
  return port;
}

test.each(["port", "workbench"] as const)(
  "a full window reports both request paths on %s rejection",
  async (route) => {
    const log = spyOn(desktopLogger, "dlog").mockImplementation(() => {});
    const pending = Promise.withResolvers<void>();
    const methods = new Map<string, DesktopHostMethod>([
      ["tasks/list", { run: () => pending.promise }],
      ["agent/subscribe", { sessionId: () => sessionId, run: () => pending.promise }],
      ["projects/trust", { run: () => "trusted" }],
    ]);
    const server = new DesktopHostServer("test", methods);
    const identity = frame(1);
    const port = connect(server, identity);
    server.setOwner(sessionId, 1);
    const read = () => server.readWorkbenchOutput(identity, { sessionId });
    try {
      for (let id = 1; id <= 127; id++) port.request(id, "tasks/list");
      const compatibilityRead = read();
      expect(log).not.toHaveBeenCalled();
      if (route === "workbench") await expect(read()).rejects.toThrow("Too many pending");
      port.request(128, "projects/trust", { path: "/private/example" });
      expect(port.responses(128)[0].error?.code).toBe(-32001);
      port.request(129, "projects/trust");
      expect(log.mock.calls).toEqual([
        [
          "desktop-host",
          "desktop_host.request_limit",
          {
            webContentsId: 1,
            frameGeneration: 1,
            rejectedMethod: route === "port" ? "projects/trust" : "agent/subscribe",
            route,
            limit: 128,
            portRequests: 127,
            workbenchRequests: 1,
            byMethod: [
              { method: "tasks/list", count: 127, oldestMs: expect.any(Number) },
              { method: "agent/subscribe", count: 1, oldestMs: expect.any(Number) },
            ],
          },
        ],
      ]);
      pending.resolve();
      await compatibilityRead;
      port.request(130, "projects/trust");
      await tick();
      expect(port.responses(130)[0].result).toBe("trusted");
    } finally {
      pending.resolve();
      log.mockRestore();
    }
  },
);

function fixture() {
  const effects: number[] = [];
  const resume: Array<() => void> = [];
  const method: DesktopHostMethod = {
    sessionId: (params) => (typeof params?.sessionId === "string" ? params.sessionId : ""),
    async run(context, params) {
      if (params?.pause) await new Promise<void>((resolve) => resume.push(resolve));
      context.assertCurrent();
      effects.push(context.identity.webContentsId);
      return context.identity.webContentsId;
    },
  };
  const server = new DesktopHostServer("0.12-test", new Map([["session/use", method]]));
  const a = connect(server, frame(1));
  const b = connect(server, frame(2));
  server.setOwner(sessionId, 1);
  return { server, a, b, effects, resume };
}

describe("Desktop Host grants", () => {
  test("only the bound port supplies identity; renderer requests cannot call Main or change owner", async () => {
    const { a, b, effects } = fixture();
    b.request(1, "session/use", { sessionId, identity: frame(1), webContentsId: 1 });
    b.request(2, "app/getVersion");
    b.request(3, "owner", { sessionId, webContentsId: 2 });
    b.request(4, "session/use", {});
    a.request(1, "session/use", { sessionId, identity: frame(2) });
    await tick();
    expect(b.responses(1)[0]?.error?.code).toBe(revoked);
    expect(b.responses(2)[0]?.error?.code).toBe(-32601);
    expect(b.responses(3)[0]?.error?.code).toBe(-32601);
    expect(b.responses(4)[0]?.error?.code).toBe(-32602);
    expect(a.responses(1)[0]?.result).toBe(1);
    expect(effects).toEqual([1]);
  });

  test("frame replacement cancels an old request and stale close/revoke cannot affect the new frame", async () => {
    const { server, a, effects, resume } = fixture();
    a.request(1, "session/use", { sessionId, pause: true });
    const next = connect(server, frame(1, 2));
    expect(a.closed).toBe(true);
    expect(a.responses(1)[0]?.error?.code).toBe(revoked);
    server.revoke(frame(1));
    server.revoke({ ...frame(1, 2), frameToken: "old-token" });
    a.emit("close");
    const stale = new TestPort();
    server.bind(frame(1), stale);
    expect(stale.closed).toBe(true);
    resume[0]();
    a.request(2, "session/use", { sessionId });
    next.request(1, "session/use", { sessionId });
    await tick();
    expect(next.responses(1)[0]?.result).toBe(1);
    expect(a.responses(1)).toHaveLength(1);
    expect(a.responses(2)).toHaveLength(0);
    expect(effects).toEqual([1]);
  });

  test("owner transfer retires already accepted calls and routes notifications to the new owner", async () => {
    const { server, a, b, effects, resume } = fixture();
    a.request(1, "session/use", { sessionId, pause: true });
    server.notifySession(sessionId, "session/changed", { snapshot: 1 });
    server.setOwner(sessionId, 2);
    expect(a.responses(1)[0]?.error?.code).toBe(revoked);
    server.notifySession(sessionId, "session/changed", { snapshot: 2 });
    a.request(2, "session/use", { sessionId });
    b.request(1, "session/use", { sessionId });
    resume[0]();
    await tick();
    expect(a.responses(1)).toHaveLength(1);
    expect(a.responses(2)[0]?.error?.code).toBe(revoked);
    expect(b.responses(1)[0]?.result).toBe(2);
    expect(a.messages.filter((m) => "method" in m)).toEqual([
      { jsonrpc: "2.0", method: "session/changed", params: { snapshot: 1 } },
    ]);
    expect(b.messages.filter((m) => "method" in m)).toEqual([
      { jsonrpc: "2.0", method: "session/changed", params: { snapshot: 2 } },
    ]);
    expect(effects).toEqual([2]);
  });

  test("returning to an earlier owner never revives requests or clears a reused id", async () => {
    const { server, a, b, effects, resume } = fixture();
    a.request(1, "session/use", { sessionId, pause: true });
    server.setOwner(sessionId, 2);
    b.request(1, "session/use", { sessionId, pause: true });
    server.setOwner(sessionId, 1);
    a.request(1, "session/use", { sessionId, pause: true });
    resume[0]();
    resume[1]();
    await tick();
    expect(effects).toEqual([]);
    expect(a.responses(1)).toHaveLength(1);
    expect(b.responses(1)[0]?.error?.code).toBe(revoked);
    server.setOwner(sessionId, 1);
    resume[2]();
    await tick();
    expect(a.responses(1).map((r) => r.error?.code ?? r.result)).toEqual([revoked, 1]);
    expect(effects).toEqual([1]);
  });

  test("a pending delete invalidates in-flight grants, new calls, and notifications, including after rollback", async () => {
    const { server, a, b, effects, resume } = fixture();
    a.request(1, "session/use", { sessionId, pause: true });
    server.setDeleting(sessionId, true);
    server.notifySession(sessionId, "session/changed", {});
    a.request(2, "session/use", { sessionId });
    server.setOwner(sessionId, 2);
    b.request(1, "session/use", { sessionId });
    server.setDeleting(sessionId, false);
    b.request(2, "session/use", { sessionId });
    resume[0]();
    await tick();
    expect(a.responses(1).map((r) => r.error?.code)).toEqual([revoked]);
    expect(a.responses(2)[0]?.error?.code).toBe(revoked);
    expect(b.responses(1)[0]?.error?.code).toBe(revoked);
    expect(b.responses(2)[0]?.result).toBe(2);
    expect(a.messages.some((m) => "method" in m)).toBe(false);
    server.setOwner(sessionId, null);
    b.request(3, "session/use", { sessionId });
    expect(b.responses(3)[0]?.error?.code).toBe(revoked);
    expect(effects).toEqual([2]);
  });

  test("the hosted read returns the existing catalog and rejects unrelated arguments", async () => {
    const { listDesktopLinkProviders } = await import("../link-provider-catalog.js");
    const server = new DesktopHostServer("0.12-test", desktopHostMethods());
    const port = connect(server, frame(1));
    port.request(1, "links/listLocalProviders", { sessionId });
    const reply = new Promise<void>((resolve) => port.once("result", resolve));
    port.request(2, "links/listLocalProviders");
    await reply;
    expect(port.responses(1)[0]?.error?.code).toBe(-32602);
    expect(port.responses(2)[0]?.result).toEqual(await listDesktopLinkProviders());
  });

  test("the private storage query is not a workbench method", async () => {
    const port = connect(new DesktopHostServer("test", desktopHostMethods()), frame(1));
    port.request(1, "host/listDiskSessions", { limit: 200 });
    await tick();
    expect(port.responses(1)[0]?.error?.code).toBe(-32601);
  });

  test("initialization negotiates the protocol before discovery and rejects unexpected port transfer", () => {
    const server = new DesktopHostServer("0.12-test", desktopHostMethods());
    const port = new TestPort();
    server.bind(frame(1), port);
    expect(port.started).toBe(true);
    port.request(1, "links/listLocalProviders");
    port.request(2, "initialize", { protocolVersions: ["1.0"] });
    expect(port.responses(1)[0]?.error?.code).toBe(-32600);
    expect(port.responses(2)[0]?.error?.code).toBe(-32602);
    port.request(3, "initialize", { protocolVersions: ["2.0"] });
    expect(port.responses(3)[0]?.result).toMatchObject({
      protocolVersion: "2.0",
      host: { kind: "electron", version: "0.12-test" },
      methods: ["links/listLocalProviders"],
      contracts: expect.any(Object),
    });
    const extraPort = new TestPort();
    port.emit("message", { data: {}, ports: [extraPort] });
    expect(extraPort.closed).toBe(true);
    expect(port.closed).toBe(true);
  });
});

test("replacing a document revokes its waiting writes without undoing a committed decision", () => {
  const server = new DesktopHostServer("test", new Map());
  const first = frame(3);
  connect(server, first);
  const pending = server.reserveDocumentCommit(first);
  const committed = server.reserveDocumentCommit(first);
  expect(Atomics.compareExchange(committed.permit, 0, 0, 1)).toBe(0);
  connect(server, frame(3, 2));
  expect(Atomics.load(pending.permit, 0)).toBe(-1);
  expect(Atomics.load(committed.permit, 0)).toBe(1);
  expect(() => server.reserveDocumentCommit(first)).toThrow();
  pending.release();
  committed.release();
});

test("approval snapshots are scoped to the document's current sessions and worker generation", async () => {
  const { HostApprovalState } = await import("./approval-state.js");
  let now = 1;
  const state = new HostApprovalState(
    (id, owner) => server.allows(id, owner),
    () => now,
  );
  const server: DesktopHostServer = new DesktopHostServer(
    "test",
    new Map([["agent/pendingApprovals", state.method]]),
  );
  const first = connect(server, frame(1)),
    second = connect(server, frame(2));
  server.setOwner("mine", 1);
  server.setOwner("theirs", 2);
  const observe = (method: string, params: Record<string, unknown>) => {
    const message = { jsonrpc: "2.0", method, params };
    state.observe({ message, line: JSON.stringify(message) });
  };
  const request = (sessionId: string) =>
    observe("agent/approvalRequest", {
      sessionId,
      requestId: "r",
      expiresAt: 10,
      request: { toolName: "Read" },
    });
  const read = async (
    port: TestPort,
    id: number,
    since?: { epoch: string; stateVersion: number },
  ) => {
    port.request(id, "agent/pendingApprovals", since ? { since } : {});
    await tick();
    return port.responses(id)[0]!.result as {
      epoch: string;
      stateVersion: number;
      pending?: { sessionId: string }[];
    };
  };
  request("mine");
  const { HostBusinessCalls } = await import("../../host/composition/business-calls.js");
  const native = new HostBusinessCalls(state.native);
  expect(await native.run("phone", "approvals/pendingSessions", { sessionIds: ["theirs", "mine"] })).toEqual(["mine"]);
  expect(await native.run("read", "approvals/replay", { scope: "window", owner: 2 })).toEqual([]);
  await expect(
    native.run("deny", "approvals/resolve", { owner: 2, sessionId: "mine", requestId: "r" }),
  ).rejects.toThrow();
  expect(
    await native.run("phone", "approvals/find", { sessionId: "mine", requestId: "r" }),
  ).toMatchObject({ sessionId: "mine", requestId: "r" });
  const initial = await read(first, 1);
  expect(initial.pending?.map((p) => p.sessionId)).toEqual(["mine"]);
  const cursor = { epoch: initial.epoch, stateVersion: initial.stateVersion };
  request("theirs");
  expect(await read(first, 2, cursor)).toEqual(cursor);
  expect((await read(second, 3)).pending?.map((p) => p.sessionId)).toEqual(["theirs"]);
  server.setOwner("mine", 2);
  expect((await read(first, 4, cursor)).pending).toEqual([]);
  const both = await read(second, 5);
  expect(both.pending).toHaveLength(2);
  observe("agent/approvalResolved", { sessionId: "mine", requestId: "r" });
  expect((await read(second, 6)).pending).toHaveLength(1);
  now = 11;
  expect((await read(second, 7)).pending).toEqual([]);
  state.reset(2);
  expect((await read(first, 8, cursor)).epoch).not.toBe(initial.epoch);
});

test("unowned disk-history reads are withdrawn on ownership changes even after returning to unowned", async () => {
  const { HostSessionAuthority, HostPortAuthority } = await import("./authority.js");
  const sessions = new HostSessionAuthority();
  const a = new HostPortAuthority(
    { webContentsId: 1, frameGeneration: 1, frameToken: "one", windowKind: "workbench" },
    sessions,
  );
  const b = new HostPortAuthority(
    { webContentsId: 2, frameGeneration: 1, frameToken: "two", windowKind: "workbench" },
    sessions,
  );
  const first = a.captureHistoryRead("past");
  expect(first.historical).toBe(true);
  sessions.setOwner("past", 2);
  expect(() => a.captureHistoryRead("past")).toThrow();
  const owned = b.captureHistoryRead("past");
  expect(owned.historical).toBe(false);
  sessions.setOwner("past", null);
  expect(() => first.assertCurrent()).toThrow();
  expect(() => owned.assertCurrent()).toThrow();
  const fresh = a.captureHistoryRead("past");
  first.release?.();
  expect(() => fresh.assertCurrent()).not.toThrow();
  sessions.setDeleting("past", true);
  expect(() => fresh.assertCurrent()).toThrow();
  expect(() => b.captureHistoryRead("past")).toThrow();
  sessions.setDeleting("past", false);
  expect(() => fresh.assertCurrent()).toThrow();
  fresh.release?.();
});

test("only the admitted phone request mirrors committed output from an unowned session", async () => {
  const { server, a, b } = fixture();
  server.setOwner(sessionId, null);
  const start = a.messages.length;
  const input = {
    type: "session_user_message" as const,
    text: "follow up",
    clientMessageId: "phone-message",
  };
  const release = server.observeMobileRun("phone-rpc", sessionId, input);
  const push = (
    type: string,
    requestId = "phone-rpc",
    id = sessionId,
    origin: "worker" | "owned" = "worker",
  ) =>
    server.notifyOutput({
      origin,
      requestId,
      envelope: { sessionId: id, event: { type }, seq: 9, epoch: "epoch" },
    });
  push("hidden", "other-rpc");
  push("hidden", "phone-rpc", "other-session");
  push("hidden", "phone-rpc", sessionId, "owned");
  expect(a.messages).toHaveLength(start);
  for (const type of ["session_started", "text_delta", "turn_complete"]) push(type);
  expect(a.messages.slice(start).map((frame) => (frame as RpcNotification).params?.event)).toEqual([
    input,
    { type: "session_started" },
    { type: "text_delta" },
    { type: "turn_complete" },
  ]);
  expect(b.messages.slice(-4)).toEqual(a.messages.slice(-4));
  b.request(82, "session/use", { sessionId });
  await tick();
  expect(b.responses(82)[0]?.error?.code).toBe(revoked);
  release();
  push("after-release");
  expect(a.messages).toHaveLength(start + 4);
  for (const transition of ["owner", "deleting"]) {
    server.observeMobileRun("phone-rpc", sessionId, input);
    if (transition === "owner") {
      server.setOwner(sessionId, 1);
      server.setOwner(sessionId, null);
    } else {
      server.setDeleting(sessionId, true);
      server.setDeleting(sessionId, false);
    }
    push("after-revocation");
    expect(a.messages).toHaveLength(start + 4);
  }
});

test("only trusted, live shared views receive root-owned output and they never gain a session mutation grant", async () => {
  const { server, a, b } = fixture();
  server.setStreamView(sessionId, true);
  server.notifySession(sessionId, "agent/streamEvent", { sessionId });
  expect(a.messages.at(-1)).toHaveProperty("method", "agent/streamEvent");
  expect(b.messages.at(-1)).toHaveProperty("method", "agent/streamEvent");
  b.request(73, "session/use", { sessionId });
  await tick();
  expect(b.responses(73)[0]?.error?.code).toBe(revoked);
  server.setDeleting(sessionId, true);
  const count = a.messages.length;
  server.notifySession(sessionId, "agent/streamEvent", { sessionId });
  expect(a.messages.length).toBe(count);
  server.setStreamView(sessionId, false);
  server.setDeleting(sessionId, false);
  server.setOwner(sessionId, 2);
  server.notifySession(sessionId, "agent/streamEvent", { sessionId });
  expect(a.messages.length).toBe(count);
  expect(b.messages.at(-1)).toHaveProperty("method", "agent/streamEvent");
});

test("a shared output stream does not expose session files or configuration to spectators", async () => {
  let reads = 0;
  const server = new DesktopHostServer(
    "test",
    new Map([
      [
        "files/list",
        {
          historyRead: "operation" as const,
          sessionId: () => sessionId,
          run() {
            return ++reads;
          },
        },
      ],
    ]),
  );
  const owner = connect(server, frame(1));
  const spectator = connect(server, frame(2));
  server.setStreamView(sessionId, true);
  spectator.request(1, "files/list", { sessionId });
  await tick();
  expect(spectator.responses(1)[0]?.error?.code).toBe(revoked);
  server.setOwner(sessionId, 1);
  spectator.request(2, "files/list", { sessionId });
  owner.request(3, "files/list", { sessionId });
  await tick();
  expect(spectator.responses(2)[0]?.error?.code).toBe(revoked);
  expect(owner.responses(3)[0]?.result).toBe(1);
  expect(reads).toBe(1);
});

test("disk-history recovery checks visibility after I/O and legacy IPC uses the same frame grant", async () => {
  const snapshot = { epoch: "test", events: [], nextSeq: 1, topLevelRunning: false };
  let visible = true;
  let resolveRead: (() => void) | undefined;
  let reads = 0;
  const methods = outputMethods(
    async () => {
      reads++;
      await new Promise<void>((resolve) => {
        resolveRead = resolve;
      });
      return snapshot;
    },
    async () => ({ sessions: visible ? [{ id: sessionId, mtime: 1 }] : [], nextCursor: null }),
  );
  const server = new DesktopHostServer("test", methods);
  const a = connect(server, frame(1));
  const b = connect(server, frame(2));
  a.request(1, "agent/subscribe", { sessionId });
  await tick();
  visible = false;
  resolveRead!();
  await tick();
  expect(a.responses(1)[0]?.error?.code).toBe(revoked);
  b.request(2, "agent/subscribe", { sessionId });
  await tick();
  expect(b.responses(2)[0]?.error?.code).toBe(revoked);
  expect(reads).toBe(1);
  server.setOwner(sessionId, 1);
  const legacy = server.readWorkbenchOutput(frame(1), { sessionId });
  server.setOwner(sessionId, 2);
  server.setOwner(sessionId, 1);
  resolveRead!();
  await expect(legacy).rejects.toThrow("revoked");
  await expect(server.readWorkbenchOutput(frame(2), { sessionId })).rejects.toThrow("revoked");
  await expect(server.readWorkbenchOutput(frame(1, 2), { sessionId })).rejects.toThrow("revoked");
});

test("disk-history reads admit an archived session the workbench opened from the archive", async () => {
  const snapshot = { epoch: "test", events: [], nextSeq: 1, topLevelRunning: false };
  const queries: Array<Record<string, unknown>> = [];
  const methods = outputMethods(
    async () => snapshot,
    async (options) => {
      queries.push({ ...options });
      // The catalog hides archived rows unless the caller opts in.
      return {
        sessions: options.includeArchived ? [{ id: sessionId, mtime: 1, archivedAt: 1 }] : [],
        nextCursor: null,
      };
    },
  );
  const server = new DesktopHostServer("test", methods);
  const a = connect(server, frame(1));
  a.request(1, "agent/subscribe", { sessionId });
  await tick();
  expect(a.responses(1)[0]?.error).toBeUndefined();
  expect(a.responses(1)[0]?.result).toEqual(snapshot);
  expect(queries.every((query) => query.includeArchived === true)).toBe(true);
});

test("host visibility counts archived sessions but not deleted or foreign rows", async () => {
  const rows: Record<string, { archivedAt?: number }> = { live: {}, archived: { archivedAt: 1 } };
  const list = async (options: { sessionId?: string; includeArchived?: boolean }) => {
    const row = options.sessionId ? rows[options.sessionId] : undefined;
    const shown = row && (row.archivedAt === undefined || options.includeArchived);
    return {
      sessions: shown ? [{ id: options.sessionId!, mtime: 1, ...row }] : [],
      nextCursor: null,
    };
  };
  expect(await hostSessionVisible(list as never, "live")).toBe(true);
  expect(await hostSessionVisible(list as never, "archived")).toBe(true);
  expect(await hostSessionVisible(list as never, "deleted")).toBe(false);
  // A catalog row for another id never stands in for the requested session.
  const wrong = async () => ({ sessions: [{ id: "other", mtime: 1 }], nextCursor: null });
  expect(await hostSessionVisible(wrong as never, "live")).toBe(false);
});

test("a lagging window stops receiving output, keeps control messages and resyncs once caught up", () => {
  const server = new DesktopHostServer("test", new Map());
  const port = new TestPort();
  server.bind(frame(1), port);
  port.request(0, "initialize", { protocolVersions: ["2.0"], streamAck: true });
  server.setOwner(sessionId, 1);
  server.setOwner("other", 1);
  const ack = (received: number) =>
    port.emit("message", {
      data: { jsonrpc: "2.0", method: "host/streamAck", params: { received } },
      ports: [],
    });
  const streamed = () =>
    port.messages.filter((m) => "method" in m && m.method === "agent/streamEvent").length;
  for (let i = 0; i < MAX_UNACKED_STREAM_FRAMES + 1; i++)
    server.notifySession(sessionId, "agent/streamEvent", { sessionId, i });
  expect(streamed()).toBe(MAX_UNACKED_STREAM_FRAMES + 1);
  // Past the bound: output is withheld, control still arrives.
  server.notifySession(sessionId, "agent/streamEvent", { sessionId, i: "late" });
  server.notifySession("other", "agent/streamEvent", { sessionId: "other" });
  server.notifySession(sessionId, "session/changed", { snapshot: 9 });
  expect(streamed()).toBe(MAX_UNACKED_STREAM_FRAMES + 1);
  expect(port.messages.at(-1)).toHaveProperty("method", "session/changed");
  // A partial catch-up keeps withholding; draining everything resyncs.
  ack(MAX_UNACKED_STREAM_FRAMES);
  expect(port.messages.some((m) => "method" in m && m.method === "host/streamResync")).toBe(false);
  ack(1);
  expect(port.messages.at(-1)).toEqual({
    jsonrpc: "2.0",
    method: "host/streamResync",
    params: { sessionIds: [sessionId, "other"] },
  });
  server.notifySession(sessionId, "agent/streamEvent", { sessionId, i: "after" });
  expect(port.messages.at(-1)).toHaveProperty("params.i", "after");
});

test("a window that does not acknowledge output is never throttled", () => {
  const { server, a } = fixture();
  for (let i = 0; i < MAX_UNACKED_STREAM_FRAMES + 10; i++)
    server.notifySession(sessionId, "agent/streamEvent", { sessionId, i });
  expect(a.messages.at(-1)).toHaveProperty("params.i", MAX_UNACKED_STREAM_FRAMES + 9);
});


test("workbench settings commit under their document and session grant and await the matching refresh", async () => {
  const captured: Array<{ permit: Int32Array; resume: () => void }> = [];
  const effects = {
    git: true,
    pet: false,
    panelApps: false,
    pluginCommands: false,
    externalVisibility: false,
  };
  const commits: unknown[] = [];
  const receipts: string[] = [];
  const db = {
    async request(method: string, { input, permit }: { input: unknown; permit: Int32Array }) {
      expect(method).toBe("settings/patch");
      const gate = Promise.withResolvers<void>();
      captured.push({ permit, resume: gate.resolve });
      await gate.promise;
      claimBusinessCommit(permit);
      commits.push(input);
      return effects;
    },
  } as unknown as StateStorage;
  const methods = new Map<string, DesktopHostMethod>();
  const server = new DesktopHostServer("test", methods);
  const service = workbenchSettings(
    Promise.resolve(db),
    async () => ({ sessions: [], nextCursor: null }),
    (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
    (id, flags) => {
      expect(flags).toEqual(effects);
      receipts.push(id);
    },
  );
  methods.set("settings/patch", service.method);
  const identity = frame(9);
  const port = connect(server, identity);
  const project = { scope: "project", target: { sessionId }, patch: { git: {} } };
  const user = { scope: "user", patch: { git: {} } };
  server.setOwner(sessionId, 9);
  port.request(1, "settings/patch", { ...user, frameToken: "other" });
  port.request(2, "settings/patch", { ...user, target: { sessionId } });
  port.request(3, "settings/patch", { ...project, target: { cwd: "/fictional" } });
  await tick();
  for (const id of [1, 2, 3]) expect(port.responses(id)[0]?.error?.code).toBe(-32602);
  expect(captured).toHaveLength(0);

  for (const [index, key] of ["panelAppBindings", "panelAppPins", "panelAppOverrides"].entries()) {
    const id = 100 + index;
    port.request(id, "settings/patch", { scope: "user", patch: { [key]: {} } });
    await tick();
    expect(port.responses(id)[0]?.error).toMatchObject({
      code: -32602,
      message: "Panel project bindings must use the reviewed project binding API",
    });
  }
  expect(captured).toHaveLength(0);

  port.request(4, "settings/patch", project);
  await tick();
  server.setOwner(sessionId, 10);
  captured[0]!.resume();
  await tick();
  expect(port.responses(4)[0]?.error?.code).toBe(revoked);
  expect(commits).toEqual([]);

  port.request(5, "settings/patch", user);
  await tick();
  captured[1]!.resume();
  await tick();
  expect(commits).toEqual([user]);
  expect(receipts).toHaveLength(1);
  expect(port.responses(5)).toEqual([]);
  service.receive({ type: "settings-refreshed", requestId: "unrelated", ok: true });
  expect(port.responses(5)).toEqual([]);
  service.receive({ type: "settings-refreshed", requestId: receipts[0], ok: true });
  await tick();
  expect(port.responses(5)[0]?.result).toBeNull();

  port.request(6, "settings/patch", user);
  await tick();
  connect(server, frame(9, 2));
  captured[2]!.resume();
  await tick();
  expect(commits).toEqual([user]);
  expect(receipts).toHaveLength(1);
  service.close();
});

test("catalog grants exclude native pickers and revoke uncommitted document and session edits", async () => {
  const commits: string[] = [];
  const gates: Array<() => void> = [];
  const db = {
    async request(name: string, { permit }: { permit: Int32Array }) {
      await new Promise<void>((resolve) => gates.push(resolve));
      claimBusinessCommit(permit);
      commits.push(name);
      return { result: { ok: true } };
    },
  } as unknown as StateStorage;
  const methods = new Map<string, DesktopHostMethod>();
  const server = new DesktopHostServer("test", methods);
  for (const [name, route] of workbenchCatalogEdits(
    Promise.resolve(db),
    async () => ({ sessions: [], nextCursor: null }),
    (ctx) => server.reserveDocumentCommit(ctx.identity, ctx),
  ))
    methods.set(name, route);
  const port = connect(server, frame(9));
  expect(methods.has("sources/uploadPicked")).toBe(false);
  port.request(1, "sources/bind", { projectId: "fixture", binding: {}, cwd: "/arbitrary" });
  port.request(2, "capabilities/setOverride", {
    target: { cwd: "/arbitrary" },
    id: "task",
    state: "on",
  });
  port.request(3, "capabilities/setEnabled", {
    scope: "user",
    target: { projectId: "fixture" },
    id: "task",
    on: true,
  });
  const scoped = { target: { sessionId }, id: "task", state: "off" };
  port.request(4, "capabilities/setOverride", scoped);
  await tick();
  for (const id of [1, 2, 3]) expect(port.responses(id)[0]?.error?.code).toBe(-32602);
  expect(port.responses(4)[0]?.error?.code).toBe(revoked);
  expect(gates).toHaveLength(0);
  server.setOwner(sessionId, 9);
  port.request(5, "capabilities/setOverride", scoped);
  await tick();
  server.setOwner(sessionId, 10);
  gates.shift()!();
  await tick();
  expect(port.responses(5)[0]?.error?.code).toBe(revoked);
  port.request(8, "models/saveEntry", { entry: { id: "fixture" } });
  await tick();
  expect(port.responses(8)[0]?.error?.code).toBe(-32602);
  port.request(6, "models/saveEntry", { entry: { id: "fixture" }, expected:null });
  await tick();
  gates.shift()!();
  await tick();
  expect(port.responses(6)[0]?.result).toEqual({ ok: true });
  port.request(7, "sources/delete", { id: "fixture" });
  await tick();
  connect(server, frame(9, 2));
  gates.shift()!();
  await tick();
  expect(commits).toEqual(["models/saveEntry"]);
});

test("memory writes revoke their storage permit and cancel the queued Dream when its document leaves", async () => {
  const stored: string[] = [];
  const writing = Promise.withResolvers<void>();
  const db = {
    async request(name: string, { permit }: { permit: Int32Array }) {
      await writing.promise;
      claimBusinessCommit(permit);
      stored.push(name);
      return { result: true };
    },
  } as unknown as StateStorage;
  const entered = Promise.withResolvers<AbortSignal>();
  const dreams = {
    run(_input: unknown, { signal }: { signal: AbortSignal }) {
      entered.resolve(signal);
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }),
      );
    },
  } as unknown as HostDreamJobs;
  const methods = new Map<string, DesktopHostMethod>();
  const server = new DesktopHostServer("test", methods);
  for (const [name, route] of workbenchMemoryEdits(
    memoryOperations(Promise.resolve(db), dreams),
    (ctx, abort) => server.reserveDocumentCommit(ctx.identity, ctx, abort),
  ))
    methods.set(name, route);
  const port = connect(server, frame(4));
  expect(methods.has("memory/discardProfilePromotion")).toBe(false);
  port.request(1, "memory/delete", { owner: 7 });
  port.request(2, "memory/dream", { level: "system" });
  await tick();
  expect(port.responses(1)[0]?.error?.code).toBe(-32602);
  expect(port.responses(2)[0]?.error).toBeDefined();
  port.request(3, "memory/dream", { level: "user" });
  const signal = await entered.promise;
  port.request(4, "memory/reject", { name: "owned-pending" });
  await tick();
  connect(server, frame(4, 2));
  expect(signal.aborted).toBe(true);
  writing.resolve();
  await tick();
  expect(stored).toEqual([]);
});

test("a profile memory confirmation belongs to one workbench document and one preview", async () => {
  const owners = new Map<string, string>();
  const commits: string[] = [];
  const cleared: string[] = [];
  const reviewId = "00000000-0000-4000-8000-000000000001";
  const business = {
    async run(_id: string, method: string, args: unknown) {
      const { owner, value } = args as { owner: string; value: { reviewId?: string } };
      if (method === "memory/previewProfilePromotion") {
        owners.set(owner, reviewId);
        return { reviewId };
      }
      if (method === "memory/discardProfilePromotion") {
        cleared.push(owner);
        owners.delete(owner);
        return;
      }
      if (!owners.has(owner) || owners.get(owner) !== value.reviewId) throw Error("wrong review");
      commits.push(owner);
      return { profileName: "fixture" };
    },
    revoke() {},
  };
  const methods = new Map(workbenchMemoryPromotion(business, async () => "/registered"));
  const server = new DesktopHostServer("test", methods);
  const first = connect(server, frame(8));
  const second = connect(server, frame(9));
  const input = {
    cwd: "/registered",
    profileName: "fixture",
    source: { scope: "user", id: "fixture" },
    draft: { name: "copy", description: "", content: "owned source", type: "reference" },
  };
  first.request(1, "memory/previewProfilePromotion", { ...input, owner: 7 });
  first.request(2, "memory/previewProfilePromotion", input);
  await tick();
  expect(first.responses(1)[0]?.error?.code).toBe(-32602);
  expect(first.responses(2)[0]?.result).toEqual({ reviewId });
  const confirm = { cwd: input.cwd, reviewId };
  second.request(3, "memory/commitProfilePromotion", confirm);
  await tick();
  expect(second.responses(3)[0]?.error?.message).toContain("expired");
  expect(owners.size).toBe(1);
  const replacement = connect(server, frame(8, 2));
  expect(owners.size).toBe(0);
  replacement.request(4, "memory/commitProfilePromotion", confirm);
  await tick();
  expect(replacement.responses(4)[0]?.error?.message).toContain("expired");
  replacement.request(5, "memory/previewProfilePromotion", input);
  await tick();
  replacement.request(6, "memory/commitProfilePromotion", confirm);
  replacement.request(7, "memory/commitProfilePromotion", confirm);
  await tick();
  expect(replacement.responses(6)[0]?.result).toEqual({ profileName: "fixture" });
  expect(replacement.responses(7)[0]?.error?.message).toContain("in progress");
  expect(commits).toHaveLength(1);
  expect(new Set(cleared).size).toBe(2);
  expect(typeof commits[0]).toBe("string");
});

test("Room routes reject private authority fields and revoke a pending action with its workbench document", async () => {
  const waiting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  const accepted: string[] = [];
  const rooms: ReturnType<Parameters<typeof workbenchRoomMethods>[0]> = {
    async workbench(call, document, signal) {
      entered.resolve(signal);
      await waiting.promise;
      document.assertCurrent();
      accepted.push(call.op);
      return false;
    },
  };
  const server = new DesktopHostServer("test", new Map(workbenchRoomMethods(() => rooms)));
  const port = connect(server, frame(5));
  const roomId = "room_fixture_1";
  // Windows read room history from the room Session; the old room reads are not routes.
  port.request(1, "rooms/messages", { roomId });
  port.request(2, "rooms/historyPage", { roomId, request: { sinceSeq: 0 } });
  port.request(3, "rooms/send", { roomId, text: "message", inputId: "m1", owner: 6 });
  port.request(4, "rooms/respond", {
    roomId,
    turnId: "turn",
    requestId: "approval",
    decision: { behavior: "other" },
  });
  await tick();
  port.request(6, "rooms/close", { roomId, flow: "untrusted" });
  port.request(7, "rooms/end", { roomId: "../other" });
  await tick();
  for (const id of [1, 2]) expect(port.responses(id)[0]?.error?.code).toBe(-32601);
  for (const id of [3, 4, 6, 7]) expect(port.responses(id)[0]?.error?.code).toBe(-32602);
  port.request(5, "rooms/send", { roomId, text: "pending", inputId: "m2" });
  const signal = await entered.promise;
  connect(server, frame(5, 2));
  expect(signal.aborted).toBe(true);
  waiting.resolve();
  await tick();
  expect(accepted).toEqual([]);
});

test("linked Room takeover uses only the current authenticated workbench document", async () => {
  const waiting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<AbortSignal>();
  const accepted: Array<{ sessionId: string; owner: number }> = [];
  const rooms: ReturnType<Parameters<typeof workbenchRoomMethods>[0]> = {
    async workbench(call, document, signal) {
      if (call.op !== "takeOver") throw Error("unexpected Room operation");
      if (call.sessionId === "stale-thread") {
        entered.resolve(signal);
        await waiting.promise;
      }
      document.assertCurrent();
      accepted.push({ sessionId: call.sessionId, owner: document.id });
      return { roomId: call.roomId, status: "running", mode: "default", cwd: call.cwd };
    },
  };
  const server = new DesktopHostServer("test", new Map(workbenchRoomMethods(() => rooms)));
  const port = connect(server, frame(5));
  const method = "rooms/takeOverLinkedSession";
  const input = { roomId: "room_fixture_1", sessionId: "thread", cwd: "/registered", kind: "codex" };
  port.request(1, method, { ...input, owner: 7 });
  port.request(2, method, { ...input, kind: "invalid" });
  port.request(3, method, { ...input, sessionId: "" });
  port.request(4, method, { ...input, mode: "bypassPermissions" });
  await tick();
  for (const id of [1, 2, 3, 4]) expect(port.responses(id)[0]?.error?.code).toBe(-32602);
  expect(accepted).toEqual([]);

  port.request(5, method, input);
  await tick();
  expect(port.responses(5)[0]?.result).toEqual({
    roomId: input.roomId,
    status: "running",
    mode: "default",
    cwd: input.cwd,
  });
  port.request(6, method, { ...input, sessionId: "stale-thread" });
  const signal = await entered.promise;
  connect(server, frame(5, 2));
  expect(signal.aborted).toBe(true);
  waiting.resolve();
  await tick();
  expect(accepted).toEqual([{ sessionId: input.sessionId, owner: 5 }]);
});

describe("negotiated history on Desktop Host ports", () => {
  const hostId = "host";
  const projects = "session-v2/projects/list";
  const turns = "session-v2/turns/list";
  const items = "session-v2/items/list";
  const read = "session-v2/items/read";
  const open = "session-v2/sessions/open";
  const changes = "session-v2/sessions/changes";
  const history = [open, turns, items, read, changes];
  const address = { hostId, sessionId };
  const hello = { sessionVersions: [3] };
  const offer = (...methods: string[]) => ({
    sessionVersion: 3,
    hostId,
    capabilities: { methods, maxTurnsPage: 100, maxItemsPage: 200, push: false },
  });

  function setup(
    initialize: DesktopHostMethod["run"],
    result: (method: string, ...args: Parameters<DesktopHostMethod["run"]>) => unknown,
  ) {
    const calls: string[] = [];
    const reads = new Map<string, DesktopHostMethod>();
    for (const method of [projects, ...sessionV3ReadMethods]) {
      reads.set(method, {
        ...(history.includes(method) && {
          historyRead: "session-v2" as const,
          sessionId: () => sessionId,
        }),
        run(context, params) {
          calls.push(method);
          return result(method, context, params);
        },
      });
    }
    const server = new DesktopHostServer("test", new Map(), undefined, {
      initialize: { run: initialize },
      reads,
    });
    return { server, calls };
  }

  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
  const escaped = "\u0001".repeat(256);
  const tooLarge = { code: -32603, message: "会话历史读取响应超过字节上限" };
  const detail = { ...address, turnId: "t", itemIds: ["i0", "i1", "i2"] };

  async function historyPort(method: SessionHistoryReadMethod, run: DesktopHostMethod["run"]) {
    const { server, calls } = setup(
      () => offer(method),
      (_, context, params) => run(context, params),
    );
    const port = connect(server, frame(1));
    port.request(1, "initialize", hello);
    await tick();
    expect(port.responses(1)[0]?.result).toEqual(offer(method));
    return { port, calls };
  }

  function page(method: SessionHistoryReadMethod, size: number, notLoaded = false) {
    const data = detail.itemIds.map((itemId, ordinal) => ({
      itemId,
      turnId: "t",
      ordinal,
      ordinalInFrame: 0,
      updatedOrdinal: ordinal,
      status: "failed",
      source: { channel: "native" },
      type: "notice",
      level: "error",
      notice: "error",
      text: { text: "合成正文" },
    }));
    const turn = {
      turnId: "t",
      ordinal: 0,
      updatedOrdinal: 2,
      status: "failed",
      stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
      itemsView: "summary",
      items: data,
    };
    const results = {
      [open]: {
        session: {
          ...address,
          projectId: "p",
          kind: "work",
          source: { runtime: "native", origin: "desktop" },
          title: "合成会话",
          titleSource: "custom",
          createdAt: 1,
          lastActivityAt: 2,
          runState: "idle",
          settings: {},
          effective: {},
          pendingQuestions: 0,
          pendingApprovals: 0,
        },
        incarnation: "first",
        // A notLoaded page has no items. Fill the same byte budget with
        // three bounded turn errors, keeping the metadata-only shape valid.
        turns: notLoaded
          ? data.map(({ itemId, text, ordinal }) => ({
              turnId: itemId,
              ordinal,
              updatedOrdinal: ordinal,
              status: "failed",
              stats: turn.stats,
              itemsView: "notLoaded",
              error: text,
            }))
          : [turn],
        watermark: 2,
        pending: { questions: [], approvals: [] },
      },
      [turns]: { data: [turn] },
      [items]: { data },
      [read]: { data, missing: [] },
    };
    const result = results[method];
    // 每个控制字符转义为 6 字节，分给三条后各条原文都在 64 KiB 内。
    const chunk = "\u0001".repeat(Math.floor((size - bytes(result)) / (6 * data.length)));
    for (const item of data) item.text.text += chunk;
    data[0]!.text.text += "x".repeat(size - bytes(result));
    validateSessionV3HostResult(method, result);
    expect(bytes(result)).toBe(size);
    return result;
  }

  test("默认摘要满页保留普通标识，转义后超限只回固定错误，同一标识可读小页", async () => {
    const ascii = "a".repeat(256);
    let result = page(open, 101_376);
    const { port } = await historyPort(open, () => result);
    for (const id of [ascii, escaped]) port.request(id, open, address);
    await tick();
    expect(bytes(port.responses(ascii)[0])).toBe(101_667);
    expect(port.responses(ascii)[0]?.result).toEqual(result);
    expect(bytes({ jsonrpc: "2.0", id: escaped, result })).toBe(102_947);
    const [reply] = port.responses(escaped);
    expect(bytes(reply)).toBeLessThanOrEqual(102_400);
    expect(reply?.error).toEqual(tooLarge);
    expect(reply).toEqual({ jsonrpc: "2.0", id: escaped, error: tooLarge });
    expect(bytes(reply)).toBe(1640);
    result = page(open, 2048);
    port.request(escaped, open, address);
    await tick();
    expect(port.responses(escaped)[1]).toEqual({ jsonrpc: "2.0", id: escaped, result });
  });

  test("信封从 1024 增至 1025 字节时开始检查，长标识仍可读装得下的整页", async () => {
    let result = page(open, 101_376);
    const { port } = await historyPort(open, () => result);
    const id = "x".repeat(989);
    port.request(id, open, address);
    port.request(id + "x", open, address);
    await tick();
    expect(bytes(port.responses(id)[0])).toBe(102_400);
    expect(port.responses(id + "x")[0]?.error).toEqual(tooLarge);
    const long = "文".repeat(32_000);
    result = page(open, 6365);
    port.request(long, open, address);
    await tick();
    expect(port.responses(long)[0]).toEqual({ jsonrpc: "2.0", id: long, result });
    expect(bytes(port.responses(long)[0])).toBe(102_400);
  });

  const summaryLimit = 100 * 1024;
  const pageLimit = 1024 * 1024;
  test.each([
    [open, address, summaryLimit],
    [open, { ...address, initialTurnsPage: { limit: 1 } }, summaryLimit],
    [open, { ...address, initialTurnsPage: { itemsView: "summary" } }, summaryLimit],
    [open, { ...address, initialTurnsPage: { itemsView: "full" } }, pageLimit],
    [open, { ...address, initialTurnsPage: { itemsView: "notLoaded" } }, pageLimit],
    [turns, { ...address, itemsView: "summary" }, pageLimit],
    [items, address, pageLimit],
    [read, detail, pageLimit],
  ] as const)("%s 按请求 %j 的预算 %i 放行等号、拒绝多一个字节", async (method, params, limit) => {
    const seen: unknown[] = [];
    const notLoaded =
      "initialTurnsPage" in params &&
      "itemsView" in params.initialTurnsPage &&
      params.initialTurnsPage.itemsView === "notLoaded";
    let result = page(method, limit - 1571, notLoaded);
    const { port } = await historyPort(method, (context, received) => {
      seen.push([context.historyEnvelopeBytes, received]);
      return result;
    });
    port.request(escaped, method, params);
    await tick();
    expect(bytes(port.responses(escaped)[0])).toBe(limit);
    expect(port.responses(escaped)[0]?.result).toEqual(result);
    result = page(method, limit - 1571 + 1, notLoaded);
    port.request(escaped, method, params);
    await tick();
    const reply = port.responses(escaped)[1];
    expect(reply?.error).toEqual(tooLarge);
    expect(reply).toEqual({ jsonrpc: "2.0", id: escaped, error: tooLarge });
    expect(seen).toEqual([
      [1571, params],
      [1571, params],
    ]);
  });

  test.each([
    [open, summaryLimit],
    [turns, pageLimit],
  ] as const)("%s 错误包刚好装满保留标识，多一字节分派前拒绝", async (method, limit) => {
    const result = page(method, 2048);
    const { port, calls } = await historyPort(method, () => result);
    const errorBytes = bytes({ jsonrpc: "2.0", id: escaped, error: tooLarge });
    const id = escaped + "x".repeat(limit - errorBytes);
    port.request(id, method, address);
    port.request(id + "x", method, address);
    await tick();
    expect(calls).toEqual([method]);
    expect(port.responses(id)[0]?.error).toEqual(tooLarge);
    expect(bytes(port.responses(id)[0])).toBe(limit);
    expect(port.messages).toContainEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid request" },
    });
    expect(port.responses(id + "x")).toHaveLength(0);
  });

  test("仅协商的历史读取收到实际开销，参数不能覆盖，普通信封不再序列化整页", async () => {
    const seen: unknown[] = [];
    const result = Object.defineProperty({ data: [] }, "toJSON", {
      value: () => {
        throw new Error("不应序列化普通页");
      },
    });
    const { server } = setup(
      () => offer(turns, projects),
      (method, context) => {
        seen.push([method, "historyEnvelopeBytes" in context, context.historyEnvelopeBytes]);
        if (method === projects) return { hostId, projects: [] };
        return result;
      },
    );
    const port = connect(server, frame(1));
    port.request(1, "initialize", hello);
    await tick();
    const forged = { ...address, historyEnvelopeBytes: 0 };
    expect(sessionV3[turns].params.safeParse(forged).success).toBe(false);
    const exact = "x".repeat(989);
    port.request(2, turns, forged);
    port.request(exact, turns, address);
    port.request(escaped, projects, { hostId });
    await tick();
    expect(port.responses(2)[0]?.result).toBe(result);
    expect(port.responses(exact)[0]?.result).toBe(result);
    expect(port.responses(escaped)[0]?.result).toEqual({ hostId, projects: [] });
    expect(seen).toEqual([
      [turns, true, 34],
      [turns, true, 1024],
      [projects, false, undefined],
    ]);
  });

  test("并发读取按请求保留信封，重握手撤销仅影响本连接且优先于大小检查", async () => {
    const pending = Promise.withResolvers<unknown>();
    const seen: unknown[] = [];
    let reply = offer(open);
    const { server } = setup(
      () => reply,
      (_, context) => {
        seen.push([context.identity.webContentsId, context.historyEnvelopeBytes]);
        return pending.promise;
      },
    );
    const a = connect(server, frame(1));
    const b = connect(server, frame(2));
    for (const port of [a, b]) port.request(1, "initialize", hello);
    await tick();
    for (const port of [a, b]) port.request(escaped, open, address);
    b.request(2, open, address);
    reply = offer(projects);
    a.request(3, "initialize", hello);
    await tick();
    pending.resolve(page(open, 101_376));
    await tick();
    expect(a.responses(escaped).map((r) => r.error?.code)).toEqual([-32601]);
    expect(b.responses(escaped).map((r) => r.error?.code)).toEqual([-32603]);
    expect(bytes(b.responses(2)[0])).toBe(101_410);
    expect(seen).toEqual([
      [1, 1571],
      [2, 1571],
      [2, 34],
    ]);
  });

  test("two ports dispatch only their own advertised reads", async () => {
    const { server, calls } = setup(
      ({ identity }) =>
        identity.webContentsId === 1 ? offer(projects) : offer(turns, items, read),
      (method) => (method === projects ? { hostId, projects: [] } : { data: [] }),
    );
    const a = connect(server, frame(1));
    const b = connect(server, frame(2));
    for (const port of [a, b]) port.request(1, "initialize", hello);
    await tick();
    expect(a.responses(1)[0]?.result).toEqual(offer(projects));
    expect(b.responses(1)[0]?.result).toEqual(offer(turns, items, read));

    for (const port of [a, b]) port.request(2, projects, { hostId });
    for (const port of [a, b]) port.request(3, turns, address);
    await tick();
    const outcomes = [2, 3].flatMap((id) =>
      [a, b].map((port) => {
        const [reply] = port.responses(id);
        return reply?.error?.code ?? reply?.result;
      }),
    );
    expect(outcomes).toEqual([{ hostId, projects: [] }, -32601, -32601, { data: [] }]);
    expect(calls).toEqual([projects, turns]);
  });

  test("only the five history handlers can be enabled and invalid successes stay private", async () => {
    let result: unknown = { data: [], private: "hidden" };
    const { server, calls } = setup(
      () => offer(...sessionV3ReadMethods),
      () => result,
    );
    const port = connect(server, frame(1));
    port.request(1, "initialize", hello);
    await tick();
    for (const [index, method] of sessionV3ReadMethods.entries()) {
      const params =
        method === changes
          ? { ...address, incarnation: "stream", since: 0 }
          : method === read
            ? { ...address, turnId: "t", itemIds: ["i"] }
            : address;
      port.request(index + 2, method, params);
      await tick();
      const reply = port.responses(index + 2)[0];
      expect(reply?.error?.code).toBe(history.includes(method) ? -32603 : -32601);
      expect(reply).not.toHaveProperty("result");
    }
    expect(calls).toEqual(history);
    result = { data: [], missing: ["i"] };
    port.request(100, read, { ...address, turnId: "t", itemIds: ["i"] });
    await tick();
    expect(port.responses(100)[0]?.result).toEqual(result);
    result = { reset: false, turns: [], items: [], removed: [], more: false, next: 7 };
    port.request(101, changes, { ...address, incarnation: "stream", since: 7 });
    await tick();
    expect(port.responses(101)[0]?.result).toEqual(result);
    port.request(102, changes, { ...address, incarnation: "stream", since: 8 });
    await tick();
    expect(port.responses(102)[0]?.error?.code).toBe(-32603);
    expect(port.responses(102)[0]).not.toHaveProperty("result");
  });

  test("a late hello cannot restore a superseded method subset", async () => {
    const pending = Promise.withResolvers<unknown>();
    let reply: unknown = pending.promise;
    const { server, calls } = setup(
      () => reply,
      () => ({ data: [] }),
    );
    const port = connect(server, frame(1));
    port.request(1, "initialize", hello);
    reply = offer(items);
    port.request(2, "initialize", hello);
    await tick();
    expect(port.responses(2)[0]?.result).toEqual(reply);
    pending.resolve(offer(turns));
    await tick();
    expect(port.responses(1)[0]?.error?.code).toBe(-32600);
    port.request(3, turns, address);
    port.request(4, items, address);
    await tick();
    expect(port.responses(3)[0]?.error?.code).toBe(-32601);
    expect(port.responses(4)[0]?.result).toEqual({ data: [] });
    expect(calls).toEqual([items]);
  });

  test.each(["withdraw", "restore", "retain", "failure"] as const)(
    "a pending turn page requires uninterrupted access across hello (%s)",
    async (change) => {
      let reply: unknown = offer(turns);
      const pending = Promise.withResolvers<unknown>();
      const { server, calls } = setup(
        () => reply,
        () => pending.promise,
      );
      const port = connect(server, frame(1));
      port.request(1, "initialize", hello);
      await tick();
      port.request(2, turns, address);
      expect(calls).toEqual([turns]);
      reply = change === "retain" ? offer(turns, items) : offer(projects);
      if (change === "failure") reply = { ...offer(projects), hostId: "" };
      port.request(3, "initialize", hello);
      await tick();
      if (change === "failure") expect(port.responses(3)[0]?.error?.code).toBe(-32603);
      else expect(port.responses(3)[0]?.result).toEqual(reply);
      if (change === "restore") {
        reply = offer(turns);
        port.request(4, "initialize", hello);
        await tick();
        expect(port.responses(4)[0]?.result).toEqual(reply);
      }
      pending.resolve({ data: [] });
      await tick();
      if (change === "retain" || change === "failure")
        expect(port.responses(2)[0]?.result).toEqual({ data: [] });
      else expect(port.responses(2)[0]?.error?.code).toBe(-32601);
    },
  );

  test("a replacement document cannot inherit history or an old reply", async () => {
    const pending = Promise.withResolvers<unknown>();
    const { server, calls } = setup(
      () => offer(items),
      () => pending.promise,
    );
    const old = connect(server, frame(1));
    old.request(1, "initialize", hello);
    await tick();
    old.request(2, items, address);
    expect(calls).toEqual([items]);
    const next = connect(server, frame(1, 2));
    next.request(2, items, address);
    pending.resolve({ data: [] });
    await tick();
    expect(old.responses(2).map((r) => r.error?.code)).toEqual([revoked]);
    expect(next.responses(2).map((r) => r.error?.code)).toEqual([-32600]);
    expect(calls).toEqual([items]);
  });
});

test("each window hears that Sessions are listed again, and one that opens later only how it ended", async () => {
  const rest = { refused: [], legacy: 0, replaced: true, first: true };
  const progress = (restored: number, more: boolean): RestoreProgress => ({
    ...rest,
    restored,
    more,
  });
  const steps = [progress(1, true), progress(2, true), progress(3, false), progress(3, false)];
  const directory = () => {
    const batches = [...steps];
    return new SessionDirectoryService({
      hostId: async () => "host",
      project: async () => null,
      repair: async () => {},
      request: async ({ kind }) =>
        kind === "restore"
          ? { kind: "restored", changed: [], progress: batches.shift()! }
          : { kind: "reconciled", changed: [], dirty: [], unsettled: [] },
    });
  };
  const start = (service: SessionDirectoryService) =>
    new DesktopHostServer("test", new Map(), undefined, {
      initialize: {
        run: () => ({
          sessionVersion: 3,
          hostId: "host",
          capabilities: { methods: [], maxTurnsPage: 100, maxItemsPage: 200, push: false },
        }),
      },
      reads: new Map(),
      onRestore: service.onRestore.bind(service),
    });
  const open = async (server: DesktopHostServer, identity: DesktopHostIdentity) => {
    const port = connect(server, identity);
    for (const id of [1, 2]) port.request(id, "initialize", { sessionVersions: [3] });
    await tick();
    const notices = () =>
      port.messages.flatMap((message) =>
        "method" in message && message.method === "host/sessionsRestored" ? [message.params] : [],
      );
    return { port, notices };
  };

  const watched = directory();
  const server = start(watched);
  const [first, second] = [await open(server, frame(1)), await open(server, frame(2))];
  second.port.close();
  await watched.reconcile();
  expect(first.notices()).toEqual([steps[0], steps[3]]);
  expect(second.notices()).toEqual([]);

  // Nobody was there while it went on.
  const unseen = directory();
  await unseen.reconcile();
  const late = start(unseen);
  expect((await open(late, frame(1))).notices()).toEqual([steps[3]]);
  expect((await open(late, frame(2))).notices()).toEqual([]);
  expect((await open(late, frame(1, 2))).notices()).toEqual([]);
});
