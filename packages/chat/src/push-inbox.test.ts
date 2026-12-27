import { expect, test } from "bun:test";
import { once } from "node:events";
import { ChannelType, Collection } from "discord.js";
import { WebSocketServer } from "ws";
import type { ChannelAdapter, ChannelMessageHandler } from "./channel.js";
import { DiscordAdapter } from "./discord.js";
import { WeComAdapter } from "./wecom.js";
import { MattermostAdapter } from "./mattermost.js";

async function exercise(adapter: ChannelAdapter, send: () => void) {
  const abort = new AbortController();
  const calls: string[] = [];
  let errors = 0;
  const handler: ChannelMessageHandler = async (message) => {
    calls.push(message.messageId!);
    if (calls.length === 1) throw Error("disk full");
    if (calls.length === 3) abort.abort();
  };
  const running = adapter.run(handler, abort.signal, {
    ready() {},
    unavailable(error) {
      if (error) errors++;
    },
  });
  const timer = setTimeout(() => abort.abort(), 3000);
  try {
    send();
    await running;
    expect(calls).toEqual(["one", "one", "two"]);
    expect(errors).toBe(1);
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

test("Discord retains a push through a write failure before the following message", async () => {
  const adapter = new DiscordAdapter({ botToken: "test" });
  const client = (adapter as any).client;
  client.login = async () => undefined;
  client.destroy = () => undefined;
  await exercise(adapter, () => {
    for (const id of ["one", "two"])
      client.emit("messageCreate", {
        id,
        author: { id: "owner" },
        channelId: "room",
        channel: { type: ChannelType.DM },
        content: "hello",
        attachments: new Collection(),
      });
  });
});

test("WeCom retries with the same message id, independent of the frame id", async () => {
  const adapter = new WeComAdapter({ botId: "test", secret: "test" });
  const client = (adapter as any).client;
  client.connect = () => undefined;
  client.disconnect = () => undefined;
  await exercise(adapter, () => {
    for (const msgid of ["one", "two"])
      client.emit("message.text", {
        headers: { req_id: "request" },
        body: {
          msgid,
          chatid: "room",
          from: { userid: "owner" },
          chattype: "single",
          text: { content: "hello" },
        },
      });
  });
});

test("Mattermost keeps socket pushes in order while the inbox is unavailable", async () => {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw Error("no port");
    server.on("connection", (ws) =>
      ws.once("message", () => {
        for (const id of ["one", "two"])
          ws.send(
            JSON.stringify({
              event: "posted",
              data: { post: { id, channel_id: "room", user_id: "owner", message: "hello" } },
            }),
          );
      }),
    );
    await exercise(
      new MattermostAdapter({ serverUrl: "http://127.0.0.1:" + addr.port, botToken: "test" }),
      () => {},
    );
  } finally {
    for (const socket of server.clients) socket.terminate();
    server.close();
  }
});
