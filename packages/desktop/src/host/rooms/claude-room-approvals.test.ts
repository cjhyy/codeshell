import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ClaudePermissionPromptRequest,
  ExternalRuntimeSession,
  ExternalRuntimeSessionOptions,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import { ModelTraceStore } from "@cjhyy/code-shell-core/internal";
import {
  RoomManager,
  RoomWriterOccupiedError,
  roomInputReceipt,
  type RoomMessage,
} from "@cjhyy/code-shell-host/external-rooms";
import { RoomHistoryReader } from "@cjhyy/code-shell-host/external-rooms/history";
import { ApprovalBridge } from "../../main/cc-room/approval-bridge.js";
import { ClaudeSessionRoomAgent, type ClaudeRoomLaunch } from "./claude-session-agent.js";

// The real RoomManager (in a temporary directory), the real ApprovalBridge and
// the real Claude room agent, wired exactly as rooms/runtime.ts wires them. Only
// the provider session is synthetic: no CLI, process, port or bridge server.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Room receipts are prepared with real file I/O; wait on wall time, as the Host tests do. */
async function until(done: () => unknown): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await Bun.sleep(2);
}

type Prompt = (
  request: ClaudePermissionPromptRequest,
  signal?: AbortSignal,
) => Promise<{ approved: boolean; reason?: string; updatedInput?: Record<string, unknown> }>;

interface Provider {
  options: ExternalRuntimeSessionOptions;
  emit(event: StreamEvent): void;
  finish(): void;
  prompt: Prompt;
}

function rig(trace = false) {
  const root = mkdtempSync(join(tmpdir(), "claude-room-approvals-"));
  const storageDir = join(root, "traces");
  const callbacks: Array<(event: StreamEvent) => void> = [];
  const pushes: Array<{ roomId: string; requestId: string; toolName: string }> = [];
  const resolutions: Array<{ roomId: string; requestId: string; behavior: string }> = [];
  const hooks: {
    checkWriter?: () => void;
    onPush?: (roomId: string) => void;
    onMessage?: (roomId: string, message: RoomMessage) => void;
  } = {};
  const approvals = new ApprovalBridge({
    onPush: (roomId, request) => {
      pushes.push({ roomId, requestId: request.requestId, toolName: request.toolName });
      hooks.onPush?.(roomId);
    },
    onResolve: (roomId, requestId, decision) =>
      resolutions.push({ roomId, requestId, behavior: decision.behavior }),
  });
  const providers = new Map<string, Provider>();
  /** Rooms whose current input reached the provider; cleared when its turn ends. */
  const sending = new Set<string>();
  const launch: ClaudeRoomLaunch = async () => ({
    options: {} as Awaited<ReturnType<ClaudeRoomLaunch>>["options"],
    assertCurrent() {},
    release() {},
  });
  const manager: RoomManager = new RoomManager({
    rootDir: join(root, "rooms"),
    modelTracing: trace ? { storageDir } : undefined,
    createAgent: (room, onEvent) =>
      new ClaudeSessionRoomAgent(
        room,
        launch,
        {
          assertAvailable() {
            hooks.checkWriter?.();
          },
          spawn: (() => ({ pid: 4242 }) as ChildProcess) as never,
          confirm() {},
        },
        approvals,
        onEvent,
        async (options) => {
          let emit: ((event: StreamEvent) => void) | undefined;
          let finish = () => {};
          const provider: Provider = {
            options,
            emit: (event) => emit?.(event),
            finish: () => finish(),
            prompt: (request, signal) =>
              options.hooks!.onClaudePermissionPrompt!(request, signal) as ReturnType<Prompt>,
          };
          providers.set(room.id, provider);
          return {
            kind: "claude-code",
            businessSessionId: room.id,
            get runtimeSessionId() {
              return room.claudeSessionId ?? (emit ? "sess-" + room.id : undefined);
            },
            listTools: () => [],
            async send(_input: unknown, onEvent?: (event: StreamEvent) => void) {
              options.claudeSpawn!("/synthetic/claude", ["-p"], {});
              emit = onEvent;
              callbacks.push(onEvent!);
              emit?.({ type: "session_started", sessionId: room.id, promptTokens: 0 });
              sending.add(room.id);
              return { done: new Promise<void>((resolve) => (finish = resolve)) };
            },
            async interrupt() {
              finish();
            },
            async close() {},
          } as unknown as ExternalRuntimeSession;
        },
      ),
    onMessage: (roomId, message) => hooks.onMessage?.(roomId, message),
    // Identical to rooms/runtime.ts.
    onApprovalRequest: (roomId, event) => {
      const { toolName, displayName, input, description, askUser } = event;
      void approvals
        .request(roomId, event.requestId, { toolName, displayName, input, description, askUser })
        .then((decision) => manager.respondApproval(roomId, event.requestId, decision));
    },
  });
  cleanups.push(
    () => rmSync(root, { recursive: true, force: true }),
    () => manager.closeAll(),
  );
  let revoked = false;
  let gate: Promise<void> | undefined;
  const authority = {
    authorize: async () => {
      await gate;
      if (revoked) throw new Error("revoked");
    },
  };
  /** Start one accepted turn in a new (or given) room. */
  async function turn(roomId?: string) {
    const id = roomId ?? manager.createRoom({ kind: "claude-code", cwd: root }).id;
    let settled = false;
    const sent = manager.sendTurn(id, "go", [], undefined, authority);
    void sent.finally(() => (settled = true)).catch(() => {});
    await until(() => sending.has(id) || settled);
    const provider = providers.get(id)!;
    provider.emit({ type: "stream_request_start", turnNumber: 1 } as StreamEvent);
    expect(await sent).toBe(true);
    return { id, provider };
  }
  async function endTurn(provider: Provider) {
    provider.emit({ type: "turn_complete", reason: "completed" } as StreamEvent);
    sending.delete(provider.options.businessSessionId);
    provider.finish();
    await tick();
    await tick();
  }
  const cards = (roomId: string) => approvals.pendingRequests(roomId).map((r) => r.requestId);
  async function connected(id: string) {
    await until(() => sending.has(id));
    return providers.get(id)!;
  }
  return {
    connected,
    root,
    storageDir,
    callbacks,
    manager,
    approvals,
    pushes,
    resolutions,
    hooks,
    turn,
    endTurn,
    cards,
    revoke: () => (revoked = true),
    holdAuthorize() {
      let open!: () => void;
      gate = new Promise((resolve) => (open = resolve));
      return () => {
        gate = undefined;
        open();
      };
    },
  };
}

