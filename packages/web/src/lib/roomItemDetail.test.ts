import { describe, expect, test } from "bun:test";
import type { MobileClientEvent, MobileServerEvent } from "@cjhyy/code-shell-core";
import { roomHistoryToEvents } from "./messageMappers.js";
import { initialChatState, reduceStream, type ChatItem } from "./streamReducer.js";
import {
  readRoomItemDetail,
  roomDiffLines,
  RoomItemDetailReads,
  type RoomItemDetailPage,
} from "./roomItemDetail.js";

const detailId = "00000000-0000-4000-8000-000000000007";
const detail = {
  status: "full",
  id: detailId,
  files: [
    {
      path: "src/a.ts",
      kind: "update",
      added: 2,
      removed: 1,
      diffFormat: "unified",
      diff: { bytes: 40, originalBytes: 40 },
    },
    { path: "src/meta.ts", kind: "update", added: 0, removed: 0 },
  ],
};

function replay(messages: unknown[]): ChatItem[] {
  return roomHistoryToEvents(messages).reduce(reduceStream, initialChatState()).items;
}

describe("room tool items", () => {
  test("a room result carries its validated detail reference into the tool card", () => {
    const items = replay([
      {
        seq: 1,
        ts: 1,
        from: "agent",
        type: "tool",
        tool: "fileChange",
        summary: "fileChange",
        toolId: "fc",
      },
      {
        seq: 2,
        ts: 2,
        from: "agent",
        type: "tool_result",
        summary: "改动 2 个文件",
        toolId: "fc",
        detail,
      },
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", id: "fc", done: true, result: "改动 2 个文件" });
    expect((items[0] as Extract<ChatItem, { kind: "tool" }>).roomDetail).toEqual(detail as never);
  });

  test("a result arriving before its start still keeps the reference", () => {
    const items = replay([
      { seq: 2, ts: 2, from: "agent", type: "tool_result", summary: "s", toolId: "x", detail },
      { seq: 1, ts: 1, from: "agent", type: "tool", tool: "fileChange", summary: "f", toolId: "x" },
    ]);
    expect((items[0] as Extract<ChatItem, { kind: "tool" }>).roomDetail?.id).toBe(detailId);
  });

  test("old messages without a reference and malformed references stay plain summaries", () => {
    const items = replay([
      { seq: 1, ts: 1, from: "agent", type: "tool", tool: "Bash", summary: "ls", toolId: "a" },
      { seq: 2, ts: 2, from: "agent", type: "tool_result", summary: "x".repeat(400), toolId: "a" },
      { seq: 3, ts: 3, from: "agent", type: "tool", tool: "Bash", summary: "ls", toolId: "b" },
      {
        seq: 4,
        ts: 4,
        from: "agent",
        type: "tool_result",
        summary: "y",
        toolId: "b",
        detail: { status: "full", id: "../../etc" },
      },
    ]);
    expect(items.map((item) => (item as Extract<ChatItem, { kind: "tool" }>).roomDetail)).toEqual([
      undefined,
      undefined,
    ]);
    expect((items[0] as Extract<ChatItem, { kind: "tool" }>).result).toBe("x".repeat(400));
  });

  test("reference validation keeps only well-formed metadata", () => {
    expect(readRoomItemDetail({ status: "withheld", text: "secret" })).toEqual({
      status: "withheld",
    });
    expect(readRoomItemDetail({ ...detail, files: [{ path: "", kind: "add" }] })).toBeUndefined();
    expect(readRoomItemDetail({ ...detail, text: { bytes: 5, originalBytes: 2 } })).toBeUndefined();
  });
});

function harness() {
  const sent: Array<Extract<MobileClientEvent, { type: "room.itemDetail" }>> = [];
  let online = true;
  let active: string | undefined = "room-a";
  const reads = new RoomItemDetailReads(
    (event) => {
      if (event.type === "room.itemDetail") sent.push(event);
      return online;
    },
    () => active,
    50,
  );
  reads.accept({ type: "room.list.ok", rooms: [] }, 1);
  const reply = (
    request: (typeof sent)[number],
    patch: Partial<Extract<MobileServerEvent, { type: "room.itemDetail.ok" }>> = {},
  ): MobileServerEvent => ({
    type: "room.itemDetail.ok",
    roomId: request.roomId,
    requestId: request.requestId,
    detailId: request.detailId,
    part: request.part,
    offset: request.offset ?? 0,
    nextOffset: 10,
    bytes: 20,
    originalBytes: 20,
    text: "0123456789",
    ...patch,
  });
  return {
    reads,
    sent,
    reply,
    setOnline: (value: boolean) => (online = value),
    setActive: (value: string | undefined) => (active = value),
  };
}

const ask = { detailId, toolId: "fc", part: 0 as const, offset: 0 };

describe("RoomItemDetailReads", () => {
  test("pages forward by the Host cursor without repeating or skipping", async () => {
    const h = harness();
    const first = h.reads.read("room-a", ask);
    expect(h.reads.accept(h.reply(h.sent[0]!), 1)).toBe(true);
    const page = await first;
    expect(page).toEqual({
      offset: 0,
      nextOffset: 10,
      bytes: 20,
      originalBytes: 20,
      text: "0123456789",
    });
    const second = h.reads.read("room-a", { ...ask, offset: page.nextOffset! });
    h.reads.accept(h.reply(h.sent[1]!, { nextOffset: undefined, text: "abcdefghij" }), 1);
    expect(await second).toEqual({ offset: 10, bytes: 20, originalBytes: 20, text: "abcdefghij" });
    expect(h.sent.map((event) => event.offset)).toEqual([0, 10]);
    expect(new Set(h.sent.map((event) => event.requestId)).size).toBe(2);
  });

  test("a late reply after switching rooms is dropped, not shown", async () => {
    const h = harness();
    const pending = h.reads.read("room-a", ask);
    h.setActive("room-b");
    h.reads.accept(h.reply(h.sent[0]!), 1);
    await expect(pending).rejects.toMatchObject({ reason: "stale" });
    await expect(h.reads.read("room-a", ask)).rejects.toMatchObject({ reason: "stale" });
  });

  test("a reply for the same request id but a different item or offset is refused", async () => {
    const h = harness();
    const pending = h.reads.read("room-a", ask);
    h.reads.accept(h.reply(h.sent[0]!, { offset: 10 }), 1);
    await expect(pending).rejects.toMatchObject({ reason: "stale" });
    const other = h.reads.read("room-a", ask);
    h.reads.accept(h.reply(h.sent[1]!, { roomId: "room-b" }), 1);
    await expect(other).rejects.toMatchObject({ reason: "stale" });
  });

  test("a reconnect fails reads of the old connection; their replies are ignored", async () => {
    const h = harness();
    const pending = h.reads.read("room-a", ask);
    const old = h.sent[0]!;
    h.reads.accept({ type: "room.list.ok", rooms: [] }, 2);
    await expect(pending).rejects.toMatchObject({ reason: "stale" });
    // The old reply is consumed and dropped.
    expect(h.reads.accept(h.reply(old), 2)).toBe(true);
    const again = h.reads.read("room-a", ask);
    expect(h.sent[1]!.requestId).not.toBe(old.requestId);
    h.reads.accept(h.reply(h.sent[1]!), 2);
    expect((await again).text).toBe("0123456789");
  });

  test("offline, Host errors (revocation) and timeouts reject with their reason", async () => {
    const h = harness();
    h.setOnline(false);
    await expect(h.reads.read("room-a", ask)).rejects.toMatchObject({ reason: "offline" });
    h.setOnline(true);
    const revoked = h.reads.read("room-a", ask);
    expect(
      h.reads.accept(
        {
          type: "room.error",
          roomId: "room-a",
          requestId: h.sent[1]!.requestId,
          message: "设备授权已撤销",
        },
        1,
      ),
    ).toBe(true);
    await expect(revoked).rejects.toMatchObject({ reason: "failed", message: "设备授权已撤销" });
    // Errors for other requests are not taken.
    expect(
      h.reads.accept({ type: "room.error", requestId: "room-history:1", message: "x" }, 1),
    ).toBe(false);
    await expect(h.reads.read("room-a", ask)).rejects.toMatchObject({ reason: "timeout" });
  });

  test("reset fails every pending read", async () => {
    const h = harness();
    const reads: Array<Promise<RoomItemDetailPage>> = [
      h.reads.read("room-a", ask),
      h.reads.read("room-a", { ...ask, part: 1 as never }),
    ];
    h.reads.reset();
    for (const read of reads) await expect(read).rejects.toMatchObject({ reason: "stale" });
  });
});

describe("roomDiffLines", () => {
  test("unified diffs classify headers, hunks, additions, deletions and context; CRLF is trimmed", () => {
    expect(
      roomDiffLines("--- a/x\r\n+++ b/x\r\n@@ -1,2 +1,2 @@\r\n-old\r\n+new\r\n same\r\n", {
        kind: "update",
        diffFormat: "unified",
      }),
    ).toEqual([
      { kind: "meta", text: "--- a/x" },
      { kind: "meta", text: "+++ b/x" },
      { kind: "hunk", text: "@@ -1,2 +1,2 @@" },
      { kind: "del", text: "-old" },
      { kind: "add", text: "+new" },
      { kind: "ctx", text: " same" },
    ]);
  });

  test("whole-file bodies are additions for a new file and deletions for a removed one", () => {
    expect(roomDiffLines("a\nb", { kind: "add", diffFormat: "content" })).toEqual([
      { kind: "add", text: "a" },
      { kind: "add", text: "b" },
    ]);
    expect(roomDiffLines("gone\n", { kind: "delete", diffFormat: "content" })).toEqual([
      { kind: "del", text: "gone" },
    ]);
  });
});
