import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeAccountRelay } from "../apps/mobile/src/account-relay";
import { resumeNativeRelay, takeRelayCredential } from "../apps/mobile/src/relay-session";
import { loadAccountRelayCredential } from "../packages/web/src/lib/accountRelaySession";
import { configureRemotePlatform, remotePlatform } from "../packages/web/src/lib/platform";
import {
  classifyReclaimFailure,
  forgetsRememberedPasscode,
} from "../apps/mobile/src/remembered-reclaim";
import { RemoteHostManager } from "../packages/server/src/mobile-remote/remote-host-manager";
import { TrustedDeviceStore } from "../packages/server/src/mobile-remote/trusted-device-store";
import { accountRelayBootstrap } from "../packages/web/src/lib/accountRelayBootstrap";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const origin = "https://computer.example.test";
const opaque = (name: string) => name.padEnd(43, "x");
const signal = new AbortController().signal;

/** A real computer behind a stand-in relay, which vouches for one sign-in of this phone. */
async function computer() {
  const dir = mkdtempSync(join(tmpdir(), "codeshell-account-phone-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let remote: RemoteHostManager | undefined;
  let port = 0;
  let handoffs = 0;
  let cookie = "";
  const requests: string[] = [];
  const start = async () => {
    remote = new RemoteHostManager({
      devices: new TrustedDeviceStore(join(dir, "devices.json")),
      onClientEvent() {},
    });
    remote.setAccountRelayAccess({
      hostId: "host-1",
      environmentId: "env-1",
      accountId: "account-1",
      listProjects: async () => [],
      redeem: async (handoff) => ({
        authorizationId: "sign-in-1",
        authorizationKind: "passkey-remote",
        sourceKind: "browser",
        ...(handoff.startsWith("native") ? { clientKind: "native-app" as const } : {}),
        accountId: "account-1",
        rootSessionId: "root-1",
        hostId: "host-1",
        environmentId: "env-1",
        leaseId: handoff,
        expiresAt: Date.now() + 300_000,
      }),
    });
    ({ port } = await remote.start({ host: "127.0.0.1", port: 0, mode: "relay" }));
    remote.setPublicBaseUrl(origin);
  };
  const stop = async () => {
    await remote?.stop();
    remote = undefined;
  };
  await start();
  cleanups.push(stop);

  const relay = async (path: string, init: RequestInit = {}): Promise<Response> => {
    requests.push(path);
    const native = path.includes("native") ? "native" : "browser";
    const handoff = () => ({
      handoff: opaque(`${native}${++handoffs}`),
      expiresAt: Date.now() + 300_000,
    });
    if (path === "/__relay/claim/native")
      return Response.json({ relayAccessToken: opaque("t"), next: "/mobile", ...handoff() });
    if (path.startsWith("/__relay/") && path.endsWith("/resume")) return Response.json(handoff());
    if (!remote) return Response.json({ error: "computer_offline" }, { status: 503 });
    const headers = Object.fromEntries(new Headers(init.headers));
    if (!headers["x-codeshell-relay-access"]) Object.assign(headers, { origin, cookie });
    return new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path,
          method: init.method ?? "GET",
          headers: { ...headers, host: new URL(origin).host },
        },
        (response) => {
          cookie = response.headers["set-cookie"]?.[0]?.split(";", 1)[0] ?? cookie;
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () =>
            resolve(
              new Response(text, {
                status: response.statusCode,
                headers: { "content-type": response.headers["content-type"] ?? "" },
              }),
            ),
          );
        },
      );
      request.on("error", reject);
      request.end(init.body as string | undefined);
    });
  };
  return {
    start,
    stop,
    requests,
    relay: relay as typeof fetch,
    remove: (deviceId: string) => remote!.endDevice(deviceId, "remove"),
  };
}

