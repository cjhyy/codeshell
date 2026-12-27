import { closeDesktopHost } from "./host-shutdown.js";
import { describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import type { MessageChannelMain, UtilityProcess, WebContents, WebFrameMain } from "electron";
import type { RoomModeApproval } from "../cc-room/room-mode-authority.js";
import {
  DesktopHostIpc,
  isDesktopHostControl,
  isRpcRequest,
  type DesktopHostControl,
} from "../../shared/desktop-host-protocol.js";
import type { AudienceOutput } from "../../shared/output-audiences.js";
import { DesktopHostWorkerClient } from "./main-worker.js";
import type { WorkerCommand, WorkerNotice } from "./worker-wire.js";
import { DesktopHostSupervisor } from "./main-supervisor.js";
import { HostWorkbenchPorts } from "./main-workbenches.js";
import { NativeRooms } from "./rooms-client.js";
import { roomWorkbenchKey } from "../../shared/workbench-rooms.js";

test("native Room confirmation verifies the current document and discards a decision after navigation", async () => {
  const caller = {
    windowKind: "workbench",
    webContentsId: 2,
    frameToken: "fixture",
    frameGeneration: 1,
  } as const;
  const document = new AbortController();
  const dialog = Promise.withResolvers<{ approved: boolean }>();
  const entered = Promise.withResolvers<AbortSignal>();
  const owners: Array<number | undefined> = [];
  const cwd = realpathSync(process.cwd());
  const action = {
    op: "openSession",
    sessionId: "cli-session",
    kind: "codex",
    cwd,
    mode: "bypassPermissions",
    settings: { roomId: "room_fixture" },
  };
  const approval: RoomModeApproval = {
    requestId: "mode-id",
    roomId: action.settings.roomId,
    sessionId: action.sessionId,
    cwd,
    kind: "codex",
    toMode: "bypassPermissions",
    requesterKey: roomWorkbenchKey(caller),
    revision: 1,
  };
  const unused = () => {
    throw Error("Unexpected fixture call");
  };
  const rooms = new NativeRooms(unused, {
    workbenchDocument(identity) {
      if (roomWorkbenchKey(identity) !== approval.requesterKey)
        throw Error("Workbench was revoked");
      return document.signal;
    },
    async confirm(_item, requester, signal) {
      owners.push(requester.ownerWebContentsId);
      entered.resolve(signal);
      return dialog.promise;
    },
    remote: {
      hasAuthenticatedViewer: unused,
      isTrustedDevice: unused,
      sendToViewer: unused,
      sendToDevice: unused,
      broadcast: unused,
      onlineDeviceIds: unused,
    },
    uploads: { claim: unused, retain: unused, discard: unused, release: unused, finalize: unused },
    listBackground: unused,
    projects: unused,
    publish: unused,
  });
  const request = { action, approval, caller };
  function confirm(input: unknown) {
    return rooms.handle("rooms/confirmWorkbench", input, new AbortController().signal);
  }
  await expect(confirm({ ...request, caller: { ...caller, frameGeneration: 2 } })).rejects.toThrow(
    "Workbench was revoked",
  );
  await expect(
    confirm({ ...request, approval: { ...approval, roomId: "other-room" } }),
  ).rejects.toThrow("Room approval changed");
  expect(owners).toEqual([]);
  const decision = confirm(request).catch((error: unknown) => error);
  const signal = await entered.promise;
  expect(owners).toEqual([caller.webContentsId]);
  document.abort(Error("Document navigated"));
  expect(signal.aborted).toBe(true);
  dialog.resolve({ approved: true });
  expect(await decision).toMatchObject({ message: "Document navigated" });
});

test("Host restart does not reopen an external room until another authorized open", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const peer = {
    async call(method: string, params: Record<string, unknown>) {
      calls.push([method, params]);
      if (method === "rooms/catalog") return [];
      return true;
    },
    notify() {},
  };
  const unused = () => {
    throw Error("Unexpected fixture call");
  };
  const rooms = new NativeRooms(() => peer as never, {
    workbenchDocument: unused,
    confirm: unused,
    remote: {
      hasAuthenticatedViewer: () => true,
      isTrustedDevice: () => true,
      sendToViewer: unused,
      sendToDevice: unused,
      broadcast: unused,
      onlineDeviceIds: () => [],
    },
    uploads: { claim: unused, retain: unused, discard: unused, release: unused, finalize: unused },
    listBackground: unused,
    projects: unused,
    publish: () => undefined,
  });
  await rooms.phone({
    type: "session-v2/rooms/cli/openSession",
    sessionId: "thread-v",
    cwd: "/repo",
    kind: "codex",
    mode: "default",
    view: true,
    deviceId: "device",
    viewerId: "tab",
  });
  rooms.disconnect();
  await rooms.connected();
  expect(calls.filter(([method]) => method === "rooms/phone").map(([, event]) => event)).toEqual([
    expect.objectContaining({ type: "session-v2/rooms/cli/openSession", view: true }),
  ]);
});

