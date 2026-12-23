import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterEach, describe, expect, test } from "bun:test";
import { RemoteHostManager, resolveLanHost } from "./remote-host-manager.js";
import { TrustedDeviceStore } from "./trusted-device-store.js";
import { AccessPasscode } from "./access-passcode.js";
import { MobileUploadService } from "./mobile-upload-service.js";

let dir: string | undefined;

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** A stand-in built mobile app (out/mobile) for the static server to serve. */
const MOBILE_HTML =
  '<!doctype html><html><head><title>CodeShell Remote</title></head><body><div id="app"></div></body></html>';
function mobileFixture(base: string): string {
  const root = join(base, "mobile-app");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), MOBILE_HTML);
  writeFileSync(join(root, "assets", "index-ABC123.css"), ".x{}");
  return root;
}

describe("RemoteHostManager", () => {
  test("account relay auto-start admits a later configured passcode without restarting", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-late-passcode-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent() {},
    });
    host.setAccountRelayAccess({
      hostId: "host",
      environmentId: "env",
      accountId: "account",
      async redeem() {
        throw new Error("unused");
      },
      async listProjects() {
        return [];
      },
    });
    const started = await host.start({ mode: "relay", host: "127.0.0.1", port: 0, passcode });
    try {
      expect((await fetch(`${started.url}/health`)).status).toBe(401);
      passcode.set("late-passcode");
      const probe = (code: string) =>
        fetch(`${started.url}/health`, { headers: { "X-Access-Passcode": code } });
      expect((await probe("late-passcode")).status).toBe(200);
      expect((await probe("wrong-passcode")).status).toBe(401);
      passcode.set("rotated-passcode");
      expect((await probe("late-passcode")).status).toBe(401);
      expect((await probe("rotated-passcode")).status).toBe(200);
    } finally {
      await host.stop();
    }
  });

  test("device upload cleanup errors are reported and stop still closes the listener", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-upload-revoke-failure-"));
    const rootDir = join(dir, "spool");
    const uploads = new MobileUploadService({ rootDir, cleanupIntervalMs: 0 });
    await uploads.ready();
    const ticket = uploads.begin("device-a", {
      clientId: "blocked",
      name: "photo.png",
      mime: "image/png",
      size: 1,
    });
    // An actual filesystem obstruction must not become a successful receipt.
    mkdirSync(join(rootDir, `${ticket.uploadId}.upload`));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      uploads,
      onClientEvent() {},
    });
    const failure = new Promise<string>((resolve) => host.once("host-error", resolve));
    await host.start({ host: "127.0.0.1", port: 0 });
    const listener = (host as unknown as { server: import("node:http").Server }).server;
    try {
      host.revokeDevice("device-a");
      expect(() =>
        uploads.begin("device-a", {
          clientId: "late",
          name: "photo.png",
          mime: "image/png",
          size: 1,
        }),
      ).toThrow(/revoked/);
      expect(await failure).toBeTruthy();
      await expect(host.stop()).rejects.toThrow();
      expect(listener.listening).toBe(false);
    } finally {
      await host.stop().catch(() => undefined);
      await uploads.dispose().catch(() => undefined);
    }
  });

  test.each(["web", "upload"])(
    "a failed %s cleanup still closes the listener and cleans the other service",
    async (failedService) => {
      dir = mkdtempSync(join(tmpdir(), "remote-host-close-failure-"));
      const cleaned: string[] = [];
      const host = new RemoteHostManager({
        devices: new TrustedDeviceStore(join(dir, "devices.json")),
        onClientEvent: () => {},
        webApi: {
          start() {},
          async close() {
            cleaned.push("web");
            if (failedService === "web") throw new Error("web cleanup unavailable");
          },
        } as unknown as NonNullable<ConstructorParameters<typeof RemoteHostManager>[0]["webApi"]>,
        uploads: {
          async acceptPut() {},
          async cancelActiveTransfers() {
            cleaned.push("upload");
            if (failedService === "upload") throw new Error("upload cleanup unavailable");
          },
        } as unknown as NonNullable<ConstructorParameters<typeof RemoteHostManager>[0]["uploads"]>,
      });
      await host.start({ host: "127.0.0.1", port: 0 });
      const listener = (host as unknown as { server: import("node:http").Server }).server;
      try {
        await expect(host.stop()).rejects.toThrow(`${failedService} cleanup unavailable`);
        expect(cleaned).toEqual(["web", "upload"]);
        expect(listener.listening).toBe(false);
      } finally {
        // Also clean the old implementation's abandoned listener on failure.
        listener.closeAllConnections();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
      }
    },
  );

  test("restart waits for the previous host cleanup and concurrent stops share it", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-restart-"));
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let reachedClose!: () => void;
    const closing = new Promise<void>((resolve) => {
      reachedClose = resolve;
    });
    let starts = 0;
    let closes = 0;
    const webApi = {
      start() {
        starts += 1;
      },
      async close() {
        closes += 1;
        reachedClose();
        await closeGate;
      },
    } as unknown as NonNullable<ConstructorParameters<typeof RemoteHostManager>[0]["webApi"]>;
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      webApi,
    });
    await host.start({ host: "127.0.0.1", port: 0 });
    const firstStop = host.stop();
    await closing;
    const secondStop = host.stop();
    const restarting = host.start({ host: "127.0.0.1", port: 0 });
    let startsBeforeCleanup: number;
    let closesBeforeCleanup: number;
    try {
      await new Promise((resolve) => setTimeout(resolve, 10));
      startsBeforeCleanup = starts;
      closesBeforeCleanup = closes;
    } finally {
      releaseClose();
    }
    await Promise.all([firstStop, secondStop]);
    const restarted = await restarting;
    try {
      expect(startsBeforeCleanup).toBe(1);
      expect(closesBeforeCleanup).toBe(1);
      expect(starts).toBe(2);
      expect((await fetch(`${restarted.url}/health`)).status).toBe(200);
    } finally {
      await host.stop();
    }
  });

  test.each(["auth", "pair"])(
    "switching device identity through %s releases the previous viewer and online count",
    async (method) => {
      dir = mkdtempSync(join(tmpdir(), "remote-host-rebind-"));
      const devices = new TrustedDeviceStore(join(dir, "devices.json"));
      const first = devices.addDevice({ name: "First", secretHash: "first-secret" });
      const second = devices.addDevice({ name: "Second", secretHash: "second-secret" });
      const offline: Array<{ deviceId: string; viewerId: string }> = [];
      const host = new RemoteHostManager({
        devices,
        onClientEvent: (event, ws) => ws.send(JSON.stringify(event)),
      });
      host.on("viewer-offline", (identity) => offline.push(identity));
      const started = await host.start({ host: "127.0.0.1", port: 0 });
      const { WebSocket: WS } = await import("ws");
      const socket = new WS(`${started.url.replace(/^http/, "ws")}/ws`);
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const exchange = (event: unknown) =>
        new Promise<Record<string, any>>((resolve) => {
          socket.once("message", (raw) => resolve(JSON.parse(String(raw))));
          socket.send(JSON.stringify(event));
        });
      try {
        await exchange({ type: "auth.device", deviceId: first.id, secretHash: "first-secret" });
        const oldIdentity = await exchange({ type: "room.open", roomId: "old" });
        await exchange({ type: "auth.device", deviceId: first.id, secretHash: "first-secret" });
        const unchanged = await exchange({ type: "room.open", roomId: "same" });
        expect(unchanged.viewerId).toBe(oldIdentity.viewerId);
        expect(offline).toHaveLength(0);
        const reply =
          method === "auth"
            ? await exchange({
                type: "auth.device",
                deviceId: second.id,
                secretHash: "second-secret",
              })
            : await exchange({
                type: "pair.complete",
                token: host.createPairingUrl().token,
                name: "New",
                secretHash: "new-secret",
              });
        const current = await exchange({ type: "room.open", roomId: "new" });
        expect(reply.type).toBe(method === "auth" ? "auth.ok" : "pair.ok");
        expect(current.deviceId).toBe(reply.device.id);
        expect(current.viewerId).not.toBe(oldIdentity.viewerId);
        expect(offline).toEqual([{ deviceId: first.id, viewerId: oldIdentity.viewerId }]);
        expect(host.onlineDeviceIds()).toEqual([reply.device.id]);
        await host.stop();
        expect(host.onlineDeviceIds()).toEqual([]);
        expect(offline).toHaveLength(2);
      } finally {
        socket.terminate();
        await host.stop();
      }
    },
  );

  test("stopping publishes the empty online set, so keep-awake holders are released", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-online-stop-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });
    await host.start({ host: "127.0.0.1", port: 0 });
    const changes: string[][] = [];
    const offline: string[] = [];
    host.on("online-change", (ids: string[]) => changes.push(ids));
    host.on("device-offline", (id: string) => offline.push(id));
    // Presence recorded outside a WebSocket (the documented non-WS fallback).
    host.markOnline("phone-a");
    await host.stop();
    expect(host.onlineDeviceIds()).toEqual([]);
    expect(offline).toEqual(["phone-a"]);
    expect(changes).toEqual([["phone-a"], []]);
    // Nothing is left to release: a second stop publishes no further change.
    await host.stop();
    expect(changes).toHaveLength(2);
  });

  test("starts, serves mobile HTML, and stops", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    expect(started.url).toStartWith("http://127.0.0.1:");
    const res = await fetch(`${started.url}/mobile`);
    expect(res.status).toBe(200);
    const html = await res.text();
    // Serves the built mobile app's index.html (React SPA, not inline string).
    expect(html).toContain("<title>CodeShell Remote</title>");
    expect(html).toContain('id="app"');
    await host.stop();
  });

  test("coalesces concurrent starts into one listener", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-start-once-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });

    const [first, second] = await Promise.all([
      host.start({ host: "127.0.0.1", port: 0 }),
      host.start({ host: "127.0.0.1", port: 0 }),
    ]);
    expect(second).toEqual(first);
    expect((await fetch(`${first.url}/health`)).status).toBe(200);
    await host.stop();
  });

  test("cleans a failed bind so the same manager can retry", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-retry-"));
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("missing blocker port");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });

    let rejected = false;
    try {
      await host.start({ host: "127.0.0.1", port: address.port });
    } catch {
      rejected = true;
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
    expect(rejected).toBe(true);
    expect(host.status()).toBeUndefined();

    const started = await host.start({ host: "127.0.0.1", port: 0 });
    expect(started.port).toBeGreaterThan(0);
    await host.stop();
  });

  test("serves /mobile/assets/* (vite base '/mobile/'); root /assets/* 404s", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    // With vite base "/mobile/", the built index.html references
    // /mobile/assets/x — under the routed prefix, so it's served.
    const css = await fetch(`${started.url}/mobile/assets/index-ABC123.css`);
    expect(css.status).toBe(200);
    // ROOT-level /assets/* is NOT part of the route family → 404 (no shim).
    const rootAsset = await fetch(`${started.url}/assets/index-ABC123.css`);
    expect(rootAsset.status).toBe(404);
    // Traversal out of the root is blocked.
    const escape = await fetch(`${started.url}/mobile/assets/../../devices.json`);
    expect(escape.status).not.toBe(200);
    // A sibling that merely shares the /mobile prefix is not the route family.
    const sibling = await fetch(`${started.url}/mobilexyz`);
    expect(sibling.status).toBe(404);
    await host.stop();
  });

  test("bare /mobile redirects to /mobile/ (preserving query)", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const res = await fetch(`${started.url}/mobile?pairing=tok`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/mobile/?pairing=tok");
    await host.stop();
  });

  test("root / redirects to the mobile page with the whole query preserved", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    try {
      for (const [target, location] of [
        ["/", "/mobile/"],
        ["/?pairing=fake-pairing", "/mobile/?pairing=fake-pairing"],
        [
          "/?pairing=fake%2Fpairing&next=%2F%2Fother&x=1&x=2",
          "/mobile/?pairing=fake%2Fpairing&next=%2F%2Fother&x=1&x=2",
        ],
      ] as const) {
        for (const method of ["GET", "HEAD"]) {
          const res = await fetch(`${started.url}${target}`, { method, redirect: "manual" });
          expect(res.status).toBe(302);
          expect(res.headers.get("location")).toBe(location);
          expect(res.headers.get("cache-control")).toBe("no-store");
        }
      }
      const followed = await fetch(`${started.url}/?pairing=fake-pairing`);
      expect(followed.status).toBe(200);
      expect(followed.url).toBe(`${started.url}/mobile/?pairing=fake-pairing`);
      expect(await followed.text()).toContain('id="app"');
      // Only the exact root is an entry. Protocol-relative targets parse to the
      // pathname "/" but must never become an off-site redirect, and non-read
      // methods keep the previous 404.
      for (const target of ["//evil.example/", "//evil.example/?pairing=x", "/index.html"]) {
        const res = await fetch(`${started.url}${target}`, { redirect: "manual" });
        expect(res.status).toBe(404);
        expect(res.headers.get("location")).toBeNull();
      }
      const post = await fetch(`${started.url}/`, { method: "POST", redirect: "manual" });
      expect(post.status).toBe(404);
      expect(post.headers.get("location")).toBeNull();
    } finally {
      await host.stop();
    }
  });

  test("tunnel mode: root redirect stays behind the passcode gate", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("fake-passcode");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    try {
      const anonymous = await fetch(`${started.url}/?pairing=fake-pairing`, { redirect: "manual" });
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get("location")).toBeNull();
      const authorized = await fetch(`${started.url}/?pairing=fake-pairing`, {
        redirect: "manual",
        headers: { "X-Access-Passcode": "fake-passcode", Accept: "text/html" },
      });
      expect(authorized.status).toBe(302);
      expect(authorized.headers.get("location")).toBe("/mobile/?pairing=fake-pairing");
    } finally {
      await host.stop();
    }
  });

  test("tunnel mode: an accepted passcode is distinguishable from a missing page", async () => {
    // The challenge page decides between "wrong passcode" and "page failed" from
    // the gate's marker; a page that cannot be served after a correct passcode
    // keeps its own status and still carries the "granted" marker.
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("fake-passcode");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: join(dir, "missing-mobile-build"),
    });
    const started = await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    try {
      const probe = (value: string) =>
        fetch(`${started.url}/mobile/?pairing=fake-pairing`, {
          redirect: "manual",
          headers: { "X-Access-Passcode": value, Accept: "text/html" },
        });
      const wrong = await probe("wrong-passcode");
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get("x-codeshell-access")).toBe("denied");
      expect(wrong.headers.get("set-cookie")).toBeNull();
      const accepted = await probe("fake-passcode");
      expect(accepted.status).toBe(404);
      expect(accepted.headers.get("x-codeshell-access")).toBe("granted");
      expect(accepted.headers.get("set-cookie")).toContain("cs_access=");
    } finally {
      await host.stop();
    }
  });

  test("routes upload PUTs to the ticket service", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const uploads = new MobileUploadService({
      rootDir: join(dir, "uploads"),
      cleanupIntervalMs: 0,
    });
    const ticket = uploads.begin("device-1", {
      clientId: "client-1",
      name: "photo.png",
      mime: "image/png",
      size: 4,
    });
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      uploads,
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${started.url}${ticket.putUrl}`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(4),
    });
    expect(response.status).toBe(201);
    const claim = uploads.claim("device-1", ticket.uploadId);
    expect(claim.size).toBe(4);
    await uploads.release("device-1", ticket.uploadId, claim.claimId);
    await host.stop();
    await uploads.dispose();
  });

  test("creates pairing URL", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const pairing = host.createPairingUrl();
    expect(pairing.url).toContain(`${started.url}/mobile?pairing=`);
    await host.stop();
  });

  test("pairs and authenticates a device over client events", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const seen: unknown[] = [];
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: (event) => seen.push(event),
    });
    await host.start({ host: "127.0.0.1", port: 0 });
    const pairing = host.createPairingUrl();

    const paired = host.handleClientEvent({
      type: "pair.complete",
      token: pairing.token,
      name: "iPhone",
      secretHash: "h1",
    });
    expect(paired?.type).toBe("pair.ok");
    const device = paired?.type === "pair.ok" ? paired.device : undefined;
    expect(device?.name).toBe("iPhone");

    const authed = host.handleClientEvent({
      type: "auth.device",
      deviceId: device!.id,
      secretHash: "h1",
    });
    expect(authed?.type).toBe("auth.ok");
    await host.stop();
  });

  test("invalid runtime event shapes are rejected without throwing or dispatching", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const seen: unknown[] = [];
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: (event) => seen.push(event),
    });

    expect(() => host.handleClientEvent(null)).not.toThrow();
    expect(host.handleClientEvent(null)).toEqual({
      type: "error",
      message: "Invalid client event",
    });
    expect(host.handleClientEvent({ type: "auth.device", deviceId: {}, secretHash: 3 })).toEqual({
      type: "error",
      message: "Invalid client event",
    });
    expect(
      host.handleClientEvent({
        type: "approval.respond",
        approvalId: "a",
        decision: "root",
      }),
    ).toEqual({ type: "error", message: "Invalid client event" });
    expect(seen).toEqual([]);
  });

  test("pairing storage failure does not consume the one-time token", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const file = join(dir, "devices.json");
    writeFileSync(file, "{corrupt");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(file),
      onClientEvent: () => {},
    });
    await host.start({ host: "127.0.0.1", port: 0 });
    const pairing = host.createPairingUrl();
    const event = {
      type: "pair.complete" as const,
      token: pairing.token,
      name: "iPhone",
      secretHash: "h1",
    };

    expect(host.handleClientEvent(event)).toEqual({
      type: "pair.failed",
      message: "Trusted device store is unavailable",
    });
    expect(readFileSync(file, "utf-8")).toBe("{corrupt");

    writeFileSync(file, "[]");
    expect(host.handleClientEvent(event)?.type).toBe("pair.ok");
    expect(host.handleClientEvent(event)?.type).toBe("pair.failed");
    await host.stop();
  });

  test("does not dispatch upload ticket requests from an unauthenticated WebSocket", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const seen: unknown[] = [];
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: (event) => seen.push(event),
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const { WebSocket: WS } = await import("ws");
    const socket = new WS(`${started.url.replace(/^http/, "ws")}/ws`);
    const response = await new Promise<{ type?: string; message?: string }>((resolve) => {
      socket.on("open", () =>
        socket.send(
          JSON.stringify({
            type: "attachment.upload.begin",
            clientId: "unauthenticated",
            name: "photo.png",
            mime: "image/png",
            size: 68,
          }),
        ),
      );
      socket.on("message", (raw) => resolve(JSON.parse(String(raw))));
    });

    expect(response).toMatchObject({ type: "auth.failed" });
    expect(seen).toEqual([]);
    socket.close();
    await host.stop();
  });

  test("rejects auth for revoked device", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const store = new TrustedDeviceStore(join(dir, "devices.json"));
    const host = new RemoteHostManager({ devices: store, onClientEvent: () => {} });
    await host.start({ host: "127.0.0.1", port: 0 });
    const pairing = host.createPairingUrl();
    const paired = host.handleClientEvent({
      type: "pair.complete",
      token: pairing.token,
      name: "iPhone",
      secretHash: "h1",
    });
    const device = paired?.type === "pair.ok" ? paired.device : undefined;
    store.revoke(device!.id);
    const authed = host.handleClientEvent({
      type: "auth.device",
      deviceId: device!.id,
      secretHash: "h1",
    });
    expect(authed?.type).toBe("auth.failed");
    await host.stop();
  });

  test("tracks online devices by socket refcount and emits online-change", () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });
    const events: string[][] = [];
    const offline: string[] = [];
    host.on("online-change", (ids: string[]) => events.push([...ids].sort()));
    host.on("device-offline", (id: string) => offline.push(id));

    expect(host.onlineDeviceIds()).toEqual([]);
    host.markOnline("dev1");
    expect(host.onlineDeviceIds()).toContain("dev1");
    // a second socket for the same device does not double-count nor re-emit a
    // membership change
    host.markOnline("dev1");
    host.markOnline("dev2");
    host.markOffline("dev1"); // still one socket left → dev1 stays online
    expect(host.onlineDeviceIds().sort()).toEqual(["dev1", "dev2"]);
    expect(offline).toEqual([]);
    host.markOffline("dev1"); // last socket gone → dev1 offline
    expect(host.onlineDeviceIds()).toEqual(["dev2"]);
    expect(offline).toEqual(["dev1"]);

    // dev1 appears then disappears; dev2 appears → at least these transitions
    expect(events.some((e) => e.includes("dev1"))).toBe(true);
    expect(events[events.length - 1]).toEqual(["dev2"]);
  });

  test("sendToDevice targets only the named device's sockets (multi-device isolation)", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const store = new TrustedDeviceStore(join(dir, "devices.json"));
    // Pre-trust two devices.
    const a = store.addDevice({ name: "A", secretHash: "sa" });
    const b = store.addDevice({ name: "B", secretHash: "sb" });
    const host = new RemoteHostManager({ devices: store, onClientEvent: () => {} });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const wsUrl = started.url.replace(/^http/, "ws") + "/ws";

    // Connect two real sockets and auth each as a different device.
    const { WebSocket: WS } = await import("ws");
    function connectAs(deviceId: string, secret: string) {
      return new Promise<{ sock: import("ws").WebSocket; got: unknown[] }>((res) => {
        const sock = new WS(wsUrl);
        const got: unknown[] = [];
        sock.on("message", (raw) => {
          const m = JSON.parse(String(raw));
          if (m.type === "auth.ok") res({ sock, got });
          else got.push(m);
        });
        sock.on("open", () =>
          sock.send(JSON.stringify({ type: "auth.device", deviceId, secretHash: secret })),
        );
      });
    }
    const ca = await connectAs(a.id, "sa");
    const cb = await connectAs(b.id, "sb");

    // Send a device-specific event to A only.
    host.sendToDevice(a.id, { type: "chat.accepted", sessionId: "sess-A" });
    await new Promise((r) => setTimeout(r, 50));

    const aGotit = ca.got.some(
      (m) => (m as { type?: string; sessionId?: string }).sessionId === "sess-A",
    );
    const bGotit = cb.got.some(
      (m) => (m as { type?: string; sessionId?: string }).sessionId === "sess-A",
    );
    expect(aGotit).toBe(true);
    expect(bGotit).toBe(false); // B must NOT see A's reply

    ca.sock.close();
    cb.sock.close();
    await host.stop();
  });

  test("only human approvals reach paired sockets and push notifications", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-human-approvals-"));
    const devices = new TrustedDeviceStore(join(dir, "devices.json"));
    const device = devices.addDevice({ name: "Phone", secretHash: "secret" });
    const notices: string[] = [];
    const host = new RemoteHostManager({
      devices,
      onClientEvent() {},
      pushGateway: {
        notify: async (_kind: string, id: string) => {
          notices.push(id);
        },
      } as unknown as import("./push-gateway.js").MobilePushGateway,
    });
    const { url } = await host.start({ host: "127.0.0.1", port: 0 });
    const { WebSocket } = await import("ws");
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws");
    const approvals: string[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        ws.on("error", reject);
        ws.on("open", () =>
          ws.send(
            JSON.stringify({ type: "auth.device", deviceId: device.id, secretHash: "secret" }),
          ),
        );
        ws.on("message", (raw) => {
          const message = JSON.parse(String(raw));
          if (message.type === "auth.ok") {
            for (const toolName of [
              "__workspace_action__",
              "__browser_action__",
              "__panel_action__",
              "__ask_user__",
              "Edit",
            ])
              host.broadcastRaw(
                JSON.stringify({
                  method: "agent/approvalRequest",
                  params: { sessionId: "s", requestId: toolName, request: { toolName } },
                }),
              );
          } else if (message.method === "agent/approvalRequest") {
            approvals.push(message.params.requestId);
            if (message.params.requestId === "Edit") resolve();
          }
        });
      });
      expect(approvals).toEqual(["__ask_user__", "Edit"]);
      expect(notices.map((id) => JSON.parse(id)[1])).toEqual(approvals);
    } finally {
      ws.terminate();
      await host.stop();
    }
  });

  test("same-device sockets get distinct viewer identities and close independently", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const store = new TrustedDeviceStore(join(dir, "devices.json"));
    const device = store.addDevice({ name: "Phone", secretHash: "secret" });
    const clientEvents: Array<{ deviceId?: string; viewerId?: string; roomId?: string }> = [];
    let resolveClientEvents!: () => void;
    const bothClientEvents = new Promise<void>((resolve) => {
      resolveClientEvents = resolve;
    });
    const host = new RemoteHostManager({
      devices: store,
      roomCreate: true,
      onClientEvent: (event) => {
        clientEvents.push(event as { deviceId?: string; viewerId?: string; roomId?: string });
        if (clientEvents.length === 2) resolveClientEvents();
      },
    });
    const viewerOffline: Array<{ deviceId: string; viewerId: string }> = [];
    host.on("viewer-offline", (identity) => viewerOffline.push(identity));
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const wsUrl = `${started.url.replace(/^http/, "ws")}/ws`;
    const { WebSocket: WS } = await import("ws");

    const connect = () =>
      new Promise<import("ws").WebSocket>((resolve) => {
        const socket = new WS(wsUrl);
        socket.on("message", (raw) => {
          const event = JSON.parse(String(raw));
          if (event.type === "auth.ok") {
            expect(event.capabilities).toEqual({ roomCreate: 1 });
            resolve(socket);
          }
        });
        socket.on("open", () =>
          socket.send(
            JSON.stringify({
              type: "auth.device",
              deviceId: device.id,
              secretHash: "secret",
            }),
          ),
        );
      });

    const first = await connect();
    const second = await connect();
    try {
      first.send(JSON.stringify({ type: "room.open", roomId: "first" }));
      second.send(JSON.stringify({ type: "room.open", roomId: "second" }));
      await bothClientEvents;

      expect(clientEvents.map((event) => event.deviceId)).toEqual([device.id, device.id]);
      const firstViewerId = clientEvents.find((event) => event.roomId === "first")?.viewerId;
      const secondViewerId = clientEvents.find((event) => event.roomId === "second")?.viewerId;
      expect(typeof firstViewerId).toBe("string");
      expect(typeof secondViewerId).toBe("string");
      expect(firstViewerId).not.toBe(secondViewerId);
      const received: unknown[][] = [[], []];
      first.on("message", (raw) => received[0]!.push(JSON.parse(String(raw))));
      second.on("message", (raw) => received[1]!.push(JSON.parse(String(raw))));
      const selectedReply = {
        type: "permission.mode" as const,
        sessionId: "native",
        mode: "default" as const,
      };
      host.sendToViewer(firstViewerId!, selectedReply);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(received).toEqual([[selectedReply], []]);

      first.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(viewerOffline).toEqual([{ deviceId: device.id, viewerId: firstViewerId! }]);
      expect(host.onlineDeviceIds()).toEqual([device.id]);
      host.sendToViewer(firstViewerId!, selectedReply);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(received).toEqual([[selectedReply], []]);

      const slowClient = [
        ...(host as unknown as { wss: import("ws").WebSocketServer }).wss.clients,
      ][0]!;
      Object.defineProperty(slowClient, "bufferedAmount", {
        configurable: true,
        get: () => 4 * 1024 * 1024,
      });
      host.sendToViewer(secondViewerId!, selectedReply);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(viewerOffline).toEqual([
        { deviceId: device.id, viewerId: firstViewerId! },
        { deviceId: device.id, viewerId: secondViewerId! },
      ]);
    } finally {
      first.terminate();
      second.terminate();
      await host.stop();
    }
  });

  test.each([
    [
      "broadcast",
      (host: RemoteHostManager, _id: string, line: string) => host.broadcast(JSON.parse(line)),
    ],
    [
      "broadcastRaw",
      (host: RemoteHostManager, _id: string, line: string) => host.broadcastRaw(line),
    ],
    [
      "sendToDevice",
      (host: RemoteHostManager, id: string, line: string) =>
        host.sendToDevice(id, JSON.parse(line)),
    ],
    [
      "sendRawToDevice",
      (host: RemoteHostManager, id: string, line: string) => host.sendRawToDevice(id, line),
    ],
  ] as const)("%s retires a socket whose outbound backlog is full", async (_name, send) => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-backlog-"));
    const store = new TrustedDeviceStore(join(dir, "devices.json"));
    const device = store.addDevice({ name: "Phone", secretHash: "secret" });
    const host = new RemoteHostManager({ devices: store, onClientEvent: () => {} });
    const offline: string[] = [];
    host.on("device-offline", (deviceId: string) => offline.push(deviceId));
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const { WebSocket: WS } = await import("ws");
    const connect = () =>
      new Promise<import("ws").WebSocket>((resolve) => {
        const socket = new WS(`${started.url.replace(/^http/, "ws")}/ws`);
        socket.on("message", (raw) => {
          if (JSON.parse(String(raw)).type === "auth.ok") resolve(socket);
        });
        socket.on("open", () =>
          socket.send(
            JSON.stringify({ type: "auth.device", deviceId: device.id, secretHash: "secret" }),
          ),
        );
      });
    const slow = await connect();
    const healthy = await connect();
    try {
      const slowClosed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("slow socket stayed open")), 2_000);
        slow.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      const received: unknown[] = [];
      healthy.on("message", (raw) => received.push(JSON.parse(String(raw))));
      const slowServerSide = [
        ...(host as unknown as { wss: import("ws").WebSocketServer }).wss.clients,
      ][0]!;
      // A peer that stopped reading keeps its socket OPEN while the queue grows.
      Object.defineProperty(slowServerSide, "bufferedAmount", {
        configurable: true,
        get: () => 4 * 1024 * 1024,
      });
      const event = {
        method: "agent/streamEvent",
        params: { sessionId: "native", event: { type: "text_delta", text: "x" } },
      };
      send(host, device.id, JSON.stringify(event));
      await slowClosed;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(received).toEqual([event]);
      // The device stays online through its healthy socket.
      expect(host.onlineDeviceIds()).toEqual([device.id]);
      expect(offline).toEqual([]);
    } finally {
      slow.terminate();
      healthy.terminate();
      await host.stop();
    }
  });

  test("async dispatcher rejection becomes a socket error instead of an unhandled rejection", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const store = new TrustedDeviceStore(join(dir, "devices.json"));
    const device = store.addDevice({ name: "Phone", secretHash: "secret" });
    const host = new RemoteHostManager({
      devices: store,
      onClientEvent: async () => {
        await Promise.resolve();
        throw new Error("dispatcher failed");
      },
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const { WebSocket: WS } = await import("ws");
    const socket = new WS(`${started.url.replace(/^http/, "ws")}/ws`);
    const messages: Array<{ type?: string; message?: string }> = [];
    const failed = new Promise<void>((resolve) => {
      socket.on("message", (raw) => {
        const message = JSON.parse(String(raw)) as { type?: string; message?: string };
        messages.push(message);
        if (message.type === "auth.ok") {
          socket.send(JSON.stringify({ type: "room.projects" }));
        } else if (message.message === "Client event failed") {
          resolve();
        }
      });
    });
    socket.on("open", () =>
      socket.send(
        JSON.stringify({ type: "auth.device", deviceId: device.id, secretHash: "secret" }),
      ),
    );

    await failed;
    expect(messages.some((message) => message.message === "Client event failed")).toBe(true);
    socket.close();
    await host.stop();
  });

  test("resolveLanHost never returns loopback/link-local/VPN ranges", () => {
    const ip = resolveLanHost();
    // CI/sandbox may have no LAN interface → undefined is allowed.
    if (ip !== undefined) {
      expect(ip.startsWith("127.")).toBe(false);
      expect(ip.startsWith("169.254.")).toBe(false);
      expect(ip.startsWith("198.18.")).toBe(false);
    }
  });

  test("host 'lan' binds a non-loopback address when a LAN interface exists", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ host: "lan", port: 0 });
    // Either a real LAN IP, or the documented localhost fallback if none found.
    expect(started.url).toMatch(/^http:\/\/(\d{1,3}\.){3}\d{1,3}:\d+$/);
    const res = await fetch(`${started.url}/mobile`);
    expect(res.status).toBe(200);
    await host.stop();
  });

  // ── Tunnel mode ───────────────────────────────────────────────────────────

  test.each(["tunnel", "relay"] as const)(
    "%s mode without an account handoff refuses missing or uninitialized passcodes",
    async (mode) => {
      dir = mkdtempSync(join(tmpdir(), "remote-host-public-gate-"));
      const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
      const host = new RemoteHostManager({
        devices: new TrustedDeviceStore(join(dir, "devices.json")),
        onClientEvent: () => {},
      });
      try {
        for (const gate of [undefined, passcode]) {
          await expect(
            host.start({ mode, host: "127.0.0.1", port: 0, passcode: gate }),
          ).rejects.toThrow("requires an initialized access passcode");
          expect(host.status()).toBeUndefined();
        }
        passcode.set("configured-passcode");
        const started = await host.start({ mode, host: "127.0.0.1", port: 0, passcode });
        expect((await fetch(started.url + "/health")).status).toBe(401);
        expect(
          (
            await fetch(started.url + "/health", {
              headers: { "X-Access-Passcode": "configured-passcode" },
            })
          ).status,
        ).toBe(200);
      } finally {
        await host.stop();
      }
    },
  );

  test("mode 'tunnel' binds 127.0.0.1 (never a LAN address)", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("correct");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });
    const started = await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    expect(started.host).toBe("127.0.0.1");
    expect(started.url).toStartWith("http://127.0.0.1:");
    await host.stop();
  });

  test("tunnel mode: /mobile without a credential is gated (401)", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("correct");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });
    const started = await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    const res = await fetch(`${started.url}/mobile`);
    expect(res.status).toBe(401);
    await host.stop();
  });

  test("tunnel mode gates upload PUTs before the upload service", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("correct");
    const uploads = new MobileUploadService({
      rootDir: join(dir, "uploads"),
      cleanupIntervalMs: 0,
    });
    const ticket = uploads.begin("device-1", {
      clientId: "client-1",
      name: "photo.png",
      mime: "image/png",
      size: 4,
    });
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      uploads,
    });
    const started = await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    const response = await fetch(`${started.url}${ticket.putUrl}`, {
      method: "PUT",
      headers: { "content-type": "image/png" },
      body: new Uint8Array(4),
    });
    expect(response.status).toBe(401);
    expect(() => uploads.claim("device-1", ticket.uploadId)).toThrow(/not ready/i);
    await host.stop();
    await uploads.dispose();
  });

  test("tunnel mode: correct passcode query passes the gate and serves HTML", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("correct");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    const res = await fetch(`${started.url}/mobile?passcode=correct`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('id="app"');
    await host.stop();
  });

  test("tunnel mode: WS upgrade without a credential is rejected", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("correct");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });
    const started = await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    const wsUrl = `${started.url.replace(/^http/, "ws")}/ws`;
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        ws.close();
        resolve(0); // unexpectedly opened
      };
      ws.onerror = () => resolve(-1);
      ws.onclose = (e) => resolve(e.code);
    });
    expect(code).not.toBe(0);
    await host.stop();
  });

  test("setPublicBaseUrl makes createPairingUrl use the tunnel domain", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const passcode = new AccessPasscode({ filePath: join(dir, "access.json") });
    passcode.set("correct");
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
    });
    await host.start({ mode: "tunnel", host: "lan", port: 0, passcode });
    host.setPublicBaseUrl("https://foo-bar.trycloudflare.com");
    const pairing = host.createPairingUrl();
    expect(pairing.url).toStartWith("https://foo-bar.trycloudflare.com/mobile?pairing=");
    await host.stop();
  });

  test("lan mode (no passcode) serves /mobile with no gate (regression)", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const res = await fetch(`${started.url}/mobile`);
    expect(res.status).toBe(200);
    await host.stop();
  });

  test("static serve blocks path traversal out of out/mobile", async () => {
    dir = mkdtempSync(join(tmpdir(), "remote-host-"));
    const host = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent: () => {},
      mobileRootDir: mobileFixture(dir),
    });
    const started = await host.start({ host: "127.0.0.1", port: 0 });
    const res = await fetch(`${started.url}/mobile/../../devices.json`);
    // The path is normalized by fetch/url, but the server's resolveSafe also
    // rejects any escape → never leak a sibling file.
    expect(res.status).not.toBe(200);
    await host.stop();
  });
});

test("capabilities are negotiated on first pairing and auth only by enabled hosts; retired history options advertise nothing", async () => {
  dir = mkdtempSync(join(tmpdir(), "mobile-recovery-capability-"));
  for (const [nativeModelSelection, ccRoomModelSelection, roomCreate] of [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, true],
  ]) {
    const devices = new TrustedDeviceStore(
      join(dir, `devices-${nativeModelSelection}-${ccRoomModelSelection}-${roomCreate}.json`),
    );
    const host = new RemoteHostManager({
      devices,
      // Retired phone history options: an old caller passing them gains nothing.
      outputJournal: true,
      legacyBasePages: true,
      outputJournalPageFrames: 2048,
      historyView: true,
      nativeModelSelection,
      ccRoomModelSelection,
      roomCreate,
      onClientEvent() {},
    } as any);
    await host.start({ host: "127.0.0.1", port: 0 });
    try {
      const pairing = host.createPairingUrl();
      const paired = host.handleClientEvent({
        type: "pair.complete",
        token: pairing.token,
        name: "Phone",
        secretHash: "synthetic",
      });
      expect(paired?.type).toBe("pair.ok");
      if (paired?.type !== "pair.ok") throw new Error("pairing failed");
      const authenticated = host.handleClientEvent({
        type: "auth.device",
        deviceId: paired.device.id,
        secretHash: "synthetic",
      });
      expect(authenticated?.type).toBe("auth.ok");
      if (authenticated?.type !== "auth.ok") throw new Error("auth failed");
      expect(paired.capabilities).toEqual(
        nativeModelSelection || ccRoomModelSelection || roomCreate
          ? {
              ...(nativeModelSelection ? { nativeModelSelection: 1 } : {}),
              ...(ccRoomModelSelection ? { ccRoomModelSelection: 1 } : {}),
              ...(roomCreate ? { roomCreate: 1 } : {}),
            }
          : undefined,
      );
      expect(authenticated.capabilities).toEqual(paired.capabilities);
    } finally {
      await host.stop();
    }
  }
});

test("client events pass the real WebSocket validator with socket-owned identities", async () => {
  dir = mkdtempSync(join(tmpdir(), "mobile-event-transport-"));
  const devices = new TrustedDeviceStore(join(dir, "devices.json"));
  const device = devices.addDevice({ name: "fixture", secretHash: "synthetic" });
  const events: any[] = [];
  let delivered!: () => void;
  const delivery = new Promise<void>((resolve) => {
    delivered = resolve;
  });
  const host = new RemoteHostManager({
    devices,
    onClientEvent(event: unknown) {
      events.push(event);
      delivered();
    },
  } as any);
  const started = await host.start({ host: "127.0.0.1", port: 0 });
  const { WebSocket: WS } = await import("ws");
  const socket = new WS(started.url.replace(/^http/, "ws") + "/ws");
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.on("message", (raw) => {
        if (JSON.parse(String(raw)).type === "auth.ok") resolve();
      });
      socket.once("open", () =>
        socket.send(
          JSON.stringify({ type: "auth.device", deviceId: device.id, secretHash: "synthetic" }),
        ),
      );
    });
    socket.send(
      JSON.stringify({
        type: "session.subagentControl",
        action: "stop",
        parentSessionId: "root",
        attempt: "a".repeat(36),
        sessionId: "native",
        requestId: "children",
        deviceId: "spoofed",
        viewerId: "spoofed",
      }),
    );
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        delivery,
        new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error("request was not dispatched")), 1000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "session.subagentControl",
      action: "stop",
      parentSessionId: "root",
      attempt: "a".repeat(36),
      requestId: "children",
      deviceId: device.id,
    });
    expect(events[0].viewerId).not.toBe("spoofed");
    expect(typeof events[0].viewerId).toBe("string");
  } finally {
    socket.close();
    await host.stop();
  }
});

test("Goal controls are advertised on pairing and auth only after the handler is installed", async () => {
  dir = mkdtempSync(join(tmpdir(), "mobile-goal-capability-"));
  const host = new RemoteHostManager({
    devices: new TrustedDeviceStore(join(dir, "devices.json")),
    onClientEvent() {},
  });
  await host.start({ host: "127.0.0.1", port: 0 });
  try {
    for (const installed of [false, true]) {
      if (installed) host.advertiseGoalControls();
      const pairing = host.createPairingUrl();
      const paired = host.handleClientEvent({
        type: "pair.complete",
        token: pairing.token,
        name: "Goal fixture",
        secretHash: "synthetic",
      });
      if (paired?.type !== "pair.ok") throw new Error("pairing failed");
      const authenticated = host.handleClientEvent({
        type: "auth.device",
        deviceId: paired.device.id,
        secretHash: "synthetic",
      });
      if (authenticated?.type !== "auth.ok") throw new Error("auth failed");
      expect(paired.capabilities?.goalControls).toBe(installed ? 1 : undefined);
      expect(authenticated.capabilities?.goalControls).toBe(installed ? 1 : undefined);
    }
  } finally {
    await host.stop();
  }
});

test("a phone socket checks Host replies and retires pending reads on same-device auth", async () => {
  dir = mkdtempSync(join(tmpdir(), "session-reader-"));
  const devices = new TrustedDeviceStore(join(dir, "devices.json"));
  const device = devices.addDevice({ name: "phone", secretHash: "synthetic" });
  const hostId = "fixture";
  const projects = "session-v2/projects/list";
  const hello = {
    sessionVersion: 3,
    hostId,
    capabilities: { methods: [projects], maxTurnsPage: 100, maxItemsPage: 200, push: false },
  };
  const pending = Promise.withResolvers<AbortSignal>();
  const resumed = Promise.withResolvers<void>();
  const calls: string[] = [];
  let result: unknown;
  const host = new RemoteHostManager({
    devices,
    onClientEvent: () => {
      throw Error("Unexpected fallback");
    },
    sessionRead: {
      hostId: async () => hostId,
      async read(request, signal) {
        calls.push(request.method);
        if (request.method === projects && !result) {
          pending.resolve(signal);
          await resumed.promise;
          return { result: { hostId, projects: [] } };
        }
        return { result };
      },
    },
  });
  const started = await host.start({ host: "127.0.0.1", port: 0 });
  const { WebSocket: WS } = await import("ws");
  const socket = new WS(started.url.replace("http:", "ws:") + "/ws");
  const auth = { type: "auth.device", deviceId: device.id, secretHash: "synthetic" };
  const exchange = (event: object) =>
    new Promise<Record<string, any>>((resolve) => {
      socket.once("message", (raw) => resolve(JSON.parse(String(raw))));
      socket.send(JSON.stringify(event));
    });
  const init = {
    type: "session.v2.read",
    requestId: "init",
    method: "initialize",
    params: { sessionVersions: [3] },
  };
  const read = { ...init, requestId: "read", method: projects, params: { hostId } };
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    expect((await exchange(auth)).type).toBe("auth.ok");
    for (result of [
      { ...hello, extra: true },
      { ...hello, hostId: "another" },
      { ...hello, sessionVersion: 2, capabilities: { methods: [projects], maxPageFrames: 64 } },
    ]) {
      expect((await exchange(init)).error.code).toBe(-32603);
      expect((await exchange(read)).error.code).toBe(-32600);
    }
    result = hello;
    expect((await exchange(init)).result).toEqual(hello);
    expect((await exchange({ ...read, method: "session-v2/sessions/list" })).error.code).toBe(
      -32601,
    );
    expect((await exchange({ ...read, method: "session-v2/sessions/open" })).error.code).toBe(
      -32601,
    );
    expect(calls).toEqual(Array(4).fill("initialize"));
    result = { hostId, projects: [], extra: true };
    expect((await exchange(read)).error.code).toBe(-32603);
    result = undefined;
    socket.send(JSON.stringify(read));
    const signal = await pending.promise;
    expect((await exchange(auth)).type).toBe("auth.ok");
    expect(signal.aborted).toBe(true);
    resumed.resolve();
    expect(await exchange(read)).toMatchObject({ requestId: "read", error: { code: -32600 } });
  } finally {
    resumed.resolve();
    socket.terminate();
    await host.stop();
  }
});

test("composer is opt-in on real socket auth, with Host-owned identity for work and room requests", async () => {
  dir = mkdtempSync(join(tmpdir(), "composer-socket-"));
  const devices = new TrustedDeviceStore(join(dir, "devices.json"));
  const device = devices.addDevice({ name: "local", secretHash: "synthetic" });
  const host = new RemoteHostManager({
    devices,
    composer: true,
    roomRecovery: true,
    onClientEvent: (event, ws) => ws.send(JSON.stringify(event)),
  });
  const started = await host.start({ host: "127.0.0.1", port: 0 });
  const { WebSocket: WS } = await import("ws");
  const socket = new WS(started.url.replace(/^http/, "ws") + "/ws");
  const exchange = (event: unknown) =>
    new Promise<Record<string, unknown>>((resolve) => {
      socket.once("message", (raw) => resolve(JSON.parse(String(raw))));
      socket.send(JSON.stringify(event));
    });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    expect(
      await exchange({ type: "auth.device", deviceId: device.id, secretHash: "synthetic" }),
    ).toMatchObject({ type: "auth.ok", capabilities: { composer: 1, roomRecovery: 1 } });
    const check = {
      type: "room.check",
      requestId: "probe",
      roomId: "room",
      sessionId: "thread",
      input: { clientMessageId: "input", text: "same" },
    };
    const modern = { ...check, type: "session-v2/rooms/check", deviceId: device.id };
    expect(await exchange(check)).toMatchObject(modern);
    expect(await exchange({ ...check, type: modern.type })).toMatchObject({ type: "error" });
    const broadcast = () => {
      const response = new Promise<unknown>((resolve) =>
        socket.once("message", (raw) => resolve(JSON.parse(String(raw)))),
      );
      host.broadcastRaw(JSON.stringify({ type: "session-v2/rooms/list/ok", rooms: [] }));
      return response;
    };
    expect(await broadcast()).toEqual({ type: "room.list.ok", rooms: [] });
    expect(await exchange({
      type: "auth.device", deviceId: device.id, secretHash: "synthetic", sessionRooms: 1,
    })).toMatchObject({ type: "auth.ok", sessionRooms: 1 });
    expect(await exchange(check)).toMatchObject({ type: "error" });
    expect(await exchange({ ...check, type: modern.type })).toMatchObject(modern);
    expect(await broadcast()).toEqual({ type: "session-v2/rooms/list/ok", rooms: [] });
    check.type = modern.type;
    expect(await exchange({ ...check, queue: true })).toMatchObject({ type: "error" });
    expect(await exchange({ ...check, deviceId: "other" })).toMatchObject({ type: "error" });
    const upload = {
      type: "attachment.upload.begin",
      clientId: "p",
      name: "p.png",
      size: 68,
      mime: "image/png",
      roomInput: { roomId: "room", inputId: "input", sessionId: "thread" },
    };
    expect(await exchange(upload)).toMatchObject({ ...upload, deviceId: device.id });
    expect(await exchange({ ...upload, roomInput: { roomId: "r" } })).toMatchObject({
      type: "error",
    });
    const read = { type: "composer.read", target: { kind: "work", id: "s" }, requestId: "read" };
    const result = await exchange(read);
    expect(result).toMatchObject({ ...read, deviceId: device.id });
    expect(typeof result.viewerId).toBe("string");
    expect(await exchange({ ...read, viewerId: "spoofed" })).toMatchObject({ type: "error" });
    for (const kind of ["codex", "claude-code"]) {
      const change = {
        type: "composer.setMode",
        mode: "bypassPermissions",
        revision: "f".repeat(64),
        requestId: kind,
        target: { kind, id: "room", sessionId: "thread" },
      };
      expect(await exchange(change)).toMatchObject({ type: "error" });
      expect(await exchange({ ...change, confirmed: true })).toMatchObject({
        ...change,
        viewerId: result.viewerId,
        deviceId: device.id,
      });
    }
  } finally {
    socket.close();
    await host.stop();
  }
});
