import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionContextNotes } from "../context/notes.js";
import { contextMessageMark, markContextMessage } from "../session/context-messages.js";
import { Transcript } from "../session/transcript.js";
import type { Message } from "../types.js";
import {
  isUnpersistedHistoryCompaction,
  persistCompactionCheckpoint,
} from "./compaction-checkpoint.js";

const EARLY_OUTPUT = `early raw exploration ${"evidence ".repeat(400)}`;
const summary: Message = {
  role: "user",
  content: "<anchored-summary>The release failure was traced to the lockfile.</anchored-summary>",
};
const latest: Message = { role: "assistant", content: "The failure comes from the lockfile." };

function seed(transcript: Transcript): void {
  transcript.appendMessage("user", "Investigate the release failure.");
  transcript.appendMessage("assistant", [
    { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "a.ts" } },
  ]);
  transcript.appendToolUse("Read", "read-1", { file_path: "a.ts" });
  transcript.appendToolResult("read-1", "Read", EARLY_OUTPUT);
  transcript.appendMessage("assistant", "The failure comes from the lockfile.");
}

describe("persistCompactionCheckpoint", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "compaction-checkpoint-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("a reloaded transcript replays the compacted conversation, not the raw history", () => {
    const transcript = new Transcript(join(dir, "transcript.jsonl"));
    seed(transcript);

    expect(persistCompactionCheckpoint(transcript, [summary, latest], "summary")).toBe(true);
    transcript.appendMessage("user", "Now check the fix.");

    const restored = Transcript.loadFromFile(transcript.getFilePath()).toMessages();
    expect(restored).toEqual([summary, latest, { role: "user", content: "Now check the fix." }]);
    expect(JSON.stringify(restored)).not.toContain("early raw exploration");
    // The checkpoint changes replay only; the full history stays on disk.
    expect(readFileSync(transcript.getFilePath(), "utf8")).toContain("early raw exploration");
    // History views label the boundary with the compaction that actually ran.
    expect(transcript.getEvents("context_note")[0]?.data.compaction).toBe("summary");
  });

  test("an automatic compaction note is never offered to NewContext as a working note", () => {
    const transcript = new Transcript(join(dir, "transcript.jsonl"));
    seed(transcript);
    const notes = new SessionContextNotes(transcript);
    // As left by a checkpoint write that failed after its note was written.
    transcript.appendContextNote("Automatic context compaction.", "missing-cursor", "summary");

    expect(() => notes.requestRollover()).toThrow("Save a continuation note");
  });

  test("reminders in effect stay in front of the compacted conversation", () => {
    const transcript = new Transcript(join(dir, "transcript.jsonl"));
    seed(transcript);
    transcript.appendMessage("user", "Project rule: keep the lockfile pinned.", {
      hookReminder: { sessionStart: ["Project rule: keep the lockfile pinned."] },
    });
    const reminder = transcript
      .toMessages()
      .find((message) => contextMessageMark(message)?.kind === "hook-reminder");
    expect(reminder).toBeDefined();

    expect(persistCompactionCheckpoint(transcript, [reminder!, summary, latest], "summary")).toBe(
      true,
    );

    const restored = Transcript.loadFromFile(transcript.getFilePath()).toMessages();
    expect(restored.map((message) => message.content)).toEqual([
      "Project rule: keep the lockfile pinned.",
      summary.content,
      latest.content,
    ]);
    expect(contextMessageMark(restored[0]!)?.kind).toBe("hook-reminder");
  });

  test("engine context such as the ledger is left for the engine to resend", () => {
    const transcript = new Transcript(join(dir, "transcript.jsonl"));
    seed(transcript);
    const ledger: Message = { role: "user", content: "Workspace: /repo (ledger snapshot)" };
    markContextMessage(ledger, { kind: "ledger", eventId: "ledger-1" });

    expect(persistCompactionCheckpoint(transcript, [ledger, summary, latest], "window")).toBe(true);

    const restored = Transcript.loadFromFile(transcript.getFilePath()).toMessages();
    expect(restored).toEqual([summary, latest]);
  });

  test("writes nothing when the compacted context is not smaller than replay", () => {
    const transcript = new Transcript(join(dir, "transcript.jsonl"));
    seed(transcript);

    expect(
      persistCompactionCheckpoint(transcript, transcript.toConversationMessages(), "summary"),
    ).toBe(false);
    expect(transcript.getEvents("context_note")).toHaveLength(0);
    expect(transcript.getEvents("context_checkpoint")).toHaveLength(0);
  });

  test("never leaves a note behind when the snapshot cannot be replayed", () => {
    const transcript = new Transcript(join(dir, "transcript.jsonl"));
    seed(transcript);
    const unpaired: Message = {
      role: "assistant",
      content: [{ type: "tool_use", id: "dangling", name: "Read", input: {} }],
    };

    expect(persistCompactionCheckpoint(transcript, [summary, unpaired], "summary")).toBe(false);
    expect(transcript.getEvents("context_note")).toHaveLength(0);
    expect(transcript.getEvents("context_checkpoint")).toHaveLength(0);
  });

  test("an in-memory transcript has nothing to persist", () => {
    const transcript = Transcript.inMemory("compaction-checkpoint");
    seed(transcript);

    expect(persistCompactionCheckpoint(transcript, [summary, latest], "summary")).toBe(false);
    expect(transcript.getEvents("context_note")).toHaveLength(0);
  });
});

describe("isUnpersistedHistoryCompaction", () => {
  test("only history rewrites that leave no record of their own count", () => {
    for (const strategy of ["summary", "snip", "window", "emergency"]) {
      expect(isUnpersistedHistoryCompaction({ strategy, before: 10, after: 5 })).toBe(true);
    }
    // notes and range archives persist their own replay boundary; micro keeps history.
    for (const strategy of ["micro", "notes", "range"]) {
      expect(isUnpersistedHistoryCompaction({ strategy, before: 10, after: 5 })).toBe(false);
    }
    expect(
      isUnpersistedHistoryCompaction({
        strategy: "summary",
        before: 10,
        after: 10,
        historyChanged: false,
      }),
    ).toBe(false);
  });
});
