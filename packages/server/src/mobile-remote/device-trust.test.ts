import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createDesktopWebApi } from "../desktop-web/http-api.js";
import type { AccountRelayBinding } from "./account-relay-access.js";
import { MobileUploadService } from "./mobile-upload-service.js";
import { RemoteHostManager } from "./remote-host-manager.js";
import { TrustedDeviceStore } from "./trusted-device-store.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The permission bits below stand in for a full or failing disk. */
const canLockDisk = process.platform !== "win32" && process.getuid?.() !== 0;
const ORIGIN = "https://computer.example.test";
type Reply = Record<string, any>;

/** One computer: real device store, uploads and Web API behind its real entrance. */
async function computer(mode: "lan" | "relay") {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-device-trust-"));
  // The store lives one level down: its lock is taken in `data`, so closing that fails every save.
  const data = join(dir, "data");
  const store = join(data, "mobile-remote");
  mkdirSync(store, { recursive: true });
  const disk = (state: "ok" | "full" | "unreadable") =>
    chmodSync(data, { ok: 0o700, full: 0o500, unreadable: 0 }[state]);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const uploads = new MobileUploadService({ rootDir: join(dir, "uploads"), cleanupIntervalMs: 0 });
  cleanups.push(() => uploads.dispose());
  await uploads.ready();

  let remote!: RemoteHostManager;
  let devices!: TrustedDeviceStore;
  let origin = "";
  let handoffs = 0;
  const start = async () => {
    devices = new TrustedDeviceStore(join(store, "devices.json"));
    remote = new RemoteHostManager({
      devices,
      uploads,
      onClientEvent() {},
      webApi: createDesktopWebApi({
        devices,
        dataDir: join(dir, "web"),
        sessionRootDir: join(dir, "sessions"),
        resolveWorkspace: () => undefined,
        withConfigurationMutation: (_cwd, write) => write(),
        isRunning: () => false,
      }),
    });
    remote.setAccountRelayAccess({
      hostId: "host-a",
      environmentId: "env-a",
      accountId: "account-a",
      listProjects: async () => [],
      // The relay names the authorization; the handoff only carries its name here.
      redeem: async (handoff): Promise<AccountRelayBinding> => {
        const [client, authorizationId] = handoff.split("_");
        return {
          authorizationId: authorizationId!,
          authorizationKind: "passkey-remote",
          sourceKind: "browser",
          ...(client === "native" ? { clientKind: "native-app" } : {}),
          accountId: "account-a",
          rootSessionId: "root-session-a",
          hostId: "host-a",
          environmentId: "env-a",
          leaseId: handoff,
          expiresAt: Date.now() + 60_000,
        };
      },
    });
    origin = (await remote.start({ host: "127.0.0.1", port: 0, mode })).url;
    if (mode === "relay") remote.setPublicBaseUrl(ORIGIN);
  };
  await start();
  cleanups.push(
    () => remote.stop(),
    () => disk("ok"),
  );

  const entrance = mode === "relay" ? { Host: new URL(ORIGIN).host } : {};
  const post = (path: string, body: object, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; body: Reply; cookie: string }>((resolve, reject) => {
      const request = httpRequest(
        origin + path,
        {
          method: "POST",
          headers: { ...entrance, ...headers, "content-type": "application/json" },
        },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode!,
              body: JSON.parse(text),
              cookie: response.headers["set-cookie"]?.[0]?.split(";", 1)[0] ?? "",
            }),
          );
        },
      );
      request.on("error", reject);
      request.end(JSON.stringify(body));
    });

  return {
    disk,
    store,
    uploads,
    get remote() {
      return remote;
    },
    get devices() {
      return devices;
    },
    async restart() {
      await remote.stop();
      await start();
    },
    /** One socket of a phone: its first answer, or `undefined` when it was only closed. */
    async connect(credential: object, headers: Record<string, string> = {}) {
      const socket = new WebSocket(origin.replace("http", "ws") + "/ws", {
        headers: { ...entrance, ...headers },
      });
      cleanups.push(() => socket.terminate());
      const closed = new Promise<number>((resolve) => socket.on("close", resolve));
      const reply = await new Promise<Reply | undefined>((resolve) => {
        socket.on("error", () => {});
        socket.on("close", () => resolve(undefined));
        socket.once("message", (raw) => resolve(JSON.parse(String(raw))));
        socket.once("open", () =>
          socket.send(JSON.stringify({ type: "auth.device", ...credential })),
        );
      });
      return { reply, closed };
    },
    /** What the relay forwards when a phone continues or renews one authorization. */
    signIn: (authorization: string, client: "native" | "browser" = "native") =>
      post(
        `/api/v1/relay/session${client === "native" ? "/native" : ""}`,
        { handoff: `${client}_${authorization}_${++handoffs}_`.padEnd(43, "x") },
        client === "native" ? {} : { Origin: ORIGIN },
      ),
    webLogin: (credential: object) =>
      post("/api/v1/desktop/session", credential, { Origin: origin }),
    signedIn: async (cookie: string) =>
      (
        (await (await fetch(origin + "/api/v1/auth/status", { headers: { cookie } })).json()) as {
          authenticated: boolean;
        }
      ).authenticated,
    beginUpload: (deviceId: string) =>
      uploads.begin(deviceId, { clientId: "a", name: "a.png", mime: "image/png", size: 4 }),
    pair() {
      const secretHash = "synthetic-pairing-secret";
      const { id: deviceId } = devices.addDevice({ name: "Phone", secretHash });
      return { deviceId, secretHash };
    },
  };
}

