import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Engine } from "./engine.js";
import { LLMClientBase } from "../llm/client-base.js";
import { registerProvider } from "../llm/client-factory.js";
import { Transcript } from "../session/transcript.js";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse, Message } from "../types.js";
import { legacySingleRootWorkspace } from "../workspace/workspace-context.js";
import type { RunBehaviorProfile } from "./run-types.js";

const fakeProvider = "fake-client-message-id";
interface Scenario {
  calls: Message[][];
  requests?: string[];
  beforeReply?: (options: CreateMessageOptions) => Promise<void>;
}
const scenarios = new Map<string, Scenario>();

class FakeClientMessageIdClient extends LLMClientBase {
  protected initClient(): void {}

  async createMessage(options: CreateMessageOptions): Promise<LLMResponse> {
    const scenario = scenarios.get(this.model);
    if (!scenario) throw new Error(`missing fake scenario: ${this.model}`);
    scenario.requests?.push(
      JSON.stringify([options.systemPrompt, options.messages, options.tools]),
    );
    if ((options.tools?.length ?? 0) > 0) {
      scenario.calls.push(options.messages.map((message) => ({ ...message })));
      await scenario.beforeReply?.(options);
    }
    this.recordUsage({ promptTokens: 1, completionTokens: 1, totalTokens: 2 }, options);
    return {
      text: `ok ${scenario.calls.length}`,
      toolCalls: [],
      stopReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}

registerProvider(fakeProvider, FakeClientMessageIdClient);

function makeEngine(behaviorProfiles?: RunBehaviorProfile[]): {
  engine: Engine;
  dir: string;
  scenario: Scenario;
  model: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "engine-client-message-id-"));
  const model = `${fakeProvider}-${Date.now()}-${Math.random()}`;
  const scenario: Scenario = { calls: [] };
  scenarios.set(model, scenario);
  const engine = new Engine({
    llm: { provider: fakeProvider, model, apiKey: "test" } as never,
    cwd: dir,
    sessionStorageDir: join(dir, "sessions"),
    headless: true,
    behaviorProfiles,
  });
  (engine as any).hooks.clear();
  return { engine, dir, scenario, model };
}

function countExactText(messages: Message[], text: string): number {
  return messages.filter((message) => message.role === "user" && message.content === text).length;
}

