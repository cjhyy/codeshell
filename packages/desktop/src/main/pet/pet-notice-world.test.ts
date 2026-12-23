import { describe, expect, test } from "bun:test";
import type { PetDispatchCommand } from "./pet-dispatch-service.js";
import type { MimiTurnOrigin, PetRecentProactiveNotice } from "./pet-mimi-notice-reads.js";
import { petNoticeWorld } from "./pet-notice-world.js";

type Chat = Extract<PetDispatchCommand, { type: "chat" }>;

const capabilities = {
  inbound: { text: true as const, attachments: [] },
  outbound: { text: true as const, button: "link" as const, attachments: [] },
};

function recorder(notices: PetRecentProactiveNotice[]) {
  const origins: MimiTurnOrigin[] = [];
  return {
    origins,
    source: async (origin: MimiTurnOrigin) => {
      origins.push(origin);
      return notices;
    },
  };
}

const long = (count: number): PetRecentProactiveNotice[] =>
  Array.from({ length: count }, (_, index) => ({
    kind: "heartbeat",
    sentAt: `2026-11-12T0${index}:00:00+08:00`,
    text: "长".repeat(2_000),
    refs: Array.from({ length: 20 }, () => ({
      type: "done",
      status: "【完成】",
      title: "题".repeat(300),
    })),
  }));

describe("what the owner can still act on", () => {
  const source: Chat["source"] = {
    kind: "im-gateway",
    channel: "wechat",
    target: "dm",
    isDirectMessage: true,
  } as never;
  const item = (n: number) => ({
    ref: `AAAAAAAAAAA${n}`,
    kind: "session.blocked",
    title: `第 ${n} 件`,
    text: "停下了",
    sessionId: `s-${n}`,
    actions: ["continue" as const, "stop" as const],
    sentAt: n * 1_000,
  });

  test("comes with the message, newest first and bounded, with what was just answered", async () => {
    const world = (await petNoticeWorld({ type: "chat", message: "继续", source }, undefined, () =>
      Promise.resolve({
        open: [1, 2, 3, 4, 5, 6].map(item),
        answered: [{ asked: "Bash", answer: "允许这一次", at: 5_000 }],
      }),
    )) as {
      openNotices: { about: string; notices: Array<{ ref: string; sentAt: string }> };
      recentAnswers: unknown[];
    };
    expect(world.openNotices.notices.map((notice) => notice.ref)).toEqual(
      [6, 5, 4, 3, 2].map((n) => `AAAAAAAAAAA${n}`),
    );
    expect(world.openNotices.about).toContain("may have nothing to do with them");
    expect(world.recentAnswers).toEqual([
      { asked: "Bash", answer: "允许这一次", at: "1970-01-01T00:00:05.000Z" },
    ]);
  });

  test("nothing open, or a read that fails, adds nothing", async () => {
    const message = { type: "chat" as const, message: "hi", source };
    expect(
      await petNoticeWorld(message, undefined, async () => ({ open: [], answered: [] })),
    ).toEqual({});
    expect(
      await petNoticeWorld(message, undefined, () => Promise.reject(new Error("down"))),
    ).toEqual({});
  });
});

describe("petNoticeWorld", () => {
  test("bounds recentProactive: three notices, 600 characters, eight short refs", async () => {
    const { source } = recorder(long(5));
    const world = (await petNoticeWorld({ type: "chat", message: "hi" }, source)) as {
      recentProactive: {
        about: string;
        notices: Array<{ text: string; refs: Array<{ title: string }> }>;
      };
    };
    expect(world.recentProactive.notices).toHaveLength(3);
    for (const notice of world.recentProactive.notices) {
      expect(notice.text.length).toBe(600);
      expect(notice.refs).toHaveLength(8);
      expect(notice.refs.every((ref) => ref.title.length === 80)).toBe(true);
    }
    expect(JSON.stringify(world).length).toBeLessThan(8_000);
  });

  test("asks for the IM conversation the turn answers; wake turns and unaddressed sources get none", async () => {
    const { origins, source } = recorder(long(1));
    const im: Chat = {
      type: "chat",
      message: "hi",
      source: {
        kind: "im-gateway",
        channel: "wechat",
        target: "dm",
        isDirectMessage: true,
        capabilities,
      },
    };
    await petNoticeWorld(im, source);
    expect(
      await petNoticeWorld(
        { ...im, source: { kind: "im-gateway", channel: "wechat", capabilities } },
        source,
      ),
    ).toEqual({});
    expect(
      await petNoticeWorld(
        {
          type: "chat",
          message: "wake",
          hostWake: {
            id: "rule-1",
            revision: 1,
            occurrence: 1,
            title: "t",
            text: "t",
            intent: "remind",
          },
        },
        source,
      ),
    ).toEqual({});
    expect(origins).toEqual([
      { kind: "im", channel: "wechat", target: "dm", isDirectMessage: true },
    ]);
  });

  test("a failing source leaves the turn without it", async () => {
    const world = await petNoticeWorld({ type: "chat", message: "hi" }, async () => {
      throw new Error("ledger unreadable");
    });
    expect(world).toEqual({});
  });
});
