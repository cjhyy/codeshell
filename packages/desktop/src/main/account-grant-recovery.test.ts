import { afterEach, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudAccountManager } from "./cloud-account-manager.js";
import type { SavedCloudAccount } from "./cloud-account-store.js";
import { CloudAccountHttpError, type CloudAccountTransport } from "./cloud-account-http.js";
import type { RelayRegistration } from "./device-relay-store.js";
import { MobileRemoteController } from "./mobile-remote-controller.js";

const origin = "https://account.example";
const token = () => randomBytes(32).toString("base64url");
const grant = (overrides: Partial<SavedCloudAccount> = {}): SavedCloudAccount => ({
  origin,
  accessToken: token(),
  refreshToken: token(),
  sessionId: randomUUID(),
  account: { id: randomUUID(), username: "alice@example.com" },
  kind: "account",
  audience: origin,
  accessTokenExpiresAt: Date.now() + 600_000,
  refreshTokenExpiresAt: Date.now() + 86_400_000,
  ...overrides,
});
const diskFull = () =>
  Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function until(condition: () => boolean, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function account(options: { refresh?: CloudAccountTransport; loadFailure?: boolean } = {}) {
  const old = grant({ accessTokenExpiresAt: Date.now() + 1_000 });
  const rotated = grant({ account: old.account, sessionId: old.sessionId });
  const disk = { saved: old as SavedCloudAccount | undefined, full: true, unreadable: false };
  disk.unreadable = options.loadFailure === true;
  const requests: string[] = [];
  const retired: unknown[] = [];
  const logs: Array<{ event: string; detail: Record<string, unknown> }> = [];
  const manager = new CloudAccountManager({
    store: {
      load: () => {
        if (disk.unreadable) throw new Error("keyring locked");
        return disk.saved;
      },
      preflight: () => {},
      save: (value) => {
        if (disk.full) throw diskFull();
        disk.saved = value;
      },
      forget: () => {
        disk.saved = undefined;
      },
    },
    request: async (input) => {
      requests.push(input.path);
      if (input.path.endsWith("/refresh")) return options.refresh?.(input) ?? rotated;
      return { ok: true };
    },
    openExternal: async () => {},
    changed: () => {},
    retireRelay: async (identity) => void retired.push(identity),
    log: (event, detail) => logs.push({ event, detail }),
  });
  cleanups.push(() => {
    disk.full = false;
    return manager.dispose();
  });
  return { manager, old, rotated, disk, requests, retired, logs };
}

test("a failed write during refresh keeps the account and phone relay, and lands once the disk recovers", async () => {
  const f = account();
  expect(await f.manager.getCredential(origin)).toBe(f.rotated.accessToken);
  expect(f.manager.status().state).toBe("signed-in");
  expect(f.retired).toEqual([]);
  expect(f.requests).toEqual(["/api/v1/account/refresh"]);
  expect(f.disk.saved).toBe(f.old);
  // The spent refresh token is never sent again.
  expect(await f.manager.getCredential(origin)).toBe(f.rotated.accessToken);
  expect(f.requests).toHaveLength(1);

  f.disk.full = false;
  await until(() => f.disk.saved?.refreshToken === f.rotated.refreshToken);
  expect(f.requests).toHaveLength(1);
  const events = f.logs.map(({ event }) => event);
  expect(events).toContain("save_failed");
  expect(events).toContain("save_recovered");
  expect(f.logs.find(({ event }) => event === "save_failed")!.detail).toMatchObject({
    code: "ENOSPC",
  });
  const written = JSON.stringify(f.logs);
  for (const secret of [
    f.old.accessToken,
    f.old.refreshToken,
    f.rotated.accessToken,
    f.rotated.refreshToken,
    f.old.account.username,
  ])
    expect(written).not.toContain(secret);
});

test("resume writes an unsaved rotation immediately", async () => {
  const f = account();
  await f.manager.getCredential(origin);
  f.disk.full = false;
  expect((await f.manager.resume()).state).toBe("signed-in");
  expect(f.disk.saved?.refreshToken).toBe(f.rotated.refreshToken);
});

test("shutdown reports an unsaved rotation so quitting can be retried", async () => {
  const f = account();
  await f.manager.getCredential(origin);
  await expect(f.manager.dispose()).rejects.toThrow("尚未保存");
  expect(f.disk.saved).toBe(f.old);
  f.disk.full = false;
  await f.manager.dispose();
  expect(f.disk.saved?.refreshToken).toBe(f.rotated.refreshToken);
});

test("signing out while a rotation is unsaved never writes it back", async () => {
  const f = account();
  await f.manager.getCredential(origin);
  await f.manager.logout();
  f.disk.full = false;
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  expect(f.disk.saved).toBeUndefined();
  expect(f.manager.status().state).toBe("signed-out");
});

test("only a server rejection signs the account out, and the log says why", async () => {
  for (const [status, state] of [
    [503, "signed-in"],
    [401, "signed-out"],
  ] as const) {
    const f = account({
      refresh: async () => {
        throw new CloudAccountHttpError(status);
      },
    });
    await expect(f.manager.getCredential(origin)).rejects.toThrow();
    expect(f.manager.status().state).toBe(state);
    expect(f.logs).toContainEqual({
      event: "refresh_failed",
      detail: expect.objectContaining({ status }),
    });
    expect(f.logs.filter(({ event }) => event === "signed_out")).toEqual(
      status === 401
        ? [{ event: "signed_out", detail: expect.objectContaining({ reason: "rejected" }) }]
        : [],
    );
  }
});

test("resume reads an account again after the first read failed, but not after a sign-out", async () => {
  const f = account({ loadFailure: true });
  expect(f.manager.status().state).toBe("storage-error");
  expect(f.logs.map(({ event }) => event)).toContain("load_failed");
  expect((await f.manager.resume()).state).toBe("storage-error");
  f.disk.unreadable = false;
  f.disk.full = false;
  expect(await f.manager.resume()).toMatchObject({
    state: "signed-in",
    account: { id: f.old.account.id },
  });
  await f.manager.logout();
  f.disk.saved = f.old;
  expect((await f.manager.resume()).state).toBe("signed-out");
});

test("signing in while the saved account is read again keeps the new sign-in", async () => {
  const next = grant();
  let locked = true;
  let generation = 0;
  let finishRead!: () => void;
  let finishPreflight!: () => void;
  const manager = new CloudAccountManager({
    store: {
      load: async () => {
        if (locked) throw new Error("keyring locked");
        const observed = generation;
        await new Promise<void>((resolve) => (finishRead = resolve));
        if (observed !== generation) throw new Error("changed");
        return undefined;
      },
      preflight: () => new Promise<void>((resolve) => (finishPreflight = resolve)),
      save: () => void generation++,
      forget: () => void generation++,
    },
    request: async (input) => (input.path.endsWith("/login") ? next : { ok: true }),
    openExternal: async () => {},
    changed: () => {},
  });
  cleanups.push(() => manager.dispose());
  await manager.resume();
  expect(manager.status().state).toBe("storage-error");
  const login = manager.signIn("login", {
    origin,
    username: "alice",
    password: "correct horse battery",
  });
  await until(() => !!finishPreflight);
  locked = false;
  const resumed = manager.resume();
  finishPreflight();
  // Give an unguarded sign-in time to finish before the slower read does.
  await new Promise((resolve) => setTimeout(resolve, 20));
  finishRead();
  await Promise.all([login, resumed]);
  expect(manager.status()).toMatchObject({ state: "signed-in", account: { id: next.account.id } });
});

function computer(
  root: string,
  shared: {
    saved?: RelayRegistration;
    full?: boolean;
    enrollmentError?: CloudAccountHttpError;
    now?: () => number;
    afterWrite?: () => void;
    refresh?: (value: string) => unknown;
  },
  hooks: {
    capabilities?: () => Promise<void>;
    closing?: () => Promise<void>;
    changePasscode?: () => void;
  } = {},
) {
  const identity = { origin, accountId: shared.saved?.accountId ?? randomUUID() };
  let active: any;
  let connector: any;
  const requests: string[] = [];
  const controller = new MobileRemoteController({
    host: {
      status: () => active,
      start: async (input: any) =>
        (active = { mode: input.mode, url: "http://127.0.0.1:1", port: 1 }),
      stop: async () => {
        await hooks.closing?.();
        active = undefined;
      },
      setAccountRelayAccess: () => {},
      relayTarget: () => ({
        port: 1,
        signal: new AbortController().signal,
        setPublicBaseUrl: () => {},
      }),
      onlineDeviceIds: () => [],
      createPairingUrl: () => ({ url: "https://device.example/mobile", expiresAt: 1 }),
    } as any,
    tunnel: { stop: async () => {}, isRunning: () => false, isConnected: () => false } as any,
    binary: {} as any,
    passcode: { isSet: () => false } as any,
    store: {
      load: () => shared.saved,
      save: (value: RelayRegistration) => {
        if (shared.full) throw diskFull();
        shared.saved = value;
        shared.afterWrite?.();
      },
      forget: () => {
        shared.saved = undefined;
      },
      preflight: () => {},
    } as any,
    environmentDir: root,
    now: shared.now,
    account: {
      status: () => ({ state: "signed-in", origin, account: { id: identity.accountId } }),
      capabilities: async () => {
        await hooks.capabilities?.();
        return {
          relay: {
            enabled: true,
            directoryOrigin: origin,
            protocolVersion: 1,
            accountHandoffVersion: 1,
          },
        };
      },
      getCredential: async () => token(),
    } as any,
    accountRequest: async (input) => {
      requests.push(input.path);
      if (input.path.endsWith("/computer-passcode")) hooks.changePasscode?.();
      if (input.path.endsWith("/account/refresh") && shared.refresh)
        return shared.refresh((input.body as { refreshToken: string }).refreshToken);
      if (input.path.endsWith("/account/refresh"))
        return {
          kind: "device",
          hostId: shared.saved!.hostId,
          audience: origin,
          account: { id: identity.accountId, username: "alice" },
          sessionId: randomUUID(),
          accessToken: token(),
          refreshToken: token(),
          accessTokenExpiresAt: Date.now() + 600_000,
          refreshTokenExpiresAt: Date.now() + 86_400_000,
        };
      if (input.path.endsWith("/ensure") && shared.enrollmentError) throw shared.enrollmentError;
      if (input.path.endsWith("/ensure"))
        return {
          ...(input.body as any),
          hostId: randomUUID(),
          accountId: identity.accountId,
          publicOrigin: "https://device.example",
          credential: token(),
          refreshToken: token(),
          credentialExpiresAt: Date.now() + 600_000,
          credentialEpoch: 1,
          protocolVersion: 1,
        };
      return { ok: true };
    },
    connectorFactory: (options) => {
      connector = options;
      return { start: () => options.onState?.("ready", "lease"), close: async () => {} };
    },
    changed: () => {},
  });
  cleanups.push(() => {
    shared.full = false;
    return controller.dispose();
  });
  return { controller, identity, requests, revoke: () => connector.onState("unauthorized") };
}
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "account-grant-recovery-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("missing and revoked computer grants explain different recovery paths without replacing either", async () => {
  const path = "/api/v1/remote-hosts/ensure";
  for (const [status, code, hint] of [
    [409, "device_credential_required", "在这台电脑上退出登录"],
    [403, "computer_revoked", "通行密钥"],
  ] as const) {
    const enrollmentError = new CloudAccountHttpError(status, path, code);
    const f = computer(workspace(), { enrollmentError });
    await expect(f.controller.activateAccountRelay(f.identity, () => true)).rejects.toBe(
      enrollmentError,
    );
    const snapshot = f.controller.relayStatus();
    expect(snapshot).toMatchObject({ state: "unauthorized", registered: false });
    expect(snapshot.message).toContain(hint);
    expect(snapshot.message).not.toContain("自动重试");
    expect(f.requests).toEqual([path]);
    expect(new CloudAccountHttpError(status, "/api/v1/account/login", code).code).toBeUndefined();
    expect(new CloudAccountHttpError(503, path, code).code).toBeUndefined();
  }
});

