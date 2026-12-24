import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  SID,
  cleanupNoticeEnv,
  env,
  harness,
  longTask,
  resetNoticeEnv,
  sourceFile,
  upsertArgs,
  type Harness,
} from "../../../../pet/src/host/__fixtures__/notice-wiring-harness.js";

let current: Harness | undefined;

beforeEach(resetNoticeEnv);

afterEach(async () => {
  await cleanupNoticeEnv(current);
  current = undefined;
});

describe("burst load", () => {
  test("a burst of notices reads the owner channels and targets once", async () => {
    const reads = { channels: 0, targets: 0 };
    const sends: string[] = [];
    current = harness({
      gateway: {
        ownerChannels: () => {
          reads.channels += 1;
          return [
            {
              id: "wechat",
              label: "微信",
              ready: "ready",
              targetId: "wechat:owner",
              isDirect: true,
            },
          ];
        },
        listOwnerMessageTargets: () => {
          reads.targets += 1;
          return [];
        },
        resolveOwnerTarget: () => ({ channel: "wechat", target: "owner-dm" }),
        lastOwnerInboundChannel: () => "wechat",
        isOwnerConversation: () => false,
      },
      readSettings: () => ({ pet: { notifications: { quietHours: { enabled: false } } } }),
      outbox: {
        publish: async (event) => {
          sends.push(event.text);
        },
        revoke: async () => undefined,
        state: () => undefined,
      },
    });
    for (let index = 0; index < 5; index += 1)
      await current.wiring.router.submit({
        kind: "session.done",
        priority: "P1",
        dedupeKey: `done:burst-${index}`,
        sessionId: `s-${index}`,
        ruleIds: [],
        facts: { title: `任务${index}` },
        attention: "always",
        channel: "auto",
        target: { kind: "owner" },
      });
    expect(sends).toHaveLength(5);
    expect(reads).toEqual({ channels: 1, targets: 1 });
  });
});

describe("a target Mimi picked", () => {
  test("stays hers even when the channel's live owner chat is another", async () => {
    const target = (id: string, isDirect: boolean) => ({
      id,
      channel: "wechat" as const,
      label: id,
      maxTextLength: 8_000,
      attachments: ["image" as const],
      maxAttachments: 1,
      maxAttachmentBytes: 1_000,
      proactiveReady: "ready" as const,
      ...(isDirect ? { isDirect: true as const } : {}),
    });
    const addresses: Record<string, { channel: string; target: string }> = {
      "wechat:owner": { channel: "wechat", target: "owner-dm" },
      "wechat:family": { channel: "wechat", target: "family-group" },
    };
    current = harness({
      gateway: {
        ownerChannels: () => [
          { id: "wechat", label: "微信", ready: "ready", targetId: "wechat:owner", isDirect: true },
        ],
        listOwnerMessageTargets: () => [
          target("wechat:owner", true),
          target("wechat:family", false),
        ],
        resolveOwnerTarget: (id) => addresses[id],
        liveOwnerChannel: async () => ({
          target: target("wechat:owner", true),
          address: addresses["wechat:owner"]!,
        }),
        lastOwnerInboundChannel: () => "wechat",
        isOwnerConversation: () => true,
      },
    });
    expect(
      await current.wiring.sendMessage({
        channel: "wechat",
        targetId: "wechat:family",
        text: "晚饭想吃什么？",
      }),
    ).toBe("accepted");
    await current.wiring.sendMessage({
      channel: "wechat",
      targetId: "wechat:owner",
      text: "到家了",
    });
    await current.idle();
    expect(current.outbox.events.map((event) => [event.text, event.target])).toEqual([
      ["晚饭想吃什么？", { channel: "wechat", target: "family-group" }],
      ["到家了", { channel: "wechat", target: "owner-dm" }],
    ]);
    expect(current.outbox.events.every((event) => event.waitsForOwner === true)).toBe(true);
  });
});

describe("owner attachments", () => {
  test("owner-target media is filtered by the target's capabilities", async () => {
    current = harness();
    await current.handler(SID, upsertArgs({ channel: "wechat" }));
    const media = {
      attachments: [
        {
          kind: "file" as const,
          name: "a.zip",
          mimeType: "application/zip",
          size: 10,
          path: await sourceFile("a.zip", 10),
        },
        {
          kind: "image" as const,
          name: "big.png",
          mimeType: "image/png",
          size: 5_000,
          path: await sourceFile("big.png", 5_000),
        },
        {
          kind: "image" as const,
          name: "a.png",
          mimeType: "image/png",
          size: 10,
          path: await sourceFile("a.png", 10),
        },
        {
          kind: "image" as const,
          name: "b.png",
          mimeType: "image/png",
          size: 10,
          path: await sourceFile("b.png", 10),
        },
      ],
      button: { text: "查看", url: "https://example.com/r" },
    };
    current.outbox.hold = true;
    await current.wiring.notifyTaskClosed(longTask(), { text: "好了", media });
    // WeChat target: images only, ≤1 000 bytes, at most one; the outbox reads the frozen copy.
    const key = current.outbox.events[0]?.deliveryKey;
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(current.outbox.events).toMatchObject([
      {
        type: "pet.task.completed",
        text: "好了",
        button: { text: "查看", url: "https://example.com/r" },
        attachments: [{ name: "a.png", path: expect.stringMatching(/\/2\.png$/u) }],
        target: { channel: "wechat", target: "owner-dm" },
        maxAttempts: 5,
      },
    ]);
    // Enqueued: the copies stay until the outbox has delivered.
    expect(await readdir(join(env.dir, "pet", "notice-media"))).toHaveLength(1);
    current.outbox.settle(key!, "delivered");
    await current.idle();
    expect(await readdir(join(env.dir, "pet", "notice-media"))).toEqual([]);
    expect(current.ownerSends).toEqual([
      {
        targetId: "wechat:owner",
        text: "好了",
        button: { text: "查看", url: "https://example.com/r" },
        attachments: ["a.png"],
      },
    ]);
  });
});
