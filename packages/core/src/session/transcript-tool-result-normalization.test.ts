import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transcript } from "./transcript.js";

describe("Transcript tool-result normalization", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cs-transcript-tool-result-"));
    file = join(dir, "transcript.jsonl");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not persist an interrupted result when a reader loads an in-flight tool", () => {
    const transcript = new Transcript(file);
    transcript.appendMessage("assistant", [
      { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "/tmp/a" } },
    ]);
    transcript.appendToolUse("Read", "read-1", { file_path: "/tmp/a" });
    const before = readFileSync(file, "utf8");

    const loaded = Transcript.loadFromFile(file);

    expect(readFileSync(file, "utf8")).toBe(before);
    expect(loaded.getEvents("tool_result")).toHaveLength(0);
  });

  it("pairs repeated tool ids across rounds without losing the earlier result", () => {
    const t = new Transcript(file);
    for (const value of ["first", "second"]) {
      t.appendMessage("user", value);
      t.appendMessage("assistant", [
        { type: "tool_use", id: "same", name: "Read", input: { value } },
      ]);
      t.appendToolUse("Read", "same", { value });
      t.appendToolResult("same", "Read", "answer-" + value);
    }
    const loaded = Transcript.loadFromFile(file);
    const blocks = loaded
      .toMessages()
      .flatMap((m) =>
        Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_result") : [],
      );
    expect(blocks.map((b) => b.content)).toEqual(["answer-first", "answer-second"]);
    loaded.appendToolUse("Read", "same", { value: "third" });
    expect(loaded.unresolvedToolUses().map((t) => t.args)).toEqual([{ value: "third" }]);
  });

  it("keeps repeated tool ids separate across a context checkpoint", () => {
    const t = new Transcript(file);
    const covered = t.appendMessage("user", "prior");
    const note = t.appendContextNote("continue", covered.id)!;
    for (const value of ["first", "second"]) {
      t.appendMessage("user", value);
      t.appendMessage("assistant", [
        { type: "tool_use", id: "same", name: "Read", input: { value } },
      ]);
      t.appendToolUse("Read", "same", { value });
      t.appendToolResult("same", "Read", "answer-" + value);
      if (value === "first")
        expect(
          t.appendContextCheckpoint({
            version: 1,
            noteId: note.id,
            coveredThroughEventId: covered.id,
            messages: t.toMessages().slice(1),
            clientMessageIds: [],
          }),
        ).toBeDefined();
    }
    const blocks = t
      .toMessages()
      .flatMap((m) =>
        Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_result") : [],
      );
    expect(blocks.map((b) => b.content)).toEqual(["answer-first", "answer-second"]);
  });

  it("prefers a real late result over a legacy synthetic duplicate", () => {
    const transcript = new Transcript(file);
    transcript.appendMessage("assistant", [
      { type: "tool_use", id: "read-1", name: "Read", input: { file_path: "/tmp/a" } },
    ]);
    transcript.appendToolUse("Read", "read-1", { file_path: "/tmp/a" });
    transcript.append("tool_result", {
      toolCallId: "read-1",
      toolName: "unknown",
      error: "[Tool result missing due to interrupted session]",
    });
    expect(transcript.unresolvedToolUses()).toEqual([
      { id: "read-1", toolName: "Read", args: { file_path: "/tmp/a" } },
    ]);
    transcript.appendToolResult("read-1", "Read", "real file contents");
    expect(transcript.unresolvedToolUses()).toEqual([]);
    const before = readFileSync(file, "utf8");

    const loaded = Transcript.loadFromFile(file);
    const results = loaded.getEvents("tool_result");
    const messages = loaded.toMessages();
    const resultBlocks = messages.flatMap((message) =>
      Array.isArray(message.content)
        ? message.content.filter((block) => block.type === "tool_result")
        : [],
    );

    expect(results).toHaveLength(1);
    expect(results[0]?.data.toolName).toBe("Read");
    expect(resultBlocks).toHaveLength(1);
    expect(resultBlocks[0]?.content).toBe("real file contents");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("recognizes a legacy missing external result without conflating an identical native error", () => {
    const t = new Transcript(file);
    const error = "External runtime turn ended before this tool returned a result.";
    const external = { command: "first" };
    t.appendMessage("user", "external", { externalRuntimeSubmission: {} });
    t.appendToolUse("Bash", "same", external);
    t.appendMessage("assistant", [{ type: "tool_use", id: "same", name: "Bash", input: external }]);
    t.appendToolResult("same", "Bash", undefined, error);
    t.appendTurnBoundary();
    t.append("external_run_result", { version: 1, reason: "aborted_streaming" });
    t.appendMessage("user", "native");
    const native = { command: "second" };
    t.appendMessage("assistant", [{ type: "tool_use", id: "same", name: "Bash", input: native }]);
    t.appendToolUse("Bash", "same", native);
    t.appendToolResult("same", "Bash", undefined, error);
    const loaded = Transcript.loadFromFile(file);
    expect(loaded.unresolvedToolUses()).toEqual([{ id: "same", toolName: "Bash", args: external }]);
    expect(loaded.getEvents("tool_result")).toHaveLength(2);
  });

  it("drops an orphaned result from a detached loaded snapshot", () => {
    const transcript = new Transcript(file);
    transcript.appendToolResult("never-declared", "Read", "orphan");

    const loaded = Transcript.loadFromFile(file);

    expect(loaded.getEvents("tool_result")).toHaveLength(0);
    expect(loaded.toMessages()).toHaveLength(0);
  });
});
