import { selectForkRanges } from "./session-fork.js";
import { SessionOutputJournal, readPublishedOutputStream } from "./output-journal.js";
import {
  createFoldState,
  foldEvent,
  createFoldSnapshot,
  applyFoldOps,
  listTurns,
  type FoldEvent,
} from "./item-fold/index.js";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "./session-manager.js";

function publishedTurns(root: string, ...turnIds: string[]) {
  const journal = new SessionOutputJournal(root, "source", { kind: "host", id: "owner" });
  for (const runId of turnIds) {
    journal.append({
      type: "session_user_message",
      sessionId: "source",
      runId,
      text: "inspect",
      clientMessageId: runId,
    });
    journal.append({ type: "turn_complete", runId, reason: "completed", text: "answer" });
  }
  const read = readPublishedOutputStream(root, "source", {}, () => {});
  if (read.status !== "ok") throw Error(read.status);
  return { incarnation: read.incarnation, watermark: read.next.sequence };
}

describe("SessionManager context-transfer fork", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("persists one context_transfer event and hydrates it as model background", () => {
    dir = mkdtempSync(join(tmpdir(), "session-context-transfer-"));
    const manager = new SessionManager(dir);
    const source = manager.create(dir, "model", "provider", "source");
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
    const source = manager.create(dir, "claude-code/opus", "claude-code", "source");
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
    const source = manager.create(dir, "claude-code/opus", "claude-code", "source");
    const turnIds = ["one", "two", "three"];
    for (const text of turnIds) {
      source.transcript.appendMessage("user", `ask ${text}`, { clientMessageId: text });
      source.transcript.appendMessage("assistant", `answer ${text}`);
      source.transcript.appendTurnBoundary();
    }
    const snapshot = publishedTurns(dir, ...turnIds);
    const result = manager.createSelectionFork("source", {
      targetSessionId: "target",
      ...snapshot,
      turnIds: ["one", "three"],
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
    const adjacent = manager.createSelectionFork("source", {
      ...snapshot,
      turnIds: ["one", "two"],
    });
    expect(adjacent.bundle.transcript.toMessages()).toHaveLength(4);

    for (const turnIds of [["three", "one"], ["one", "one"], ["two", "two"], []]) {
      expect(() => manager.createSelectionFork("source", { ...snapshot, turnIds })).toThrow(
        /selection/i,
      );
    }
  });

  it("leaves out an input whose turn was never published, and still refuses other mismatches", () => {
    dir = mkdtempSync(join(tmpdir(), "session-lost-turn-"));
    const manager = new SessionManager(dir);
    const { transcript } = manager.create(dir, "claude-code/opus", "claude-code", "source");
    for (const text of ["one", "lost", "three"]) {
      transcript.appendMessage("user", `ask ${text}`, { clientMessageId: text });
      if (text !== "lost") transcript.appendMessage("assistant", `answer ${text}`);
    }
    const snapshot = publishedTurns(dir, "one", "three");
    const fork = manager.createSelectionFork("source", { ...snapshot, turnIds: ["one", "three"] });
    const contents = fork.bundle.transcript.toMessages().map((message) => String(message.content));
    expect(contents.join("\n")).not.toContain("ask lost");
    expect(contents.filter((content) => content.includes("left out here"))).toHaveLength(1);

    // A published turn the transcript does not have is no such loss.
    rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "session-lost-turn-"));
    const again = new SessionManager(dir);
    const other = again.create(dir, "claude-code/opus", "claude-code", "source").transcript;
    for (const text of ["one", "three"])
      other.appendMessage("user", `ask ${text}`, { clientMessageId: text });
    const extra = publishedTurns(dir, "one", "two", "three");
    expect(() =>
      again.createSelectionFork("source", { ...extra, turnIds: ["one", "three"] }),
    ).toThrow(/selection/i);
  });

  it.each(["codex", "synthetic-local"])(
    "copies a whole %s turn with overlapping tool calls and rejects a partial selection",
    (provider) => {
      dir = mkdtempSync(join(tmpdir(), "session-external-selection-"));
      const manager = new SessionManager(dir);
      const { transcript } = manager.create(dir, provider + "/model", provider, "source");
      const slow = { type: "tool_use", id: "slow", name: "commandExecution", input: {} } as const;
      const fast = { type: "tool_use", id: "fast", name: "get_goal", input: {} } as const;
      const from = transcript.appendMessage("user", "inspect the project", {
        clientMessageId: "chosen",
        ...(provider === "synthetic-local" && { externalRuntimeSubmission: {} }),
      });
      transcript.appendToolUse(fast.name, fast.id, fast.input);
      const intro = { type: "text", text: "I will inspect the project" } as const;
      transcript.appendMessage("assistant", [intro, slow, fast]);
      transcript.appendToolResult(fast.id, fast.name, "goal output");
      const partial = transcript.appendMessage("assistant", "the command is still running");
      transcript.appendToolUse(slow.name, slow.id, slow.input);
      transcript.appendToolResult(slow.id, slow.name, "command output");
      const to = transcript.appendTurnBoundary();

      expect(() =>
        selectForkRanges(
          transcript.getEvents(),
          [{ fromEventId: from.id, toEventId: partial.id }],
          provider,
        ),
      ).toThrow(/incomplete or mismatched tool round/);
      expect(manager.exists("partial")).toBe(false);

      const snapshot = publishedTurns(dir, "chosen");
      const conversation = manager.createSelectionFork("source", {
        targetSessionId: "conversation",
        ...snapshot,
        turnIds: ["chosen"],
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
        ...snapshot,
        turnIds: ["chosen"],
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

describe("v3 turn selection", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
  });
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "turn-selection-"));
    dirs.push(root);
    const manager = new SessionManager(root);
    const { transcript } = manager.create(root, "model", "native", "source");
    const journal = new SessionOutputJournal(root, "source", { kind: "host", id: "writer" });
    const add = (id: string, input = "input-" + id, live = false) => {
      const from = transcript.appendMessage("user", "identical", { clientMessageId: input });
      const to = transcript.appendMessage("assistant", "answer-" + id);
      journal.append({
        type: "session_user_message",
        sessionId: "source",
        runId: id,
        text: "identical",
        clientMessageId: input,
      });
      if (!live)
        journal.append({
          type: "turn_complete",
          runId: id,
          reason: "completed",
          text: "answer-" + id,
        });
      return { from, to };
    };
    const source = () => {
      transcript.sync();
      const read = readPublishedOutputStream(root, "source", {}, () => {});
      if (read.status !== "ok") throw Error(read.status);
      return { incarnation: read.incarnation, watermark: read.next.sequence };
    };
    return { root, manager, transcript, journal, add, source };
  }
  it("uses verified submit identities, merges ordered adjacent tasks and skips unselected tasks", () => {
    const f = setup();
    const first = f.add("v3-first");
    f.transcript.appendTurnBoundary();
    f.transcript.appendMessage("user", "direction", {
      steerId: "steer",
      clientMessageId: "steer-input",
    });
    f.transcript.appendMessage("user", "injected", { injected: true });
    f.transcript.appendMessage("assistant", "continued");
    f.transcript.appendMessage("user", "held", {
      pendingRunInput: true,
      clientMessageId: "ignored",
    });
    f.add("next");
    f.add("excluded");
    const last = f.add("last");
    const result = f.manager.createSelectionFork("source", {
      ...f.source(),
      turnIds: ["v3-first", "next", "last"],
      includeToolHistory: false,
      targetSessionId: "picked",
    });
    expect(result.lineage).toMatchObject({
      fromEventId: first.from.id,
      throughEventId: last.to.id,
    });
    const text = JSON.stringify(result.bundle.transcript.toMessages());
    expect(text).toContain("direction");
    expect(text).toContain("continued");
    expect(text).toContain("answer-next");
    expect(text).not.toContain("answer-excluded");
    expect(text).not.toContain("held");
    expect(text).toContain("1 turn(s)");
    const target = f.manager.readSessionState("picked")!;
    expect(target.sessionV2Creation?.origin).toBe("desktop");
    const state = createFoldState("picked"),
      snapshot = createFoldSnapshot();
    const read = readPublishedOutputStream(f.root, "picked", {}, ({ event, through }) =>
      applyFoldOps(
        snapshot,
        foldEvent(state, { event: event as FoldEvent, ordinal: through.sequence }),
      ),
    );
    expect(read.status).toBe("ok");
    const turns = listTurns(snapshot);
    expect(turns).toHaveLength(3);
    expect(turns.every((turn) => turn.status === "completed")).toBe(true);
    const firstItems = turns[0]!.items!;
    expect(
      firstItems.filter((i) => i.type === "userMessage" && i.steer).map((i) => i.itemId),
    ).toHaveLength(1);
    expect(firstItems.filter((i) => i.type === "userMessage" && !i.steer)).toHaveLength(1);
    expect(turns.at(-1)?.items?.filter((i) => i.type === "agentMessage")).toHaveLength(1);
    expect(JSON.stringify(turns)).toContain("answer-last");
    expect(JSON.stringify(turns)).not.toContain("answer-excluded");
  });
  it("rejects raw event ids, duplicate, reordered, foreign, live or stale turns before publication", () => {
    const f = setup();
    const a = f.add("a");
    f.add("b");
    const stale = f.source();
    f.add("live", "live", true);
    const now = f.source();
    for (const turnIds of [[], ["a", "a"], ["b", "a"], ["unknown"], [a.from.id], ["live"]]) {
      expect(() =>
        f.manager.createSelectionFork("source", { ...now, turnIds, targetSessionId: "invalid" }),
      ).toThrow();
    }
    for (const bad of [stale, { ...now, incarnation: "other-session" }])
      expect(() =>
        f.manager.createSelectionFork("source", {
          ...bad,
          turnIds: ["a"],
          targetSessionId: "invalid",
        }),
      ).toThrow();
    expect(f.manager.exists("invalid")).toBe(false);
  });
  it("does not spend an otherwise identical snapshot from another Session", () => {
    const f = setup();
    f.add("shared");
    const { transcript } = f.manager.create(f.root, "model", "native", "foreign");
    transcript.appendMessage("user", "identical", { clientMessageId: "input-shared" });
    transcript.appendMessage("assistant", "answer-shared");
    transcript.sync();
    const journal = new SessionOutputJournal(f.root, "foreign", { kind: "host", id: "writer" });
    journal.append({
      type: "session_user_message",
      sessionId: "foreign",
      runId: "shared",
      text: "identical",
      clientMessageId: "input-shared",
    });
    journal.append({
      type: "turn_complete",
      runId: "shared",
      reason: "completed",
      text: "answer-shared",
    });
    expect(() =>
      f.manager.createSelectionFork("foreign", {
        ...f.source(),
        turnIds: ["shared"],
        targetSessionId: "invalid",
      }),
    ).toThrow();
    expect(f.manager.exists("invalid")).toBe(false);
  });
  it("never copies a task between two adjacent turns that was not shown, and rejects an ambiguous input", () => {
    const f = setup();
    f.add("a");
    f.transcript.appendMessage("user", "unseen task", { clientMessageId: "unseen" });
    f.add("b");
    const fork = f.manager.createSelectionFork("source", { ...f.source(), turnIds: ["a", "b"] });
    const copied = JSON.stringify(fork.bundle.transcript.toMessages());
    expect(copied).not.toContain("unseen task");
    expect(copied).toContain("left out here");
    f.transcript.append("message", {
      role: "user",
      content: "duplicate",
      clientMessageId: "input-a",
    });
    expect(() =>
      f.manager.createSelectionFork("source", { ...f.source(), turnIds: ["a"] }),
    ).toThrow();
  });
  it("binds a summary to its source and publishes only the transfer", () => {
    const f = setup();
    const { from, to } = f.add("a");
    const options = {
      summary: "portable",
      sourceEventCount: 2,
      estimatedTokens: 4,
      fromEventId: from.id,
      toEventId: to.id,
      targetSessionId: "summary",
    };
    const { incarnation } = f.source();
    expect(() =>
      f.manager.createSummaryFork("source", { ...options, incarnation: "foreign" }),
    ).toThrow();
    f.manager.createSummaryFork("source", { ...options, incarnation });
    const seen: string[] = [];
    readPublishedOutputStream(f.root, "summary", {}, ({ event }) => seen.push(event.type));
    expect(seen).toEqual(["context_transfer", "turn_complete"]);
  });
  it("uses the source tool policy for both model history and displayed history", () => {
    const f = setup();
    f.add("a");
    f.transcript.appendMessage("assistant", [
      { type: "tool_use", name: "Read", id: "tool", input: {} },
    ]);
    f.transcript.appendToolUse("Read", "tool", {});
    f.transcript.appendToolResult("tool", "Read", "tool output");
    f.journal.append({
      type: "tool_use_start",
      runId: "a",
      toolCall: { id: "tool", toolName: "Read", args: {} },
    });
    f.journal.append({
      type: "tool_result",
      runId: "a",
      result: { id: "tool", toolName: "Read", result: "tool output" },
    });
    for (const includeToolHistory of [false, true]) {
      const targetSessionId = includeToolHistory ? "tools" : "plain";
      const result = f.manager.createSelectionFork("source", {
        ...f.source(),
        turnIds: ["a"],
        includeToolHistory,
        targetSessionId,
      });
      expect(JSON.stringify(result.bundle.transcript.toMessages()).includes("tool output")).toBe(
        includeToolHistory,
      );
      const seen: string[] = [];
      const read = readPublishedOutputStream(f.root, targetSessionId, {}, ({ event }) =>
        seen.push(event.type),
      );
      expect(read.status).toBe("ok");
      expect(seen.includes("tool_result")).toBe(includeToolHistory);
    }
  });
});
