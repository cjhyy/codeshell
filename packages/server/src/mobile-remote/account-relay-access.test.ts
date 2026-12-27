import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACCOUNT_RELAY_COOKIE,
  AccountRelayAccessGate,
  type AccountRelayBinding,
} from "./account-relay-access.js";
import { TrustedDeviceStore } from "./trusted-device-store.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function directoryBinding(expiresAt: number): AccountRelayBinding {
  return {
    authorizationId: "auth-a",
    authorizationKind: "passkey-remote",
    sourceKind: "device",
    sourceHostId: "source-host",
    accountId: "account-a",
    rootSessionId: "root-a",
    hostId: "host-a",
    environmentId: "env-a",
    leaseId: "lease-a",
    expiresAt,
  };
}

function fixture(
  redeem?: (handoff: string) => Promise<AccountRelayBinding>,
  acceptsComputerPasscode?: (version: string) => boolean,
) {
  const root = mkdtempSync(join(tmpdir(), "account-relay-gate-"));
  roots.push(root);
  const path = join(root, "devices.json");
  const devices = new TrustedDeviceStore(path);
  const revoked: string[] = [];
  const gate = new AccountRelayAccessGate(devices, (id) => revoked.push(id));
  gate.setProvider({
    acceptsComputerPasscode,
    hostId: "host-a",
    environmentId: "env-a",
    accountId: "account-a",
    redeem:
      redeem ??
      (async () => ({
        authorizationId: "auth-a",
        authorizationKind: "passkey-remote",
        sourceKind: "device",
        sourceHostId: "source-host",
        accountId: "account-a",
        rootSessionId: "root-a",
        hostId: "host-a",
        environmentId: "env-a",
        leaseId: "lease-a",
        expiresAt: Date.now() + 60_000,
      })),
    listProjects: async () => [{ id: "p-a", name: "Actual project", path: "/actual/project" }],
  });
  const request = (token: string) =>
    ({ headers: { "x-codeshell-host-access": token } }) as IncomingMessage;
  return { gate, devices, revoked, path, request };
}

test("computer passcode requires an opted-in host and is invalid after rotation", async () => {
  const version = "01".repeat(16);
  const redeem = async (): Promise<AccountRelayBinding> => ({
    ...directoryBinding(Date.now() + 60000),
    sourceKind: "browser",
    sourceHostId: undefined,
    authorizationKind: "computer-passcode",
    passcodeVersion: version,
  });
  const closed = fixture(redeem);
  let current = version;
  const open = fixture(redeem, (value) => value === current);
  try {
    await expect(closed.gate.exchange("closed")).rejects.toThrow();
    const grant = await open.gate.exchange("enabled");
    const access = open.gate.capture(open.request(grant.hostAccessToken))!;
    expect(access.isAuthorized()).toBe(true);
    current = "02".repeat(16);
    expect(access.isAuthorized()).toBe(false);
    expect(access.isCapabilityAuthorized()).toBe(false);
    expect(open.gate.capture(open.request(grant.hostAccessToken))).toBeUndefined();
  } finally {
    closed.gate.clear();
    open.gate.clear();
  }
});

test("account handoff is single use and creates only an in-memory target-bound device", async () => {
  const f = fixture();
  try {
    const grant = await f.gate.exchange("single-use-handoff");
    expect(f.devices.authenticate(grant.deviceId, grant.secretHash)?.id).toBe(grant.deviceId);
    expect(existsSync(f.path)).toBe(false);
    expect(new TrustedDeviceStore(f.path).listDevices()).toEqual([]);
    await expect(f.gate.exchange("single-use-handoff")).rejects.toThrow(/unavailable/);
    const access = f.gate.capture(f.request(grant.hostAccessToken))!;
    expect(await f.gate.projects(access)).toEqual({
      hostId: "host-a",
      environmentId: "env-a",
      projects: [{ id: "p-a", name: "Actual project", path: "/actual/project" }],
    });
    expect(f.gate.capture(f.request("invalid"))).toBeUndefined();
    f.gate.setProvider(undefined);
    expect(access.isAuthorized()).toBe(false);
    expect(f.devices.authenticate(grant.deviceId, grant.secretHash)).toBeUndefined();
    expect(f.revoked).toEqual([grant.deviceId]);
  } finally {
    f.gate.clear();
  }
});

