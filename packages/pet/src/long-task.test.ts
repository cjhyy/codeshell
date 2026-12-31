import { describe, expect, test } from "bun:test";
import {
  buildPetLongTaskContext,
  createPetLongTask,
  parsePetLongTask,
  petLongTaskResumePrompt,
  transitionPetLongTask,
} from "./long-task.js";

function created() {
  return createPetLongTask({
    id: "pet-task-1",
    originClientMessageId: "message-1",
    objective: "Ship the feature and verify it end to end",
    workspacePath: "/work/app",
    sessionId: "session-1",
    completionTarget: {
      kind: "im-gateway",
      channel: "wechat",
      target: "owner-conversation",
      replyButton: "link",
      replyAttachmentKinds: ["image", "file"],
    },
    continuationDepth: 2,
    at: 100,
  });
}

describe("Pet long-task state machine", () => {
  test("retains the shared request and the individual launch identity after reloading", () => {
    const first = createPetLongTask({
      ...created(),
      requestClientMessageId: "shared-turn",
      at: 100,
    });
    expect(parsePetLongTask(JSON.parse(JSON.stringify(first)))).toMatchObject({
      requestClientMessageId: "shared-turn",
      originClientMessageId: "message-1",
    });
    expect(parsePetLongTask(created())?.requestClientMessageId).toBeUndefined();
  });

  test("queued input receipts preserve the most recent accepted revision across reload", () => {
    const initial = created();
    const original = transitionPetLongTask(initial, {
      kind: "run-prepared",
      clientMessageId: "original",
      at: 102,
    });
    const revised = transitionPetLongTask(original, {
      kind: "queued-input-revised",
      attempt: 1,
      clientMessageId: "original",
      version: 2,
      objective: "revised task",
      at: 103,
    });
    const loaded = parsePetLongTask(JSON.parse(JSON.stringify(revised)))!;
    expect(loaded).toMatchObject({ objective: "revised task", queuedInputVersion: 2 });
    expect(
      transitionPetLongTask(loaded, {
        kind: "queued-input-revised",
        attempt: 1,
        clientMessageId: "original",
        version: 1,
        objective: "older receipt",
        at: 104,
      }),
    ).toBe(loaded);
    expect(
      transitionPetLongTask(loaded, {
        kind: "cancelled",
        attempt: 2,
        clientMessageId: "different",
        at: 105,
      }),
    ).toBe(loaded);
  });

  test("rejects an old queued start after a new launch was prepared without a run id", () => {
    const prepared = transitionPetLongTask(created(), {
      kind: "run-prepared",
      at: 200,
      clientMessageId: "new-launch",
    });
    const stale = transitionPetLongTask(prepared, {
      kind: "run-bound",
      at: 150,
      attempt: 1,
      runId: "old-run",
      clientMessageId: "old-launch",
      previousRunId: undefined,
    });
    expect(stale).toBe(prepared);
    const bound = transitionPetLongTask(stale, {
      kind: "run-bound",
      at: 250,
      attempt: 1,
      runId: "new-run",
      clientMessageId: "new-launch",
      previousRunId: undefined,
    });
    expect(bound.runId).toBe("new-run");
    const resumed = transitionPetLongTask(bound, {
      kind: "run-bound",
      at: 300,
      attempt: 1,
      runId: "background-run",
      previousRunId: "new-run",
    });
    expect(resumed.runId).toBe("background-run");
    expect(resumed.clientMessageId).toBe("new-launch");
    expect(parsePetLongTask(JSON.parse(JSON.stringify(resumed)))).toMatchObject({
      runId: "background-run",
      backgroundRunId: "background-run",
      clientMessageId: "new-launch",
    });
  });
  test("retains historical rows without allowing an unidentified result correction", () => {
    const historical = parsePetLongTask(JSON.parse(JSON.stringify(created())))!;
    expect(historical.runId).toBeUndefined();
    const completed = transitionPetLongTask(historical, { kind: "completed", at: 200 });
    expect(
      transitionPetLongTask(completed, {
        kind: "result-updated",
        at: 300,
        attempt: 1,
        runId: "unknown",
        summary: "unrelated",
      }),
    ).toBe(completed);
  });

  test("fences persisted run identities and queued corrections at the mutation boundary", () => {
    const bound = transitionPetLongTask(created(), {
      kind: "run-bound",
      at: 150,
      attempt: 1,
      runId: "run-one",
      clientMessageId: "submit-one",
    });
    const completed = transitionPetLongTask(bound, { kind: "completed", at: 200 });
    const updated = transitionPetLongTask(completed, {
      kind: "result-updated",
      at: 220,
      attempt: 1,
      runId: "run-one",
      clientMessageId: "submit-one",
      summary: "Final verified result",
    });
    const restored = parsePetLongTask(JSON.parse(JSON.stringify(updated)))!;
    expect(restored).toMatchObject({ runId: "run-one", clientMessageId: "submit-one" });
    expect(restored.events.at(-1)).toMatchObject({
      kind: "result-updated",
      attempt: 1,
      runId: "run-one",
      clientMessageId: "submit-one",
    });
    const retrying = transitionPetLongTask(restored, {
      kind: "retrying",
      at: 300,
      clientMessageId: "submit-two",
    });
    const running = transitionPetLongTask(retrying, {
      kind: "run-bound",
      at: 310,
      attempt: 2,
      runId: "run-two",
      clientMessageId: "submit-two",
    });
    expect(
      transitionPetLongTask(running, {
        kind: "completed",
        at: 500,
        attempt: 1,
        runId: "run-one",
        clientMessageId: "submit-one",
      }),
    ).toBe(running);
    expect(
      transitionPetLongTask(running, {
        kind: "result-updated",
        at: 600,
        attempt: 1,
        runId: "run-one",
        clientMessageId: "submit-one",
        summary: "Late old result",
      }),
    ).toBe(running);
  });

  test("persists a closure decision before its idempotent continuation launch", () => {
    const created = createPetLongTask({
      id: "task-closure",
      originClientMessageId: "message-closure",
      objective: "Finish the release",
      workspacePath: "/work/app",
      sessionId: "session-closure",
      at: 100,
    });
    const completed = transitionPetLongTask(created, {
      kind: "completed",
      at: 200,
      summary: "Implementation finished",
    });
    const claim = {
      key: "task-closure:1:completed",
      userMessageId: "incoming-one",
      managerSessionId: "manager",
      holder: "boot-a",
    };
    const acquire = { kind: "closure-claimed" as const, at: 201, claim };
    const leased = transitionPetLongTask(completed, acquire);
    expect(parsePetLongTask(JSON.parse(JSON.stringify(leased)))?.closureClaim).toEqual(claim);
    expect(
      transitionPetLongTask(leased, { ...acquire, claim: { ...claim, userMessageId: "other" } }),
    ).toBe(leased);
    expect(
      transitionPetLongTask(leased, {
        kind: "closure-released",
        at: 202,
        claim: { ...claim, holder: "boot-b" },
      }),
    ).toBe(leased);
    const draft = {
      kind: "closure-decided" as const,
      at: 203,
      key: claim.key,
      text: "one joint reply",
    };
    expect(transitionPetLongTask(leased, draft)).toBe(leased);
    const released = transitionPetLongTask(leased, { kind: "closure-released", at: 204, claim });
    expect(released.closureClaim).toBeUndefined();
    expect(transitionPetLongTask(released, { ...draft, claim })).toBe(released);
    const merged = transitionPetLongTask(leased, { ...draft, claim });
    expect(parsePetLongTask(JSON.parse(JSON.stringify(merged)))?.closureDecision?.replyTo).toEqual({
      userMessageId: "incoming-one",
      managerSessionId: "manager",
    });
    expect(merged.closureClaim).toBeUndefined();
    expect(transitionPetLongTask(merged, acquire)).toBe(merged);
    const stale = {
      kind: "closure-decided" as const, at: 209, key: "task-closure:1:failed", text: "earlier failure",
    };
    expect(transitionPetLongTask(created, stale)).toBe(created);
    expect(transitionPetLongTask(completed, stale)).toBe(completed);
    expect(transitionPetLongTask(completed, { ...stale, key: "task-closure:2:completed" })).toBe(completed);
    const decided = transitionPetLongTask(completed, {
      kind: "closure-decided",
      at: 210,
      key: "task-closure:1:completed",
      text: "Continuing with verification",
      replyButton: { text: "Open report", url: "https://example.test/report" },
      replyAttachmentPaths: ["/work/app/release notes.pdf"],
      continuation: {
        clientMessageId: "pet-continuation:task-closure:1:completed",
        objective: "Verify the release",
        workspacePath: "/work/app",
        targetSessionId: "session-closure",
      },
    });
    const launched = transitionPetLongTask(decided, {
      kind: "continuation-started",
      at: 220,
      key: "task-closure:1:completed",
      sessionId: "session-next",
      taskId: "task-next",
    });

    expect(parsePetLongTask(JSON.parse(JSON.stringify(launched)))?.closureDecision).toEqual({
      key: "task-closure:1:completed",
      text: "Continuing with verification",
      decidedAt: 210,
      replyButton: { text: "Open report", url: "https://example.test/report" },
      replyAttachmentPaths: ["/work/app/release notes.pdf"],
      continuation: {
        clientMessageId: "pet-continuation:task-closure:1:completed",
        objective: "Verify the release",
        workspacePath: "/work/app",
        targetSessionId: "session-closure",
      },
      launch: { sessionId: "session-next", taskId: "task-next", at: 220 },
    });
  });

  test("tracks real lifecycle instead of treating launch acceptance as completion", () => {
    const queued = created();
    const running = transitionPetLongTask(queued, { kind: "started", at: 200 });
    const waiting = transitionPetLongTask(running, {
      kind: "waiting",
      at: 300,
      waitingFor: "Approve Bash",
    });
    const resumed = transitionPetLongTask(waiting, {
      kind: "resumed",
      at: 400,
    });
    const completed = transitionPetLongTask(resumed, {
      kind: "completed",
      at: 500,
      summary: "Feature shipped and tests passed",
      artifacts: [{ kind: "file", label: "Build", reference: "dist/app.js" }],
    });

    expect(queued.status).toBe("queued");
    expect(queued.verificationMode).toBe("turn");
    expect(running.status).toBe("running");
    expect(waiting).toMatchObject({
      status: "waiting",
      phase: "waiting-user",
      waitingFor: "Approve Bash",
    });
    expect(completed).toMatchObject({
      status: "completed",
      completedAt: 500,
      summary: "Feature shipped and tests passed",
    });
    expect(completed.events.map((event) => event.kind)).toEqual([
      "created",
      "started",
      "waiting",
      "resumed",
      "completed",
    ]);
    expect(completed.artifacts).toContainEqual({
      kind: "file",
      label: "Build",
      reference: "dist/app.js",
    });
  });

  test("fences late worker completion after an explicit cancel", () => {
    const cancelled = transitionPetLongTask(created(), {
      kind: "cancelled",
      at: 200,
      reason: "User cancelled",
    });
    const late = transitionPetLongTask(cancelled, {
      kind: "completed",
      at: 300,
      summary: "stale worker completion",
    });
    expect(late).toBe(cancelled);
  });

  test("keeps the final assistant result when a newer projection reports model processing", () => {
    const running = transitionPetLongTask(created(), { kind: "started", at: 200 });
    const checkpoint = transitionPetLongTask(running, {
      kind: "checkpoint",
      at: 500,
      summary: "Final result with the verified file path",
    });
    const processingProjection = transitionPetLongTask(checkpoint, {
      kind: "progress",
      at: 510,
      phase: "executing",
      summary: "模型处理中",
    });
    const completed = transitionPetLongTask(processingProjection, {
      kind: "completed",
      at: 600,
    });

    expect(processingProjection.summary).toBe("模型处理中");
    expect(processingProjection.resultSummary).toBe("Final result with the verified file path");
    expect(completed.summary).toBe("Final result with the verified file path");
  });

  test("records generated artifacts independently from progress", () => {
    const running = transitionPetLongTask(created(), { kind: "started", at: 200 });
    const recorded = transitionPetLongTask(running, {
      kind: "artifact",
      at: 300,
      artifacts: [{ kind: "file", label: "Generated image", reference: "/work/app/comic.png" }],
    });

    expect(recorded.artifacts).toContainEqual({
      kind: "file",
      label: "Generated image",
      reference: "/work/app/comic.png",
    });
    expect(recorded.events.at(-1)?.kind).toBe("artifact");
  });

  test("retry reopens a failed task and preserves durable history", () => {
    const failed = transitionPetLongTask(created(), {
      kind: "failed",
      at: 200,
      error: "worker exited",
    });
    const recorded = transitionPetLongTask(failed, {
      kind: "closure-recorded",
      at: 250,
    });
    const remembered = transitionPetLongTask(recorded, {
      kind: "work-memory-recorded",
      at: 260,
    });
    const retrying = transitionPetLongTask(remembered, {
      kind: "retrying",
      at: 300,
    });
    expect(retrying).toMatchObject({ status: "queued", phase: "planning", attempt: 2 });
    expect(retrying.closureRecordedAt).toBeUndefined();
    expect(retrying.workMemoryRecordedAt).toBeUndefined();
    expect(retrying.events.at(-1)?.kind).toBe("retrying");
  });

  test("ignores a late closure watermark from an older attempt", () => {
    const failed = transitionPetLongTask(created(), {
      kind: "failed",
      at: 200,
      error: "worker exited",
    });
    const retrying = transitionPetLongTask(failed, { kind: "retrying", at: 300 });
    const stale = transitionPetLongTask(retrying, {
      kind: "closure-recorded",
      at: 400,
      attempt: 1,
      status: "failed",
    });

    expect(stale).toBe(retrying);
    expect(stale.closureRecordedAt).toBeUndefined();
  });

  test("fences a terminal event older than current progress or retry attempt", () => {
    const running = transitionPetLongTask(
      transitionPetLongTask(created(), { kind: "started", at: 200 }),
      { kind: "progress", at: 300, phase: "executing", summary: "new attempt is live" },
    );
    const staleCompletion = transitionPetLongTask(running, {
      kind: "completed",
      at: 250,
      summary: "old disk terminal",
    });
    expect(staleCompletion).toBe(running);

    const failed = transitionPetLongTask(running, {
      kind: "failed",
      at: 400,
      error: "retryable",
    });
    const retrying = transitionPetLongTask(failed, { kind: "retrying", at: 500 });
    expect(retrying.startedAt).toBeUndefined();
    const retried = transitionPetLongTask(retrying, { kind: "started", at: 600 });
    const replayedFailure = transitionPetLongTask(retried, {
      kind: "failed",
      at: 400,
      error: "old attempt failed",
    });
    expect(replayedFailure).toBe(retried);
  });

  test("builds bounded manager context and resume prompt", () => {
    const active = transitionPetLongTask(created(), {
      kind: "checkpoint",
      at: 200,
      summary: "Implementation is half done",
      nextAction: "Run integration tests",
    });
    const completed = transitionPetLongTask(
      createPetLongTask({
        id: "pet-task-2",
        originClientMessageId: "message-2",
        objective: "Done task",
        workspacePath: null,
        sessionId: "session-2",
        at: 50,
      }),
      {
        kind: "completed",
        at: 150,
        summary: "Done",
        artifacts: [{ kind: "file", label: "Comic", reference: "/work/comic.png" }],
      },
    );
    const context = buildPetLongTaskContext([completed, active]);
    expect(context.active[0]).toMatchObject({
      taskId: "pet-task-1",
      status: "queued",
      summary: "Implementation is half done",
      nextAction: "Run integration tests",
    });
    expect(context.recent[0]).toMatchObject({
      taskId: "pet-task-2",
      status: "completed",
      sessionId: "session-2",
      artifacts: [{ kind: "file", label: "Comic", reference: "/work/comic.png" }],
    });
    expect(petLongTaskResumePrompt(active)).toContain("Latest durable checkpoint");
  });

  test("drops invalid durable rows without throwing", () => {
    expect(parsePetLongTask({ nope: true })).toBeNull();
    const raw = JSON.parse(JSON.stringify(created()));
    raw.events.push({ id: "bad", sequence: 2, kind: "invented", at: 200 });
    const parsed = parsePetLongTask(raw);
    expect(parsed).toMatchObject({
      id: "pet-task-1",
      status: "queued",
      completionTarget: {
        kind: "im-gateway",
        channel: "wechat",
        target: "owner-conversation",
        replyButton: "link",
        replyAttachmentKinds: ["image", "file"],
      },
      continuationDepth: 2,
    });
    expect(parsed?.events).toHaveLength(1);
  });

  test("preserves forced-Goal semantics for rows written before verificationMode", () => {
    const raw = JSON.parse(JSON.stringify(created()));
    delete raw.verificationMode;
    expect(parsePetLongTask(raw)?.verificationMode).toBe("goal");
  });
});

test("verified execution identity survives cold reads and malformed choices never become defaults", () => {
  const target = { kind: "runtime", id: "claude-code" } as const;
  const executionBinding = {
    runtimeId: "claude-code",
    modelKey: "claude-code/sonnet",
    choice: "none",
    basis: "a".repeat(64),
  };
  const input = { ...created(), executionTarget: target, executionBinding, at: 1 };
  const task = createPetLongTask(input);
  expect(parsePetLongTask(JSON.parse(JSON.stringify(task)))).toMatchObject({
    executionTarget: target,
    executionBinding,
  });
  expect(
    parsePetLongTask({ ...task, executionTarget: { ...target, command: "injected" } }),
  ).toBeNull();
  expect(parsePetLongTask({ ...task, executionBackend: "codex" })).toBeNull();
  expect(parsePetLongTask({ ...created(), executionBackend: "codex" })).toMatchObject({
    executionBackend: "codex",
  });
});
