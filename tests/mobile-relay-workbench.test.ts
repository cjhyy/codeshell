import { describe, expect, test } from "bun:test";
import {
  claimNativeRelay,
  resumeNativeRelay,
  takeRelayCredential,
} from "../apps/mobile/src/relay-session";
import { classifyReclaimFailure } from "../apps/mobile/src/remembered-reclaim";
import { accountRelayBootstrap } from "../packages/web/src/lib/accountRelayBootstrap";

const host = {
  name: "Office Mac",
  online: true,
  revoked: false,
  hostId: "host-1",
  environmentId: "env-1",
  publicOrigin: "https://office.example.test",
};
const ticket = "a".repeat(43);
const handoff = "b".repeat(43);
const claimURL = host.publicOrigin + "/__relay/claim#" + ticket;
const signal = new AbortController().signal;
function fixture(outer: object = {}, inner: object = {}) {
  const requests: Array<{ path: string; init?: RequestInit }> = [];
  const expiresAt = Date.now() + 300_000;
  const credential = {
    hostId: host.hostId,
    environmentId: host.environmentId,
    secretHash: "c".repeat(43),
    deviceId: "ephemeral-1",
    expiresAt,
  };
  const request = (async (path: string, init?: RequestInit) => {
    requests.push({ path, init });
    if (path === "/__relay/claim") return Response.json({ handoff, expiresAt, ...outer });
    if (path === "/api/v1/relay/session")
      return Response.json({ active: true, ...credential, ...inner });
    throw Error("Unexpected path");
  }) as typeof fetch;
  return { requests, request, credential };
}

describe("native account workbench entry", () => {
  test("exchanges only on the selected computer and bootstraps the shared socket credential", async () => {
    const f = fixture();
    const target = await claimNativeRelay(host, claimURL, f.request, signal);
    expect(target).toEqual({
      origin: host.publicOrigin,
      relay: { name: host.name, environmentId: host.environmentId },
    });
    expect(f.requests.map((x) => [x.path, JSON.parse(String(x.init?.body))])).toEqual([
      ["/__relay/claim", { ticket, delivery: "cookie" }],
      ["/api/v1/relay/session", { handoff }],
    ]);
    for (const { init } of f.requests) {
      expect(init).toMatchObject({
        method: "POST",
        credentials: "include",
        redirect: "error",
        signal,
      });
      expect(new Headers(init?.headers).get("Origin")).toBe(host.publicOrigin);
    }
    expect(await accountRelayBootstrap(signal, false, true, f.request)).toMatchObject({
      kind: "ready",
      credential: { deviceId: f.credential.deviceId, secretHash: f.credential.secretHash },
    });
  });

  test("a phone gets one first connection from the exchange, scoped to the exact selected target", async () => {
    const f = fixture();
    const target = await claimNativeRelay(host, claimURL, f.request, signal);
    expect(JSON.stringify(target)).not.toContain(f.credential.secretHash);
    expect(takeRelayCredential({ ...target })).toBeUndefined();
    expect(takeRelayCredential(target)).toEqual({
      deviceId: f.credential.deviceId,
      secretHash: f.credential.secretHash,
      expiresAt: f.credential.expiresAt,
    });
    expect(takeRelayCredential(target)).toBeUndefined();
    const moved = await claimNativeRelay(host, claimURL, f.request, signal);
    moved.origin = "https://other.example.test";
    expect(takeRelayCredential(moved)).toBeUndefined();
    const expiring = fixture({}, { expiresAt: Date.now() + 10_000 });
    const stale = await claimNativeRelay(host, claimURL, expiring.request, signal);
    expect(takeRelayCredential(stale)).toBeUndefined();
  });

  test("a reopened app continues the authorization it still holds, or claims anew when refused", async () => {
    const f = fixture();
    const paths: string[] = [];
    const answering = (resume: () => Response) =>
      (async (path: string, init?: RequestInit) => {
        paths.push(path);
        return path === "/__relay/session/resume" ? resume() : f.request(path, init);
      }) as typeof fetch;
    const granted = () => Response.json({ handoff, expiresAt: Date.now() + 300_000 });
    expect(await resumeNativeRelay(host, answering(granted), signal)).toEqual({
      origin: host.publicOrigin,
      relay: { name: host.name, environmentId: host.environmentId },
    });
    expect(paths).toEqual(["/__relay/session/resume", "/api/v1/relay/session"]);
    for (const status of [401, 404])
      expect(
        await resumeNativeRelay(
          host,
          answering(() => Response.json({}, { status })),
          signal,
        ),
      ).toBeUndefined();
    const other = fixture({}, { hostId: "other" });
    const elsewhere = (async (path: string, init?: RequestInit) =>
      path === "/__relay/session/resume" ? granted() : other.request(path, init)) as typeof fetch;
    expect(await resumeNativeRelay(host, elsewhere, signal)).toBeUndefined();
    // A computer that is restarting must not cost the phone its identity.
    for (const status of [408, 429, 503])
      await expect(
        resumeNativeRelay(
          host,
          answering(() => Response.json({}, { status })),
          signal,
        ),
      ).rejects.toThrow();
    const offline = (async () => {
      throw new TypeError("Network request failed");
    }) as unknown as typeof fetch;
    await expect(resumeNativeRelay(host, offline, signal)).rejects.toThrow();
    // expo/fetch, which the phone uses, reports the same with an Error of its own.
    const native = (async () => {
      throw new Error("fetch failed: The network connection was lost.");
    }) as unknown as typeof fetch;
    const lost = await resumeNativeRelay(host, native, signal).catch((error) => error);
    expect(classifyReclaimFailure(lost)).toMatchObject({ outcome: "transient" });
  });

  test("rejects another origin before sending a ticket", async () => {
    const f = fixture();
    await expect(
      claimNativeRelay(host, claimURL.replace("office.", "other."), f.request, signal),
    ).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
  });

  test("does not exchange expired handoffs or mount a mismatched host", async () => {
    const stale = fixture({ expiresAt: Date.now() - 1 });
    await expect(claimNativeRelay(host, claimURL, stale.request, signal)).rejects.toThrow();
    expect(stale.requests).toHaveLength(1);
    for (const binding of [
      { hostId: "other" },
      { environmentId: "other" },
      { expiresAt: Date.now() + 900_000 },
    ]) {
      const f = fixture({}, binding);
      await expect(claimNativeRelay(host, claimURL, f.request, signal)).rejects.toThrow();
    }
  });
});