test.each(["native", "browser"] as const)(
  "an account phone deleted on the computer stays out with that sign-in (%s)",
  async (client) => {
    const host = await computer("relay");
    const first = await host.signIn("signin-a", client);
    expect(first.status).toBe(200);
    const phone = await host.connect(
      first.body,
      client === "native"
        ? { "X-CodeShell-Host-Access": first.body.hostAccessToken }
        : { Cookie: first.cookie, Origin: ORIGIN },
    );
    expect(phone.reply?.type).toBe("auth.ok");

    expect(host.remote.endDevice(first.body.deviceId, "remove")).toEqual({ saved: true });
    await phone.closed;
    expect(() => host.beginUpload(first.body.deviceId)).toThrow(/revoked/);

    // The relay still vouches for the sign-in; only this computer knows it was deleted.
    const refused = { status: 503, body: { authorizationRemoved: true } };
    expect(await host.signIn("signin-a", client)).toMatchObject(refused);
    await host.restart();
    expect(await host.signIn("signin-a", client)).toMatchObject(refused);
    expect(host.devices.listDevices()).toEqual([]);

    // Verifying again is a new authorization, and works.
    expect((await host.signIn("signin-b", client)).status).toBe(200);
  },
);

test("a phone is not told that it was deleted when the computer cannot check", async () => {
  const host = await computer("relay");
  const list = join(host.store, "devices.removed-authorizations.json");
  writeFileSync(list, "{not a list");
  const { status, body } = await host.signIn("signin-a");
  expect(status).toBe(503);
  expect(body.authorizationRemoved).toBeUndefined();
  rmSync(list);
  expect((await host.signIn("signin-a")).status).toBe(200);
});

test.skipIf(!canLockDisk)(
  "a paired phone deleted while the disk is full is cut off at once, and the deletion can be retried",
  async () => {
    const host = await computer("lan");
    const credential = host.pair();
    const { deviceId } = credential;
    const phone = await host.connect(credential);
    expect(phone.reply?.type).toBe("auth.ok");
    const { cookie } = await host.webLogin(credential);
    expect(await host.signedIn(cookie)).toBe(true);
    host.beginUpload(deviceId);

    host.disk("full");
    expect(host.remote.endDevice(deviceId, "remove")).toEqual({ saved: false });
    await phone.closed;
    const refused = async () => {
      expect((await host.connect(credential)).reply).toMatchObject({
        type: "auth.failed",
        revoked: true,
      });
      expect(await host.signedIn(cookie)).toBe(false);
      expect((await host.webLogin(credential)).status).toBe(401);
      expect(() => host.beginUpload(deviceId)).toThrow(/revoked/);
    };
    await refused();
    // Still listed, so that the person can try again.
    expect(host.devices.listDevices()).toMatchObject([
      { id: deviceId, revokedAt: expect.any(Number) },
    ]);

    host.disk("ok");
    await refused();
    expect(host.remote.endDevice(deviceId, "remove")).toEqual({ saved: true });
    expect(host.devices.listDevices()).toEqual([]);
    await host.restart();
    expect((await host.connect(credential)).reply).toMatchObject({ revoked: true });
  },
);