test.each([400, 30_000])(
  "a directory clock %sms ahead cannot extend local authority or release the replay fence",
  async (skewMs) => {
    let now = Date.now();
    const localExpiry = now + 10 * 60_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const f = fixture(async () => directoryBinding(localExpiry + skewMs));
    try {
      const grant = await f.gate.exchange("clock-skew-handoff");
      expect(grant.expiresAt).toBe(localExpiry);
      const request = {
        headers: { cookie: `${ACCOUNT_RELAY_COOKIE}=${grant.hostAccessToken}` },
      } as IncomingMessage;
      const access = f.gate.capture(request)!;
      expect(f.gate.browserCredential(request)?.expiresAt).toBe(localExpiry);
      now = localExpiry - 1;
      expect(access.isAuthorized()).toBe(true);
      expect(f.devices.authenticate(grant.deviceId, grant.secretHash)?.id).toBe(grant.deviceId);
      now = localExpiry;
      expect(access.isAuthorized()).toBe(false);
      expect(f.gate.browserCredential(request)).toBeUndefined();
      expect(f.devices.authenticate(grant.deviceId, grant.secretHash)).toBeUndefined();
      await expect(f.gate.exchange("clock-skew-handoff")).rejects.toThrow(/unavailable/);
    } finally {
      f.gate.clear();
      clock.mockRestore();
    }
  },
);

test.each([-1, 0, 10 * 60_000 + 30_001, 60_000.5])(
  "expired, excessive, or non-integral directory lifetime %sms fails closed",
  async (remainingMs) => {
    const now = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const f = fixture(async () => directoryBinding(now + remainingMs));
    try {
      await expect(f.gate.exchange("invalid-expiry-handoff")).rejects.toThrow(/target/);
      expect(f.devices.listDevices()).toEqual([]);
      expect(existsSync(f.path)).toBe(false);
    } finally {
      f.gate.clear();
      clock.mockRestore();
    }
  },
);

test("shorter directory authorization keeps its exact remaining expiry", async () => {
  const expiresAt = Date.now() + 60_000;
  const f = fixture(async () => directoryBinding(expiresAt));
  try {
    const grant = await f.gate.exchange("shorter-expiry-handoff");
    expect(grant.expiresAt).toBe(expiresAt);
    expect(f.devices.authenticate(grant.deviceId, grant.secretHash)?.id).toBe(grant.deviceId);
  } finally {
    f.gate.clear();
  }
});

test("fresh execution grants retain one owner while old HTTP and socket tokens still expire", async () => {
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let leaseId = "lease-a";
  const f = fixture(async () => ({ ...directoryBinding(now + 60_000), leaseId }));
  try {
    const first = await f.gate.exchange("first-execution");
    const original = f.gate.capture(f.request(first.hostAccessToken))!;
    now += 30_000;
    leaseId = "lease-b";
    const next = await f.gate.exchange("renewed-execution");
    expect(next.deviceId).toBe(first.deviceId);
    expect(next.secretHash).toBe(first.secretHash);
    expect(next.hostAccessToken).not.toBe(first.hostAccessToken);
    now = first.expiresAt;
    expect(original.isAuthorized()).toBe(false);
    expect(original.isCapabilityAuthorized()).toBe(true);
    expect(f.gate.capture(f.request(first.hostAccessToken))).toBeUndefined();
    expect(f.gate.capture(f.request(next.hostAccessToken))?.isAuthorized()).toBe(true);
    expect(f.devices.authenticate(first.deviceId, first.secretHash)?.id).toBe(first.deviceId);
    expect(f.revoked).toEqual([]);
    expect(existsSync(f.path)).toBe(false);
    now = next.expiresAt;
    expect(original.isCapabilityAuthorized()).toBe(false);
    expect(f.gate.capture(f.request(next.hostAccessToken))).toBeUndefined();
    expect(f.revoked).toEqual([first.deviceId]);
  } finally {
    f.gate.clear();
    clock.mockRestore();
  }
});

test.each(["authorizationId", "rootSessionId", "sourceHostId", "sourceKind"])(
  "a changed %s cannot inherit an existing capability owner",
  async (field) => {
    let binding = directoryBinding(Date.now() + 60_000);
    const f = fixture(async () => binding);
    try {
      const first = await f.gate.exchange("original-owner");
      binding = { ...binding, [field]: field === "sourceKind" ? "browser" : "different-authority" };
      const next = await f.gate.exchange("different-owner");
      expect(next.deviceId).not.toBe(first.deviceId);
      expect(next.secretHash).not.toBe(first.secretHash);
    } finally {
      f.gate.clear();
    }
  },
);

test("logout revokes every execution token and captured capability of the same owner", async () => {
  const f = fixture();
  try {
    const first = await f.gate.exchange("first-owner-token");
    const captured = f.gate.capture(f.request(first.hostAccessToken))!;
    const next = await f.gate.exchange("next-owner-token");
    f.gate.revokeRequest(f.request(next.hostAccessToken));
    expect(captured.isAuthorized()).toBe(false);
    expect(captured.isCapabilityAuthorized()).toBe(false);
    expect(f.gate.capture(f.request(first.hostAccessToken))).toBeUndefined();
    expect(f.gate.capture(f.request(next.hostAccessToken))).toBeUndefined();
    expect(f.devices.authenticate(first.deviceId, first.secretHash)).toBeUndefined();
    expect(f.revoked).toEqual([first.deviceId]);
  } finally {
    f.gate.clear();
  }
});