test.each(["before-save", "during-save"] as const)(
  "a computer waking %s keeps the rotated refresh token and never hands out the expired access token",
  async (when) => {
    const accountId = randomUUID();
    let clock = Date.now();
    const issued: Array<{ accessToken: string; refreshToken: string }> = [];
    const initial: RelayRegistration = {
      relayOrigin: origin,
      publicOrigin: "https://device.example",
      hostId: randomUUID(),
      environmentId: randomUUID(),
      accountId,
      name: "Computer",
      protocolVersion: 1,
      credentialEpoch: 1,
      credential: token(),
      refreshToken: token(),
      credentialExpiresAt: clock - 1,
      remoteAccessEnabled: true,
      relayContinuity: token(),
    };
    const shared = {
      saved: initial,
      now: () => clock,
      afterWrite: () => {
        if (when === "during-save" && issued.length === 1) clock += 922_000;
      },
      refresh: (value: string) => {
        expect(value).toBe(issued.at(-1)?.refreshToken ?? initial.refreshToken);
        const next = grant({
          kind: "device",
          account: { id: accountId, username: "alice" },
          accessTokenExpiresAt: clock + 900_000,
          refreshTokenExpiresAt: clock + 86_400_000,
        });
        issued.push(next);
        if (when === "before-save" && issued.length === 1) clock += 922_000;
        return { ...next, hostId: initial.hostId };
      },
    };
    const f = computer(workspace(), shared);
    const sources = await Promise.all(
      [1, 2].map(() => f.controller.accountRelaySource(f.identity, new AbortController().signal)),
    );
    expect(issued).toHaveLength(2);
    for (const source of sources)
      expect(source.sourceDeviceCredential).toBe(issued[1]!.accessToken);
    expect(shared.saved.refreshToken).toBe(issued[1]!.refreshToken);
    expect(shared.saved.relayContinuity).toBe(initial.relayContinuity);
    expect(shared.saved.remoteAccessEnabled).toBe(true);
  },
);