/** The phone App with a link sign-in to that computer. */
async function linkedPhone(relay: typeof fetch) {
  const original = globalThis.fetch;
  cleanups.push(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const target = new URL(url);
    if (target.origin !== origin) throw new Error("Unexpected request");
    return relay(target.pathname + target.search, init);
  }) as typeof fetch;
  let saved: string | null = null;
  const phone = new NativeAccountRelay(origin, {
    read: async () => saved,
    save: async (token) => void (saved = token),
    clear: async () => void (saved = null),
  });
  await phone.initialize(opaque("ticket"));
  return phone;
}

async function credential(phone: NativeAccountRelay) {
  const result = await phone.load(signal, false);
  if (result.kind !== "ready") throw new Error("Expected a credential, got " + result.kind);
  return result.credential;
}

test("after the computer restarted, the phone's next reconnect has a grant that it accepts", async () => {
  const host = await computer();
  const phone = await linkedPhone(host.relay);
  const before = await credential(phone);
  // The grant is reused for as long as the computer knows it.
  expect(await credential(phone)).toEqual(before);
  expect(host.requests.filter((path) => path.endsWith("/resume"))).toEqual([]);

  await host.stop();
  await host.start();
  const after = await credential(phone);
  expect(after.secretHash).not.toBe(before.secretHash);
  expect((await phone.fetch("/health")).status).toBe(200);
  // The same sign-in is still the same phone.
  expect(after.deviceId).toBe(before.deviceId);
});

test("an offline computer never makes the phone ask the relay for another grant", async () => {
  const host = await computer();
  const phone = await linkedPhone(host.relay);
  await credential(phone);
  await host.stop();
  for (let i = 0; i < 3; i++) expect(await phone.load(signal, false)).toEqual({ kind: "retry" });
  expect(host.requests.filter((path) => path.endsWith("/resume"))).toEqual([]);
  await host.start();
  await credential(phone);
  expect(host.requests.filter((path) => path.endsWith("/resume"))).toHaveLength(1);
});

test("a phone deleted on the computer has to verify again", async () => {
  const host = await computer();
  const phone = await linkedPhone(host.relay);
  expect(host.remove((await credential(phone)).deviceId)).toEqual({ saved: true });
  const removed = { kind: "expired", removed: true };
  expect(await phone.load(signal, false)).toMatchObject(removed);
  // Restarting either side does not bring it back.
  await host.stop();
  await host.start();
  expect(await phone.load(signal, false)).toMatchObject(removed);
});

test("a computer opened from the account list also tells a deleted phone to verify again", async () => {
  const host = await computer();
  const listed = {
    name: "Computer",
    online: true,
    revoked: false,
    hostId: "host-1",
    environmentId: "env-1",
    publicOrigin: origin,
  };
  const target = await resumeNativeRelay(listed, host.relay, signal);
  if (!target) throw new Error("Expected the computer to resume");
  expect(target).toMatchObject({ origin });
  const previous = remotePlatform();
  try {
    configureRemotePlatform({
      ...previous,
      requireAccountRelay: true,
      takeInitialRelayCredential: () => takeRelayCredential(target),
      fetch: host.relay,
    });
    const initial = await loadAccountRelayCredential(signal);
    expect(host.requests).toEqual(["/__relay/session/resume", "/api/v1/relay/session"]);
    const next = await loadAccountRelayCredential(signal);
    expect(next).toMatchObject(initial!);
    expect(host.requests.filter((p) => p === "/api/v1/relay/session")).toHaveLength(2);
  } finally {
    configureRemotePlatform(previous);
  }
  const connected = await accountRelayBootstrap(signal, false, true, host.relay);
  if (connected.kind !== "ready") throw new Error("Expected a credential");
  host.remove(connected.credential.deviceId);

  // The running connection, then the App opened again.
  expect(await accountRelayBootstrap(signal, false, true, host.relay)).toMatchObject({
    kind: "expired",
    removed: true,
  });
  const refusal = await resumeNativeRelay(listed, host.relay, signal).catch((error) => error);
  expect(classifyReclaimFailure(refusal)).toEqual({ outcome: "rejected", reason: "phone_removed" });
  // It must not come back with a saved passcode either.
  expect(forgetsRememberedPasscode(refusal)).toBe(true);
});
