import { describe, expect, test } from "bun:test";
import {
  mimiClosureRowId,
  mimiCorrectedResult,
  mimiRunEnding,
  mimiTurnRows,
} from "./mimi-chat-turn-rows";

describe("mimiTurnRows", () => {
  test("progress, work cards and the reply all point back to the owner message", () => {
    const rows = mimiTurnRows({
      answers: "pet-1",
      progress: { progress: ["我先看看", "都好了"], trailing: "ignored" },
      delegations: [
        {
          clientMessageId: "mimi-launch-v1:abc",
          task: "修复登录页\n细节……",
          workspacePath: "/repo",
          sessionId: "s-1",
          taskId: "t-1",
          reusedSession: false,
        },
      ],
      reply: {
        text: "都好了",
        attachments: [
          { kind: "image", name: "qr.png", path: "/tmp/qr.png", mimeType: "image/png" },
        ],
      },
    });
    expect(rows).toEqual([
      { id: "progress:pet-1:0", who: "mimi", kind: "progress", text: "我先看看", answers: "pet-1" },
      {
        id: "work:mimi-launch-v1:abc",
        who: "mimi",
        kind: "work",
        text: "修复登录页\n细节……",
        answers: "pet-1",
        work: { sessionId: "s-1", title: "修复登录页", taskId: "t-1", workspace: "/repo" },
      },
      {
        id: "reply:pet-1",
        who: "mimi",
        kind: "text",
        text: "都好了",
        answers: "pet-1",
        attachments: [{ kind: "image", name: "qr.png", path: "/tmp/qr.png", mime: "image/png" }],
      },
    ]);
  });

  test("a stopped turn keeps what was said and ends with a stop note", () => {
    expect(
      mimiTurnRows({ answers: "a", progress: { progress: ["一"], trailing: "二" }, stopped: true }),
    ).toEqual([
      { id: "progress:a:0", who: "mimi", kind: "progress", text: "一", answers: "a" },
      { id: "progress:a:1", who: "mimi", kind: "progress", text: "二", answers: "a" },
      { id: "stopped:a", who: "system", kind: "text", text: "已停止", answers: "a" },
    ]);
  });

  test("a failure or an empty turn still writes a row for the owner message", () => {
    expect(mimiTurnRows({ answers: "a", failure: { text: "出错了", error: "boom" } })).toEqual([
      { id: "error:a", who: "system", kind: "text", text: "出错了", error: "boom", answers: "a" },
    ]);
    expect(mimiTurnRows({ answers: "a", reply: { text: "  " } })).toEqual([
      { id: "reply:a", who: "system", kind: "text", text: "这一轮没有回复内容。", answers: "a" },
    ]);
  });

  test("an IM reply carries its delivery and its link", () => {
    expect(
      mimiTurnRows({
        answers: "im:wechat:1",
        reply: { text: "看这里", button: { text: "打开", url: "https://example.test/x" } },
        delivery: { channel: "wechat", state: "sending", key: "k" },
      }),
    ).toEqual([
      {
        id: "reply:im:wechat:1",
        who: "mimi",
        kind: "text",
        text: "看这里\n\n打开：https://example.test/x",
        answers: "im:wechat:1",
        delivery: { channel: "wechat", state: "sending", key: "k" },
      },
    ]);
  });
});

describe("mimiRunEnding", () => {
  test("maps terminal reasons", () => {
    expect(mimiRunEnding("aborted_tools")).toEqual({ stopped: true });
    expect(mimiRunEnding("model_error")).toEqual({
      failure: { text: "模型出错了，这一轮没有回复。", error: "model_error" },
    });
    expect(mimiRunEnding("completed")).toBeUndefined();
    expect(mimiRunEnding(undefined)).toBeUndefined();
  });
});

describe("closure corrections", () => {
  const task = (overrides: Partial<Parameters<typeof mimiCorrectedResult>[0]> = {}) => ({
    status: "completed" as const,
    attempt: 2,
    resultSummary: "下载完成，共 3 个文件",
    events: [{ kind: "result-updated" as const, at: 5, attempt: 2 }],
    ...overrides,
  });

  test("a closure row is per task attempt", () => {
    expect(mimiClosureRowId({ id: "task-1", attempt: 2 })).toBe("closure:task-1:2");
  });

  test("only a result updated for the current attempt corrects the closure", () => {
    expect(mimiCorrectedResult(task() as never)).toBe("下载完成，共 3 个文件");
    expect(mimiCorrectedResult(task({ status: "failed", lastError: "磁盘满了" }) as never)).toBe(
      "磁盘满了",
    );
    // An earlier attempt's correction, no correction, an empty result, a live task: none.
    expect(
      mimiCorrectedResult(
        task({ events: [{ kind: "result-updated", at: 5, attempt: 1 }] } as never) as never,
      ),
    ).toBeUndefined();
    expect(mimiCorrectedResult(task({ events: [] }) as never)).toBeUndefined();
    expect(mimiCorrectedResult(task({ resultSummary: "  " }) as never)).toBeUndefined();
    expect(mimiCorrectedResult(task({ status: "running" } as never) as never)).toBeUndefined();
  });
});
