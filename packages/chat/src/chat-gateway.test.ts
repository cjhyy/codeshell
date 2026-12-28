import { bindInboxAccount } from "./inbox-account.js";
import { afterEach, describe, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ChatGateway,
  createAllowlistMiddleware,
  createRateLimitMiddleware,
} from "./chat-gateway.js";
import { raceAbort } from "./lifecycle.js";
import type {
  ChannelAdapter,
  ChannelMessage,
  ChannelMessageHandler,
  OutgoingMessage,
} from "./channel.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("ChatGateway standalone runtime", () => {
  test("runs generic middleware and replies through the source adapter", async () => {
    const adapter = fakeAdapter("custom");
    const gateway = new ChatGateway({ adapters: [adapter] });
    const visited: string[] = [];
    gateway.use(async (_context, next) => {
      visited.push("before");
      await next();
      visited.push("after");
    });
    gateway.use(async ({ message, reply }) => {
      visited.push(message.text);
      await reply({ text: `echo: ${message.text}` });
    });

    await gateway.dispatch(adapter, {
      channel: "custom",
      target: "room-1",
      senderId: "user-1",
      text: "hello",
    });

    expect(visited).toEqual(["before", "hello", "after"]);
    expect(adapter.replies).toEqual([{ target: "room-1", message: { text: "echo: hello" } }]);
  });

  test("supports multiple accounts for the same platform", async () => {
    const first = fakeAdapter("telegram");
    const second = fakeAdapter("telegram");
    const gateway = new ChatGateway({ adapters: [first, second] });
    gateway.use(async ({ reply }) => reply({ text: "ok" }));

    await gateway.dispatch(second, {
      channel: "telegram",
      target: "room-2",
      senderId: "user-2",
      text: "hello",
    });

    expect(first.replies).toEqual([]);
    expect(second.replies).toEqual([{ target: "room-2", message: { text: "ok" } }]);
  });

  test("leaves a corrupt inbox intact and can restart after it is repaired", async () => {
    const path = inboxPath();
    mkdirSync(dirname(path), { recursive: true });
    const corrupt = '{"version":1,"pending":[';
    writeFileSync(path, corrupt);
    const abort = new AbortController();
    const adapter = fakeAdapter("custom");
    const gateway = new ChatGateway({ adapters: [adapter], delivery: { path, maxConcurrent: 0 } });
    let active: Record<string, unknown> | undefined;
    adapter.run = async (_handler, _signal, lifecycle) => {
      lifecycle?.ready();
      active = gateway.healthSnapshot();
      abort.abort();
    };

    await expect(gateway.run(abort.signal)).rejects.toMatchObject({
      cause: expect.any(SyntaxError),
    });
    expect(readFileSync(path, "utf8")).toBe(corrupt);
    expect(active).toBeUndefined();
    expectIdle(gateway, abort.signal);

    writeLegacyRecord(path, "custom:0");
    await gateway.run(abort.signal);
    expect(active).toMatchObject({ status: "ready", inbox: { pending: 1 } });
    expectIdle(gateway, abort.signal);
  });

  test("retries queue construction after invalid delivery options", async () => {
    const gateway = new ChatGateway({ adapters: [], delivery: { maxAttempts: 0 } });
    const { signal } = new AbortController();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(gateway.run(signal)).rejects.toThrow("maxAttempts must be a positive integer");
      expectIdle(gateway, signal);
    }
  });

  test("rejects a concurrent run without releasing the active run", async () => {
    const abort = new AbortController();
    const adapter = emittingAdapter("custom");
    const gateway = new ChatGateway({ adapters: [adapter], delivery: { maxConcurrent: 0 } });
    const running = gateway.run(abort.signal);
    try {
      await waitUntil(adapter.ready);
      await adapter.emit({ channel: "custom", target: "room", senderId: "user", text: "hello" });
      const active = gateway.healthSnapshot();
      await expect(gateway.run(AbortSignal.abort())).rejects.toThrow(
        "ChatGateway is already running",
      );
      expect(gateway.healthSnapshot()).toEqual(active);
      expect(getEventListeners(abort.signal, "abort")).toHaveLength(1);
    } finally {
      abort.abort();
      await running;
    }
    expectIdle(gateway, abort.signal);
  });

  test("stops earlier adapters and preserves a webhook setup error even if shutdown fails", async () => {
    const failure = new Error("webhook setup failed");
    const abort = new AbortController();
    let stopped = false;
    const first = fakeAdapter("first");
    first.run = async (_handler, signal) => {
      await waitForSignal(signal);
      await new Promise<void>((resolve) => setImmediate(resolve));
      stopped = true;
    };
    const broken = {
      ...fakeAdapter("second"),
      get webhookPath(): string {
        throw failure;
      },
    };
    const gateway = new ChatGateway({ adapters: [first, broken] });
    try {
      const running = gateway.run(abort.signal);
      failQueueStop(gateway);
      await expect(running).rejects.toBe(failure);
      expect(stopped).toBe(true);
      expectIdle(gateway, abort.signal);
    } finally {
      abort.abort();
    }
  });

  test("releases the gateway even when stopping the queue fails", async () => {
    const gateway = new ChatGateway({ adapters: [] });
    const { signal } = new AbortController();
    const running = gateway.run(signal);
    const failure = failQueueStop(gateway);
    await expect(running).rejects.toBe(failure);
    expectIdle(gateway, signal);
    await gateway.run(signal);
  });

  test("restarts one failed adapter without stopping healthy channels", async () => {
    const abort = new AbortController();
    let failingRuns = 0;
    let healthyStopped = false;
    const states: string[] = [];
    const failing: ChannelAdapter = {
      channel: "failing",
      run: async (_handler, signal, lifecycle) => {
        lifecycle?.ready();
        failingRuns += 1;
        if (failingRuns === 1) throw new Error("boom");
        await waitForSignal(signal);
      },
      send: async () => undefined,
    };
    const healthy: ChannelAdapter = {
      channel: "healthy",
      run: async (_handler, signal, lifecycle) => {
        lifecycle?.ready();
        await waitForSignal(signal);
        healthyStopped = true;
      },
      send: async () => undefined,
    };
    const gateway = new ChatGateway({
      adapters: [failing, healthy],
      webhook: { port: 0 },
      adapterRestart: { baseMs: 5, maxMs: 5 },
      onAdapterState: ({ channel, state }) => states.push(`${channel}:${state}`),
    });
    const running = gateway.run(abort.signal);
    await waitUntil(() => failingRuns === 2);
    expect(healthyStopped).toBe(false);
    expect(states).toContain("failing:backoff");
    expect(gateway.healthSnapshot().status).toBe("ready");
    abort.abort();
    await running;
    expect(healthyStopped).toBe(true);
  });

  test("does not bind the webhook port when no channel needs a webhook route", async () => {
    // Two polling-only gateways sharing the same webhook host:port must both
    // run: a polling-only config must open no HTTP listener, so there is no
    // port to collide on. If either bound the port, the second run would reject.
    const abort = new AbortController();
    const polling = (): ChannelAdapter => ({
      channel: "telegram",
      run: async (_handler, signal, lifecycle) => {
        lifecycle?.ready();
        await waitForSignal(signal);
      },
      send: async () => undefined,
    });
    const webhook = { host: "127.0.0.1", port: 8791 };
    const first = new ChatGateway({ adapters: [polling()], webhook });
    const second = new ChatGateway({ adapters: [polling()], webhook });
    const firstRun = first.run(abort.signal);
    const secondRun = second.run(abort.signal);
    // Give both a turn to reach steady state; neither should have thrown.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(first.healthSnapshot().status).toBe("ready");
    expect(second.healthSnapshot().status).toBe("ready");
    abort.abort();
    await Promise.all([firstRun, secondRun]);
  });

  test("rate limits each channel/sender independently", async () => {
    const adapter = fakeAdapter("custom");
    const gateway = new ChatGateway({ adapters: [adapter] });
    const accepted: string[] = [];
    gateway.use(createRateLimitMiddleware(1));
    gateway.use(async ({ message }) => void accepted.push(message.text));
    await gateway.dispatch(adapter, {
      channel: "custom",
      target: "room",
      senderId: "user",
      text: "first",
    });
    await gateway.dispatch(adapter, {
      channel: "custom",
      target: "room",
      senderId: "user",
      text: "second",
    });
    expect(accepted).toEqual(["first"]);
  });
});

