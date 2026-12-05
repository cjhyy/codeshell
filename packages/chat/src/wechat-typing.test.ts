import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { WechatTyping } from "./wechat-typing.js";
import { MimiGatewayTyping } from "./mimi-gateway-typing.js";
import { BUILTIN_CHANNEL_CAPABILITIES, type ChannelAdapter } from "./channel.js";

test("renews the same account ticket, refetches after a rejection and stops at the deadline", async () => {
  const requests: string[] = [];
  let issued = 0;
  let receivedStop!: () => void;
  const stopped = new Promise<void>((resolve) => {
    receivedStop = resolve;
  });
  const typing = new WechatTyping(
    {
      ticket: async (target) => target + "-" + ++issued,
      send: async (_target, ticket, on) => {
        requests.push(ticket + (on ? ":on" : ":off"));
        if (on && requests.length === 2) throw Error("ticket rejected");
        if (!on) receivedStop();
      },
      failed: () => requests.push("rejected"),
    },
    7,
    90,
  );
  try {
    await typing.set("owner", true);
    await typing.set("owner", true);
    await stopped;
    expect(requests.slice(0, 4)).toEqual(["owner-1:on", "owner-1:on", "rejected", "owner-2:on"]);
    expect(requests.at(-1)).toBe("owner-2:off");
    const count = requests.length;
    await delay(20);
    expect(requests.length).toBe(count);
  } finally {
    await typing.close();
  }
});

test("cancellation during ticket lookup cannot send a late start to the recipient", async () => {
  let loaded!: () => void;
  let release!: (ticket: string) => void;
  const started = new Promise<void>((resolve) => {
    loaded = resolve;
  });
  const lookup = new Promise<string>((resolve) => {
    release = resolve;
  });
  const requests: boolean[] = [];
  const typing = new WechatTyping({
    ticket: async () => {
      loaded();
      return lookup;
    },
    send: async (_target, _ticket, on) => {
      requests.push(on);
    },
    failed: () => {},
  });
  const first = typing.set("target", true);
  await started;
  const stop = typing.set("target", false);
  release("ticket");
  await Promise.all([first, stop]);
  expect(requests).toEqual([]);
  await typing.close();
});

test("only the live recipient and admitted request can signal, with one start for overlapping replies", async () => {
  const calls: Array<[string, boolean]> = [];
  const adapter: ChannelAdapter = {
    channel: "wechat",
    capabilities: BUILTIN_CHANNEL_CAPABILITIES.wechat,
    run: async () => {},
    send: async () => {},
    setTyping: async (target, on) => {
      calls.push([target, on]);
    },
  };
  const gate = new MimiGatewayTyping();
  const message = {
    channel: "wechat",
    target: "owner",
    senderId: "owner",
    messageId: "1",
    text: "hello",
  };
  const other = { ...message, messageId: "2" };
  const leader = gate.register(adapter, message)!;
  const second = gate.register(adapter, other)!;
  gate.admit(leader.id, { ...message, target: "elsewhere" });
  gate.admit(leader.id, other);
  await Promise.resolve();
  expect(calls).toEqual([]);
  gate.admit(leader.id, message);
  gate.admit(leader.id, message);
  gate.admit(second.id, other);
  leader.finish();
  await Promise.resolve();
  expect(calls).toEqual([["owner", true]]);
  gate.close();
  gate.admit(second.id, other);
  second.finish();
  await Promise.resolve();
  expect(calls).toEqual([
    ["owner", true],
    ["owner", false],
  ]);
  expect(gate.register(adapter, message)).toBeUndefined();
});
