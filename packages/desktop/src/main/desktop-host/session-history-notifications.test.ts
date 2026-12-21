import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { openStateStorage, sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { createSessionIndex } from "@cjhyy/code-shell-server/storage";
import { mapTaskInboxRecord } from "../task-inbox/task-inbox-mappers.js";
import { HostOutput } from "./host-output.js";
import type { OutputStore } from "./output-lane.js";
import { notifySessionHistory } from "./session-history-notifications.js";
import { StoredDesktopOutput, type OutputPublication } from "./stored-output.js";

test("HostOutput 成功发布的各来源帧只按事件里的有效游标通知，通知失败仍交付整批输出", async () => {
  const events = [
    { type: "session_user_message" },
    { type: "text_delta" },
    { type: "text_delta", outputCursor: "" },
    { type: "text_delta", outputCursor: 7 },
    { type: "text_delta", outputCursor: "   " },
    { type: "text_delta", outputCursor: "first" },
    { type: "session_user_message", outputCursor: "second" },
    { type: "turn_complete", outputCursor: "third" },
  ];
  const frames: OutputPublication[] = events.map((event, i) => ({
    origin: i === 6 ? "external" : i === 7 ? "owned" : "worker",
    envelope: { sessionId: "s" + i, event, seq: i + 1, epoch: "fixture" },
  }));
  const notified: string[] = [];
  const delivered: OutputPublication[] = [];
  const faults: unknown[] = [];
  const index = {
    outputPublished(id: string) {
      notified.push(id);
      if (id === "s5") throw new Error("模拟通知失败");
    },
  };
  const output = new HostOutput(
    Promise.resolve({ request: async () => ({ frames, diagnostics: [] }) } as OutputStore),
    (batch) => {
      for (const frame of batch) {
        notifySessionHistory(index, frame);
        delivered.push(frame);
      }
    },
    () => {},
    () => {},
    (error) => faults.push(error),
  );
  output.push("fixture");
  await output.drain();
  expect(notified).toEqual(["s5", "s6", "s7"]);
  expect(faults).toEqual([]);
  expect(delivered).toEqual(frames);
});

test("真实桌面任务线程隔离损坏的历史库，目录与任务继续读写，移开原件后再通知恢复", async () => {
  const home = mkdtempSync(join(tmpdir(), "desktop-history-worker-"));
  const sessions = join(home, "worker", "sessions");
  const historyDirectory = join(home, "session-v2");
  const taskInboxDirectory = join(home, "task-inbox");
  mkdirSync(historyDirectory);
  mkdirSync(taskInboxDirectory);
  const file = join(historyDirectory, "history-2.sqlite");
  const manager = new SessionManager(sessions);
  const id = "session-one";
  const { state } = manager.create(home, "fixture", "fixture", id, null, "desktop");
  manager.startSessionRun(state, "run");
  const journal = new SessionOutputJournal(sessions, id, "run");
  const event = { type: "text_delta", text: "首段", runId: "run" } as const;
  const outputCursor = journal.append(event);
  const storage = openStateStorage(sessions, {
    workerUrl: new URL("../task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("./storage-reader.ts", import.meta.url),
    workerConfig: { historyDirectory, taskInboxDirectory },
  });
  const index = createSessionIndex(sessions, {
    historyDirectory,
    storage,
    maintenanceUrl: new URL("./session-index-maintenance-worker.ts", import.meta.url),
  });
  const db = await storage;
  async function verifyState(title: string) {
    expect(db.mode).toBe("sqlite");
    expect(await db.query("sessions/list", { sessionId: id, limit: 1 })).toMatchObject({
      sessions: [{ id }],
    });
    const task = mapTaskInboxRecord({
      source: "session",
      sourceId: title,
      sessionId: id,
      status: "done",
      title,
      createdAt: 1,
      updatedAt: 2,
      sourceRevision: "1",
    });
    expect(
      await db.request("tasks/reconcile", { sources: [{ source: "session", records: [task] }] }),
    ).toMatchObject({ changed: true });
    expect(await db.query("tasks/get", { taskKey: task.taskKey })).toMatchObject({
      record: { title },
    });
  }
  try {
    await index.reconcile();
    await verifyState("before");
    const damage = Buffer.alloc(8192, 0x44);
    writeFileSync(file, damage);
    expect(await db.request<{ status: string }>("session-history/project", id)).toEqual({
      status: "unavailable",
    });
    expect(readFileSync(file)).toEqual(damage);
    await verifyState("during");
    await rejects(db.request("session-v2/unknown"), {
      message: "Unknown Session v2 storage command",
    });
    await rejects(db.request("session-history/unknown"), {
      message: "Unknown task storage command",
    });
    renameSync(file, file + ".saved");
    const { frames } = new StoredDesktopOutput(sessions).mutate({
      type: "publish",
      sessionId: id,
      event: { ...event, outputCursor },
    });
    expect(frames).toHaveLength(1);
    notifySessionHistory(index, frames[0]!);
    await index.close();
    await verifyState("after");
    await db.close();
    const history = sqliteDriver()!(file, true);
    try {
      expect(
        history.get<{ sessionId: string; nextSequence: number }>(
          "SELECT sessionId, nextSequence FROM projection_state",
        ),
      ).toEqual({
        sessionId: id,
        nextSequence: 2,
      });
      expect(
        history.get<{ text: string }>(
          "SELECT json_extract(json, '$.text.text') AS text FROM items",
        ),
      ).toEqual({
        text: "首段",
      });
    } finally {
      history.close();
    }
    expect(readFileSync(file + ".saved")).toEqual(damage);
  } finally {
    await index.close();
    await db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