class TestChild extends EventEmitter {
  messages: unknown[] = [];
  killed = false;
  postMessage(message: unknown) {
    this.messages.push(message);
  }
  kill() {
    this.killed = true;
    return true;
  }
}

function processFixture() {
  let now = 0;
  let timer: { run(): void; delay: number } | undefined;
  const logs: Array<{ event: string; details: Record<string, unknown> }> = [];
  const statuses: string[] = [];
  const children: TestChild[] = [];
  const supervisor = new DesktopHostSupervisor(
    () => {
      const child = new TestChild();
      children.push(child);
      return child as unknown as UtilityProcess;
    },
    () => "0.12.0",
    (status) => statuses.push(status),
    (event, details) => logs.push({ event, details }),
    (callback, delay) => {
      const registration = { run: callback, delay };
      timer = registration;
      return () => {
        if (timer === registration) timer = undefined;
      };
    },
    () => now,
  );
  const advance = (suspendedMs = 0) => {
    const next = timer!;
    timer = undefined;
    now += next.delay + suspendedMs;
    next.run();
    return next.delay;
  };
  supervisor.start();
  const elapse = (ms: number) => {
    now += ms;
  };
  return { supervisor, statuses, children, advance, logs, timer: () => timer, elapse };
}

describe("Desktop Host process", () => {
  test("health checks accept only a positive sequence and no caller-provided operation", () => {
    const probe = { type: "health-check", id: 42 };
    expect(isDesktopHostControl(probe)).toBe(true);
    expect(isDesktopHostControl({ ...probe, command: "session/workbenchDirectory" })).toBe(false);
    for (const id of [0, -1, "1", 1.2, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(isDesktopHostControl({ ...probe, id })).toBe(false);
  });

  test.each(["ipc", "timer", "storage", "unavailable", "business"])(
    "recovers a live Host stuck at %s without trusting stale replies or replaying work",
    async (stage) => {
      const { supervisor, children, logs, statuses, advance } = processFixture();
      const child = children[0]!;
      child.emit("message", { type: "ready" });
      const generation = await supervisor.generationSignal(new AbortController().signal);
      const work = supervisor
        .callBusiness("session/workbenchDirectory", {})
        .catch((e) => e.message);
      expect(advance()).toBe(30_000);
      for (let i = 0; i < 4; i++) {
        const probe = child.messages.at(-1) as { type: string; id: number };
        expect(probe.type).toBe("health-check");
        child.emit("message", { type: "health", id: probe.id - 1, stage: "done" });
        if (stage !== "ipc") {
          child.emit("message", {
            type: "health",
            id: probe.id,
            ...(stage === "business" ? { stage: "done", blocked: "mimi/noticeLedger" } : { stage }),
          });
        }
        expect(child.killed).toBe(false);
        advance();
      }
      expect(child.killed).toBe(true);
      expect(generation.aborted).toBe(true);
      expect(await work).toContain("unavailable");
      expect(logs.at(-1)).toMatchObject({ event: "health_stalled", details: { stage } });
      // Never accumulate probes behind a blocked operation.
      if (stage === "storage" || stage === "timer" || stage === "ipc")
        expect(child.messages).toHaveLength(2);
      child.emit("exit", 15);
      expect(advance()).toBe(250);
      const next = children[1]!;
      next.emit("message", { type: "ready" });
      expect(next.messages).toEqual([]);
      expect(statuses.at(-1)).toBe("ready");
      advance();
      const { id } = next.messages.at(-1) as { id: number };
      child.emit("message", { type: "health", id, stage: "done" });
      advance();
      expect(next.messages).toHaveLength(1);
      next.emit("message", { type: "health", id, stage: "done" });
      expect(logs.at(-1)?.event).toBe("health_recovered");
    },
  );

  test("backs off repeated stalls until a replacement completes a full check", () => {
    const { children, advance } = processFixture();
    const stall = (limit: number, initiallyHealthy = false) => {
      const child = children.at(-1)!;
      child.emit("message", { type: "ready" });
      advance();
      if (initiallyHealthy) {
        const { id } = child.messages.at(-1) as { id: number };
        child.emit("message", { type: "health", id, stage: "done" });
        advance();
      }
      for (let i = 0; i < limit; i++) {
        expect(child.killed).toBe(false);
        expect(advance()).toBe(30_000);
      }
      expect(child.killed).toBe(true);
      child.emit("exit", 15);
      expect(advance()).toBe(250);
    };
    for (const limit of [4, 8, 16, 32, 32]) stall(limit);
    stall(4, true);
  });

  test("sleep, temporary storage delays, ordinary long runs and quit do not trigger recovery", async () => {
    const { supervisor, children, advance, timer } = processFixture();
    const child = children[0]!;
    child.emit("message", { type: "ready" });
    const work = supervisor.callBusiness("automation/command", { method: "cancel", input: "job" });
    const request = child.messages.at(-1) as { id: string };
    advance();
    const { id } = child.messages.at(-1) as { id: number };
    child.emit("message", { type: "health", id, stage: "storage" });
    for (let i = 0; i < 3; i++) advance();
    advance(8 * 60 * 60 * 1000);
    advance();
    child.emit("message", { type: "health", id, stage: "done" });
    for (let i = 0; i < 8; i++) {
      advance();
      const probe = child.messages.at(-1) as { id: number };
      child.emit("message", { type: "health", id: probe.id, stage: "done", pending: 1 });
    }
    child.emit("message", { jsonrpc: "2.0", id: request.id, result: true });
    expect(await work).toBe(true);
    expect(child.killed).toBe(false);
    const stale = timer()!;
    const shutdown = supervisor.dispose();
    stale.run();
    expect(child.messages.at(-1)).toEqual({ type: "shutdown" });
    child.emit("exit", 0);
    await shutdown;
    expect(timer()).toBeUndefined();
  });

  test("a slow Host gets time to finish each barrier and exits without a kill", async () => {
    const { supervisor, children, elapse, timer, logs } = processFixture();
    const child = children[0]!;
    child.emit("message", { type: "ready" });
    const closing = supervisor.dispose();
    expect(supervisor.dispose()).toBe(closing);
    expect(timer()!.delay).toBe(10_000);
    for (const step of ["services", "output", "lane", "storage"]) {
      elapse(5_000);
      child.emit("message", { type: "shutdown-progress", step });
      expect(timer()!.delay).toBe(10_000);
    }
    child.emit("exit", 0);
    await closing;
    expect(child.killed).toBe(false);
    expect(timer()).toBeUndefined();
    expect(logs).toEqual([]);
  });

  test("repeated or out-of-order progress cannot keep a stuck Host alive", async () => {
    const { supervisor, children, timer, logs, advance, elapse } = processFixture();
    const child = children[0]!;
    child.emit("message", { type: "ready" });
    const closing = supervisor.dispose();
    for (const step of ["services", "output", "lane"]) {
      elapse(9_000);
      child.emit("message", { type: "shutdown-progress", step });
    }
    const deadline = timer();
    for (const step of ["lane", "services", "unknown"])
      child.emit("message", { type: "shutdown-progress", step });
    expect(timer()).toBe(deadline);
    expect(advance()).toBe(3_000);
    expect(child.killed).toBe(true);
    expect(logs.at(-1)).toEqual({
      event: "shutdown_forced", details: { elapsedMs: 30_000, lastStep: "lane" },
    });
    child.emit("message", { type: "shutdown-progress", step: "storage" });
    child.emit("exit", 0);
    await expect(closing).rejects.toThrow("cleanly");
    expect(timer()).toBeUndefined();
  });

  test("a hung Host gets a bounded kill wait, even if it never emits exit", async () => {
    const { supervisor, children, advance } = processFixture();
    const child = children[0]!;
    child.emit("message", { type: "ready" });
    const closing = supervisor.dispose();
    expect(advance()).toBe(10_000);
    expect(child.killed).toBe(true);
    expect(advance()).toBe(3_000);
    await expect(closing).rejects.toThrow("did not exit");
  });

  test("a failed service still waits for sibling writes and closes both stores", async () => {
    const late = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const calls: string[] = [];
    const closing = closeDesktopHost({
      concurrent: [() => calls.push("runtime")],
      scheduler: () => { throw Error("scheduler failed"); },
      services: [
        () => { throw Error("service failed"); },
        async () => {
          started.resolve();
          await late.promise;
          calls.push("last write");
        },
      ],
      output: () => calls.push("drain"),
      lane: () => { throw Error("lane failed"); },
      storage: () => calls.push("store closed"),
      completed: (step) => calls.push(step),
    });
    await started.promise;
    expect(calls).toEqual(["runtime"]);
    late.resolve();
    await expect(closing).rejects.toThrow("cleanup failed");
    expect(calls).toEqual([
      "runtime", "last write", "services", "drain", "output", "lane", "store closed", "storage",
    ]);
  });

  test("only answers the version reverse RPC, including before ready", () => {
    const { children } = processFixture();
    const child = children[0]!;
    child.emit("message", { jsonrpc: "2.0", id: 1, method: "app/getVersion" });
    child.emit("message", { jsonrpc: "2.0", id: 2, method: "other" });
    child.emit("message", {
      jsonrpc: "2.0",
      id: 3,
      method: "app/getVersion",
      params: { extra: true },
    });
    expect(child.messages).toEqual([
      { jsonrpc: "2.0", id: 1, result: "0.12.0" },
      { jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found" } },
      { jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Invalid params" } },
    ]);
  });

  test.each(["timeout", "abort"])(
    "Focus %s withdraws exactly its own history read",
    async (cause) => {
      const { supervisor, children } = processFixture();
      const child = children[0]!;
      child.emit("message", { type: "ready" });
      const controller = new AbortController();
      let expire!: () => void;
      const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
        run: () => void,
        delay: number,
      ) => {
        expect(delay).toBe(120_000);
        expire = run;
        return {
          unref() {
            return this;
          },
        };
      }) as unknown as typeof setTimeout);
      const input = { now: 100, since: 1, seen: {}, ignored: [], limit: 1 };
      const read = supervisor.callBusiness("focus/digests", input, controller.signal);
      timer.mockRestore();
      const request = child.messages.at(-1) as { id: string };
      const sent = child.messages.length;
      if (cause === "timeout") expire();
      controller.abort();
      await expect(read).rejects.toThrow("expired or document changed");
      expect(child.messages.slice(sent)).toEqual([
        { type: "withdraw-business", id: request.id, ...(cause === "timeout" && { timedOut: true }) },
      ]);
    },
  );

  test("cancelling a scheduled run waits for the original Host to finish its Engine cleanup", async () => {
    const { supervisor, children } = processFixture();
    const child = children[0]!;
    child.emit("message", { type: "ready" });
    const abort = new AbortController();
    const result = supervisor.callBusiness(
      "automation/command",
      { method: "cancel", input: "cron" },
      abort.signal,
    );
    const request = child.messages.at(-1) as { id: string };
    let finished = false;
    const settled = result.catch(() => {
      finished = true;
    });
    abort.abort();
    await Promise.resolve();
    expect(child.messages.at(-1)).toEqual({ type: "withdraw-business", id: request.id });
    expect(finished).toBe(false);
    child.emit("message", {
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32603, message: "Cancelled" },
    });
    await settled;
    expect(finished).toBe(true);
  });

  test("replays current ownership and deletions before offering ports on every fresh host", () => {
    const { supervisor, children, statuses, advance } = processFixture();
    supervisor.setOwner("a", 4);
    supervisor.setDeleting("a", true);
    const first = children[0]!;
    expect(first.messages).toEqual([]);
    first.emit("message", { type: "ready" });
    expect(first.messages).toEqual([
      { type: "owner", sessionId: "a", webContentsId: 4 },
      { type: "deleting", sessionId: "a", deleting: true },
    ]);
    supervisor.setOwner("a", 6);
    supervisor.setOwner("a", 4);
    expect(first.messages.slice(-2)).toEqual([
      { type: "owner", sessionId: "a", webContentsId: 6 },
      { type: "owner", sessionId: "a", webContentsId: 4 },
    ]);
    first.emit("exit", 1);
    supervisor.setOwner("a", null);
    supervisor.setOwner("b", 6);
    supervisor.setDeleting("a", false);
    advance();
    first.emit("message", { type: "ready" });
    expect(statuses).toEqual(["ready", "reconnecting"]);
    const second = children[1]!;
    second.emit("message", { type: "ready" });
    second.emit("message", { type: "ready" });
    expect(second.messages).toEqual([{ type: "owner", sessionId: "b", webContentsId: 6 }]);
    expect(statuses).toEqual(["ready", "reconnecting", "ready"]);
  });

  test("retires a child that missed an authority update before accepting further messages", () => {
    const { supervisor, children, statuses } = processFixture();
    const child = children[0]!;
    child.emit("message", { type: "ready" });
    child.postMessage = () => {
      throw new Error("closed pipe");
    };
    supervisor.setOwner("a", 6);
    child.emit("message", { type: "ready" });
    expect(child.killed).toBe(true);
    expect(statuses).toEqual(["ready", "reconnecting"]);
    expect(supervisor.post({ type: "owner", sessionId: "a", webContentsId: null })).toBe(false);
  });

  test("recovers after a hung startup and limits restarts to three in a rolling minute", async () => {
    const { supervisor, children, statuses, advance, timer } = processFixture();
    expect(advance()).toBe(15_000);
    expect(children[0]!.killed).toBe(true);
    children[0]!.emit("exit", 1);
    for (const delay of [250, 500, 1000]) {
      expect(advance()).toBe(delay);
      children.at(-1)!.emit("exit", 1);
    }
    expect(statuses.at(-1)).toBe("unavailable");
    expect(children).toHaveLength(4);
    expect(advance()).toBe(58_500);
    expect(children).toHaveLength(5);
    const stopped = supervisor.dispose();
    const last = children.at(-1)!;
    expect(last.killed).toBe(true);
    last.emit("exit", 0);
    await stopped;
    expect(timer()).toBeUndefined();
    supervisor.start();
    expect(children).toHaveLength(5);
  });
});

