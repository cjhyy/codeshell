import { expect, test } from "bun:test";
import {
  AgentClient,
  ChatSessionManager,
  createInProcessTransport,
  Methods,
  type RpcMessage,
} from "@cjhyy/code-shell-core";
import { asyncAgentRegistry } from "@cjhyy/code-shell-core/internal";
import { localSessionPort, openLocalSession } from "./session-local.js";

function fixture() {
  const [peer, transport] = createInProcessTransport();
  const port = localSessionPort(new AgentClient({ transport }));
  const calls: Extract<RpcMessage, { method: string; id: string | number }>[] = [];
  peer.onMessage((msg) => {
    if ("method" in msg && "id" in msg) calls.push(msg);
  });
  const notify = (method: string, params: Record<string, unknown>) =>
    peer.send({ jsonrpc: "2.0", method, params });
  const reply = (index: number, result: unknown) =>
    peer.send({ jsonrpc: "2.0", id: calls[index]!.id, result });
  return { port, calls, notify, reply, peer };
}

test("a local stop discards only input still waiting for handoff", async () => {
  const { port, calls, reply } = fixture();
  const dropped = port.submit({ sessionId: "A", task: "first" }, () => {});
  const stopped = port.control("A", { kind: "stop" });
  expect(calls.map((item) => item.method)).toEqual([Methods.Cancel]);
  reply(0, { stopped: false });
  await stopped;
  await expect(dropped).rejects.toMatchObject({ code: "SESSION_COMMAND_STOPPED" });
  const next = port.submit({ sessionId: "A", task: "second" }, () => {});
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls.map((item) => item.method)).toEqual([Methods.Cancel, Methods.Run]);
  reply(1, { text: "done" });
  expect((await next).text).toBe("done");
  port.close();
  await expect(port.control("A", { kind: "stop" })).rejects.toThrow("Client closed");
  expect(calls).toHaveLength(2);
});

test("local acceptance matches request and session once, without holding the lane to completion", async () => {
  const { port, calls, reply, notify } = fixture();
  const seen: string[] = [];
  const run = (task: string) =>
    port.submit(
      { sessionId: "A", task },
      () => seen.push(task),
      () => seen.push(task + " done"),
    );
  const first = run("one");
  const second = run("two");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls.map((c) => c.params?.task)).toEqual(["one", "two"]);
  const accept = (requestId: number | string, sessionId = "A") =>
    notify(Methods.RunAccepted, { sessionId, requestId });
  accept("not-current");
  accept(calls[0]!.id, "B");
  expect(seen).toEqual([]);
  accept(calls[1]!.id);
  accept(calls[1]!.id);
  reply(0, {});
  accept(calls[0]!.id);
  reply(1, {});
  await Promise.all([first, second]);
  expect(seen).toEqual(["two", "one done", "two done"]);
  port.close();
});

test("a refused answer retains its exact route, stale resolution cannot close a newer question", async () => {
  const { port, calls, notify, peer, reply } = fixture();
  const route = { requestId: "q", sessionId: "A", connectionId: "local", generation: 3 };
  const ask = () => notify(Methods.ApprovalRequest, { ...route, request: { toolName: "Bash" } });
  ask();
  await expect(port.approve("B", "q", { approved: true })).rejects.toThrow("unavailable");
  const extend = port.keepWaiting("A", "q");
  await expect(port.approve("q", { approved: true })).rejects.toThrow("unavailable");
  ask();
  reply(0, {});
  await extend;
  notify(Methods.ApprovalResolved, { ...route, generation: 2 });
  const first = port.approve("q", { approved: true });
  expect(calls[1]?.params).toMatchObject(route);
  peer.send({ jsonrpc: "2.0", id: calls[1]!.id, error: { code: -32602, message: "invalid" } });
  await expect(first).rejects.toThrow("invalid");
  const second = port.approve("q", { approved: false });
  expect(calls[2]?.params).toMatchObject(route);
  reply(2, {});
  await second;
  await expect(port.approve("q", { approved: true })).rejects.toThrow("unavailable");
  expect(calls).toHaveLength(3);
  port.close();
});

