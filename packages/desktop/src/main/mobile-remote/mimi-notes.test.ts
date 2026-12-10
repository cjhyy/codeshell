import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMimiChatNotes } from "./mimi-notes.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function transcript(lines: object[]): string {
  const dir = mkdtempSync(join(tmpdir(), "mimi-notes-"));
  dirs.push(dir);
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return file;
}
const message = (data: object, timestamp?: number) => ({ type: "message", data, timestamp });

test("briefs, notices and delivery receipts become notes placed after their turn", async () => {
  const file = transcript([
    message(
      {
        role: "assistant",
        content: "早上好",
        clientMessageId: "pet-host-action-brief:morning:0",
        displayOnly: true,
      },
      1,
    ),
    message({ role: "user", content: "在吗", clientMessageId: "im:wechat:a" }, 2),
    message({ role: "assistant", content: "在的，有什么事？" }, 3),
    message(
      {
        role: "assistant",
        content: "明天九点提醒你",
        clientMessageId: "pet-host-action-replace-delivery-wechat:im:wechat:a",
        displayOnly: true,
      },
      4,
    ),
    message({ role: "user", content: "看看", clientMessageId: "mobile-b" }, 5),
    message(
      {
        role: "user",
        content: "shown elsewhere",
        clientMessageId: "report-user",
        displayOnly: true,
      },
      6,
    ),
    message(
      {
        role: "assistant",
        content: [{ type: "text", text: "【早报】\n昨天做了两件事" }],
        clientMessageId: "pet-host-action-brief:morning:1",
        displayOnly: true,
      },
      7,
    ),
    message({
      role: "assistant",
      content: "  ",
      clientMessageId: "pet-host-action-empty",
      displayOnly: true,
    }),
    message({
      role: "assistant",
      content: "model text",
      clientMessageId: "pet-host-action-not-display-only",
    }),
    { type: "tool_use", data: { name: "Read" } },
    "{broken",
  ]);
  expect(await readMimiChatNotes(file)).toEqual([
    { id: "pet-host-action-brief:morning:0", text: "早上好", at: 1 },
    {
      id: "pet-host-action-replace-delivery-wechat:im:wechat:a",
      text: "明天九点提醒你",
      at: 4,
      replaces: "im:wechat:a",
      channel: "wechat",
    },
    {
      id: "pet-host-action-brief:morning:1",
      text: "【早报】\n昨天做了两件事",
      at: 7,
      after: "mobile-b",
    },
  ]);
});

test("a tail window skips its cut first line, and a missing transcript has no notes", async () => {
  const long = message({ role: "user", content: "x".repeat(200), clientMessageId: "old" });
  const brief = message({
    role: "assistant",
    content: "brief",
    clientMessageId: "pet-host-action-brief:1",
    displayOnly: true,
  });
  const file = transcript([long, brief]);
  expect(await readMimiChatNotes(file, JSON.stringify(brief).length + 20)).toEqual([
    { id: "pet-host-action-brief:1", text: "brief" },
  ]);
  expect(await readMimiChatNotes(join(file, "..", "missing.jsonl"))).toEqual([]);
});
