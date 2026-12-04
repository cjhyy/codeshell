import { describe, expect, spyOn, test } from "bun:test";
import { DWClient, TOPIC_ROBOT } from "dingtalk-stream";
import { DingTalkAdapter, parseDingTalkTextMessage } from "./dingtalk.js";

describe("parseDingTalkTextMessage", () => {
  test("keeps discovery-safe conversation and sender metadata", () => {
    const message = parseDingTalkTextMessage(
      JSON.stringify({
        conversationId: "cid-test",
        conversationTitle: "测试群",
        conversationType: "2",
        senderStaffId: "staff-1",
        senderId: "fallback-user",
        senderNick: "小明",
        msgtype: "text",
        text: { content: "@机器人 你好" },
      }),
      "message-1",
    );

    expect(message).toEqual({
      channel: "dingtalk",
      target: "cid-test",
      senderId: "staff-1",
      isDirectMessage: false,
      text: "@机器人 你好",
      messageId: "message-1",
      metadata: {
        conversationTitle: "测试群",
        conversationType: "2",
        senderName: "小明",
      },
    });
  });

  test("ignores malformed and non-text frames", () => {
    expect(parseDingTalkTextMessage("not-json")).toBeUndefined();
    expect(
      parseDingTalkTextMessage(JSON.stringify({ conversationId: "cid-test", msgtype: "picture" })),
    ).toBeUndefined();
  });
});

test("robot callback acknowledges only after the inbox accepts the frame", async () => {
  let callback!: (...args: unknown[]) => unknown;
  const connect = spyOn(DWClient.prototype, "connect").mockImplementation(async function (
    this: DWClient,
  ) {
    [callback] = this.listeners(TOPIC_ROBOT) as (typeof callback)[];
  });
  const disconnect = spyOn(DWClient.prototype, "disconnect").mockImplementation(() => {});
  const ack = spyOn(DWClient.prototype, "socketCallBackResponse").mockImplementation(() => {});
  const stop = new AbortController();
  const adapter = new DingTalkAdapter({ clientId: "test", clientSecret: "fixture" });
  let accept = false;
  const running = adapter.run(async () => {
    if (!accept) throw new Error("inbox unavailable");
  }, stop.signal);
  try {
    const frame = {
      headers: { messageId: "frame" },
      data: JSON.stringify({
        conversationId: "room",
        senderId: "sender",
        msgtype: "text",
        text: { content: "hello" },
        sessionWebhook: "https://example.invalid/reply",
      }),
    };
    await callback(frame);
    expect(ack).not.toHaveBeenCalled();
    accept = true;
    await callback(frame);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith("frame", { status: "SUCCESS" });
  } finally {
    stop.abort();
    await running;
    ack.mockRestore();
    connect.mockRestore();
    disconnect.mockRestore();
  }
});
