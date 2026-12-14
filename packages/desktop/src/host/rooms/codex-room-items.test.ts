import { describe, expect, test } from "bun:test";
import { CodexEventTranslator } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import { RoomItemDetails, type RoomItemDetailIo } from "@cjhyy/code-shell-host/external-rooms";
import { codexRoomToolResult, previewText } from "./codex-room-items.js";

const thread = "room-thread";

/** Translate app-server frames the way the unified Codex connection does. */
function translated(items: Array<Record<string, unknown>>) {
  const translator = new CodexEventTranslator({ threadId: thread, sessionId: "room" });
  translator.translate({ method: "turn/started", params: { threadId: thread, turn: { id: "t" } } });
  return items.flatMap((item) =>
    translator
      .translate({ method: "item/completed", params: { threadId: thread, turnId: "t", item } })
      .flatMap((event) => (event.type === "tool_result" ? [event.result] : [])),
  );
}

function memoryStore() {
  const files = new Map<string, Uint8Array>();
  const io: RoomItemDetailIo = {
    writeDetail(dir, id, entries) {
      for (const [name, bytes] of Object.entries(entries)) files.set(`${dir}/${id}/${name}`, bytes);
    },
    async readFile(path) {
      const bytes = files.get(path);
      if (!bytes) throw Error("ENOENT");
      return bytes;
    },
    async readSlice(path, offset, length) {
      const bytes = files.get(path);
      if (!bytes) throw Error("ENOENT");
      return { bytes: bytes.subarray(offset, offset + length), size: bytes.length };
    },
  };
  return new RoomItemDetails((room) => `/rooms/${room}`, io);
}

async function readPart(
  details: RoomItemDetails,
  room: string,
  detailId: string,
  toolId: string,
  part: "text" | number,
) {
  let text = "";
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const chunk = await details.read(room, { detailId, toolId, part, offset });
    text += chunk.text;
    offset = chunk.nextOffset;
  }
  return text;
}

describe("Codex room tool results", () => {
  test("a command result longer than the preview keeps its whole public body", async () => {
    const output = "输出🙂".repeat(300) + "\n结尾行";
    const [result] = translated([
      {
        id: "cmd-1",
        type: "commandExecution",
        command: "ls",
        aggregatedOutput: output,
        exitCode: 0,
      },
    ]);
    const event = codexRoomToolResult(result!);
    expect(event.summary.length).toBeLessThanOrEqual(400);
    expect(event.summary).toBe(previewText(output));
    expect(event.detail).toEqual({ text: output });
    const details = memoryStore();
    const ref = details.record("room", "cmd-1", event.detail!, event.summary);
    expect(ref.status).toBe("full");
    expect(await readPart(details, "room", ref.id!, "cmd-1", "text")).toBe(output);
  });

  test("the preview never ends with half of a surrogate pair", () => {
    const text = "a".repeat(399) + "🙂" + "tail";
    expect(previewText(text)).toBe("a".repeat(399));
  });

  test("an app-server fileChange item becomes per-file diffs, not a 400-character JSON prefix", async () => {
    const big =
      "@@ -1,1 +1,600 @@\n-old\n" +
      Array.from({ length: 600 }, (_, i) => `+行${i}`).join("\n") +
      "\n";
    const [result] = translated([
      {
        id: "fc-9",
        type: "fileChange",
        status: "completed",
        changes: [
          { path: "src/new.ts", kind: { type: "add" }, diff: "export {};\n" },
          { path: "src/old.ts", kind: { type: "delete" }, diff: "gone\n" },
          { path: "src/big.ts", kind: { type: "update", move_path: null }, diff: big },
        ],
      },
    ]);
    const event = codexRoomToolResult(result!);
    expect(event.summary).toBe(
      "改动 3 个文件：新增 src/new.ts (+1 −0)，删除 src/old.ts (+0 −1)，修改 src/big.ts (+600 −1)",
    );
    expect(event.detail?.text).toBeUndefined();
    expect(event.detail?.files?.map((file) => file.path)).toEqual([
      "src/new.ts",
      "src/old.ts",
      "src/big.ts",
    ]);
    const details = memoryStore();
    const ref = details.record("room", "fc-9", event.detail!, event.summary);
    expect(ref.files?.[2]).toMatchObject({ added: 600, removed: 1, diffFormat: "unified" });
    expect(await readPart(details, "room", ref.id!, "fc-9", 2)).toBe(big);
    expect(await readPart(details, "room", ref.id!, "fc-9", 0)).toBe("export {};\n");
  });

  test("a declined fileChange keeps its reason and the file list", () => {
    const [result] = translated([
      {
        id: "fc-2",
        type: "fileChange",
        status: "declined",
        changes: [{ path: "a.md", kind: { type: "update" }, diff: "@@\n-a\n+b\n" }],
      },
    ]);
    const event = codexRoomToolResult(result!);
    expect(event.isError).toBe(true);
    expect(event.summary.startsWith("fileChange was declined. · 改动 1 个文件")).toBe(true);
    expect(event.detail?.text).toBe("fileChange was declined.");
  });

  test("sensitive results keep only their public display field, else nothing", () => {
    expect(
      codexRoomToolResult({ id: "s", toolName: "x", result: "secret", sensitive: true }),
    ).toEqual({
      type: "tool_result",
      id: "s",
      summary: "结果已隐藏",
      isError: false,
      detail: { withheld: true },
    });
    const shown = codexRoomToolResult({
      id: "s",
      toolName: "fileChange",
      result: JSON.stringify([{ path: "k", kind: { type: "add" }, diff: "secret" }]),
      sensitive: true,
      displayResult: "已更新 1 个文件",
    });
    expect(shown.summary).toBe("已更新 1 个文件");
    expect(shown.detail).toEqual({ text: "已更新 1 个文件" });
  });

  test("a malformed fileChange result stays plain text", () => {
    const event = codexRoomToolResult({ id: "f", toolName: "fileChange", result: "{broken" });
    expect(event.detail).toEqual({ text: "{broken" });
  });
});