test("an expired identity returns with new credentials; a removed one never does", async () => {
  let now = Date.now();
  let authorizationId = "auth-a";
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const f = fixture(async () => ({ ...directoryBinding(now + 60_000), authorizationId }));
  try {
    const first = await f.gate.exchange("expired-owner");
    now = first.expiresAt;
    const next = await f.gate.exchange("new-owner-after-expiry");
    // The same authorization is the same phone. Nothing it held before works again.
    expect(next.deviceId).toBe(first.deviceId);
    expect(next.secretHash).not.toBe(first.secretHash);
    expect(f.gate.capture(f.request(first.hostAccessToken))).toBeUndefined();
    expect(f.devices.authenticate(first.deviceId, first.secretHash)).toBeUndefined();
    // Also when its grant ran out before the person removed it.
    now = next.expiresAt;
    f.devices.remove(next.deviceId);
    await expect(f.gate.exchange("same-owner-after-removal")).rejects.toThrow(/was removed/);
    expect(f.devices.listDevices()).toEqual([]);
    authorizationId = "auth-b";
    const verifiedAgain = await f.gate.exchange("new-authorization");
    expect(verifiedAgain.deviceId).not.toBe(next.deviceId);
  } finally {
    f.gate.clear();
    clock.mockRestore();
  }
});

test.each(["hostId", "environmentId", "accountId"])(
  "account handoff rejects a mismatched %s",
  async (field) => {
    const f = fixture(async () => ({
      authorizationId: "auth-a",
      authorizationKind: "passkey-remote",
      sourceKind: "device",
      sourceHostId: "source-host",
      accountId: "account-a",
      rootSessionId: "root-a",
      hostId: "host-a",
      environmentId: "env-a",
      leaseId: "lease-a",
      expiresAt: Date.now() + 60_000,
      [field]: "foreign-target",
    }));
    await expect(f.gate.exchange("mismatched-target")).rejects.toThrow(/target/);
    expect(f.devices.listDevices()).toEqual([]);
  },
);

test("a restarted computer knows the same authorization; a signed-out one starts over", async () => {
  const f = fixture();
  const restarted = fixture();
  try {
    const first = await f.gate.exchange("before-restart");
    const again = await restarted.gate.exchange("after-restart");
    expect(again.deviceId).toBe(first.deviceId);
    expect(again.secretHash).not.toBe(first.secretHash);
    restarted.gate.revokeRequest(restarted.request(again.hostAccessToken));
    const next = await restarted.gate.exchange("after-sign-out");
    expect(next.deviceId).not.toBe(first.deviceId);
    restarted.gate.revokeDevice(next.deviceId);
    const last = await restarted.gate.exchange("after-revocation");
    expect([first.deviceId, next.deviceId]).not.toContain(last.deviceId);
  } finally {
    f.gate.clear();
    restarted.gate.clear();
  }
});

test("concurrent replay and a redemption resolving after stop cannot create authority", async () => {
  let resolve!: (binding: AccountRelayBinding) => void;
  let calls = 0;
  const f = fixture(() => {
    calls++;
    return new Promise((done) => (resolve = done));
  });
  const pending = f.gate.exchange("concurrent-handoff");
  await expect(f.gate.exchange("concurrent-handoff")).rejects.toThrow(/unavailable/);
  expect(calls).toBe(1);
  f.gate.clear();
  resolve({
    authorizationId: "auth-a",
    authorizationKind: "passkey-remote",
    sourceKind: "device",
    sourceHostId: "source-host",
    accountId: "account-a",
    rootSessionId: "root-a",
    hostId: "host-a",
    environmentId: "env-a",
    leaseId: "lease-a",
    expiresAt: Date.now() + 60_000,
  });
  await expect(pending).rejects.toThrow(/target/);
  expect(f.devices.listDevices()).toEqual([]);
});

test.each([
  { authorizationKind: undefined },
  { authorizationKind: "account-cookie" },
  { sourceKind: "unknown" },
  { sourceHostId: "" },
  { authorizationId: 123 },
  { rootSessionId: "" },
  { leaseId: "bad\0lease" },
  { leaseId: "x".repeat(513) },
  { expiresAt: 0 },
  { expiresAt: Number.MAX_SAFE_INTEGER },
])("malformed directory bindings fail closed: %j", async (invalid) => {
  const f = fixture(
    async () =>
      ({
        authorizationId: "auth-a",
        authorizationKind: "passkey-remote",
        sourceKind: "device",
        sourceHostId: "source-host",
        accountId: "account-a",
        rootSessionId: "root-a",
        hostId: "host-a",
        environmentId: "env-a",
        leaseId: "lease-a",
        expiresAt: Date.now() + 60_000,
        ...invalid,
      }) as AccountRelayBinding,
  );
  await expect(f.gate.exchange("malformed-binding")).rejects.toThrow(/target/);
  expect(f.devices.listDevices()).toEqual([]);
  expect(existsSync(f.path)).toBe(false);
});

