import { describe, expect, test } from "bun:test";
import type { MobileServerEvent } from "@cjhyy/code-shell-core";
import type { RoomItemDetailRequest, RoomMeta } from "@cjhyy/code-shell-host/external-rooms";
import { handleRoomEvent, type MobileRoomContext } from "./phone-events.js";
import { replyRoomItemDetail } from "./phone-item-detail.js";

const room = { id: "room-1", cwd: "/w", kind: "codex" } as RoomMeta;
const request = {
  type: "room.itemDetail" as const,
  roomId: "room-1",
  detailId: "00000000-0000-4000-8000-000000000001",
  toolId: "fc-1",
  part: 0,
  offset: 0,
  requestId: "detail:1",
  deviceId: "phone",
  viewerId: "view",
};

function rooms(current: () => RoomMeta | undefined = () => room) {
  const reads: Array<[string, RoomItemDetailRequest]> = [];
  return {
    reads,
    getRoom: (id: string) => (id === room.id ? current() : undefined),
    async readItemDetail(roomId: string, read: RoomItemDetailRequest) {
      reads.push([roomId, read]);
      return {
        detailId: read.detailId,
        part: read.part,
        offset: 0,
        nextOffset: 5,
        bytes: 9,
        originalBytes: 9,
        text: "+line",
      };
    },
  };
}

describe("room.itemDetail", () => {
  test("reads once with the exact scope and replies to the requester", async () => {
    const store = rooms();
    const replies: MobileServerEvent[] = [];
    let checks = 0;
    await replyRoomItemDetail(
      store,
      request,
      async () => void checks++,
      (e) => replies.push(e),
    );
    expect(checks).toBe(2);
    expect(store.reads).toEqual([
      ["room-1", { detailId: request.detailId, toolId: "fc-1", part: 0, offset: 0 }],
    ]);
    expect(replies).toEqual([
      {
        type: "room.itemDetail.ok",
        roomId: "room-1",
        requestId: "detail:1",
        detailId: request.detailId,
        part: 0,
        offset: 0,
        nextOffset: 5,
        bytes: 9,
        originalBytes: 9,
        text: "+line",
      },
    ]);
  });

  test("a revocation during the read sends no body", async () => {
    const store = rooms();
    const replies: MobileServerEvent[] = [];
    let checks = 0;
    const authorize = async () => {
      if (++checks > 1) throw Error("设备授权已撤销");
    };
    await expect(
      replyRoomItemDetail(store, request, authorize, (e) => replies.push(e)),
    ).rejects.toThrow("设备授权已撤销");
    expect(store.reads.length).toBe(1);
    expect(replies).toEqual([]);
  });

  test("a room removed or moved while reading sends no body", async () => {
    let current: RoomMeta | undefined = room;
    const store = rooms(() => current);
    const replies: MobileServerEvent[] = [];
    let checks = 0;
    const authorize = async () => {
      if (++checks === 2) current = { ...room, cwd: "/other" };
    };
    await expect(
      replyRoomItemDetail(store, request, authorize, (e) => replies.push(e)),
    ).rejects.toThrow("房间已变更");
    current = room;
    checks = 0;
    const removing = async () => {
      if (++checks === 2) current = undefined;
    };
    await expect(
      replyRoomItemDetail(store, request, removing, (e) => replies.push(e)),
    ).rejects.toThrow("房间不存在");
    expect(replies).toEqual([]);
  });

  test("without a device authorization the read is refused before touching storage", async () => {
    const store = rooms();
    await expect(replyRoomItemDetail(store, request, undefined, () => {})).rejects.toThrow();
    expect(store.reads).toEqual([]);
  });

  test("the room handler correlates a failed read with its requestId", async () => {
    const replies: Array<[string, MobileServerEvent]> = [];
    const store = {
      ...rooms(),
      readItemDetail: async () => {
        throw Error("条目详情不存在或已清理。");
      },
    };
    const ctx = {
      roomManager: store,
      authorizeSubmit: async () => {},
      remote: {
        sendToViewer: (id: string, e: MobileServerEvent) => replies.push([id, e]),
        sendToDevice: () => {},
        broadcast: () => {},
        hasAuthenticatedViewer: () => true,
      },
    } as unknown as MobileRoomContext;
    await handleRoomEvent(ctx, request);
    expect(replies).toEqual([
      [
        "view",
        {
          type: "room.error",
          roomId: "room-1",
          requestId: "detail:1",
          message: "条目详情不存在或已清理。",
        },
      ],
    ]);
  });
});
