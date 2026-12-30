import { expect, test } from "bun:test";
import { AccountSession, canLoadComputers, readComputerList } from "../src/account-session";
import { classifyReclaimFailure } from "../src/remembered-reclaim";

const accountId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const deviceId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const profile = { id: accountId, username: "alice", displayName: "Alice", role: "member" };
const token = (char: string) => char.repeat(43);
type Call = { path: string; headers: Headers; body: any; credentials?: string };

/** One phone (its keychain survives `reopen`) against a scripted account service. */
function phone() {
  const vault = new Map<string, string>();
  const calls: Call[] = [];
  const cleaned: string[] = [];
  const service = {
    offline: false,
    legacy: false,
    cookie: false,
    cookieSessionId: sessionId,
    vaultFails: false,
    vaultLocked: false,
    ended: undefined as string | undefined,
    generation: 0,
    dropRefreshAnswer: false,
    deviceFails: false,
    holdConfirmation: undefined as Promise<void> | undefined,
    holdDevice: undefined as Promise<void> | undefined,
    directoryUnavailable: false,
    access: "",
  };
  const grant = () => {
    service.generation++;
    service.access = token(String.fromCharCode(64 + service.generation));
    return {
      accessToken: service.access,
      refreshToken: token(String.fromCharCode(96 + service.generation)),
      accessTokenExpiresAt: Date.now() + 900_000,
      refreshTokenExpiresAt: Date.now() + 86_400_000,
      sessionId,
      account: profile,
    };
  };
  const answer = (path: string, call: Call) => {
    const refused = (error: string) => Response.json({ error }, { status: 401 });
    if (path === "/api/v1/account/refresh") {
      if (service.ended) return refused(service.ended);
      const value = grant();
      if (service.dropRefreshAnswer) {
        service.dropRefreshAnswer = false;
        throw new TypeError("network lost");
      }
      return Response.json(value);
    }
    if (path === "/api/v1/account/logout") return Response.json({ ok: true });
    if (service.legacy && path.startsWith("/api/v1/account/web/")) {
      if (call.credentials !== "include")
        return Response.json({ error: "ambiguous_browser_credentials" }, { status: 400 });
      if (path.endsWith("/session") && call.body?.refreshToken) {
        if (call.headers.get("Authorization") !== "Bearer " + service.access)
          return refused("invalid_session");
        service.cookie = true;
      } else if (call.headers.has("Authorization")) return refused("mixed_credentials");
      if (path.endsWith("/logout")) {
        if (call.headers.get("X-CodeShell-CSRF") !== token("c")) return refused("missing_csrf");
        service.cookie = false;
        return Response.json({ ok: true });
      }
      if (!service.cookie)
        return Response.json({ authenticated: false, refreshRequired: false, cloudTarget: null });
      if (!path.endsWith("/session")) return Response.json({ path });
    } else if (service.ended || call.headers.get("Authorization") !== "Bearer " + service.access)
      return refused("authentication_required");
    if (path === "/api/v1/account/web/device" && service.deviceFails)
      return Response.json({ error: "unavailable" }, { status: 503 });
    if (path === "/api/v1/account/web/device")
      return Response.json({
        device: { id: deviceId },
        ...(call.body.id ? {} : { secret: token("s") }),
      });
    if (path === "/api/v1/account/web/session")
      return Response.json({
        authenticated: true,
        csrfToken: token("c"),
        account: profile,
        session: {
          id: service.legacy ? service.cookieSessionId : sessionId,
          expiresAt: Date.now() + 900_000,
        },
        cloudTarget: { enabled: false },
        overview: {
          account: profile,
          features: {},
          security: { hasPassword: true, githubLinked: false },
          capabilities: { sessions: true, passwordChange: true, admin: false, links: false },
          stats: { activeSessions: 1, loginMethods: 1 },
        },
      });
    return Response.json({ path });
  };
  const open = (legacy = false) =>
    new AccountSession({
      legacyCookieLock: legacy ? (op) => op() : undefined,
      vault: {
        async read(key) {
          if (service.vaultLocked) throw new Error("locked");
          return vault.get(key) ?? null;
        },
        async write(key, value) {
          if (service.vaultFails) throw new Error("keychain");
          if (value === null) vault.delete(key);
          else vault.set(key, value);
        },
      },
      fetch: (async (path: string, init?: RequestInit) => {
        if (service.offline) throw new TypeError("offline");
        const call = {
          path,
          headers: new Headers(init?.headers),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          credentials: init?.credentials,
        };
        calls.push(call);
        if (path.endsWith("/web/session")) await service.holdConfirmation;
        if (path.endsWith("/web/device")) await service.holdDevice;
        if (path.endsWith("/web/remote-hosts") && service.directoryUnavailable)
          return Response.json({ error: "unavailable" }, { status: 503 });
        return answer(path, call);
      }) as typeof fetch,
      describe: () => ({ kind: "phone", name: "iPhone" }),
      cleanup: async (id, reason) => void cleaned.push(id + ":" + reason),
    });
  return { vault, calls, cleaned, service, grant, open };
}
test("first login on a cookie-only service does not send unsupported device or directory requests", async () => {
  const p = phone();
  p.service.legacy = true;
  const app = p.open(true);
  await app.adopt(p.grant(), { preloadComputers: true });
  expect(app.usingCookies).toBe(true);
  expect(await readComputerList(app, new AbortController().signal)).toEqual({
    path: "/api/v1/account/web/remote-hosts",
  });
  expect(
    p.calls.map((c) => [c.path.split("/").pop(), c.credentials, !!c.body?.refreshToken]),
  ).toEqual([
    ["session", "omit", false],
    ["session", "include", false],
    ["session", "include", true],
    ["remote-hosts", "include", false],
  ]);
  await app.signOut();
});

