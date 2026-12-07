import { describe, expect, test } from "bun:test";
import { claimNativeRelay } from "../apps/mobile/src/relay-session";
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
