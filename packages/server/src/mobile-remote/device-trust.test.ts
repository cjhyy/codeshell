import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
