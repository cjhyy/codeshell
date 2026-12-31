import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { injectMobileRunAndAwaitAcceptance } from "@cjhyy/code-shell-server/mobile-remote";
import {
  BOUND_TIMEOUT_MS,
  createNoticeActionControls,
  createOwnerReplyHandling,
  type NoticeActionControlsDeps,
  type ReplyItem,
} from "@cjhyy/code-shell-pet/host";
import { createHash } from "node:crypto";
import { SessionManager } from "@cjhyy/code-shell-core";
import { lastUserMessageIn } from "../../host/composition/transcript-context.js";

function controls(
  options: { sessions?: Array<{ agentSessionId: string; runState?: string }> } = {},
) {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const external: Array<{ method: string; args: unknown[] }> = [];
  const deps: NoticeActionControlsDeps = {
    worker: {
      subscribeOutbound: () => () => {},
      injectWorkerMessage: () => {},
      requestWorker: async (method, params) => {
        requests.push({ method, params });
        return { ok: true, result: { updated: true, deleted: true } };
      },
    },
    injectRun: injectMobileRunAndAwaitAcceptance,
    ownerRunFields: async () => ({}),
    externalState: { hasSession: () => true, isSessionRunning: () => false },
    external: () => ({
      getGoal: () => ({ goal: "x", goalId: "g", revision: 2, paused: true }),
      updateGoal: async (...args: unknown[]) => {
        external.push({ method: "updateGoal", args });
        return { updated: true };
      },
      deleteGoal: (...args: unknown[]) => {
        external.push({ method: "deleteGoal", args });
        return { cleared: true };
      },
    }),
    externalSession: () => ({}),
    externalSubmit: async () => ({ started: true }),
    sessions: () => options.sessions ?? [],
    longTasks: { get: () => undefined, control: async () => ({ ok: true }) },
    retryInput: async () => ({ status: "missing" }),
    workspace: async () => undefined,
    openPath: async () => true,
    openExternal: async () => {},
    locateSession: () => {},
  };
  const made = createNoticeActionControls(deps);
  return { made, requests, external, deps };
}

