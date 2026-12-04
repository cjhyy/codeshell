import { createHash } from "node:crypto";
import type { MobileClientEvent, RoomManager } from "@cjhyy/code-shell-server/mobile-remote";

type Receipt = Parameters<RoomManager["hasAcceptedInput"]>[1];
const pending = new WeakMap<RoomManager, Map<string, { hash: string; result: Promise<boolean> }>>();

export function roomInputReceipt(
  event: Extract<MobileClientEvent, { type: "room.send" }>,
  clientMessageId: string,
  deviceId: string,
): Receipt {
  return {
    clientMessageId,
    clientDeviceId: deviceId,
    clientIntentHash: createHash("sha256")
      .update(
        JSON.stringify([
          typeof event.text === "string" ? event.text.trim() : "",
          event.attachments ?? [],
        ]),
      )
      .digest("hex"),
  };
}

/** A still-submitting request or unresolved physical reservation holds absence open. */
export async function roomInputEvidence(
  rooms: RoomManager,
  roomId: string,
  receipt: Receipt,
  terminalSeen: boolean,
) {
  const key = JSON.stringify([roomId, receipt.clientDeviceId, receipt.clientMessageId]);
  if (pending.get(rooms)?.has(key)) return "unknown";
  await rooms.prepareInputReceipts(roomId);
  if (pending.get(rooms)?.has(key)) return "unknown";
  if (rooms.hasAcceptedInput(roomId, receipt)) return "delivered";
  return terminalSeen ? "absent" : "unknown";
}

/** Coalesce retries before attachment staging, with durable Room history as the restart boundary. */
export async function submitRoomInputOnce(
  rooms: RoomManager,
  roomId: string,
  receipt: Receipt,
  submit: () => Promise<boolean>,
): Promise<boolean> {
  let inputs = pending.get(rooms);
  if (!inputs) pending.set(rooms, (inputs = new Map()));
  const key = JSON.stringify([roomId, receipt.clientDeviceId, receipt.clientMessageId]);
  const existing = inputs.get(key);
  if (existing) {
    if (existing.hash !== receipt.clientIntentHash)
      throw new Error("同一输入的内容已改变，请核对草稿后作为新消息发送。");
    return existing.result;
  }
  const entry = {
    hash: receipt.clientIntentHash,
    result: Promise.resolve().then(async () => {
      await rooms.prepareInputReceipts(roomId);
      if (rooms.hasAcceptedInput(roomId, receipt)) return true;
      return submit();
    }),
  };
  inputs.set(key, entry);
  try {
    return await entry.result;
  } finally {
    if (inputs.get(key) === entry) inputs.delete(key);
  }
}
