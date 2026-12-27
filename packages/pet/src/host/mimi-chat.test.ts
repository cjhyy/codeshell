import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MimiChatLog } from "./mimi-chat-log.js";
import type { PetDispatchResult } from "./pet-dispatch-service.js";
import {
  applyMimiChatLines,
  EMPTY_MIMI_CHAT_VIEW,
  mimiChatRows,
  type MimiChatChange,
  type MimiChatDeliveryUpdate,
} from "../browser/mimi-chat.js";
import { HostedMimiChat, mimiSegmentDivider, type MimiChatWorker } from "./mimi-chat.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Progress = { progress: string[]; trailing?: string } | null;

/** A Hosted chat over a real log: the worker op is the only thing faked. */
async function setup(progress: Record<string, Progress> = {}) {
  const root = await mkdtemp(join(tmpdir(), "hosted-mimi-chat-"));
  roots.push(root);
  const log = new MimiChatLog({ sessionsRootDir: root, now: () => 1_000 });
  const changes: MimiChatChange[] = [];
  const onDisk: Promise<boolean>[] = [];
  const warnings: string[] = [];
  const progressReads: string[] = [];
  const permits: (Int32Array | undefined)[] = [];
  let failing = false;
  const mimiChat = async (method: string, raw: unknown, permit?: Int32Array) => {
    if (failing) throw Error("disk full");
    const input = raw as Record<string, unknown> & { petSessionId: string };
    if (method !== "mimi/chat.read" && method !== "mimi/chat.turnProgress") permits.push(permit);
    switch (method) {
      case "mimi/chat.append":
        return { lines: await log.append(input.petSessionId, input.entries as unknown[]) };
      case "mimi/chat.update":
        return { lines: await log.update(input.petSessionId, String(input.id), input.patch) };
      case "mimi/chat.delivery":
        return {
          lines: await log.delivery(
            input.petSessionId,
            String(input.key),
            input.update as MimiChatDeliveryUpdate,
          ),
        };
      case "mimi/chat.read":
        return log.read(input.petSessionId, input as { beforeSeq?: number; limit?: number });
      case "mimi/chat.turnProgress":
        progressReads.push(String(input.clientMessageId));
        return progress[String(input.clientMessageId)] ?? null;
    }
    throw Error(`unexpected ${method}`);
  };
  const chat = new HostedMimiChat({
    worker: { mimiChat: mimiChat as unknown as MimiChatWorker["mimiChat"] },
    sessionId: async () => "pet-one",
    changed: (change) => {
      changes.push(change);
      // Pushed only once it is on disk: a reader that loads now already has it.
      onDisk.push(
        log
          .read(change.petSessionId)
          .then((page) =>
            change.lines.every(
              (line) =>
                line.op !== "add" || page.entries.some((entry) => entry.id === line.entry.id),
            ),
          ),
      );
    },
    warn: (message) => warnings.push(message),
  });
  return {
    chat,
    log,
    changes,
    onDisk,
    warnings,
    progressReads,
    permits,
    fail: () => {
      failing = true;
    },
  };
}

const chatResult = (
  result: Record<string, unknown> = {},
  extra: Partial<Extract<PetDispatchResult, { type: "chat" }>> = {},
): PetDispatchResult => ({ ok: true, type: "chat", petSessionId: "pet-one", result, ...extra });