test("a lost upgrade reply can recover its existing cookie without exchanging the grant again", async () => {
  const p = phone();
  p.service.legacy = true;
  p.service.cookie = true;
  const app = p.open(true);
  await app.adopt(p.grant(), { preloadComputers: true });
  expect(app.usingCookies).toBe(true);
  expect(p.calls.filter((c) => c.credentials === "include")).toHaveLength(1);
  expect(p.calls.some((c) => c.body?.refreshToken)).toBe(false);
  await app.signOut();
});

test("a cookie from another login is never adopted or replaced on native recovery", async () => {
  const p = phone();
  p.service.legacy = true;
  p.service.cookie = true;
  p.service.cookieSessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const app = p.open(true);
  await app.adopt(p.grant(), { preloadComputers: true });
  expect(app.usingCookies).toBe(false);
  expect(canLoadComputers(app)).toBe(false);
  expect(p.calls.map((c) => c.path.split("/").pop())).toEqual(["session", "session"]);
  expect(p.calls.some((c) => c.body?.refreshToken)).toBe(false);
  await app.signOut();
  expect(p.service.cookie).toBe(true);
});

test("a legacy-capable phone still waits for native registration when bearer access works", async () => {
  const p = phone();
  const app = p.open(true);
  const device = Promise.withResolvers<void>();
  p.service.holdDevice = device.promise;
  const first = app.adopt(p.grant(), { preloadComputers: true });
  await Bun.sleep(0);
  expect(p.calls.map((c) => c.path.split("/").pop())).toEqual([
    "session",
    "device",
    "remote-hosts",
  ]);
  expect(canLoadComputers(app)).toBe(false);
  const check = app.check();
  device.resolve();
  await Promise.all([first, check]);
  expect(app.usingCookies).toBe(false);
  expect(canLoadComputers(app)).toBe(true);
  await readComputerList(app, new AbortController().signal);
  expect(p.calls).toHaveLength(3);
  await app.signOut();
});

