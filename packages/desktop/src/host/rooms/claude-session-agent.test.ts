import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { roomLogs } from "./journal.fixture.js";
import { afterAll, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import type {
  ExternalRuntimeSession,
  ExternalRuntimeSessionOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { CC_COST_GUARD_PROMPT } from "@cjhyy/code-shell-capability-coding/orchestration";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  RoomStateChangedError,
  RoomWriterOccupiedError,
  type RoomAgentEvent,
  type RoomMeta,
  type RoomTurnContext,
} from "@cjhyy/code-shell-host/external-rooms";
import { ClaudeSessionRoomAgent, type ClaudeRoomProcess } from "./claude-session-agent.js";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import { setProjectTrustResolver } from "@cjhyy/code-shell-core/internal";

const tempRoots: string[] = [];
const flushLogs: Array<() => void> = [];
afterAll(() => {
  for (const flush of flushLogs) flush();
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

// Everything is synthetic and in memory: the session factory, the provider
// session, the "spawned" child (a plain object with a pid) and the turn context.
// No bridge, port, CLI or process is created.

const baseRoom: RoomMeta = {
  id: "room-a",
  name: "A",
  cwd: "/synthetic/project",
  kind: "claude-code",
  permissionMode: "default",
  modelKey: "claude-code/sonnet",
  createdAt: 1,
  lastActiveAt: 1,
};

type Emit = (event: StreamEvent) => void;

function harness(
  options: {
    room?: Partial<RoomMeta>;
    runtimeSessionId?: string;
    sendError?: unknown;
    spawn?: ClaudeRoomProcess["spawn"];
    useSessionFactory?: boolean;
    confirm?: (child: ChildProcess, id: string) => void;
    acquireError?: Error;
    assertAvailable?: () => void;
    /** The room refuses a confirmed thread (another identity or generation). */
    refuseThread?: () => boolean;
  } = {},
) {
  const room = { ...baseRoom, ...options.room };
  const started: ExternalRuntimeSessionOptions[] = [];
  const sends: unknown[] = [];
  const agentEvents: RoomAgentEvent[] = [];
  const bound: string[] = [];
  const cancelled: string[] = [];
  let emit: Emit | undefined;
  let finish!: () => void;
  let closed = 0;
  let released = 0;
  let runtimeSessionId = options.runtimeSessionId ?? room.claudeSessionId;
  const session = {
    kind: "claude-code",
    businessSessionId: room.id,
    get runtimeSessionId() {
      return runtimeSessionId;
    },
    listTools: () => [],
    async send(input: unknown, onEvent?: Emit) {
      sends.push(input);
      if (options.sendError) throw options.sendError;
      // The runtime launches its process through the Host launcher.
      started[0]!.claudeSpawn!("/opt/bin/claude", ["-p"], {});
      emit = onEvent;
      return { done: new Promise<void>((resolve) => (finish = resolve)) };
    },
    async interrupt() {
      emit?.({ type: "turn_complete", reason: "aborted_streaming" });
      finish();
    },
    async close() {
      closed++;
    },
  } as unknown as ExternalRuntimeSession;
  const ownership: ClaudeRoomProcess = {
    assertAvailable: options.assertAvailable ?? (() => {}),
    spawn: (options.spawn ?? (() => ({ pid: 4242 }) as ChildProcess)) as ClaudeRoomProcess["spawn"],
    confirm: options.confirm ?? (() => {}),
  };
  const root = mkdtempSync(join(tmpdir(), "claude-log-"));
  const logs = roomLogs(root);
  tempRoots.push(root);
  flushLogs.push(() => logs.journal(room.id).flush());
  const agent = new ClaudeSessionRoomAgent(
    room,
    async () => {
      if (options.acquireError) throw options.acquireError;
      return {
        options: {
          registry: new ToolRegistry({ builtinTools: [] }),
          presetRules: [],
          projectTrusted: false,
          visibility: { cwd: room.cwd, host: "desktop", hasGoal: false, isSubAgent: false },
          providerLaunch: { command: "/opt/bin/claude" },
        },
        assertCurrent() {},
        release() {
          released++;
        },
      };
    },
    ownership,
    {
      cancelRoom: (id) => cancelled.push(id),
      // No card is held by this in-memory fake; withdrawals have nothing to clear.
      respond: () => false,
    },
    (event) => agentEvents.push(event),
    options.useSessionFactory ? undefined : async (sessionOptions) => {
      started.push(sessionOptions);
      return session;
    },
    logs.journal(room.id),
  );
  agent.start();
  const emitted: RoomAgentEvent[] = [];
  const handoffs: (string | undefined)[] = [];
  let allowed = true;
  const context = (): RoomTurnContext => ({
    signal: new AbortController().signal,
    async authorize() {
      if (!allowed) throw new Error("revoked");
    },
    handoff: (thread) => {
      handoffs.push(thread);
    },
    confirmThread: (thread) => {
      if (options.refuseThread?.()) throw new RoomStateChangedError();
      bound.push(thread);
    },
    emit: (event) => emitted.push(event),
  });
  return {
    agent,
    room,
    started,
    sends,
    emitted,
    stream: () => logs.read(room.id),
    handoffs,
    agentEvents,
    bound,
    cancelled,
    context,
    revoke: () => (allowed = false),
    provider: (event: StreamEvent) => emit!(event),
    finish: () => finish(),
    setRuntimeSession: (id: string) => (runtimeSessionId = id),
    get closed() {
      return closed;
    },
    get released() {
      return released;
    },
  };
}

const input = { text: "hello", clientMessageId: "m1", attachments: [] };
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("Claude Code room on the unified external session", () => {
  test.each([
    ["default", "default"],
    ["acceptEdits", "acceptEdits"],
    ["bypassPermissions", "bypassPermissions"],
  ] as const)(
    "%s keeps Claude's own --permission-mode and offers no Host tools",
    async (mode, expected) => {
      const h = harness({ room: { permissionMode: mode, claudeSessionId: "sess-1" } });
      const pending = h.agent.submitTurn(input, h.context());
      await tick();
      const options = h.started[0]!;
      expect(options.kind).toBe("claude-code");
      expect(options.claudePermissionMode).toBe(expected);
      // Host tool permission never widens: no tools, untrusted, default.
      expect(options.permissionMode).toBe("default");
      expect(options.projectTrusted).toBe(false);
      expect(options.registry.listTools()).toEqual([]);
      expect(options.claudePermissionPromptAlways).toBe(true);
      expect(options.planMode).toBe(false);
      expect(options.developerInstructions).toBe(CC_COST_GUARD_PROMPT);
      expect(options.model).toBe("sonnet");
      expect(options.resumeRuntimeSessionId).toBe("sess-1");
      expect(options.providerLaunch).toEqual({ command: "/opt/bin/claude" });
      expect(typeof options.claudeSpawn).toBe("function");
      h.provider({ type: "stream_request_start", turnNumber: 1 });
      expect(await pending).toBe("accepted");
    },
  );

  test("accepted only once the provider starts a model request; output keeps its order", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    let delivery: string | undefined;
    const pending = h.agent.submitTurn(input, h.context()).then((d) => (delivery = d));
    await tick();
    expect(h.handoffs).toEqual(["sess-1"]);
    expect(h.sends).toHaveLength(1);
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    await tick();
    expect(delivery).toBeUndefined();
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    await pending;
    expect(delivery).toBe("accepted");
    expect(h.agent.isBusy()).toBe(true);
    const long = "日志行🙂\n".repeat(200);
    h.provider({ type: "text_delta", text: "working" });
    h.provider({
      type: "tool_use_start",
      toolCall: { id: "t1", toolName: "Bash", args: { command: "ls" } },
    } as StreamEvent);
    h.provider({
      type: "tool_result",
      result: { id: "t1", toolName: "Bash", result: long },
    } as StreamEvent);
    h.provider({ type: "turn_complete", reason: "completed" });
    h.finish();
    await tick();
    expect(h.emitted.map((e) => e.type)).toEqual(["turn_end"]);
    expect(
      h
        .stream()
        .slice(-4)
        .map((e) => e.type),
    ).toEqual(["text_delta", "tool_use_start", "tool_result", "turn_complete"]);
    expect(h.stream().find((e) => e.type === "tool_result")?.result.result).toBe(long);
    expect(h.agent.isBusy()).toBe(false);
    expect(h.agentEvents).toEqual([]);
  });

  test("a hidden or sensitive Claude result never reaches the room in full", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    await pending;
    h.provider({
      type: "tool_result",
      result: { id: "h", toolName: "Secret", result: "token", uiVisibility: "hidden" },
    } as StreamEvent);
    h.provider({
      type: "tool_result",
      result: { id: "s", toolName: "Read", result: "password=1", sensitive: true },
    } as StreamEvent);
    h.provider({ type: "turn_complete", reason: "completed" });
    h.finish();
    await tick();
    expect(h.emitted.map((e) => e.type)).toEqual(["turn_end"]);
    expect(JSON.stringify(h.stream())).not.toContain("password=1");
  });

  test("a completed result without a model request (a local command) is accepted", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "turn_complete", reason: "completed" });
    expect(await pending).toBe("accepted");
  });

  test("input that reached a process but never started is unknown, stops, and is not resent", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "error", error: "Claude Code exited without a terminal result" });
    h.provider({ type: "turn_complete", reason: "replay_incomplete" });
    h.finish();
    expect(await pending).toBe("unknown");
    await tick();
    expect(h.sends).toHaveLength(1);
    expect(h.agent.isRunning()).toBe(false);
    expect(h.agentEvents).toEqual([{ type: "exit", code: null, signal: null }]);
    expect(h.closed).toBe(1);
    expect(h.released).toBe(1);
  });

  test("a launch that never produced a process is rejected", async () => {
    const h = harness({
      room: { claudeSessionId: "sess-1" },
      spawn: () => ({ pid: undefined }) as ChildProcess,
    });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "error", error: "spawn ENOENT" });
    h.provider({ type: "turn_complete", reason: "model_error" });
    h.finish();
    expect(await pending).toBe("rejected");
  });

  test("a send that fails before any process exists is rejected", async () => {
    const h = harness({
      room: { claudeSessionId: "sess-1" },
      sendError: new Error("Claude Code could not include the attached image (too_large)."),
    });
    expect(await h.agent.submitTurn(input, h.context())).toBe("rejected");
    expect(h.sends).toHaveLength(1);
  });

  test("an ownership claim lost at launch is rejected with its reason, not retried", async () => {
    const h = harness({
      room: { claudeSessionId: "sess-1" },
      spawn: () => {
        throw new RoomWriterOccupiedError();
      },
    });
    expect(await h.agent.submitTurn(input, h.context())).toBe("rejected");
    expect(h.sends).toHaveLength(1);
    expect(h.agentEvents[0]).toEqual({
      type: "error",
      error: new RoomWriterOccupiedError().message,
    });
  });

  test("a known occupant refuses before the handoff: no receipt, no send", async () => {
    const h = harness({
      room: { claudeSessionId: "sess-1" },
      assertAvailable: () => {
        throw new RoomWriterOccupiedError("held by a background task");
      },
    });
    await expect(h.agent.submitTurn(input, h.context())).rejects.toThrow(
      "held by a background task",
    );
    expect(h.handoffs).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  test("a launch failure surfaces its reason and starts nothing else", async () => {
    const h = harness({
      acquireError: new Error(
        "无法启动 Claude Code：missing。请检查 Claude Code 后重新选择运行时。",
      ),
    });
    await expect(h.agent.submitTurn(input, h.context())).rejects.toThrow("无法启动 Claude Code");
    expect(h.started).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  test("a model of another runtime is refused before launch", async () => {
    const h = harness({ room: { modelKey: "codex/gpt-6-sol" } });
    await expect(h.agent.submitTurn(input, h.context())).rejects.toThrow("不属于 Claude Code");
    expect(h.started).toEqual([]);
  });

  test("stopping one turn keeps the room open for the next input of the same conversation", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    for (const clientMessageId of ["m1", "m2"]) {
      const pending = h.agent.submitTurn({ ...input, clientMessageId }, h.context());
      await tick();
      h.provider({ type: "stream_request_start", turnNumber: 1 });
      expect(await pending).toBe("accepted");
      await h.agent.interrupt();
      await tick();
      expect(h.agent.isBusy()).toBe(false);
      expect(h.agent.isRunning()).toBe(true);
    }
    expect(h.emitted.map((event) => event.type === "turn_end" && event.reason)).toEqual([
      "aborted_streaming",
      "aborted_streaming",
    ]);
    expect([h.started.length, h.sends.length, h.closed]).toEqual([1, 2, 0]);
  });

  test("a second input while a turn runs is refused without reaching the provider", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    const first = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    await first;
    expect(await h.agent.submitTurn({ ...input, clientMessageId: "m2" }, h.context())).toBe(
      "rejected",
    );
    expect(h.sends).toHaveLength(1);
  });

  test("a fresh confirmation claims the live child before the room is given the binding", async () => {
    const child = { pid: 42, exitCode: null, signalCode: null } as ChildProcess;
    const order: unknown[] = [];
    const h = harness({
      spawn: () => child,
      confirm: (owner, id) => order.push(["claim", owner, id]),
    });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.setRuntimeSession("native-first");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    expect(h.bound).toEqual([]);
    order.push("started");
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    expect(await pending).toBe("accepted");
    expect(order).toEqual([["claim", child, "native-first"], "started"]);
    // Given with the acceptance, while the process still owns the turn.
    expect(h.bound).toEqual(["native-first"]);
    expect(h.agent.isBusy()).toBe(true);
    h.provider({ type: "turn_complete", reason: "completed" });
    h.finish();
    await tick();
    expect(h.bound).toEqual(["native-first"]);
  });

  test("a new native identity already held by Desktop cannot become the room binding", async () => {
    const h = harness({
      confirm: () => {
        throw new RoomWriterOccupiedError();
      },
    });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.setRuntimeSession("desktop-held");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    h.provider({ type: "turn_complete", reason: "completed" });
    h.finish();
    expect(await pending).toBe("unknown");
    await tick();
    expect(h.bound).toEqual([]);
    expect(h.agent.isRunning()).toBe(false);
    expect(h.sends).toHaveLength(1);
  });

  test("a fresh room hands its confirmed session id to the room only with an accepted input", async () => {
    const h = harness();
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    expect(h.handoffs).toEqual([undefined]);
    h.setRuntimeSession("sess-new");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    expect(h.bound).toEqual([]);
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    expect(await pending).toBe("accepted");
    expect(h.bound).toEqual(["sess-new"]);
    h.provider({ type: "turn_complete", reason: "completed" });
    h.finish();
    await tick();
    expect(h.bound).toEqual(["sess-new"]);
    expect(h.agent.isRunning()).toBe(true);
  });

  test("stopping while the accepted first turn waits on background work keeps its binding", async () => {
    const h = harness();
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.setRuntimeSession("sess-new");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    expect(await pending).toBe("accepted");
    h.provider({ type: "text_delta", text: "reply" } as StreamEvent);
    h.provider({
      type: "runtime_background_tasks",
      tasks: [{ id: "bg", kind: "shell" }],
      hasMore: false,
      waiting: true,
    } as StreamEvent);
    expect(h.agent.isBusy()).toBe(true);
    expect(await h.agent.stopAndWait(1_000)).toBe(true);
    h.finish();
    await tick();
    expect(h.bound).toEqual(["sess-new"]);
    expect(h.agent.isRunning()).toBe(false);
  });

  test("an input never accepted gives the room no binding, even with a confirmed id", async () => {
    const h = harness();
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.setRuntimeSession("sess-new");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    // The process exits before starting a model request: the input is unknown.
    h.finish();
    expect(await pending).toBe("unknown");
    await tick();
    expect(h.bound).toEqual([]);
    expect(h.agent.isRunning()).toBe(false);
    expect(h.sends).toHaveLength(1);
  });

  test("a confirmation that arrives after the request started is still given to the room", async () => {
    const h = harness();
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    expect(await pending).toBe("accepted");
    expect(h.bound).toEqual([]);
    h.setRuntimeSession("sess-late");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    expect(h.bound).toEqual(["sess-late"]);
    h.provider({ type: "text_delta", text: "reply" } as StreamEvent);
    expect(h.bound).toEqual(["sess-late"]);
    expect(h.agent.isRunning()).toBe(true);
  });

  test("a binding the room refuses makes the input unknown and stops without resending", async () => {
    const h = harness({ refuseThread: () => true });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.setRuntimeSession("sess-new");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    expect(await pending).toBe("unknown");
    await tick();
    expect(h.bound).toEqual([]);
    expect(h.agent.isRunning()).toBe(false);
    expect(h.sends).toHaveLength(1);
  });

  test("a late confirmation the room refuses stops the room", async () => {
    let refuse = false;
    const h = harness({ refuseThread: () => refuse });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    expect(await pending).toBe("accepted");
    refuse = true;
    h.setRuntimeSession("sess-late");
    h.provider({ type: "session_started", sessionId: "room-a", promptTokens: 0 });
    await tick();
    expect(h.bound).toEqual([]);
    expect(h.agent.isRunning()).toBe(false);
  });

  test("a resumed room never re-binds its session", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    expect(await pending).toBe("accepted");
    h.provider({ type: "turn_complete", reason: "completed" });
    h.finish();
    await tick();
    expect(h.handoffs).toEqual(["sess-1"]);
    expect(h.bound).toEqual([]);
  });

  test("a resumed room whose provider reports another session stops instead of continuing", async () => {
    const h = harness({ room: { claudeSessionId: "sess-1" }, runtimeSessionId: "sess-other" });
    await expect(h.agent.submitTurn(input, h.context())).rejects.toThrow("未确认原房间会话");
    expect(h.sends).toEqual([]);
    await tick();
    expect(h.agent.isRunning()).toBe(false);
  });
});

