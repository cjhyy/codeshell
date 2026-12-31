/**
 * A CLI room's provider stream is written to the room Session's journal before
 * the room driver lowers it, and that journal folds to the same typed items a
 * native or external-runtime Session has. The three room capabilities that
 * must survive the move: each file's diff, the complete tool result, and a
 * sensitive result that stays hidden.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, sessionsRoot, type StreamEvent } from "@cjhyy/code-shell-core";
import { lockSync, readOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "@cjhyy/code-shell-core/session-v2";
import {
  CodexEventTranslator,
  type ExternalRuntimeSession,
} from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type {
  RoomAgentEvent,
  RoomMeta,
  RoomTurnContext,
} from "@cjhyy/code-shell-host/external-rooms";
import { CodexSessionRoomAgent } from "./codex-session-agent.js";
import { SessionLiveDecisions } from "@cjhyy/code-shell-host/session-v2";
import { roomApprovalBridge } from "./room-approvals.js";
import { RoomSessionJournal } from "./room-journal.js";

const THREAD = "thread-room";
const TURN = "turn-room";
const LONG = "line of fixture output\n".repeat(900);
const DIFF = "@@ -1 +1 @@\n-old\n+new\n";
const ADDED = "first\nsecond\n";
const SECRET = "fixture-secret-value";
const created: string[] = [];

afterEach(() => {
  for (const id of created.splice(0))
    rmSync(join(sessionsRoot(), id), { recursive: true, force: true });
});

function roomSession(): { room: RoomMeta; sessionId: string } {
  const id = `journal-${Date.now()}-${Math.floor(Math.random() * 1e8)}`;
  const sessionId = "room-" + id;
  const root = sessionsRoot();
  new SessionManager(root).create(root, "/synthetic/project", "fixture", sessionId);
  created.push(sessionId);
  return {
    sessionId,
    room: {
      id,
      name: "R",
      cwd: "/synthetic/project",
      kind: "codex",
      permissionMode: "default",
      createdAt: 1,
      lastActiveAt: 1,
    },
  };
}

/** What the Codex app-server sends for one turn, through the real translator. */
function providerTurn(onEvent: (event: StreamEvent) => void): void {
  const translator = new CodexEventTranslator({ sessionId: "provider", threadId: THREAD });
  const emit = (method: string, fields: Record<string, unknown> = {}) => {
    for (const event of translator.translate({
      method,
      params: { threadId: THREAD, turnId: TURN, ...fields },
    }))
      onEvent(event);
  };
  emit("turn/started", { turn: { id: TURN } });
  const changes = [
    { path: "src/a.ts", kind: { type: "update" }, diff: DIFF },
    { path: "src/new.ts", kind: { type: "add" }, diff: ADDED },
  ];
  emit("item/started", {
    item: { id: "patch", type: "fileChange", status: "inProgress", changes },
  });
  emit("item/completed", {
    item: { id: "patch", type: "fileChange", status: "completed", changes },
  });
  const command = { id: "cmd", type: "commandExecution", command: "fixture --list", cwd: "/w" };
  emit("item/started", { item: { ...command, status: "inProgress" } });
  emit("item/completed", {
    item: { ...command, status: "completed", aggregatedOutput: LONG, exitCode: 0 },
  });
  // A Host tool whose body must not be shown or stored.
  onEvent({ type: "tool_use_start", toolCall: { id: "secret", toolName: "Lookup", args: {} } });
  onEvent({
    type: "tool_result",
    result: { id: "secret", toolName: "Lookup", result: SECRET, sensitive: true },
  });
  emit("item/agentMessage/delta", { itemId: "reply", delta: "Done " });
  emit("item/agentMessage/delta", { itemId: "reply", delta: "here." });
  emit("item/completed", { item: { id: "reply", type: "agentMessage", text: "Done here." } });
  emit("turn/completed", { turn: { id: TURN, status: "completed" } });
}