test("a pre-device sign-in upgrades in place and retains only cookie authority across restarts", async () => {
  const p = phone();
  p.service.legacy = true;
  const first = p.open();
  await first.adopt(p.grant());
  expect(first.state).toMatchObject({ kind: "signedIn", online: false });
  expect(p.service.cookie).toBe(false);
  const updated = p.open(true);
  await updated.start();
  expect(updated.state).toMatchObject({ kind: "signedIn", online: true });
  expect(updated.gatewayIdentity()).toBeUndefined();
  expect(JSON.parse(p.vault.get("account.session")!).refreshToken).toBe("");
  const resumed = p.open(true);
  await resumed.start();
  expect(resumed.usingCookies).toBe(true);
  await resumed.client.request("/remote-hosts");
  expect(p.calls.at(-1)?.credentials).toBe("include");
  expect(p.calls.at(-1)?.headers.has("Authorization")).toBe(false);
  await resumed.signOut();
  expect(p.service.cookie).toBe(false);
  expect(p.cleaned).toEqual([accountId + ":requested"]);
});

test("old server responses never downgrade identified phones", async () => {
  const p = phone();
  const app = p.open(true);
  await app.adopt(p.grant());
  p.service.legacy = true;
  await app.check();
  expect(app.usingCookies).toBe(false);
  expect(p.calls.some((call) => call.credentials === "include")).toBe(false);
  p.service.legacy = false;
  await app.signOut();
});

test("gateway credentials and revocation belong only to the current identified login", async () => {
  const p = phone();
  const app = p.open();
  expect(app.gatewayIdentity()).toBeUndefined();
  await app.adopt(p.grant());
  expect(app.gatewayIdentity()).toEqual({ accountId, sessionId, deviceId });
  expect(await app.gatewayBearer(sessionId)).toBe(p.service.access);
  await expect(app.gatewayBearer("old")).rejects.toThrow();
  await app.gatewayEnded("old", "device_revoked");
  await app.gatewayEnded(sessionId, "gateway_unavailable");
  expect(app.gatewayIdentity()?.deviceId).toBe(deviceId);
  await app.gatewayEnded(sessionId, "device_revoked");
  expect(app.gatewayIdentity()).toBeUndefined();
  expect(p.cleaned).toEqual([accountId + ":device_revoked"]);
  await expect(app.gatewayBearer(sessionId)).rejects.toThrow();
});

test("the first directory and profile overlap device registration without exposing an unjoined phone", async () => {
  const p = phone();
  const app = p.open();
  let release!: () => void;
  p.service.holdDevice = new Promise<void>((resolve) => {
    release = resolve;
  });
  const login = app.adopt(p.grant(), { preloadComputers: true });
  await Bun.sleep(0);
  const focus = app.check();
  expect(p.calls.map((c) => c.path.split("/").pop()).sort()).toEqual([
    "device",
    "remote-hosts",
    "session",
  ]);
  expect(app.gatewayIdentity()).toBeUndefined();
  expect(app.takeFirstDirectory()).toBeUndefined();
  expect(canLoadComputers(app)).toBe(false);
  release();
  await Promise.all([login, focus]);
  const signal = new AbortController().signal;
  expect(await readComputerList(app, signal)).toEqual({ path: "/api/v1/account/web/remote-hosts" });
  expect(p.calls).toHaveLength(3);
  await readComputerList(app, signal);
  expect(p.calls).toHaveLength(4);
  await app.signOut();
});

test("a failed prefetch can be read after joining and is never reused by another login", async () => {
  const p = phone();
  const app = p.open();
  p.service.directoryUnavailable = true;
  let release!: () => void;
  p.service.holdDevice = new Promise<void>((resolve) => {
    release = resolve;
  });
  const firstLogin = app.adopt(p.grant(), { preloadComputers: true });
  await Bun.sleep(0);
  release();
  await firstLogin;
  p.service.directoryUnavailable = false;
  expect(await readComputerList(app, new AbortController().signal)).toEqual({
    path: "/api/v1/account/web/remote-hosts",
  });
  expect(p.calls.filter((c) => c.path.endsWith("/remote-hosts"))).toHaveLength(2);
  await app.signOut();
  await app.adopt(p.grant(), { preloadComputers: true });
  await app.signOut();
  await app.adopt(p.grant());
  expect(app.takeFirstDirectory()).toBeUndefined();
  await app.signOut();
});

