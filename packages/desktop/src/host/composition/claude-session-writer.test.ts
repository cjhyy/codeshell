import { expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  UnknownExternalRuntimeDelivery,
  type ExternalRuntimeSession,
  type ExternalRuntimeSessionOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import {
  bindLiveRoomProcessClaim,
  RoomWriterOccupiedError,
  type RoomAgentEvent,
  type RoomMeta,
} from "@cjhyy/code-shell-host/external-rooms";
import { connectExternalRuntimeProvider } from "../../main/external-runtime-launch.js";
import { ClaudeSessionRoomAgent } from "../rooms/claude-session-agent.js";
import { claudeProcessOwner, desktopClaudeWriters } from "./claude-session-writer.js";

const directory = "/synthetic/mobile-remote/room-processes";
const native = '["claude-code","native"]';
const input = { text: "hello", clientMessageId: "message-1", attachments: [] };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

// Only the claim store and provider are in memory. No process, CLI, bridge or disk owner.
function fixture() {
  const held = new Map<string, ChildProcess>();
  const starts: ExternalRuntimeSessionOptions[] = [];
  const inputs: unknown[] = [];
  const events: StreamEvent[] = [];
  let launches = 0;
  let interrupts = 0;
  let launchError: Error | undefined;
  let driveBusy = false;
  let gate: Promise<void> | undefined;
  const turns: {
    child: ChildProcess;
    emit(event: StreamEvent): void;
    confirm(id: string): void;
    done(): void;
    exit(): void;
  }[] = [];
  function check(dir: string, keys: string[]) {
    expect(dir).toBe(directory);
    if (keys.some((key) => held.has(key))) throw new RoomWriterOccupiedError();
  }
  const ports: NonNullable<Parameters<typeof claudeProcessOwner>[2]> = {
    idle(id, kind) {
      expect(kind).toBe("claude-code");
      if (driveBusy && id === "native") throw new RoomWriterOccupiedError("DriveAgent busy");
    },
    check,
    launch(dir, keys, _additional, provisional) {
      return () => {
        check(dir, keys);
        if (launchError) throw launchError;
        expect(provisional).toBe(!keys.length);
        const child = Object.assign(new EventEmitter(), {
          pid: ++launches + 200,
          exitCode: null,
          signalCode: null,
        }) as ChildProcess;
        for (const key of keys) held.set(key, child);
        child.once("exit", () => {
          for (const [key, owner] of held) if (owner === child) held.delete(key);
        });
        return child;
      };
    },
    bind(child, dir, key) {
      if (child.exitCode !== null) throw new RoomWriterOccupiedError("已退出");
      if (held.get(key) !== child) check(dir, [key]);
      held.set(key, child);
    },
  };
  async function start(options: ExternalRuntimeSessionOptions): Promise<ExternalRuntimeSession> {
    starts.push(options);
    let id = options.resumeRuntimeSessionId;
    return {
      kind: options.kind,
      businessSessionId: options.businessSessionId,
      get runtimeSessionId() {
        return id;
      },
      listTools: () => [],
      async send(value, sink) {
        if (gate) await gate;
        const child = options.claudeSpawn!("unused", [], {});
        inputs.push(value);
        let end!: () => void;
        const done = new Promise<void>((r) => (end = r));
        turns.push({
          child,
          done: end,
          emit(event) {
            sink?.(event);
          },
          confirm(value) {
            id = value;
            sink?.({
              type: "session_started",
              sessionId: options.businessSessionId,
              promptTokens: 0,
            });
          },
          exit() {
            Object.assign(child, { exitCode: 0 });
            child.emit("exit", 0, null);
          },
        });
        return { done };
      },
      async interrupt() {
        interrupts++;
      },
      async close() {},
    };
  }
  const desktop = () =>
    desktopClaudeWriters(directory, start, claudeProcessOwner(directory, undefined, ports));
  const api = desktop();
  const open = (sessionId: string, id?: string, instance = api) =>
    connectExternalRuntimeProvider(
      instance.startSession,
      { kind: "claude-code", cwd: "/synthetic", sessionId } as Parameters<
        typeof connectExternalRuntimeProvider
      >[1],
      {
        resumeRuntimeSessionId: id,
        permissionMode: "default",
        hooks: {
          onEvent: (e: StreamEvent) => {
            events.push(e);
          },
        },
      } as Parameters<typeof connectExternalRuntimeProvider>[2],
    );
  function room(name: string, id?: string) {
    let stored = id;
    const handoffs: (string | undefined)[] = [];
    const rows: RoomAgentEvent[] = [];
    const agent = new ClaudeSessionRoomAgent(
      {
        id: name,
        kind: "claude-code",
        cwd: "/synthetic",
        claudeSessionId: id,
        permissionMode: "default",
      } as RoomMeta,
      async () => ({ options: {} as never, assertCurrent() {}, release() {} }),
      claudeProcessOwner(directory, { id: name, currentId: () => stored }, ports),
      { cancelRoom: () => 0, respond: () => false },
      (event) => rows.push(event),
      start,
    );
    agent.start();
    return {
      agent,
      rows,
      handoffs,
      get stored() {
        return stored;
      },
      send: () =>
        agent.submitTurn(input, {
          signal: new AbortController().signal,
          async authorize() {},
          handoff(thread) {
            handoffs.push(thread);
          },
          // The room saves a thread confirmed for its accepted input.
          confirmThread(thread) {
            stored = thread;
          },
          emit(event) {
            rows.push(event);
          },
        }),
    };
  }
  return {
    desktop,
    api,
    open,
    room,
    held,
    inputs,
    events,
    starts,
    turns,
    get interrupts() {
      return interrupts;
    },
    block() {
      let go!: () => void;
      gate = new Promise<void>((r) => (go = r));
      return () => {
        gate = undefined;
        go();
      };
    },
    fail(error?: Error) {
      launchError = error;
    },
    drive() {
      driveBusy = true;
    },
  };
}

test("ordinary first: both a room and a restarted Desktop refuse the native id until actual exit", async () => {
  const h = fixture();
  const session = await h.open("business", "native");
  const value = { ...input, attachments: [{ path: "/staged/photo", mime: "image/png" }] };
  const turn = await session.send(value);
  const child = h.turns[0]!;
  expect(h.inputs).toEqual([value]);
  expect(h.held.get(native)).toBe(child.child);
  expect(h.held.size).toBe(1);
  const room = h.room("r", "native");
  await expect(room.send()).rejects.toThrow(RoomWriterOccupiedError);
  expect(room.handoffs).toEqual([]);
  await expect(h.open("other", "native", h.desktop())).rejects.toThrow(RoomWriterOccupiedError);
  expect(h.inputs).toHaveLength(1);
  child.emit({ type: "turn_complete", reason: "completed" });
  child.done();
  await turn.done;
  await session.close();
  await expect(h.open("other", "native")).rejects.toThrow(RoomWriterOccupiedError);
  child.exit();
  await h.open("other", "native");
});

test("room first: cold and warm Desktop and another room defer through background work and stop", async () => {
  const h = fixture();
  const warm = await h.open("business", "native");
  const room = h.room("r", "native");
  const receipt = room.send();
  await tick();
  const attempt = h.turns[0]!;
  attempt.confirm("native");
  attempt.emit({ type: "stream_request_start", turnNumber: 1 });
  expect(await receipt).toBe("accepted");
  attempt.emit({ type: "text_delta", text: "reply" });
  const wait = {
    type: "runtime_background_tasks",
    provider: "claude-code",
    waiting: true,
    tasks: [],
    hasMore: false,
  } as StreamEvent;
  attempt.emit(wait);
  attempt.emit(wait);
  expect(room.rows.map((r) => r.type)).toEqual(["text", "status"]);
  expect(h.held.get("room:r")).toBe(attempt.child);
  expect(() => h.api.assertAvailable("business")).toThrow(RoomWriterOccupiedError);
  await expect(h.open("another", "native")).rejects.toThrow(RoomWriterOccupiedError);
  await expect(h.room("another", "native").send()).rejects.toThrow(RoomWriterOccupiedError);
  expect(h.inputs).toHaveLength(1);
  room.agent.stop();
  attempt.done();
  await tick();
  expect(() => h.api.assertAvailable("business")).toThrow(RoomWriterOccupiedError);
  attempt.exit();
  h.api.assertAvailable("business");
  await warm.send(input);
  expect(h.held.get(native)).toBe(h.turns[1]!.child);
});

test("both pass preflight, then only one child receives input, including a race between ordinary sessions", async () => {
  for (const contender of ["room", "desktop"]) {
    const h = fixture();
    const first = await h.open("first", "native");
    const other = await h.open("second", "native");
    const release = h.block();
    const one = first.send(input);
    const room = h.room("second", "native");
    const two = contender === "room" ? room.send() : other.send(input);
    await tick();
    expect(h.inputs).toEqual([]);
    release();
    await one;
    if (contender === "room") {
      expect(await two).toBe("rejected");
      expect(room.rows[0]?.type).toBe("error");
    } else await expect(two).rejects.toThrow(RoomWriterOccupiedError);
    expect(h.inputs).toHaveLength(1);
    expect(h.held.get(native)).toBe(h.turns[0]!.child);
  }
});

test("fresh ordinary id attaches to its own child before disclosure and is reclaimed on later turns", async () => {
  const h = fixture();
  const session = await h.open("business");
  const observation: (string | undefined)[] = [];
  const one = await session.send(input, () => {
    observation.push(h.held.has(native) ? session.runtimeSessionId : undefined);
  });
  expect(session.runtimeSessionId).toBeUndefined();
  const first = h.turns[0]!;
  first.confirm("native");
  expect(observation).toEqual(["native"]);
  await expect(h.room("r", "native").send()).rejects.toThrow(RoomWriterOccupiedError);
  first.exit();
  first.done();
  await one.done;
  const two = await session.send({ ...input, clientMessageId: "message-2" });
  expect(h.held.get(native)).toBe(h.turns[1]!.child);
  first.confirm("stale");
  expect(session.runtimeSessionId).toBe("native");
  expect(h.held.size).toBe(1);
  h.turns[1]!.exit();
  h.turns[1]!.done();
  await two.done;
  expect(h.held.size).toBe(0);
});

test("the first room child claims a newly assigned native id, and its next launch keeps both scopes", async () => {
  const h = fixture();
  const room = h.room("r");
  const receipt = room.send();
  await tick();
  const first = h.turns[0]!;
  expect([...h.held.keys()]).toEqual(["room:r"]);
  first.confirm("native");
  expect(h.held.get(native)).toBe(first.child);
  first.emit({ type: "stream_request_start", turnNumber: 1 });
  expect(await receipt).toBe("accepted");
  await expect(h.open("other", "native")).rejects.toThrow(RoomWriterOccupiedError);
  first.emit({ type: "turn_complete", reason: "completed" });
  first.exit();
  first.done();
  await tick();
  expect(room.stored).toBe("native");
  const second = room.send();
  await tick();
  expect([...h.held.keys()]).toEqual(["room:r", native]);
  h.turns[1]!.emit({ type: "stream_request_start", turnNumber: 2 });
  expect(await second).toBe("accepted");
  expect(room.handoffs).toEqual([undefined, "native"]);
});

test("a conflicting init never publishes a new resume key or frees the winner", async () => {
  const h = fixture();
  const fresh = await h.open("fresh");
  const owner = await h.open("old", "native");
  await owner.send(input);
  const turn = await fresh.send(input);
  const loser = h.turns[1]!;
  loser.confirm("native");
  loser.emit({ type: "turn_complete", reason: "completed" });
  expect(fresh.runtimeSessionId).toBeUndefined();
  // The ordinary turn handler reports the rejected delivery once. No duplicate stream error.
  expect(h.events).toEqual([]);
  expect(h.interrupts).toBe(1);
  loser.exit();
  loser.done();
  await expect(turn.done).rejects.toThrow(UnknownExternalRuntimeDelivery);
  await expect(turn.done).rejects.toThrow(new RoomWriterOccupiedError().message);
  await expect(fresh.send(input)).rejects.toThrow(UnknownExternalRuntimeDelivery);
  expect(h.held.get(native)).toBe(h.turns[0]!.child);
  expect(h.inputs).toHaveLength(2);
});

test("early exit, cancellation, late init and an attempted identity switch cannot replace a binding", async () => {
  for (const mode of ["exit", "cancel", "closed", "terminal", "switch"]) {
    const h = fixture();
    const s = await h.open("fresh");
    const turn = await s.send(input);
    const t = h.turns[0]!;
    if (mode === "exit") t.exit();
    if (mode === "cancel") await s.interrupt();
    if (mode === "closed") await s.close();
    if (mode === "terminal") t.emit({ type: "turn_complete", reason: "aborted_streaming" });
    if (mode === "switch") t.confirm("native");
    t.confirm("other");
    t.done();
    if (mode === "switch" || mode === "exit")
      await expect(turn.done).rejects.toThrow(UnknownExternalRuntimeDelivery);
    else await turn.done;
    expect(s.runtimeSessionId).toBe(mode === "switch" ? "native" : undefined);
    expect(h.held.has('["claude-code","other"]')).toBe(false);
  }
});

test("separate ids, existing DriveAgent ownership, failed launch and an unstarted cancellation", async () => {
  const h = fixture();
  const a = await h.open("native", "different");
  h.fail(Error("launch failed"));
  await expect(a.send(input)).rejects.toThrow("launch failed");
  expect(h.held.size).toBe(0);
  h.fail();
  await a.send(input);
  const b = await h.open("business", "native");
  const release = h.block();
  const pending = b.send(input);
  await b.interrupt();
  release();
  await expect(pending).rejects.toThrow();
  expect(h.inputs).toHaveLength(1);
  await b.send(input);
  expect(h.held.size).toBe(2);
  h.turns[1]!.exit();
  h.drive();
  await expect(h.open("other", "native")).rejects.toThrow("DriveAgent busy");
  await expect(h.room("other", "native").send()).rejects.toThrow("DriveAgent busy");
});

test("a surviving legacy claim fences Desktop, other runtimes and described providers keep their options", async () => {
  const h = fixture();
  h.held.set(native, {} as ChildProcess);
  await expect(h.open("business", "native")).rejects.toThrow(RoomWriterOccupiedError);
  expect(h.starts).toHaveLength(0);
  for (const options of [
    { kind: "codex", resumeRuntimeSessionId: "native" },
    { kind: "claude-code", admission: {}, resumeRuntimeSessionId: "native" },
  ]) {
    await h.api.startSession(options as ExternalRuntimeSessionOptions);
    expect(h.starts.at(-1)).toBe(options as ExternalRuntimeSessionOptions);
    expect(h.starts.at(-1)).not.toHaveProperty("claudeSpawn");
  }
});

test("an error followed by a delayed init cannot bind or admit another unconfirmed turn", async () => {
  const h = fixture();
  const session = await h.open("a");
  const turn = await session.send(input);
  const t = h.turns[0]!;
  t.emit({ type: "error", error: "provider failed" });
  t.confirm("native");
  t.emit({ type: "turn_complete", reason: "model_error" });
  t.exit();
  t.done();
  await turn.done;
  expect(session.runtimeSessionId).toBeUndefined();
  expect(h.events.map((e) => e.type)).toEqual(["error", "turn_complete"]);
  expect(() => h.api.assertAvailable("a")).toThrow();
  expect(h.inputs).toHaveLength(1);
});

test("a missing first confirmation cannot silently start a second conversation", async () => {
  const h = fixture();
  const session = await h.open("a");
  const turn = await session.send(input);
  const t = h.turns[0]!;
  t.emit({ type: "turn_complete", reason: "replay_incomplete" });
  t.exit();
  t.done();
  await turn.done;
  expect(() => h.api.assertAvailable("a")).toThrow();
  await expect(session.send(input)).rejects.toThrow();
  expect(h.inputs).toHaveLength(1);
});

test("the live Host binding port rejects a drained or unrelated child before any file operation", () => {
  const child = { pid: 123, exitCode: 0, signalCode: null } as ChildProcess;
  expect(() => bindLiveRoomProcessClaim(child, directory, native)).toThrow("仍在运行");
  Object.assign(child, { exitCode: null });
  expect(() => bindLiveRoomProcessClaim(child, directory, native)).toThrow("Cannot verify");
});

test("a late close from a replaced business session cannot disable the new session's preflight", async () => {
  const h = fixture();
  const old = await h.open("business", "earlier");
  await h.open("business", "native");
  await old.close();
  h.held.set(native, {} as ChildProcess);
  expect(() => h.api.assertAvailable("business")).toThrow("占用");
});

test("a room already accepted before a conflicting init keeps the receipt and reports incomplete delivery", async () => {
  const h = fixture();
  const existing = await h.open("business", "native");
  await existing.send(input);
  const room = h.room("r");
  const receipt = room.send();
  await tick();
  const child = h.turns[1]!;
  child.emit({ type: "stream_request_start", turnNumber: 1 });
  expect(await receipt).toBe("accepted");
  child.confirm("native");
  child.emit({ type: "turn_complete", reason: "completed" });
  child.exit();
  child.done();
  await tick();
  expect(room.rows.filter((row) => row.type === "error")).toEqual([
    { type: "error", error: new RoomWriterOccupiedError().message },
  ]);
  expect(room.rows).toContainEqual({ type: "turn_end", reason: "replay_incomplete" });
  expect(room.stored).toBeUndefined();
  expect(h.held.get(native)).toBe(h.turns[0]!.child);
  expect(h.inputs).toHaveLength(2);
});
