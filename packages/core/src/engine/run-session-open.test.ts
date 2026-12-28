import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "../session/session-manager.js";
import { acquireStateLock } from "../session/session-state-file.js";
import { openRunSession, type OpenRunSessionArgs } from "./run-session-open.js";

describe("run session identity claim", () => {
  it("publishes a new Session summary only with its first accepted input", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-input-summary-"));
    const sessionId = "first-claim";
    const manager = new SessionManager(dir);
    const args: OpenRunSessionArgs = {
      sessionManager: manager,
      options: { sessionId, clientMessageId: "first-key" },
      parsedTask: { text: "Rejected draft", images: [], hasImages: false },
      projectTrusted: false,
      taskText: "Rejected draft",
      userMessageContent: "Rejected draft",
      cwd: dir,
      sessionKind: "work",
      llmModel: "model",
      llmProvider: "provider",
      isSubAgent: false,
      origin: undefined,
      costStore: undefined,
      cachedCompactedMessages: undefined,
      onAgentDirectionsDelivered: undefined,
    };
    try {
      expect(() =>
        openRunSession({
          ...args,
          profileBinding: {
            expected: undefined,
            assertAvailable() {
              throw new Error("unavailable");
            },
          },
        }),
      ).toThrow("unavailable");
      const cold = new SessionManager(dir);
      expect(cold.readSessionState(sessionId)?.summary).toBeUndefined();
      expect(cold.readSessionState(sessionId)?.projectTrusted).toBeUndefined();
      expect(cold.resume(sessionId).transcript.hasClientMessageId("first-key")).toBe(false);
      expect(
        openRunSession({
          ...args,
          sessionManager: cold,
          taskText: "Accepted draft",
          userMessageContent: "Accepted draft",
        }).ok,
      ).toBe(true);
      expect(new SessionManager(dir).readSessionState(sessionId)?.summary).toBe("Accepted draft");
      expect(new SessionManager(dir).readSessionState(sessionId)?.projectTrusted).toBe(false);
      for (const projectTrusted of [undefined, true]) {
        expect(
          openRunSession({
            ...args,
            projectTrusted,
            options: { sessionId, clientMessageId: String(projectTrusted) },
          }).ok,
        ).toBe(true);
        expect(new SessionManager(dir).readSessionState(sessionId)?.projectTrusted).toBe(
          projectTrusted ? undefined : false,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a durably claimed input if transcript publication was interrupted", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-input-recovery-"));
    try {
      const manager = new SessionManager(dir);
      const { state, transcript } = manager.create(dir, "model", "provider", "recover-input");
      const event = transcript.prepareMessage("user", "durably claimed", {
        clientMessageId: "key",
      });
      transcript.appendClaimedInput = () => {
        throw new Error("fixture publication interruption");
      };
      expect(() =>
        manager.startSessionRun(
          state,
          event.id,
          "key",
          undefined,
          undefined,
          undefined,
          { expected: undefined, requested: { kind: "none" } },
          { transcript, event },
        ),
      ).toThrow("fixture publication interruption");
      const restarted = new SessionManager(dir);
      expect(restarted.readSessionState("recover-input")).toMatchObject({
        runId: event.id,
        turnSeq: 1,
        profileChoice: { kind: "none" },
      });
      expect(restarted.resume("recover-input").transcript.findMessageByClientId("key")).toEqual(
        event,
      );
      expect(restarted.resume("recover-input").transcript.getEvents("message")).toEqual([event]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const clientMessageId of ["retry-key", undefined]) {
    it(`hides an unclaimed input across contention, reopen and retry (${clientMessageId})`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "run-profile-wait-"));
      const manager = new SessionManager(dir);
      const other = new SessionManager(dir);
      const sessionId = "race";
      const { state } = manager.create(dir, "model", "provider", sessionId);
      manager.setSessionProfileChoice(sessionId, { kind: "profile", name: "jade" });
      manager.startSessionRun(state, "seed");
      const args: OpenRunSessionArgs = {
        sessionManager: manager,
        options: { sessionId, clientMessageId },
        parsedTask: { text: "contended input", images: [], hasImages: false },
        taskText: "contended input",
        userMessageContent: "contended input",
        cwd: dir,
        sessionKind: "work",
        profileBinding: {
          expected: { kind: "profile", name: "jade" },
          requested: { kind: "none" },
        },
        llmModel: "model",
        llmProvider: "provider",
        isSubAgent: false,
        origin: undefined,
        costStore: undefined,
        cachedCompactedMessages: undefined,
        onAgentDirectionsDelivered: undefined,
      };
      const release = acquireStateLock(join(dir, sessionId, "state.json"))!;
      try {
        const pending = openRunSession(args, {});
        const during = other.resume(sessionId).transcript.getEvents("message");
        release();
        const winner = { kind: "profile", name: "amber" } as const;
        other.setSessionProfileChoice(sessionId, winner);
        await expect(pending).rejects.toThrow(/profile choice changed/);
        expect(during).toEqual([]);
        const restarted = new SessionManager(dir);
        expect(restarted.readSessionState(sessionId)).toMatchObject({
          runId: "seed",
          turnSeq: 1,
          profileChoice: winner,
        });
        expect(restarted.resume(sessionId).transcript.getEvents("message")).toEqual([]);
        const retry = await openRunSession(
          {
            ...args,
            sessionManager: restarted,
            profileBinding: { expected: winner, requested: { kind: "none" } },
          },
          {},
        );
        expect(retry.ok).toBe(true);
        expect(restarted.resume(sessionId).transcript.getEvents("message")).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("will not replace a profile selection that changed during run admission", () => {
    const dir = mkdtempSync(join(tmpdir(), "run-profile-claim-"));
    const manager = new SessionManager(dir);
    try {
      const { state } = manager.create(dir, "seed", "seed", "profile-claim");
      manager.setSessionProfileChoice("profile-claim", { kind: "none" });
      const latest = manager.readSessionState("profile-claim");
      expect(() =>
        manager.startSessionRun(state, "stale-run", undefined, undefined, undefined, undefined, {
          expected: undefined,
          requested: { kind: "profile", name: "designer" },
        }),
      ).toThrow(/profile choice changed/);
      expect(manager.readSessionState("profile-claim")).toEqual(latest);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
