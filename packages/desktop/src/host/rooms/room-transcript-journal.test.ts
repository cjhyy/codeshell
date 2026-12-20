/**
 * The fourth source of a room Session: a CLI CodeShell only observes. The
 * transcript follower lifts what the CLI writes to its own file into stream
 * events with the CLI's ids and journals them. Taking the room over then
 * shows the same reply once, whichever source wrote it first.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, sessionsRoot, type StreamEvent } from "@cjhyy/code-shell-core";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
} from "@cjhyy/code-shell-core/session-v2";
import { TranscriptStreamEvents } from "@cjhyy/code-shell-capability-coding/orchestration";
import { RoomTranscriptTracker } from "../../main/cc-room/transcript-tracker.js";
import { RoomSessionJournal } from "./room-journal.js";

const created: string[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const id of created.splice(0))
    rmSync(join(sessionsRoot(), id), { recursive: true, force: true });
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function roomJournal() {
  const sessionId = `room-transcript-${Date.now()}-${Math.floor(Math.random() * 1e8)}`;
  const root = sessionsRoot();
  new SessionManager(root).create(root, "/synthetic/project", "fixture", sessionId);
  created.push(sessionId);
  const journal = new RoomSessionJournal({
    root,
    sessionId,
    publish: () => undefined,
    failed: (error) => {
      throw error;
    },
  });
  return { sessionId, journal };
}

function fold(sessionId: string) {
  const page = readOutputJournal(sessionsRoot(), sessionId);
  expect(page.status).toBe("ok");
  const events = page.frames.flatMap((frame) => (frame.event ? [frame.event] : []));
  const state = createFoldState(sessionId);
  const snapshot = createFoldSnapshot();
  events.forEach((event, index) =>
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: index + 1 })),
  );
  const turns = listTurns(snapshot);
  const items = turns.flatMap((turn) => turn.items as Array<Record<string, any>>);
  return { events, turns, items };
}

/** A follower on a real file, wired the way the room runtime wires it. */
function follow(kind: "claude-code" | "codex", journal: RoomSessionJournal) {
  const root = mkdtempSync(join(tmpdir(), "room-transcript-"));
  roots.push(root);
  const file = join(root, "transcript.jsonl");
  writeFileSync(file, "");
  const manager = new RoomTranscriptTracker({
    resolveFile: () => file,
    checkpointDir: join(root, "checkpoints"),
    write: (_roomId, events) => {
      journal.recordTranscript(events);
    },
    pollIntervalMs: 60_000,
  });
  const target = { roomId: "r", cwd: "/repo", sessionId: "cli-session", kind };
  manager.start(target);
  return {
    /** Append records and read them now; a repeat open drains synchronously. */
    append(records: unknown[]) {
      appendFileSync(file, records.map(line).join(""));
      manager.start(target);
    },
    close: () => manager.closeAll(),
  };
}

const claudeTurn = [
  { type: "user", uuid: "prompt-1", message: { role: "user", content: "check the build" } },
  {
    type: "assistant",
    uuid: "rec-1",
    message: { id: "msg_1", content: [{ type: "thinking", thinking: "look first" }] },
  },
  {
    type: "assistant",
    uuid: "rec-2",
    message: { id: "msg_1", content: [{ type: "text", text: "Running it." }] },
  },
  {
    type: "assistant",
    uuid: "rec-3",
    message: {
      id: "msg_1",
      content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "make" } }],
    },
  },
  {
    type: "user",
    uuid: "rec-4",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "built ok" }],
    },
  },
  {
    type: "assistant",
    uuid: "rec-5",
    message: {
      id: "msg_2",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "The build passes." }],
    },
  },
];