describe("ChatGateway durable account identity", () => {
  const delivery = (path: string, maxConcurrent: number) => ({
    path,
    maxPending: 10,
    maxConcurrent,
    maxPerTarget: 1,
    retryBaseMs: 5,
    retryMaxMs: 10,
    completedTtlMs: 60_000,
  });
  const input: ChannelMessage = {
    channel: "custom",
    target: "room",
    senderId: "user",
    messageId: "m-1",
    text: "account B input",
  };

  test("replays a durable record through its own account after the adapters are reordered", async () => {
    const path = inboxPath();
    const a = emittingAdapter("custom", "A");
    const b = emittingAdapter("custom", "B");
    const stopFirst = new AbortController();
    const first = new ChatGateway({ adapters: [a, b], delivery: delivery(path, 0) });
    const firstRun = first.run(stopFirst.signal);
    await waitUntil(() => b.ready());
    await b.emit(input);
    stopFirst.abort();
    await firstRun;

    const a2 = emittingAdapter("custom", "A");
    const b2 = emittingAdapter("custom", "B");
    const stopSecond = new AbortController();
    const second = new ChatGateway({ adapters: [b2, a2], delivery: delivery(path, 1) });
    second.use(async ({ message, reply }) => reply({ text: message.text }));
    const secondRun = second.run(stopSecond.signal);
    await waitUntil(() => a2.replies.length + b2.replies.length > 0);
    stopSecond.abort();
    await secondRun;
    expect(b2.replies.map(({ message }) => message.text)).toEqual(["account B input"]);
    expect(a2.replies).toEqual([]);
  });

  test("refuses a durable multi-account channel whose adapters have no stable identity", async () => {
    const gateway = new ChatGateway({
      adapters: [emittingAdapter("custom"), emittingAdapter("custom")],
      delivery: delivery(inboxPath(), 0),
    });
    await expect(gateway.run(new AbortController().signal)).rejects.toThrow(/accountId/);
  });

  test("refuses duplicate account identities on one channel", async () => {
    const gateway = new ChatGateway({
      adapters: [emittingAdapter("custom", "A"), emittingAdapter("custom", "A")],
    });
    await expect(gateway.run(new AbortController().signal)).rejects.toThrow(/accountId/);
  });

  test("routes a legacy ordinal record to the channel's sole adapter", async () => {
    const path = inboxPath();
    writeLegacyRecord(path, "custom:0");
    const only = emittingAdapter("custom", "A");
    const stop = new AbortController();
    const gateway = new ChatGateway({ adapters: [only], delivery: delivery(path, 1) });
    gateway.use(async ({ message, reply }) => reply({ text: message.text }));
    const running = gateway.run(stop.signal);
    await waitUntil(() => only.replies.length > 0);
    stop.abort();
    await running;
    expect(only.replies.map(({ message }) => message.text)).toEqual(["legacy input"]);
  });

  test("does not reassign an older inbox record when the only adapter is replaced", async () => {
    const path = inboxPath();
    writeLegacyRecord(path, "custom:0");
    const a = emittingAdapter("custom", "A");
    const b = emittingAdapter("custom", "B");
    const stop = new AbortController();
    const errors: unknown[] = [];
    const gateway = new ChatGateway({
      adapters: [a],
      delivery: delivery(path, 1),
      onError: (error) => void errors.push(error),
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    gateway.use(async ({ adapter, reply }) => {
      if (adapter === a) {
        started = true;
        await hold;
        throw new Error("retry after account change");
      }
      await reply({ text: "reassigned" });
    });
    const running = gateway.run(stop.signal);
    try {
      await waitUntil(() => started && a.ready());
      await gateway.replaceAdapters([b]);
      release();
      await waitUntil(() => errors.length >= 2 || !!b.replies.length);
      expect(b.replies).toEqual([]);
      expect(String(errors[1])).toContain("no longer exists");
    } finally {
      release();
      stop.abort();
      await running;
    }
  });

  test("keeps an ambiguous legacy ordinal record instead of guessing an account", async () => {
    const path = inboxPath();
    writeLegacyRecord(path, "custom:1");
    const a = emittingAdapter("custom", "A");
    const b = emittingAdapter("custom", "B");
    const errors: unknown[] = [];
    const stop = new AbortController();
    const gateway = new ChatGateway({
      adapters: [a, b],
      delivery: delivery(path, 1),
      onError: (error) => void errors.push(error),
    });
    gateway.use(async ({ message, reply }) => reply({ text: message.text }));
    const running = gateway.run(stop.signal);
    await waitUntil(() => errors.length > 0);
    stop.abort();
    await running;
    expect(a.replies).toEqual([]);
    expect(b.replies).toEqual([]);
    expect(JSON.parse(readFileSync(path, "utf8")).pending).toHaveLength(1);
  });
});

function failQueueStop(gateway: ChatGateway): Error {
  const queue = gateway["queue"]!;
  const stop = queue.stop.bind(queue);
  const failure = new Error("stop failed");
  queue.stop = async () => {
    await stop();
    throw failure;
  };
  return failure;
}

function expectIdle(gateway: ChatGateway, signal: AbortSignal): void {
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
  expect(gateway.healthSnapshot()).toMatchObject({
    status: "degraded",
    startedAt: undefined,
    inbox: { pending: 0, inFlight: 0, delayed: 0, deadLetters: 0 },
  });
  expect(gateway["queue"]).toBeUndefined();
}

function inboxPath(): string {
  const root = mkdtempSync(join(tmpdir(), "codeshell-chat-gateway-"));
  roots.push(root);
  return join(root, "state", "inbox.json");
}

function writeLegacyRecord(path: string, adapterId: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      pending: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          dedupeKey: "custom\0room\0user\0legacy",
          adapterId,
          message: {
            channel: "custom",
            target: "room",
            senderId: "user",
            messageId: "legacy",
            text: "legacy input",
          },
          attempts: 0,
          nextAttemptAt: 0,
        },
      ],
      completed: {},
    }),
  );
}

