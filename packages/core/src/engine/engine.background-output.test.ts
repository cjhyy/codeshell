import { installLocalNetworkGuard } from "../../../../scripts/runtime-cost-smoke-isolation.mjs";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateMessageOptions } from "../llm/types.js";
import type { LLMResponse, StreamEvent } from "../types.js";
import type { EngineRunOptions } from "./run-types.js";

// Install confinement before evaluating Core. All provider calls below are
// scripted locally; no fixture server listens at this exact allowed origin.
const originalFetch = globalThis.fetch;
const originalHttp = [http.request, http.get, https.request, https.get];
const guardMarker = Symbol.for("codeshell.cost-smoke.network-guard");
const previousGuardMarker = Object.getOwnPropertyDescriptor(globalThis, guardMarker);
installLocalNetworkGuard("http://127.0.0.1:9");
// The shard shares one process, so the guard must not outlive this file.
afterAll(() => {
  globalThis.fetch = originalFetch;
  [http.request, http.get, https.request, https.get] = originalHttp;
  if (previousGuardMarker) Object.defineProperty(globalThis, guardMarker, previousGuardMarker);
  else delete (globalThis as any)[guardMarker];
  syncBuiltinESMExports();
});
const [
  { Engine },
  { LLMClientBase },
  { registerProvider },
  { readOutputJournal },
  { AgentHeartbeatPinger },
  { asyncAgentRegistry },
  { buildNotificationMessage, notificationQueue },
  { initialToolsFixtureModule },
] = await Promise.all([
  import("./engine.js"),
  import("../llm/client-base.js"),
  import("../llm/client-factory.js"),
  import("../session/output-journal.js"),
  import("../tool-system/builtin/agent-heartbeat.js"),
  import("../tool-system/builtin/agent-registry.js"),
  import("../tool-system/builtin/agent-notifications.js"),
  import("./initial-tools-preset.fixture.js"),
]);

const CHILD_TASK = "OFFLINE_LATE_CHILD: inspect the fixture after the parent has yielded.";
const SIBLING_TASK = "OFFLINE_FOREGROUND_SIBLING: finish immediately.";
const LATE_TEXT = "Late child detail after the parent completion boundary.";
const FINAL_RESULT = "Verified result: the offline document contains one new row.";
const SIBLING_RESULT = "Foreground sibling check passed.";
const FOREGROUND_RESULT = "The next foreground request completed.";
const PROFILE = "background-output-fixture";
const DEADLINE_MS = 5_000;
let providerSequence = 0;
let previousThreshold: string | undefined;

beforeEach(() => {
  previousThreshold = process.env.CODE_SHELL_AGENT_BG_MS;
  asyncAgentRegistry.reset();
  notificationQueue.reset();
});

afterEach(() => {
  if (previousThreshold === undefined) delete process.env.CODE_SHELL_AGENT_BG_MS;
  else process.env.CODE_SHELL_AGENT_BG_MS = previousThreshold;
  asyncAgentRegistry.reset();
  notificationQueue.reset();
});