describe("Engine clientMessageId submit idempotency", () => {
  it("replays completed keys outside the native archive window without changing the active context", async () => {
    const behavior = {
      id: "receipt-archive",
      transcriptReplay: "after-archive",
      disableMemoryPipeline: true,
    } as const;
    const { engine: a, dir, model, scenario } = makeEngine([behavior]);
    scenario.requests = [];
    const b = new Engine({
      llm: { provider: fakeProvider, model, apiKey: "synthetic" } as never,
      cwd: dir,
      sessionStorageDir: join(dir, "sessions"),
      headless: true,
      behaviorProfiles: [behavior],
    });
    b.getHookRegistry().clear();
    const sessionId = "receipt-window";
    const options = {
      sessionId,
      behaviorMode: behavior.id,
      profileChoice: { kind: "none" },
      sandboxMode: "off",
    } as const;
    const workspaceContext = legacySingleRootWorkspace(dir);
    const project = {
      projectId: workspaceContext.projectId,
      mainRootId: workspaceContext.sessionMainRootId,
    };
    const manager = a.getSessionManager();
    const folder = join(dir, "sessions", sessionId);
    const file = join(folder, "transcript.jsonl");
    const audit = () => {
      const state = manager.readSessionState(sessionId)!;
      const full = manager.resume(sessionId).transcript;
      const bytes = readFileSync(file);
      const digest = (contents: Buffer | string) =>
        createHash("sha256").update(contents).digest("hex");
      return {
        runId: state.runId,
        turnSeq: state.turnSeq,
        completedThrough: state.completedThroughEventId,
        summary: state.summary,
        project: state.project,
        sessionBrief: state.sessionBrief,
        pending: existsSync(join(folder, "run-input.pending.json")),
        bytes: bytes.length,
        transcriptSha: digest(bytes),
        stateSha: digest(readFileSync(join(folder, "state.json"))),
        keys: full.getEvents("message").flatMap(({ data }) => data.clientMessageId ?? []),
        receipts: full.getEvents("run_result").map(({ data }) => data.clientMessageId),
        requests: scenario.requests!.map(digest),
      };
    };

    try {
      const old = await a.run("ARCHIVED_REQUEST", { ...options, clientMessageId: "old" });
      expect(old.reason).toBe("completed");
      const transcript = manager.resume(sessionId).transcript;
      const sample = "x".repeat(1024 * 1024);
      for (let i = 0; i < 33; i++) transcript.appendError("synthetic audit padding", { sample });
      transcript.sync();
      const live = await a.run("ACTIVE_REQUEST", {
        ...options,
        clientMessageId: "live",
        archiveBeforeCurrentTurn: { summary: "ONLY_ARCHIVE_SUMMARY" },
      });
      expect(live.reason).toBe("completed");
      const initial = audit();
      const active = Transcript.loadContextFromFile(file);
      expect(initial.bytes).toBeGreaterThan(32 * 1024 * 1024);
      expect(initial.turnSeq).toBe(2);
      expect(initial.summary).toBe("ARCHIVED_REQUEST");
      expect(initial.project).toBeUndefined();
      expect(initial.sessionBrief).toBeUndefined();
      expect(initial.keys).toEqual(["old", "live"]);
      expect(initial.receipts).toEqual(["old", "live"]);
      expect(active.findLastEvent((event) => event.id === initial.completedThrough)).toBeDefined();
      expect(active.hasClientMessageId("old")).toBe(false);
      expect(manager.resume(sessionId).transcript.findRunResultByClientMessageId("old")).toEqual(old);
      const replayMetadata = { workspaceContext, sessionBrief: "REPLAY_BRIEF" };
      expect(
        await b.run("ACTIVE_REQUEST", { ...options, ...replayMetadata, clientMessageId: "live" }),
      ).toEqual({
        ...live,
        replayed: true,
      });
      expect(audit()).toEqual(initial);
      const replayed = await b.run("ARCHIVED_REQUEST", {
        ...options,
        ...replayMetadata,
        clientMessageId: "old",
      });
      const after = audit();
      expect(after).toEqual(initial);
      expect(replayed).toEqual({ ...old, replayed: true });
      replayed.usage.totalTokens = 0;
      expect(await a.run("ARCHIVED_REQUEST", { ...options, clientMessageId: "old" })).toEqual({
        ...old,
        replayed: true,
      });
      expect(audit()).toEqual(initial);

      const next = await a.run("NEW_REQUEST", {
        ...options,
        workspaceContext,
        sessionBrief: "NEW_BRIEF",
        clientMessageId: "next",
      });
      expect(next.reason).toBe("completed");
      const final = audit();
      expect(final.turnSeq).toBe(3);
      expect(final.runId).not.toBe(initial.runId);
      expect(final.project).toEqual(project);
      expect(final.summary).toBe(initial.summary);
      expect(final.sessionBrief).toBe("NEW_BRIEF");
      expect(final.keys).toEqual(["old", "live", "next"]);
      expect(final.receipts).toEqual(["old", "live", "next"]);
      expect(scenario.calls).toHaveLength(3);
      const input = JSON.stringify(scenario.calls[2]);
      expect(input).toContain("ONLY_ARCHIVE_SUMMARY");
      expect(input).toContain("ACTIVE_REQUEST");
      expect(input).toContain(live.text);
      expect(input).toContain("NEW_REQUEST");
      expect(input).not.toContain("ARCHIVED_REQUEST");
    } finally {
      await a.dispose();
      await b.dispose();
      scenarios.delete(model);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["boundary-id", "truncated-prefix", "truncate-after-load"] as const)(
    "keeps rejecting new inputs until a persistent replay proof is restored (%s)",
    async (fault) => {
      const behavior = { id: "replay-fixture", disableMemoryPipeline: true };
      const { engine: a, dir, model, scenario } = makeEngine([behavior]);
      scenario.requests = [];
      const peer = () => {
        const engine = new Engine({
          llm: { provider: fakeProvider, model, apiKey: "synthetic" } as never,
          cwd: dir,
          sessionStorageDir: join(dir, "sessions"),
          headless: true,
          behaviorProfiles: [behavior],
        });
        engine.getHookRegistry().clear();
        return engine;
      };
      const b = peer();
      const cold = peer();
      const sessionId = "replay-proof";
      const options = { sessionId, sandboxMode: "off", behaviorMode: behavior.id } as const;
      const manager = a.getSessionManager();
      const claim = manager.startSessionRunWhenAvailable.bind(manager);
      const folder = join(dir, "sessions", sessionId);
      const file = join(folder, "transcript.jsonl");
      const snapshot = () => {
        const entry = manager.list().find((item) => item.sessionId === sessionId)!;
        return {
          state: readFileSync(join(folder, "state.json"), "utf8"),
          raw: readFileSync(file, "utf8"),
          summary: entry.summary,
          preview: entry.preview,
          pending: existsSync(join(folder, "run-input.pending.json")),
          requests: scenario.requests!.length,
        };
      };
      const rejected = "REPLAY_PROOF_DRAFT";
      const waitingKey = "unaccepted-key";
      let proof: { through: string; runId: string; transcript: string };
      let broken: ReturnType<typeof snapshot>;
      const win = async () => {
        expect(
          (await b.run("PROVEN_WINNER", { ...options, clientMessageId: "winner-key" })).reason,
        ).toBe("completed");
        const state = manager.readSessionState(sessionId)!;
        expect(state.turnSeq).toBe(2);
        proof = {
          through: state.completedThroughEventId!,
          runId: state.runId!,
          transcript: readFileSync(file, "utf8"),
        };
        expect(proof.transcript).toContain(proof.through);
      };
      try {
        await a.run("PROVEN_SEED", options);
        const prefix = readFileSync(file, "utf8");
        if (fault === "truncate-after-load") await win();
        manager.startSessionRunWhenAvailable = async (...args) => {
          if (fault !== "truncate-after-load") await win();
          if (fault === "boundary-id") {
            manager.updateSessionState(sessionId, {
              completedThroughEventId: "missing-fixture-boundary",
            });
          } else {
            writeFileSync(file, prefix);
          }
          broken = snapshot();
          return claim(...args);
        };
        await expect(
          a.run(rejected, { ...options, clientMessageId: waitingKey }),
        ).rejects.toMatchObject({
          details: { retryable: true },
        });
        manager.startSessionRunWhenAvailable = claim;
        expect(snapshot()).toEqual(broken!);
        for (const engine of [a, cold]) {
          for (const clientMessageId of [waitingKey, waitingKey, "another-key", undefined]) {
            await expect(
              engine.run(rejected, { ...options, clientMessageId }),
            ).rejects.toMatchObject({
              details: { previousRunId: proof!.runId, retryable: true },
            });
            expect(snapshot()).toEqual(broken!);
          }
        }
        const trans = manager.resume(sessionId).transcript;
        expect(trans.hasClientMessageId(waitingKey)).toBe(false);
        expect(trans.hasClientMessageId("another-key")).toBe(false);
        expect(broken!.raw).not.toContain(rejected);
        if (fault === "boundary-id") {
          const replay = await cold.run("return accepted receipt", {
            ...options,
            clientMessageId: "winner-key",
          });
          expect(replay.replayed).toBe(true);
          expect(snapshot()).toEqual(broken!);
          manager.updateSessionState(sessionId, { completedThroughEventId: proof!.through });
        } else {
          writeFileSync(file, proof!.transcript);
        }
        const result = await a.run(rejected, { ...options, clientMessageId: waitingKey });
        expect(result.reason).toBe("completed");
        expect(await cold.run(rejected, { ...options, clientMessageId: waitingKey })).toEqual({
          ...result,
          replayed: true,
        });
        expect(manager.readSessionState(sessionId)?.turnSeq).toBe(3);
        expect(scenario.calls).toHaveLength(3);
        const expected = ["PROVEN_SEED", "PROVEN_WINNER", rejected];
        expect(
          scenario.calls[2]!.filter(
            ({ role, content }) => role === "user" && expected.includes(String(content)),
          ).map(({ content }) => content),
        ).toEqual(expected);
        expect(
          scenario.calls[2]!.filter(
            ({ role, content }) => role === "assistant" && JSON.stringify(content).includes("ok 2"),
          ),
        ).toHaveLength(1);
        expect(
          cold
            .getSessionManager()
            .resume(sessionId)
            .transcript.getEvents("message")
            .filter(({ data }) => data.role === "user" && !data.injected)
            .map(({ data }) => data.content),
        ).toEqual(expected);
      } finally {
        manager.startSessionRunWhenAvailable = claim;
        await a.dispose();
        await b.dispose();
        await cold.dispose();
        scenarios.delete(model);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["different-key", "no-key", "same-key", "different-choice", "unproven-history"] as const)(
    "uses the completed predecessor that wins between replay and admission (%s)",
    async (mode) => {
      const { engine: a, dir, scenario, model } = makeEngine();
      const b = new Engine({
        llm: { provider: fakeProvider, model, apiKey: "test" } as never,
        cwd: dir,
        sessionStorageDir: join(dir, "sessions"),
        headless: true,
      });
      b.getHookRegistry().clear();
      const sessionId = "interleaved-admission";
      const sandboxMode = "off" as const;
      const none = { kind: "none" } as const;
      const manager = a.getSessionManager();
      const claim = manager.startSessionRunWhenAvailable.bind(manager);
      const seed = "FIRST_INPUT";
      const winner = "WINNING_INPUT";
      const waiter = "WAITING_INPUT";
      let winnerBoundary: string | undefined;
      try {
        await a.run(seed, { sessionId, sandboxMode, profileChoice: none });
        manager.startSessionRunWhenAvailable = async (...args) => {
          const result = await b.run(winner, {
            sessionId,
            sandboxMode,
            clientMessageId: "winning-key",
            profileChoice: none,
          });
          expect(result.reason).toBe("completed");
          const state = manager.readSessionState(sessionId)!;
          expect(state.turnSeq).toBe(2);
          winnerBoundary = state.completedThroughEventId;
          if (mode === "different-choice")
            manager.setSessionProfileChoice(sessionId, { kind: "inherit" });
          if (mode === "unproven-history") {
            manager.updateSessionState(sessionId, {
              completedThroughEventId: "unavailable-completed-event",
            });
          }
          return claim(...args);
        };
        const waiting = a.run(waiter, {
          sessionId,
          sandboxMode,
          profileChoice: none,
          clientMessageId:
            mode === "no-key" ? undefined : mode === "same-key" ? "winning-key" : "waiting-key",
        });
        if (mode === "different-choice") {
          await expect(waiting).rejects.toThrow(/profile choice changed/);
        } else if (mode === "unproven-history") {
          await expect(waiting).rejects.toMatchObject({ details: { retryable: true } });
        } else {
          const result = await waiting;
          expect(result.reason).toBe("completed");
          expect(result.replayed).toBe(mode === "same-key" ? true : undefined);
        }
        const accepted = mode === "different-key" || mode === "no-key";
        expect(scenario.calls).toHaveLength(accepted ? 3 : 2);
        expect(countExactText(scenario.calls[1]!, waiter)).toBe(0);
        const expected = accepted ? [seed, winner, waiter] : [seed, winner];
        const transcript = manager.resume(sessionId).transcript;
        expect(
          transcript
            .getEvents("message")
            .filter((e) => e.data.role === "user" && !e.data.injected)
            .map((e) => e.data.content),
        ).toEqual(expected);
        expect(manager.readSessionState(sessionId)?.turnSeq).toBe(expected.length);
        if (mode === "unproven-history")
          expect(transcript.hasClientMessageId("waiting-key")).toBe(false);
        if (accepted) {
          const wire = scenario.calls[2]!;
          expect(
            wire
              .filter((m) => m.role === "user" && expected.includes(String(m.content)))
              .map((m) => m.content),
          ).toEqual(expected);
          const assistant = wire
            .filter((m) => m.role === "assistant")
            .map((m) => JSON.stringify(m.content));
          expect(assistant.filter((m) => m.includes("ok 2"))).toHaveLength(1);
        }
        if (mode === "unproven-history") {
          expect(winnerBoundary).toBeDefined();
          manager.startSessionRunWhenAvailable = claim;
          manager.updateSessionState(sessionId, { completedThroughEventId: winnerBoundary });
          const retry = await a.run("EXPLICIT_RETRY", {
            sessionId,
            sandboxMode,
            profileChoice: none,
            clientMessageId: "waiting-key",
          });
          expect(retry.reason).toBe("completed");
          expect(countExactText(scenario.calls[2]!, winner)).toBe(1);
          expect(countExactText(scenario.calls[2]!, waiter)).toBe(0);
          expect(countExactText(scenario.calls[2]!, "EXPLICIT_RETRY")).toBe(1);
        }
      } finally {
        manager.startSessionRunWhenAvailable = claim;
        await a.dispose();
        await b.dispose();
        scenarios.delete(model);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("reports an accepted input without a saved result as incomplete and permits a fresh intent", async () => {
    const { engine, dir, scenario, model } = makeEngine();
    await engine.dispose();
    const child = Bun.spawn(
      [
        process.execPath,
        fileURLToPath(
          new URL("../../../../tests/fixtures/client-message-crash.ts", import.meta.url),
        ),
        dir,
        model,
      ],
      { env: process.env, stdout: "ignore", stderr: "pipe" },
    );
    let restarted: Engine | undefined;
    try {
      const ready = join(dir, "crash-ready.json"),
        deadline = Date.now() + 15000;
      while (!existsSync(ready)) {
        if (Date.now() > deadline || child.exitCode !== null) {
          child.kill("SIGKILL");
          await child.exited;
          throw new Error(
            "Crash fixture did not enter provider: " + (await new Response(child.stderr).text()),
          );
        }
        await new Promise((done) => setTimeout(done, 5));
      }
      expect(JSON.parse(readFileSync(ready, "utf8")).pid).toBe(child.pid);
      const transcriptPath = join(dir, "sessions", "s-incomplete", "transcript.jsonl");
      const interruptedTranscript = readFileSync(transcriptPath, "utf8");
      expect(interruptedTranscript).toContain("accepted-input");
      expect(interruptedTranscript).not.toContain('"type":"run_result"');
      child.kill("SIGKILL");
      await child.exited;
      restarted = new Engine({
        llm: { provider: fakeProvider, model, apiKey: "test" } as never,
        cwd: dir,
        sessionStorageDir: join(dir, "sessions"),
        headless: true,
      });
      restarted.getHookRegistry().clear();
      const replayed = await restarted.run("do recoverable work", {
        sessionId: "s-incomplete",
        cwd: dir,
        clientMessageId: "accepted-input",
      });
      expect(replayed.reason).toBe("replay_incomplete");
      expect(replayed.text).toContain("no final result was saved");
      expect(scenario.calls).toHaveLength(0);
      expect(readFileSync(transcriptPath, "utf8")).toBe(interruptedTranscript);
      const recovered = await restarted.run("do recoverable work", {
        sessionId: "s-incomplete",
        cwd: dir,
        clientMessageId: "fresh-attempt",
      });
      expect(recovered.reason).toBe("completed");
      expect(recovered.text).toBe("ok 1");
      expect(scenario.calls).toHaveLength(1);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      await restarted?.dispose();
      scenarios.delete(model);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replays a duplicate submit result after an engine restart", async () => {
    const { engine, dir, scenario, model } = makeEngine();
    try {
      const first = await engine.run("do once", {
        sessionId: "s-submit-id",
        cwd: dir,
        clientMessageId: "client-submit-1",
      });
      const restarted = new Engine({
        llm: { provider: fakeProvider, model, apiKey: "test" } as never,
        cwd: dir,
        sessionStorageDir: join(dir, "sessions"),
        headless: true,
      });
      (restarted as any).hooks.clear();
      const replayed = await restarted.run("do once retry", {
        sessionId: "s-submit-id",
        cwd: dir,
        clientMessageId: "client-submit-1",
      });

      expect(scenario.calls).toHaveLength(1);
      expect(countExactText(scenario.calls[0]!, "do once")).toBe(1);
      expect(countExactText(scenario.calls[0]!, "do once retry")).toBe(0);
      expect(first.replayed).toBeUndefined();
      expect(replayed).toEqual({ ...first, replayed: true });
    } finally {
      scenarios.delete(model);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps distinct submits that do not provide a clientMessageId", async () => {
    const { engine, dir, scenario, model } = makeEngine();
    try {
      await engine.run("first without id", { sessionId: "s-submit-no-id", cwd: dir });
      await engine.run("second without id", { sessionId: "s-submit-no-id", cwd: dir });

      expect(scenario.calls).toHaveLength(2);
      expect(countExactText(scenario.calls[1]!, "first without id")).toBe(1);
      expect(countExactText(scenario.calls[1]!, "second without id")).toBe(1);
    } finally {
      scenarios.delete(model);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
