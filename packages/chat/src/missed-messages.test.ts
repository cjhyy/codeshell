import { expect, test } from "bun:test";
import { ChatGateway, createAllowlistMiddleware } from "./chat-gateway.js";
import type { ChannelAdapter } from "./channel.js";
import { waitForAbort } from "./lifecycle.js";
import { WechatAdapter } from "./wechat.js";
import { TelegramAdapter } from "./telegram.js";

for (const channel of ["wechat", "telegram"] as const) {
  test(
    channel + " sends one notice per allowed conversation and never executes old commands",
    async () => {
      const abort = new AbortController();
      const commands: string[] = [];
      const sends: string[] = [];
      let polls = 0;
      const wait = async () => {
        await waitForAbort(abort.signal);
        throw Error("closed");
      };
      const messages = ["1", "1", "2", "3"].map((sender, i) => ({ sender, id: 7000 + i }));
      const adapter: ChannelAdapter =
        channel === "wechat"
          ? new WechatAdapter(
              { accountId: "test-offline-notice", token: "test" },
              {
                now: () => 800000,
                stateStore: { load: async () => ({}), save: async () => undefined },
                fetch: async (input) => {
                  if (!String(input).endsWith("/getupdates")) return Response.json({ ret: 0 });
                  if (polls++) return wait();
                  return Response.json({
                    ret: 0,
                    get_updates_buf: "after",
                    msgs: messages.map(({ sender, id }) => ({
                      message_id: id,
                      from_user_id: sender,
                      create_time_ms: 1000,
                      message_type: 1,
                      message_state: 2,
                      item_list: [{ type: 1, text_item: { text: "/open" } }],
                    })),
                  });
                },
              },
            )
          : new TelegramAdapter(
              {
                channel: "telegram",
                botToken: "test",
                allowedTargetIds: ["1"],
                allowedUserIds: ["1"],
                apiBaseUrl: "https://api.telegram.org",
              },
              {
                now: () => 800000,
                fetch: async () => {
                  if (polls++) return wait();
                  return Response.json({
                    ok: true,
                    result: messages.map(({ sender, id }) => ({
                      update_id: id,
                      message: {
                        message_id: id,
                        date: 1,
                        chat: { id: sender === "2" ? "1" : sender },
                        from: { id: sender },
                        text: "/open",
                      },
                    })),
                  });
                },
              },
            );
      let refused = false;
      adapter.send = async (target, reply) => {
        expect(target).toBe("1");
        if (!refused) {
          refused = true;
          throw Error("temporary refusal");
        }
        sends.push(reply.text);
      };
      const gateway = new ChatGateway({
        adapters: [adapter],
        onError: () => undefined,
        delivery: { retryBaseMs: 2, retryMaxMs: 4 },
      });
      gateway.use(
        createAllowlistMiddleware({ [channel]: { targetIds: ["1", "2"], userIds: ["1", "3"] } }),
      );
      gateway.use(async ({ message }) => {
        commands.push(message.text);
      });
      const running = gateway.run(abort.signal);
      try {
        const end = Date.now() + 3000;
        while (Date.now() < end && sends.length === 0)
          await new Promise((resolve) => setTimeout(resolve, 5));
        expect(sends).toHaveLength(1);
        expect(sends[0]).toContain("#7000");
        expect(sends[0]).toContain("#7001");
        expect(sends[0]).not.toContain("#7002");
        expect(sends[0]).not.toContain("#7003");
        expect(sends[0]).not.toContain("/open");
        expect(commands).toEqual([]);
      } finally {
        abort.abort();
        await running;
      }
    },
  );
}