const refreshes = (calls: Call[]) => calls.filter((c) => c.path.endsWith("/refresh"));

test.each([true, false])(
  "a cold start overlaps computer discovery but waits for confirmation (valid=%s)",
  async (valid) => {
    const p = phone();
    await p.open().adopt(p.grant());
    p.calls.length = 0;
    const app = p.open();
    let release!: () => void;
    p.service.holdConfirmation = new Promise<void>((resolve) => {
      release = resolve;
    });
    const start = app.start();
    await Bun.sleep(0);
    expect(canLoadComputers(app)).toBe(true);
    let settled = false;
    const list = readComputerList(app, new AbortController().signal).finally(() => {
      settled = true;
    });
    await Bun.sleep(0);
    expect(p.calls.map((c) => c.path.split("/").pop())).toEqual([
      "refresh",
      "session",
      "remote-hosts",
    ]);
    expect(settled).toBe(false);
    if (!valid) p.service.ended = "device_revoked";
    release();
    await start;
    expect(await list).toEqual(valid ? { path: "/api/v1/account/web/remote-hosts" } : undefined);
    expect(canLoadComputers(app)).toBe(valid);
  },
);

test("a phone opened without network stays signed in and connects when it returns", async () => {
  const p = phone();
  await p.open().adopt(p.grant());
  p.service.offline = true;
  const app = p.open();
  const seen: string[] = [];
  app.subscribe(() => seen.push(app.state.kind));
  await app.start();
  expect(app.state).toMatchObject({ kind: "signedIn", online: false });
  expect(canLoadComputers(app)).toBe(false);
  expect((app.state as any).session.account.username).toBe("alice");
  expect(seen).not.toContain("signedOut");
  p.service.offline = false;
  await app.check();
  expect(app.state).toMatchObject({ kind: "signedIn", online: true });
});

test("tokens stay out of cookies and only the renewal token is stored", async () => {
  const p = phone();
  const app = p.open();
  await app.adopt(p.grant());
  expect([...p.vault.values()].join()).not.toContain(p.service.access);
  expect(p.calls.every((call) => call.credentials === "omit")).toBe(true);
  expect(await app.client.request("/remote-hosts")).toEqual({
    path: "/api/v1/account/web/remote-hosts",
  });
});

test("concurrent requests share one renewal, also after the service forgets the token", async () => {
  const p = phone();
  await p.open().adopt(p.grant());
  const app = p.open();
  await app.start();
  expect(refreshes(p.calls)).toHaveLength(1);
  p.service.access = "";
  const before = refreshes(p.calls).length;
  await Promise.all(["/profile", "/remote-hosts", "/overview"].map((x) => app.client.request(x)));
  expect(refreshes(p.calls)).toHaveLength(before + 1);
  expect(refreshes(p.calls).at(-1)!.body.device).toEqual({ id: deviceId, secret: token("s") });
});

test("a lost renewal answer and a refused keychain write keep the sign-in", async () => {
  const p = phone();
  await p.open().adopt(p.grant());
  p.service.dropRefreshAnswer = true;
  const app = p.open();
  await app.start();
  expect(app.state).toMatchObject({ kind: "signedIn", online: false });
  p.service.vaultFails = true;
  await app.check();
  expect(app.state).toMatchObject({ kind: "signedIn", online: true });
  p.service.vaultFails = false;
  await app.check();
  expect(JSON.parse(p.vault.get("account.session")!).refreshToken).toBe(
    token(String.fromCharCode(96 + p.service.generation)),
  );
});