const bash = { toolName: "Bash", input: { command: "rm -rf build" } };
const ask = {
  toolName: "AskUserQuestion",
  input: { questions: [{ question: "Pick one", options: [{ label: "A" }, { label: "B" }] }] },
};

describe("Claude room approval cards end with their ask", () => {
  for (const request of [bash, ask]) {
    test(`${request.toolName}: a provider cancel after the card is shown clears it once, everywhere`, async () => {
      const h = rig();
      const { id, provider } = await h.turn();
      const cancel = new AbortController();
      const asked = provider.prompt(request, cancel.signal);
      await tick();
      expect(h.pushes.map((p) => p.toolName)).toEqual([request.toolName]);
      const requestId = h.pushes[0]!.requestId;
      expect(h.cards(id)).toEqual([requestId]);

      cancel.abort();
      expect(await asked).toEqual({ approved: false, reason: "已取消。" });
      await tick();
      // One terminal to every view, nothing to replay, nothing left to answer.
      expect(h.resolutions).toEqual([{ roomId: id, requestId, behavior: "deny" }]);
      expect(h.cards(id)).toEqual([]);
      expect(h.manager.respondApproval(id, requestId, { behavior: "allow", answer: "A" })).toBe(
        false,
      );
      // A late click is ignored and never re-resolves the card.
      expect(h.approvals.respond(id, requestId, { behavior: "allow" })).toBe(false);
      expect(h.resolutions).toHaveLength(1);
      // The turn is still running; once it ends the room is idle (no stale ask).
      await h.endTurn(provider);
      expect(h.manager.isExecutionBusy(id)).toBe(false);
    });

    test(`${request.toolName}: a natural turn end withdraws only that turn's card`, async () => {
      const h = rig();
      const { id, provider } = await h.turn();
      const other = h.manager.createRoom({ kind: "claude-code", cwd: h.root }).id;
      const asked = provider.prompt(request);
      await tick();
      const requestId = h.pushes[0]!.requestId;
      // Same request id in another room, and a Host card in this room.
      const foreign = h.approvals.request(other, requestId, { toolName: "Bash", input: {} });
      const hostCard = h.approvals.request(id, "mode-change", {
        toolName: "RoomPermissionMode",
        input: {},
        purpose: "room-permission-mode",
      });

      await h.endTurn(provider);
      expect(await asked).toEqual({ approved: false, reason: "房间已停止或本轮已结束。" });
      expect(h.resolutions).toEqual([{ roomId: id, requestId, behavior: "deny" }]);
      expect(h.cards(id)).toEqual(["mode-change"]);
      expect(h.cards(other)).toEqual([requestId]);
      h.approvals.respond(other, requestId, { behavior: "allow" });
      h.approvals.respond(id, "mode-change", { behavior: "allow" });
      expect((await foreign).behavior).toBe("allow");
      expect((await hostCard).behavior).toBe("allow");
    });
  }

  test("a cancel while authorizing raises no card at all", async () => {
    const h = rig();
    const { id, provider } = await h.turn();
    const open = h.holdAuthorize();
    const cancel = new AbortController();
    const asked = provider.prompt(bash, cancel.signal);
    await tick();
    cancel.abort();
    open();
    await tick();
    await tick();
    expect(h.pushes).toEqual([]);
    expect((await asked).approved).toBe(false);
    expect(h.cards(id)).toEqual([]);
    await h.endTurn(provider);
    expect(h.manager.isExecutionBusy(id)).toBe(false);
  });

  test("a cancel during registration, before or after the bridge holds it, leaves no card", async () => {
    for (const phase of ["history-row", "push"] as const) {
      const h = rig();
      const { id, provider } = await h.turn();
      const cancel = new AbortController();
      if (phase === "push") h.hooks.onPush = () => cancel.abort();
      else
        h.hooks.onMessage = (_room, message) => {
          if (message.type === "approval") cancel.abort();
        };
      const asked = provider.prompt(bash, cancel.signal);
      await tick();
      await tick();
      expect(h.cards(id)).toEqual([]);
      expect((await asked).approved).toBe(false);
      expect(h.pushes).toHaveLength(1);
      expect(h.resolutions).toEqual([
        { roomId: id, requestId: h.pushes[0]!.requestId, behavior: "deny" },
      ]);
      expect(h.cards(id)).toEqual([]);
      await h.endTurn(provider);
      expect(h.manager.isExecutionBusy(id)).toBe(false);
    }
  });

  test("withdrawing one ask keeps a concurrent card answerable", async () => {
    const h = rig();
    const { id, provider } = await h.turn();
    const cancel = new AbortController();
    const first = provider.prompt(bash, cancel.signal);
    const second = provider.prompt(ask);
    await tick();
    const [one, two] = h.pushes.map((p) => p.requestId);
    cancel.abort();
    expect((await first).approved).toBe(false);
    expect(h.cards(id)).toEqual([two!]);
    // The user's AskUserQuestion answer still reaches the provider as input.
    h.approvals.respond(id, two!, { behavior: "allow", answer: "B" });
    const answered = await second;
    expect(answered.approved).toBe(true);
    expect(answered.updatedInput).toMatchObject({ answers: { "Pick one": "B" } });
    expect(h.resolutions.map((r) => [r.requestId, r.behavior])).toEqual([
      [one, "deny"],
      [two, "allow"],
    ]);
  });

  test("an answer already given is not rewritten, and revocation still refuses it", async () => {
    const h = rig();
    const { id, provider } = await h.turn();
    const asked = provider.prompt(bash);
    await tick();
    const requestId = h.pushes[0]!.requestId;
    h.revoke();
    h.approvals.respond(id, requestId, { behavior: "allow" });
    await h.endTurn(provider);
    // Allowed by the user, refused because the room's authority changed.
    expect((await asked).approved).toBe(false);
    expect(h.resolutions).toEqual([{ roomId: id, requestId, behavior: "allow" }]);
    expect(h.cards(id)).toEqual([]);
  });

  test("stop and provider disconnect deny every ask and clear the replay", async () => {
    for (const end of ["close", "disconnect"] as const) {
      const h = rig();
      const { id, provider } = await h.turn();
      const asked = [provider.prompt(bash), provider.prompt(ask)];
      await tick();
      expect(h.cards(id)).toHaveLength(2);
      if (end === "close") h.manager.close(id);
      else provider.options.onProviderDisconnect!();
      for (const result of await Promise.all(asked)) expect(result.approved).toBe(false);
      await tick();
      expect(h.cards(id)).toEqual([]);
      // Each shown card got exactly one terminal.
      expect(h.resolutions.map((r) => r.behavior)).toEqual(["deny", "deny"]);
      expect(new Set(h.resolutions.map((r) => r.requestId)).size).toBe(2);
    }
  });

  test("a later turn's card survives anything left over from the previous turn", async () => {
    const h = rig();
    const { id, provider } = await h.turn();
    const stale = new AbortController();
    const old = provider.prompt(bash, stale.signal);
    await tick();
    await h.endTurn(provider);
    expect((await old).approved).toBe(false);

    const next = await h.turn(id);
    const current = next.provider.prompt(ask);
    await tick();
    const requestId = h.pushes[1]!.requestId;
    stale.abort();
    await tick();
    expect(h.cards(id)).toEqual([requestId]);
    h.approvals.respond(id, requestId, { behavior: "allow", answer: "A" });
    expect((await current).approved).toBe(true);
  });

  test("an ask before the room accepted the input is refused without a card", async () => {
    const h = rig();
    const id = h.manager.createRoom({ kind: "claude-code", cwd: h.root }).id;
    const sent = h.manager.sendTurn(id, "go");
    const provider = await h.connected(id);
    expect(await provider.prompt(bash)).toEqual({
      approved: false,
      reason: "房间输入权限已变更，已拒绝。",
    });
    expect(h.pushes).toEqual([]);
    provider.emit({ type: "stream_request_start", turnNumber: 1 } as StreamEvent);
    expect(await sent).toBe(true);
    await h.endTurn(provider);
    expect(h.manager.isExecutionBusy(id)).toBe(false);
  });
});

