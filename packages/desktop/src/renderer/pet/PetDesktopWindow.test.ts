import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PetLongTask, PetLongTaskSnapshot } from "../../preload/types";
import type { PetChatRow } from "./mimiChatView";
import { PetMiniMarkdown, selectMiniChatRows } from "./PetDesktopWindow";

function task(id: string, completedAt: number): PetLongTask {
  return {
    schemaVersion: 1,
    id,
    originClientMessageId: `im:${id}`,
    objective: id,
    workspacePath: "/work",
    sessionId: `work-${id}`,
    verificationMode: "turn",
    status: "completed",
    phase: "finalizing",
    attempt: 1,
    revision: 2,
    createdAt: 100,
    updatedAt: completedAt,
    completedAt,
    artifacts: [],
    events: [],
  } as PetLongTask;
}

function tasks(...items: PetLongTask[]): PetLongTaskSnapshot {
  return { revision: 1, observedAt: 500, tasks: items };
}

const closure = (taskId: string, text: string): PetChatRow => ({
  id: `closure:${taskId}:1`,
  role: "assistant",
  text,
  work: { sessionId: `work-${taskId}`, title: taskId, taskId },
});

describe("Pet desktop mini chat", () => {
  test("shows the conversation, work cards and how failed turns ended", () => {
    const rows: PetChatRow[] = [
      { id: "divider:history", role: "segment-divider", text: "更早的对话不在这里" },
      { id: "a", role: "user", text: "去下载视频" },
      { id: "reply:a", role: "assistant", text: "已经派出去了" },
      {
        id: "work:d1",
        role: "delegation",
        text: "下载视频",
        delegation: {
          clientMessageId: "work:d1",
          sessionId: "session-1",
          task: "下载视频",
          workspacePath: "/tmp/video",
          reusedSession: false,
        },
      },
      { id: "b", role: "user", text: "再试一次" },
      { id: "error:b", role: "system", text: "Mimi 这次没能回复", error: "boom" },
    ];
    expect(selectMiniChatRows(rows).map((row) => row.role)).toEqual([
      "user",
      "assistant",
      "delegation",
      "user",
      "system",
    ]);

    const source = readFileSync(join(import.meta.dir, "PetDesktopWindow.tsx"), "utf8");
    expect(source).toContain("<PetDelegationCard");
    expect(source).toContain("compact");
    expect(source).toContain("onOpen={() => openDelegation");
  });

  test("omits rows before the latest Mimi topic divider", () => {
    const rows = selectMiniChatRows([
      { id: "old-u", role: "user", text: "旧话题" },
      { id: "old-a", role: "assistant", text: "旧回答" },
      { id: "divider:seg", role: "segment-divider", text: "上一段纪要", topic: true },
      { id: "new-u", role: "user", text: "新话题" },
      { id: "new-a", role: "assistant", text: "新回答" },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["new-u", "new-a"]);
  });

  test("hides a seen completion and keeps only later conversation", () => {
    const rows = selectMiniChatRows(
      [
        { id: "request", role: "user", text: "查 JPEG" },
        { id: "accepted", role: "assistant", text: "已派出" },
        closure("pet-task-jpeg", "JPEG 调查结果"),
        { id: "later-u", role: "user", text: "新的问题" },
        { id: "later-a", role: "assistant", text: "新的回答" },
      ],
      tasks(task("pet-task-jpeg", 300)),
      { baselineAt: 50, seenCompletionKeys: ["completed-task:pet-task-jpeg:300"] },
    );
    expect(rows.map((row) => row.id)).toEqual(["later-u", "later-a"]);
  });

  test("keeps an unread completion result visible", () => {
    const rows = selectMiniChatRows(
      [{ id: "request", role: "user", text: "新任务" }, closure("pet-task-new", "尚未查看的结果")],
      tasks(task("pet-task-new", 300)),
      { baselineAt: 50, seenCompletionKeys: [] },
    );
    expect(rows.map((row) => row.id)).toEqual(["request", "closure:pet-task-new:1"]);
  });

  test("renders assistant markdown in the mini chat", () => {
    const html = renderToStaticMarkup(
      React.createElement(PetMiniMarkdown, {
        text: "已派到 **codeshell workspace**，检查 `probeJpeg()`。",
      }),
    );

    expect(html).toContain("<strong>codeshell workspace</strong>");
    expect(html).toContain("<code>probeJpeg()</code>");
    expect(html).not.toContain("**codeshell workspace**");
  });
});