function emittingAdapter(
  channel: string,
  accountId?: string,
): ChannelAdapter & {
  replies: Array<{ target: string; message: OutgoingMessage }>;
  ready(): boolean;
  emit(message: ChannelMessage): Promise<void>;
} {
  const replies: Array<{ target: string; message: OutgoingMessage }> = [];
  let handler: ChannelMessageHandler | undefined;
  return {
    channel,
    ...(accountId ? { accountId } : {}),
    replies,
    ready: () => handler !== undefined,
    emit: (message) => handler!(message),
    run: async (incoming, signal) => {
      handler = incoming;
      await waitForSignal(signal);
    },
    send: async (target, message) => void replies.push({ target, message }),
  };
}

async function waitForSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) =>
    signal.addEventListener("abort", () => resolve(), { once: true }),
  );
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fakeAdapter(channel: string): ChannelAdapter & {
  replies: Array<{ target: string; message: OutgoingMessage }>;
} {
  const replies: Array<{ target: string; message: OutgoingMessage }> = [];
  return {
    channel,
    replies,
    run: async () => undefined,
    send: async (target, message) => void replies.push({ target, message }),
  };
}

test("raceAbort removes its abort listener once the promise wins", async () => {
  const controller = new AbortController();
  let listeners = 0;
  const add = controller.signal.addEventListener.bind(controller.signal);
  const remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = ((...args: Parameters<typeof add>) => {
    listeners++;
    add(...args);
  }) as typeof add;
  controller.signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
    listeners--;
    remove(...args);
  }) as typeof remove;
  for (let attempt = 0; attempt < 5; attempt++)
    await raceAbort(Promise.resolve(), controller.signal);
  expect(listeners).toBe(0);
  let settled = false;
  const pending = raceAbort(new Promise(() => {}), controller.signal).then(() => {
    settled = true;
  });
  controller.abort();
  await pending;
  expect(settled).toBe(true);
});

