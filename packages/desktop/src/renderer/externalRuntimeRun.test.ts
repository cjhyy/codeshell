/**
 * The behaviour that matters here is the session cache: restarting a runtime
 * mid-conversation silently drops its context, and NOT restarting after a
 * model switch silently sends to the wrong backend. Both are quiet failures,
 * so both get pinned.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  forgetExternalRuntimeSession,
  noteExternalRuntimeStopped,
  resolveRunSessionId,
  resetExternalRuntimeSessions,
  runExternalRuntimeTurn,
  type ExternalRuntimeBridge,
} from "./externalRuntimeRun.js";

function bridge(overrides: Partial<ExternalRuntimeBridge> = {}) {
  const starts: Array<{ sessionId: string; modelKey: string; workspaceProfile?: string }> = [];
  const sends: Array<{ sessionId: string; text: string }> = [];
  const impl: ExternalRuntimeBridge = {
    start: async ({ sessionId, modelKey, workspaceProfile }) => {
      starts.push({ sessionId, modelKey, ...(workspaceProfile ? { workspaceProfile } : {}) });
      return { kind: "codex", runtimeSessionId: "t-1", tools: [] };
    },
    send: async ({ sessionId, text }) => {
      sends.push({ sessionId, text });
    },
    ...overrides,
  };
  return { impl, starts, sends };
}

const base = { sessionId: "sess-1", cwd: "/tmp/project", modelKey: "codex/gpt-5.6-sol" };

beforeEach(() => resetExternalRuntimeSessions());

describe("runExternalRuntimeTurn", () => {
  test("keeps external business identity on the UI session id", () => {
    expect(resolveRunSessionId("ui-session", "leaked-provider-id", true)).toBe("ui-session");
    expect(resolveRunSessionId("ui-session", "legacy-engine-id", false)).toBe("legacy-engine-id");
    expect(resolveRunSessionId("ui-session", undefined, false)).toBe("ui-session");
  });

  test("starts once, then reuses the session for later turns", async () => {
    // Restarting per turn would hand the model an empty context each time —
    // the conversation would appear to forget everything after each reply.
    const { impl, starts, sends } = bridge();
    await runExternalRuntimeTurn({ ...base, text: "one", runtime: impl });
    await runExternalRuntimeTurn({ ...base, text: "two", runtime: impl });
    expect(starts).toHaveLength(1);
    expect(sends.map((s) => s.text)).toEqual(["one", "two"]);
  });

  test("checks a described Claude launch before each input and only sends against that result", async () => {
    const starts: string[] = [];
    const sends: Array<[string | undefined, string | undefined, string]> = [];
    const modelKey = "external-runtime/claude-stream-json/local-claude/fixture";
    const { impl } = bridge({
      start: async ({ modelKey }) => {
        starts.push(modelKey);
        if (starts.length === 2) return { ok: false, text: "upgrade required" };
        return {
          kind: "claude-code",
          runtimeSessionId: "same-thread",
          tools: [],
          submissionTarget: starts.length === 1 ? "old" : "renewed",
        };
      },
      send: async ({ submissionTarget, clientMessageId, text }) => {
        sends.push([submissionTarget, clientMessageId, text]);
      },
    });
    const turn = (text: string) =>
      runExternalRuntimeTurn({ ...base, modelKey, text, clientMessageId: text, runtime: impl });
    expect(await turn("warm")).toMatchObject({ ok: true });
    expect(await turn("low")).toMatchObject({ ok: false, startupFailed: true });
    expect(await turn("first after upgrade")).toMatchObject({ ok: true });
    expect(starts).toEqual([modelKey, modelKey, modelKey]);
    expect(sends).toEqual([
      ["old", "warm", "warm"],
      ["renewed", "first after upgrade", "first after upgrade"],
    ]);
  });

  test("asks main to start again after it reported the runtime stopped", async () => {
    // A Panel App submission can replace the runtime from main with its own
    // configuration. Keeping the old binding would send later chat turns into
    // that runtime without ever presenting this renderer's instructions.
    const { impl, starts } = bridge();
    await runExternalRuntimeTurn({ ...base, text: "one", runtime: impl });
    noteExternalRuntimeStopped(base.sessionId);
    await runExternalRuntimeTurn({ ...base, text: "two", runtime: impl });
    expect(starts).toHaveLength(2);
  });

  test("serializes concurrent first turns so they start the runtime only once", async () => {
    let releaseStart!: () => void;
    const startReady = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const { impl, starts, sends } = bridge({
      start: async ({ sessionId, modelKey }) => {
        starts.push({ sessionId, modelKey });
        await startReady;
        return { kind: "codex", runtimeSessionId: "t-1", tools: [] };
      },
    });

    const first = runExternalRuntimeTurn({ ...base, text: "one", runtime: impl });
    await Promise.resolve();
    const second = runExternalRuntimeTurn({ ...base, text: "two", runtime: impl });
    await Promise.resolve();
    expect(starts).toHaveLength(1);

    releaseStart();
    await Promise.all([first, second]);
    expect(starts).toHaveLength(1);
    expect(sends.map((send) => send.text)).toEqual(["one", "two"]);
  });

  test("restarts when the model key changes", async () => {
    // Codex → Claude has to rebuild the backend; reusing would send to the
    // runtime the user just switched away from.
    const { impl, starts } = bridge();
    await runExternalRuntimeTurn({ ...base, text: "one", runtime: impl });
    await runExternalRuntimeTurn({
      ...base,
      modelKey: "claude-code/sonnet",
      text: "two",
      runtime: impl,
    });
    expect(starts.map((s) => s.modelKey)).toEqual(["codex/gpt-5.6-sol", "claude-code/sonnet"]);
  });

  test("restarts when startup permissions or goal instructions change", async () => {
    const { impl, starts } = bridge();
    await runExternalRuntimeTurn({
      ...base,
      text: "one",
      permissionMode: "default",
      hasGoal: false,
      runtime: impl,
    });
    await runExternalRuntimeTurn({
      ...base,
      text: "two",
      permissionMode: "acceptEdits",
      hasGoal: true,
      developerInstructions: "Active goal: ship it",
      runtime: impl,
    });
    expect(starts).toHaveLength(2);
  });

  test("passes the Session's digital human to start and restarts when it changes", async () => {
    const { impl, starts } = bridge();
    await runExternalRuntimeTurn({
      ...base,
      text: "one",
      workspaceProfile: "reviewer",
      runtime: impl,
    });
    await runExternalRuntimeTurn({
      ...base,
      text: "two",
      workspaceProfile: "reviewer",
      runtime: impl,
    });
    await runExternalRuntimeTurn({
      ...base,
      text: "three",
      workspaceProfile: "writer",
      runtime: impl,
    });
    expect(starts.map((start) => start.workspaceProfile)).toEqual(["reviewer", "writer"]);
  });

  test("sends explicit goal changes per turn without recreating them on ordinary follow-ups", async () => {
    const sent: Array<Parameters<ExternalRuntimeBridge["send"]>[0]> = [];
    const { impl, starts } = bridge({
      send: async (payload) => {
        sent.push(payload);
      },
    });
    await runExternalRuntimeTurn({
      ...base,
      text: "Finish the review",
      goal: "Finish the review",
      hasGoal: true,
      runtime: impl,
    });
    await runExternalRuntimeTurn({
      ...base,
      text: "Check the tests",
      hasGoal: true,
      runtime: impl,
    });
    await runExternalRuntimeTurn({
      ...base,
      text: "Just answer this question",
      disableGoal: true,
      hasGoal: false,
      runtime: impl,
    });
    expect(sent).toEqual([
      { sessionId: base.sessionId, text: "Finish the review", goal: "Finish the review" },
      { sessionId: base.sessionId, text: "Check the tests" },
      { sessionId: base.sessionId, text: "Just answer this question", disableGoal: true },
    ]);
    expect(starts).toHaveLength(2);
  });

  test("tracks sessions independently", async () => {
    const { impl, starts } = bridge();
    await runExternalRuntimeTurn({ ...base, text: "a", runtime: impl });
    await runExternalRuntimeTurn({ ...base, sessionId: "sess-2", text: "b", runtime: impl });
    expect(starts.map((s) => s.sessionId)).toEqual(["sess-1", "sess-2"]);
  });

  test("a failed start is not cached, so the next turn retries it", async () => {
    // Caching a failed start would leave the session permanently sending into
    // a runtime that was never created.
    let attempt = 0;
    const { impl, sends } = bridge({
      start: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("codex not found");
        return { kind: "codex", runtimeSessionId: "t-1", tools: [] };
      },
    });

    const failed = await runExternalRuntimeTurn({ ...base, text: "one", runtime: impl });
    expect(failed).toMatchObject({ ok: false, startupFailed: true });
    expect(failed.text).toMatch(/codex not found/);
    expect(sends).toHaveLength(0);

    const second = await runExternalRuntimeTurn({ ...base, text: "two", runtime: impl });
    expect(second.ok).toBe(true);
    expect(attempt).toBe(2);
  });

  test("a failed start from a retired runtime is not a retryable startup outcome", async () => {
    let rejectStart!: (error: Error) => void;
    const result = new Promise<never>((_, reject) => { rejectStart = reject; });
    const { impl, sends } = bridge({ start: () => result });
    const running = runExternalRuntimeTurn({ ...base, text: "old", runtime: impl });
    await Promise.resolve();
    forgetExternalRuntimeSession("sess-1");
    rejectStart(new Error("workspace disappeared after cancellation"));
    expect(await running).toMatchObject({ ok: false, reason: "external_runtime_error" });
    expect((await running).startupFailed).toBeUndefined();
    expect(sends).toEqual([]);
  });

  test("a send failure is reported rather than thrown", async () => {
    // The caller's .then chain clears busy; a throw would skip it and leave the
    // composer stuck.
    const { impl } = bridge({
      send: async () => {
        throw new Error("turn exploded");
      },
    });
    const result = await runExternalRuntimeTurn({ ...base, text: "one", runtime: impl });
    expect(result).toEqual({
      ok: false,
      reason: "external_runtime_error",
      text: "turn exploded",
    });
  });

  test("forgetting a session forces a fresh start", async () => {
    const { impl, starts } = bridge();
    await runExternalRuntimeTurn({ ...base, text: "one", runtime: impl });
    forgetExternalRuntimeSession("sess-1");
    await runExternalRuntimeTurn({ ...base, text: "two", runtime: impl });
    expect(starts).toHaveLength(2);
  });

  test("forgetting during start prevents the stale request from restoring the cache", async () => {
    let releaseStart!: () => void;
    const startReady = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const { impl, starts, sends } = bridge({
      start: async ({ sessionId, modelKey }) => {
        starts.push({ sessionId, modelKey });
        await startReady;
        return { kind: "codex", runtimeSessionId: "t-1", tools: [] };
      },
    });

    const stale = runExternalRuntimeTurn({ ...base, text: "stale", runtime: impl });
    await Promise.resolve();
    forgetExternalRuntimeSession("sess-1");
    releaseStart();
    expect((await stale).ok).toBe(false);
    expect(sends).toHaveLength(0);

    await runExternalRuntimeTurn({ ...base, text: "fresh", runtime: impl });
    expect(starts).toHaveLength(2);
    expect(sends.map((send) => send.text)).toEqual(["fresh"]);
  });
});
