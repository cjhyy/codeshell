import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mimiTranscriptHasConversation,
  mimiTurnProgressFromRecords,
  readMimiTurnProgress,
} from "./mimi-turn-progress";

const user = (id: string, extra: Record<string, unknown> = {}) => ({
  type: "message",
  data: { role: "user", clientMessageId: id, content: "hi", ...extra },
});
const say = (content: unknown, extra: Record<string, unknown> = {}) => ({
  type: "message",
  data: { role: "assistant", content, ...extra },
});
const tool = (toolName: string) => ({ type: "tool_use", data: { toolName, toolCallId: "t" } });
const result = (toolName: string) => ({ type: "tool_result", data: { toolName } });
const done = (id: string) => ({ type: "run_result", data: { clientMessageId: id, result: {} } });

describe("mimiTurnProgressFromRecords", () => {
  test("text before each tool call is progress; the last words trail", () => {
    expect(
      mimiTurnProgressFromRecords([
        say("我先看看"),
        tool("Sessions"),
        say([{ type: "tool_use", name: "Sessions" }]),
        result("Sessions"),
        say([
          { type: "text", text: "再查一下" },
          { type: "tool_use", name: "Focus" },
        ]),
        result("Focus"),
        say("都好了"),
        { type: "turn_boundary", data: {} },
      ]),
    ).toEqual({ progress: ["我先看看", "再查一下"], trailing: "都好了" });
  });

  test("after a reply tool the host's text is the reply", () => {
    expect(
      mimiTurnProgressFromRecords([
        say("我派个活"),
        tool("DelegateWork"),
        say([{ type: "tool_use", name: "DelegateWork" }]),
        result("DelegateWork"),
        say("已经派好了"),
      ]),
    ).toEqual({ progress: ["我派个活"] });
  });

  test("skips messages the host only displays and steered owner messages", () => {
    expect(
      mimiTurnProgressFromRecords([
        say("回执", { displayOnly: true }),
        say("先说一句"),
        tool("Sessions"),
        user("steered", { steerId: "s" }),
        say("好"),
      ]),
    ).toEqual({ progress: ["先说一句"], trailing: "好" });
  });
});

describe("readMimiTurnProgress", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mimi-turn-progress-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (records: unknown[]) => {
    const file = join(dir, "transcript.jsonl");
    writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    return file;
  };

  test("reads the latest finished run of that message from the tail", async () => {
    const file = write([
      user("a"),
      say("旧的一轮"),
      tool("Sessions"),
      done("a"),
      user("b"),
      say("第一句"),
      tool("Sessions"),
      result("Sessions"),
      say("x".repeat(300)),
      tool("Focus"),
      say("回复"),
      done("b"),
      say("宿主回执", { displayOnly: true, clientMessageId: "b" }),
      user("c"),
    ]);
    expect(await readMimiTurnProgress(file, "b", { chunkBytes: 64 })).toEqual({
      progress: ["第一句", "x".repeat(300)],
      trailing: "回复",
    });
    expect(await readMimiTurnProgress(file, "a")).toEqual({ progress: ["旧的一轮"] });
  });

  test("is undefined until the run's result is written", async () => {
    const file = write([user("b"), say("第一句"), tool("Sessions")]);
    expect(await readMimiTurnProgress(file, "b")).toBeUndefined();
    expect(await readMimiTurnProgress(join(dir, "missing.jsonl"), "b")).toBeUndefined();
  });

  test("gives up beyond the scan budget", async () => {
    const file = write([user("b"), say("y".repeat(5_000)), tool("Sessions"), done("b")]);
    expect(await readMimiTurnProgress(file, "b", { maxScanBytes: 1_000, chunkBytes: 256 })).toBe(
      undefined,
    );
  });

  test("knows whether the owner ever talked with Mimi, across chunk edges", async () => {
    const small = { chunkBytes: 7 };
    expect(await mimiTranscriptHasConversation(join(dir, "missing.jsonl"))).toBe(false);
    // Only Mimi's own or display-only lines: no conversation yet.
    let file = write([
      { type: "meta", data: {} },
      say("你好，我是 Mimi"),
      user("shown", { displayOnly: true, content: "显示用" }),
    ]);
    expect(await mimiTranscriptHasConversation(file, small)).toBe(false);
    file = write([say("早上好，今天的安排如下"), user("a", { content: "帮我看看下载目录" })]);
    expect(await mimiTranscriptHasConversation(file, small)).toBe(true);
    // The last line needs no newline; a far-off message is past the budget.
    writeFileSync(file, JSON.stringify(user("b")));
    expect(await mimiTranscriptHasConversation(file, small)).toBe(true);
    file = write([say("x".repeat(4_000)), user("c")]);
    expect(await mimiTranscriptHasConversation(file, { maxScanBytes: 1_000 })).toBe(false);
  });
});
