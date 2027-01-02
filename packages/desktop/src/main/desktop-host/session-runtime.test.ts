import { expect, test } from "bun:test";
import { SessionClient, type SessionTransport } from "@cjhyy/code-shell-session-client";
import {
  sessionHostInitialize, sessionV3, type SessionControl, type SessionV3Result, type SessionV3Method,
} from "@cjhyy/code-shell-core/session-v2";
import {
  SessionRuntime, nativeSessionCapabilities, type SessionRuntimeAdapter,
} from "@cjhyy/code-shell-host/session-v2";
import { builtinExternalRuntimes } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { DesktopSessionRuntime, externalSessionCapabilities } from "./session-runtime.js";
import type { HostRequestContext } from "./authority.js";
import type { DesktopHostMethod } from "./server.js";

const control = "session-v2/sessions/control";
const capabilities = "session-v2/sessions/runtimeCapabilities";
const action = {
  kind: "append", inputId: "stable", id: "draft", expectedRunId: "original", text: "hello",
} as const;

test("only simultaneous stops of the same turn under the same grant share a call", async () => {
  const host = new SessionRuntime();
  const first = new AbortController();
  const other = new AbortController();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const adapter = {
    capabilities: nativeSessionCapabilities(),
    async control() {
      calls++;
      await gate.promise;
      return { kind: "stale" as const };
    },
  };
  const stop = (scope: AbortController, expectedRunId = "old") =>
    host.control("s", adapter, { kind: "stop", expectedRunId }, scope.signal);
  const burst = Array.from({ length: 96 }, () => stop(first));
  expect(calls).toBe(1);
  const separate = [stop(other), stop(first, "new")];
  expect(calls).toBe(3);
  first.abort();
  expect(await stop(first)).toEqual({ kind: "unsupported" });
  gate.resolve();
  expect((await Promise.all([...burst, ...separate])).every(r => r.kind === "stale")).toBe(true);
  await stop(other);
  expect(calls).toBe(4);
});

test.each(["disabled", "inserted", "unsupported", "lost", "malformed", "replaced", "pending"] as const)(
  "same SessionClient and runtime: %s", async mode => {
    const host = new SessionRuntime();
    const calls: string[] = [];
    let turn = "original";
    const adapter: SessionRuntimeAdapter<string> = {
      capabilities: { ...nativeSessionCapabilities(), append: mode !== "disabled" },
      current: id => id === turn,
      async append(input) {
        calls.push("append:" + input.inputId);
        if (mode === "malformed") return undefined as never;
        if (mode === "lost") throw Error("delivered but disconnected");
        if (mode === "replaced") turn = "later";
        if (mode === "inserted" || mode === "pending") return mode;
        return "unsupported";
      },
      queue(input) { calls.push("queue:" + input.inputId); },
      async send() { throw Error("must not open a new turn"); },
      async control() { throw Error("unexpected command"); },
    };
    const wire: SessionTransport = {
      listen: () => () => {},
      async request<M extends SessionV3Method>(method: M, params: unknown) {
        if (method === "initialize") return sessionHostInitialize(3, "host", { ordinaryInput: true,
          inputReceipts: true }) as SessionV3Result<M>;
        if (method !== control) throw Error(method);
        const p = sessionV3[control].params.parse(params);
        return sessionV3[control].result.parse(
          await host.control(p.sessionId, adapter, p.action),
        ) as SessionV3Result<M>;
      },
    };
    const client = new SessionClient({ profile: "desktop", clock: { schedule: () => () => {} } });
    await client.connect(wire, "device");
    try {
      const send = (input: SessionControl = action) => client.control("session", input);
      const both = await Promise.all([send(), send()]);
      const expected = mode === "lost" || mode === "malformed" ? "unknown" : mode === "replaced" ? "stale"
        : mode === "inserted" || mode === "pending" ? mode : "queued";
      expect(both.map(v => v.kind)).toEqual([expected, expected]);
      expect(await send()).toEqual(both[0]!);
      // The first text under this key may have arrived: that is no refusal,
      // unless its turn was over before anything was delivered.
      expect(await send({ ...action, text: "changed" })).toEqual(
        { kind: expected === "stale" ? "stale" : "unknown" });
      turn = "later";
      host.finish("session", "original");
      expect(await send()).toEqual({ kind: "stale" });
      expect(calls).toEqual([
        ...(mode === "disabled" ? [] : ["append:stable"]),
        ...(expected === "queued" ? ["queue:stable"] : []),
      ]);
    } finally { client.dispose(); }
  },
);