describe("Claude room waiting for its own background work", () => {
  const shells = (waiting: boolean, tasks = [{ id: "bash-1", kind: "shell" }]) =>
    ({ type: "runtime_background_tasks", tasks, hasMore: false, waiting }) as StreamEvent;
  const rows = (h: ReturnType<typeof rig>, id: string) =>
    h.manager
      .getMessages(id)
      .filter((row) => row.type !== "room_created")
      .map((row) => [row.type, row.text ?? row.reason]);

  test("after its reply the room shows the reply and one accurate waiting notice, and stays busy", async () => {
    const h = rig(true);
    const store = new ModelTraceStore({ storageDir: h.storageDir });
    store.setConfig({ captureContent: true });
    const { id, provider } = await h.turn();
    const live: RoomMessage[] = [];
    h.hooks.onMessage = (_, row) => live.push(row);
    provider.emit({ type: "text_delta", text: "Started the dev server." } as StreamEvent);
    // The CLI keeps its process for the background shell; its result is held.
    provider.emit(shells(false));
    provider.emit({ ...shells(true), agentId: "nested" } as StreamEvent);
    expect(live).toEqual([]);
    provider.emit(shells(true));
    provider.emit(shells(true));
    await tick();
    const shown = rows(h, id);
    expect(shown[1]).toEqual(["text", "Started the dev server."]);
    expect(shown[2]![0]).toBe("status");
    expect(String(shown[2]![1])).toContain("1 个后台 shell");
    expect(String(shown[2]![1])).toContain("停止房间");
    expect(shown).toHaveLength(3);
    const notice =
      "本轮回复已显示。Claude Code 仍在等待 1 个后台 shell 结束，之后可能继续本轮。" +
      "网页和手机端的新消息会排队，本轮结束后再发送。桌面端请稍后再发。" +
      "停止房间会结束当前 Claude Code 进程并暂停队列。";
    expect(live).toEqual([
      {
        seq: 3,
        ts: expect.any(Number),
        from: "agent",
        type: "text",
        text: "Started the dev server.",
      },
      { seq: 4, ts: expect.any(Number), from: "system", type: "status", text: notice },
    ]);
    const cold = new RoomHistoryReader(join(h.root, "rooms"));
    expect(cold.getMessages(id, 2)).toEqual(live);
    const first = cold.getHistoryPage(id, { sinceSeq: 2, limit: 1 });
    expect(first.messages).toEqual([live[0]]);
    expect(store.list().items[0]!.status).toBe("running");
    // Never reported idle early: a new input is not handed over, nothing is faked.
    expect(h.manager.isExecutionBusy(id)).toBe(true);
    expect(await h.manager.sendTurn(id, "next")).toBe(false);
    expect(h.callbacks).toHaveLength(1);
    expect(rows(h, id).some(([type]) => type === "turn_end")).toBe(false);

    // The shell ended and the CLI continued the same turn, then finished.
    provider.emit(shells(false, []));
    provider.emit({ type: "text_delta", text: "The server exited." } as StreamEvent);
    await h.endTurn(provider);
    expect(rows(h, id).slice(3)).toEqual([
      ["text", "The server exited."],
      ["turn_end", "completed"],
    ]);
    expect(h.manager.isExecutionBusy(id)).toBe(false);
    const last = cold.getHistoryPage(id, { cursor: first.nextCursor });
    expect(last.messages).toEqual([live[1]]);
    expect(last.throughSeq).toBe(4);
    expect(store.get(store.list().items[0]!.id)).toMatchObject({
      status: "completed",
      output: { text: "Started the dev server.The server exited." },
    });
  });

  test("a wait leaves a pending question intact and identical error text still fails the trace", async () => {
    const h = rig(true);
    const store = new ModelTraceStore({ storageDir: h.storageDir });
    const { id, provider } = await h.turn();
    const asked = provider.prompt(ask);
    await tick();
    const requestId = h.pushes[0]!.requestId;
    provider.emit(shells(true));
    expect(h.cards(id)).toEqual([requestId]);
    expect(h.resolutions).toEqual([]);
    expect(h.approvals.respond(id, requestId, { behavior: "allow", answer: "B" })).toBe(true);
    expect((await asked).updatedInput).toMatchObject({ answers: { "Pick one": "B" } });
    const text = h.manager.getMessages(id).at(-1)!.text!;
    expect(text).toContain("后台 shell");
    expect(store.list().items[0]!.status).toBe("running");
    provider.emit({ type: "error", error: text } as StreamEvent);
    expect(rows(h, id).at(-1)).toEqual(["error", text]);
    expect(store.list().items[0]!.status).toBe("failed");
    provider.emit({ type: "turn_complete", reason: "model_error" });
    provider.finish();
    await tick();
    expect(rows(h, id).at(-1)).toEqual(["turn_end", "model_error"]);
    expect(h.manager.isExecutionBusy(id)).toBe(false);
  });

  test("a cancelled wait stays busy until done and keeps its actual terminal", async () => {
    const h = rig(true);
    const store = new ModelTraceStore({ storageDir: h.storageDir });
    const { id, provider } = await h.turn();
    provider.emit(shells(true));
    provider.emit({ type: "turn_complete", reason: "aborted_streaming" });
    provider.emit(shells(false));
    provider.emit(shells(true));
    expect(h.manager.isExecutionBusy(id)).toBe(true);
    expect(rows(h, id).map(([type]) => type)).toEqual(["text", "status"]);
    provider.finish();
    await tick();
    expect(rows(h, id).at(-1)).toEqual(["turn_end", "aborted_streaming"]);
    expect(store.list().items[0]!.status).toBe("cancelled");
    expect(h.manager.isExecutionBusy(id)).toBe(false);
  });

  test("late waits after a terminal, during another turn and after stop are ignored", async () => {
    const h = rig();
    const { id, provider } = await h.turn();
    const old = h.callbacks[0]!;
    provider.emit({ type: "turn_complete", reason: "completed" } as StreamEvent);
    old(shells(true));
    await h.endTurn(provider);
    const next = await h.turn(id);
    old(shells(true));
    expect(rows(h, id)).toEqual([
      ["text", "go"],
      ["turn_end", "completed"],
      ["text", "go"],
    ]);
    next.provider.emit(shells(true));
    h.manager.close(id);
    next.provider.emit(shells(false));
    next.provider.emit(shells(true));
    await until(() => !h.manager.isOpen(id));
    expect(rows(h, id).filter(([type]) => type === "status")).toHaveLength(1);
  });

  test("a subagent wait is described as such; a second wait in the same turn is noticed again", async () => {
    const h = rig();
    const { id, provider } = await h.turn();
    provider.emit(
      shells(true, [
        { id: "a", kind: "subagent" },
        { id: "b", kind: "shell" },
      ]),
    );
    provider.emit(shells(false));
    provider.emit(shells(true));
    await tick();
    const notices = rows(h, id).filter(([type]) => type === "status");
    expect(notices).toHaveLength(2);
    expect(String(notices[0]![1])).toContain("1 个后台 shell、1 个后台子代理");
    expect(String(notices[0]![1])).not.toContain("回复已显示");
    await h.endTurn(provider);
    expect(h.manager.isExecutionBusy(id)).toBe(false);
  });

  test("stopping the room ends the waiting turn's process", async () => {
    const h = rig();
    const { id, provider } = await h.turn();
    provider.emit(shells(true));
    await tick();
    h.manager.close(id);
    await until(() => !h.manager.isOpen(id));
    expect(h.manager.isOpen(id)).toBe(false);
    expect(h.manager.isExecutionBusy(id)).toBe(false);
  });
});

