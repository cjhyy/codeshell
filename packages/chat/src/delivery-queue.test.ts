import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DeliveryBackpressureError,
  DeliveryQueue,
  UnroutableDeliveryError,
} from "./delivery-queue.js";
import { loadChatAttachment } from "./attachments.js";
import { readBoundedWechatResponse } from "./wechat-media.js";
import { AttachmentTooLargeError, type ChannelAdapter, type ChannelMessage } from "./channel.js";
import { ChatGateway } from "./chat-gateway.js";
import { createMimiPetChat } from "./gateway.js";
import { growPastLimitAfterStat } from "../../../tests/helpers/grow-open-file.js";
import {
  stagedPath,
  swapStagedFileAfterWrite,
  withFixedUuid,
} from "../../../tests/helpers/staged-file-faults.js";

const roots: string[] = [];

afterEach(async () => {
  // `stop()` prevents NEW work but does not await a persist already in flight.
  // Under full-suite load that write could land after the directory was removed,
  // surfacing as an ENOENT rename from a previous test's queue and failing an
  // unrelated one. Yield first so any pending atomic write completes.
  await new Promise((resolve) => setTimeout(resolve, 25));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("durable delivery queue", () => {
  test("persists before acknowledgement, retries, and deduplicates platform message ids", async () => {
    const path = inboxPath();
    let attempts = 0;
    const delivered: string[] = [];
    const queue = new DeliveryQueue(
      config(path),
      async (_adapter, message) => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient");
        delivered.push(message.text);
      },
      () => undefined,
    );
    await queue.start();
    const message = incoming("m-1", "hello");
    expect(await queue.enqueue("line:0", message)).toBe("queued");
    expect(JSON.parse(readFileSync(path, "utf-8")).pending).toHaveLength(1);
    expect(await queue.enqueue("line:0", message)).toBe("duplicate");
    await waitUntil(() => delivered.length === 1);
    expect(attempts).toBe(2);
    await waitUntil(() => persistedPending(path) === 0);
    expect(await queue.enqueue("line:0", message)).toBe("duplicate");
    queue.stop();
  });

  test("an inbox that grows past its limit after the size check is refused, not read to EOF", async () => {
    const path = inboxPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, pending: [], completed: {} }));
    const start = () =>
      new DeliveryQueue(
        config(path),
        async () => undefined,
        () => undefined,
      ).start();
    const queue = new DeliveryQueue(
      config(path),
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    queue.stop();
    const limit = 64 * 1024 * 1024 + 8 * 1024 * 1024 + 32;
    await expect(
      growPastLimitAfterStat((candidate) => candidate === path, limit + 1, 2, start),
    ).rejects.toThrow(/Chat Gateway inbox is not a bounded regular file/);
  });

  test("persist never deletes or publishes a temporary file it did not write", async () => {
    const path = inboxPath();
    const never = new Promise<void>(() => undefined);
    const queue = new DeliveryQueue(
      config(path),
      () => never,
      () => undefined,
    );
    await queue.start();
    expect(await queue.enqueue("line:0", incoming("m-1", "first"))).toBe("queued");
    const before = readFileSync(path, "utf-8");

    writeFileSync(stagedPath(path), "foreign");
    await expect(
      withFixedUuid(() => queue.enqueue("line:0", incoming("m-2", "second"))),
    ).rejects.toThrow(/EEXIST|exists/);
    expect(readFileSync(stagedPath(path), "utf-8")).toBe("foreign");
    expect(readFileSync(path, "utf-8")).toBe(before);
    rmSync(stagedPath(path));

    const outcome = await withFixedUuid(() =>
      swapStagedFileAfterWrite(
        (candidate) => candidate === stagedPath(path),
        "foreign",
        () => queue.enqueue("line:0", incoming("m-3", "third")),
      ),
    );
    expect(outcome.swapped).toBe(true);
    expect(String(outcome.error)).toMatch(/staged file was replaced/);
    expect(readFileSync(path, "utf-8")).toBe(before);
    expect(readFileSync(stagedPath(path), "utf-8")).toBe("foreign");
    rmSync(stagedPath(path));

    const failing = spyOn(fsp, "rename").mockRejectedValueOnce(new Error("rename failed"));
    try {
      await expect(
        withFixedUuid(() => queue.enqueue("line:0", incoming("m-4", "fourth"))),
      ).rejects.toThrow("rename failed");
    } finally {
      failing.mockRestore();
    }
    expect(readFileSync(path, "utf-8")).toBe(before);
    expect(existsSync(stagedPath(path))).toBe(false);
    queue.stop();
  });

  test("recovers pending records and preserves per-target ordering", async () => {
    const path = inboxPath();
    const first = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await first.start();
    await first.enqueue("whatsapp:0", { ...incoming("m-1", "one"), isDirectMessage: true });
    await first.enqueue("whatsapp:0", { ...incoming("m-2", "two"), isDirectMessage: false });
    first.stop();

    const delivered: string[] = [];
    const privateFlags: Array<boolean | undefined> = [];
    const recovered = new DeliveryQueue(
      config(path),
      async (_adapter, message) => {
        delivered.push(message.text);
        privateFlags.push(message.isDirectMessage);
      },
      () => undefined,
    );
    await recovered.start();
    await waitUntil(() => delivered.length === 2);
    expect(delivered).toEqual(["one", "two"]);
    expect(privateFlags).toEqual([true, false]);
    await waitUntil(() => persistedPending(path) === 0);
    recovered.stop();
  });

  test("a delayed retry blocks later same-target messages but not other targets", async () => {
    const firstAttempt = deferred<void>();
    const delivered: string[] = [];
    let attempts = 0;
    const queue = new DeliveryQueue(
      { ...config(undefined), retryBaseMs: 200, retryMaxMs: 200 },
      async (_adapter, message) => {
        if (message.text === "one" && attempts++ === 0) {
          await firstAttempt.promise;
          throw new Error("temporary delivery failure");
        }
        delivered.push(message.text);
      },
      () => undefined,
    );
    await queue.start();
    try {
      await queue.enqueue("line:0", incoming("one", "one"));
      await queue.enqueue("line:0", incoming("two", "two"));
      await queue.enqueue("line:0", { ...incoming("other", "other"), target: "other-room" });
      firstAttempt.resolve(undefined);
      await waitUntil(() => queue.status().delayed === 1 && delivered.includes("other"));
      expect(delivered).toEqual(["other"]);
      await waitUntil(() => delivered.length === 3);
      expect(delivered).toEqual(["other", "one", "two"]);
    } finally {
      await queue.stop();
    }
  });

  test("a record that keeps failing stops holding its target but keeps retrying", async () => {
    const delivered: string[] = [];
    let poisonAttempts = 0;
    let poisonAttemptsBeforeNext = -1;
    const queue = new DeliveryQueue(
      { ...config(undefined), retryBaseMs: 20, retryMaxMs: 20, retryHoldAttempts: 2 },
      async (_adapter, message) => {
        if (message.text === "poison") {
          poisonAttempts++;
          throw new Error("permanent delivery failure");
        }
        if (message.text === "next") poisonAttemptsBeforeNext = poisonAttempts;
        delivered.push(message.text);
      },
      () => undefined,
    );
    await queue.start();
    try {
      await queue.enqueue("line:0", incoming("poison", "poison"));
      await queue.enqueue("line:0", incoming("next", "next"));
      await waitUntil(() => delivered.includes("next"));
      // Held for exactly the configured failures before the follower ran.
      expect(poisonAttemptsBeforeNext).toBe(2);
      await waitUntil(() => poisonAttempts >= 4);
      expect(queue.status().pending).toBe(1);
    } finally {
      await queue.stop();
    }
  });

  test("rejects new work at the configured backpressure boundary", async () => {
    const blocker = deferred<void>();
    const queue = new DeliveryQueue(
      { ...config(undefined), maxPending: 1 },
      async () => blocker.promise,
      () => undefined,
    );
    await queue.start();
    await queue.enqueue("teams:0", incoming("m-1", "one"));
    expect(queue.enqueue("teams:0", incoming("m-2", "two"))).rejects.toBeInstanceOf(
      DeliveryBackpressureError,
    );
    queue.stop();
    blocker.resolve(undefined);
  });

  test("archives an unroutable record after one attempt", async () => {
    const path = inboxPath();
    let attempts = 0;
    const errors: unknown[] = [];
    const queue = new DeliveryQueue(
      config(path),
      async () => {
        attempts += 1;
        // Simulate a persisted record whose adapter no longer exists after a
        // config change: it can never be delivered.
        throw new UnroutableDeliveryError("Chat adapter no longer exists: discord:1");
      },
      (error) => void errors.push(error),
    );
    await queue.start();
    await queue.enqueue("discord:1", incoming("m-1", "orphaned"));

    // The record must be dropped after a single attempt, not retried on the
    // 30s cadence, and it must not linger in the durable inbox.
    await waitUntil(() => persistedPending(path) === 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(attempts).toBe(1);
    expect(errors).toHaveLength(1);
    expect(JSON.parse(readFileSync(path, "utf8")).deadLetters[0]).toMatchObject({
      reason: "unroutable",
      attempts: 1,
    });
    expect(queue.status().pending).toBe(0);
    queue.stop();
  });

  test("deduplicates platform message ids per adapter account", async () => {
    const path = inboxPath();
    const delivered: string[] = [];
    const queue = new DeliveryQueue(
      config(path),
      async (adapterId) => void delivered.push(adapterId),
      () => undefined,
    );
    await queue.start();
    const message = incoming("m-shared", "same id on two accounts");
    expect(await queue.enqueue("line@a", message)).toBe("queued");
    expect(await queue.enqueue("line@b", message)).toBe("queued");
    expect(await queue.enqueue("line@b", message)).toBe("duplicate");
    await waitUntil(() => delivered.length === 2);
    expect(delivered.sort()).toEqual(["line@a", "line@b"]);
    await waitUntil(() => persistedPending(path) === 0);
    expect(await queue.enqueue("line@a", message)).toBe("duplicate");
    expect(await queue.enqueue("line@c", message)).toBe("queued");
    const old = { ...message, messageId: "before-upgrade" };
    expect(await queue.enqueue("line:0", old)).toBe("queued");
    expect(await queue.enqueue("line@only", old, "line:0")).toBe("duplicate");
    const threaded = { ...message, messageId: "per-topic", threadId: "one" };
    expect(await queue.enqueue("line@a", { ...threaded, threadId: undefined })).toBe("queued");
    expect(await queue.enqueue("line@a", threaded)).toBe("queued");
    expect(await queue.enqueue("line@a", { ...threaded, threadId: "two" })).toBe("queued");
    expect(await queue.enqueue("line@a", threaded)).toBe("duplicate");
    queue.stop();
  });

  test("keeps honouring dedupe records persisted before keys named the account", async () => {
    const path = inboxPath();
    mkdirSync(dirname(path), { recursive: true });
    const legacyKey = (messageId: string) => ["line", "room", "owner", messageId].join("\0");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        pending: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            dedupeKey: legacyKey("m-pending"),
            adapterId: "line:0",
            message: incoming("m-pending", "legacy pending"),
            attempts: 0,
            nextAttemptAt: 0,
          },
        ],
        completed: { [legacyKey("m-done")]: Date.now() },
      }),
    );
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    expect(await queue.enqueue("line:0", incoming("m-done", "again"))).toBe("duplicate");
    expect(await queue.enqueue("line:0", incoming("m-pending", "again"))).toBe("duplicate");
    expect(await queue.enqueue("line@other", incoming("m-pending", "other"))).toBe("queued");
    expect(queue.status().pending).toBe(2);
    queue.stop();
  });

  test("a stopped queue never overwrites the inbox of the next owner", async () => {
    const path = inboxPath();
    const releaseOld = deferred<void>();
    let oldStarted = false;
    const old = new DeliveryQueue(
      config(path),
      async () => {
        oldStarted = true;
        await releaseOld.promise;
      },
      () => undefined,
    );
    await old.start();
    await old.enqueue("line:0", incoming("m-old", "accepted by the old owner"));
    await waitUntil(() => oldStarted);
    // Shutdown: the old owner stops (and would release its lease) while the
    // delivery it already started is still running.
    await old.stop();

    const next = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await next.start();
    await next.enqueue("line:0", incoming("m-new", "accepted by the next owner"));

    releaseOld.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const persisted = JSON.parse(readFileSync(path, "utf-8")) as {
      pending: Array<{ message: ChannelMessage }>;
    };
    expect(persisted.pending.map(({ message }) => message.messageId).sort()).toEqual([
      "m-new",
      "m-old",
    ]);
    next.stop();
  });

  test("retries a failed terminal state write instead of leaving the queue stuck", async () => {
    const path = inboxPath();
    const delivered = deferred<void>();
    const errors: unknown[] = [];
    const queue = new DeliveryQueue(
      { ...config(path), retryBaseMs: 50, retryMaxMs: 50 },
      async () => delivered.promise,
      (error) => void errors.push(error),
    );
    await queue.start();
    await queue.enqueue("line:0", incoming("m-persist-retry", "once"));

    const backup = `${path}.backup`;
    renameSync(path, backup);
    mkdirSync(path);
    delivered.resolve();
    await waitUntil(() => errors.length > 0);

    rmSync(path, { recursive: true });
    renameSync(backup, path);
    await waitUntil(() => persistedPending(path) === 0);
    expect(queue.status().pending).toBe(0);
    queue.stop();
  });
});