test("an append its turn refused can be sent again under the same key", async () => {
  const host = new SessionRuntime();
  const delivered: string[] = [];
  let reading = false;
  const adapter: SessionRuntimeAdapter<string> = {
    capabilities: nativeSessionCapabilities(),
    current: () => true,
    async append(input) {
      if (!reading) return "stale";
      delivered.push(input.expectedRunId + ":" + input.text);
      return "pending";
    },
    queue() { throw Error("unexpected queue"); },
    async send() { throw Error("must not open a new turn"); },
    async control() { throw Error("unexpected command"); },
  };
  const send = (change: object = {}) => host.control("session", adapter, { ...action, ...change });
  // Nothing was delivered, so the refusal says nothing about the next attempt.
  expect(await Promise.all([send(), send()])).toEqual([{ kind: "stale" }, { kind: "stale" }]);
  reading = true;
  expect(await send({ expectedRunId: "next" })).toEqual({ kind: "pending", turnId: "next" });
  expect(await send({ expectedRunId: "next" })).toEqual({ kind: "pending", turnId: "next" });
  // From here on the first text may have arrived.
  expect(await send({ expectedRunId: "next", text: "changed" })).toEqual({ kind: "unknown" });
  expect(delivered).toEqual(["next:hello"]);
});

test("capabilities use the selected descriptor even with no discovered models", async () => {
  const methods = new Map<string, DesktopHostMethod>();
  const runtime = new DesktopSessionRuntime(methods, {
    async hostId() { return "host"; },
    workspace: (_target, _ctx, read) => read("/work"),
    descriptor: (key, cwd) => {
      expect(cwd).toBe("/work");
      const descriptor = builtinExternalRuntimes.get(key.split("/")[0]!);
      return descriptor && { ...descriptor, models: [] };
    },
    view: () => undefined,
  });
  const ctx = { assertCurrent() {} } as HostRequestContext;
  const read = async (model: string | null, includeSessionMessages?: true) => sessionV3[capabilities].result.parse(
    await runtime.method(capabilities)!.run(ctx, {
      hostId: "host", target: { sessionId: "s" }, model, ...(includeSessionMessages && { includeSessionMessages }),
    }),
  ).capabilities;
  expect(await read("native")).toMatchObject({ append: true, goal: true, quickChat: true });
  expect(await read("native")).not.toHaveProperty("sessionMessages");
  expect(await read(null, true)).toEqual({ ...nativeSessionCapabilities(), sessionMessages: true });
  expect((await read("native", true))?.sessionMessages).toBe(true);
  for (const id of ["codex", "claude-code"]) {
    const caps = await read(id + "/model");
    expect(caps).not.toHaveProperty("sessionMessages");
    expect(await read(id + "/model", true)).toEqual({ ...caps, sessionMessages: false });
    expect(caps).toMatchObject({ append: false, answerRunningGoal: id === "codex", goal: true, quickChat: false });
    expect(caps?.permissionModes).toContain("acceptEdits");
  }
  expect(await read("external-runtime/invalid/")).toBeNull();
  expect(await read("external-runtime/invalid/", true)).toBeNull();
});

test("permissions and Goal are checked again at dispatch, even after a successful preview", async () => {
  const runtime = new SessionRuntime();
  let calls = 0;
  const adapter: SessionRuntimeAdapter<string> = {
    capabilities: externalSessionCapabilities({
      ...builtinExternalRuntimes.get("codex")!, permissions: "reviewed-bridge",
    }),
    async send() { calls++; },
    async control() { calls++; return { kind: "completed", value: true }; },
    current: () => true,
    async append() { throw Error("unexpected append"); },
    queue() { throw Error("unexpected queue"); },
  };
  expect(() => runtime.send(adapter, "", { goal: true })).toThrow();
  expect(() => runtime.send(adapter, "", { goal: false, permission: "bypassPermissions" })).toThrow();
  expect(await runtime.control("s", adapter, { kind: "goalGet" })).toEqual({ kind: "unsupported" });
  expect(calls).toBe(0);
  await runtime.control("s", adapter, { kind: "stop", expectedRunId: "run" });
  expect(calls).toBe(1);
});

test("interrupted Goal recovery keeps its guard and revision on the unified control path", async () => {
  const seen: unknown[] = [];
  const methods = new Map<string, DesktopHostMethod>([
    ["agent/goalUpdate", { run(_ctx, args) { seen.push(args); return { updated: true }; } }],
  ]);
  const runtime = new DesktopSessionRuntime(methods, {
    async hostId() { return "host"; },
    workspace: (_target, _ctx, read) => read("/work"),
    descriptor: () => undefined,
    view: () => undefined,
  });
  const patch = { expectedGoalId: "cut", expectedRevision: 3, paused: false, interrupted: true };
  const run = async (change: object) => runtime.method(control)!.run({
    assertCurrent() {}, identity: { webContentsId: 3 },
  } as HostRequestContext, { hostId: "host", sessionId: "s", action: { kind: "goalUpdate", ...patch, ...change } });
  await expect(run({ objective: "overwrite" })).rejects.toThrow();
  await expect(run({ paused: true })).rejects.toThrow();
  await expect(run({ paused: undefined })).rejects.toThrow();
  expect(await run({})).toEqual({ kind: "completed", value: { updated: true } });
  expect(seen).toEqual([{ sessionId: "s", ...patch }]);
});

