import { describe, expect, test } from "bun:test";
import {
  emptyRoomDetailPart,
  reduceRoomDetailPart,
  remainingLabel,
  roomDetailCursor,
  roomDetailNotice,
  roomFileTitle,
  type RoomDetailPart,
} from "../src/room-tool-detail";

const page = (offset: number, text: string, nextOffset?: number) => ({
  offset,
  ...(nextOffset !== undefined ? { nextOffset } : {}),
  bytes: 30,
  originalBytes: 30,
  text,
});

describe("room tool detail paging", () => {
  test("pages append in cursor order; the last page ends paging", () => {
    let state: RoomDetailPart = emptyRoomDetailPart;
    expect(roomDetailCursor(state)).toBe(0);
    state = reduceRoomDetailPart(state, { type: "request", offset: 0 });
    state = reduceRoomDetailPart(state, { type: "page", page: page(0, "第一页🙂\n", 15) });
    expect(state).toMatchObject({ text: "第一页🙂\n", nextOffset: 15, loading: false });
    expect(remainingLabel(state)).toBe("加载更多（剩余 15 B）");
    state = reduceRoomDetailPart(state, { type: "request", offset: 15 });
    state = reduceRoomDetailPart(state, { type: "page", page: page(15, "第二页") });
    expect(state.text).toBe("第一页🙂\n第二页");
    expect(roomDetailCursor(state)).toBeUndefined();
    // Nothing remains: a further request is a no-op.
    expect(reduceRoomDetailPart(state, { type: "request", offset: 30 })).toBe(state);
  });

  test("a second tap while a page is in flight does not start another read", () => {
    const loading = reduceRoomDetailPart(emptyRoomDetailPart, { type: "request", offset: 0 });
    expect(reduceRoomDetailPart(loading, { type: "request", offset: 0 })).toBe(loading);
  });

  test("a repeated or late page (e.g. after a reconnect) is not appended twice", () => {
    let state = reduceRoomDetailPart(emptyRoomDetailPart, { type: "request", offset: 0 });
    state = reduceRoomDetailPart(state, { type: "page", page: page(0, "A", 10) });
    const duplicate = reduceRoomDetailPart(state, { type: "page", page: page(0, "A", 10) });
    expect(duplicate).toBe(state);
    state = reduceRoomDetailPart(state, { type: "request", offset: 10 });
    const stale = reduceRoomDetailPart(state, { type: "page", page: page(0, "A", 10) });
    expect(stale).toBe(state);
    expect(state.text).toBe("A");
  });

  test("a failed page keeps what was loaded and can be retried at the same cursor", () => {
    let state = reduceRoomDetailPart(emptyRoomDetailPart, { type: "request", offset: 0 });
    state = reduceRoomDetailPart(state, { type: "page", page: page(0, "A", 10) });
    state = reduceRoomDetailPart(state, { type: "request", offset: 10 });
    state = reduceRoomDetailPart(state, { type: "fail", offset: 10, message: "设备授权已撤销" });
    expect(state).toMatchObject({
      text: "A",
      nextOffset: 10,
      loading: false,
      error: "设备授权已撤销",
    });
    // A late failure for an old cursor does not overwrite the retry.
    state = reduceRoomDetailPart(state, { type: "request", offset: 10 });
    expect(reduceRoomDetailPart(state, { type: "fail", offset: 0, message: "x" })).toBe(state);
  });

  test("an empty body finishes on its first page", () => {
    let state = reduceRoomDetailPart(emptyRoomDetailPart, { type: "request", offset: 0 });
    state = reduceRoomDetailPart(state, {
      type: "page",
      page: { ...page(0, ""), bytes: 0, originalBytes: 0 },
    });
    expect(state).toMatchObject({ started: true, text: "", loading: false });
    expect(roomDetailCursor(state)).toBeUndefined();
  });
});

describe("room tool detail notices", () => {
  test("explain withheld, summary-only, truncated and legacy summaries", () => {
    expect(roomDetailNotice({ status: "withheld" }, "结果已隐藏")).toContain("未保存正文");
    expect(roomDetailNotice({ status: "summary_only" }, "s")).toContain("仅摘要");
    expect(roomDetailNotice({ status: "inline" }, "ok")).toBeUndefined();
    expect(
      roomDetailNotice(
        {
          status: "full",
          id: "00000000-0000-4000-8000-000000000001",
          text: { bytes: 4 * 1024 * 1024, originalBytes: 6 * 1024 * 1024 },
        },
        "s",
      ),
    ).toBe("内容过长，只保存了前 4.0 MB（原始 6.0 MB）。");
    expect(roomDetailNotice(undefined, "x".repeat(400))).toContain("前 400 字");
    // A full transcript result longer than the old cut is not mislabelled.
    expect(roomDetailNotice(undefined, "x".repeat(401))).toBeUndefined();
    expect(roomDetailNotice(undefined, "short")).toBeUndefined();
  });

  test("file titles name the change and a move", () => {
    expect(
      roomFileTitle({ path: "a.ts", kind: "update", movePath: "b.ts", added: 1, removed: 0 }),
    ).toBe("修改 a.ts → b.ts");
    expect(roomFileTitle({ path: "n.ts", kind: "add", added: 3, removed: 0 })).toBe("新增 n.ts");
  });
});