test("a failed write of the computer's rotated credential keeps its registration", async () => {
  const shared: { saved?: RelayRegistration; full?: boolean } = {
    saved: {
      relayOrigin: origin,
      publicOrigin: "https://device.example",
      hostId: randomUUID(),
      environmentId: randomUUID(),
      accountId: randomUUID(),
      name: "Computer",
      protocolVersion: 1,
      credentialEpoch: 1,
      credential: token(),
      refreshToken: token(),
      credentialExpiresAt: Date.now() + 1_000,
      remoteAccessEnabled: true,
    },
    full: true,
  };
  const old = shared.saved!;
  const f = computer(workspace(), shared);
  const source = await f.controller.accountRelaySource(f.identity, new AbortController().signal);
  expect(source.sourceDeviceCredential).not.toBe(old.credential);
  expect(f.controller.relayStatus()).toMatchObject({ registered: true, remoteAccessEnabled: true });
  expect(f.requests).toEqual(["/api/v1/account/refresh"]);
  await expect(f.controller.savePendingGrant()).rejects.toThrow("尚未保存");
  shared.full = false;
  await until(() => shared.saved?.credential === source.sourceDeviceCredential);
  expect(shared.saved!.refreshToken).not.toBe(old.refreshToken);
  await f.controller.savePendingGrant();
  expect(f.requests).toEqual(["/api/v1/account/refresh"]);
});