test("a removed phone clears everything; an expired one keeps its text and identity", async () => {
  for (const [code, reason, cleaned] of [
    ["device_revoked", "device_revoked", [accountId + ":device_revoked"]],
    ["invalid_refresh_token", "expired", []],
  ] as const) {
    const p = phone();
    const app = p.open();
    await app.adopt(p.grant());
    p.service.ended = code;
    await app.check();
    expect(app.state).toEqual({ kind: "signedOut", reason });
    expect(p.cleaned).toEqual([...cleaned]);
    expect(p.vault.has("account.session")).toBe(false);
    expect(p.vault.has("account.device." + accountId)).toBe(reason === "expired");
  }
});

test("a locked keychain is not a sign-out", async () => {
  const p = phone();
  await p.open().adopt(p.grant());
  p.service.vaultLocked = true;
  const app = p.open();
  await app.start();
  expect(app.state).toEqual({ kind: "signedOut", reason: "storage" });
  p.service.vaultLocked = false;
  await app.start();
  expect(app.state).toMatchObject({ kind: "signedIn", online: true });
});

test("signing out offline is refused; signing back in is the same device", async () => {
  const p = phone();
  const app = p.open();
  await app.adopt(p.grant());
  p.service.offline = true;
  await expect(app.signOut()).rejects.toThrow();
  expect(app.state.kind).toBe("signedIn");
  p.service.offline = false;
  await app.signOut();
  expect(app.state).toEqual({ kind: "signedOut", reason: "requested" });
  expect(p.cleaned).toEqual([accountId + ":requested"]);
  await app.adopt(p.grant());
  expect(p.calls.filter((c) => c.path.endsWith("/device")).at(-1)!.body.id).toBe(deviceId);
});

test("an unreachable service is worth another reconnect; a removed phone is not", async () => {
  const p = phone();
  const app = p.open();
  await app.adopt(p.grant());
  expect(await app.confirmedAccountId()).toBe(accountId);
  p.service.offline = true;
  const failure = await app.confirmedAccountId().catch((error) => error);
  expect(classifyReclaimFailure(failure).outcome).toBe("transient");
  p.service.offline = false;
  p.service.ended = "device_revoked";
  expect(await app.confirmedAccountId()).toBeUndefined();
});

test("a known phone whose registration was lost asks again until it lands, then stops", async () => {
  const p = phone();
  const app = p.open();
  await app.adopt(p.grant());
  await app.signOut();
  p.service.deviceFails = true;
  await app.adopt(p.grant());
  const named = () => p.calls.filter((call) => call.path.endsWith("/web/device")).length;
  const failed = named();
  p.service.deviceFails = false;
  await app.check();
  expect(named()).toBe(failed + 1);
  await app.check();
  await p.open().start();
  expect(named()).toBe(failed + 1);
});

test("signing out clears the phone even when the sign-in had already ended or the answer is lost", async () => {
  const ended = phone();
  await ended.open().adopt(ended.grant());
  ended.service.offline = true;
  const app = ended.open();
  await app.start();
  ended.service.offline = false;
  ended.service.ended = "invalid_refresh_token";
  await app.signOut();
  expect(ended.cleaned).toEqual([accountId + ":requested"]);

  const lost = phone();
  const first = lost.open();
  await first.adopt(lost.grant());
  lost.service.offline = true;
  await expect(first.signOut()).rejects.toThrow();
  lost.service.offline = false;
  lost.service.ended = "invalid_refresh_token";
  await lost.open().start();
  expect(lost.cleaned).toEqual([accountId + ":requested"]);
});

test("a sign-out that never arrived is forgotten once the account is confirmed", async () => {
  const p = phone();
  const app = p.open();
  await app.adopt(p.grant());
  p.service.offline = true;
  await expect(app.signOut()).rejects.toThrow();
  p.service.offline = false;
  await app.check();
  p.service.ended = "invalid_refresh_token";
  await p.open().start();
  expect(p.cleaned).toEqual([]);
});
