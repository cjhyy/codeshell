import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { MobileTurnQueueState } from "@cjhyy/code-shell-core";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { useRemoteSocket, type ResyncReason } from "./useRemoteSocket";
import { invokeRoomQueueControl } from "./roomQueueControl";
import { accountRelayRecoveryPage } from "../lib/accountRelayBootstrap";
import {
  AccountRelaySessionExpired,
  loadAccountRelayCredential,
  remoteDeviceCredential,
} from "../lib/accountRelaySession.js";
import {
  browserRemotePlatform,
  configureRemotePlatform,
  type AccountRelayRecovery,
} from "../lib/platform.js";

class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event?: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  message(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

let visibilityState = "visible";
let restoreBrowserGlobals: (() => void) | undefined;

function defineTestProperty(
  target: object,
  key: PropertyKey,
  descriptor: PropertyDescriptor,
): () => void {
  const previous = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, ...descriptor });
  return () => {
    if (previous) Object.defineProperty(target, key, previous);
    else Reflect.deleteProperty(target, key);
  };
}

function setupBrowser(): void {
  ensureMiniDom();
  restoreBrowserGlobals?.();
  FakeWebSocket.instances = [];
  const storage = new MemoryStorage();
  storage.setItem("cs.deviceId", "device-1");
  storage.setItem("cs.deviceSecret", "secret-1");
  storage.setItem("cs.deviceName", "Phone");

  const restores = [
    defineTestProperty(globalThis, "fetch", {
      value: async () => Response.json({ active: false }),
      writable: true,
    }),
    defineTestProperty(globalThis, "localStorage", { value: storage, writable: true }),
    defineTestProperty(globalThis, "WebSocket", { value: FakeWebSocket, writable: true }),
    defineTestProperty(window, "location", {
      value: { origin: "http://127.0.0.1:3000", search: "", pathname: "/mobile" },
      writable: true,
    }),
    defineTestProperty(window, "history", { value: { replaceState() {} }, writable: true }),
    defineTestProperty(document, "visibilityState", { get: () => visibilityState }),
  ];
  restoreBrowserGlobals = () => {
    for (const restore of restores.reverse()) restore();
  };
}

afterEach(() => {
  restoreBrowserGlobals?.();
  restoreBrowserGlobals = undefined;
  FakeWebSocket.instances = [];
  visibilityState = "visible";
});