function fakeFrame(frameToken: string) {
  const ports: unknown[] = [];
  const statuses: unknown[] = [];
  const frame = {
    frameToken,
    detached: false,
    postMessage: (channel: string, _data: unknown, resources: unknown[]) => {
      expect(channel).toBe(DesktopHostIpc.port);
      ports.push(...resources);
    },
    send: (channel: string, status: unknown) => {
      expect(channel).toBe(DesktopHostIpc.status);
      statuses.push(status);
    },
  };
  return { frame: frame as unknown as WebFrameMain, ports, statuses };
}

function fakeWindow(id: number, frame: WebFrameMain) {
  const contents = Object.assign(new EventEmitter(), {
    id,
    mainFrame: frame,
    isDestroyed: () => false,
  });
  return { contents, sender: contents as unknown as WebContents };
}

test("a workbench opened during cold startup waits for the first Host before receiving a port", () => {
  const { frame, ports, statuses } = fakeFrame("cold-start");
  const { sender, contents } = fakeWindow(1, frame);
  const windows = new HostWorkbenchPorts(
    () => {},
    () => ({ port1: { close() {} }, port2: { close() {} } }) as unknown as MessageChannelMain,
    () => true,
  );
  windows.track(sender);
  contents.emit("did-navigate");
  windows.connect({ sender, senderFrame: frame });
  expect(statuses).toEqual([]);
  expect(ports).toHaveLength(0);
  windows.setStatus("ready");
  expect(statuses).toEqual([]);
  expect(ports).toHaveLength(1);

  windows.setStatus("reconnecting");
  expect(statuses).toEqual(["reconnecting"]);
  windows.setStatus("ready");
  expect(ports).toHaveLength(2);
});