async function runRoomTurn(room: RoomMeta, journal: RoomSessionJournal, handoff = () => {}) {
  const roomEvents: RoomAgentEvent[] = [];
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  const agent = new CodexSessionRoomAgent(
    room,
    async () => ({
      options: {} as never,
      assertCurrent() {},
      release() {},
    }),
    { request: async () => ({ behavior: "deny", message: "" }), cancelRoom: () => {} } as never,
    () => {},
    undefined,
    async () =>
      ({
        runtimeSessionId: THREAD,
        async send(_input: unknown, onEvent: (event: StreamEvent) => void) {
          providerTurn(onEvent);
          return { accepted: true, done: Promise.resolve() };
        },
        interrupt: async () => {},
        close: async () => {},
      }) as unknown as ExternalRuntimeSession,
    journal,
  );
  agent.start();
  const context: RoomTurnContext = {
    signal: new AbortController().signal,
    authorize: async () => {},
    handoff,
    confirmThread: () => {},
    emit: (event) => {
      roomEvents.push(event);
      if (event.type === "turn_end") finished();
    },
  };
  const delivery = await agent.submitTurn(
    { text: "change the files", clientMessageId: "client-1", attachments: [] },
    context,
  );
  await done;
  return { delivery, roomEvents };
}

function foldJournal(sessionId: string) {
  const page = readOutputJournal(sessionsRoot(), sessionId);
  expect(page.status).toBe("ok");
  const events = page.frames.flatMap((frame) => (frame.event ? [frame.event] : []));
  const state = createFoldState(sessionId);
  const snapshot = createFoldSnapshot();
  events.forEach((event, index) =>
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: index + 1 })),
  );
  return { events, snapshot };
}