test("expiry synchronously fences access and removes the ephemeral paired identity", async () => {
  const f = fixture(async () => ({
    authorizationId: "auth-a",
    authorizationKind: "passkey-remote",
    sourceKind: "device",
    sourceHostId: "source-host",
    accountId: "account-a",
    rootSessionId: "root-a",
    hostId: "host-a",
    environmentId: "env-a",
    leaseId: "lease-a",
    expiresAt: Date.now() + 30,
  }));
  const grant = await f.gate.exchange("expiring-handoff");
  const access = f.gate.capture(f.request(grant.hostAccessToken))!;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(access.isAuthorized()).toBe(false);
  expect(f.gate.capture(f.request(grant.hostAccessToken))).toBeUndefined();
  expect(f.devices.authenticate(grant.deviceId, grant.secretHash)).toBeUndefined();
  expect(f.revoked).toEqual([grant.deviceId]);
});

test.each(["revoke", "remove"] as const)(
  "direct device %s invalidates the captured account grant and project reads",
  async (method) => {
    const f = fixture();
    try {
      const grant = await f.gate.exchange("removed-device-handoff");
      const access = f.gate.capture(f.request(grant.hostAccessToken))!;
      expect(f.devices[method](grant.deviceId)).toBe(true);
      expect(access.isAuthorized()).toBe(false);
      await expect(f.gate.projects(access)).rejects.toThrow(/expired/);
      expect(f.gate.capture(f.request(grant.hostAccessToken))).toBeUndefined();
      expect(f.revoked).toEqual([grant.deviceId]);
      expect(existsSync(f.path)).toBe(false);
    } finally {
      f.gate.clear();
    }
  },
);

test("retired redemption cannot release the new provider's pending replay guard", async () => {
  const completions: Array<(binding: AccountRelayBinding) => void> = [];
  const f = fixture(() => new Promise((done) => completions.push(done)));
  const binding = (): AccountRelayBinding => ({
    authorizationId: "auth-a",
    authorizationKind: "passkey-remote",
    sourceKind: "device",
    sourceHostId: "source-host",
    accountId: "account-a",
    rootSessionId: "root-a",
    hostId: "host-a",
    environmentId: "env-a",
    leaseId: "lease-a",
    expiresAt: Date.now() + 60_000,
  });
  const old = f.gate.exchange("overlapping-handoff");
  f.gate.clear();
  const current = f.gate.exchange("overlapping-handoff");
  completions[0]!(binding());
  await expect(old).rejects.toThrow(/target/);
  await expect(f.gate.exchange("overlapping-handoff")).rejects.toThrow(/unavailable/);
  expect(completions).toHaveLength(2);
  completions[1]!(binding());
  await current;
  f.gate.clear();
});

test("browser cookie restores only its ephemeral device and rejects ambiguous credentials", async () => {
  const f = fixture();
  try {
    const grant = await f.gate.exchange("browser-handoff");
    const cookie = `${ACCOUNT_RELAY_COOKIE}=${grant.hostAccessToken}`;
    const request = (value: string, header?: string) =>
      ({
        headers: { cookie: value, ...(header ? { "x-codeshell-host-access": header } : {}) },
      }) as IncomingMessage;
    const browser = request(cookie);
    expect(f.gate.browserCredential(browser)).toMatchObject({
      deviceId: grant.deviceId,
      secretHash: grant.secretHash,
      expiresAt: grant.expiresAt,
    });
    expect(f.gate.capture(request(`${cookie}; ${cookie}`))).toBeUndefined();
    expect(f.gate.capture(request(cookie, "x".repeat(43)))).toBeUndefined();
    expect(f.gate.browserCredential(f.request(grant.hostAccessToken))).toBeUndefined();
    const captured = f.gate.capture(browser)!;
    f.gate.revokeRequest(browser);
    expect(captured.isAuthorized()).toBe(false);
    expect(f.gate.browserCredential(browser)).toBeUndefined();
    expect(f.devices.authenticate(grant.deviceId, grant.secretHash)).toBeUndefined();
    expect(f.revoked).toEqual([grant.deviceId]);
    expect(existsSync(f.path)).toBe(false);
  } finally {
    f.gate.clear();
  }
});