test("only a connected, current, committed workbench main frame gets a port", () => {
  const first = fakeFrame("one");
  const guest = fakeFrame("guest");
  const { sender, contents } = fakeWindow(11, first.frame);
  const controls: Extract<DesktopHostControl, { type: "bind" | "revoke" }>[] = [];
  let trustedDocument = true;
  const windows = new HostWorkbenchPorts(
    () => {
      if (!trustedDocument) throw new Error("untrusted document");
    },
    () => ({ port1: { close() {} }, port2: { close() {} } }) as unknown as MessageChannelMain,
    (control) => {
      if (control.type !== "bind" && control.type !== "revoke")
        throw new Error(`Unexpected workbench control: ${control.type}`);
      controls.push(control);
      return true;
    },
  );
  windows.track(sender);
  windows.setStatus("ready");
  const guestWindow = fakeWindow(12, guest.frame);
  windows.connect({ sender: guestWindow.sender, senderFrame: guest.frame });
  windows.connect({ sender, senderFrame: guest.frame });
  windows.connect({ sender, senderFrame: first.frame });
  expect(controls).toEqual([]);
  trustedDocument = false;
  contents.emit("did-navigate");
  expect(controls).toEqual([]);
  trustedDocument = true;
  windows.connect({ sender, senderFrame: first.frame });
  windows.connect({ sender, senderFrame: first.frame });
  expect(first.ports).toHaveLength(1);
  expect(controls[0]).toEqual({
    type: "bind",
    identity: { webContentsId: 11, frameToken: "one", frameGeneration: 1, windowKind: "workbench" },
  });
  contents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  expect(controls).toHaveLength(1);
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(controls[1]).toEqual({ ...controls[0], type: "revoke" });
  windows.connect({ sender, senderFrame: first.frame });
  const second = fakeFrame("two");
  contents.mainFrame = second.frame;
  contents.emit("did-navigate");
  expect(second.ports).toHaveLength(0);
  windows.connect({ sender, senderFrame: second.frame });
  expect(controls[2]).toEqual({
    type: "bind",
    identity: { webContentsId: 11, frameToken: "two", frameGeneration: 2, windowKind: "workbench" },
  });
  windows.setStatus("reconnecting");
  expect(second.statuses).toEqual(["reconnecting"]);
  expect(first.statuses).toEqual([]);
  windows.setStatus("ready");
  expect(second.ports).toHaveLength(2);
  contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  expect(controls.at(-1)).toEqual({ ...controls[2], type: "revoke" });
  contents.emit("did-stop-loading");
  expect(second.ports).toHaveLength(3);
  const renewed = controls.at(-1)!;
  expect(renewed).toEqual({
    type: "bind",
    identity: { webContentsId: 11, frameToken: "two", frameGeneration: 3, windowKind: "workbench" },
  });
  contents.emit("destroyed");
  expect(controls.at(-1)).toEqual({ ...renewed, type: "revoke" });
  windows.connect({ sender, senderFrame: second.frame });
  expect(second.ports).toHaveLength(3);
  expect(guest.ports).toHaveLength(0);
});

