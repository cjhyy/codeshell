import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotDeliveredError } from "./channel.js";
import type { DesktopGatewayConfig } from "./config.js";
import {
  DesktopControlClient,
  DesktopControlOperationError,
  DesktopControlUnavailableError,
  parseDescriptor,
} from "./desktop-control-client.js";
import { DESKTOP_CONTROL_PROTOCOL_VERSION } from "./protocol.js";

const descriptor = JSON.stringify({
  version: DESKTOP_CONTROL_PROTOCOL_VERSION,
  pid: 123,
  baseUrl: "http://127.0.0.1:3456",
  token: "a".repeat(64),
  startedAt: 100,
});

/** Desktop's event endpoints for a fake fetch: results are recorded, polls go to `poll`. */
function eventEndpoints(
  poll: (url: string) => Response | Promise<Response>,
  reported: unknown[] = [],
): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/events/result") {
      reported.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }
    if (path === "/v1/events/live") return Response.json({ live: true });
    return poll(String(url));
  }) as typeof fetch;
}

describe("DesktopControlClient", () => {
  test.each([null, {}, { pending: true, requestId: "bad/path" }])(
    "an incomplete chat response remains retryable: %j",
    async (body) => {
      const client = new DesktopControlClient(baseConfig(), {
        readDescriptor: async () => descriptor,
        fetch: async (url) => Response.json(String(url).endsWith("/v1/status") ? {} : body),
      });
      await expect(client.petChat({ message: "test" })).rejects.toBeInstanceOf(
        DesktopControlUnavailableError,
      );
    },
  );

  test("starts once and polls across pending replies without resubmitting attachments", async () => {
    const calls: { path: string; body?: unknown }[] = [];
    const requestId = "a".repeat(36);
    let polls = 0;
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        calls.push({ path, body: init?.body });
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${"a".repeat(64)}`);
        if (path === "/v1/status") return Response.json({});
        if (path === "/v1/pet/chat/start")
          return Response.json({ requestId, pending: true }, { status: 202 });
        expect(path).toBe(`/v1/pet/chat/result/${requestId}`);
        return Response.json(
          ++polls < 3 ? { requestId, pending: true } : { text: "done", petSessionId: "mimi" },
        );
      },
    });
    expect(
      await client.petChat({
        message: "inspect",
        attachments: [{ id: "a", kind: "image", size: 2, dataBase64: "aGk=" }],
      }),
    ).toEqual({ text: "done", petSessionId: "mimi" });
    expect(polls).toBe(3);
    expect(calls.filter((call) => call.body !== undefined)).toHaveLength(1);
  });

  test.each([502, 503, 504])("HTTP %s leaves a message retryable", async (status) => {
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: async () => Response.json({ message: "temporary" }, { status }),
    });
    await expect(client.status()).rejects.toBeInstanceOf(DesktopControlUnavailableError);
  });

  test("caller cancellation remains attached while reading a response body", async () => {
    const caller = new AbortController();
    let reading!: () => void;
    const bodyStarted = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: async (_url, init) =>
        ({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              reading();
              init!.signal!.addEventListener("abort", () => reject(new Error("body aborted")), {
                once: true,
              });
            }),
        }) as Response,
    });
    const page = client.events(0, 25_000, caller.signal);
    await bodyStarted;
    caller.abort();
    await expect(page).rejects.toBeInstanceOf(DesktopControlUnavailableError);
  });

  test("rejects a descriptor that could redirect bearer auth away from loopback", () => {
    expect(() =>
      parseDescriptor(
        JSON.stringify({
          version: DESKTOP_CONTROL_PROTOCOL_VERSION,
          pid: 1,
          baseUrl: "https://attacker.example",
          token: "a".repeat(64),
          startedAt: 1,
        }),
      ),
    ).toThrow(DesktopControlUnavailableError);
  });

  test("rejects symbolic-link descriptor and checkpoint trust files", async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(join(tmpdir(), "codeshell-desktop-control-symlink-"));
    const realDescriptor = join(root, "real-descriptor.json");
    const linkedDescriptor = join(root, "descriptor.json");
    const realCheckpoint = join(root, "real-checkpoint.json");
    const linkedCheckpoint = join(root, "checkpoint.json");
    writeFileSync(realDescriptor, descriptor, { mode: 0o600 });
    writeFileSync(
      realCheckpoint,
      JSON.stringify({ version: 1, streamId: "a".repeat(32), cursor: 0 }),
      { mode: 0o600 },
    );
    symlinkSync(realDescriptor, linkedDescriptor);
    symlinkSync(realCheckpoint, linkedCheckpoint);
    try {
      const client = new DesktopControlClient({
        ...baseConfig(),
        descriptorPath: linkedDescriptor,
        autoLaunch: false,
      });
      await expect(client.status()).rejects.toThrow("not a regular file");

      const checkpointClient = new DesktopControlClient(baseConfig(), {
        readDescriptor: async () => descriptor,
      });
      await expect(
        checkpointClient.watchEvents(new AbortController().signal, async () => undefined, {
          checkpointPath: linkedCheckpoint,
        }),
      ).rejects.toThrow("not a regular file");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("auto-launches desktop and waits for control readiness before opening", async () => {
    let ready = false;
    let launches = 0;
    const methods: string[] = [];
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => {
        if (!ready) throw new Error("ENOENT");
        return descriptor;
      },
      spawn: () => {
        launches++;
        return Object.assign(new EventEmitter(), { unref: () => undefined }) as ChildProcess;
      },
      sleep: async () => {
        ready = true;
      },
      fetch: async (_url, init) => {
        methods.push(init?.method ?? "GET");
        if (init?.method === "POST") {
          return Response.json({
            url: "https://demo.trycloudflare.com",
            pairingUrl: "https://demo.trycloudflare.com/mobile?pairing=x",
            expiresAt: 123,
            mode: "tunnel",
          });
        }
        return Response.json({
          running: false,
          tunnelRunning: false,
          tunnelConnected: false,
          passcodeSet: true,
          onlineDeviceCount: 0,
        });
      },
    });

    const opened = await client.open();
    expect(launches).toBe(1);
    expect(methods).toEqual(["GET", "POST"]);
    expect(opened.mode).toBe("tunnel");
  });

  test("surfaces a desktop operation error separately from offline state", async () => {
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: async () => Response.json({ message: "请先设置访问口令" }, { status: 500 }),
    });
    expect(client.open()).rejects.toBeInstanceOf(DesktopControlOperationError);
  });

  test("posts Mimi Pet turns and attachment bytes through authenticated loopback JSON", async () => {
    let observed: { url: string; init?: RequestInit } | undefined;
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: async (url, init) => {
        observed = { url: String(url), init };
        if (String(url).endsWith("/v1/status")) {
          return Response.json({
            running: false,
            tunnelRunning: false,
            tunnelConnected: false,
            passcodeSet: true,
            onlineDeviceCount: 0,
          });
        }
        return Response.json({
          text: "pet reply",
          petSessionId: "pet-1",
          attachments: [
            {
              kind: "image",
              name: "pairing-qr.png",
              mimeType: "image/png",
              size: 4,
              path: "/host/pairing-qr.png",
            },
          ],
        });
      },
    });
    const result = await client.petChat({
      message: "inspect",
      attachments: [{ id: "a", kind: "file", name: "a.txt", size: 2, dataBase64: "aGk=" }],
    });
    expect(result.text).toBe("pet reply");
    expect(result.attachments?.[0]).toMatchObject({
      name: "pairing-qr.png",
      path: "/host/pairing-qr.png",
    });
    expect(observed?.url).toEndWith("/v1/pet/chat/start");
    expect(JSON.parse(String(observed?.init?.body))).toMatchObject({
      message: "inspect",
      attachments: [{ name: "a.txt", dataBase64: "aGk=" }],
    });
  });

  test("waits for a repaired event checkpoint before polling the saved cursor", async () => {
    const root = mkdtempSync(join(tmpdir(), "event-checkpoint-repair-"));
    const checkpointPath = join(root, "events.json");
    const abort = new AbortController();
    const errors: string[] = [];
    const polls: number[] = [];
    const delays: number[] = [];
    const streamId = "a".repeat(32);
    writeFileSync(checkpointPath, "{", { mode: 0o600 });
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      sleep: async (delay) => {
        delays.push(delay);
        if (delays.length === 1) rmSync(checkpointPath);
        else if (delays.length === 2) {
          writeFileSync(checkpointPath, JSON.stringify({ version: 1, streamId, cursor: 7 }), {
            mode: 0o600,
          });
        } else abort.abort();
      },
      fetch: eventEndpoints((url) => {
        polls.push(Number(new URL(url).searchParams.get("after")));
        if (polls.length > 1) abort.abort();
        return Response.json({ streamId, cursor: 7, events: [] });
      }),
    });
    let recovered = 0;
    try {
      await client.watchEvents(abort.signal, async () => undefined, {
        checkpointPath,
        retryCheckpointRead: true,
        onError: (error) => errors.push(String(error)),
        onRecovered: () => {
          recovered++;
          abort.abort();
        },
      });
      expect(errors).toHaveLength(2);
      expect(errors[0]).toContain("events.json");
      expect(delays).toEqual([1000, 2000]);
      expect(polls).toEqual([7]);
      expect(recovered).toBe(1);
    } finally {
      abort.abort();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reports a failed event and moves on; only a delivered page is checkpointed", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-event-checkpoint-"));
    const checkpointPath = join(root, "nested", "events.json");
    const abort = new AbortController();
    const handled: number[] = [];
    const reported: unknown[] = [];
    const after: number[] = [];
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      sleep: async () => undefined,
      fetch: eventEndpoints((url) => {
        after.push(Number(new URL(url).searchParams.get("after")));
        return Response.json({
          streamId: "a".repeat(32),
          cursor: 2,
          events: [
            {
              id: 1,
              createdAt: 1,
              deliveryKey: "d".repeat(64),
              type: "pet.task.completed",
              text: "one",
              target: { channel: "wechat", target: "owner" },
            },
            { id: 2, createdAt: 1, type: "tunnel.connected", text: "two" },
          ],
        });
      }, reported),
    });
    try {
      await client.watchEvents(
        abort.signal,
        async (event) => {
          handled.push(event.id);
          if (event.id === 1)
            throw Object.assign(new Error("temporary adapter error"), {
              attempted: true,
              idempotent: true,
            });
          abort.abort();
        },
        { checkpointPath, retryBaseMs: 1, retryMaxMs: 1 },
      );
      // The failing event did not hold up the one behind it.
      expect(handled).toEqual([1, 2]);
      expect(after).toEqual([0]);
      expect(reported).toEqual([
        {
          streamId: "a".repeat(32),
          eventId: 1,
          deliveryKey: "d".repeat(64),
          outcome: "failed",
          attempted: true,
          idempotent: true,
          error: "temporary adapter error",
        },
        { streamId: "a".repeat(32), eventId: 2, outcome: "delivered" },
      ]);
      expect(JSON.parse(readFileSync(checkpointPath, "utf-8"))).toEqual({
        version: 1,
        streamId: "a".repeat(32),
        cursor: 2,
      });
      if (process.platform !== "win32") expect(statSync(checkpointPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a refused event reports why it was refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-event-reason-"));
    const abort = new AbortController();
    const reported: unknown[] = [];
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      sleep: async () => undefined,
      fetch: eventEndpoints(
        () =>
          Response.json({
            streamId: "a".repeat(32),
            cursor: 1,
            events: [
              {
                id: 1,
                createdAt: 1,
                deliveryKey: "d".repeat(64),
                type: "pet.task.completed",
                text: "one",
                target: { channel: "wechat", target: "owner" },
              },
              { id: 2, createdAt: 1, type: "tunnel.connected", text: "two" },
            ],
          }),
        reported,
      ),
    });
    try {
      await client.watchEvents(
        abort.signal,
        async (event) => {
          if (event.id === 2) return abort.abort();
          // As the relay throws it: every failed send, each with its own error.
          throw Object.assign(
            new AggregateError(
              [new NotDeliveredError("prepare failed", { reason: "stale_context" })],
              "notification failed",
            ),
            { attempted: false, idempotent: true },
          );
        },
        { checkpointPath: join(root, "events.json"), retryBaseMs: 1, retryMaxMs: 1 },
      );
      expect(reported[0]).toEqual(
        expect.objectContaining({
          eventId: 1,
          outcome: "failed",
          attempted: false,
          reason: "stale_context",
        }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unreachable Desktop retries the page instead of reporting", async () => {
    const abort = new AbortController();
    let polls = 0;
    const reported: unknown[] = [];
    let handled = 0;
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      sleep: async () => undefined,
      fetch: eventEndpoints(() => {
        polls++;
        return Response.json({
          streamId: "a".repeat(32),
          cursor: 1,
          events: [{ id: 1, createdAt: 1, type: "tunnel.connected", text: "ready" }],
        });
      }, reported),
    });
    await client.watchEvents(
      abort.signal,
      async () => {
        handled++;
        if (handled === 1) throw new DesktopControlUnavailableError("桌面端未在线");
        abort.abort();
      },
      { retryBaseMs: 1, retryMaxMs: 1 },
    );
    expect({ polls, handled }).toEqual({ polls: 2, handled: 2 });
    expect(reported).toEqual([{ streamId: "a".repeat(32), eventId: 1, outcome: "delivered" }]);
  });

  test("a result Desktop did not record re-reads the page instead of moving on", async () => {
    const abort = new AbortController();
    let polls = 0;
    let reports = 0;
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      sleep: async () => undefined,
      fetch: (async (url: string | URL | Request) => {
        const path = new URL(String(url)).pathname;
        if (path === "/v1/events/result") return Response.json({ recorded: ++reports > 1 });
        polls++;
        return Response.json({
          streamId: "a".repeat(32),
          cursor: 1,
          events: [{ id: 1, createdAt: 1, type: "tunnel.connected", text: "ready" }],
        });
      }) as typeof fetch,
    });
    let handled = 0;
    await client.watchEvents(
      abort.signal,
      async () => {
        if (++handled === 2) abort.abort();
      },
      { retryBaseMs: 1, retryMaxMs: 1 },
    );
    expect({ polls, reports, handled }).toEqual({ polls: 2, reports: 2, handled: 2 });
  });

  test("hands the handler a freshness check for the event it is sending", async () => {
    const abort = new AbortController();
    const asked: unknown[] = [];
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (path === "/v1/events/live") {
          asked.push(JSON.parse(String(init?.body)));
          return Response.json({ live: false });
        }
        if (path === "/v1/events/result") return Response.json({ ok: true });
        return Response.json({
          streamId: "a".repeat(32),
          cursor: 7,
          events: [{ id: 7, createdAt: 1, type: "tunnel.connected", text: "ready" }],
        });
      }) as typeof fetch,
    });
    let live: boolean | undefined;
    await client.watchEvents(abort.signal, async (_event, context) => {
      live = await context.isLive?.();
      abort.abort();
      return { outcome: "revoked" };
    });
    expect(live).toBe(false);
    expect(asked).toEqual([{ streamId: "a".repeat(32), eventId: 7 }]);
  });

  test("does not acknowledge an event when its durable checkpoint write fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-event-checkpoint-failure-"));
    const checkpointDir = join(root, "checkpoint");
    const checkpointPath = join(checkpointDir, "events.json");
    const streamId = "a".repeat(32);
    mkdirSync(checkpointDir);
    writeFileSync(checkpointPath, JSON.stringify({ version: 1, streamId, cursor: 0 }), {
      mode: 0o600,
    });
    if (process.platform !== "win32") chmodSync(checkpointPath, 0o600);
    const abort = new AbortController();
    const after: number[] = [];
    let requests = 0;
    let handled = 0;
    let errors = 0;
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: eventEndpoints(async (url) => {
        const cursor = Number(new URL(String(url)).searchParams.get("after"));
        after.push(cursor);
        requests++;
        if (requests === 1) {
          // Break the checkpoint parent after startup load but before the
          // handler's post-delivery atomic write.
          rmSync(checkpointDir, { recursive: true, force: true });
          writeFileSync(checkpointDir, "temporarily not a directory");
        }
        return Response.json({
          streamId,
          cursor: 1,
          events: [{ id: 1, createdAt: 1, type: "automation.completed", text: "ready" }],
        });
      }),
      sleep: async () => {
        rmSync(checkpointDir, { force: true });
        mkdirSync(checkpointDir);
      },
    });
    try {
      await client.watchEvents(
        abort.signal,
        async () => {
          handled++;
          if (handled === 2) abort.abort();
        },
        { checkpointPath, retryBaseMs: 1, retryMaxMs: 1, onError: () => errors++ },
      );
      expect(after).toEqual([0, 0]);
      expect({ handled, errors }).toEqual({ handled: 2, errors: 1 });
      expect(JSON.parse(readFileSync(checkpointPath, "utf-8"))).toEqual({
        version: 1,
        streamId,
        cursor: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resets a persisted cursor when the Desktop event stream changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-event-stream-"));
    const checkpointPath = join(root, "events.json");
    writeFileSync(
      checkpointPath,
      JSON.stringify({ version: 1, streamId: "a".repeat(32), cursor: 99 }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") chmodSync(checkpointPath, 0o600);
    const abort = new AbortController();
    const after: number[] = [];
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: eventEndpoints((url) => {
        const cursor = Number(new URL(url).searchParams.get("after"));
        after.push(cursor);
        if (cursor === 99) {
          return Response.json({ streamId: "b".repeat(32), cursor: 99, events: [] });
        }
        return Response.json({
          streamId: "b".repeat(32),
          cursor: 1,
          events: [{ id: 1, createdAt: 1, type: "tunnel.connected", text: "new" }],
        });
      }),
    });
    try {
      await client.watchEvents(abort.signal, async () => abort.abort(), { checkpointPath });
      expect(after).toEqual([99, 0]);
      expect(JSON.parse(readFileSync(checkpointPath, "utf-8"))).toMatchObject({
        streamId: "b".repeat(32),
        cursor: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("resets a persisted cursor when the same Desktop outbox recovered behind it", async () => {
    const root = mkdtempSync(join(tmpdir(), "codeshell-event-stream-rollback-"));
    const checkpointPath = join(root, "events.json");
    const streamId = "a".repeat(32);
    writeFileSync(checkpointPath, JSON.stringify({ version: 1, streamId, cursor: 99 }), {
      mode: 0o600,
    });
    if (process.platform !== "win32") chmodSync(checkpointPath, 0o600);
    const abort = new AbortController();
    const after: number[] = [];
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: eventEndpoints((url) => {
        const cursor = Number(new URL(url).searchParams.get("after"));
        after.push(cursor);
        if (cursor === 99) {
          return Response.json({
            streamId,
            cursor: 99,
            resetCursor: true,
            events: [],
          });
        }
        return Response.json({
          streamId,
          cursor: 1,
          events: [{ id: 1, createdAt: 1, type: "tunnel.connected", text: "recovered" }],
        });
      }),
    });
    try {
      await client.watchEvents(abort.signal, async () => abort.abort(), { checkpointPath });
      expect(after).toEqual([99, 0]);
      expect(JSON.parse(readFileSync(checkpointPath, "utf-8"))).toMatchObject({
        streamId,
        cursor: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("aborts an in-flight Desktop event long poll when the watcher stops", async () => {
    const abort = new AbortController();
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let requestAborted = false;
    const client = new DesktopControlClient(baseConfig(), {
      readDescriptor: async () => descriptor,
      fetch: async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          started();
          const signal = init?.signal;
          const rejectAbort = (): void => {
            requestAborted = true;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal?.aborted) rejectAbort();
          else signal?.addEventListener("abort", rejectAbort, { once: true });
        }),
    });

    const watcher = client.watchEvents(abort.signal, async () => undefined);
    await requestStarted;
    abort.abort();
    await watcher;

    expect(requestAborted).toBe(true);
  });
});

function baseConfig(): DesktopGatewayConfig {
  return {
    descriptorPath: "/tmp/desktop-control.json",
    autoLaunch: true,
    command: "code-shell",
    args: [],
    startupTimeoutMs: 1_000,
  };
}