function config(path: string | undefined) {
  return {
    ...(path ? { path } : {}),
    maxPending: 10,
    maxConcurrent: 4,
    maxPerTarget: 1,
    retryBaseMs: 5,
    retryMaxMs: 10,
    completedTtlMs: 60_000,
  };
}

function incoming(messageId: string, text: string): ChannelMessage {
  return {
    channel: "line",
    target: "room",
    senderId: "owner",
    messageId,
    text,
  };
}

function inboxPath(): string {
  const root = mkdtempSync(join(tmpdir(), "codeshell-gateway-inbox-"));
  roots.push(root);
  return join(root, "state", "inbox.json");
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function persistedPending(path: string): number {
  try {
    return JSON.parse(readFileSync(path, "utf-8")).pending.length;
  } catch {
    return -1;
  }
}

describe("attachment durability", () => {
  // Attachments used to force `persistent = false`, because a ChatAttachment
  // carries a `load()` closure that cannot be serialized. The record therefore
  // lived in memory ONLY — while the adapter had already been told the message
  // was accepted (Telegram advances its long-poll offset, Slack acks on handler
  // return). A restart between enqueue and delivery lost the message for good:
  // upstream never resends, and the durable inbox had no record of it.
  //
  // Bytes are now spooled to disk and the metadata persisted, so the record
  // survives exactly like a text-only one.
  const withAttachment = (messageId: string, bytes: number[]): ChannelMessage => ({
    ...incoming(messageId, "look at this"),
    attachments: [
      {
        id: "att-1",
        kind: "image",
        name: "shot.png",
        mimeType: "image/png",
        size: bytes.length,
        load: async () => Uint8Array.from(bytes),
      },
    ],
  });

  test.each([
    ["unroutable", 1],
    ["attempts-exhausted", 12],
  ] as const)(
    "default inbox retains %s bytes and suppresses replay after restart",
    async (reason, limit) => {
      const path = inboxPath();
      const message = withAttachment("archived", [1, 2, 3]);
      let attempts = 0;
      const open = () =>
        new DeliveryQueue(
          config(path),
          async () => {
            attempts++;
            if (reason === "unroutable") throw new UnroutableDeliveryError("missing adapter");
            throw new Error("unavailable");
          },
          () => {},
        );
      const queue = open();
      await queue.start();
      try {
        await queue.enqueue("line@one", message);
        await waitUntil(() => persistedPending(path) === 0);
      } finally {
        await queue.stop();
      }
      const recovered = open();
      await recovered.start();
      try {
        expect(await recovered.enqueue("line@one", message)).toBe("duplicate");
        expect(attempts).toBe(limit);
        const [dead] = JSON.parse(readFileSync(path, "utf8")).deadLetters;
        expect(dead).toMatchObject({
          reason,
          attempts: limit,
          message: { messageId: "archived", text: message.text },
        });
        expect([...readFileSync(join(path + ".attachments", dead.spooled[0].file))]).toEqual([
          1, 2, 3,
        ]);
      } finally {
        await recovered.stop();
      }
    },
  );

  test("archives an exhausted delivery and its bytes across restart, with account-scoped dedupe", async () => {
    const path = inboxPath();
    const delivered: string[] = [];
    const message = withAttachment("shared-id", [3, 5]);
    const first = new DeliveryQueue(
      { ...config(path), maxAttempts: 2 },
      async (_account, msg) => {
        delivered.push(msg.text);
        if (msg.messageId === message.messageId)
          throw new Error("upstream error with private data");
      },
      () => {},
    );
    await first.start();
    try {
      await first.enqueue("line@one", message);
      await first.enqueue("line@one", incoming("next", "healthy message"));
      await waitUntil(() => persistedPending(path) === 0);
      expect(delivered).toEqual([message.text, message.text, "healthy message"]);
      const serialized = readFileSync(path, "utf8");
      expect(serialized).not.toContain("upstream error");
      const [dead] = JSON.parse(serialized).deadLetters;
      expect(dead).toMatchObject({
        adapterId: "line@one",
        reason: "attempts-exhausted",
        attempts: 2,
        message: { messageId: "shared-id" },
      });
      expect([...readFileSync(join(path + ".attachments", dead.spooled[0].file))]).toEqual([3, 5]);
    } finally {
      await first.stop();
    }
    const accounts: string[] = [];
    const recovered = new DeliveryQueue(
      config(path),
      async (adapter) => void accounts.push(adapter),
      () => {},
    );
    await recovered.start();
    try {
      expect(recovered.status().deadLetters).toBe(1);
      expect(await recovered.enqueue("line@one", message)).toBe("duplicate");
      expect(await recovered.enqueue("line@two", message)).toBe("queued");
      // The queue commits the terminal state before unlinking delivered bytes.
      await waitUntil(
        () => persistedPending(path) === 0 && readdirSync(path + ".attachments").length === 1,
      );
      expect(accounts).toEqual(["line@two"]);
      const [dead] = JSON.parse(readFileSync(path, "utf8")).deadLetters;
      expect(readdirSync(path + ".attachments")).toEqual([dead.spooled[0].file]);
    } finally {
      await recovered.stop();
    }
  });

  test("an archived legacy account key survives migration to a stable adapter identity", async () => {
    const path = inboxPath();
    const message = incoming("archived-id", "retained");
    const legacyAccount = "line:0";
    mkdirSync(dirname(path), { recursive: true });
    const dead = {
      id: randomUUID(),
      adapterId: legacyAccount,
      message,
      attempts: 2,
      nextAttemptAt: 0,
      failedAt: Date.now(),
      reason: "attempts-exhausted",
      dedupeKey: [
        legacyAccount,
        message.channel,
        message.target,
        message.senderId,
        message.messageId,
      ].join("\0"),
    };
    writeFileSync(
      path,
      JSON.stringify({ version: 1, pending: [], completed: {}, deadLetters: [dead] }),
    );
    const delivered: string[] = [];
    const queue = new DeliveryQueue(
      config(path),
      async (adapter) => void delivered.push(adapter),
      () => {},
    );
    await queue.start();
    try {
      expect(queue.status().deadLetters).toBe(1);
      expect(await queue.enqueue("line@stable", message, legacyAccount)).toBe("duplicate");
      expect(await queue.enqueue("line@other", message)).toBe("queued");
      await waitUntil(() => persistedPending(path) === 0);
      expect(delivered).toEqual(["line@other"]);
    } finally {
      await queue.stop();
    }
  });

  test("archive rotation releases only the oldest letter's spooled bytes", async () => {
    const path = inboxPath();
    mkdirSync(path + ".attachments", { recursive: true });
    const deadLetters = Array.from({ length: 256 }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        adapterId: "line:0",
        message: incoming(String(i), "old"),
        attempts: 1,
        nextAttemptAt: 0,
        failedAt: i,
        reason: "unroutable",
        ...(i < 2 ? { spooled: [{ id: "image", kind: "image", size: 1, file: id + ".0" }] } : {}),
      };
    });
    const spool = (i: number) => join(path + ".attachments", deadLetters[i].id + ".0");
    for (const i of [0, 1]) writeFileSync(spool(i), Buffer.from([i]));
    writeFileSync(path, JSON.stringify({ version: 1, pending: [], completed: {}, deadLetters }));
    const queue = new DeliveryQueue(
      { ...config(path), maxAttempts: 1 },
      async () => {
        throw new Error("terminal");
      },
      () => {},
    );
    await queue.start();
    try {
      await queue.enqueue("line:0", incoming("new", "new"));
      await waitUntil(() => !existsSync(spool(0)));
      expect(existsSync(spool(1))).toBe(true);
      const saved = JSON.parse(readFileSync(path, "utf8")).deadLetters;
      expect(saved).toHaveLength(256);
      expect(saved[0].id).toBe(deadLetters[1].id);
      expect(saved.at(-1).message.messageId).toBe("new");
    } finally {
      await queue.stop();
    }
  });

  test("a message with attachments is persisted, not memory-only", async () => {
    const path = inboxPath();
    // maxConcurrent:0 holds the record pending so we can inspect what landed.
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    expect(await queue.enqueue("line:0", withAttachment("m-att", [1, 2, 3]))).toBe("queued");

    // Pre-fix this file had zero pending entries.
    expect(JSON.parse(readFileSync(path, "utf-8")).pending).toHaveLength(1);
    queue.stop();
  });

  test("the attachment survives a restart and its bytes are readable", async () => {
    const path = inboxPath();
    const first = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await first.start();
    await first.enqueue("line:0", withAttachment("m-restart", [9, 8, 7]));
    first.stop();

    // Fresh process: the closure is gone, so the bytes must come from the spool.
    const seen: Uint8Array[] = [];
    const second = new DeliveryQueue(
      config(path),
      async (_adapter, message) => {
        for (const attachment of message.attachments ?? []) {
          seen.push(await attachment.load());
        }
      },
      () => undefined,
    );
    await second.start();
    await waitUntil(() => seen.length === 1);
    expect([...seen[0]!]).toEqual([9, 8, 7]);
    second.stop();
  });

  test("attachment metadata round-trips through the restart", async () => {
    const path = inboxPath();
    const first = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await first.start();
    await first.enqueue("line:0", withAttachment("m-meta", [1]));
    first.stop();

    const observed: Array<{ id: string; name?: string; mimeType?: string }> = [];
    const second = new DeliveryQueue(
      config(path),
      async (_adapter, message) => {
        for (const attachment of message.attachments ?? []) {
          observed.push({
            id: attachment.id,
            ...(attachment.name ? { name: attachment.name } : {}),
            ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
          });
        }
      },
      () => undefined,
    );
    await second.start();
    await waitUntil(() => observed.length === 1);
    expect(observed[0]).toEqual({ id: "att-1", name: "shot.png", mimeType: "image/png" });
    second.stop();
  });

  test("a slow attachment load does not block another conversation", async () => {
    const path = inboxPath();
    const loadStarted = deferred<void>();
    const releaseLoad = deferred<Uint8Array>();
    const slow = withAttachment("m-slow", [1]);
    slow.attachments![0]!.load = async () => {
      loadStarted.resolve(undefined);
      return releaseLoad.promise;
    };
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();

    const slowEnqueue = queue.enqueue("line:0", slow);
    await loadStarted.promise;
    await expect(
      queue.enqueue("line:0", { ...incoming("m-fast", "fast"), target: "another-room" }),
    ).resolves.toBe("queued");
    expect(persistedPending(path)).toBe(1);

    releaseLoad.resolve(Uint8Array.from([1]));
    await expect(slowEnqueue).resolves.toBe("queued");
    expect(persistedPending(path)).toBe(2);
    queue.stop();
  });

  for (const outcome of ["accept", "persist-failure", "stop"] as const) {
    test(`duplicate attachment delivery awaits original acceptance: ${outcome}`, async () => {
      const path = inboxPath();
      const loading = deferred<void>();
      const release = deferred<Uint8Array>();
      const message = withAttachment("duplicate-preparation", [1]);
      let loads = 0;
      message.attachments![0]!.load = async () => {
        loads++;
        loading.resolve(undefined);
        return release.promise;
      };
      const queue = new DeliveryQueue(
        { ...config(path), maxConcurrent: 0 },
        async () => undefined,
        () => undefined,
      );
      await queue.start();
      const original = queue.enqueue("line:0", message);
      // Observe failures immediately; neither a stopped queue nor a failed
      // persist may leave a duplicate with a successful platform ACK.
      const originalResult = original.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await loading.promise;
      let settled = false;
      const duplicate = queue.enqueue("line:0", message);
      const duplicateResult = duplicate.then(
        (value) => {
          settled = true;
          return { value };
        },
        (error) => {
          settled = true;
          return { error };
        },
      );
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(settled).toBe(false);
        expect(existsSync(path)).toBe(false);
        if (outcome === "persist-failure") mkdirSync(path);
        if (outcome === "stop") {
          await queue.stop();
          expect(await duplicateResult).toHaveProperty("error");
        }
        release.resolve(Uint8Array.from([1]));
        const [first, second] = await Promise.all([originalResult, duplicateResult]);
        expect(loads).toBe(1);
        if (outcome === "accept") {
          expect(first).toEqual({ value: "queued" });
          expect(second).toEqual({ value: "duplicate" });
          expect(persistedPending(path)).toBe(1);
        } else {
          expect(first).toHaveProperty("error");
          expect(second).toHaveProperty("error");
          expect(queue.status().pending).toBe(0);
          if (outcome === "persist-failure") {
            rmSync(path, { recursive: true });
            expect(
              await queue.enqueue("line:0", withAttachment("duplicate-preparation", [2])),
            ).toBe("queued");
            expect(persistedPending(path)).toBe(1);
          }
        }
      } finally {
        release.resolve(Uint8Array.from([1]));
        await Promise.all([originalResult, duplicateResult]);
        await queue.stop();
      }
    });
  }

  test("text cannot overtake an earlier attachment in the same conversation", async () => {
    const loadStarted = deferred<void>();
    const releaseLoad = deferred<Uint8Array>();
    const slow = withAttachment("m-image-first", [1]);
    slow.text = "image first";
    slow.attachments![0]!.load = async () => {
      loadStarted.resolve(undefined);
      return releaseLoad.promise;
    };
    const delivered: string[] = [];
    const queue = new DeliveryQueue(
      config(inboxPath()),
      async (_adapter, message) => void delivered.push(message.text),
      () => undefined,
    );
    await queue.start();
    const first = queue.enqueue("line:0", slow);
    await loadStarted.promise;
    const followUp = queue.enqueue("line:0", incoming("m-text-next", "describe that image"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(delivered).toEqual([]);
    releaseLoad.resolve(Uint8Array.from([1]));
    await Promise.all([first, followUp]);
    await waitUntil(() => delivered.length === 2);
    expect(delivered).toEqual(["image first", "describe that image"]);
    queue.stop();
  });

  test("one persist retry cleans the spool for every terminal record", async () => {
    const path = inboxPath();
    const spoolDir = `${path}.attachments`;
    const releaseDelivery = deferred<void>();
    let started = 0;
    const errors: unknown[] = [];
    const queue = new DeliveryQueue(
      { ...config(path), maxPerTarget: 2, retryBaseMs: 100, retryMaxMs: 100 },
      async () => {
        started += 1;
        await releaseDelivery.promise;
      },
      (error) => errors.push(error),
    );
    await queue.start();
    await queue.enqueue("line:0", withAttachment("m-cleanup-1", [1]));
    await queue.enqueue("line:0", {
      ...withAttachment("m-cleanup-2", [2]),
      target: "another-room",
    });
    await waitUntil(() => started === 2);
    expect(readdirSync(spoolDir)).toHaveLength(2);

    const backup = `${path}.backup`;
    renameSync(path, backup);
    mkdirSync(path);
    releaseDelivery.resolve(undefined);
    await waitUntil(() => errors.length >= 2);

    rmSync(path, { recursive: true });
    renameSync(backup, path);
    await waitUntil(() => persistedPending(path) === 0 && readdirSync(spoolDir).length === 0);
    queue.stop();
  });

  test("an oversized attachment is reported missing while its text stays durable", async () => {
    const path = inboxPath();
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0, maxSpooledAttachmentBytes: 2 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    await queue.enqueue("line:0", withAttachment("m-big", [1, 2, 3, 4, 5]));
    // The bytes never reach the disk, but the accepted message does.
    const [pending] = JSON.parse(readFileSync(path, "utf-8")).pending;
    expect(pending.message).toMatchObject({
      text: "look at this",
      missingAttachments: [{ kind: "image", name: "shot.png", reason: "too-large" }],
    });
    expect(readdirSync(`${path}.attachments`)).toEqual([]);
    await queue.stop();
  });

  test("text survives a restart when one of its attachments cannot be downloaded", async () => {
    const path = inboxPath();
    const message = withAttachment("m-partial", [4, 2]);
    let loads = 0;
    message.attachments = [
      ...message.attachments!,
      {
        id: "att-2",
        kind: "file",
        name: "report.pdf",
        load: async () => {
          loads++;
          throw new Error("https://example.invalid/?token=private");
        },
      },
    ];
    const first = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await first.start();
    expect(await first.enqueue("line:0", message)).toBe("queued");
    await first.stop();
    expect(loads).toBe(2);
    expect(readFileSync(path, "utf8")).not.toContain("private");

    const delivered: ChannelMessage[] = [];
    const second = new DeliveryQueue(
      config(path),
      async (_adapter, restored) => void delivered.push(restored),
      () => undefined,
    );
    await second.start();
    await waitUntil(() => delivered.length === 1);
    expect(delivered[0]).toMatchObject({
      text: "look at this",
      missingAttachments: [{ kind: "file", name: "report.pdf", reason: "download-failed" }],
    });
    expect(delivered[0]!.attachments?.map(({ id }) => id)).toEqual(["att-1"]);
    await waitUntil(() => persistedPending(path) === 0);
    await second.stop();
  });

  test("keeps the first four downloadable attachments and never fetches the rest", async () => {
    const path = inboxPath();
    const loaded: number[] = [];
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    await queue.enqueue("wechat:0", {
      ...incoming("m-many", "look at these"),
      attachments: Array.from({ length: 7 }, (_, index) => ({
        id: `att-${index + 1}`,
        kind: "image" as const,
        name: "wechat-image.jpg",
        load: async () => {
          loaded.push(index + 1);
          // A file that never arrived does not use up one of the four places.
          if (index === 1) throw new AttachmentTooLargeError();
          return Uint8Array.from([index]);
        },
      })),
    });
    const [pending] = JSON.parse(readFileSync(path, "utf8")).pending;
    expect(loaded).toEqual([1, 2, 3, 4, 5]);
    expect(pending.message.text).toBe("look at these");
    expect(pending.spooled.map(({ id }: { id: string }) => id)).toEqual([
      "att-1",
      "att-3",
      "att-4",
      "att-5",
    ]);
    expect(pending.message.missingAttachments).toEqual([
      { kind: "image", name: "wechat-image.jpg", position: 2, reason: "too-large" },
      { kind: "image", name: "wechat-image.jpg", position: 6, reason: "too-many" },
      { kind: "image", name: "wechat-image.jpg", position: 7, reason: "too-many" },
    ]);
    await queue.stop();
  });

  test("an inbox entry saved with more than four attachments still reaches Mimi after a restart", async () => {
    const path = inboxPath();
    const first = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await first.start();
    await first.enqueue("line:0", withAttachment("m-legacy", [9]));
    await first.stop();
    // Earlier versions saved up to 32 attachments with one message.
    const state = JSON.parse(readFileSync(path, "utf8"));
    const [entry] = state.pending;
    entry.spooled = Array.from({ length: 6 }, (_, index) => {
      const file = `${entry.id}.${index}`;
      writeFileSync(join(`${path}.attachments`, file), Uint8Array.from([index]));
      return { ...entry.spooled[0], id: `att-${index + 1}`, name: `${index + 1}.png`, file };
    });
    writeFileSync(path, JSON.stringify(state));

    const requests: any[] = [];
    const replies: string[] = [];
    const adapter: ChannelAdapter = {
      channel: "line",
      run: async () => undefined,
      send: async (_target, reply) => void replies.push(reply.text),
    };
    const gateway = new ChatGateway({ adapters: [adapter] });
    gateway.use(
      createMimiPetChat({
        desktop: {
          petChat: async (input) => {
            requests.push(input);
            return { text: "ok", petSessionId: "pet-1" };
          },
        },
      }),
    );
    const second = new DeliveryQueue(
      config(path),
      (_adapterId, restored) => gateway.dispatch(adapter, restored),
      () => undefined,
    );
    await second.start();
    await waitUntil(() => persistedPending(path) === 0);
    expect(requests).toHaveLength(1);
    expect(requests[0].attachments.map(({ id }: { id: string }) => id)).toEqual([
      "att-1",
      "att-2",
      "att-3",
      "att-4",
    ]);
    expect(requests[0].message).toContain("第 5 个：图片「5.png」");
    expect(replies.join("\n")).toContain("第 6 个：图片「6.png」");
    await waitUntil(() => readdirSync(`${path}.attachments`).length === 0);
    await second.stop();
  });

  test("a transient download failure is retried before the message is admitted", async () => {
    const path = inboxPath();
    const message = withAttachment("m-flaky", [6]);
    const load = message.attachments![0]!.load;
    let loads = 0;
    message.attachments![0]!.load = async () => {
      if (++loads === 1) throw new Error("temporary");
      return load();
    };
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    await queue.enqueue("line:0", message);
    const [pending] = JSON.parse(readFileSync(path, "utf8")).pending;
    expect(pending.spooled).toHaveLength(1);
    expect(pending.message.missingAttachments).toBeUndefined();
    await queue.stop();
  });

  test("a file over the platform limit is reported as too large and not fetched again", async () => {
    const path = inboxPath();
    const message = withAttachment("m-huge", [1]);
    let requests = 0;
    message.attachments = [
      {
        id: "huge",
        kind: "video",
        name: "movie.mp4",
        load: () => readBoundedWechatResponse((requests++, new Response("too many bytes")), 4),
      },
    ];
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    await queue.enqueue("line:0", message);
    expect(JSON.parse(readFileSync(path, "utf8")).pending[0].message.missingAttachments).toEqual([
      { kind: "video", name: "movie.mp4", position: 1, reason: "too-large" },
    ]);
    expect(requests).toBe(1);
    await queue.stop();
  });

  test("a download retried after its deadline never starts", async () => {
    // Its rejection would have no handler left and end the gateway process.
    const deadline = new Error("deadline");
    let loads = 0;
    const load = async () => {
      loads++;
      throw new Error("late");
    };
    await expect(
      loadChatAttachment({ id: "late", kind: "file", load }, AbortSignal.abort(deadline)),
    ).rejects.toBe(deadline);
    expect(loads).toBe(0);
  });

  test("a failed download is not acknowledged when its text cannot be saved", async () => {
    const path = inboxPath();
    const failing = withAttachment("m-unsaved", [1]);
    failing.attachments![0]!.load = async () => {
      throw new Error("offline");
    };
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    mkdirSync(path, { recursive: true });
    await expect(queue.enqueue("line:0", failing)).rejects.toThrow();
    expect(queue.status().pending).toBe(0);
    rmSync(path, { recursive: true });
    expect(await queue.enqueue("line:0", failing)).toBe("queued");
    expect(persistedPending(path)).toBe(1);
    await queue.stop();
  });

  test("refuses a message whose small attachment cannot be written to the spool", async () => {
    const path = inboxPath();
    const spoolDir = `${path}.attachments`;
    const delivered: string[] = [];
    const queue = new DeliveryQueue(
      config(path),
      async (_adapter, message) => void delivered.push(message.text),
      () => undefined,
    );
    await queue.start();
    // The spool location is temporarily unusable (here: blocked by a file).
    mkdirSync(dirname(spoolDir), { recursive: true });
    writeFileSync(spoolDir, "blocked");
    await expect(queue.enqueue("line:0", withAttachment("m-io", [7]))).rejects.toThrow();
    expect(queue.status().pending).toBe(0);

    // Refusing must not wedge the conversation: once the spool recovers the
    // platform's retry is accepted durably.
    rmSync(spoolDir);
    expect(await queue.enqueue("line:0", withAttachment("m-io", [7]))).toBe("queued");
    await waitUntil(() => delivered.length === 1);
    queue.stop();
  });

  test("orphaned spool files are reclaimed on startup", async () => {
    // discardSpool covers the normal path, but bytes can still be orphaned: a
    // crash between writing them and persisting the record.
    // Nothing else ever looks in that directory, so without a sweep it only grows.
    const path = inboxPath();
    const spoolDir = `${path}.attachments`;

    const first = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await first.start();
    await first.enqueue("line:0", withAttachment("m-keep", [1, 2, 3]));
    first.stop();

    // Simulate leftovers from a crashed run.
    writeFileSync(join(spoolDir, "00000000-0000-4000-8000-000000000001.0"), "stale");
    writeFileSync(join(spoolDir, "00000000-0000-4000-8000-000000000002.0"), "stale");
    expect(readdirSync(spoolDir)).toHaveLength(3);

    const second = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await second.start();

    // Only the file the surviving record points at remains.
    const remaining = readdirSync(spoolDir);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).not.toContain("00000000");
    second.stop();
  });

  test("a saved message this version cannot read stays in the inbox with its attachment", async () => {
    const path = inboxPath();
    const saved = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await saved.start();
    await saved.enqueue("line:0", withAttachment("m-newer", [1, 2, 3]));
    await saved.enqueue("line:0", withAttachment("m-dead", [4]));
    await saved.stop();
    const state = JSON.parse(readFileSync(path, "utf8"));
    const [newer, dead] = state.pending;
    newer.adapterId = { channel: "line", account: 0 };
    dead.reason = "added-later";
    writeFileSync(path, JSON.stringify({ ...state, pending: [newer], deadLetters: [dead] }));

    const saves = () => JSON.parse(readFileSync(path, "utf8"));
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      for (const id of ["m-1", "m-2"]) {
        const delivered: string[] = [];
        const queue = new DeliveryQueue(
          { ...config(path), maxPending: 1 },
          async (_adapterId, message) => void delivered.push(message.messageId!),
          () => undefined,
        );
        await queue.start();
        expect(queue.status()).toMatchObject({ pending: 0, deadLetters: 0 });
        await queue.enqueue("line:0", withAttachment(id, [9]));
        await waitUntil(() => !saves().pending.some((row: any) => row.message?.messageId === id));
        await queue.stop();
        expect(delivered).toEqual([id]);
        expect(saves()).toMatchObject({ pending: [newer], deadLetters: [dead] });
      }
      expect(errors.mock.calls.join()).toContain("2 saved messages cannot be read");
    } finally {
      errors.mockRestore();
    }
    expect(readdirSync(`${path}.attachments`).sort()).toEqual(
      [newer, dead].map((row) => row.spooled[0].file).sort(),
    );
  });

  test("never follows persisted spool traversal or deletes unrelated files", async () => {
    const path = inboxPath();
    const root = dirname(path);
    mkdirSync(root, { recursive: true });
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "keep");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        pending: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            adapterId: "line:0",
            message: { channel: "line", target: "owner", senderId: "sender", text: "bad" },
            attempts: 0,
            nextAttemptAt: 0,
            spooled: [{ id: "a", kind: "file", size: 4, file: "../../outside.txt" }],
          },
        ],
        completed: {},
      }),
    );
    const delivered: string[] = [];
    const queue = new DeliveryQueue(
      config(path),
      async (_adapter, message) => void delivered.push(message.text),
      () => undefined,
    );
    await queue.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(delivered).toEqual([]);
    expect(readFileSync(outside, "utf8")).toBe("keep");
    queue.stop();
  });

  test("rejects a linked spool directory without touching its contents", async () => {
    const path = inboxPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, pending: [], completed: {} }));
    const outside = `${path}.outside`;
    mkdirSync(outside);
    writeFileSync(join(outside, "00000000-0000-4000-8000-000000000001.0"), "keep");
    symlinkSync(outside, `${path}.attachments`);
    const queue = new DeliveryQueue(
      config(path),
      async () => undefined,
      () => undefined,
    );
    await expect(queue.start()).rejects.toThrow(/real directory/);
    expect(readFileSync(join(outside, "00000000-0000-4000-8000-000000000001.0"), "utf8")).toBe(
      "keep",
    );
    queue.stop();
  });

  test("text-only messages are unaffected", async () => {
    const path = inboxPath();
    const queue = new DeliveryQueue(
      { ...config(path), maxConcurrent: 0 },
      async () => undefined,
      () => undefined,
    );
    await queue.start();
    await queue.enqueue("line:0", incoming("m-text", "plain"));
    expect(JSON.parse(readFileSync(path, "utf-8")).pending).toHaveLength(1);
    queue.stop();
  });
});