test("a control uses the live owner and never switches producer after a refusal", async () => {
  const seen: unknown[] = [];
  const methods = new Map<string, DesktopHostMethod>([
    ["external/interrupt", { run(_ctx, args) { seen.push(args); return { handled: true, stopped: false }; } }],
    ["external/yieldGoal", { run(_ctx, args) { seen.push(args); } }],
  ]);
  const runtime = new DesktopSessionRuntime(methods, {
    async hostId() { return "host"; },
    workspace: (_target, _ctx, read) => read("/work"),
    descriptor: () => {
      if (unavailable) throw Error("descriptor no longer approved");
      return { ...builtinExternalRuntimes.get("codex")!, sessionOperations: { append: enabled } };
    },
    visibility: async (id) => (id === "hidden" ? "hidden" : "visible"),
    async append(id, owner, input) {
      seen.push([id, owner, input.inputId]);
      return "inserted";
    },
    view: () => ({ live: true, ownerWebContentsId: 3, runtimeEpoch: 1, runActive: true,
      running: true, active: true, retained: false, faulted: false, queuedAtTerminal: 0,
      runId: "original", modelKey: "codex/test", goalToolsAvailable: true }),
  });
  let enabled = false;
  let unavailable = false;
  const run = async (operation: SessionControl, owner = 3, sessionId = "s") => runtime.method(control)!.run({
    assertCurrent() {}, identity: { webContentsId: owner }, historical: owner !== 3,
  } as HostRequestContext, { hostId: "host", sessionId, action: operation });
  expect(await run({ ...action, expectedRunId: "stale" })).toEqual({ kind: "stale" });
  expect(await run(action)).toEqual({ kind: "queued", turnId: "original" });
  expect(await run(action)).toEqual({ kind: "queued", turnId: "original" });
  unavailable = true;
  expect(await run({ kind: "stop", expectedRunId: "original" })).toMatchObject({
    kind: "completed", value: { stopped: false },
  });
  expect(seen).toEqual([{ sessionId: "s" }, { sessionId: "s", ifOwned: true, expectedRunId: "original" }]);
  // Another window has the same controls.
  expect(await run({ kind: "stop", expectedRunId: "original", keepGoal: true }, 2)).toMatchObject({
    kind: "completed",
  });
  seen.pop();
  unavailable = false;
  enabled = true;
  const next = { ...action, id: "next", inputId: "next" };
  expect(await Promise.all([run(next), run(next)])).toEqual([
    { kind: "inserted", turnId: "original" }, { kind: "inserted", turnId: "original" },
  ]);
  expect(seen.slice(2)).toEqual([["s", 3, "next"]]);
  expect(await run({ ...action, id: "other", inputId: "other" }, 2)).toMatchObject({ kind: "inserted" });
  expect(seen.at(-1)).toEqual(["s", 2, "other"]);
  await expect(run(next, 2, "hidden")).rejects.toThrow("revoked");
  await expect(runtime.send("external", { sessionId: "hidden", text: "hi" }, {
    assertCurrent() {}, identity: { webContentsId: 2 }, historical: true,
  } as HostRequestContext)).rejects.toThrow("revoked");
  expect(seen).toHaveLength(4);
});

test("the Host hands a waiting message to Core without any window, an external turn needs its own", async () => {
  const delivered: object[] = [];
  let live = false;
  const runtime = new DesktopSessionRuntime(new Map(), {
    async hostId() { return "host"; },
    workspace: (_target, _ctx, read) => read("/work"),
    descriptor: () => ({ ...builtinExternalRuntimes.get("codex")!, sessionOperations: { append: true } }),
    async append(id, owner, input) {
      delivered.push([id, owner, input.inputId]);
      return "inserted";
    },
    view: () => live ? { live: true, ownerWebContentsId: 3, runtimeEpoch: 1, runActive: true,
      running: true, active: true, retained: false, faulted: false, queuedAtTerminal: 0,
      runId: "original", modelKey: "codex/test", goalToolsAvailable: true } : undefined,
  });
  const answers: unknown[] = [{ accepted: false }, { accepted: true }];
  const steer = async (params: object) => {
    delivered.push(params);
    return answers.shift();
  };
  expect(await runtime.append("s", action, steer)).toEqual({ kind: "stale" });
  expect(await runtime.append("s", action, steer)).toEqual({ kind: "pending", turnId: "original" });
  // The same message is never handed over twice.
  expect(await runtime.append("s", action, steer)).toEqual({ kind: "pending", turnId: "original" });
  const native = { sessionId: "s", clientMessageId: "stable", id: "draft", expectedRunId: "original", text: "hello" };
  expect(delivered).toEqual([native, native]);
  // No answer is not a refusal.
  expect(await runtime.append("other", action, steer)).toEqual({ kind: "unknown" });
  live = true;
  delivered.length = 0;
  expect(await runtime.append("external", action, steer)).toEqual({ kind: "unsupported" });
  const window = { assertCurrent() {}, identity: { webContentsId: 3 } } as HostRequestContext;
  expect(await runtime.append("external", action, steer, window)).toEqual({ kind: "inserted", turnId: "original" });
  expect(delivered).toEqual([["external", 3, "stable"]]);
});
