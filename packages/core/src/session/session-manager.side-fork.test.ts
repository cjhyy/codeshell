import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "./session-manager.js";
import { selectForkRanges } from "./session-fork.js";
import { SessionError } from "../exceptions.js";

describe("SessionManager side snapshot", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "session-side-fork-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("does not copy the user message already persisted by an in-flight parent run", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent");
    source.transcript.appendMessage("user", "completed request");
    source.transcript.appendMessage("assistant", "completed response");
    const completedBoundary = source.transcript.appendTurnBoundary();
    Object.assign(source.state, { completedThroughEventId: completedBoundary.id });
    manager.saveState(source.state);

    // Engine.run() persists this before starting the model call. A tail fork
    // copies it and creates the dead user bubble reported in quick chat.
    source.transcript.appendMessage("user", "parent request still running", {
      clientMessageId: "parent-in-flight",
    });

    const forked = manager.fork("parent", {
      targetSessionId: "side-child",
      snapshotMode: "completed",
      ephemeral: true,
    } as never);
    const copiedMessages = forked.bundle.transcript.getEvents("message");

    expect(copiedMessages.map((event) => event.data.content)).toEqual([
      "completed request",
      "completed response",
    ]);
    expect(copiedMessages.some((event) => event.data.clientMessageId === "parent-in-flight")).toBe(
      false,
    );
    expect(forked.lineage.throughEventId).toBe(completedBoundary.id);
    expect(forked.bundle.state.ephemeral).toBe(true);
    const blankQuickChat = manager.create("/project", "model", "provider", "qchat-blank");
    expect(blankQuickChat.state.ephemeral).toBe(true);
    // Other ephemeral runs stay process-local; a Quick Chat is persisted for Host v3 reads.
    expect(existsSync(join(dir, "side-child"))).toBe(false);
    expect(existsSync(join(dir, "qchat-blank", "state.json"))).toBe(true);

    const sibling = new SessionManager(dir);
    expect(sibling.exists("side-child")).toBe(true);
    expect(
      sibling
        .resume("side-child")
        .transcript.getEvents("message")
        .map((event) => event.data.content),
    ).toEqual(["completed request", "completed response"]);
    copiedMessages[0]!.data.content = "mutated child copy";
    expect(source.transcript.getEvents("message")[0]!.data.content).toBe("completed request");
    const siblingState = sibling.resume("side-child").state;
    siblingState.title = "memory-only title";
    expect(sibling.saveState(siblingState)).toBe(true);
    expect(manager.resume("side-child").state.title).toBe("memory-only title");
    expect(manager.list(10).map((session) => session.sessionId)).toEqual(["parent"]);

    expect(sibling.forgetEphemeralSession("side-child")).toBe(true);
    expect(manager.exists("side-child")).toBe(false);
    expect(() => manager.resume("side-child")).toThrow(SessionError);
    // The Quick Chat's owner deletes its files; forgetting has nothing in memory to drop.
    expect(manager.forgetEphemeralSession("qchat-blank")).toBe(false);
    blankQuickChat.state.title = "persisted quick chat";
    expect(manager.saveState(blankQuickChat.state)).toBe(true);
    expect(sibling.resume("qchat-blank").state).toMatchObject({
      ephemeral: true,
      title: "persisted quick chat",
    });
  });

  test("a Quick Chat side fork is persisted with a creation proof for its hidden registration", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "proof-parent");
    source.state.project = { projectId: "project-1", mainRootId: "root-1" };
    source.transcript.appendMessage("user", "question");
    source.transcript.appendMessage("assistant", "answer");
    const boundary = source.transcript.appendTurnBoundary();
    Object.assign(source.state, { completedThroughEventId: boundary.id });
    manager.saveState(source.state);
    const proofDir = mkdtempSync(join(tmpdir(), "session-side-fork-root-"));
    try {
      Object.assign(source.state, { cwd: proofDir, workspace: { root: proofDir, kind: "main" } });
      manager.saveState(source.state);
      const forked = manager.fork("proof-parent", {
        targetSessionId: "qchat-proof",
        snapshotMode: "completed",
        ephemeral: true,
        creationProofId: "proof-1",
      });
      const state = new SessionManager(dir).readSessionState("qchat-proof")!;
      expect(existsSync(join(dir, "qchat-proof", "transcript.jsonl"))).toBe(true);
      expect(state).toMatchObject({
        ephemeral: true,
        project: { projectId: "project-1", mainRootId: "root-1" },
        sessionV2CreatedAt: forked.bundle.state.startedAt,
        sessionV2Creation: { id: "proof-1", origin: "desktop", runtime: "native" },
      });
      expect(() =>
        manager.fork("proof-parent", {
          targetSessionId: "side-proof",
          snapshotMode: "completed",
          ephemeral: true,
          creationProofId: "proof-2",
        }),
      ).toThrow(/Only a Quick Chat fork/);
      expect(existsSync(join(dir, "side-proof"))).toBe(false);
    } finally {
      rmSync(proofDir, { recursive: true, force: true });
    }
  });

  test("cuts all paired assistant and tool tail events after the completed cursor", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent-tools");
    source.transcript.appendMessage("user", "stable question");
    source.transcript.appendMessage("assistant", "stable answer");
    const completedBoundary = source.transcript.appendTurnBoundary();
    Object.assign(source.state, { completedThroughEventId: completedBoundary.id });
    manager.saveState(source.state);

    source.transcript.appendMessage("user", "live tool request");
    source.transcript.appendMessage("assistant", [
      { type: "tool_use", id: "live-tool", name: "Read", input: { file_path: "live.ts" } },
    ]);
    source.transcript.appendToolUse("Read", "live-tool", { file_path: "live.ts" });
    source.transcript.appendToolResult("live-tool", "Read", "late result");

    const forked = manager.fork("parent-tools", {
      targetSessionId: "side-tools",
      snapshotMode: "completed",
    } as never);
    const copied = forked.bundle.transcript.getEvents();

    expect(
      copied.filter((event) => event.type === "message").map((event) => event.data.content),
    ).toEqual(["stable question", "stable answer"]);
    expect(copied.some((event) => event.type === "tool_use" || event.type === "tool_result")).toBe(
      false,
    );
  });

  test("replays out-of-order external tool results with their original assistant batch", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "codex/model", "codex", "external-parent");
    const transcript = source.transcript;
    const slow = { type: "tool_use", id: "slow", name: "commandExecution", input: {} } as const;
    const fast = { type: "tool_use", id: "fast", name: "get_goal", input: {} } as const;
    const later = { type: "tool_use", id: "later", name: "commandExecution", input: {} } as const;
    transcript.appendMessage("user", "Inspect the project");
    // Codex can log the first completion before the earlier call's metadata.
    transcript.appendToolUse(fast.name, fast.id, fast.input);
    transcript.appendMessage("assistant", [slow, fast]);
    transcript.appendToolResult(fast.id, fast.name, "goal");
    transcript.appendToolUse(later.name, later.id, later.input);
    transcript.appendMessage("assistant", [later]);
    const partial = transcript.appendToolResult(later.id, later.name, "later output");
    transcript.appendToolUse(slow.name, slow.id, slow.input);
    transcript.appendToolResult(slow.id, slow.name, "slow output");
    const boundary = transcript.appendTurnBoundary();
    source.state.completedThroughEventId = boundary.id;
    manager.saveState(source.state);

    const before = structuredClone(transcript.getEvents());
    const reloaded = new SessionManager(dir);
    const forked = reloaded.fork("external-parent", {
      targetSessionId: "qchat-external",
      snapshotMode: "completed",
      ephemeral: true,
    });
    expect(forked.lineage.throughEventId).toBe(boundary.id);
    expect(forked.bundle.transcript.toMessages()).toEqual([
      { role: "user", content: "Inspect the project" },
      { role: "assistant", content: [slow, fast] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: slow.id, content: "slow output" },
          { type: "tool_result", tool_use_id: fast.id, content: "goal" },
        ],
      },
      { role: "assistant", content: [later] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: later.id, content: "later output" }],
      },
    ]);
    expect(reloaded.resume("external-parent").transcript.getEvents()).toEqual(before);
    expect(() =>
      reloaded.fork("external-parent", {
        targetSessionId: "partial-external",
        throughEventId: partial.id,
      }),
    ).toThrow(SessionError);
    expect(reloaded.exists("partial-external")).toBe(false);
  });

  test("does not move external tool results across a user message", () => {
    const manager = new SessionManager(dir);
    const { transcript } = manager.create("/project", "codex/model", "codex", "late-external");
    transcript.appendMessage("assistant", [
      { type: "tool_use", id: "command", name: "commandExecution", input: {} },
    ]);
    transcript.appendToolUse("commandExecution", "command", {});
    transcript.appendMessage("user", [{ type: "text", text: "New request" }]);
    transcript.appendToolResult("command", "commandExecution", "late output");
    const before = structuredClone(transcript.getEvents());

    expect(() => manager.fork("late-external")).toThrow(SessionError);
    expect(transcript.getEvents()).toEqual(before);
  });

  test("a degraded completed cursor cannot mint a blank Host Quick Chat", () => {
    const manager = new SessionManager(dir);
    const { state, transcript } = manager.create(dir, "model", "provider", "degraded");
    transcript.appendMessage("user", "request before a flush failure");
    Object.assign(state, { status: "completed", completedSnapshotVersion: 1 });
    expect(manager.saveState(state)).toBe(true);
    // The completed marker without its cursor means Core could not persist
    // a trustworthy boundary. Do not use the tail or pretend it is empty.
    expect(() => manager.fork("degraded", {
      targetSessionId: "qchat-host-uncertain",
      creationProofId: "proof",
      ephemeral: true,
      snapshotMode: "completed",
    })).toThrow(/completed snapshot/i);
    expect(existsSync(join(dir, "qchat-host-uncertain"))).toBe(false);
  });

  test("copies no parent events when no completed conversation turn exists", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent-empty");
    source.transcript.appendMessage("user", "first request is still running");

    const forked = manager.fork("parent-empty", {
      targetSessionId: "side-empty",
      snapshotMode: "completed",
    } as never);

    expect(forked.copiedEventCount).toBe(0);
    expect(forked.bundle.transcript.getEvents("message")).toEqual([]);
    expect(forked.lineage.throughEventId).toBeUndefined();
  });

  test("uses the stable tail of a legacy session whose persisted status is completed", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent-legacy");
    source.transcript.appendMessage("user", "legacy completed request");
    source.transcript.appendMessage("assistant", "legacy completed response");
    const legacyTail = source.transcript.appendTurnBoundary();
    source.state.status = "completed";
    manager.saveState(source.state);

    const forked = manager.fork("parent-legacy", {
      targetSessionId: "side-legacy",
      snapshotMode: "completed",
    } as never);

    expect(forked.copiedEventCount).toBe(3);
    expect(forked.lineage.throughEventId).toBe(legacyTail.id);
  });

  test.each(["at tail", "without a message id", "with a delayed archive", "with a newer archive"])(
    "a full fork retains the effect of a legacy reset %s while preserving visible history",
    (order) => {
      const manager = new SessionManager(dir);
      const { transcript } = manager.create("/project", "model", "provider", "parent");
      transcript.appendMessage("user", "private topic", { clientMessageId: "old" });
      const old = transcript.appendMessage("assistant", "private answer");
      transcript.append("session_meta", { externalContextReset: true, privateMetadata: "source" });
      if (order !== "at tail") transcript.appendMessage("user", "new topic");
      if (order === "with a delayed archive")
        transcript.appendRangeArchive({ toClientMessageId: "old", summary: "private summary" });
      if (order === "with a newer archive") {
        transcript.appendMessage("user", "later topic", { clientMessageId: "fresh" });
        transcript.appendRangeArchive({ toClientMessageId: "fresh", summary: "cleared" });
      }
      manager.fork("parent", { targetSessionId: "child" });
      const child = new SessionManager(dir).resume("child").transcript;
      child.appendMessage("user", "continue", { clientMessageId: "continue" });
      const history = JSON.stringify(child.toMessages());
      expect(history).not.toContain("private");
      expect(history.includes("new topic")).toBe(
        order !== "at tail" && order !== "with a newer archive",
      );
      expect(history.includes("later topic")).toBe(order === "with a newer archive");
      expect(history).toContain("continue");
      expect(child.findMessageByClientId("old")?.data.content).toBe("private topic");
      expect(child.getEvents("session_meta")).toHaveLength(1);
      expect(child.getEvents("range_archive")[0]?.data).toEqual({ throughMarker: true });
      expect(JSON.stringify(child.getEvents())).not.toContain("externalContextReset");
      expect(JSON.stringify(child.getEvents())).not.toContain("privateMetadata");
      const next = manager.fork("child").bundle.transcript;
      expect(next.toMessages()).toEqual(child.toMessages());
      expect(next.getEvents("message")).toHaveLength(child.getEvents("message").length);
      const before = manager.fork("parent", { throughEventId: old.id });
      expect(JSON.stringify(before.bundle.transcript.toMessages())).toContain("private topic");
      const messages = child.getEvents("message");
      const picked = selectForkRanges(
        child.getEvents(),
        [{ fromEventId: messages[0]!.id, toEventId: messages.at(-1)!.id }],
        "provider",
      );
      expect(picked.events).toEqual(messages);
    },
  );

  test("skips source-session run receipts in a completed side snapshot", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent-receipts");
    source.transcript.appendMessage("user", "first request", { clientMessageId: "message-1" });
    source.transcript.appendMessage("assistant", "first response");
    source.transcript.appendTurnBoundary();
    source.transcript.appendRunResult("message-1", {
      text: "first response",
      reason: "completed",
      sessionId: "parent-receipts",
      turnCount: 1,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });
    source.transcript.appendMessage("user", "second request", { clientMessageId: "message-2" });
    source.transcript.appendMessage("assistant", "second response");
    const completedBoundary = source.transcript.appendTurnBoundary();
    Object.assign(source.state, {
      status: "completed",
      completedSnapshotVersion: 1,
      completedThroughEventId: completedBoundary.id,
    });
    manager.saveState(source.state);

    const forked = manager.fork("parent-receipts", {
      targetSessionId: "side-receipts",
      snapshotMode: "completed",
      ephemeral: true,
    });

    expect(forked.bundle.transcript.getEvents("run_result")).toEqual([]);
    expect(
      forked.bundle.transcript.getEvents("message").map((event) => event.data.content),
    ).toEqual(["first request", "first response", "second request", "second response"]);
  });

  test("fails closed when the persisted completed cursor is not in the transcript", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent-bad-cursor");
    source.transcript.appendMessage("user", "stable request");
    Object.assign(source.state, { completedThroughEventId: "missing-event" });
    manager.saveState(source.state);

    expect(() =>
      manager.fork("parent-bad-cursor", {
        targetSessionId: "side-bad-cursor",
        snapshotMode: "completed",
      } as never),
    ).toThrow(SessionError);
  });

  test("a fork keeps the parent's memory cursor, which still locates covered events by time", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent");
    source.transcript.appendMessage("user", "already read for memories");
    const covered = source.transcript.appendMessage("assistant", "covered answer");
    const cursor = { v: 1 as const, eventId: covered.id, at: covered.timestamp, closedAt: 1 };
    manager.updateSessionState("parent", { memoryCursor: cursor });

    const forked = manager.fork("parent", { targetSessionId: "forked-child" });

    expect(forked.bundle.state.memoryCursor).toEqual(cursor);
    const copied = forked.bundle.transcript.getEvents("message");
    // New ids, original timestamps: the cursor's time anchor still applies.
    expect(copied.map((event) => event.id)).not.toContain(covered.id);
    expect(copied.every((event) => event.timestamp <= cursor.at)).toBe(true);
  });

  test("does not inherit the parent's active goal or control state", () => {
    const manager = new SessionManager(dir);
    const source = manager.create("/project", "model", "provider", "parent-goal");
    source.transcript.appendMessage("user", "stable request");
    source.transcript.appendMessage("assistant", "stable answer");
    const completedBoundary = source.transcript.appendTurnBoundary();
    Object.assign(source.state, {
      completedThroughEventId: completedBoundary.id,
      activeGoal: { objective: "parent-only goal", setAtMs: 1 },
    });
    manager.saveState(source.state);

    const forked = manager.fork("parent-goal", {
      targetSessionId: "side-goal",
      snapshotMode: "completed",
    } as never);

    expect(forked.bundle.state.activeGoal).toBeUndefined();
    expect(forked.bundle.state.parentSessionId).toBeNull();
  });
});
