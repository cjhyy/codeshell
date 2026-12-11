import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ImGatewayOwnerChannel } from "../im-gateway-service.js";
import type { PetNoticeWiringDeps } from "./pet-notice-wiring.js";
import { resendMissedFirst } from "./pet-notice-replay.js";
import {
  OWNER_DM,
  SID,
  cleanupNoticeEnv,
  env,
  harness,
  longTask,
  resetNoticeEnv,
  settle,
  sourceFile,
  upsertArgs,
  type Harness,
} from "./test-utils/notice-wiring-harness.js";

let current: Harness | undefined;

beforeEach(resetNoticeEnv);

afterEach(async () => {
  await cleanupNoticeEnv(current);
  current = undefined;
});

describe("resending what a conversation missed", () => {
  const LARK_READY: ImGatewayOwnerChannel = {
    id: "lark",
    label: "飞书",
    ready: "ready",
    targetId: "lark:owner",
    isDirect: true,
  };

  test("a queued notice goes out again word for word when the owner writes there", async () => {
    current = harness();
    current.channels[1] = { id: "lark", label: "飞书", ready: "unavailable" };
    await current.handler(SID, upsertArgs({ channel: "lark" }));
    await current.wiring.notifyTaskClosed(longTask({ status: "failed", lastError: "编译失败" }));
    expect(current.ownerSends).toEqual([]);
    current.channels[1] = LARK_READY;
    const origin = { channel: "lark", target: "dm-1", senderId: "owner", isDirectMessage: true };
    // Another channel, a group on this one, or no IM at all: nothing goes out.
    await current.wiring.resendMissed({ ...origin, channel: "wechat" });
    await current.wiring.resendMissed({ ...origin, isDirectMessage: false });
    await current.wiring.resendMissed(undefined);
    expect(current.ownerSends).toEqual([]);

    await current.wiring.resendMissed(origin);
    await current.idle();
    // Not retold by Mimi: the notice itself, under the time it was meant to go out.
    expect(current.ownerSends).toEqual([
      expect.objectContaining({
        targetId: "lark:owner",
        text: "补发 · 22:13\n「修登录」没做完：编译失败\n要重试，还是交给 Mimi？直接回我就行。",
      }),
    ]);
    // Sent once: the next message finds nothing left.
    await current.wiring.resendMissed(origin);
    await current.idle();
    expect(current.ownerSends).toHaveLength(1);
  });

  test("a queued owner notice with media goes out again with its files", async () => {
    current = harness();
    current.channels[1] = { id: "lark", label: "飞书", ready: "unavailable" };
    await current.handler(SID, upsertArgs({ channel: "lark" }));
    const media = {
      attachments: [
        {
          kind: "file" as const,
          name: "r.txt",
          mimeType: "text/plain",
          size: 10,
          path: await sourceFile("r.txt", 10),
        },
      ],
    };
    await current.wiring.notifyTaskClosed(longTask(), { text: "报告好了", media });
    expect(current.ownerSends).toEqual([]);
    current.channels[1] = {
      id: "lark",
      label: "飞书",
      ready: "ready",
      targetId: "lark:owner",
      isDirect: true,
    };
    await current.wiring.resendMissed({ channel: "lark", target: "dm-1", isDirectMessage: true });
    await current.idle();
    expect(current.ownerSends).toEqual([
      expect.objectContaining({
        targetId: "lark:owner",
        text: "补发 · 22:13\n报告好了",
        attachments: ["r.txt"],
      }),
    ]);
  });
});

describe("the answer waits for the resends ahead of it, for a while", () => {
  test("a resend that finishes is waited for", async () => {
    const order: string[] = [];
    const resend = (async () => {
      await settle();
      order.push("resent");
    })();
    await resendMissedFirst(resend, 60_000);
    order.push("answer");
    expect(order).toEqual(["resent", "answer"]);
  });

  test("a stuck resend holds the answer up no longer than the bound", async () => {
    const started = Date.now();
    await resendMissedFirst(new Promise<void>(() => undefined), 30);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  test("a failing resend or none at all never stops the answer", async () => {
    await resendMissedFirst(Promise.reject(new Error("ledger unreadable")), 60_000);
    await resendMissedFirst(undefined);
  });
});

describe("digest after sleep", () => {
  test("waking, unlocking and the owner's next inbound turn send a due digest", async () => {
    const power = new EventEmitter();
    current = harness({ powerEvents: power as unknown as PetNoticeWiringDeps["powerEvents"] });
    await current.wiring.ready;
    const night = (day: number) => Date.UTC(2026, 10, day, 23, 30, 0);
    const morning = (day: number) => Date.UTC(2026, 10, day + 1, 8, 30, 0);
    const hold = async (day: number, title: string) => {
      env.clock = night(day);
      const decision = await current!.wiring.router.submit({
        kind: "session.done",
        priority: "P1",
        dedupeKey: `done:${title}`,
        sessionId: SID,
        ruleIds: [],
        facts: { title },
        attention: "always",
        channel: "auto",
        target: { kind: "owner" },
      });
      expect(decision).toMatchObject({ outlet: "digest", reason: "quiet-hours" });
      env.clock = morning(day);
    };
    const sent = () => current!.ownerSends.map((send) => send.text);

    await hold(9, "一");
    power.emit("resume");
    await settle(() => sent().length === 1);
    expect(sent()).toEqual(["你不在时：\n- 「一」做完了"]);

    await hold(10, "二");
    power.emit("unlock-screen");
    await settle(() => sent().length === 2);
    expect(sent()[1]).toBe("你不在时：\n- 「二」做完了");

    await hold(11, "三");
    await current.wiring.resendMissed(OWNER_DM);
    await settle(() => sent().length === 3);
    expect(sent()[2]).toBe("你不在时：\n- 「三」做完了");

    current.wiring.dispose();
    expect(power.listenerCount("resume") + power.listenerCount("unlock-screen")).toBe(0);
  });
});
