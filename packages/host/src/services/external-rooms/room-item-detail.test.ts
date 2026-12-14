import { describe, expect, test } from "bun:test";
import {
  chunkLength,
  ROOM_ITEM_DETAIL_CHUNK_BYTES,
  RoomItemDetailError,
  RoomItemDetails,
  sanitizeRoomItemDetailRef,
  type RoomItemDetailChunk,
  type RoomItemDetailIo,
  type RoomItemDetailRequest,
} from "./room-item-detail.js";
import { parseRoomMessage } from "./room-history-reader.js";

/** Whole-store memory filesystem: nothing touches disk. */
function memoryIo() {
  const files = new Map<string, Uint8Array>();
  let failWrites = false;
  const io: RoomItemDetailIo = {
    writeDetail(dir, id, entries) {
      if (failWrites) throw Error("disk full");
      for (const [name, bytes] of Object.entries(entries)) files.set(`${dir}/${id}/${name}`, bytes);
    },
    async readFile(path, maxBytes) {
      const bytes = files.get(path);
      if (!bytes) throw Error("ENOENT");
      if (bytes.length > maxBytes) throw Error("too large");
      return bytes;
    },
    async readSlice(path, offset, length) {
      const bytes = files.get(path);
      if (!bytes) throw Error("ENOENT");
      return { bytes: bytes.subarray(offset, offset + length), size: bytes.length };
    },
  };
  return {
    io,
    files,
    failNextWrites() {
      failWrites = true;
    },
  };
}