describe("a CLI room's stream lands in its Session journal", () => {
  function interruptedJournal() {
    const { sessionId, room } = roomSession();
    const root = sessionsRoot();
    const published: StreamEvent[] = [];
    const failures: unknown[] = [];
    const journal = new RoomSessionJournal({
      root,
      sessionId,
      publish: (event) => published.push(event),
      failed: (error) => failures.push(error),
    });
    const first = journal.turn({ text: "one" });
    first.observe({ type: "text_delta", text: "never committed" });
    const lock = () => lockSync(join(root, sessionId, "state.json"), { realpath: false });
    const release = lock();
    try {
      first.finish("completed");
    } finally {
      release();
    }
    expect(failures).toHaveLength(1);
    published.length = 0;
    return { room, sessionId, journal, published, failures, lock };
  }

  test("a room resumes durable output and live approvals after one failed append", () => {
    const { journal, sessionId, published, failures } = interruptedJournal();
    for (const text of ["two", "three"]) {
      const turn = journal.turn({ text });
      expect(journal.requestApproval("check-" + text, "Read", "inspect")).toBe(turn.runId);
      turn.observe({ type: "text_delta", text: "answer " + text });
      turn.finish("completed");
    }
    expect(failures).toHaveLength(1);
    for (const events of [published, foldJournal(sessionId).events]) {
      expect(events.filter((e) => e.type === "turn_complete").map((e) => e.text)).toEqual([
        "answer two",
        "answer three",
      ]);
      expect(events.some((e) => e.type === "text_delta" && e.text === "never committed")).toBe(
        false,
      );
    }
  });

  test("a room whose journal still cannot open refuses the input before handoff", async () => {
    const { room, journal, failures, lock, published } = interruptedJournal();
    let handedOff = false;
    const release = lock();
    try {
      await expect(
        runRoomTurn(room, journal, () => {
          handedOff = true;
        }),
      ).rejects.toThrow("日志");
    } finally {
      release();
    }
    expect(handedOff).toBe(false);
    expect(failures).toHaveLength(2);
    expect(published).toEqual([]);
    expect((await runRoomTurn(room, journal)).delivery).toBe("accepted");
    expect(published.at(-1)?.type).toBe("turn_complete");
  });

  test("a live CLI approval belongs to its run and leaves no raw form in history", async () => {
    const { room, sessionId } = roomSession();
    const journal = new RoomSessionJournal({ root: sessionsRoot(), sessionId, publish() {} });
    const decisions = new SessionLiveDecisions({ publish: () => true });
    const { approvals, pendingApproval } = roomApprovalBridge({
      emit() {},
      decisions,
      journal: () => journal,
    });
    const turn = journal.turn({ text: "run" });
    const form = { toolName: "Run", input: { command: SECRET } };
    const answer = approvals.request(room.id, "allow", form);
    expect(decisions.snapshot(sessionId).waiters).toMatchObject([
      { requestId: "allow", runId: turn.runId, recorded: true },
    ]);
    expect(pendingApproval(room.id, "other", "allow")).toBeFalsy();
    expect(pendingApproval(room.id, turn.runId, "allow")).toBe(true);
    const [waiting] = listTurns(foldJournal(sessionId).snapshot);
    expect(waiting?.turnId).toBe(turn.runId);
    expect(waiting?.items).toContainEqual(
      expect.objectContaining({ type: "approval", status: "waiting", requestId: "allow" }),
    );
    expect(approvals.respond(room.id, "allow", { behavior: "allow" }, "desktop")).toBe(true);
    expect(await answer).toEqual({ behavior: "allow" });
    expect(pendingApproval(room.id, turn.runId, "allow")).toBeFalsy();
    const pending = approvals.request(room.id, "cancel", form);
    approvals.cancelRoom(room.id);
    expect((await pending).behavior).toBe("deny");
    turn.finish("completed");
    expect(decisions.snapshot(sessionId).waiters).toEqual([]);
    const { events } = foldJournal(sessionId);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(events.filter((e) => e.type === "approval_resolved")).toMatchObject([
      {
        runId: turn.runId,
        requestId: "allow",
        decision: "approved",
        decidedBy: { kind: "user", surface: "desktop" },
      },
      {
        runId: turn.runId,
        requestId: "cancel",
        decision: "cancelled",
        decidedBy: { kind: "host" },
      },
    ]);
    expect((await approvals.request(room.id, "late", form)).behavior).toBe("deny");
  });

  test("Codex room: per-file diffs, the complete result and a hidden sensitive result", async () => {
    const { room, sessionId } = roomSession();
    const published: StreamEvent[] = [];
    const journal = new RoomSessionJournal({
      root: sessionsRoot(),
      sessionId,
      publish: (event) => published.push(event),
      failed: (error) => {
        throw error;
      },
    });
    const { delivery, roomEvents } = await runRoomTurn(room, journal);
    expect(delivery).toBe("accepted");

    expect(roomEvents.map((event) => event.type)).toEqual(["turn_end"]);
    // Every durable event went live with its journal cursor.
    const durable = published.filter((event) => event.type !== "text_delta");
    expect(durable.every((event) => typeof event.outputCursor === "string")).toBe(true);

    const { events, snapshot } = foldJournal(sessionId);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    const [turn] = listTurns(snapshot);
    expect(turn).toMatchObject({ status: "completed", finalAgentItemId: "reply" });
    const items = turn!.items as Array<Record<string, any>>;
    expect(items.map((item) => `${item.type}:${item.itemId}`)).toEqual([
      "userMessage:client-1",
      "fileChange:patch",
      "commandExecution:cmd",
      "toolCall:secret",
      "agentMessage:reply",
    ]);
    const patch = items[1]!;
    expect(patch.files).toEqual([
      expect.objectContaining({
        path: "src/a.ts",
        status: "modified",
        diff: expect.objectContaining({ text: DIFF }),
        diffFormat: "unified",
        added: 1,
        removed: 1,
      }),
      expect.objectContaining({
        path: "src/new.ts",
        status: "added",
        diff: expect.objectContaining({ text: ADDED }),
        diffFormat: "content",
        added: 2,
      }),
    ]);
    expect(items[2]!.result).toMatchObject({ text: LONG });
    expect(items[2]!.result.truncated).toBeFalsy();
    expect(items[3]).toMatchObject({ withheld: true, status: "completed" });
    expect(items[3]!.result).toBeUndefined();
    expect(items[4]!.text).toMatchObject({ text: "Done here." });
    // The CLI's own ids, labelled as coming from the room driver.
    expect(
      events.find((event) => event.type === "tool_result" && event.result.id === "patch")
        ?.itemSource,
    ).toEqual({ channel: "roomAgent", itemId: "patch" });
  });

  test("only the last reply block is final and its complete deltas survive a bounded terminal", () => {
    const { sessionId } = roomSession();
    const journal = new RoomSessionJournal({ root: sessionsRoot(), sessionId, publish() {} });
    const turn = journal.turn({ text: "read" });
    const source = { channel: "externalRuntime" as const, itemId: "reply" };
    turn.observe({ type: "text_delta", itemSource: { ...source, blockIndex: 0 }, text: "first" });
    turn.observe({ type: "turn_complete", reason: "completed", agentId: "child" });
    const text = "a".repeat(32767) + "🤖 done";
    turn.observe({ type: "text_delta", itemSource: { ...source, blockIndex: 1 }, text });
    turn.finish("completed");
    const { events, snapshot } = foldJournal(sessionId);
    expect(events.at(-1)).toMatchObject({ text: "a".repeat(32767) + "…", textTruncated: true });
    const [result] = listTurns(snapshot);
    expect(result!.finalAgentItemId).toBe("reply:block:1");
    expect(result!.items.at(-1)).toMatchObject({ text: { text }, final: true });
  });

  test("tool commentary and interrupted output are not final answers", () => {
    const { sessionId } = roomSession();
    const journal = new RoomSessionJournal({ root: sessionsRoot(), sessionId, publish() {} });
    const first = journal.turn({ text: "read" });
    first.observe({ type: "text_delta", text: "looking" });
    first.observe({ type: "tool_use_start", toolCall: { id: "t", toolName: "Read", args: {} } });
    first.finish("completed");
    const second = journal.turn({ text: "again" });
    second.observe({ type: "text_delta", text: "partial" });
    second.finish("aborted_streaming");
    const { snapshot } = foldJournal(sessionId);
    expect(listTurns(snapshot).map((t) => t.finalAgentItemId)).toEqual([undefined, undefined]);
  });

  test("an input the provider never took leaves no turn in the journal", async () => {
    const { room, sessionId } = roomSession();
    const journal = new RoomSessionJournal({
      root: sessionsRoot(),
      sessionId,
      publish: () => {},
    });
    const agent = new CodexSessionRoomAgent(
      room,
      async () => ({ options: {} as never, assertCurrent() {}, release() {} }),
      { request: async () => ({ behavior: "deny", message: "" }), cancelRoom: () => {} } as never,
      () => {},
      undefined,
      async () =>
        ({
          runtimeSessionId: THREAD,
          send: async () => {
            throw new Error("refused before dispatch");
          },
          interrupt: async () => {},
          close: async () => {},
        }) as unknown as ExternalRuntimeSession,
      journal,
    );
    agent.start();
    const delivery = await agent.submitTurn(
      { text: "x", clientMessageId: "client-2", attachments: [] },
      {
        signal: new AbortController().signal,
        authorize: async () => {},
        handoff: () => {},
        confirmThread: () => {},
        emit: () => {},
      },
    );
    expect(delivery).toBe("rejected");
    expect(() => readOutputJournal(sessionsRoot(), sessionId)).not.toThrow();
    const page = readOutputJournal(sessionsRoot(), sessionId);
    expect(page.frames.filter((frame) => frame.event)).toEqual([]);
  });
});