test("an occupied Claude resume leaves history and receipts untouched until an explicit resend", async () => {
  const h = rig();
  const { id } = h.manager.createRoom({
    kind: "claude-code",
    cwd: h.root,
    claudeSessionId: "native",
  });
  await h.manager.prepareInputReceipts(id);
  const before = h.manager.getMessages(id);
  const receipt = roomInputReceipt({ text: "go" }, "client-message", "phone");
  h.hooks.checkWriter = () => {
    throw new RoomWriterOccupiedError("Desktop is writing");
  };
  await expect(h.manager.sendTurn(id, "go", [], receipt)).rejects.toThrow("Desktop is writing");
  await tick();
  expect(h.callbacks).toEqual([]);
  expect(h.manager.getMessages(id)).toEqual(before);
  expect(h.manager.hasAcceptedInput(id, receipt)).toBe(false);
  h.hooks.checkWriter = undefined;
  const retry = h.manager.sendTurn(id, "go", [], receipt);
  const provider = await h.connected(id);
  provider.emit({ type: "stream_request_start", turnNumber: 1 });
  expect(await retry).toBe(true);
  expect(h.manager.hasAcceptedInput(id, receipt)).toBe(true);
  expect(await h.manager.sendTurn(id, "go", [], receipt)).toBe(true);
  expect(h.callbacks).toHaveLength(1);
  await h.endTurn(provider);
});