let ids = 0;
function store(memory = memoryIo()) {
  const details = new RoomItemDetails(
    (room) => `/rooms/${room}`,
    memory.io,
    () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`,
  );
  return { details, memory };
}

async function readAll(
  details: RoomItemDetails,
  room: string,
  request: Omit<RoomItemDetailRequest, "offset">,
) {
  const chunks: RoomItemDetailChunk[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const chunk = await details.read(room, { ...request, offset });
    chunks.push(chunk);
    offset = chunk.nextOffset;
  }
  return chunks;
}

describe("room item details", () => {
  test("two results sharing their first 400 characters keep their different tails", async () => {
    const { details } = store();
    const head = "相同的开头🙂".repeat(80);
    const a = head + "\n尾部 A";
    const b = head + "\n尾部 B";
    const refA = details.record("room-a", "call-1", { text: a }, a.slice(0, 400));
    const refB = details.record("room-a", "call-2", { text: b }, b.slice(0, 400));
    expect(refA.status).toBe("full");
    expect(refA.id).not.toBe(refB.id);
    const [chunkA] = await readAll(details, "room-a", {
      detailId: refA.id!,
      toolId: "call-1",
      part: "text",
    });
    const [chunkB] = await readAll(details, "room-a", {
      detailId: refB.id!,
      toolId: "call-2",
      part: "text",
    });
    expect(chunkA!.text).toBe(a);
    expect(chunkB!.text).toBe(b);
    expect(chunkA!.bytes).toBe(new TextEncoder().encode(a).length);
  });

  test("short complete results stay inline; hidden and sensitive bodies are never stored", () => {
    const { details, memory } = store();
    expect(details.record("r", "c", { text: "ok" }, "ok")).toEqual({ status: "inline" });
    expect(details.record("r", "c", { withheld: true }, "结果已隐藏")).toEqual({
      status: "withheld",
    });
    expect(memory.files.size).toBe(0);
  });

  test("a store failure degrades to summary_only without throwing", () => {
    const memory = memoryIo();
    const { details } = store(memory);
    memory.failNextWrites();
    expect(details.record("r", "c", { text: "x".repeat(900) }, "x".repeat(400))).toEqual({
      status: "summary_only",
    });
  });

  test("long UTF-8 bodies page on code point and line boundaries, without loss or overlap", async () => {
    const { details } = store();
    // Mixed CJK, emoji (4-byte), CRLF lines and a final line without a break.
    const lines: string[] = [];
    for (let i = 0; i < 4000; i++) lines.push(`第${i}行 emoji 🧪🙂 data ${"é".repeat(i % 7)}`);
    const text = lines.join("\r\n") + "\r\n末行无换行🙂";
    const ref = details.record("r", "c", { text }, text.slice(0, 400));
    const chunks = await readAll(details, "r", { detailId: ref.id!, toolId: "c", part: "text" });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
    for (const chunk of chunks.slice(0, -1)) {
      expect(new TextEncoder().encode(chunk.text).length).toBeLessThanOrEqual(
        ROOM_ITEM_DETAIL_CHUNK_BYTES,
      );
      expect(chunk.text.endsWith("\n")).toBe(true);
    }
    // A re-read of the same page (reconnect) returns identical bytes and cursor.
    const again = await details.read("r", {
      detailId: ref.id!,
      toolId: "c",
      part: "text",
      offset: chunks[1]!.offset,
    });
    expect(again).toEqual(chunks[1]!);
  });

  test("chunk boundaries never split a code point or a CRLF pair when no line break is near", () => {
    const emoji = new TextEncoder().encode("🙂".repeat(20));
    const length = chunkLength(emoji, emoji.length, 10);
    expect(length).toBe(8);
    const crlf = new TextEncoder().encode("a".repeat(9) + "\r\n" + "b");
    expect(chunkLength(crlf, crlf.length, 10)).toBe(9);
  });

  test("multi-file changes keep add, delete and update diffs with their counts", async () => {
    const { details } = store();
    const ref = details.record(
      "r",
      "fc",
      {
        text: "[]",
        files: [
          {
            path: "a.ts",
            kind: "add",
            diff: "x\ny\n",
            diffFormat: "content",
            added: 2,
            removed: 0,
          },
          {
            path: "b.ts",
            kind: "delete",
            diff: "z\n",
            diffFormat: "content",
            added: 0,
            removed: 1,
          },
          {
            path: "c.ts",
            kind: "update",
            movePath: "d.ts",
            diff: "@@ -1 +1 @@\n-1\n+2\n",
            diffFormat: "unified",
            added: 1,
            removed: 1,
          },
          { path: "e.ts", kind: "update", added: 0, removed: 0 },
        ],
      },
      "修改 4 个文件",
    );
    expect(ref.files?.map((file) => [file.path, file.kind, file.added, file.removed])).toEqual([
      ["a.ts", "add", 2, 0],
      ["b.ts", "delete", 0, 1],
      ["c.ts", "update", 1, 1],
      ["e.ts", "update", 0, 0],
    ]);
    expect(ref.files?.[2]?.movePath).toBe("d.ts");
    expect(ref.files?.[3]?.diff).toBeUndefined();
    const update = await details.read("r", { detailId: ref.id!, toolId: "fc", part: 2 });
    expect(update.text).toBe("@@ -1 +1 @@\n-1\n+2\n");
    // Metadata-only file: explicitly no body, not an empty one.
    await expect(details.read("r", { detailId: ref.id!, toolId: "fc", part: 3 })).rejects.toThrow(
      "没有可读取的正文",
    );
  });

  test("the same tool id in another room, or another call, reads as missing", async () => {
    const { details } = store();
    const ref = details.record("room-a", "item-1", { text: "A".repeat(500) }, "A".repeat(400));
    details.record("room-b", "item-1", { text: "B".repeat(500) }, "B".repeat(400));
    const read = (room: string, toolId: string) =>
      details.read(room, { detailId: ref.id!, toolId, part: "text" });
    await expect(read("room-b", "item-1")).rejects.toBeInstanceOf(RoomItemDetailError);
    await expect(read("room-a", "item-2")).rejects.toMatchObject({ code: "missing" });
    expect((await read("room-a", "item-1")).text).toBe("A".repeat(500));
  });

  test("invalid ids, parts and mid-code-point offsets are refused", async () => {
    const { details } = store();
    const ref = details.record("r", "c", { text: "🙂".repeat(300) }, "🙂".repeat(200));
    await expect(
      details.read("r", { detailId: "../escape", toolId: "c", part: "text" }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      details.read("r", { detailId: ref.id!, toolId: "c", part: -1 }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      details.read("r", { detailId: ref.id!, toolId: "c", part: "text", offset: 1 }),
    ).rejects.toMatchObject({ code: "invalid" });
  });

  test("a body changed after recording is reported, not served", async () => {
    const memory = memoryIo();
    const { details } = store(memory);
    const ref = details.record("r", "c", { text: "x".repeat(600) }, "x".repeat(400));
    memory.files.set(`/rooms/r/item-details/${ref.id}/text`, new TextEncoder().encode("short"));
    await expect(
      details.read("r", { detailId: ref.id!, toolId: "c", part: "text" }),
    ).rejects.toMatchObject({ code: "changed" });
  });

  test("oversized bodies are stored truncated with an explicit original size", async () => {
    const { details } = store();
    const text = "长".repeat(2 * 1024 * 1024); // 6 MiB of 3-byte characters
    const ref = details.record("r", "c", { text }, text.slice(0, 400));
    expect(ref.text!.originalBytes).toBe(6 * 1024 * 1024);
    expect(ref.text!.bytes).toBeLessThan(ref.text!.originalBytes);
    expect(ref.text!.bytes % 3).toBe(0);
  });

  test("after a restart the reference from a history page still reads the same body", async () => {
    const memory = memoryIo();
    const before = store(memory).details;
    const text = "跨重启🙂\n".repeat(9000);
    const ref = before.record("room-a", "item-7", { text }, text.slice(0, 400));
    // The message line as persisted, then parsed back from a history page.
    const line = JSON.parse(
      JSON.stringify({
        seq: 9,
        ts: 1,
        from: "agent",
        type: "tool_result",
        toolId: "item-7",
        detail: ref,
      }),
    );
    const parsed = parseRoomMessage(line)!;
    expect(parsed.detail).toEqual(ref);
    const after = new RoomItemDetails((room) => `/rooms/${room}`, memory.io);
    const chunks = await readAll(after, "room-a", {
      detailId: parsed.detail!.id!,
      toolId: parsed.toolId!,
      part: "text",
    });
    expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
    expect(new Set(chunks.map((chunk) => chunk.offset)).size).toBe(chunks.length);
  });

  test("history keeps a message whose detail reference is malformed, minus the reference", () => {
    const base = { seq: 3, ts: 1, from: "agent", type: "tool_result", summary: "s", toolId: "c" };
    expect(
      parseRoomMessage({ ...base, detail: { status: "full", id: "nope" } }) as unknown,
    ).toEqual(base);
    const detail = {
      status: "full",
      id: "00000000-0000-4000-8000-000000000001",
      text: { bytes: 10, originalBytes: 10 },
      files: [
        { path: "a", kind: "add", added: 1, removed: 0, diff: { bytes: 2, originalBytes: 2 } },
      ],
    };
    expect(parseRoomMessage({ ...base, detail }) as unknown).toEqual({ ...base, detail });
    expect(sanitizeRoomItemDetailRef({ status: "summary_only", id: "x" })).toEqual({
      status: "summary_only",
    });
  });
});