test("Main keeps the authorized catalog query intact and settles every read on exit", async () => {
  const { supervisor, children } = processFixture();
  const child = children[0]!;
  const query = { limit: 100, cwds: ["/phone/current"], cursor: "25" };
  await expect(supervisor.listDiskSessions(query)).rejects.toThrow("unavailable");
  child.emit("message", { type: "ready" });
  const first = supervisor.listDiskSessions(query);
  const sent = child.messages.at(-1);
  if (!isRpcRequest(sent)) throw new Error("Expected a Host request");
  expect(sent).toEqual({
    id: expect.any(String),
    jsonrpc: "2.0",
    method: "host/listDiskSessions",
    params: query,
  });
  child.emit("message", {
    jsonrpc: "2.0",
    id: sent.id,
    result: { sessions: [], nextCursor: "26" },
  });
  expect(await first).toEqual({ sessions: [], nextCursor: "26" });
  const unfinished = supervisor
    .listDiskSessions({ limit: 100, includeSubagents: true })
    .catch((error: Error) => error);
  child.emit("exit", 1);
  expect(await unfinished).toBeInstanceOf(Error);
});

class WorkerTestPort extends EventEmitter {
  commands: WorkerCommand[] = [];
  start() {}
  close() {}
  postMessage(command: WorkerCommand) {
    this.commands.push(command);
  }
  notice(data: WorkerNotice) {
    this.emit("message", { data, ports: [] });
  }
}