test("local stop never discards a pending handoff or reports success for a replaced run", async () => {
  const { port, calls, reply } = fixture();
  const next = port.submit({ sessionId: "A", task: "next" }, () => {});
  const stop = port.control("A", { kind: "stop", expectedRunId: "older" });
  expect(calls[0]).toMatchObject({ method: Methods.Cancel, params: { sessionId: "A", expectedRunId: "older" } });
  reply(0, { ok: true, stopped: false });
  await expect(stop).rejects.toThrow("Turn ended or changed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls[1]?.method).toBe(Methods.Run);
  reply(1, { text: "done" });
  await next;
  port.close();
});

test("local Goal controls preserve the caller's revision", async () => {
  const { port, calls, reply, peer } = fixture();
  expect(await port.control("A", { kind: "goalExtend", addTurns: 1 })).toEqual({
    kind: "unsupported",
  });
  expect(calls).toHaveLength(0);
  const expected = { expectedGoalId: "g", expectedRevision: 2 };
  const recovery = port.control("A", {
    kind: "goalUpdate",
    ...expected,
    paused: false,
    interrupted: true,
  });
  expect(calls).toHaveLength(0);
  expect(await recovery).toEqual({ kind: "unsupported" });
  const updated = port.control("A", { kind: "goalUpdate", ...expected, paused: true });
  expect(calls[0]).toMatchObject({
    method: Methods.GoalUpdate,
    params: { sessionId: "A", ...expected, paused: true },
  });
  reply(0, { goal: "build", goalId: "g", updated: true, revision: 3, paused: true });
  expect(await updated).toEqual({
    kind: "completed",
    value: {
      objective: "build",
      goalId: "g",
      revision: 3,
      paused: true,
    },
  });
  const deleted = port.control("A", { kind: "goalDelete", ...expected });
  expect(calls[1]).toMatchObject({
    method: Methods.GoalDelete,
    params: { sessionId: "A", ...expected },
  });
  reply(1, { deleted: false });
  expect(await deleted).toEqual({ kind: "completed", value: false });
  expect(calls).toHaveLength(2);
  const idle = port.control("unknown", { kind: "stop" });
  peer.send({ jsonrpc: "2.0", id: calls[2]!.id, error: { code: -32004, message: "no session" } });
  await expect(idle).rejects.toThrow("no session");
  port.close();
});

test("a Host answers for its saved sessions itself, not only for the loaded ones", async () => {
  const saved = [{ sessionId: "tui-saved", preview: "an earlier conversation" }];
  const { port, shutdown } = openLocalSession({
    chatManager: new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => {
        throw Error("asked the server");
      },
    }),
    listSessions: () => saved,
  });
  try {
    expect(await port.query("sessions")).toEqual({ type: "sessions", data: saved });
    await expect(port.query("models")).rejects.toThrow("asked the server");
  } finally {
    port.close();
    shutdown();
  }
});

function terminal(capacity: number) {
  let keepResident = (_id: string) => false;
  const modes: (string | undefined)[] = [];
  const manager = new ChatSessionManager({
    runtime: {} as never,
    maxSessions: capacity,
    keepResident: (id) => keepResident(id),
    engineFactory: (slice) => {
      modes.push(slice.permissionMode);
      return {
        getConfig: () => ({ cwd: slice.cwd, llm: {} }),
        getPermissionMode: (when?: "next") => (when === "next" ? "default" : "bypassPermissions"),
        dispose: () => {},
      } as never;
    },
  });
  const local = openLocalSession({ chatManager: manager, sessionCwd: () => process.cwd() });
  keepResident = local.keepResident;
  return { ...local, manager, modes };
}

test("a full terminal reclaims idle slots and carries the pending permission mode", async () => {
  const { port, shutdown, manager, modes, keepResident } = terminal(3);
  try {
    await port.selectSession!("A");
    await manager.getOrCreate("B", {});
    await manager.getOrCreate("C", {});
    await port.selectSession!("D");
    expect(modes.at(-1)).toBe("default");
    expect(keepResident("A")).toBe(true);
    expect(keepResident("D")).toBe(true);
    expect(manager.get("A")).toBeDefined();
    expect(manager.get("D")).toBeDefined();
  } finally {
    port.close();
    shutdown();
  }
});

test("when no slot can be freed the displayed session stays selected", async () => {
  const { port, shutdown, keepResident } = terminal(1);
  try {
    await port.selectSession!("A");
    await expect(port.selectSession!("B")).rejects.toThrow("Overloaded");
    expect(keepResident("A")).toBe(true);
    expect(keepResident("B")).toBe(false);
  } finally {
    port.close();
    shutdown();
  }
});

test("local Stop includes only the requested session's original agents on Ctrl+C", async () => {
  const { port, reply, calls } = fixture();
  const cancelled: string[] = [];
  const register = (sessionId: string, agentId: string) =>
    asyncAgentRegistry.register({
      sessionId,
      agentId,
      description: agentId,
      status: "running",
      startedAt: Date.now(),
      abort: () => {
        cancelled.push(agentId);
      },
    });
  try {
    register("B", "other");
    register("A", "local");
    const esc = port.control("A", { kind: "stop" }, "user-cancel");
    reply(0, { ok: true });
    await esc;
    expect(cancelled).toEqual([]);
    const stop = port.control("A", { kind: "stop" }, "user-cancel-all");
    register("A", "later");
    reply(1, { ok: true });
    await stop;
    expect(cancelled).toEqual(["local"]);
    const children = await port.control("A", { kind: "stop" }, "user-cancel-children");
    expect(children.kind).toBe("completed");
    expect(cancelled).toEqual(["local", "later"]);
    // A children-only gesture cannot send an unscoped cancel to the engine.
    expect(calls).toHaveLength(2);
  } finally {
    port.close();
    asyncAgentRegistry.reset();
  }
});