test("a re-registered computer asks for remote access again instead of silently staying off", async () => {
  const root = workspace();
  const shared: { saved?: RelayRegistration } = {};
  const first = computer(root, shared);
  await first.controller.activateAccountRelay(first.identity, () => true);
  // A first registration was never allowed remote access, so nothing was lost.
  expect(first.controller.relayStatus().remoteAccessNeedsConsent).toBeUndefined();
  await first.controller.start({ mode: "relay" });
  first.revoke();
  await until(() => !shared.saved && first.controller.relayStatus().state === "unauthorized");
  await first.controller.activateAccountRelay(first.identity, () => true);
  expect(first.controller.relayStatus()).toMatchObject({
    registered: true,
    remoteAccessEnabled: false,
    remoteAccessNeedsConsent: true,
  });

  // The hint survives an app restart and only concerns the same account.
  const accountId = first.identity.accountId;
  await first.controller.dispose();
  expect(shared.saved!.accountId).toBe(accountId);
  const second = computer(root, shared);
  expect(second.controller.relayStatus().remoteAccessNeedsConsent).toBe(true);
  const other = computer(root, { saved: { ...shared.saved!, accountId: randomUUID() } });
  expect(other.controller.relayStatus().remoteAccessNeedsConsent).toBeUndefined();

  await second.controller.start({ mode: "relay" });
  expect(second.controller.relayStatus()).toMatchObject({ remoteAccessEnabled: true });
  expect(second.controller.relayStatus().remoteAccessNeedsConsent).toBeUndefined();
  // Turning it off on purpose is a choice, not something to restore.
  await second.controller.stop();
  await second.controller.retireAccountRelay(second.identity);
  await second.controller.activateAccountRelay(second.identity, () => true);
  expect(second.controller.relayStatus()).toMatchObject({ remoteAccessEnabled: false });
  expect(second.controller.relayStatus().remoteAccessNeedsConsent).toBeUndefined();
});

test("explicit stop survives immediate shutdown of the relay controller", async () => {
  const shared: { saved?: RelayRegistration } = {};
  const f = computer(workspace(), shared);
  await f.controller.activateAccountRelay(f.identity, () => true);
  await f.controller.start({ mode: "relay" });
  expect(shared.saved?.remoteAccessEnabled).toBe(true);
  await Promise.all([f.controller.stop(), f.controller.dispose()]);
  expect(shared.saved?.remoteAccessEnabled).toBe(false);
});