test("a desktop turn is the owner's row, what Mimi said on the way, her work and her reply", async () => {
  const { chat, log, changes, onDisk, progressReads } = await setup({
    "you-1": { progress: ["我先看看目录。"], trailing: "开始下载了，好了告诉你。" },
  });
  await chat.owner({ id: "you-1", text: "下载那个视频", from: "desktop" });
  await chat.finishTurn({
    answers: "you-1",
    result: chatResult(
      {},
      {
        delegation: {
          clientMessageId: "launch-1",
          task: "下载那个视频\n存到下载目录",
          workspacePath: "/work/project",
          sessionId: "work-1",
          reusedSession: false,
        },
      },
    ),
    progress: true,
    render: async () => ({ text: "开始下载了，好了告诉你。" }),
  });

  const page = await log.read("pet-one");
  expect(
    page.entries.map(({ id, who, kind, text, answers, work }) => ({
      id,
      who,
      kind,
      text,
      answers,
      work,
    })),
  ).toEqual([
    { id: "you-1", who: "you", kind: "text", text: "下载那个视频" },
    {
      id: "progress:you-1:0",
      who: "mimi",
      kind: "progress",
      text: "我先看看目录。",
      answers: "you-1",
    },
    {
      id: "work:launch-1",
      who: "mimi",
      kind: "work",
      text: "下载那个视频\n存到下载目录",
      answers: "you-1",
      work: { sessionId: "work-1", title: "下载那个视频", workspace: "/work/project" },
    },
    {
      id: "reply:you-1",
      who: "mimi",
      kind: "text",
      text: "开始下载了，好了告诉你。",
      answers: "you-1",
    },
  ] as never);
  expect(progressReads).toEqual(["you-1"]);
  // The turn's rows are one write, so a reader never sees half a turn; and what
  // the windows were pushed is exactly what a reload reads.
  expect(changes.map((change) => change.lines.length)).toEqual([1, 3]);
  expect(await Promise.all(onDisk)).toEqual([true, true]);
  const live = applyMimiChatLines(
    EMPTY_MIMI_CHAT_VIEW,
    changes.flatMap((change) => change.lines),
  );
  expect(mimiChatRows(live)).toEqual(page.entries);
});

test("a stopped turn keeps what Mimi had said; a failed one says why; none is left unanswered", async () => {
  const { chat, log } = await setup({ "you-2": { progress: [], trailing: "我正在整理" } });
  const silent = async () => ({ text: "" });
  await chat.finishTurn({
    answers: "you-2",
    result: chatResult({ reason: "aborted_streaming" }),
    progress: true,
    render: async () => ({ text: "我正在整理" }),
  });
  await chat.finishTurn({
    answers: "you-3",
    result: chatResult({ reason: "model_error" }),
    progress: false,
    render: silent,
  });
  await chat.finishTurn({
    answers: "you-4",
    result: { ok: false, code: "worker-error", message: "Mimi 没有启动" },
    progress: true,
    render: silent,
  });
  await chat.finishTurn({
    answers: "you-5",
    result: { thrown: new Error("lost") },
    progress: true,
    render: silent,
  });
  await chat.finishTurn({
    answers: "you-6",
    result: chatResult({ reason: "end_turn" }),
    progress: false,
    render: async () => ({ text: "  " }),
  });
  expect(
    (await log.read("pet-one")).entries.map(({ id, who, text, error }) => ({
      id,
      who,
      text,
      error,
    })),
  ).toEqual([
    { id: "progress:you-2:0", who: "mimi", text: "我正在整理" },
    { id: "stopped:you-2", who: "system", text: "已停止" },
    {
      id: "error:you-3",
      who: "system",
      text: "模型出错了，这一轮没有回复。",
      error: "model_error",
    },
    { id: "error:you-4", who: "system", text: "Mimi 没有启动", error: "worker-error" },
    { id: "error:you-5", who: "system", text: "这一轮出错了：lost", error: "lost" },
    { id: "reply:you-6", who: "system", text: "这一轮没有回复内容。" },
  ] as never);
});

test("a turn that failed halfway keeps what Mimi had said above the reason", async () => {
  const { chat, log } = await setup({
    "you-2": { progress: ["我先看看目录。"], trailing: "目录里一共有" },
    "you-3": { progress: [], trailing: "目录里一共有" },
  });
  await chat.finishTurn({
    answers: "you-2",
    result: chatResult({ reason: "model_error" }),
    progress: true,
    render: async () => ({ text: "Mimi 这次没能回复，请稍后重试。" }),
  });
  await chat.finishTurn({
    answers: "you-3",
    result: chatResult({ reason: "prompt_too_long" }),
    progress: true,
    render: async () => ({ text: "" }),
  });
  expect((await log.read("pet-one")).entries.map(({ id, text }) => [id, text])).toEqual([
    ["progress:you-2:0", "我先看看目录。"],
    ["progress:you-2:1", "目录里一共有"],
    ["reply:you-2", "Mimi 这次没能回复，请稍后重试。"],
    ["progress:you-3:0", "目录里一共有"],
    ["error:you-3", "对话太长，这一轮没能回复。可以发 /clear 开始新话题。"],
  ]);
});