describe("notice item controls", () => {
  test("a native Session the catalog no longer lists is gone", () => {
    const { made } = controls({ sessions: [{ agentSessionId: "a", runState: "idle" }] });
    expect(made.sessionState("a", "native")).toBe("idle");
    expect(made.sessionState("deleted", "native")).toBe("missing");
  });

  test("a disconnected external Session is told apart from a deleted or unreadable one", () => {
    const { deps } = controls();
    const at = (session: NoticeActionControlsDeps["externalSession"], live = false) =>
      createNoticeActionControls({
        ...deps,
        externalState: { hasSession: () => live, isSessionRunning: () => live },
        externalSession: session,
      }).sessionState("x", "external");
    const unreadable = () => {
      throw new Error("EPERM");
    };
    expect(at(() => ({}))).toBe("idle");
    expect(at(() => ({ archivedAt: 1 }))).toBe("archived");
    expect(at(() => undefined)).toBe("missing");
    expect(at(unreadable)).toBe("unknown");
    // A live runtime answers for itself.
    expect(at(unreadable, true)).toBe("running");
  });

  test("a reply reaches a disconnected Session through the submission that restores it", async () => {
    const { deps } = controls();
    const sent: unknown[] = [];
    const used: unknown[] = [];
    let outcome: Awaited<ReturnType<NoticeActionControlsDeps["externalSubmit"]>> = {
      started: true,
    };
    let family: "goal" | "limit" = "goal";
    const goals: Record<string, unknown> = {
      s1: { goal: "x", goalId: "g", revision: 2, paused: true },
    };
    const { actions } = createOwnerReplyHandling({
      ...deps,
      cwd: "/unused",
      models: [],
      externalState: { hasSession: () => false, isSessionRunning: () => false },
      external: () => ({
        getGoal: (id) => goals[id],
        updateGoal: async () => {
          throw new Error("Resume requires the owning external runtime to be started first");
        },
        deleteGoal: () => ({ cleared: true }),
      }),
      externalSubmit: async (input) => {
        sent.push(input);
        return outcome;
      },
      router: {
        openActionItems: () => [],
        actionRecord: () => ({
          recordId: "r",
          kind: "session.blocked",
          createdAt: Date.now(),
          facts: {},
          actions: {
            code: "ABC",
            family,
            sessionId: "s1",
            runtime: "external",
            goalId: "g",
            revision: 2,
            expiresAt: Date.now() + 60_000,
          },
        }),
        useAction: async (code) => {
          used.push(code);
          return undefined;
        },
      },
      onError: () => {},
    });
    expect(await actions.execute({ code: "ABC", action: "reply", text: "用方案二" })).toBe(
      "已把你的回复发给会话，它会接着做。",
    );
    family = "limit";
    expect(await actions.execute({ code: "ABC", action: "continue" })).toBe(
      "已让这个 Goal 接着做。",
    );
    expect(sent).toEqual([
      {
        sessionId: "s1",
        text: "用方案二",
        displayText: "用方案二",
        clientMessageId: "pet-notice-action-abc",
      },
      {
        sessionId: "s1",
        text: "请从上次停下的地方继续。",
        displayText: "继续",
        clientMessageId: "pet-notice-goal-g-2",
      },
    ]);
    expect(used).toEqual(["ABC", "ABC"]);

    // Neither a refusal nor an unconfirmed send consumes the item.
    family = "goal";
    outcome = { started: false, reason: "offline" };
    expect(await actions.execute({ code: "ABC", action: "reply", text: "好" })).toContain(
      "没能执行",
    );
    outcome = { started: false, uncertain: true };
    expect(await actions.execute({ code: "ABC", action: "reply", text: "好" })).toContain(
      "还不能确认",
    );
    // The Goal changed before the runtime was restored: nothing is sent.
    goals.s1 = { goal: "x", goalId: "g", revision: 3, paused: true };
    family = "limit";
    expect(await actions.execute({ code: "ABC", action: "continue" })).toContain("已经变了");
    expect(sent).toHaveLength(4);
    expect(used).toHaveLength(2);
  });

  test("a Goal is unreadable, not over, while the external runtime service is starting", async () => {
    const { deps } = controls();
    const used: string[] = [];
    const { actions } = createOwnerReplyHandling({
      ...deps,
      cwd: "/unused",
      models: [],
      externalState: { hasSession: () => false, isSessionRunning: () => false },
      external: () => undefined,
      router: {
        openActionItems: () => [],
        actionRecord: () => ({
          recordId: "r",
          kind: "session.blocked",
          createdAt: Date.now(),
          facts: {},
          actions: {
            code: "ABC",
            family: "limit",
            sessionId: "s1",
            runtime: "external",
            goalId: "g",
            revision: 2,
            expiresAt: Date.now() + 60_000,
          },
        }),
        useAction: async (code) => {
          used.push(code);
          return undefined;
        },
      },
      onError: () => {},
    });
    for (const action of ["stop", "continue"] as const)
      expect(await actions.execute({ code: "ABC", action })).toContain("现在读不到这个 Goal");
    expect(used).toEqual([]);
  });

  test("a paused Goal resumes through its own control, fenced by id and revision", async () => {
    const { made, requests, external } = controls();
    const goal = { goalId: "g", revision: 2 };
    expect(await made.resumeGoal("a", "native", goal)).toBe(true);
    expect(await made.resumeGoal("a", "native", goal, true)).toBe(true);
    const params = { sessionId: "a", paused: false, expectedGoalId: "g", expectedRevision: 2 };
    expect(requests).toEqual([
      // Only its owner's own words get what the Session allows, not just its last run's permission.
      { method: "agent/goalUpdate", params: { ...params, continues: true } },
      { method: "agent/goalUpdate", params },
    ]);
    expect(await made.resumeGoal("x", "external", { goalId: "g", revision: 2 })).toBe(true);
    expect(external).toEqual([
      {
        method: "updateGoal",
        args: ["x", { paused: false, expectedGoalId: "g", expectedRevision: 2 }],
      },
    ]);
    expect(await made.goal("x", "external")).toEqual({ goalId: "g", revision: 2, paused: true });
  });

  test.each<[string, NoticeActionControlsDeps["ownerRunFields"]]>([
    ["会话已归档。", () => Promise.reject(new Error("会话已归档。"))],
    ["计划模式", async () => ({ permissionMode: "plan", planMode: true })],
  ])("a Goal that cannot go on (%s) stays paused and its owner is told why", async (why, fields) => {
    const { deps, requests } = controls({ sessions: [{ agentSessionId: "s1", runState: "idle" }] });
    const goal = { goalId: "g", revision: 2 };
    const used: string[] = [];
    const { actions } = createOwnerReplyHandling({
      ...deps,
      ownerRunFields: fields,
      worker: {
        ...deps.worker,
        requestWorker: async (method, params, ...rest) =>
          method === "agent/goalGet"
            ? { ok: true, result: { goal: "x", ...goal, paused: true } }
            : deps.worker.requestWorker(method, params, ...rest),
      },
      cwd: "/unused",
      models: [],
      router: {
        openActionItems: () => [],
        actionRecord: () => ({
          recordId: "r",
          kind: "session.blocked",
          createdAt: Date.now(),
          facts: {},
          actions: {
            code: "ABC",
            family: "limit",
            sessionId: "s1",
            runtime: "native",
            ...goal,
            expiresAt: Date.now() + 60_000,
          },
        }),
        useAction: async (code) => {
          used.push(code);
          return undefined;
        },
      },
      onError: () => {},
    });
    const told = await actions.execute({ code: "ABC", action: "continue", fromOwner: true });
    expect(told).toStartWith("没能执行：");
    expect(told).toContain(why);
    expect(requests).toEqual([]);
    expect(used).toEqual([]);
  });

  test("retry reads only the original user item and refuses a changed attachment", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "notice-attachment-"));
    try {
      const sessionId = "notice-session";
      const root = join(cwd, "sessions");
      new SessionManager(root).create(cwd, "model", "provider", sessionId);
      const sha256 = createHash("sha256").update("sample").digest("hex");
      const prefix = sha256.slice(0, 16);
      const leaf = prefix + "-report.txt";
      const attachmentId = "att_" + prefix + "_12345678-1234-4321-a123-123456789012";
      const dir = join(cwd, ".code-shell", "attachments", sessionId);
      await mkdir(dir, { recursive: true });
      const file = join(dir, leaf);
      await writeFile(file, "sample");
      const message = (id: string, data: object) =>
        JSON.stringify({
          type: "message",
          id,
          timestamp: 1,
          turnNumber: 1,
          data: { role: "user", ...data },
        }) + "\n";
      await writeFile(
        join(root, sessionId, "transcript.jsonl"),
        message("original", {
          content: "summarize",
          historyAttachments: {
            text: "summarize",
            files: [
              { leaf, attachmentId, sha256, size: 6, name: "report.txt", mime: "text/plain" },
            ],
          },
        }) +
          message("no-file", {
            content: [
              { type: "text", text: "compare" },
              { type: "image", source: {} },
            ],
          }) +
          message("newer", { content: "other task" }),
      );
      const { readRetryInput } = await import("../../host/composition/transcript-context.js");
      const retry = (messageId: string) => readRetryInput(root, { sessionId, messageId });
      const result = await retry("original");
      expect(result).toMatchObject({
        status: "ready",
        text: "summarize",
        attachments: [{ id: attachmentId, sessionId, sha256, absPath: file }],
      });
      expect(await retry("no-file")).toEqual({ status: "unavailable" });
      expect(await retry("unknown")).toEqual({ status: "missing" });
      await writeFile(file, "tamper");
      expect(await retry("original")).toEqual({ status: "unavailable" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  test("the last user message skips injected and non-user messages", () => {
    const message = (data: Record<string, unknown>) => ({ type: "message", id: "original", data });
    expect(
      lastUserMessageIn([
        message({ role: "user", content: "把登录页做完" }),
        message({ role: "assistant", content: "好" }),
        message({ role: "user", content: "继续", injected: true }),
        message({ role: "user", content: [{ type: "text", text: "policy" }], authority: "policy" }),
      ]),
    ).toBe("original");
    expect(lastUserMessageIn([])).toBeUndefined();
  });
});

describe("owner notice reply controls", () => {
  test("the current model selection reads each reply; a runtime that is down reads nothing", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "notice-reply-controls-"));
    try {
      const settingsDir = join(cwd, ".code-shell");
      await mkdir(settingsDir);
      const select = (model: string) =>
        writeFile(
          join(settingsDir, "settings.json"),
          JSON.stringify({ sessionDefaults: { model } }),
        );
      await select("codex/gpt-6.1-sol");
      const items: ReplyItem[] = [
        { ordinal: 1, ref: "A", kind: "approval", text: "Bash `ls`", actions: ["approve", "deny"] },
      ];
      const recent = [{ who: "mimi" as const, text: "有个命令等你同意" }];
      const selected: string[] = [];
      let unavailable = false;
      const errors: unknown[] = [];
      const { deps } = controls();
      const handling = createOwnerReplyHandling({
        ...deps,
        cwd,
        router: {
          actionRecord: () => undefined,
          openActionItems: () => [],
          useAction: async () => undefined,
        },
        externalReplyModel: async (model, { user }) => {
          selected.push(model);
          if (unavailable) throw new Error("External runtime unavailable");
          expect(JSON.parse(user)).toEqual({ message: "可以", items, recent });
          await select("claude-code/sonnet");
          return JSON.stringify({ kind: "resolve", item: 1, action: "approve", explicit: true });
        },
        onError: (error) => errors.push(error),
      });
      expect(await handling.interpret("可以", items, { bound: true, recent })).toEqual({
        kind: "resolve",
        item: 1,
        action: "approve",
        explicit: true,
      });
      await handling.interpret("可以", items, { bound: false, recent });
      expect(selected).toEqual(["codex/gpt-6.1-sol", "claude-code/sonnet"]);
      expect(errors).toEqual([]);
      unavailable = true;
      expect(await handling.interpret("可以", items, { bound: false, recent })).toBeUndefined();
      expect(errors).toEqual([new Error("External runtime unavailable")]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("a bound reply tries only the first model in its eight-second budget", async () => {
    const called: number[] = [];
    const { deps } = controls();
    const handling = createOwnerReplyHandling({
      ...deps,
      cwd: "/unused",
      router: {
        actionRecord: () => undefined,
        openActionItems: () => [],
        useAction: async () => undefined,
      },
      models: [
        async () => {
          called.push(1);
          return "invalid";
        },
        async () => {
          called.push(2);
          return '{"kind":"unrelated"}';
        },
      ],
      onError: () => {},
    });
    expect(BOUND_TIMEOUT_MS).toBe(8_000);
    expect(await handling.interpret("你好", [], { bound: true })).toBeUndefined();
    expect(called).toEqual([1]);
    expect(await handling.interpret("你好", [], { bound: false })).toEqual({ kind: "unrelated" });
    expect(called).toEqual([1, 1, 2]);
  });
});

test("only the owner's own words from a chat carry the Session's permission", async () => {
  const { deps } = controls({ sessions: [{ agentSessionId: "s1", runState: "idle" }] });
  const external: unknown[] = [];
  const native: Array<Record<string, unknown>> = [];
  let runtime: "external" | "native" = "external";
  let connected = false;
  const updates: unknown[] = [];
  const { actions } = createOwnerReplyHandling({
    ...deps,
    cwd: "/unused",
    models: [],
    externalState: { hasSession: () => connected, isSessionRunning: () => false },
    external: () => ({
      getGoal: () => ({ goal: "x", goalId: "g", revision: 2, paused: true }),
      updateGoal: async (...args) => {
        updates.push(args);
        return { updated: true };
      },
      deleteGoal: () => ({ cleared: true }),
    }),
    externalSubmit: async (input) => {
      external.push(input);
      return { started: true };
    },
    ownerRunFields: async (_sessionId, fromOwner) => ({
      permissionMode: fromOwner ? "bypassPermissions" : "default",
    }),
    injectRun: async (_worker, request) => {
      native.push(request.params);
      return { ok: true };
    },
    router: {
      openActionItems: () => [],
      actionRecord: () => ({
        recordId: "r",
        kind: "session.blocked",
        createdAt: Date.now(),
        facts: {},
        actions: {
          code: "ABC",
          family: "limit",
          sessionId: "s1",
          runtime,
          ...(runtime === "external" && { goalId: "g", revision: 2 }),
          expiresAt: Date.now() + 60_000,
        },
      }),
      useAction: async () => undefined,
    },
    onError: (error) => {
      throw error;
    },
  });
  // A paused Goal of a disconnected runtime goes on through the same submission.
  await actions.execute({ code: "ABC", action: "continue", fromOwner: true });
  await actions.execute({ code: "ABC", action: "continue" });
  expect(external[0]).toMatchObject({ fromOwner: true });
  expect(external[1]).not.toHaveProperty("fromOwner");
  // A connected one may run with an older setting: the owner's words go through the submission
  // that reads it; anything else keeps the Goal's own control.
  connected = true;
  await actions.execute({ code: "ABC", action: "continue", fromOwner: true });
  expect(external).toHaveLength(3);
  expect(external[2]).toMatchObject({ fromOwner: true });
  expect(updates).toEqual([]);
  await actions.execute({ code: "ABC", action: "continue" });
  expect(external).toHaveLength(3);
  expect(updates).toHaveLength(1);
  runtime = "native";
  deps.worker.requestWorker = async () => ({ ok: true, result: null });
  await actions.execute({ code: "ABC", action: "continue", fromOwner: true });
  await actions.execute({ code: "ABC", action: "continue" });
  expect(native[0]).toMatchObject({ permissionMode: "bypassPermissions" });
  expect(native[1]).toMatchObject({ permissionMode: "default" });
});