test("disabling a computer passcode only reports success once the old choice is cleared on disk", async () => {
  const root = workspace();
  const shared: { saved?: RelayRegistration; full?: boolean } = {};
  const f = computer(root, shared);
  await f.controller.activateAccountRelay(f.identity, () => true);
  await f.controller.start({ mode: "relay" });
  const version = await f.controller.configureComputerPasscode("fixture passcode");
  expect(shared.saved?.computerPasscode?.version).toBe(version);
  shared.full = true;
  await expect(f.controller.configureComputerPasscode(null)).rejects.toThrow("未能保存");
  expect(f.controller.relayStatus().computerPasscodeEnabled).toBe(true);
  expect(f.requests.filter((p) => p.endsWith("/computer-passcode"))).toHaveLength(1);
  shared.full = false;
  await f.controller.configureComputerPasscode(null);
  expect(shared.saved?.computerPasscode).toBeUndefined();
  await f.controller.dispose();
  const resumed = computer(root, shared);
  await resumed.controller.activateAccountRelay(resumed.identity, () => true);
  expect(resumed.controller.relayStatus()).toMatchObject({
    state: "ready",
    computerPasscodeEnabled: false,
  });
});

test("a failed write after the relay accepts a replacement never restores the old computer passcode", async () => {
  const root = workspace();
  const shared: { saved?: RelayRegistration; full?: boolean } = {};
  let fill = false;
  const f = computer(root, shared, {
    changePasscode() {
      shared.full = fill;
    },
  });
  await f.controller.activateAccountRelay(f.identity, () => true);
  await f.controller.start({ mode: "relay" });
  await f.controller.configureComputerPasscode("fixture first passcode");
  fill = true;
  await expect(f.controller.configureComputerPasscode("fixture second passcode")).rejects.toThrow(
    "未能保存",
  );
  expect(shared.saved?.computerPasscode).toBeUndefined();
  expect(f.controller.relayStatus().computerPasscodeEnabled).toBe(true);
  shared.full = false;
  await f.controller.dispose();
  const resumed = computer(root, shared);
  await resumed.controller.activateAccountRelay(resumed.identity, () => true);
  expect(resumed.controller.relayStatus().computerPasscodeEnabled).toBe(false);
});

test("a delayed account activation and its queued retry cannot undo an explicit stop", async () => {
  const root = workspace();
  const shared: { saved?: RelayRegistration } = {};
  const first = computer(root, shared);
  await first.controller.activateAccountRelay(first.identity, () => true);
  await first.controller.start({ mode: "relay" });
  await first.controller.dispose();
  const pause = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const closing = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const f = computer(root, shared, {
    capabilities() {
      waiting.resolve();
      return pause.promise;
    },
    closing() {
      closing.resolve();
      return finish.promise;
    },
  });
  const attempted = Promise.withResolvers<void>();
  const start = f.controller.start.bind(f.controller);
  f.controller.start = (...args) => {
    attempted.resolve();
    return start(...args);
  };
  const activate = () => f.controller.activateAccountRelay(f.identity, () => true);
  const initial = activate(),
    duplicate = activate();
  await waiting.promise;
  const stop = f.controller.stop();
  await closing.promise;
  pause.resolve();
  // Keep the listener open until the pending capabilities response is processed.
  try {
    await Promise.race([Promise.all([initial, duplicate]), attempted.promise]);
  } finally {
    finish.resolve();
  }
  await Promise.all([stop, initial, duplicate]);
  expect(shared.saved?.remoteAccessEnabled).toBe(false);
  expect(f.controller.status().running).toBe(false);
});

test("an unconfirmed change and a reconnect cannot bring the previous passcode back", async () => {
  const root = workspace();
  const shared: { saved?: RelayRegistration } = {};
  let fail = false;
  const f = computer(root, shared, {
    changePasscode() {
      if (fail) throw new Error("fixture lost reply");
    },
  });
  await f.controller.activateAccountRelay(f.identity, () => true);
  await f.controller.start({ mode: "relay" });
  await f.controller.configureComputerPasscode("fixture passcode");
  fail = true;
  await expect(f.controller.configureComputerPasscode(null)).rejects.toThrow("fixture lost reply");
  expect(shared.saved?.computerPasscode).toBeUndefined();
  expect(f.controller.computerPasscodeVersion()).toBeUndefined();
  await f.controller.dispose();
  const resumed = computer(root, shared);
  await resumed.controller.activateAccountRelay(resumed.identity, () => true);
  expect(resumed.controller.relayStatus().computerPasscodeEnabled).toBe(false);
});