describe("useRemoteSocket resync", () => {
  test("a gateway uses the connector's identity and stops on explicit access removal", async () => {
    setupBrowser();
    let bootstrap = 0;
    configureRemotePlatform({
      ...browserRemotePlatform,
      gateway: true,
      accountRelay: () => true,
      requireAccountRelay: true,
      fetch: async () => {
        bootstrap++;
        throw Error("Unexpected old relay request");
      },
      openWebSocket: (url) => new FakeWebSocket(url) as unknown as WebSocket,
    });
    const hook = await renderHook(() => useRemoteSocket({}));
    try {
      const ws = FakeWebSocket.instances[0]!;
      await act(async () => {
        ws.open();
        await flushMicrotasks();
      });
      expect(ws.sent).toEqual([]);
      await act(async () => {
        ws.message({ type: "auth.ok", device: { id: "gateway", name: "Phone" } });
        await flushMicrotasks();
      });
      expect(hook.result.current.status).toBe("online");
      await act(async () => {
        ws.onclose?.({ code: 4407, reason: "access_removed" });
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(hook.result.current.gatewayReason).toBe("access_removed");
      expect(hook.result.current.accountAccessRequired).toBe(true);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(bootstrap).toBe(0);
      expect(localStorage.getItem("cs.deviceSecret")).toBe("secret-1");
    } finally {
      await hook.unmount();
      configureRemotePlatform(browserRemotePlatform);
    }
  });

  test.each([60_000, 600_400, 630_000])(
    "account bootstrap tolerates bounded clock skew at %d ms while preserving its local lifetime cap",
    async (remaining) => {
      setupBrowser();
      const now = 1_800_000_000_000;
      const restoreNow = defineTestProperty(Date, "now", { value: () => now });
      globalThis.fetch = (async (url: string) => {
        expect(url).toBe("/api/v1/relay/session");
        return Response.json({
          active: true,
          deviceId: "account-browser",
          secretHash: "a".repeat(43),
          expiresAt: now + remaining,
        });
      }) as typeof fetch;
      try {
        const credential = await loadAccountRelayCredential(new AbortController().signal);
        expect(credential?.expiresAt).toBe(now + Math.min(remaining, 600_000));
        expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
      } finally {
        restoreNow();
      }
    },
  );

  test.each([-1, 630_001])(
    "account bootstrap rejects expired or out-of-range grants at %d ms",
    async (remaining) => {
      setupBrowser();
      const now = 1_800_000_000_000;
      const restoreNow = defineTestProperty(Date, "now", { value: () => now });
      globalThis.fetch = (async () =>
        Response.json({
          active: true,
          deviceId: "account-browser",
          secretHash: "a".repeat(43),
          expiresAt: now + remaining,
        })) as typeof fetch;
      try {
        await expect(
          loadAccountRelayCredential(new AbortController().signal),
        ).rejects.toBeInstanceOf(AccountRelaySessionExpired);
      } finally {
        restoreNow();
      }
    },
  );

  test("an account browser uses an in-memory grant without replacing its legacy pairing", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    const calls: string[] = [];
    const credential = { deviceId: "account-browser", secretHash: "a".repeat(43) };
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      if (url === "/__relay/session/resume")
        return Response.json({ error: "invalid_relay_authorization" }, { status: 401 });
      if (url.endsWith("/logout")) return Response.json({ ok: true });
      return Response.json({
        active: true,
        ...credential,
        expiresAt: Date.now() + 60_000,
        accountEntryUrl: "https://account.test/app",
      });
    }) as typeof fetch;
    window.location.search = "?pairing=old-token";
    const hook = await renderHook(() => useRemoteSocket({}));
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      await flushMicrotasks();
    });
    expect(ws.sent.map((line) => JSON.parse(line))).toEqual([
      { type: "auth.device", sessionRooms: 1, ...credential },
    ]);
    expect(remoteDeviceCredential()).toEqual(credential);
    expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
    expect(localStorage.getItem("cs.deviceSecret")).toBe("secret-1");
    await act(async () => {
      ws.message({ type: "auth.ok", device: { id: credential.deviceId, name: "Account" } });
      ws.onclose?.({ code: 4407 });
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    expect(hook.result.current.accountAccessRequired).toBe(true);
    expect(hook.result.current.accountEntryUrl).toBe("https://account.test/app");
    await act(async () => {
      hook.result.current.logout();
      await flushMicrotasks();
    });
    expect(calls).toEqual([
      "/api/v1/relay/session",
      "/__relay/session/resume",
      "/api/v1/relay/session/logout",
      "/__relay/logout",
    ]);
    expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
    await hook.unmount();
  });

  test.each([200, 401])(
    "a missing or expired account cookie requests Passkey again without durable-pairing fallback (%s)",
    async (status) => {
      setupBrowser();
      window.location.origin = "https://computer.fixture.test";
      globalThis.fetch = (async (url: string) =>
        url === "/__relay/session/resume"
          ? Response.json({ error: "invalid_relay_authorization" }, { status: 401 })
          : Response.json(
              { active: false, accountRelay: true, accountEntryUrl: "https://account.test/app" },
              { status },
            )) as typeof fetch;
      const hook = await renderHook(() => useRemoteSocket({}));
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(hook.result.current.accessRequired).toBe(true);
      expect(hook.result.current.accountAccessRequired).toBe(true);
      expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
      await hook.unmount();
    },
  );

  test("an expired outer relay grant requires account authorization before constructing a socket", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    window.location.search = "?pairing=old-token";
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      expect(["/api/v1/relay/session", "/__relay/session/resume"]).toContain(url);
      calls.push(url);
      return Response.json({ error: "invalid_relay_authorization" }, { status: 401 });
    }) as typeof fetch;
    const hook = await renderHook(() => useRemoteSocket({}));
    try {
      expect(hook.result.current.status).toBe("offline");
      expect(hook.result.current.accessRequired).toBe(true);
      expect(hook.result.current.accountAccessRequired).toBe(true);
      // A cold page has no validated account destination; its existing navigation
      // fallback must ask the gateway, rather than inventing a URL from this error.
      expect(hook.result.current.accountEntryUrl).toBeUndefined();
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(hook.result.current.send({ type: "chat.send", text: "keep this draft" })).toBe(false);
      expect(
        hook.result.current.send({
          type: "approval.respond",
          approvalId: "pending",
          decision: "approve",
        }),
      ).toBe(false);
      await act(async () => {
        for (const name of ["online", "focus", "pageshow"]) window.dispatchEvent(new Event(name));
        document.dispatchEvent(new Event("visibilitychange"));
        await flushMicrotasks();
      });
      expect(calls).toEqual(["/api/v1/relay/session", "/__relay/session/resume"]);
      expect(FakeWebSocket.instances).toHaveLength(0);
      expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
      expect(localStorage.getItem("cs.deviceSecret")).toBe("secret-1");
    } finally {
      await hook.unmount();
    }
  });

  test.each([
    { name: "older Host without a bootstrap endpoint", status: 404, error: undefined },
    { name: "unrelated unauthorized response", status: 401, error: "passcode_required" },
    {
      name: "matching error with a different status",
      status: 403,
      error: "invalid_relay_authorization",
    },
    { name: "matching error without rejection", status: 200, error: "invalid_relay_authorization" },
  ])("$name retains the existing legacy bootstrap behavior", async ({ status, error }) => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    globalThis.fetch = (async (url: string) => {
      expect(url).toBe("/api/v1/relay/session");
      return error === undefined
        ? new Response("not found", { status, headers: { "content-type": "text/plain" } })
        : Response.json({ error }, { status });
    }) as typeof fetch;
    const hook = await renderHook(() => useRemoteSocket({}));
    try {
      expect(hook.result.current.accessRequired).toBe(false);
      expect(hook.result.current.accountAccessRequired).toBe(false);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const ws = FakeWebSocket.instances[0]!;
      await act(async () => {
        ws.open();
        await flushMicrotasks();
      });
      expect(ws.sent.map((line) => JSON.parse(line))).toEqual([
        { type: "auth.device", sessionRooms: 1, deviceId: "device-1", secretHash: "secret-1" },
      ]);
    } finally {
      await hook.unmount();
    }
  });

  test("proactive renewal hands off to an authenticated replacement without going offline or replaying", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    const now = 1_800_000_000_000;
    const restoreNow = defineTestProperty(Date, "now", { value: () => now });
    const nativeSet = globalThis.setTimeout;
    let renew: (() => void) | undefined;
    const restoreTimer = defineTestProperty(globalThis, "setTimeout", {
      value: (run: () => void, ms: number, ...args: unknown[]) => {
        if (ms === 240_000) {
          renew = run;
          return -1234;
        }
        return nativeSet(run, ms, ...args);
      },
    });
    let finishResume!: (value: Response) => void;
    let exchanged = false;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, options?: RequestInit) => {
      calls.push(`${options?.method ?? "GET"} ${url}`);
      expect(options?.credentials).toBe("same-origin");
      expect(options?.redirect).toBe("error");
      if (url === "/__relay/session/resume") {
        expect(options?.body).toBe("{}");
        expect(options?.headers).toEqual({ "content-type": "application/json" });
        return new Promise<Response>((resolve) => {
          finishResume = resolve;
        });
      }
      expect(url).toBe("/api/v1/relay/session");
      if (options?.method === "POST") {
        expect(JSON.parse(String(options.body))).toEqual({ handoff: "h".repeat(43) });
        exchanged = true;
      }
      return Response.json({
        ...(options?.method === "POST" ? {} : { active: true }),
        deviceId: exchanged ? "renewed" : "initial",
        secretHash: "a".repeat(43),
        expiresAt: now + 300_000,
      });
    }) as typeof fetch;
    const resync: ResyncReason[] = [];
    const statuses: string[] = [];
    const receipts: Array<[string, number, string?]> = [];
    const raw: unknown[] = [];
    const target = { kind: "room", roomId: "a" } as const;
    const roomB = { kind: "room", roomId: "b" } as const;
    const queue = (epoch: string, revision: number): MobileTurnQueueState => ({
      target,
      epoch,
      revision,
      entries: [],
    });
    const one = queue("old", 8);
    const two = queue("new", 2);
    const publish = (state: MobileTurnQueueState) => ({ type: "queue.state", ...state });
    const hook = await renderHook(() => {
      const socket = useRemoteSocket({
        onResyncNeeded: (reason) => resync.push(reason),
        onServerEvent: (event, generation) => {
          receipts.push(
            event.type === "queue.state"
              ? [event.type, generation, event.epoch]
              : [event.type, generation],
          );
        },
        onRawLine: (line) => raw.push(line),
      });
      statuses.push(socket.status);
      return socket;
    });
    try {
      const old = FakeWebSocket.instances[0]!;
      await act(async () => {
        old.open();
        old.message(publish(queue("unauthenticated", 100)));
        old.message({ type: "auth.ok" });
        old.message(publish(one));
        await flushMicrotasks();
      });
      const generation = hook.result.current.connectionGeneration;
      expect(receipts).toEqual([
        ["auth.ok", generation],
        ["queue.state", generation, "old"],
      ]);
      const click = (state: MobileTurnQueueState, next: MobileTurnQueueState["target"] = target) =>
        invokeRoomQueueControl(state, { type: "queue.resume" }, () => {
          hook.result.current.send({ type: "queue.resume", target: next });
          hook.result.current.send({ type: "queue.resume", target: next });
        });
      const queued = (socket: FakeWebSocket) =>
        socket.sent
          .map((line) => JSON.parse(line))
          .filter((event) => event.type === "queue.resume");
      const lateOldFrame = old.onmessage!;
      expect(hook.result.current.send({ type: "chat.send", text: "one request" }, generation)).toBe(
        true,
      );
      statuses.length = 0;
      await act(async () => {
        renew!();
        for (const name of ["focus", "pageshow", "online"]) window.dispatchEvent(new Event(name));
        await flushMicrotasks();
      });
      expect(calls.filter((call) => call.includes("resume"))).toHaveLength(1);
      expect(hook.result.current.status).toBe("online");
      expect(old.readyState).toBe(FakeWebSocket.OPEN);
      await act(async () => {
        finishResume(Response.json({ handoff: "h".repeat(43), expiresAt: now + 300_000 }));
        await flushMicrotasks();
      });
      expect(FakeWebSocket.instances).toHaveLength(2);
      // The old socket keeps serving until its replacement authenticates.
      expect(old.readyState).toBe(FakeWebSocket.OPEN);
      expect(hook.result.current.status).toBe("online");
      const current = FakeWebSocket.instances[1]!;
      await act(async () => {
        current.open();
        // Replacement output before authentication is never surfaced.
        current.message({ type: "pong" });
        current.message(publish(queue("premature", 99)));
        current.message({ method: "agent/streamEvent", params: { premature: true } });
        await flushMicrotasks();
      });
      expect(hook.result.current.status).toBe("online");
      expect(old.readyState).toBe(FakeWebSocket.OPEN);
      expect(hook.result.current.send({ type: "ping" }, generation)).toBe(true);
      expect(old.sent.map((line) => JSON.parse(line).type)).toContain("ping");
      await act(async () => {
        current.message({ type: "auth.ok" });
        expect(click(one)).toBe(false);
        lateOldFrame({ data: JSON.stringify(publish(queue("late-old-socket", 99))) });
        current.message(publish(two));
        current.message(publish(queue("new", 1)));
        current.message({ type: "pong" });
        current.message({ method: "agent/streamEvent", params: { current: true } });
        await flushMicrotasks();
      });
      expect(old.readyState).toBe(FakeWebSocket.CLOSED);
      expect(hook.result.current.status).toBe("online");
      expect(hook.result.current.accessRequired).toBe(false);
      expect(hook.result.current.connectionGeneration).toBe(generation + 1);
      expect(
        hook.result.current.send({ type: "chat.send", text: "stale action" }, generation),
      ).toBe(false);
      expect(
        FakeWebSocket.instances
          .flatMap((socket) => socket.sent.map((line) => JSON.parse(line)))
          .filter((event) => event.type === "chat.send"),
      ).toEqual([{ type: "chat.send", text: "one request" }]);
      expect(current.sent.map((line) => JSON.parse(line).type)).toEqual(["auth.device"]);
      expect(receipts).toEqual([
        ["auth.ok", generation],
        ["queue.state", generation, "old"],
        ["auth.ok", generation + 1],
        ["queue.state", generation + 1, "new"],
        ["pong", generation + 1],
      ]);
      expect(raw).toEqual([{ method: "agent/streamEvent", params: { current: true } }]);
      expect(click(one)).toBe(false);
      expect(click(two, roomB)).toBe(false);
      expect(click(two)).toBe(true);
      expect(queued(old)).toEqual([]);
      expect(queued(current)).toEqual([{ type: "queue.resume", target }]);
      // Only the first connection is an "online" resync; the swap is a handoff.
      expect(resync.filter((reason) => reason === "online")).toHaveLength(1);
      expect(resync.at(-1)).toBe("handoff");
      expect(statuses.every((status) => status === "online")).toBe(true);
      expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
    } finally {
      await hook.unmount();
      restoreNow();
      restoreTimer();
    }
  });

  test("a failed replacement keeps the current socket online and retries until the old grant ends", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    const now = 1_800_000_000_000;
    const restoreNow = defineTestProperty(Date, "now", { value: () => now });
    const nativeSet = globalThis.setTimeout;
    let renew: (() => void) | undefined;
    let backoff: (() => void) | undefined;
    const restoreTimer = defineTestProperty(globalThis, "setTimeout", {
      value: (run: () => void, ms: number, ...args: unknown[]) => {
        if (ms === 240_000) {
          renew = run;
          return -1;
        }
        if (ms >= 400 && ms <= 800) {
          backoff = run;
          return -2;
        }
        return nativeSet(run, ms, ...args);
      },
    });
    globalThis.fetch = (async (url: string, options?: RequestInit) => {
      if (url === "/__relay/session/resume")
        return Response.json({ handoff: "h".repeat(43), expiresAt: now + 300_000 });
      return Response.json({
        ...(options?.method === "POST" ? {} : { active: true }),
        deviceId: "account",
        secretHash: "a".repeat(43),
        expiresAt: now + 300_000,
      });
    }) as typeof fetch;
    const resync: ResyncReason[] = [];
    const hook = await renderHook(() =>
      useRemoteSocket({ onResyncNeeded: (reason) => resync.push(reason) }),
    );
    try {
      const old = FakeWebSocket.instances[0]!;
      await act(async () => {
        old.open();
        old.message({ type: "auth.ok" });
        renew!();
        await flushMicrotasks();
      });
      const failed = FakeWebSocket.instances[1]!;
      await act(async () => {
        failed.onerror?.();
        await flushMicrotasks();
      });
      expect(failed.readyState).toBe(FakeWebSocket.CLOSED);
      expect(old.readyState).toBe(FakeWebSocket.OPEN);
      expect(hook.result.current.status).toBe("online");
      expect(hook.result.current.send({ type: "ping" })).toBe(true);
      await act(async () => {
        backoff!();
        await flushMicrotasks();
      });
      expect(FakeWebSocket.instances).toHaveLength(3);
      const retry = FakeWebSocket.instances[2]!;
      await act(async () => {
        retry.open();
        // The relay cuts the old stream when its grant really ends.
        old.readyState = FakeWebSocket.CLOSED;
        old.onclose?.({ code: 1006 });
        await flushMicrotasks();
      });
      // The pending replacement becomes the connection instead of a fresh redial.
      expect(FakeWebSocket.instances).toHaveLength(3);
      expect(hook.result.current.status).toBe("authenticating");
      await act(async () => {
        retry.message({ type: "auth.ok" });
        await flushMicrotasks();
      });
      expect(hook.result.current.status).toBe("online");
      expect(resync).toEqual(["online", "online"]);
    } finally {
      await hook.unmount();
      restoreNow();
      restoreTimer();
    }
  });

  test.each([true, false])(
    "an ended renewal silently re-authorizes through the native recovery hook (recovered=%s)",
    async (succeeds) => {
      setupBrowser();
      window.location.origin = "https://computer.fixture.test";
      const now = 1_800_000_000_000;
      const restoreNow = defineTestProperty(Date, "now", { value: () => now });
      const nativeSet = globalThis.setTimeout;
      let renew: (() => void) | undefined;
      const restoreTimer = defineTestProperty(globalThis, "setTimeout", {
        value: (run: () => void, ms: number, ...args: unknown[]) => {
          if (ms === 240_000) {
            renew = run;
            return -1;
          }
          return nativeSet(run, ms, ...args);
        },
      });
      let reclaimed = false;
      const recoveries: AbortSignal[] = [];
      configureRemotePlatform({
        ...browserRemotePlatform,
        recoverAccountRelay: async (signal) => {
          recoveries.push(signal);
          reclaimed = succeeds;
          return succeeds;
        },
      });
      const calls: string[] = [];
      globalThis.fetch = (async (url: string) => {
        calls.push(url);
        if (url === "/__relay/session/resume")
          return Response.json({ error: "invalid_relay_authorization" }, { status: 401 });
        return Response.json({
          active: true,
          deviceId: reclaimed ? "reclaimed" : "initial",
          secretHash: "a".repeat(43),
          expiresAt: now + 300_000,
        });
      }) as typeof fetch;
      const hook = await renderHook(() => useRemoteSocket({}));
      try {
        const old = FakeWebSocket.instances[0]!;
        await act(async () => {
          old.open();
          old.message({ type: "auth.ok" });
          renew!();
          await flushMicrotasks();
        });
        expect(recoveries).toHaveLength(1);
        expect(calls).toEqual([
          "/api/v1/relay/session",
          "/__relay/session/resume",
          ...(succeeds ? ["/api/v1/relay/session"] : []),
        ]);
        if (succeeds) {
          expect(hook.result.current.accountAccessRequired).toBe(false);
          expect(hook.result.current.status).toBe("online");
          const replacement = FakeWebSocket.instances[1]!;
          await act(async () => {
            replacement.open();
            await flushMicrotasks();
          });
          expect(JSON.parse(replacement.sent[0]!)).toMatchObject({
            type: "auth.device", sessionRooms: 1,
            deviceId: "reclaimed",
          });
        } else {
          expect(hook.result.current.accountAccessRequired).toBe(true);
          expect(FakeWebSocket.instances).toHaveLength(1);
        }
      } finally {
        await hook.unmount();
        configureRemotePlatform(browserRemotePlatform);
        restoreNow();
        restoreTimer();
      }
    },
  );

  test("a phone deleted on the computer asks for verification and never signs in by itself", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    const recoveries: boolean[] = [];
    configureRemotePlatform({
      ...browserRemotePlatform,
      recoverAccountRelay: async (_signal, removed) => {
        recoveries.push(removed);
        return { outcome: "rejected", reason: "phone_removed" };
      },
    });
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, options?: RequestInit) => {
      calls.push(`${options?.method ?? "GET"} ${url}`);
      if (url === "/__relay/session/resume")
        return Response.json({ handoff: "h".repeat(43), expiresAt: Date.now() + 300_000 });
      return options?.method === "POST"
        ? Response.json({ error: "removed", authorizationRemoved: true }, { status: 503 })
        : Response.json({ active: false, accountRelay: true }, { status: 401 });
    }) as typeof fetch;
    const hook = await renderHook(() => useRemoteSocket({}));
    try {
      await act(async () => {
        await flushMicrotasks();
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(hook.result.current.accountAccessRequired).toBe(true);
      expect(recoveries).toEqual([true]);
      expect(calls).toEqual([
        "GET /api/v1/relay/session",
        "POST /__relay/session/resume",
        "POST /api/v1/relay/session",
      ]);
      expect(FakeWebSocket.instances).toHaveLength(0);
    } finally {
      await hook.unmount();
      configureRemotePlatform(browserRemotePlatform);
    }
  });

  /** A paired phone's connection attempts, with their backoff under the test's control. */
  async function pairedPhone() {
    setupBrowser();
    const nativeSet = globalThis.setTimeout;
    const backoffs: { ms: number; run: () => void }[] = [];
    const restoreTimer = defineTestProperty(globalThis, "setTimeout", {
      value: (run: () => void, ms: number, ...args: unknown[]) => {
        if (ms < 400 || ms > 8000) return nativeSet(run, ms, ...args);
        backoffs.push({ ms, run });
        return -2;
      },
    });
    const restoreRandom = defineTestProperty(Math, "random", { value: () => 1 });
    const hook = await renderHook(() => useRemoteSocket({}));
    return {
      hook,
      backoffs,
      paired: () => localStorage.getItem("cs.deviceId") === "device-1",
      /** One attempt: the computer takes the socket and answers the sign-in like this. */
      async attempt(answer: (ws: FakeWebSocket) => void) {
        const ws = FakeWebSocket.instances.at(-1)!;
        await act(async () => {
          ws.open();
          answer(ws);
          await flushMicrotasks();
        });
        await act(async () => {
          backoffs.at(-1)?.run();
          await flushMicrotasks();
        });
        return FakeWebSocket.instances.at(-1) !== ws;
      },
      async dispose() {
        await hook.unmount();
        restoreRandom();
        restoreTimer();
      },
    };
  }

  test.each<[string, (ws: FakeWebSocket) => void]>([
    ["closes the socket", (ws) => ws.onclose?.({ code: 1013 })],
    [
      "refuses without saying that it was deleted",
      (ws) => ws.message({ type: "auth.failed", message: "Trusted device store is unavailable" }),
    ],
  ])(
    "a phone stays paired when the computer %s, and retries ever less often",
    async (_, answer) => {
      const phone = await pairedPhone();
      try {
        for (let i = 0; i < 4; i++) {
          expect(await phone.attempt(answer)).toBe(true);
          expect(phone.paired()).toBe(true);
          expect(phone.hook.result.current.status).not.toBe("unpaired");
        }
        expect(phone.backoffs.map(({ ms }) => ms)).toEqual([800, 1600, 3200, 6400]);
        await phone.attempt((ws) => ws.message({ type: "auth.ok", device: { id: "device-1" } }));
        expect(phone.hook.result.current.status).toBe("online");
      } finally {
        await phone.dispose();
      }
    },
  );

  test.each([
    { type: "auth.failed", message: "Any wording", revoked: true },
    // What computers of older versions say about a deleted device.
    { type: "auth.failed", message: "Device is not trusted" },
  ])(
    "a phone drops its pairing only when the computer says that it was deleted: %o",
    async (answer) => {
      const phone = await pairedPhone();
      try {
        expect(await phone.attempt((ws) => ws.message(answer))).toBe(false);
        expect(phone.paired()).toBe(false);
        expect(phone.hook.result.current.status).toBe("unpaired");
      } finally {
        await phone.dispose();
      }
    },
  );

  /** Cold start on an ended relay grant with a scripted native recovery hook. */
  async function recoveringColdStart(outcomes: AccountRelayRecovery[]) {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    const now = 1_800_000_000_000;
    const restoreNow = defineTestProperty(Date, "now", { value: () => now });
    const nativeSet = globalThis.setTimeout;
    const backoffs: (() => void)[] = [];
    const restoreTimer = defineTestProperty(globalThis, "setTimeout", {
      value: (run: () => void, ms: number, ...args: unknown[]) => {
        if (ms === 240_000) return -1;
        if (ms >= 400 && ms <= 8000) {
          backoffs.push(run);
          return -2;
        }
        return nativeSet(run, ms, ...args);
      },
    });
    let reclaimed = false;
    let recoveries = 0;
    const logs: { event: string; detail?: Record<string, unknown> }[] = [];
    configureRemotePlatform({
      ...browserRemotePlatform,
      logConnection: (event, detail) => logs.push({ event, detail }),
      recoverAccountRelay: async () => {
        const result = outcomes[Math.min(recoveries++, outcomes.length - 1)]!;
        if (result.outcome === "recovered") reclaimed = true;
        return result;
      },
    });
    globalThis.fetch = (async (url: string) => {
      if (url === "/__relay/session/resume")
        return Response.json({ error: "invalid_relay_authorization" }, { status: 401 });
      return Response.json(
        reclaimed
          ? {
              active: true,
              deviceId: "reclaimed",
              secretHash: "a".repeat(43),
              expiresAt: now + 300_000,
            }
          : { accountRelay: true, active: false },
      );
    }) as typeof fetch;
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) {
        await flushMicrotasks();
        await new Promise((resolve) => nativeSet(resolve, 0));
      }
    };
    const hook = await renderHook(() => useRemoteSocket({}));
    await act(settle);
    return {
      hook,
      logs,
      backoffs,
      recoveries: () => recoveries,
      async retry() {
        const next = backoffs.shift();
        expect(next).toBeDefined();
        await act(async () => {
          next!();
          await settle();
        });
      },
      async dispose() {
        await hook.unmount();
        configureRemotePlatform(browserRemotePlatform);
        restoreNow();
        restoreTimer();
      },
    };
  }

  test("a transient re-claim keeps reconnecting with backoff and a later success comes online", async () => {
    const run = await recoveringColdStart([
      { outcome: "transient", reason: "computer_offline" },
      { outcome: "transient", reason: "computer_passcode_off" },
      { outcome: "recovered" },
    ]);
    try {
      expect(run.recoveries()).toBe(1);
      expect(run.hook.result.current.accountAccessRequired).toBe(false);
      expect(run.hook.result.current.accessRequired).toBe(false);
      expect(run.hook.result.current.status).toBe("connecting");
      expect(FakeWebSocket.instances).toHaveLength(0);
      await run.retry();
      expect(run.recoveries()).toBe(2);
      expect(run.hook.result.current.accountAccessRequired).toBe(false);
      await run.retry();
      expect(run.recoveries()).toBe(3);
      expect(FakeWebSocket.instances).toHaveLength(1);
      const ws = FakeWebSocket.instances[0]!;
      await act(async () => {
        ws.open();
        ws.message({ type: "auth.ok" });
        await flushMicrotasks();
      });
      expect(JSON.parse(ws.sent[0]!)).toMatchObject({ deviceId: "reclaimed" });
      expect(run.hook.result.current.status).toBe("online");
      expect(run.logs.find((entry) => entry.event === "socket.online")?.detail).toMatchObject({
        credentialMs: 0,
        socketAuthMs: 0,
      });
      expect(run.hook.result.current.accountAccessRequired).toBe(false);
      expect(
        run.logs
          .filter((entry) => entry.event === "account.recover_result")
          .map((entry) => [entry.detail?.outcome, entry.detail?.reason]),
      ).toEqual([
        ["transient", "computer_offline"],
        ["transient", "computer_passcode_off"],
        ["recovered", undefined],
      ]);
    } finally {
      await run.dispose();
    }
  });

  test("a definitive re-claim rejection shows re-verification without retrying", async () => {
    const run = await recoveringColdStart([
      { outcome: "rejected", reason: "computer_passcode_incorrect" },
    ]);
    try {
      expect(run.recoveries()).toBe(1);
      expect(run.hook.result.current.accountAccessRequired).toBe(true);
      expect(run.backoffs).toHaveLength(0);
      expect(run.logs.findLast((entry) => entry.event === "account.recover_result")).toMatchObject({
        detail: { outcome: "rejected", reason: "computer_passcode_incorrect" },
      });
    } finally {
      await run.dispose();
    }
  });

  test("transient re-claims are bounded before asking the user", async () => {
    const run = await recoveringColdStart([{ outcome: "transient", reason: "computer_offline" }]);
    try {
      while (run.backoffs.length) await run.retry();
      expect(run.recoveries()).toBe(12);
      expect(run.hook.result.current.accountAccessRequired).toBe(true);
      expect(
        run.logs.findLast((entry) => entry.event === "account.recover_result")?.detail,
      ).toMatchObject({
        outcome: "rejected",
        reason: "transient_exhausted:computer_offline",
      });
    } finally {
      await run.dispose();
    }
  });

  test("an offline resume keeps authorization pending and a later focus restores it", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    let online = false,
      exchanged = false;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, options?: RequestInit) => {
      calls.push(url);
      if (url === "/__relay/session/resume")
        return online
          ? Response.json({ handoff: "h".repeat(43), expiresAt: Date.now() + 60_000 })
          : Response.json({ error: "computer_offline" }, { status: 503 });
      if (options?.method === "POST") exchanged = true;
      return exchanged
        ? Response.json({
            active: true,
            deviceId: "restored",
            secretHash: "a".repeat(43),
            expiresAt: Date.now() + 60_000,
          })
        : Response.json({ accountRelay: true, active: false });
    }) as typeof fetch;
    const hook = await renderHook(() => useRemoteSocket({}));
    try {
      expect(hook.result.current.accountAccessRequired).toBe(false);
      expect(FakeWebSocket.instances).toHaveLength(0);
      online = true;
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await flushMicrotasks();
      });
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(calls.filter((call) => call === "/__relay/session/resume")).toHaveLength(2);
      expect(localStorage.getItem("cs.deviceSecret")).toBe("secret-1");
    } finally {
      await hook.unmount();
    }
  });

  test("an aborted old bootstrap cannot redeem a late handoff or change a new actor", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    let finish!: (value: Response) => void;
    let posts = 0;
    globalThis.fetch = (async (url: string, options?: RequestInit) => {
      if (url === "/__relay/session/resume")
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      if (options?.method === "POST") posts++;
      return Response.json({ accountRelay: true, active: false });
    }) as typeof fetch;
    const old = await renderHook(() => useRemoteSocket({}));
    await old.unmount();
    globalThis.fetch = (async () =>
      Response.json({
        active: true,
        deviceId: "new-actor",
        secretHash: "b".repeat(43),
        expiresAt: Date.now() + 60_000,
      })) as typeof fetch;
    const current = await renderHook(() => useRemoteSocket({}));
    try {
      await act(async () => {
        finish(Response.json({ handoff: "h".repeat(43), expiresAt: Date.now() + 60_000 }));
        await flushMicrotasks();
      });
      expect(posts).toBe(0);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(remoteDeviceCredential().deviceId).toBe("new-actor");
    } finally {
      await current.unmount();
    }
  });

  test.each(["bad-token", "too-long", "cookie-not-saved"])(
    "invalid resume %s cannot admit a socket",
    async (mode) => {
      setupBrowser();
      window.location.origin = "https://computer.fixture.test";
      let posts = 0;
      globalThis.fetch = (async (url: string, options?: RequestInit) => {
        if (url === "/__relay/session/resume")
          return Response.json({
            handoff: mode === "bad-token" ? "invalid" : "h".repeat(43),
            expiresAt: Date.now() + (mode === "too-long" ? 631_000 : 60_000),
          });
        if (options?.method === "POST") {
          posts++;
          return Response.json({
            deviceId: "unsaved",
            secretHash: "a".repeat(43),
            expiresAt: Date.now() + 60_000,
          });
        }
        return Response.json({ active: false, accountRelay: true });
      }) as typeof fetch;
      const hook = await renderHook(() => useRemoteSocket({}));
      try {
        expect(FakeWebSocket.instances).toHaveLength(0);
        expect(posts).toBe(mode === "cookie-not-saved" ? 1 : 0);
        expect(hook.result.current.accessRequired).toBe(false);
      } finally {
        await hook.unmount();
      }
    },
  );

  test("logout ends the outer session even when the Host is offline and reports an unconfirmed logout", async () => {
    setupBrowser();
    window.location.origin = "https://computer.fixture.test";
    let failOuter = true;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      calls.push(url);
      if (url === "/api/v1/relay/session/logout") throw new Error("offline");
      if (url === "/__relay/logout")
        return Response.json({ ok: !failOuter }, { status: failOuter ? 503 : 200 });
      return Response.json({
        active: true,
        deviceId: "account",
        secretHash: "a".repeat(43),
        expiresAt: Date.now() + 60_000,
      });
    }) as typeof fetch;
    const hook = await renderHook(() => useRemoteSocket({}));
    try {
      await act(async () => {
        hook.result.current.logout();
        await flushMicrotasks();
      });
      expect(hook.result.current.logoutError).toContain("未能确认服务器退出");
      expect(calls.slice(-2)).toEqual(["/api/v1/relay/session/logout", "/__relay/logout"]);
      failOuter = false;
      await act(async () => {
        hook.result.current.logout();
        await flushMicrotasks();
      });
      expect(hook.result.current.logoutError).toBeUndefined();
      expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
      expect(hook.result.current.send({ type: "chat.send", text: "unsent" })).toBe(false);
    } finally {
      await hook.unmount();
    }
  });

  test("a paired browser authenticates without consuming a bookmarked pairing link", async () => {
    setupBrowser();
    window.location.search = "?pairing=expired-test-token&view=panels";
    const replaced: string[] = [];
    window.history.replaceState = (_data, _unused, url) => replaced.push(String(url));
    const hook = await renderHook(() => useRemoteSocket({}));
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      await flushMicrotasks();
    });
    expect(ws.sent.map((line) => JSON.parse(line).type)).toEqual(["auth.device"]);
    await act(async () => {
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    expect(hook.result.current.status).toBe("online");
    expect(replaced).toEqual(["/mobile?view=panels"]);
    expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
    expect(ws.sent.some((line) => JSON.parse(line).type === "pair.complete")).toBe(false);
    await hook.unmount();
  });

  test("a notification tap reauthenticates before synchronizing on the replacement socket", async () => {
    setupBrowser();
    localStorage.setItem("cs.deviceId", "phone");
    localStorage.setItem("cs.deviceSecret", "device-secret");
    const sync: string[] = [];
    const hook = await renderHook(() =>
      useRemoteSocket({ onResyncNeeded: (reason) => sync.push(reason) }),
    );
    const first = FakeWebSocket.instances[0]!;
    await act(async () => {
      first.open();
      first.message({ type: "auth.ok", device: { id: "phone", name: "Phone" } });
      await flushMicrotasks();
    });
    sync.length = 0;
    await act(async () => {
      hook.result.current.reauthenticate();
      await flushMicrotasks();
    });
    expect(first.readyState).toBe(FakeWebSocket.CLOSED);
    const next = FakeWebSocket.instances[1]!;
    await act(async () => {
      next.open();
      await flushMicrotasks();
    });
    expect(next.sent.map((raw) => JSON.parse(raw).type)).toEqual(["auth.device"]);
    expect(sync).toEqual([]);
    await act(async () => {
      next.message({ type: "auth.ok", device: { id: "phone", name: "Phone" } });
      await flushMicrotasks();
    });
    expect(sync).toEqual(["online"]);
    await hook.unmount();
  });
  test("reconnectNow skips the backoff wait after a drop and is a no-op while online", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteSocket({}));
    const first = FakeWebSocket.instances[0]!;
    await act(async () => {
      first.open();
      first.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    expect(hook.result.current.status).toBe("online");
    // Online: a manual retry must not tear down a healthy socket.
    await act(async () => {
      hook.result.current.reconnectNow();
      await flushMicrotasks();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);

    await act(async () => {
      first.onerror?.();
      await flushMicrotasks();
    });
    expect(hook.result.current.status).toBe("offline");
    // The backoff timer has not fired yet; only the manual retry opens a socket.
    expect(FakeWebSocket.instances).toHaveLength(1);
    await act(async () => {
      hook.result.current.reconnectNow();
      await flushMicrotasks();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(hook.result.current.status).toBe("connecting");

    const reconnect = hook.result.current.reconnectNow;
    await hook.unmount();
    reconnect();
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test("a fresh pairing link can replace a revoked stored device exactly once", async () => {
    setupBrowser();
    window.location.search = "?pairing=fresh-test-token";
    const hook = await renderHook(() => useRemoteSocket({}));
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.failed", message: "Device is not trusted" });
      await flushMicrotasks();
    });
    expect(ws.sent.map((line) => JSON.parse(line).type)).toEqual(["auth.device", "pair.complete"]);
    expect(hook.result.current.status).toBe("authenticating");
    expect(localStorage.getItem("cs.deviceId")).toBeNull();
    expect(hook.result.current.send({ type: "chat.send", text: "must remain unsent" })).toBe(false);
    await act(async () => {
      ws.message({ type: "pair.ok", device: { id: "replacement-device", name: "Phone" } });
      ws.message({ type: "auth.ok", device: { id: "replacement-device", name: "Phone" } });
      await flushMicrotasks();
    });
    expect(hook.result.current.status).toBe("online");
    expect(localStorage.getItem("cs.deviceId")).toBe("replacement-device");
    expect(ws.sent.map((line) => JSON.parse(line).type)).toEqual([
      "auth.device",
      "pair.complete",
      "auth.device",
    ]);
    await hook.unmount();
  });

  test("a new browser still needs a valid one-use pairing grant", async () => {
    setupBrowser();
    localStorage.removeItem("cs.deviceId");
    window.location.search = "?pairing=invalid-test-token";
    const hook = await renderHook(() => useRemoteSocket({}));
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "pair.failed", message: "Pairing token expired or invalid" });
      await flushMicrotasks();
    });
    expect(ws.sent.map((line) => JSON.parse(line).type)).toEqual(["pair.complete"]);
    expect(hook.result.current.status).toBe("unpaired");
    expect(localStorage.getItem("cs.deviceId")).toBeNull();
    expect(hook.result.current.send({ type: "ping" })).toBe(false);
    await hook.unmount();
  });

  test("passcode rotation offers HTTP verification without losing pairing or replaying writes", async () => {
    setupBrowser();
    const resyncs: ResyncReason[] = [];
    const hook = await renderHook(() =>
      useRemoteSocket({ onResyncNeeded: (reason) => resyncs.push(reason) }),
    );
    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    const generation = hook.result.current.connectionGeneration;
    await act(async () => {
      ws.readyState = FakeWebSocket.CLOSED;
      ws.onclose?.({ code: 4407 });
      await flushMicrotasks();
    });
    expect(hook.result.current.status).toBe("offline");
    expect(hook.result.current.accessRequired).toBe(true);
    expect(localStorage.getItem("cs.deviceId")).toBe("device-1");
    expect(localStorage.getItem("cs.deviceSecret")).toBe("secret-1");
    expect(hook.result.current.send({ type: "chat.send", text: "pending draft" }, generation)).toBe(
      false,
    );
    expect(
      hook.result.current.send({
        type: "approval.respond",
        approvalId: "pending",
        decision: "approve",
      }),
    ).toBe(false);
    await act(async () => {
      for (const name of ["online", "focus", "pageshow"]) window.dispatchEvent(new Event(name));
      document.dispatchEvent(new Event("visibilitychange"));
      await flushMicrotasks();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws.sent.map((line) => JSON.parse(line).type)).toEqual(["auth.device"]);
    expect(resyncs).toEqual(["online"]);
    await hook.unmount();
  });

  test("send reports failure unless the same authenticated connection generation is open", async () => {
    setupBrowser();
    const hook = await renderHook(() => useRemoteSocket({}));
    const first = FakeWebSocket.instances[0]!;

    expect(hook.result.current.send({ type: "ping" })).toBe(false);
    await act(async () => {
      first.open();
      await flushMicrotasks();
    });
    expect(hook.result.current.send({ type: "ping" })).toBe(false);
    await act(async () => {
      first.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    const firstGeneration = hook.result.current.connectionGeneration;
    expect(firstGeneration).toBeGreaterThan(0);
    expect(hook.result.current.send({ type: "ping" }, firstGeneration)).toBe(true);

    await act(async () => {
      first.close();
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    const second = FakeWebSocket.instances[1]!;
    await act(async () => {
      second.open();
      second.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });

    expect(hook.result.current.connectionGeneration).toBeGreaterThan(firstGeneration);
    expect(hook.result.current.send({ type: "ping" }, firstGeneration)).toBe(false);
    expect(
      hook.result.current.send({ type: "ping" }, hook.result.current.connectionGeneration),
    ).toBe(true);
    await hook.unmount();
  });

  test("visible/focus/pageshow resync an already-open authenticated socket", async () => {
    setupBrowser();
    const resyncs: ResyncReason[] = [];
    const hook = await renderHook(() =>
      useRemoteSocket({
        onResyncNeeded: (reason) => resyncs.push(reason),
      }),
    );

    const ws = FakeWebSocket.instances[0]!;
    await act(async () => {
      ws.open();
      await flushMicrotasks();
    });
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({ type: "auth.device", sessionRooms: 1, deviceId: "device-1" });

    await act(async () => {
      ws.message({ type: "auth.ok", device: { id: "device-1", name: "Phone" } });
      await flushMicrotasks();
    });
    expect(hook.result.current.status).toBe("online");
    expect(resyncs).toEqual(["online"]);

    visibilityState = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("pageshow"));
      await flushMicrotasks();
    });

    expect(resyncs).toEqual(["online", "visible", "focus", "pageshow"]);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await hook.unmount();
  });
});

test("account relay recovery page embeds one nonce-bound, parseable bootstrap script", () => {
  const page = accountRelayRecoveryPage('https://account.example/app"><x>');
  const scripts = [...page.html.matchAll(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/g)];
  expect(scripts).toHaveLength(1);
  const [, nonce, source] = scripts[0]!;
  expect(page.policy).toContain(`script-src 'nonce-${nonce}'`);
  expect(page.policy).toContain("connect-src 'self'");
  expect(page.policy).toContain("form-action 'none'");
  // The Host serializes the shared bootstrap with Function#toString; it must
  // stay self-contained after compilation or the pre-SPA page silently breaks.
  expect(() => new Function(source!)).not.toThrow();
  expect(page.html).not.toContain('"><x>');
  expect(page.html).toContain("&quot;&gt;&lt;x&gt;");
  expect(accountRelayRecoveryPage("https://account.example/app").policy).not.toBe(page.policy);
});