test("only private restricted child runs can be admitted without a workbench", async () => {
  const client = new DesktopHostWorkerClient({ entryPath: "/internal/worker" });
  const port = new WorkerTestPort();
  const accepted: string[] = [];
  client.setIngress({
    async prepare(request, current) {
      current();
      accepted.push(request.id);
      return { type: "reply", result: true };
    },
    async settled() {},
  });
  client.bind(port);
  for (const [id, sessionId, behaviorMode] of [
    ["child", "qchat-host-owned", "quickChatRestricted"],
    ["parent", "s-parent", "quickChatRestricted"],
    ["unrestricted", "qchat-host-owned", "default"],
  ]) {
    port.notice({
      type: "renderer-prepare",
      call: 1,
      request: {
        id,
        method: "agent/run",
        quickChat: true,
        sessionProtocol: 3,
        params: { sessionId, behaviorMode },
      },
    });
  }
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(accepted).toEqual(["child"]);
});

test("Quick Chat cleanup is limited to reserved children on the current Host port", async () => {
  const client = new DesktopHostWorkerClient({ entryPath: "/internal/worker" });
  const ready = Promise.withResolvers<void>();
  const calls: string[] = [];
  client.quickChatsReady = ready.promise;
  client.disposeQuickChat = async (id) => { calls.push(id); };
  const first = new WorkerTestPort();
  const current = new WorkerTestPort();
  client.bind(first);
  client.bind(current);
  expect(current.commands).toEqual([]);
  ready.resolve();
  await ready.promise;
  expect(first.commands).toEqual([]);
  expect(current.commands).toEqual([{ type: "quick-chat-ready" }]);
  first.notice({ type: "quick-chat-dispose", call: 1, sessionId: "qchat-host-stale" });
  current.notice({ type: "quick-chat-dispose", call: 2, sessionId: "s-parent" });
  current.notice({ type: "quick-chat-dispose", call: 3, sessionId: "qchat-host-owned" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toEqual(["qchat-host-owned"]);
  expect(current.commands).toContainEqual(expect.objectContaining({
    call: 2, admission: expect.objectContaining({ error: expect.anything() }),
  }));
  expect(current.commands).toContainEqual({ type: "renderer-admitted", call: 3,
    admission: { type: "reply", result: true } });
});

test("only trusted mobile and Host submissions request a workbench mirror", () => {
  const client = new DesktopHostWorkerClient({ entryPath: "/owned/worker", buildEnv: () => ({}) });
  const port = new WorkerTestPort();
  client.bind(port);
  client.ensureWorker("/owned");
  const line = JSON.stringify({ method: "agent/run", params: { mobileChat: true } });
  client.injectWorkerMessage(line, { origin: "mobile", producer: "mobile-chat" });
  expect(port.commands.at(-1)).not.toHaveProperty("mobileChat");
  client.injectWorkerMessage(line, {
    origin: "mobile",
    producer: "mobile-chat",
    mirrorMobileChat: true,
  });
  expect(port.commands.at(-1)).toMatchObject({ type: "write", line, mobileChat: true });
  // Mimi's headless Work Session run is trusted Host input with no owning window.
  client.injectWorkerMessage(line, {
    origin: "host",
    producer: "pet-work-delegation",
    mirrorMobileChat: true,
  });
  expect(port.commands.at(-1)).toMatchObject({ type: "write", line, mobileChat: true });
  client.injectWorkerMessage(line, {
    origin: "renderer",
    producer: "renderer",
    mirrorMobileChat: true,
  });
  expect(port.commands.at(-1)).not.toHaveProperty("mobileChat");
});

test("the successor Host receives current audiences and delayed notices from the old port are ignored", () => {
  const client = new DesktopHostWorkerClient({ entryPath: "/internal/worker" });
  const first = new WorkerTestPort();
  client.bind(first);
  expect(first.commands).toEqual([]);
  const bindings = {
    viewers: ["phone"],
    mimiSessionId: "mimi",
    windows: [{ id: 11, revision: 4 }],
  };
  client.setOutputAudiences(bindings);
  const second = new WorkerTestPort();
  client.bind(second);
  expect(second.commands).toEqual([{ type: "output-audiences", bindings }]);
  const delivered: unknown[] = [];
  client.onAudienceOutput((outputs) => delivered.push(...outputs));
  const output: AudienceOutput = {
    target: "mobile",
    viewers: ["phone"],
    output: { type: "raw", line: "hello" },
  };
  first.notice({ type: "audience-output", outputs: [output] });
  second.notice({ type: "audience-output", outputs: [output] });
  expect(delivered).toEqual([output]);
  client.setOutputAudiences({ windows: [] });
  expect(second.commands.at(-1)).toEqual({ type: "output-audiences", bindings: { windows: [] } });
  const third = new WorkerTestPort();
  client.bind(third);
  expect(third.commands).toEqual([]);
});

test("a native reply and an outstanding call cannot cross a worker or Host replacement", async () => {
  const client = new DesktopHostWorkerClient({
    entryPath: "/owned/agent.mjs",
    buildEnv: () => ({}),
  });
  const startup = client.waitForFirstBinding();
  const first = new WorkerTestPort();
  client.bind(first);
  await startup;
  client.ensureWorker("/owned");
  const release = Promise.withResolvers<void>();
  const staleWrite = Promise.withResolvers<boolean>();
  client.subscribeLines(() => {
    void release.promise.then(() => staleWrite.resolve(client.sendLine("late reply")));
  });
  first.notice({ type: "line", generation: 1, line: "private prompt" });
  const call = client.request(
    "agent/query",
    {},
    { id: "one", timeoutMs: 30_000, meta: { origin: "host", producer: "owned test" } },
  );
  const second = new WorkerTestPort();
  client.bind(second);
  expect(await call).toEqual({ status: "workerExit" });
  client.ensureWorker("/owned");
  expect(client.workerGeneration()).toBe(2);
  release.resolve();
  expect(await staleWrite.promise).toBe(false);
  expect(second.commands.map((command) => command.type)).toEqual(["start"]);
  expect(client.sendLine("current")).toBe(true);
  expect(second.commands.at(-1)).toEqual({ type: "write", generation: 2, line: "current" });
});

test("Host worker expiry and replacement suppress writes still waiting for credentials", async () => {
  const queued: (() => boolean)[] = [];
  const client = new DesktopHostWorkerClient({
    entryPath: "/internal/worker",
    dispatchInput: (_generation, _line, send) => {
      queued.push(send);
      return true;
    },
  });
  const port = new WorkerTestPort();
  client.bind(port);
  client.ensureWorker("/internal");
  const req = client.request(
    "agent/run",
    {},
    { id: "fixture", timeoutMs: 10, failFast: true, meta: { origin: "host", producer: "test" } },
  );
  expect(await req).toEqual({ status: "timeout" });
  expect(queued.shift()!()).toBe(false);
  client.sendLine("prior generation");
  const next = new WorkerTestPort();
  client.bind(next);
  client.ensureWorker("/internal");
  expect(queued.shift()!()).toBe(false);
  expect(port.commands.map((c) => c.type)).toEqual(["start"]);
  expect(next.commands.map((c) => c.type)).toEqual(["start"]);
});

test("committed settings refresh once even if the original document withdraws", async () => {
  const { supervisor, children } = processFixture();
  const child = children[0]!;
  child.emit("message", { type: "ready" });
  const flags = {
    panelApps: false,
    git: true,
    pet: false,
    externalVisibility: false,
    pluginCommands: false,
  };
  const changes = [] as (typeof flags)[];
  const completion = Promise.withResolvers<void>();
  supervisor.settingsCommitted = async (change) => {
    changes.push(change);
    await completion.promise;
  };
  const signal = new AbortController();
  const request = supervisor.callBusiness(
    "settings/patch",
    { scope: "user", patch: { git: {} } },
    signal.signal,
  );
  const sent = child.messages.at(-1) as { id: string };
  signal.abort();
  await expect(request).rejects.toThrow("document changed");
  child.emit("message", { type: "settings-committed", requestId: sent.id, effects: flags });
  child.emit("message", { jsonrpc: "2.0", id: sent.id, result: null });
  await Promise.resolve();
  expect(changes).toEqual([flags]);
  completion.resolve();
});

test.each(["saved", "failed", "replaced"] as const)(
  "direct settings refresh replies to the committing Host only (%s)",
  async (outcome) => {
    const { supervisor, children, advance } = processFixture();
    const first = children[0]!;
    first.emit("message", { type: "ready" });
    const gate = Promise.withResolvers<void>();
    supervisor.settingsCommitted = () => gate.promise;
    const id = "workbench-settings:receipt";
    first.emit("message", {
      type: "settings-committed",
      requestId: id,
      effects: {
        git: true,
        pet: false,
        panelApps: false,
        externalVisibility: false,
        pluginCommands: false,
      },
    });
    await Promise.resolve();
    expect(first.messages).toHaveLength(0);
    if (outcome === "replaced") {
      first.emit("exit", 1);
      advance();
      children[1]!.emit("message", { type: "ready" });
    }
    if (outcome === "failed") gate.reject(new Error("cannot refresh"));
    else gate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (outcome === "replaced") {
      for (const child of children)
        expect(child.messages).not.toContainEqual(expect.objectContaining({ requestId: id }));
    } else {
      expect(first.messages).toEqual([
        { type: "settings-refreshed", requestId: id, ok: outcome === "saved" },
      ]);
    }
  },
);

test("private operation key preparation reads the fixed ledger and discards a late reply after Host restart", async () => {
  const { children, supervisor, advance } = processFixture();
  const entered = Promise.withResolvers<void>(),
    unlocked = Promise.withResolvers<void>();
  const first = children[0]!;
  const request = {
    jsonrpc: "2.0",
    method: "app/operationLedgerKey",
    id: "host:run-key:1",
    params: { create: false },
  };
  const key = { wrapped: "enc:synthetic:test", secret: "1".repeat(64) };
  supervisor.prepareRunKey = async (wrapped, create) => {
    expect(wrapped).toBe(key.wrapped);
    expect(create).toBe(false);
    entered.resolve();
    await unlocked.promise;
    return key;
  };
  first.emit("message", { type: "ready" });
  first.emit("message", { ...request, params: { create: false, wrapped: "caller-selected" } });
  expect(first.messages.at(-1)).toMatchObject({ error: { code: -32601 } });
  first.emit("message", request);
  const read = first.messages.at(-1) as { method: string; id: string; params: object };
  expect(read).toMatchObject({ method: "host/readOperationWrappedKey", params: {} });
  first.emit("message", { jsonrpc: "2.0", id: read.id, result: key.wrapped });
  await entered.promise;
  first.emit("exit", 1);
  advance();
  children[1]!.emit("message", { type: "ready" });
  unlocked.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (const child of children) expect(JSON.stringify(child.messages)).not.toContain(key.secret);
});

test("native recovery authorization expires on owner or deletion ABA and Host exit", () => {
  const { supervisor, children } = processFixture();
  children[0]!.emit("message", { type: "ready" });
  const pending = supervisor.watchOperationOwner("fixture", 4);
  supervisor.setOwner("fixture", 4);
  supervisor.setOwner("fixture", null);
  expect(pending.signal.aborted).toBe(true);
  supervisor.setOwner("fixture", 4);
  expect(() => supervisor.watchOperationOwner("fixture", 5)).toThrow();
  const next = supervisor.watchOperationOwner("fixture", 4);
  supervisor.setDeleting("fixture", true);
  supervisor.setDeleting("fixture", false);
  expect(next.signal.aborted).toBe(true);
  const last = supervisor.watchOperationOwner("fixture", 4);
  children[0]!.emit("exit", 1);
  expect(last.signal.aborted).toBe(true);
});

test("a Goal change survives owner changes and expires with deletion or the Host", () => {
  const { supervisor, children } = processFixture();
  children[0]!.emit("message", { type: "ready" });
  const first = supervisor.watchGoal("fixture");
  supervisor.setOwner("fixture", 4);
  supervisor.setOwner("fixture", 5);
  expect(first.signal.aborted).toBe(false);
  const second = supervisor.watchGoal("fixture");
  supervisor.setDeleting("fixture", true);
  supervisor.setDeleting("fixture", false);
  expect(second.signal.aborted).toBe(true);
  const last = supervisor.watchGoal("fixture");
  children[0]!.emit("exit", 1);
  expect(last.signal.aborted).toBe(true);
});

test("an acknowledged output recovery hold reaches a replacement Host before any workbench and only its holder may release it", async () => {
  const { supervisor, children, advance } = processFixture();
  const first = children[0]!;
  first.emit("message", { type: "ready" });
  const token = crypto.randomUUID();
  const held = { type: "output-recovery-fence", sessionId: "history", token, held: true };
  const pending = supervisor.confirmRecoveryHold("history", token);
  await Promise.resolve();
  const acknowledgement = first.messages.at(-1) as { method: string; id: string };
  expect(first.messages.at(-2)).toEqual(held);
  expect(acknowledgement.method).toBe("host/checkOutputRecoveryFence");
  first.emit("message", { jsonrpc: "2.0", id: acknowledgement.id, result: true });
  const release = await pending;
  supervisor.setOwner("history", 15);
  first.emit("exit", 1);
  advance();
  const replacement = children[1]!;
  replacement.emit("message", { type: "ready" });
  const frames = replacement.messages as Array<Partial<{ type: string; held: boolean }>>;
  const fenceAt = frames.findIndex((frame) => frame.type === "output-recovery-fence");
  const ownerAt = frames.findIndex((frame) => frame.type === "owner");
  expect(fenceAt).toBeGreaterThanOrEqual(0);
  expect(fenceAt).toBeLessThan(ownerAt);
  expect(frames[fenceAt]).toEqual(held);
  release();
  release();
  expect(frames.filter((frame) => frame.type === "output-recovery-fence" && !frame.held)).toEqual([
    { ...held, held: false },
  ]);
});
