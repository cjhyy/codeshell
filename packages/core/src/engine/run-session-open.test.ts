import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../session/session-manager.js";
import { acquireStateLock } from "../session/session-state-file.js";
import { openRunSession, type OpenRunSessionArgs } from "./run-session-open.js";

describe("run session identity claim", () => {
  it("publishes the actual model with the run that wins after a competing opener", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-model-cas-"));
    const manager = new SessionManager(dir),
      competitor = new SessionManager(dir);
    manager.create(dir, "seed", "seed", "shared-model");
    const args: OpenRunSessionArgs = {
      sessionManager: manager,
      options: { sessionId: "shared-model", clientMessageId: "input-a" },
      parsedTask: { text: "owned", images: [], hasImages: false },
      taskText: "owned",
      userMessageContent: "owned",
      cwd: dir,
      sessionKind: "work",
      sessionWorkspaceProfile: undefined,
      llmModel: "model-a",
      llmProvider: "provider-a",
      isSubAgent: false,
      origin: undefined,
      costStore: undefined,
      cachedCompactedMessages: undefined,
      onAgentDirectionsDelivered: undefined,
    };
    const original = manager.startSessionRun.bind(manager);
    let competingRun: string | undefined;
    manager.startSessionRun = (...params) => {
      const other = openRunSession({
        ...args,
        sessionManager: competitor,
        options: { sessionId: "shared-model", clientMessageId: "input-b" },
        llmModel: "model-b",
        llmProvider: "provider-b",
      });
      if (!other.ok) throw new Error("competing run not accepted");
      competingRun = other.opened.runId;
      return original(...params);
    };
    try {
      const result = openRunSession(args);
      if (!result.ok) throw new Error("run not accepted");
      expect(result.opened.previousRunId).toBe(competingRun);
      expect(manager.readSessionState("shared-model")).toMatchObject({
        runId: result.opened.runId,
        model: "model-a",
        provider: "provider-a",
        clientMessageId: "input-a",
        turnSeq: 2,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("updates accepted model metadata while duplicate inputs keep the previous execution identity", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-model-identity-"));
    const manager = new SessionManager(dir);
    const args: OpenRunSessionArgs = {
      sessionManager: manager,
      options: { sessionId: "owned-model-session", clientMessageId: "first" },
      parsedTask: { text: "owned", images: [], hasImages: false },
      taskText: "owned",
      userMessageContent: "owned",
      cwd: dir,
      sessionKind: "work",
      sessionWorkspaceProfile: undefined,
      llmModel: "model-a",
      llmProvider: "provider-a",
      isSubAgent: false,
      origin: undefined,
      costStore: undefined,
      cachedCompactedMessages: undefined,
      onAgentDirectionsDelivered: undefined,
    };
    try {
      expect(openRunSession(args).ok).toBe(true);
      args.options!.clientMessageId = "second";
      args.llmModel = "model-b";
      args.llmProvider = "provider-b";
      expect(openRunSession(args).ok).toBe(true);
      const before = manager.readSessionState("owned-model-session")!;
      expect(before).toMatchObject({ model: "model-b", provider: "provider-b", turnSeq: 2 });
      args.options!.clientMessageId = "first";
      args.llmModel = "must-not-apply";
      expect(openRunSession(args).ok).toBe(false);
      expect(manager.readSessionState("owned-model-session")).toEqual(before);
      expect(
        manager
          .resumeForRun("owned-model-session")
          .transcript.getEvents("message")
          .filter((event) => event.data.role === "user"),
      ).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("lets a local writer release the state lock without recording a second input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-lock-handoff-"));
    const manager = new SessionManager(dir);
    manager.create(dir, "seed", "seed", "handoff");
    let release: (() => void) | undefined;
    const claim = manager.startSessionRun.bind(manager);
    let attempts = 0;
    manager.startSessionRun = (...params) => {
      if (attempts++ === 0) {
        release = acquireStateLock(join(dir, "handoff", "state.json"));
        if (!release) throw Error("Fixture did not acquire the state lock");
        const unlock = release;
        setTimeout(() => {
          unlock();
          release = undefined;
        }, 1);
      }
      return claim(...params);
    };
    try {
      const result = await openRunSession(
        {
          sessionManager: manager,
          options: { sessionId: "handoff", clientMessageId: "stable-input" },
          parsedTask: { text: "hello", images: [], hasImages: false },
          taskText: "hello",
          userMessageContent: "hello",
          cwd: dir,
          sessionKind: "work",
          sessionWorkspaceProfile: undefined,
          llmModel: "model",
          llmProvider: "provider",
          isSubAgent: false,
          origin: undefined,
          costStore: undefined,
          cachedCompactedMessages: undefined,
          onAgentDirectionsDelivered: undefined,
        },
        {},
      );
      expect(result.ok).toBe(true);
      expect(attempts).toBeGreaterThan(1);
      expect(manager.readSessionState("handoff")).toMatchObject({
        turnSeq: 1,
        clientMessageId: "stable-input",
      });
      expect(
        manager
          .resumeForRun("handoff")
          .transcript.getEvents("message")
          .filter((e) => e.data.role === "user"),
      ).toHaveLength(1);
    } finally {
      release?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases a cancelled state-lock waiter with its original reason before claiming a turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-lock-aborted-"));
    const manager = new SessionManager(dir);
    const session = manager.create(dir, "seed", "seed", "cancelled-waiter");
    const release = acquireStateLock(join(dir, "cancelled-waiter", "state.json"))!;
    try {
      const controller = new AbortController();
      const reason = new Error("user cancelled waiting input");
      const pending = manager.startSessionRunWhenAvailable(
        session.state,
        "waiting-run",
        undefined,
        { model: "model", provider: "provider" },
        { signal: controller.signal },
      );
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(manager.readSessionState("cancelled-waiter")?.runId).not.toBe("waiting-run");
    } finally {
      release();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an admission waiting for state storage cannot claim a closed generation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-lock-closed-"));
    const manager = new SessionManager(dir);
    const session = manager.create(dir, "seed", "seed", "closing");
    manager.registerSessionGeneration("closing");
    const release = acquireStateLock(join(dir, "closing", "state.json"))!;
    try {
      const pending = manager.startSessionRunWhenAvailable(
        session.state,
        "run",
        undefined,
        { model: "model", provider: "provider" },
        {},
      );
      manager.incrementSessionGeneration("closing");
      release();
      await expect(pending).rejects.toThrow(/generation_conflict/);
      expect(manager.readSessionState("closing")?.runId).not.toBe("run");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("links an opener with an old resume snapshot to the run it actually replaces", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-session-open-"));
    const manager = new SessionManager(dir);
    const args: OpenRunSessionArgs = {
      sessionManager: manager,
      options: { sessionId: "shared" },
      parsedTask: { text: "work", images: [], hasImages: false },
      taskText: "work",
      userMessageContent: "work",
      cwd: dir,
      sessionKind: "work",
      sessionWorkspaceProfile: undefined,
      llmModel: "test",
      llmProvider: "test",
      isSubAgent: false,
      origin: undefined,
      costStore: undefined,
      cachedCompactedMessages: undefined,
      onAgentDirectionsDelivered: undefined,
    };
    const open = () => {
      const result = openRunSession(args);
      if (!result.ok) throw new Error("run was not opened");
      return result.opened;
    };
    try {
      const initial = open();
      const stale = manager.resumeForRun("shared");
      const competing = open();
      // Represents process A returning from its transcript load after process B
      // has already claimed the next run in the same durable Session.
      manager.resumeForRun = () => stale;
      const latest = open();
      expect(latest.previousRunId).toBe(competing.runId);
      expect(latest.previousRunId).not.toBe(initial.runId);
      expect(manager.readSessionState("shared")).toMatchObject({
        runId: latest.runId,
        status: "active",
        turnSeq: 3,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recomputes the predecessor when a competing opener wins the first CAS", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-session-cas-"));
    const manager = new SessionManager(dir);
    const competitor = new SessionManager(dir);
    const { state } = manager.create(dir, "test", "test", "shared");
    try {
      manager.startSessionRun(state, "initial", "initial-client");
      const originalSave = (manager as any).saveStateAttempt.bind(manager);
      let injected = false;
      (manager as any).saveStateAttempt = (incoming: typeof state) => {
        if (!injected) {
          injected = true;
          competitor.startSessionRun(competitor.resumeForRun("shared").state, "competing");
        }
        return originalSave(incoming);
      };
      expect(manager.startSessionRun(state, "latest", "latest-client")).toBe("competing");
      expect(state).toMatchObject({
        runId: "latest",
        clientMessageId: "latest-client",
        turnSeq: 3,
      });
      expect(manager.readSessionState("shared")).toMatchObject({
        runId: "latest",
        clientMessageId: "latest-client",
        turnSeq: 3,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