describe("an observed CLI's transcript lands in the room Session journal", () => {
  test("existing records and a resumed partial turn survive a restart and driver replay", () => {
    const { sessionId, journal } = roomJournal();
    const root = mkdtempSync(join(tmpdir(), "room-existing-"));
    roots.push(root);
    const file = join(root, "transcript.jsonl");
    const target = { roomId: "r", cwd: "/repo", sessionId: "cli", kind: "claude-code" as const };
    const track = (log: RoomSessionJournal) =>
      new RoomTranscriptTracker({
        checkpointDir: join(root, "checkpoints"),
        resolveFile: () => file,
        write: (_, events) => log.recordTranscript(events),
      });
    writeFileSync(file, claudeTurn.slice(0, 2).map(line).join(""));
    const first = track(journal);
    first.start(target);
    first.closeAll();
    expect(fold(sessionId).items).toHaveLength(2);
    appendFileSync(file, claudeTurn.slice(2).map(line).join(""));
    const resumed = new RoomSessionJournal({ root: sessionsRoot(), sessionId, publish() {} });
    const second = track(resumed);
    second.start(target);
    second.endRoom("r");
    expect(fold(sessionId).turns).toHaveLength(1);
    const turn = resumed.turn({ text: "continue" });
    turn.observe({
      type: "text_delta",
      text: "Running it.",
      itemSource: { channel: "externalRuntime", itemId: "msg_1", blockIndex: 1 },
    });
    turn.finish("completed");
    expect(
      fold(sessionId).events.filter((e) => e.type === "text_delta" && e.text === "Running it."),
    ).toHaveLength(1);
  });

  test("Claude Code: one turn, items under the CLI's message, block and tool ids", () => {
    const { sessionId, journal } = roomJournal();
    const follower = follow("claude-code", journal);
    follower.append(claudeTurn);
    follower.close();

    const { events, turns, items } = fold(sessionId);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ status: "completed", finalAgentItemId: "msg_2:block:0" });
    expect(items.map((item) => `${item.type}:${item.itemId}`)).toEqual([
      "userMessage:prompt-1",
      "reasoning:msg_1:block:0",
      "agentMessage:msg_1:block:1",
      "commandExecution:toolu_1",
      "agentMessage:msg_2:block:0",
    ]);
    expect(items[3]).toMatchObject({ status: "completed", result: { text: "built ok" } });
    expect(items[2]!.text).toMatchObject({ text: "Running it." });
    const sources = events.flatMap((event) => (event.itemSource ? [event.itemSource.channel] : []));
    expect(new Set(sources)).toEqual(new Set(["fileTracker"]));
  });

  test("Codex: the rollout's call ids and the complete tool output", () => {
    const { sessionId, journal } = roomJournal();
    const follower = follow("codex", journal);
    const output = "row\n".repeat(2_000);
    follower.append([
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "list rows" }],
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_1",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "rows" }),
        },
      },
      {
        type: "response_item",
        payload: { type: "function_call_output", call_id: "call_1", output },
      },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          id: "msg_c",
          content: [{ type: "output_text", text: "2000 rows." }],
        },
      },
      { type: "event_msg", payload: { type: "task_complete" } },
    ]);
    follower.close();

    const { turns, items } = fold(sessionId);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ status: "completed", finalAgentItemId: "msg_c" });
    const tool = items.find((item) => item.itemId === "call_1");
    expect(tool).toMatchObject({ status: "completed", args: { value: { cmd: "rows" } } });
    expect(tool!.result).toMatchObject({ text: output });
    expect(items.find((item) => item.itemId === "msg_c")!.text).toMatchObject({
      text: "2000 rows.",
    });
  });

  test("a record the follower reads again adds nothing", () => {
    const { sessionId, journal } = roomJournal();
    const stream = new TranscriptStreamEvents("claude-code");
    const events = claudeTurn.slice(0, 4).flatMap((record) => stream.events(record));
    journal.transcript().write(events);
    const before = fold(sessionId).items;
    // The same records after a pending checkpoint replay, minus the prompt.
    const again = new TranscriptStreamEvents("claude-code");
    journal.transcript().write(claudeTurn.slice(1, 4).flatMap((record) => again.events(record)));
    expect(fold(sessionId).items.map((item) => item.itemId)).toEqual(
      before.map((item) => item.itemId),
    );
  });

  test("taking over: the driver's reply and the transcript's copy are one item", () => {
    const { sessionId, journal } = roomJournal();
    const follower = follow("claude-code", journal);
    // Observed first: one complete turn from the file.
    follower.append(claudeTurn);

    // Taken over: the room driver runs the next turn with the CLI's own ids.
    const turn = journal.turn({ text: "now fix it", clientMessageId: "client-2" });
    const source = (itemId: string, blockIndex?: number) => ({
      channel: "externalRuntime" as const,
      itemId,
      ...(blockIndex === undefined ? {} : { blockIndex }),
    });
    const driven: StreamEvent[] = [
      { type: "text_delta", text: "Fixed ", itemSource: source("msg_3", 0) },
      { type: "text_delta", text: "it.", itemSource: source("msg_3", 0) },
      {
        type: "tool_use_start",
        toolCall: { id: "toolu_3", toolName: "Edit", args: { file_path: "a.ts" } },
        itemSource: source("toolu_3"),
      },
      {
        type: "tool_result",
        result: { id: "toolu_3", toolName: "Edit", result: "edited" },
        itemSource: source("toolu_3"),
      },
      { type: "turn_complete", reason: "completed" },
    ];
    for (const event of driven) turn.observe(event);

    // The CLI flushes the same turn to its file after the driver finished.
    follower.append([
      { type: "user", uuid: "prompt-2", message: { role: "user", content: "now fix it" } },
      {
        type: "assistant",
        uuid: "rec-6",
        message: { id: "msg_3", content: [{ type: "text", text: "Fixed it." }] },
      },
      {
        type: "assistant",
        uuid: "rec-7",
        message: {
          id: "msg_3",
          stop_reason: "end_turn",
          content: [
            { type: "tool_use", id: "toolu_3", name: "Edit", input: { file_path: "a.ts" } },
          ],
        },
      },
      {
        type: "user",
        uuid: "rec-8",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_3", content: "edited" }],
        },
      },
    ]);
    follower.close();

    const { turns, items } = fold(sessionId);
    expect(turns).toHaveLength(2);
    const second = (turns[1]!.items as Array<Record<string, any>>).map(
      (item) => `${item.type}:${item.itemId}`,
    );
    expect(second).toEqual([
      "userMessage:client-2",
      "agentMessage:msg_3:block:0",
      "toolCall:toolu_3",
    ]);
    expect(items.filter((item) => item.itemId === "msg_3:block:0")).toHaveLength(1);
    expect(items.filter((item) => item.type === "userMessage")).toHaveLength(2);
    expect(items.find((item) => item.itemId === "msg_3:block:0")!.text).toMatchObject({
      text: "Fixed it.",
    });
  });

  test("a reopened tracker does not resume an interrupted driver run", () => {
    const { sessionId, journal } = roomJournal();
    const turn = journal.turn({ text: "driver" });
    turn.observe({ type: "text_delta", text: "partial" });
    journal.flush();
    const restarted = new RoomSessionJournal({ root: sessionsRoot(), sessionId, publish() {} });
    restarted.recordTranscript([
      {
        type: "text_delta",
        text: "other",
        itemSource: { channel: "externalRuntime", itemId: "other-id" },
      },
    ]);
    const deltas = fold(sessionId).events.filter((event) => event.type === "text_delta");
    expect(deltas).toHaveLength(2);
    expect(deltas[1]!.runId).not.toBe(turn.runId);
  });
});
