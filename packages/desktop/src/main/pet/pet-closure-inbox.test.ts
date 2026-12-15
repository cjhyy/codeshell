import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { petLongTaskClosureKey } from "@cjhyy/code-shell-pet";
import { PetDispatchService, type PetDispatchOptions } from "./pet-dispatch-service.js";
import { PetLongTaskStore } from "./pet-long-task-store.js";

const id = "pet-task-0123456789abcdef01234567";
const other = "pet-task-fedcba987654321001234567";
const source = {
  kind: "im-gateway" as const,
  channel: "wechat",
  accountId: "personal",
  target: "chat-a",
  threadId: "topic-a",
  senderId: "owner",
  isDirectMessage: true,
  capabilities: {
    inbound: { text: true as const, attachments: [] },
    outbound: {
      text: true as const,
      button: "link" as const,
      attachments: ["image", "file"] as const,
    },
  },
};
const message = {
  type: "chat" as const,
  message: `下载好了吗？ ${id}`,
  source,
  clientMessageId: "im:wechat:question",
};
const rootDirs: string[] = [];
afterEach(async () => {
  await Promise.all(rootDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture(verified = false) {
  const dir = await mkdtemp(join(tmpdir(), "mimi-closure-"));
  rootDirs.push(dir);
  const path = join(dir, "tasks.json");
  const store = new PetLongTaskStore(path);
  await store.create({
    id,
    at: 1,
    sessionId: "original-work",
    workspacePath: "/original",
    originClientMessageId: "im:wechat:request",
    objective: "下载资料并核对",
    ...(verified && {
      executionTarget: { kind: "profile" as const, name: "editor" },
      executionBinding: {
        runtimeId: "codex",
        modelKey: "codex/fast",
        choice: "profile:editor",
        basis: "a".repeat(64),
      },
    }),
    completionTarget: { ...source, replyAttachmentKinds: ["image"] },
  });
  if (verified) await store.transition(id, { kind: "started", at: 1 });
  const task = await store.transition(id, { kind: "completed", at: 2, summary: "一张图片" });
  const calls: string[] = [];
  let owner = true;
  const launches: string[] = [];
  const make = (
    storage: PetLongTaskStore,
    run?: (params: Record<string, unknown>) => Promise<unknown>,
  ) => {
    const opts: PetDispatchOptions = {
      metadata: { ensure: async () => ({ petSessionId: "mimi" }) },
      hostCwd: dir,
      aggregator: {
        getSnapshot: () => ({
          sessions: [],
          pending: [],
          workMemorySegments: [],
          generation: 1,
          version: 1,
          observedAt: 1,
          workerState: "active",
        }),
        resolveNavigation: async () => ({ status: "not-found" }),
      },
      longTasks: {
        context: () => ({}),
        get: async (id) => storage.get(id),
        hasClosureReply: async (key) => storage.hasClosureReply(key),
        changeClosureClaim: (taskId, kind, claim, expectedRevision) =>
          storage.transition(taskId, { kind, claim, expectedRevision, at: 3 }),
        recordClosureDecision: (taskId, decision) =>
          storage.transition(taskId, { kind: "closure-decided", ...decision, at: 4 }),
        recordContinuationStarted: (taskId, key, launch) =>
          storage.transition(taskId, { kind: "continuation-started", key, ...launch, at: 5 }),
      },
      startWorkSession: async (input) => {
        launches.push(input.clientMessageId);
        return { sessionId: "original-work", cwd: "/original" };
      },
      hostActions: { gatewayReply: async (payload) => ({ text: payload.text }) },
      noticeTurns: { isOwnerConversation: () => owner, begin() {}, end() {} },
      worker: {
        requestWorker: async (_method, params) => {
          const scope = params.profileParams as { closureReceiptKey?: string };
          calls.push(scope.closureReceiptKey ? "joint" : params.injected ? "report" : "chat");
          return { ok: true, result: (await run?.(params)) ?? { text: "独立答复" } };
        },
      },
    };
    return new PetDispatchService(opts);
  };
  return {
    path,
    store,
    task,
    calls,
    make,
    launches,
    revoke: () => {
      owner = false;
    },
  };
}

for (const action of ["report", "continue"] as const)
  test(`one combined IM reply survives restart after ${action} commit`, async () => {
    const f = await fixture();
    const service = f.make(f.store, async (params) => {
      const scope = params.profileParams as {
        closureReceiptKey: string;
        gatewayReply: { attachments: string[] };
        runtimeContext: { claimedTaskReceipt: { result: string } };
      };
      expect(scope.closureReceiptKey).toBe(petLongTaskClosureKey(f.task));
      expect(scope.gatewayReply.attachments).toEqual(["image"]);
      expect(scope.runtimeContext.claimedTaskReceipt.result).toBe("一张图片");
      return {
        text: "ack",
        reason: "completed",
        extensions: {
          pet: {
            closureChoice: {
              key: scope.closureReceiptKey,
              action,
              ...(action === "continue" && { objective: "核对原文件" }),
            },
            hostActions: [{ kind: "gatewayReply", payload: { text: "资料已下载。" } }],
          },
        },
      };
    });
    const report = service.reportLongTaskClosure(f.task);
    const chat = await service.dispatch(message);
    expect(chat).toMatchObject({
      ok: true,
      suppressReply: true,
      result: { reason: "task_receipt" },
    });
    expect(await report).toMatchObject({
      text: "资料已下载。",
      continued: action === "continue",
      replyTo: { userMessageId: message.clientMessageId },
    });
    const restart = new PetLongTaskStore(f.path);
    await restart.load();
    const newHost = f.make(restart);
    const sameInput = await newHost.dispatch(message);
    expect(sameInput).toMatchObject({
      ok: true,
      suppressReply: true,
      result: { text: "资料已下载。" },
    });
    expect(await newHost.reportLongTaskClosure(restart.get(id)!)).toMatchObject({
      text: "资料已下载。",
      hostActions: [{ kind: "gatewayReply", ok: true }],
    });
    await restart.transition(id, {
      kind: "closure-recorded",
      at: 6,
      attempt: f.task.attempt,
      status: f.task.status,
    });
    await restart.clearTerminal();
    const afterClear = new PetLongTaskStore(f.path);
    await afterClear.load();
    expect(afterClear.get(id)).toBeUndefined();
    expect(await f.make(afterClear).dispatch(message)).toMatchObject({
      suppressReply: true,
      result: { text: "" },
    });
    expect(f.calls).toEqual(["joint"]);
    expect(f.launches).toEqual(
      action === "continue" ? [`pet-continuation:${petLongTaskClosureKey(f.task)}`] : [],
    );
  });

test("unrelated, ambiguous, wrong route, legacy origin and injected references remain independent", async () => {
  for (const command of [
    { ...message, message: "帮我看看天气" },
    { ...message, message: `${id} 和 ${other}` },
    ...[
      { target: "b" },
      { accountId: "b" },
      { accountId: undefined },
      { threadId: "b" },
      { senderId: "b" },
      { isDirectMessage: false },
      { originalMessage: "天气如何" },
      // Quoted prose is not parsed: a coincidental quote of the objective is
      // not a task reference, so the report stays independent.
      { originalMessage: "「下载资料并核对」好了吗？" },
    ].map((change) => ({ ...message, source: { ...source, ...change } })),
  ]) {
    const f = await fixture();
    const service = f.make(f.store);
    const report = service.reportLongTaskClosure(f.task);
    expect(await service.dispatch(command)).not.toHaveProperty("suppressReply", true);
    expect((await report).replyTo).toBeUndefined();
    expect(f.calls).toEqual(["chat", "report"]);
  }
});

test("user can reply to a host-verified notice or name the task id; a changed topic stays independent", async () => {
  for (const command of [
    { ...message, message: "下载好了吗？", source: { ...source, referencedTaskId: id } },
    { ...message, message: `先放一放 ${id}，我想问天气` },
  ]) {
    const f = await fixture();
    const separate = command.message.includes("天气");
    const service = f.make(f.store, async (params) => {
      const key = (params.profileParams as { closureReceiptKey?: string }).closureReceiptKey;
      return key
        ? {
            text: "答复",
            extensions: {
              pet: {
                closureChoice: { key, action: separate ? "separate" : "report" },
                hostActions: [
                  { kind: "gatewayReply", payload: { text: separate ? "天气预报" : "下载好了" } },
                ],
              },
            },
          }
        : { text: "独立任务汇报" };
    });
    const report = service.reportLongTaskClosure(f.task);
    const chat = await service.dispatch(command);
    if (separate) {
      expect(chat).toMatchObject({ hostActions: [{ payload: { text: "天气预报" } }] });
      expect(await report).toMatchObject({ text: "独立任务汇报" });
    } else {
      expect(chat).toMatchObject({ suppressReply: true });
      expect(await report).toMatchObject({ text: "下载好了" });
    }
  }
});

test("revocation or aborted model releases the lease; prior draft cannot settle the request", async () => {
  for (const revoke of [true, false]) {
    const f = await fixture();
    const service = f.make(f.store, async (params) => {
      const key = (params.profileParams as { closureReceiptKey?: string }).closureReceiptKey;
      if (!key) return { text: "单独报告" };
      if (revoke) f.revoke();
      return {
        reason: revoke ? "completed" : "aborted_streaming",
        text: "未确认",
        extensions: {
          pet: {
            closureChoice: { key, action: "report" },
            hostActions: [{ kind: "gatewayReply", payload: { text: "过时的草稿" } }],
          },
        },
      };
    });
    const report = service.reportLongTaskClosure(f.task);
    expect(await service.dispatch(message)).not.toHaveProperty("suppressReply", true);
    expect(await report).toMatchObject({ text: "单独报告" });
    expect(f.store.get(id)?.closureDecision?.replyTo).toBeUndefined();
    expect(f.store.get(id)?.closureClaim).toBeUndefined();
    expect(f.calls).toEqual(["joint", "report"]);
  }
});

test("a Host restart after claim and before a decision recovers the standalone report", async () => {
  const f = await fixture();
  await f.store.transition(id, {
    kind: "closure-claimed",
    at: 3,
    expectedRevision: f.task.revision,
    claim: {
      key: petLongTaskClosureKey(f.task),
      holder: "dead-host",
      managerSessionId: "mimi",
      userMessageId: "lost-chat",
    },
  });
  const restart = new PetLongTaskStore(f.path);
  await restart.load();
  expect(restart.get(id)?.closureClaim?.holder).toBe("dead-host");
  expect(await f.make(restart).reportLongTaskClosure(restart.get(id)!)).toMatchObject({
    text: "独立答复",
  });
  expect(restart.get(id)?.closureClaim).toBeUndefined();
  expect(f.calls).toEqual(["report"]);
});

test("joint task reply preserves the verified selection after cold restart", async () => {
  const f = await fixture(true);
  const service = f.make(f.store, async () => ({
    reason: "completed",
    text: "ack",
    extensions: {
      pet: {
        closureChoice: {
          key: petLongTaskClosureKey(f.task),
          action: "continue",
          objective: "核对原文件",
        },
        hostActions: [{ kind: "gatewayReply", payload: { text: "正在核对。" } }],
      },
    },
  }));
  const report = service.reportLongTaskClosure(f.task);
  await service.dispatch(message);
  expect((await report).continued).toBe(true);
  const cold = new PetLongTaskStore(f.path);
  await cold.load();
  expect(cold.get(id)?.closureDecision?.continuation).toMatchObject({
    targetSessionId: f.task.sessionId,
    executionTarget: f.task.executionTarget,
    executionBinding: f.task.executionBinding,
  });
  expect(f.launches).toHaveLength(1);
});