test("an IM turn reads no progress, and a message merged into another turn adds no rows", async () => {
  const { chat, log, progressReads } = await setup({ "im-1": { progress: ["不该出现"] } });
  await chat.finishTurn({
    answers: "im-1",
    result: chatResult({ text: "好" }),
    progress: false,
    render: async () => ({ text: "好" }),
  });
  await chat.finishTurn({
    answers: "you-7",
    result: chatResult({}, { suppressReply: true }),
    progress: true,
    render: async () => ({ text: "不该出现" }),
  });
  expect(progressReads).toEqual([]);
  expect((await log.read("pet-one")).entries.map((entry) => entry.id)).toEqual(["reply:im-1"]);
});

test("a failed chat write is logged and never thrown into Mimi's turn", async () => {
  const { chat, warnings, changes, fail } = await setup();
  fail();
  await chat.owner({ id: "you-8", text: "hi", from: "desktop" });
  await chat.updateQuietly("you-8", { input: "queued" });
  await chat.finishTurn({
    answers: "you-8",
    result: chatResult(),
    progress: true,
    render: async () => ({ text: "hi" }),
  });
  expect(warnings).toEqual([
    "Mimi chat write failed",
    "Mimi chat write failed",
    "Mimi turn progress unavailable",
    "Mimi chat turn write failed",
  ]);
  expect(changes).toEqual([]);
  // A business caller does see the failure: its own write did not happen.
  await expect(
    chat.append([{ id: "notice:1", who: "mimi", kind: "notice", text: "x" }]),
  ).rejects.toThrow("disk full");
});

test("business callers write under their permit and cannot pick which chat they read", async () => {
  const { chat, permits } = await setup();
  const methods = chat.methods();
  const grant = {
    requestId: "request-1",
    permit: new Int32Array(new SharedArrayBuffer(4)),
    signal: new AbortController().signal,
    assertCurrent() {},
  };
  const { lines } = await methods["mimi/chat.append"](
    { entries: [{ id: "brief:morning:2026-12-11", who: "mimi", kind: "notice", text: "早报" }] },
    grant,
  );
  expect(lines).toHaveLength(1);
  expect(permits).toEqual([grant.permit]);
  const page = await methods["mimi/chat.read"](
    { petSessionId: "pet-two", limit: 5 } as never,
    grant,
  );
  expect(page.petSessionId).toBe("pet-one");
  expect(page.entries.map((entry) => entry.id)).toEqual(["brief:morning:2026-12-11"]);
  expect(() => methods["mimi/chat.update"]({ patch: {} } as never, grant)).toThrow(
    "Invalid Mimi chat row",
  );
});

test("a turn that opened a new topic gets a divider right before its message, with the brief", () => {
  const segments = [
    { id: "seg-1", startedAt: 1 },
    {
      id: "seg-2",
      startedAt: 2,
      boundaryBeforeMessageId: "you-9",
      brief: "未完成任务:\n- 下载视频",
    },
  ];
  const begin = { type: "begin", sessionId: "pet-one", clientMessageId: "you-9" } as const;
  const opened = { epoch: "e", revision: 2, segments, turn: {} };
  expect(mimiSegmentDivider(opened, begin)).toEqual([
    {
      id: "divider:seg-2",
      who: "system",
      kind: "divider",
      text: "未完成任务:\n- 下载视频",
      before: "you-9",
    },
  ]);
  // No new segment, a segment another turn opened, or another command: none.
  expect(mimiSegmentDivider({ epoch: "e", revision: 2, segments }, begin)).toEqual([]);
  expect(mimiSegmentDivider(opened, { ...begin, clientMessageId: "you-10" })).toEqual([]);
  expect(mimiSegmentDivider(opened, { type: "clear", sessionId: "pet-one" })).toEqual([]);
});