describe("Claude Code room approvals", () => {
  async function running() {
    const h = harness({ room: { claudeSessionId: "sess-1" } });
    const pending = h.agent.submitTurn(input, h.context());
    await tick();
    h.provider({ type: "stream_request_start", turnNumber: 1 });
    await pending;
    const decide = h.started[0]!.hooks!.onClaudePermissionPrompt!;
    const card = () =>
      h.emitted.filter(
        (event): event is Extract<RoomAgentEvent, { type: "approval_request" }> =>
          event.type === "approval_request",
      );
    return { h, decide, card };
  }

  test("a native ask becomes the room's approval card and the user's answer returns", async () => {
    const { h, decide, card } = await running();
    const asked = decide({ toolName: "Bash", input: { command: "rm -rf build" } });
    await tick();
    expect(card()).toEqual([
      {
        type: "approval_request",
        requestId: card()[0]!.requestId,
        toolName: "Bash",
        input: { command: "rm -rf build" },
        description: "rm -rf build",
      },
    ]);
    h.agent.respondControl(card()[0]!.requestId, { behavior: "allow", updatedInput: { x: 1 } });
    // Only AskUserQuestion may replace its input.
    expect(await asked).toEqual({ approved: true });

    const denied = decide({ toolName: "Write", input: { file_path: "/x" } });
    await tick();
    h.agent.respondControl(card()[1]!.requestId, { behavior: "deny", message: "no" });
    expect(await denied).toEqual({ approved: false, reason: "no" });
  });

  test("an AskUserQuestion answer is passed back as the tool input", async () => {
    const { h, decide, card } = await running();
    const question = { questions: [{ question: "Pick", options: [{ label: "A" }] }] };
    const asked = decide({ toolName: "AskUserQuestion", input: question });
    await tick();
    const answered = { ...question, answers: { Pick: "A" } };
    h.agent.respondControl(card()[0]!.requestId, { behavior: "allow", updatedInput: answered });
    expect(await asked).toEqual({ approved: true, updatedInput: answered });
  });

  test("an allow after revocation is refused; late and repeated answers are ignored", async () => {
    const { h, decide, card } = await running();
    const asked = decide({ toolName: "Bash", input: { command: "ls" } });
    await tick();
    const id = card()[0]!.requestId;
    h.revoke();
    h.agent.respondControl(id, { behavior: "allow" });
    expect((await asked).approved).toBe(false);
    // A repeated or unknown answer has no effect.
    h.agent.respondControl(id, { behavior: "allow" });
    h.agent.respondControl("unknown", { behavior: "allow" });
    // A revoked turn does not raise new cards.
    expect((await decide({ toolName: "Bash", input: {} })).approved).toBe(false);
    expect(card()).toHaveLength(1);
  });

  test("stop and turn end deny every pending ask; no ask outside a turn", async () => {
    const { h, decide } = await running();
    const asked = decide({ toolName: "Bash", input: { command: "ls" } });
    await tick();
    h.provider({ type: "turn_complete", reason: "completed" });
    h.finish();
    expect((await asked).approved).toBe(false);
    await tick();
    expect((await decide({ toolName: "Bash", input: {} })).approved).toBe(false);

    const next = h.agent.submitTurn({ ...input, clientMessageId: "m2" }, h.context());
    await tick();
    h.provider({ type: "stream_request_start", turnNumber: 2 });
    await next;
    const again = decide({ toolName: "Bash", input: { command: "pwd" } });
    await tick();
    h.agent.stop();
    expect((await again).approved).toBe(false);
    expect(h.cancelled).toContain("room-a");
  });
});

test("Claude room passes the current configuration choice to its owned launcher", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cs-room-project-")));
  tempRoots.push(dir);
  const original = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    for (const [choice, remembered, enabled] of [
      [true, false, true], [false, true, false],
      [undefined, true, true], [undefined, false, false],
    ] as const) {
      writeFileSync(join(dir, ".claude.json"), JSON.stringify({
        projects: { [dir]: { hasTrustDialogAccepted: remembered } },
      }));
      setProjectTrustResolver(() => choice);
      let received: string | undefined;
      const h = harness({
        room: { cwd: dir },
        useSessionFactory: true,
        spawn(_command, args) {
          const at = args.indexOf("--setting-sources");
          received = at === -1 ? "all" : args[at + 1];
          throw new Error("fixture stops at launch");
        },
      });
      try {
        expect(await h.agent.submitTurn(input, h.context())).toBe("rejected");
        expect(received).toBe(enabled ? "all" : "user");
      } finally {
        await h.agent.stopAndWait(3000);
      }
    }
  } finally {
    if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = original;
    setProjectTrustResolver(null);
  }
});