function deferred(label: string) {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return {
    resolve,
    async wait(signal?: AbortSignal): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          promise,
          new Promise<never>((_done, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Timed out waiting for ${label}`)),
              DEADLINE_MS,
            );
          }),
          new Promise<never>((_done, reject) => {
            onAbort = () => reject(new DOMException(`Aborted ${label}`, "AbortError"));
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await Bun.sleep(5);
  }
}

function harness(options: { explicit: boolean; foregroundSibling?: boolean }) {
  process.env.CODE_SHELL_AGENT_BG_MS = options.explicit ? "0" : "20";
  const directory = mkdtempSync(join(tmpdir(), "engine-background-output-"));
  const sessions = join(directory, "sessions");
  const fixturePath = join(directory, "document.txt");
  writeFileSync(fixturePath, "one new row\n");
  const provider = `engine-background-output-${++providerSequence}`;
  const childEntered = deferred("the actual child provider request");
  const childRelease = deferred("late child output release");
  const parentEntered = deferred("the next foreground provider request");
  const parentRelease = deferred("the next foreground result release");
  const events: StreamEvent[] = [];
  const runs: Array<Promise<unknown>> = [];
  let parentRequests = 0;
  let holdNextParent = false;

  class Provider extends LLMClientBase {
    protected initClient(): void {}

    async createMessage(request: CreateMessageOptions): Promise<LLMResponse> {
      const usage = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };
      const respond = (text: string, toolCalls: LLMResponse["toolCalls"] = []): LLMResponse => {
        request.onChunk?.({ type: "text", text });
        this.recordUsage(usage, request);
        return { text, toolCalls, stopReason: toolCalls.length ? "tool_use" : "stop", usage };
      };
      // Session titles and other auxiliary work must remain local too, without
      // consuming one of the actual parent/child conversation steps.
      if (!request.stream || request.requestVisible === false) return respond("Offline fixture");

      if (request.tools?.some((tool) => tool.name === "Agent")) {
        parentRequests += 1;
        if (parentRequests === 1) {
          const toolCalls: LLMResponse["toolCalls"] = [
            {
              id: "launch-late-child",
              toolName: "Agent",
              args: {
                prompt: CHILD_TASK,
                description: "Late document check",
                max_turns: 3,
                ...(options.explicit ? { run_in_background: true } : {}),
              },
            },
          ];
          if (options.foregroundSibling) {
            toolCalls.push({
              // With a one-turn budget the first response is a forced budget summary.
              id: "launch-foreground-sibling",
              toolName: "Agent",
              args: { prompt: SIBLING_TASK, description: "Foreground sibling", max_turns: 2 },
            });
          }
          return respond("Starting the document check.", toolCalls);
        }
        if (holdNextParent) {
          holdNextParent = false;
          parentEntered.resolve();
          await parentRelease.wait(request.signal);
          return respond(FOREGROUND_RESULT);
        }
        expect(JSON.stringify(request.messages)).toContain(FINAL_RESULT);
        return respond(FINAL_RESULT);
      }

      const messages = JSON.stringify(request.messages);
      if (messages.includes(SIBLING_TASK)) return respond(SIBLING_RESULT);
      expect(messages).toContain(CHILD_TASK);
      if (!messages.includes('"tool_use_id":"late-child-read"')) {
        childEntered.resolve();
        await childRelease.wait(request.signal);
        return respond(LATE_TEXT, [
          { id: "late-child-read", toolName: "Read", args: { file_path: fixturePath } },
        ]);
      }
      expect(messages).toContain("one new row");
      return respond(FINAL_RESULT);
    }
  }

  registerProvider(provider, Provider);
  const engine = new Engine({
    llm: { provider, model: "offline-fixture", apiKey: "synthetic" } as never,
    modules: [initialToolsFixtureModule(["Agent", "Read"])],
    enabledBuiltinTools: ["Agent", "Read"],
    cwd: directory,
    sessionStorageDir: sessions,
    settingsScope: "isolated",
    customSystemPrompt: "Use the locally scripted fixture tools and report their actual results.",
    permissionMode: "bypassPermissions",
    mcpServers: {},
    maxTurns: 5,
    headless: false,
    behaviorProfiles: [
      {
        id: PROFILE,
        disableSessionTitle: true,
        disableHooks: true,
        disableInstructions: true,
        disableMemoryContext: true,
        disableCapabilityContext: true,
        disableSourcesContext: true,
        disableMcp: true,
      },
    ],
  });
  engine.getHookRegistry().clear();

  const run = (task: string, runOptions: EngineRunOptions = {}) => {
    const running = engine.run(task, {
      ...runOptions,
      behaviorMode: PROFILE,
      onStream: (event) => {
        events.push(event);
        runOptions.onStream?.(event);
      },
    });
    runs.push(running);
    return running;
  };
  const state = (sessionId: string) => engine.getSessionManager().readSessionState(sessionId);
  const childId = () => {
    const started = events.find(
      (event) => event.type === "agent_start" && event.description === "Late document check",
    );
    expect(started?.agentId).toEqual(expect.any(String));
    return started!.agentId!;
  };
  const parentTerminals = () =>
    events.filter((event) => event.type === "turn_complete" && !event.agentId);

  return {
    engine,
    sessions,
    events,
    run,
    state,
    childId,
    childEntered,
    childRelease,
    parentEntered,
    parentRelease,
    parentTerminals,
    parentRequests: () => parentRequests,
    holdNextParent: () => {
      holdNextParent = true;
    },
    async close() {
      // Release both gates even if an assertion failed. The real detached child
      // must settle before its registry or session directory can be removed.
      childRelease.resolve();
      parentRelease.resolve();
      await until(() => asyncAgentRegistry.runningCount() === 0, "detached child cleanup");
      await Promise.allSettled(runs);
      await engine.dispose();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

type Harness = ReturnType<typeof harness>;

function waitForChildResult(h: Harness, sessionId: string, label: string) {
  const agentId = h.childId();
  return until(
    () =>
      notificationQueue
        .getSnapshot(sessionId)
        .some(
          (item) =>
            item.kind === "result" &&
            item.delivery === "idle-drain" &&
            item.from.agentId === agentId,
        ),
    label,
  );
}

function assertLateOutput(h: Harness, sessionId: string, parentBoundary: string) {
  expect(h.state(sessionId)?.outputRecoveryIncomplete).not.toBe(true);
  const page = readOutputJournal(h.sessions, sessionId, { after: parentBoundary, maxFrames: 512 });
  expect(page.status).toBe("ok");
  expect(page.complete).toBe(true);
  const late = page.frames.find(
    (frame) => frame.event?.type === "text_delta" && frame.event.text === LATE_TEXT,
  );
  expect(late).toBeDefined();
  expect(late!.event!.agentId).toBe(h.childId());
  const childEvents = page.frames
    .filter((frame) => frame.event?.agentId === h.childId())
    .map((frame) => frame.event!);
  expect(childEvents.map((event) => event.type)).toEqual(
    expect.arrayContaining(["tool_use_start", "tool_result", "turn_complete", "agent_end"]),
  );
  expect(childEvents.find((event) => event.type === "agent_end")?.text).toBe(FINAL_RESULT);

  // The late text was delivered live, without a cursor; the parent journal
  // holds it as part of a merged run.
  const delivered = h.events.find(
    (event) =>
      event.type === "text_delta" && event.text === LATE_TEXT && event.agentId === h.childId(),
  );
  expect(delivered).toBeDefined();
  expect(delivered!.outputCursor).toBeUndefined();

  // A cursored late child event keeps both cursor domains apart.
  const forwarded = page.frames.findLast(
    (frame) => frame.event?.agentId === h.childId() && frame.event.outputOriginCursor,
  )!;
  const origin = forwarded.event!.outputOriginCursor!;
  const live = h.events.find((event) => event.outputCursor === forwarded.cursor);
  expect(live?.outputOriginCursor).toBe(origin);
  expect(readOutputJournal(h.sessions, sessionId, { through: forwarded.cursor }).status).toBe("ok");
  expect(readOutputJournal(h.sessions, h.childId(), { through: origin }).status).toBe("ok");
  expect(readOutputJournal(h.sessions, sessionId, { through: origin }).status).toBe(
    "cursor_invalid",
  );
  expect(readOutputJournal(h.sessions, h.childId(), { through: forwarded.cursor }).status).toBe(
    "cursor_invalid",
  );
}

async function resumeFromNotification(h: Harness, sessionId: string) {
  const notifications = notificationQueue.drainAll(sessionId);
  expect(notifications).toHaveLength(1);
  const result = await h.run(buildNotificationMessage(notifications), {
    sessionId,
    injected: true,
  });
  expect(result.reason).toBe("completed");
  expect(result.text).toBe(FINAL_RESULT);
  expect(result.sessionId).toBe(sessionId);
  expect(h.state(sessionId)?.outputRecoveryIncomplete).not.toBe(true);
  expect(h.state(sessionId)?.lastCompletionKind).toBeUndefined();
  expect(readOutputJournal(h.sessions, sessionId).status).toBe("ok");
  expect(h.parentTerminals().at(-1)).toMatchObject({ reason: "completed", text: FINAL_RESULT });
  expect(h.parentTerminals().at(-1)).not.toHaveProperty("completionKind");
}

describe("real Engine child output after background handoff", () => {
  test("a child started by a wake keeps the original Stop identity through the next wake", async () => {
    const { ChatSessionManager } = await import("../protocol/chat-session-manager.js");
    const { ApprovalRouter } = await import("../tool-system/permission.js");
    const { wakeSessionForBackgroundResults } =
      await import("../protocol/background-result-wakeup.js");
    const { handleCancelRequest } = await import("../protocol/server-run-controls.js");
    const h = harness({ explicit: true });
    const sessionId = "chained-wake";
    const origin = "original-request";
    const cwd = h.engine.getConfig().cwd!;
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () => h.engine,
      sessionMetadata: h.engine.getSessionManager(),
    });
    const session = await manager.getOrCreate(sessionId, { cwd });
    const wake = () =>
      wakeSessionForBackgroundResults({
        sessionId,
        manager,
        rehydrate: async () => session,
        approvalRouter: new ApprovalRouter(),
        resolveWorkspace: async () => ({ cwd }),
        onStream: (event) => h.events.push(event),
      });
    let second: Promise<boolean> | undefined;
    try {
      notificationQueue.enqueue(
        {
          agentId: "first-job",
          workKind: "shell",
          description: "Build",
          status: "completed",
          finalText: "ready to check",
          originClientMessageId: origin,
          enqueuedAt: Date.now(),
        },
        sessionId,
      );
      expect(await wake()).toBe(true);
      const firstRunId = h.state(sessionId)?.runId;
      expect(h.state(sessionId)?.lastCompletionKind).toBe("background_wait");
      await h.childEntered.wait();
      h.childRelease.resolve();
      await waitForChildResult(h, sessionId, "the next child notification");
      h.holdNextParent();
      second = wake();
      await h.parentEntered.wait();
      const runId = session.activeRunId;
      expect(runId).toEqual(expect.any(String));
      expect(runId).not.toBe(firstRunId);
      const cancel = (expectedRunId: string) => {
        const replies: unknown[] = [];
        handleCancelRequest(
          {
            jsonrpc: "2.0",
            id: 1,
            method: "agent/cancel",
            params: { sessionId, expectedClientMessageId: origin, expectedRunId },
          },
          {
            chatManager: manager,
            transport: {
              send(message) {
                if ("id" in message) replies.push(message);
              },
            },
            cancelRunStarts: () => false,
            releaseGoal() {},
            cancelSessionApprovals() {},
            cancelLegacyRun: () => false,
          },
        );
        return replies[0];
      };
      expect(cancel(firstRunId!)).toMatchObject({ result: { stopped: false } });
      expect(cancel(runId!)).toMatchObject({ result: { stopped: true } });
      await second;
      expect(session.isBusy()).toBe(false);
    } finally {
      session.cancel();
      h.parentRelease.resolve();
      await second;
      await h.close();
    }
  }, 15_000);

  for (const explicit of [true, false]) {
    test(`${explicit ? "explicit background" : "automatic timeout"} journals late child details and resumes from its notification`, async () => {
      const h = harness({ explicit });
      try {
        const initial = await h.run("Check the offline document and report the verified result.");
        expect(initial.reason).toBe("completed");
        expect(h.parentRequests()).toBe(1);
        expect(h.parentTerminals()).toHaveLength(1);
        const boundary = h.parentTerminals()[0];
        expect(boundary).toMatchObject({ completionKind: "background_wait" });
        expect(boundary.outputCursor).toEqual(expect.any(String));
        expect(h.state(initial.sessionId)?.lastCompletionKind).toBe("background_wait");
        expect(asyncAgentRegistry.hasRunningForSession(initial.sessionId)).toBe(true);

        await h.childEntered.wait();
        // The real child is still blocked in its first provider request.
        const heartbeat = new AgentHeartbeatPinger({ intervalMs: 5 });
        heartbeat.start();
        try {
          await until(
            () => notificationQueue.getSnapshot(initial.sessionId).length > 0,
            "child progress before completion",
          );
          expect(notificationQueue.getSnapshot(initial.sessionId)).toMatchObject([
            { kind: "progress", from: { agentId: h.childId() } },
          ]);
          expect(notificationQueue.hasWakeableResults(initial.sessionId)).toBe(false);
        } finally {
          heartbeat.stop();
        }
        h.childRelease.resolve();
        await waitForChildResult(h, initial.sessionId, "the completed child notification");
        assertLateOutput(h, initial.sessionId, boundary.outputCursor!);
        await resumeFromNotification(h, initial.sessionId);
        expect(h.parentRequests()).toBe(2);
      } finally {
        await h.close();
      }
    }, 15_000);
  }

  test("completes a real foreground sibling before yielding and retains the detached child's later output", async () => {
    const h = harness({ explicit: true, foregroundSibling: true });
    try {
      const initial = await h.run("Run the document check and an independent foreground check.");
      const boundary = h.parentTerminals()[0];
      expect(boundary).toMatchObject({ completionKind: "background_wait" });
      const siblingEnd = h.events.findIndex(
        (event) => event.type === "agent_end" && event.text === SIBLING_RESULT,
      );
      expect(siblingEnd).toBeGreaterThanOrEqual(0);
      expect(siblingEnd).toBeLessThan(h.events.indexOf(boundary));
      expect(h.parentRequests()).toBe(1);
      await h.childEntered.wait();
      h.childRelease.resolve();
      await waitForChildResult(
        h,
        initial.sessionId,
        "the child result after its foreground sibling",
      );
      assertLateOutput(h, initial.sessionId, boundary.outputCursor!);
      await resumeFromNotification(h, initial.sessionId);
    } finally {
      await h.close();
    }
  }, 15_000);

  test("late output from the previous child remains recoverable while a newer parent run owns the Session", async () => {
    const h = harness({ explicit: true });
    try {
      const initial = await h.run("Start the detached offline document check.");
      const boundary = h.parentTerminals()[0];
      expect(boundary).toMatchObject({ completionKind: "background_wait" });
      const originalRunId = h.state(initial.sessionId)?.runId;
      expect(originalRunId).toEqual(expect.any(String));
      await h.childEntered.wait();

      h.holdNextParent();
      const foreground = h.run("Complete this independent next request.", {
        sessionId: initial.sessionId,
      });
      await h.parentEntered.wait();
      const currentRunId = h.state(initial.sessionId)?.runId;
      expect(currentRunId).toEqual(expect.any(String));
      expect(currentRunId).not.toBe(originalRunId);
      h.childRelease.resolve();
      await waitForChildResult(
        h,
        initial.sessionId,
        "old child completion during the newer parent run",
      );
      assertLateOutput(h, initial.sessionId, boundary.outputCursor!);
      expect(h.state(initial.sessionId)?.runId).toBe(currentRunId);
      expect(h.parentTerminals()).toHaveLength(1);

      h.parentRelease.resolve();
      const completed = await foreground;
      expect(completed.reason).toBe("completed");
      expect(completed.text).toBe(FOREGROUND_RESULT);
      await resumeFromNotification(h, initial.sessionId);
      expect(h.parentRequests()).toBe(3);
    } finally {
      await h.close();
    }
  }, 15_000);
});