test("sender windows defer durable arrivals without consuming retries or charging a failed send twice", async () => {
  const adapter = emittingAdapter("custom");
  const abort = new AbortController();
  const calls: string[] = [];
  const gateway = new ChatGateway({
    adapters: [adapter],
    onError: () => undefined,
    delivery: { maxAttempts: 2, maxConcurrent: 1, retryBaseMs: 1, retryMaxMs: 2 },
  });
  gateway.use(createRateLimitMiddleware(1, 55));
  gateway.use(async ({ message }) => {
    calls.push(message.text);
    if (calls.length === 1) throw new Error("Mimi starting up");
  });
  const running = gateway.run(abort.signal);
  try {
    await waitUntil(adapter.ready);
    for (const text of ["first", "second", "third"]) {
      await adapter.emit({
        channel: "custom",
        senderId: "user",
        target: "room",
        messageId: text,
        text,
      });
    }
    await waitUntil(() => calls.length >= 4);
    expect(calls).toEqual(["first", "first", "second", "third"]);
    expect(gateway.healthSnapshot().inbox).toMatchObject({ deadLetters: 0 });
  } finally {
    abort.abort();
    await running;
  }
});

test("the durable inbox restores reply bytes and never reruns work or sends across a thread, account or sender", async () => {
  const root = mkdtempSync(join(tmpdir(), "im-reply-files-"));
  roots.push(root);
  const path = join(root, "inbox.json");
  const base = {
    channel: "telegram",
    target: "room",
    senderId: "sender",
    threadId: "thread",
    text: "work",
    messageId: "old",
  };
  const work: string[] = [];
  const sent: OutgoingMessage[] = [];
  let allowed = true;
  function start(token: string, fail: boolean) {
    const adapter = emittingAdapter("telegram");
    bindInboxAccount(adapter, {
      channel: "telegram",
      allowedTargetIds: ["room"],
      allowedUserIds: [],
      botToken: token,
      apiBaseUrl: "https://invalid.example",
    });
    adapter.send = async (_target, part) => {
      if (fail && part.attachments) throw Error("media unavailable");
      sent.push(part);
    };
    const abort = new AbortController();
    const gateway = new ChatGateway({
      adapters: [adapter],
      onError: () => {},
      delivery: { path, maxAttempts: 1 },
    });
    const policy = createAllowlistMiddleware({ telegram: { targetIds: ["room"] } });
    const accepts = policy.acceptsMessage!;
    policy.acceptsMessage = (message, source) => allowed && accepts(message, source);
    gateway.use(policy);
    gateway.use(async ({ message, replyBatch }) => {
      work.push(message.messageId!);
      if (message.messageId === "old")
        await replyBatch!([
          { text: "accepted" },
          {
            text: "",
            attachments: [
              {
                name: "media",
                kind: "image",
                mimeType: "image/png",
                data: new Uint8Array([2, 4, 6]),
              },
            ],
          },
        ]);
    });
    const run = gateway.run(abort.signal);
    return {
      async emit(message: ChannelMessage) {
        await waitUntil(adapter.ready);
        await adapter.emit(message);
        await waitUntil(
          () => (gateway.healthSnapshot().inbox as { pending: number }).pending === 0,
        );
      },
      async stop() {
        abort.abort();
        await run;
      },
    };
  }
  const first = start("bot-A", true);
  try {
    await first.emit(base);
  } finally {
    await first.stop();
  }
  expect(sent.map((m) => m.text)).toEqual(["accepted"]);
  const second = start("bot-B", false);
  try {
    await second.emit({ ...base, messageId: "bot-B-message" });
  } finally {
    await second.stop();
  }
  const third = start("bot-A", false);
  try {
    await third.emit({ ...base, senderId: "other", messageId: "other" });
    await third.emit({ ...base, threadId: "other", messageId: "another" });
    allowed = false;
    await third.emit({ ...base, messageId: "revoked" });
    expect(sent).toHaveLength(1);
    allowed = true;
    await third.emit({ ...base, messageId: "go" });
    await third.emit({ ...base, messageId: "done" });
    expect(sent.map((m) => m.text)).toEqual(["accepted", "【补发 / Redelivery】", ""]);
    expect(Array.from(sent[2]!.attachments![0]!.data)).toEqual([2, 4, 6]);
    expect(work).toEqual(["old", "bot-B-message", "other", "another", "go", "done"]);
  } finally {
    await third.stop();
  }
  expect(readdirSync(path + ".attachments")).toEqual([]);
  expect(readFileSync(path, "utf8")).not.toContain('"bot-A"');
});
