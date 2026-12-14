import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "./session-manager.js";

describe("SessionManager context-transfer fork", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("persists one context_transfer event and hydrates it as model background", () => {
    dir = mkdtempSync(join(tmpdir(), "session-context-transfer-"));
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "source");
    const from = source.transcript.appendMessage("user", "selected original text");
    const to = source.transcript.appendMessage("assistant", "selected original answer");

    manager.createSummaryFork("source", {
      targetSessionId: "target",
      fromEventId: from.id,
      toEventId: to.id,
      summary: "portable background only",
      sourceEventCount: 2,
      estimatedTokens: 4,
    });

    const persisted = readFileSync(join(dir, "target", "transcript.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(persisted.map((event) => event.type)).toEqual(["session_meta", "context_transfer"]);
    expect(persisted[1]?.data).toMatchObject({
      summary: "portable background only",
      sourceRange: {
        sessionId: "source",
        fromEventId: from.id,
        toEventId: to.id,
      },
      sourceEventCount: 2,
      estimatedTokens: 4,
      summaryVersion: 1,
    });

    const messages = new SessionManager(dir).resume("target").transcript.toMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ role: "user" });
    expect(String(messages[0]?.content)).toContain("portable background only");
    expect(String(messages[0]?.content)).toContain("Background context");
    expect(JSON.stringify(messages)).not.toContain("selected original text");
  });

  it("covers the whole source when its own model already wrote the summary", () => {
    dir = mkdtempSync(join(tmpdir(), "session-provided-summary-"));
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "claude-code/opus", "claude-code", "source");
    source.transcript.appendMessage("user", "ask");
    const last = source.transcript.appendMessage("assistant", "the handoff summary");
    const events = source.transcript.getEvents();

    expect(manager.wholeSourceRange("source")).toEqual({
      fromEventId: events[0]!.id,
      toEventId: last.id,
      sourceEventCount: events.length,
    });
    expect(() => manager.wholeSourceRange("missing")).toThrow("Session not found");
  });

  it("copies hand-picked, non-adjacent turns verbatim without any model", () => {
    dir = mkdtempSync(join(tmpdir(), "session-selection-fork-"));
    const manager = new SessionManager(dir);
    // An external-runtime source: its model is never in a core model pool.
    const source = manager.create("/project", "claude-code/opus", "claude-code", "source");
    const turn = (text: string) => {
      const from = source.transcript.appendMessage("user", `ask ${text}`);
      source.transcript.appendMessage("assistant", `answer ${text}`);
      return { fromEventId: from.id, toEventId: source.transcript.appendTurnBoundary().id };
    };
    const [first, second, third] = [turn("one"), turn("two"), turn("three")];

    const result = manager.createSelectionFork("source", {
      targetSessionId: "target",
      ranges: [first, third],
    });

    expect(result.lineage).toMatchObject({ mode: "selection", sourceEventCount: 6 });
    const target = new SessionManager(dir).resume("target");
    expect(target.state).toMatchObject({ model: "claude-code/opus", provider: "claude-code" });
    expect(target.transcript.getEvents().map((event) => event.type)).toEqual([
      "session_meta",
      "message",
      "message",
      "turn_boundary",
      // The skipped turn leaves a note, so "answer three" is not read as following "answer one".
      "message",
      "message",
      "message",
      "turn_boundary",
    ]);
    const contents = target.transcript.toMessages().map((message) => String(message.content));
    expect(contents.join("\n")).not.toContain("two");
    expect(contents.filter((content) => !content.includes("left out here"))).toEqual([
      "ask one",
      "answer one",
      "ask three",
      "answer three",
    ]);
    expect(contents.filter((content) => content.includes("1 turn(s)"))).toHaveLength(1);
    // Adjacent picks have nothing between them to announce.
    const adjacent = manager.createSelectionFork("source", { ranges: [first, second] });
    expect(adjacent.bundle.transcript.toMessages()).toHaveLength(4);

    for (const ranges of [[third, first], [first, first], [second, { ...second }], []]) {
      expect(() => manager.createSelectionFork("source", { ranges })).toThrow(/selection/i);
    }
  });

  it.each(["codex", "synthetic-local"])(
    "copies a whole %s turn with overlapping tool calls and rejects a partial selection",
    (provider) => {
      dir = mkdtempSync(join(tmpdir(), "session-external-selection-"));
      const manager = new SessionManager(dir);
      const { transcript } = manager.create("/project", provider + "/model", provider, "source");
      const slow = { type: "tool_use", id: "slow", name: "commandExecution", input: {} } as const;
      const fast = { type: "tool_use", id: "fast", name: "get_goal", input: {} } as const;
      const from = transcript.appendMessage(
        "user",
        "inspect the project",
        provider === "synthetic-local" ? { externalRuntimeSubmission: {} } : undefined,
      );
      transcript.appendToolUse(fast.name, fast.id, fast.input);
      const intro = { type: "text", text: "I will inspect the project" } as const;
      transcript.appendMessage("assistant", [intro, slow, fast]);
      transcript.appendToolResult(fast.id, fast.name, "goal output");
      const partial = transcript.appendMessage("assistant", "the command is still running");
      transcript.appendToolUse(slow.name, slow.id, slow.input);
      transcript.appendToolResult(slow.id, slow.name, "command output");
      const to = transcript.appendTurnBoundary();

      expect(() =>
        manager.createSelectionFork("source", {
          targetSessionId: "partial",
          ranges: [{ fromEventId: from.id, toEventId: partial.id }],
        }),
      ).toThrow(/incomplete or mismatched tool round/);
      expect(manager.exists("partial")).toBe(false);

      const conversation = manager.createSelectionFork("source", {
        targetSessionId: "conversation",
        ranges: [{ fromEventId: from.id, toEventId: partial.id }],
        includeToolHistory: false,
      });
      expect(conversation.bundle.transcript.getEvents("tool_use")).toEqual([]);
      expect(conversation.bundle.transcript.getEvents("tool_result")).toEqual([]);
      expect(conversation.bundle.transcript.toMessages()).toEqual([
        { role: "user", content: "inspect the project" },
        { role: "assistant", content: [intro] },
        { role: "assistant", content: "the command is still running" },
      ]);

      const result = manager.createSelectionFork("source", {
        targetSessionId: "target",
        ranges: [{ fromEventId: from.id, toEventId: to.id }],
      });
      expect(result.lineage).toMatchObject({ throughEventId: to.id, sourceEventCount: 8 });
      const target = new SessionManager(dir).resume("target");
      expect(target.transcript.getEvents().at(-1)?.type).toBe("turn_boundary");
      expect(target.transcript.toMessages()).toEqual([
        { role: "user", content: "inspect the project" },
        { role: "assistant", content: [intro, slow, fast] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: slow.id, content: "command output" },
            { type: "tool_result", tool_use_id: fast.id, content: "goal output" },
          ],
        },
        { role: "assistant", content: "the command is still running" },
      ]);
    },
  );
});
