import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatGateway, type ChannelAdapter, type ChannelMessageHandler } from "@cjhyy/code-shell-chat";
import { loadGatewayConfig } from "@cjhyy/code-shell-chat/codeshell";
import { LiveGatewayChannels } from "./im-gateway-live-config.js";
import { GatewayControlServer } from "./im-gateway-control-server.js";
import { ImGatewayService } from "./im-gateway-service.js";

async function until(condition: () => boolean) {
  const deadline = Date.now() + 6000;
  while (!condition()) {
    if (Date.now() > deadline) throw Error("gateway did not settle");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("live chat checks revocation on ingress and dequeue and only rotates changed accounts", async () => {
  const root = mkdtempSync(join(tmpdir(), "gateway-live-"));
  const descriptorPath = join(root, "desktop-control.json");
  const configPath = join(root, "config.json");
  const write = (data: string) => writeFileSync(configPath, data, { mode: 0o600 });
  function save(
    allowedUserIds: unknown,
    allowedChatIds = ["room"],
    botToken = "first",
    enabled = true,
  ) {
    write(
      JSON.stringify({
        telegram: { enabled, botToken, allowedChatIds, allowedUserIds },
        discord: { botToken: "other", allowedChannelIds: ["other"] },
        desktop: { descriptorPath, autoLaunch: false },
        runtime: {
          maxConcurrent: 1,
          inboxPath: join(root, "inbox.json"),
          lockPath: join(root, "lock"),
          eventCursorPath: join(root, "cursor.json"),
        },
      }),
    );
  }
  const calls: string[] = [];
  const replies: string[] = [];
  const paths: string[] = [];
  const routed: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let rotated!: () => void;
  const rotating = new Promise<void>((resolve) => {
    rotated = resolve;
  });
  const server = new GatewayControlServer({
    descriptorPath,
    open: async () => {
      throw Error("unused");
    },
    close: async () => {},
    pairingUrl: () => {
      throw Error("unused");
    },
    status: () => ({
      running: false,
      tunnelRunning: false,
      tunnelConnected: false,
      passcodeSet: true,
      onlineDeviceCount: 0,
    }),
    isSessionRouteReady: () => true,
    isPetChatReady: () => true,
    routeSession: async ({ text }) => {
      routed.push(text);
      return { kind: "not-bound" };
    },
    petChat: async ({ message }) => {
      calls.push(message);
      if (message === "in progress") await hold;
      if (message === "hold for rotation") await rotating;
      return { text: message, petSessionId: "pet" };
    },
  });
  let receive!: ChannelMessageHandler;
  const service = new ImGatewayService({
    configPath,
    createChannelAdapter: (config) => {
      const name = config.channel === "telegram" ? config.botToken : config.channel;
      return {
        channel: config.channel,
        run: async (handler, signal, lifecycle) => {
          paths.push("start " + name);
          if (config.channel === "telegram") receive = handler;
          lifecycle?.ready();
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          paths.push("stop " + name);
        },
        send: async (_, out) => {
          replies.push(out.text);
        },
      };
    },
  });
  const say = (text: string, senderId = "guest", handler = receive) =>
    handler({
      channel: "telegram",
      target: "room",
      senderId,
      text,
      messageId: text,
      isDirectMessage: true,
    });
  const state = () =>
    service.status().channelStatuses.find((item) => item.channel === "telegram")?.state;
  try {
    save(["owner", "guest"]);
    await server.start();
    await service.start();
    const original = receive;
    await say("in progress", "owner");
    await until(() => calls.length === 1);
    await say("queued");
    save(["owner"]);
    await say("removed person");
    release();
    await say("barrier", "owner");
    await until(() => replies.includes("barrier"));
    save(["owner", "guest"], ["different"]);
    await say("removed room");
    write('{"telegram":');
    expect(state()).toBe("needs-config");
    expect(service.status().error).toContain("暂停");
    await expect(say("bad config")).rejects.toThrow();
    save("owner");
    await expect(say("malformed users")).rejects.toThrow();
    save(["owner", "guest"]);
    await say("restored");
    await until(() => replies.includes("restored"));
    expect(paths).toEqual(["start first", "start discord"]);
    await say("hold for rotation");
    await until(() => calls.includes("hold for rotation"));
    await say("queued by previous account");
    save(["owner", "guest"], ["room"], "second");
    expect(state()).toBe("starting");
    await say("old account");
    await until(() => receive !== original);
    rotated();
    await say("late callback", "guest", original);
    await say("new account");
    await until(() => replies.includes("new account"));
    save([], ["room"], "second", false);
    await say("disabled");
    await until(() => paths.includes("stop second"));
    expect(state()).toBe("disabled");
    expect(paths).toEqual([
      "start first",
      "start discord",
      "stop first",
      "start second",
      "stop second",
    ]);
    expect(calls).toEqual(["in progress", "barrier", "restored", "hold for rotation", "new account"]);
    expect(routed).toEqual(calls);
    // The previous turn finishes, but its account no longer owns a reply path.
    expect(replies).toEqual(["in progress", "barrier", "restored", "new account"]);
  } finally {
    release();
    rotated();
    await service.stop();
    await server.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 25000);

test("a desktop inbox survives restart and list changes without exposing the bot credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "gateway-inbox-"));
  const configPath = join(root, "config.json");
  const path = join(root, "inbox.json");
  const botToken = "test-only-telegram-token";
  let receive: ChannelMessageHandler | undefined;
  const calls: string[] = [];
  async function run(users: string[], replay: boolean) {
    const telegram = { botToken, allowedChatIds: ["room"], allowedUserIds: users };
    writeFileSync(configPath, JSON.stringify({ telegram }), { mode: 0o600 });
    const read = () => loadGatewayConfig({ configPath, env: {} });
    const adapter: ChannelAdapter = {
      channel: "telegram",
      async send() {},
      async run(handler, signal) {
        receive = handler;
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      },
    };
    const adapters = [adapter];
    const live = new LiveGatewayChannels(read(), adapters, read);
    const gateway = new ChatGateway({
      adapters,
      delivery: { path, maxConcurrent: replay ? 1 : 0 },
    });
    gateway.use(live.check);
    gateway.use(async ({ message }) => {
      calls.push(message.text);
    });
    const stop = new AbortController();
    const running = gateway.run(stop.signal);
    try {
      await until(() => Boolean(receive));
      if (replay) await until(() => calls.length === 1);
      else {
        for (const senderId of users)
          await receive!({
            channel: "telegram",
            target: "room",
            senderId,
            text: senderId,
            messageId: senderId,
          });
        const inbox = readFileSync(path, "utf8");
        expect(inbox).not.toContain(botToken);
        const account = JSON.parse(inbox).pending[0].adapterId;
        expect(account).toMatch(/^telegram@[a-f0-9]{64}$/);
        expect(JSON.stringify(gateway.healthSnapshot())).not.toContain(account);
      }
    } finally {
      stop.abort();
      await running;
      receive = undefined;
    }
  }
  try {
    await run(["guest", "owner"], false);
    expect(calls).toEqual([]);
    await run(["owner"], true);
    expect(calls).toEqual(["owner"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a temporary config read failure at dequeue keeps the input retryable", async () => {
  const root = mkdtempSync(join(tmpdir(), "gateway-config-retry-"));
  const configPath = join(root, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({ telegram: { botToken: "fixture", allowedChatIds: ["room"] } }),
    { mode: 0o600 },
  );
  const config = loadGatewayConfig({ configPath, env: {} });
  let receive: ChannelMessageHandler | undefined;
  const adapter: ChannelAdapter = {
    channel: "telegram",
    async send() {},
    async run(handler, signal) {
      receive = handler;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    },
  };
  let reads = 0,
    calls = 0;
  const errors: string[] = [];
  const live = new LiveGatewayChannels(config, [adapter], () => {
    if (++reads === 2) throw Error("read failed");
    return config;
  });
  const gateway = new ChatGateway({
    adapters: [adapter],
    delivery: { path: join(root, "inbox.json"), retryBaseMs: 5 },
    onError(error) {
      errors.push(String(error));
    },
  });
  gateway.use(Object.assign(live.check, { acceptsMessage: live.authorize }));
  gateway.use(async () => {
    calls++;
  });
  const stop = new AbortController();
  const run = gateway.run(stop.signal);
  try {
    await until(() => Boolean(receive));
    const input = {
      channel: "telegram",
      target: "room",
      senderId: "owner",
      text: "hello",
      messageId: "one",
    };
    await receive!(input);
    await until(() => gateway.healthSnapshot().inbox.pending === 0);
    expect(errors).toEqual(["Error: read failed"]);
    expect(calls).toBe(1);
    await receive!(input);
    expect(gateway.healthSnapshot().inbox.pending).toBe(0);
  } finally {
    stop.abort();
    await run;
    rmSync(root, { recursive: true, force: true });
  }
});