test.skipIf(!canLockDisk)(
  "an account phone deleted while the disk is full is refused at once, and the deletion can be retried",
  async () => {
    const host = await computer("relay");
    const { body } = await host.signIn("signin-a");
    const phone = await host.connect(body, { "X-CodeShell-Host-Access": body.hostAccessToken });

    host.disk("full");
    expect(host.remote.endDevice(body.deviceId, "remove")).toEqual({ saved: false });
    await phone.closed;
    const refused = { status: 503, body: { authorizationRemoved: true } };
    expect(await host.signIn("signin-a")).toMatchObject(refused);
    expect(host.devices.listDevices()).toMatchObject([
      { id: body.deviceId, revokedAt: expect.any(Number) },
    ]);

    host.disk("ok");
    expect(await host.signIn("signin-a")).toMatchObject(refused);
    expect(host.remote.endDevice(body.deviceId, "remove")).toEqual({ saved: true });
    expect(host.devices.listDevices()).toEqual([]);
    await host.restart();
    expect(await host.signIn("signin-a")).toMatchObject(refused);
  },
);

test.skipIf(!canLockDisk)(
  "a paired phone still gets in while the disk is full, and tries later while it cannot be read",
  async () => {
    const host = await computer("lan");
    const credential = host.pair();

    host.disk("full");
    expect((await host.connect(credential)).reply).toMatchObject({
      type: "auth.ok",
      device: { id: credential.deviceId },
    });
    expect((await host.webLogin(credential)).status).toBe(200);

    // Phones drop their pairing when they hear "auth.failed", and retry when they are closed.
    host.disk("unreadable");
    const unknown = await host.connect(credential);
    expect(unknown.reply).toBeUndefined();
    expect(await unknown.closed).toBe(1013);
    expect((await host.webLogin(credential)).status).toBe(500);

    host.disk("ok");
    expect((await host.connect(credential)).reply?.type).toBe("auth.ok");
    expect((await host.connect({ ...credential, secretHash: "another" })).reply).toMatchObject({
      type: "auth.failed",
      revoked: true,
    });
  },
);

test("a linked pairing requires a synchronized grant even after restarting, without disabling independent QR devices", () => {
  const dir = mkdtempSync(join(tmpdir(), "pairing-grant-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "devices.json");
  const first = new TrustedDeviceStore(file);
  const paired = first.addDevice({ name: "Phone", secretHash: "secret" });
  const other = first.addDevice({ name: "Other", secretHash: "independent" });
  const grant = "c248b2d8-a01f-4ab7-8802-57f213eb0854";
  expect(() => first.link(paired.id, grant)).toThrow();
  first.setGatewayCheck((id) => id === grant);
  first.link(paired.id, grant);
  expect(() => first.link(paired.id, grant)).toThrow();
  expect(first.authenticate(paired.id, "secret")?.id).toBe(paired.id);
  const restarted = new TrustedDeviceStore(file);
  expect(restarted.authenticate(paired.id, "secret")).toBeUndefined();
  expect(restarted.authenticate(other.id, "independent")?.id).toBe(other.id);
  restarted.setGatewayCheck((id) => id === grant);
  expect(restarted.authenticate(paired.id, "secret")?.id).toBe(paired.id);
  restarted.setGatewayCheck(() => false);
  expect(restarted.authenticate(paired.id, "secret")).toBeUndefined();
});

test("offline access is manageable after restart without admitting a visitor", () => {
  const dir = mkdtempSync(join(tmpdir(), "offline-approval-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "devices.json"),
    id = "gw." + "x".repeat(43);
  const devices = new TrustedDeviceStore(file);
  writeFileSync(
    join(dir, "gateway-access.json"),
    JSON.stringify({
      access: [
        {
          name: "Alice",
          localId: id,
          authorizationId: "approval",
          expiresAt: Date.now() + 86400000,
        },
      ],
    }),
  );
  expect(devices.listWithGatewayPermissions(dir)[0]?.name).toBe("Alice");
  expect(devices.listDevices()).toEqual([]);
  expect(devices.authenticate(id, "")).toBeUndefined();
  devices.remove(id);
  expect(new TrustedDeviceStore(file).listWithGatewayPermissions(dir)).toEqual([]);
});