test("an immediate first result commits the accepted input before binding, and a busy warm retry does not append an exit", async () => {
  const h = rig();
  const { id } = h.manager.createRoom({ kind: "claude-code", cwd: h.root });
  const first = h.manager.sendTurn(id, "first");
  const provider = await h.connected(id);
  provider.emit({ type: "stream_request_start", turnNumber: 1 });
  provider.emit({ type: "turn_complete", reason: "completed" });
  provider.finish();
  expect(await first).toBe(true);
  await tick();
  expect(h.manager.getRoom(id)?.claudeSessionId).toBe("sess-" + id);
  const before = h.manager.getMessages(id);
  expect(before.filter((row) => row.from === "user").map((row) => row.text)).toEqual(["first"]);
  h.hooks.checkWriter = () => {
    throw new RoomWriterOccupiedError("Desktop is writing");
  };
  await expect(h.manager.sendTurn(id, "again")).rejects.toThrow("Desktop is writing");
  await tick();
  expect(h.manager.getMessages(id)).toEqual(before);
  expect(h.callbacks).toHaveLength(1);
});

describe("a Claude room closed while its accepted turn waits on background work", () => {
  /** Reply, then the CLI keeps its process for background work (Astra #06). */
  async function waitingTurn(h: ReturnType<typeof rig>, roomId?: string) {
    const { id, provider } = await h.turn(roomId);
    provider.emit({ type: "text_delta", text: "reply" } as StreamEvent);
    provider.emit({
      type: "runtime_background_tasks",
      tasks: [{ id: "bg", kind: "shell" }],
      hasMore: false,
      waiting: true,
    } as StreamEvent);
    await tick();
    expect(h.manager.isExecutionBusy(id)).toBe(true);
    expect(h.manager.getMessages(id).some((row) => row.text === "reply")).toBe(true);
    return { id, provider };
  }
  /** Reopen with a new input and report the native session it resumes. */
  async function reopen(h: ReturnType<typeof rig>, id: string) {
    await until(() => !h.manager.isOpen(id));
    expect(h.manager.isOpen(id)).toBe(false);
    const sends = h.callbacks.length;
    const next = h.manager.sendTurn(id, "continue");
    await until(() => h.callbacks.length > sends);
    expect(h.callbacks).toHaveLength(sends + 1);
    const provider = await h.connected(id);
    provider.emit({ type: "stream_request_start", turnNumber: 1 } as StreamEvent);
    expect(await next).toBe(true);
    await h.endTurn(provider);
    return provider.options.resumeRuntimeSessionId;
  }

  for (const stop of [true, false]) {
    test(`a new room resumes its confirmed native session (${stop ? "closed while waiting" : "after a normal end"})`, async () => {
      const h = rig();
      const { id, provider } = await waitingTurn(h);
      // Saved with the accepted input, while the process is still alive.
      expect(h.manager.getRoom(id)?.claudeSessionId).toBe("sess-" + id);
      if (!stop) await h.endTurn(provider);
      h.manager.close(id);
      expect(await reopen(h, id)).toBe("sess-" + id);
      const rows = h.manager.getMessages(id);
      expect(rows.filter((row) => row.from === "user").map((row) => row.text)).toEqual([
        "go",
        "continue",
      ]);
      expect(rows.some((row) => row.text === "reply")).toBe(true);
    });
  }

  test("an already bound room closed while waiting keeps and resumes its own session", async () => {
    const h = rig();
    const { id } = h.manager.createRoom({ kind: "claude-code", cwd: h.root });
    h.manager.setRoomSessionId(id, "sess-old");
    const { provider } = await waitingTurn(h, id);
    expect(provider.options.resumeRuntimeSessionId).toBe("sess-old");
    h.manager.close(id);
    expect(h.manager.getRoom(id)?.claudeSessionId).toBe("sess-old");
    expect(await reopen(h, id)).toBe("sess-old");
  });

  test("a new room closed before the provider accepted its input binds nothing and resends nothing", async () => {
    const h = rig();
    const { id } = h.manager.createRoom({ kind: "claude-code", cwd: h.root });
    const first = h.manager.sendTurn(id, "go");
    void first.catch(() => {});
    await h.connected(id);
    // The provider confirmed its id (session_started) but never started a request.
    h.manager.close(id);
    await expect(first).rejects.toMatchObject({ code: "ROOM_INPUT_ACCEPTED" });
    await until(() => !h.manager.isOpen(id));
    expect(h.manager.getRoom(id)?.claudeSessionId).toBeUndefined();
    expect(h.manager.getMessages(id).some((row) => row.from === "user")).toBe(false);
    expect(h.callbacks).toHaveLength(1);
  });
});
