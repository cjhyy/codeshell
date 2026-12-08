import { expect, test } from "bun:test";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { CloudAccountManager, type PreparedGitHubLink } from "./cloud-account-manager.js";
import type { CloudAccountStore, SavedCloudAccount } from "./cloud-account-store.js";
import type { CloudAccountRequest, CloudAccountTransport } from "./cloud-account-http.js";
import { CloudAccountHttpError } from "./cloud-account-http.js";

const origin = "https://account.example";
const token = () => randomBytes(32).toString("base64url");
const grant = (overrides: Partial<SavedCloudAccount> = {}): SavedCloudAccount => ({
  origin,
  accessToken: token(),
  refreshToken: token(),
  sessionId: randomUUID(),
  account: { id: randomUUID(), username: "alice" },
  kind: "account",
  audience: origin,
  accessTokenExpiresAt: Date.now() + 600_000,
  refreshTokenExpiresAt: Date.now() + 86400_000,
  ...overrides,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function waitForRequest(requests: CloudAccountRequest[], path?: string) {
  const deadline = Date.now() + 1000;
  while (!requests.some((request) => !path || request.path.endsWith(path))) {
    if (Date.now() >= deadline) throw new Error("Expected fixture request did not start");
    await new Promise((done) => setTimeout(done, 0));
  }
}
function setup(
  initial?: SavedCloudAccount,
  transport?: CloudAccountTransport,
  prepareGitHubLink?: (
    signal: AbortSignal,
    authorized: () => boolean,
  ) => Promise<PreparedGitHubLink>,
  now?: () => number,
  activateRelay?: (
    identity: { origin: string; accountId: string },
    authorized: () => boolean,
  ) => Promise<void>,
) {
  let stored = initial;
  let writes = 0;
  let reads = 0;
  let preflights = 0;
  const requests: CloudAccountRequest[] = [];
  const events: unknown[] = [];
  const retired: unknown[] = [];
  const launched: string[] = [];
  const activated: unknown[] = [];
  let unavailable = false;
  let retireFailure = false;
  let saveFailure = false;
  let forgetFailure = false;
  const store = {
    load: () => {
      reads++;
      return stored;
    },
    save: (value) => {
      writes++;
      if (saveFailure) throw new Error("account store cannot save");
      stored = value;
    },
    preflight: () => {
      preflights++;
      if (unavailable) throw new Error("keyring unavailable");
    },
    forget: () => {
      if (forgetFailure) throw new Error("account store cannot delete");
      stored = undefined;
    },
  } as unknown as CloudAccountStore;
  const manager = new CloudAccountManager({
    store,
    now,
    prepareGitHubLink,
    activateRelay: async (identity, authorized) => {
      activated.push(identity);
      await activateRelay?.(identity, authorized);
    },
    request: async (input) => {
      requests.push(input);
      return transport ? transport(input) : input.path.endsWith("/logout") ? { ok: true } : {};
    },
    changed: (value) => events.push(value),
    retireRelay: async (identity) => {
      retired.push(identity);
      if (retireFailure) throw new Error("relay store cannot delete");
    },
    openExternal: async (url) => {
      launched.push(url);
    },
    sleep: async () => {},
  });
  return {
    manager,
    requests,
    events,
    retired,
    launched,
    activated,
    store,
    saved: () => stored,
    writes: () => writes,
    reads: () => reads,
    preflights: () => preflights,
    unavailable: () => {
      unavailable = true;
    },
    failRetire: () => {
      retireFailure = true;
    },
    failSave: () => {
      saveFailure = true;
    },
    failForget: () => {
      forgetFailure = true;
    },
  };
}

test("anonymous startup/status is entirely local, including unavailable keyring; no cloud requests", async () => {
  const ctx = setup();
  ctx.unavailable();
  expect(ctx.manager.status()).toEqual({ state: "signed-out" });
  await expect(ctx.manager.getCredential(origin)).rejects.toThrow("登录");
  expect(ctx.requests).toHaveLength(0);
  expect(ctx.writes()).toBe(0);
});

const linkOrigin = "https://link.example";
const linkAuthorization = `${linkOrigin}/oauth/authorize?state=test-only&code_challenge=${token()}&code_challenge_method=S256`;
function githubTransport(
  next: SavedCloudAccount,
  githubLink?: unknown,
  options: { linkEnabled?: boolean; scope?: string } = {},
): CloudAccountTransport {
  return async (req) => {
    if (req.path.endsWith("status"))
      return { enabled: true, linkEnabled: options.linkEnabled ?? true };
    if (req.path.endsWith("start"))
      return {
        authorizationUrl: `https://github.com/login/oauth/authorize?${new URLSearchParams({
          code_challenge: (req.body as { codeChallenge: string }).codeChallenge,
          code_challenge_method: "S256",
          scope: options.scope ?? "read:user",
        })}`,
        receipt: token(),
        expiresAt: Date.now() + 60_000,
        pollIntervalMs: 1000,
      };
    if (req.path.endsWith("poll")) return { ...next, githubLink };
    return {};
  };
}
const settleConnection = () => new Promise((done) => setTimeout(done, 0));

const browserCapabilities = {
  registrationAllowed: true,
  githubEnabled: true,
  browserLoginEnabled: true,
};
function browserFlow(now = Date.now()) {
  const receipt = token();
  const publicTicket = token();
  return {
    authorizationUrl: `${origin}/desktop-login?request=${publicTicket}`,
    receipt,
    expiresAt: now + 60_000,
    pollIntervalMs: 1000,
  };
}

test("browser login uses a public request ticket and redeems its own PKCE-bound session before activating relay", async () => {
  const next = grant();
  const flow = browserFlow();
  let polls = 0;
  const ctx = setup(undefined, async (request) => {
    if (request.path.endsWith("/status")) return browserCapabilities;
    if (request.path.endsWith("/start")) return flow;
    if (request.path.endsWith("/poll")) return ++polls === 1 ? { status: "pending" } : next;
    return { ok: true };
  });
  const result = await ctx.manager.signInWithBrowser({ origin, deviceName: "Fixture desktop" });
  expect(result).toEqual({ state: "signed-in", origin, account: next.account });
  expect(ctx.saved()).toEqual(next);
  expect(ctx.preflights()).toBe(1);
  expect(ctx.writes()).toBe(1);
  expect(ctx.activated).toEqual([{ origin, accountId: next.account.id }]);
  expect(ctx.launched).toEqual([flow.authorizationUrl]);
  const start = ctx.requests.find((request) => request.path.endsWith("/start"))!;
  const poll = ctx.requests.find((request) => request.path.endsWith("/poll"))!;
  const cancel = ctx.requests.find((request) => request.path.endsWith("/cancel"))!;
  const { codeVerifier } = poll.body as { codeVerifier: string };
  expect(start.body).toEqual({
    codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
    deviceName: "Fixture desktop",
  });
  expect(poll.body).toEqual({ receipt: flow.receipt, codeVerifier });
  expect(cancel.body).toEqual(poll.body);
  expect(ctx.requests.every((request) => request.origin === origin && !request.token)).toBe(true);
  expect(ctx.launched[0]).not.toContain(flow.receipt);
  expect(ctx.launched[0]).not.toContain(codeVerifier);
  for (const secret of [flow.receipt, codeVerifier, next.accessToken, next.refreshToken])
    expect(JSON.stringify(ctx.events)).not.toContain(secret);
  expect(JSON.stringify(ctx.saved())).not.toContain(flow.receipt);
});

test("browser login rejects untrusted navigation and cancels its private receipt without opening a page", async () => {
  const flow = browserFlow();
  for (const authorizationUrl of [
    "not a URL",
    flow.authorizationUrl.replace(origin, "https://attacker.example"),
    flow.authorizationUrl.replace("https:", "http:"),
    flow.authorizationUrl.replace("account.example", "user:password@account.example"),
    flow.authorizationUrl.replace("/desktop-login", "/login"),
    `${flow.authorizationUrl}#unexpected`,
    `${flow.authorizationUrl}&request=${token()}`,
    `${flow.authorizationUrl}&returnTo=https://attacker.example`,
    `${origin}/desktop-login?request=${flow.receipt}`,
    `${origin}/desktop-login?request=short`,
    `${origin}/desktop-login`,
  ]) {
    const ctx = setup(undefined, async (request) =>
      request.path.endsWith("/status") ? browserCapabilities : { ...flow, authorizationUrl },
    );
    await expect(ctx.manager.signInWithBrowser({ origin })).rejects.toThrow("地址无效");
    expect(ctx.launched).toEqual([]);
    expect(ctx.saved()).toBeUndefined();
    expect(ctx.manager.status()).toEqual({ state: "signed-out" });
    expect(ctx.requests.map((request) => request.path)).toEqual([
      "/api/v1/account/status",
      "/api/v1/account/browser/start",
      "/api/v1/account/browser/cancel",
    ]);
    expect(ctx.requests[2].body).toMatchObject({ receipt: flow.receipt });
  }
});

test("browser login validates flow expiry and receipt before navigating or polling", async () => {
  const now = Date.now();
  const flow = browserFlow(now);
  for (const changes of [
    { expiresAt: now },
    { expiresAt: now + 15 * 60_000 + 1 },
    { expiresAt: "tomorrow" },
    { receipt: "short" },
    { receipt: undefined },
  ]) {
    const ctx = setup(
      undefined,
      async (request) =>
        request.path.endsWith("/status") ? browserCapabilities : { ...flow, ...changes },
      undefined,
      () => now,
    );
    await expect(ctx.manager.signInWithBrowser({ origin })).rejects.toThrow("地址无效");
    expect(ctx.launched).toEqual([]);
    expect(ctx.requests.some((request) => request.path.endsWith("/poll"))).toBe(false);
    expect(ctx.saved()).toBeUndefined();
  }
});

test("browser login revokes late issued sessions when cancelled or when its owning window closes", async () => {
  for (const cancellation of ["cancel", "owner"] as const) {
    const flow = browserFlow();
    const next = grant();
    const response = deferred<unknown>();
    let owned = true;
    const ctx = setup(undefined, async (request) => {
      if (request.path.endsWith("/status")) return browserCapabilities;
      if (request.path.endsWith("/start")) return flow;
      if (request.path.endsWith("/poll")) return response.promise;
      return { ok: true };
    });
    const action = ctx.manager.signInWithBrowser({ origin }, () => owned);
    await waitForRequest(ctx.requests, "/poll");
    if (cancellation === "cancel") ctx.manager.cancelSignIn();
    else owned = false;
    response.resolve(next);
    await expect(action).rejects.toThrow("取消");
    expect(ctx.saved()).toBeUndefined();
    expect(ctx.writes()).toBe(0);
    expect(ctx.activated).toEqual([]);
    expect(ctx.manager.status()).toEqual({ state: "signed-out" });
    expect(ctx.requests.find((request) => request.path.endsWith("/logout"))).toMatchObject({
      origin,
      token: next.accessToken,
    });
    expect(ctx.requests.find((request) => request.path.endsWith("/cancel"))!.body).toMatchObject({
      receipt: flow.receipt,
    });
  }
});

test("browser login cancels a late start response before opening an abandoned browser request", async () => {
  const flow = browserFlow();
  const response = deferred<unknown>();
  const ctx = setup(undefined, async (request) => {
    if (request.path.endsWith("/status")) return browserCapabilities;
    if (request.path.endsWith("/start")) return response.promise;
    return { ok: true };
  });
  const action = ctx.manager.signInWithBrowser({ origin });
  await waitForRequest(ctx.requests, "/start");
  ctx.manager.cancelSignIn();
  response.resolve(flow);
  await expect(action).rejects.toThrow("取消");
  expect(ctx.launched).toEqual([]);
  expect(ctx.requests.find((request) => request.path.endsWith("/cancel"))!.body).toMatchObject({
    receipt: flow.receipt,
  });
  expect(ctx.saved()).toBeUndefined();
});

test("denied and expired browser logins provide safe errors and release the pending login", async () => {
  for (const [status, code, message] of [
    [403, "browser_login_denied", "已取消此次桌面登录"],
    [401, "browser_login_expired", "网页账号登录已失效"],
    [401, "invalid_browser_receipt", "网页登录请求已失效"],
  ] as const) {
    const flow = browserFlow();
    const ctx = setup(undefined, async (request) => {
      if (request.path.endsWith("/status")) return browserCapabilities;
      if (request.path.endsWith("/start")) return flow;
      if (request.path.endsWith("/poll"))
        throw new CloudAccountHttpError(status, request.path, code);
      return { ok: true };
    });
    await expect(ctx.manager.signInWithBrowser({ origin })).rejects.toThrow(message);
    expect(ctx.manager.status()).toEqual({ state: "signed-out" });
    expect(ctx.saved()).toBeUndefined();
    expect(ctx.activated).toEqual([]);
    expect(ctx.requests.at(-1)?.path).toBe("/api/v1/account/browser/cancel");
  }
});

test("browser login stops polling at its expiry and cancels the abandoned request", async () => {
  let now = Date.now();
  const flow = browserFlow(now);
  const ctx = setup(
    undefined,
    async (request) => {
      if (request.path.endsWith("/status")) return browserCapabilities;
      if (request.path.endsWith("/start")) return flow;
      if (request.path.endsWith("/poll")) {
        now = flow.expiresAt;
        return { status: "pending" };
      }
      return { ok: true };
    },
    undefined,
    () => now,
  );
  await expect(ctx.manager.signInWithBrowser({ origin })).rejects.toThrow("已超时");
  expect(ctx.requests.filter((request) => request.path.endsWith("/poll"))).toHaveLength(1);
  expect(ctx.requests.at(-1)?.path).toBe("/api/v1/account/browser/cancel");
  expect(ctx.manager.status()).toEqual({ state: "signed-out" });
});

test("browser login preflights secure storage before any cloud request", async () => {
  const ctx = setup();
  ctx.unavailable();
  await expect(ctx.manager.signInWithBrowser({ origin })).rejects.toThrow("keyring unavailable");
  expect(ctx.requests).toEqual([]);
  expect(ctx.launched).toEqual([]);
  expect(ctx.writes()).toBe(0);
});

test("browser login rejects unsupported capabilities and invalid inputs without starting a flow", async () => {
  for (const enabled of [undefined, false]) {
    const ctx = setup(undefined, async () => ({
      ...browserCapabilities,
      browserLoginEnabled: enabled,
    }));
    await expect(ctx.manager.signInWithBrowser({ origin })).rejects.toThrow("尚未启用网页登录");
    expect(ctx.requests.map((request) => request.path)).toEqual(["/api/v1/account/status"]);
    expect(ctx.launched).toEqual([]);
  }
  const ctx = setup();
  for (const input of [
    { origin, deviceName: 42 },
    { origin, deviceName: "x".repeat(101) },
    { origin, authorizationUrl: "https://attacker.example" },
    { origin: "http://account.example" },
  ])
    await expect(ctx.manager.signInWithBrowser(input as any)).rejects.toThrow();
  expect(ctx.requests).toEqual([]);
  expect(ctx.preflights()).toBe(0);
  expect(ctx.launched).toEqual([]);
});

test("browser login revokes its grant when secure storage cannot save it", async () => {
  const next = grant();
  const flow = browserFlow();
  const ctx = setup(undefined, async (request) => {
    if (request.path.endsWith("/status")) return browserCapabilities;
    if (request.path.endsWith("/start")) return flow;
    if (request.path.endsWith("/poll")) return next;
    return { ok: true };
  });
  ctx.failSave();
  await expect(ctx.manager.signInWithBrowser({ origin })).rejects.toThrow(
    "account store cannot save",
  );
  expect(ctx.saved()).toBeUndefined();
  expect(ctx.activated).toEqual([]);
  expect(ctx.requests.find((request) => request.path.endsWith("/logout"))).toMatchObject({
    origin,
    token: next.accessToken,
  });
});

test("browser error messages map only known codes without projecting upstream details", () => {
  for (const [path, status, code, message] of [
    ["start", 400, "invalid_browser_login_request", "网页登录请求无效，请重新发起登录。"],
    ["start", 400, "invalid_device_name", "网页登录请求无效，请重新发起登录。"],
    ["poll", 401, "invalid_browser_receipt", "网页登录请求已失效，请重新发起登录。"],
    ["start", 429, "browser_login_limit", "网页登录请求过多，请稍后重试。"],
    ["poll", 401, "browser_login_expired", "网页账号登录已失效，请在浏览器重新登录后重试。"],
    ["poll", 403, "browser_login_denied", "已取消此次桌面登录。如需登录，请重新发起。"],
  ] as const) {
    const error = new CloudAccountHttpError(status, `/api/v1/account/browser/${path}`, code);
    expect(error.message).toBe(message);
    expect(error.status).toBe(status);
  }
  const privateValue = "fixture-private-upstream-message";
  const error = new CloudAccountHttpError(401, "/api/v1/account/browser/poll", {
    error: "invalid_browser_receipt",
    message: privateValue,
  });
  expect(error.message).toBe("云账号授权已失效，请重新登录。");
  expect(JSON.stringify(error)).not.toContain(privateValue);
  expect(
    new CloudAccountHttpError(403, "/api/v1/account/browser/start", "browser_login_denied").message,
  ).toBe("云账号授权已失效，请重新登录。");
});

const emptyLinkView = { linkOrigin, connections: [], grants: [] };
test("Link management sends only current root credential to exact account origin and projects public metadata", async () => {
  const saved = grant();
  const id = randomUUID();
  const ctx = setup(saved, async (req) =>
    req.method === "DELETE"
      ? { revoked: true, kind: "connections", id, token: "private" }
      : { ...emptyLinkView, token: "private", clients: ["private"] },
  );
  const identity = { origin, accountId: saved.account.id };
  expect(await ctx.manager.manageLinks({ ...identity, action: "list" })).toEqual({
    action: "list",
    view: emptyLinkView,
  });
  expect(ctx.requests[0]).toMatchObject({
    origin,
    path: "/api/v1/account/links",
    method: "GET",
    token: saved.accessToken,
  });
  expect(
    await ctx.manager.manageLinks({ ...identity, action: "revoke", kind: "connections", id }),
  ).toEqual({ action: "revoke", revoked: true, kind: "connections", id });
  expect(ctx.requests[1]).toMatchObject({
    origin,
    path: `/api/v1/account/links/connections/${id}`,
    method: "DELETE",
  });
  expect(ctx.requests[1].body).toBeUndefined();
  expect(ctx.writes()).toBe(0);
  expect(ctx.launched).toHaveLength(0);
});

test("Link management rejects other service, account and device authority before any request", async () => {
  for (const saved of [grant(), grant({ kind: "device", hostId: randomUUID() })]) {
    const ctx = setup(saved);
    for (const identity of [
      { origin: "https://other.example", accountId: saved.account.id },
      { origin, accountId: randomUUID() },
      ...(saved.kind === "device" ? [{ origin, accountId: saved.account.id }] : []),
    ])
      await expect(ctx.manager.manageLinks({ ...identity, action: "list" })).rejects.toThrow();
    expect(ctx.requests).toHaveLength(0);
  }
});

test("Link management fences credential refresh before revocation when owner closes", async () => {
  const saved = grant({ accessTokenExpiresAt: Date.now() - 1 });
  const response = deferred<unknown>();
  const ctx = setup(saved, async (req) => (req.path.endsWith("refresh") ? response.promise : {}));
  let owned = true;
  const action = ctx.manager.manageLinks(
    { origin, accountId: saved.account.id, action: "revoke", kind: "grants", id: randomUUID() },
    () => owned,
  );
  owned = false;
  response.resolve(grant({ account: saved.account, sessionId: saved.sessionId }));
  await expect(action).rejects.toThrow("取消");
  expect(ctx.requests.map((req) => req.path)).toEqual(["/api/v1/account/refresh"]);
});

test("late Link view and acknowledgements are fenced by owner and account incarnation even on same-account relogin", async () => {
  for (const action of ["list", "revoke"] as const) {
    for (const invalidate of ["owner", "relogin"] as const) {
      const saved = grant();
      const response = deferred<unknown>();
      const next = grant({ account: saved.account });
      const id = randomUUID();
      const ctx = setup(saved, async (req) =>
        req.path.startsWith("/api/v1/account/links")
          ? response.promise
          : req.path.endsWith("login")
            ? next
            : { ok: true },
      );
      let owned = true;
      const request = {
        origin,
        accountId: saved.account.id,
        action,
        ...(action === "revoke" ? { kind: "grants" as const, id } : {}),
      } as Parameters<CloudAccountManager["manageLinks"]>[0];
      const operation = ctx.manager.manageLinks(request, () => owned);
      await settleConnection();
      if (invalidate === "owner") owned = false;
      else {
        await ctx.manager.logout();
        await ctx.manager.signIn("login", {
          origin,
          username: "alice",
          password: "test-only-password",
        });
      }
      response.resolve(action === "list" ? emptyLinkView : { revoked: true, kind: "grants", id });
      await expect(operation).rejects.toThrow("取消");
      if (invalidate === "relogin") expect(ctx.manager.status().account).toEqual(saved.account);
    }
  }
});

test("combined GitHub login saves only the account grant before opening independent Link consent", async () => {
  const next = grant();
  const claim = `${linkOrigin}/oauth/account-link/claim?ticket=${token()}`;
  const connected = deferred<"connected" | "cancelled">();
  let cancelled = 0;
  let opened = "";
  const ctx = setup(
    undefined,
    githubTransport(next, { state: "ready", authorizationUrl: claim }, { scope: "repo read:user" }),
    async () => ({
      authorizationUrl: linkAuthorization,
      continue: async (url) => {
        expect(ctx.saved()?.account.id).toBe(next.account.id);
        opened = url;
        return connected.promise;
      },
      cancel: () => {
        cancelled++;
      },
    }),
  );
  const result = await ctx.manager.signInWithGitHub({ origin, connectGitHub: true });
  expect(result.state).toBe("signed-in");
  expect(result.githubConnection?.state).toBe("pending");
  expect(opened).toBe(claim);
  expect(ctx.saved()).toEqual(next);
  expect(JSON.stringify(ctx.saved())).not.toContain("githubLink");
  expect(JSON.stringify(ctx.events)).not.toContain(claim);
  const start = ctx.requests.find((req) => req.path.endsWith("start"))!;
  expect((start.body as { linkAuthorization: string }).linkAuthorization).toBe(linkAuthorization);
  expect(start.token).toBeUndefined();
  connected.resolve("connected");
  await settleConnection();
  expect(ctx.manager.status().githubConnection?.state).toBe("connected");
  expect(cancelled).toBe(1);
});

test("cancelling pending Link consent keeps the saved account and fences late adoption status", async () => {
  const next = grant();
  const connected = deferred<"connected" | "cancelled">();
  let cancelled = 0;
  const ctx = setup(
    undefined,
    githubTransport(next, {
      state: "ready",
      authorizationUrl: `${linkOrigin}/oauth/account-link/claim?ticket=${token()}`,
    }),
    async () => ({
      authorizationUrl: linkAuthorization,
      continue: () => connected.promise,
      cancel: () => {
        cancelled++;
      },
    }),
  );
  await ctx.manager.signInWithGitHub({ origin, connectGitHub: true });
  ctx.manager.cancelSignIn();
  expect(cancelled).toBe(1);
  expect(ctx.manager.status().state).toBe("signed-in");
  expect(ctx.manager.status().githubConnection?.state).toBe("skipped");
  expect(ctx.saved()).toEqual(next);
  connected.resolve("connected");
  await settleConnection();
  expect(ctx.manager.status().githubConnection?.state).toBe("skipped");
});

test("Link preparation, handoff and continuation failures never roll back a successful account login", async () => {
  for (const failure of ["prepare", "handoff", "continue", "cleanup", "unsupported"]) {
    const next = grant();
    const ctx = setup(
      undefined,
      githubTransport(
        next,
        failure === "handoff"
          ? { state: "failed" }
          : {
              state: "ready",
              authorizationUrl: `${linkOrigin}/oauth/account-link/claim?ticket=${token()}`,
            },
        { linkEnabled: failure !== "unsupported" },
      ),
      async () => {
        if (failure === "prepare") throw new Error("synthetic preparation failure");
        return {
          authorizationUrl: linkAuthorization,
          continue: async () => {
            if (failure === "continue") throw new Error("synthetic continuation failure");
            return "connected" as const;
          },
          cancel: () => {
            if (failure === "cleanup") throw new Error("synthetic cleanup failure");
          },
        };
      },
    );
    await ctx.manager.signInWithGitHub({ origin, connectGitHub: true });
    await settleConnection();
    expect(ctx.manager.status().state).toBe("signed-in");
    expect(ctx.saved()).toEqual(next);
    expect(ctx.manager.status().githubConnection?.state).toBe(
      failure === "cleanup" ? "connected" : "failed",
    );
  }
});

test("claim URLs cannot navigate off the prepared issuer or carry anything except a one-time ticket", async () => {
  const proof = token();
  for (const url of [
    `https://evil.example/oauth/account-link/claim?ticket=${proof}`,
    `http://link.example/oauth/account-link/claim?ticket=${proof}`,
    `${linkOrigin}/oauth/authorize?ticket=${proof}`,
    `${linkOrigin}/oauth/account-link/claim?ticket=${proof}&token=secret`,
    `${linkOrigin}/oauth/account-link/claim?ticket=${proof}&ticket=${proof}`,
    `${linkOrigin}/oauth/account-link/claim?ticket=${proof}#fragment`,
    `https://user:secret@link.example/oauth/account-link/claim?ticket=${proof}`,
    `${linkOrigin}/oauth/account-link/claim?ticket=short`,
  ]) {
    const next = grant();
    let opened = 0;
    const ctx = setup(
      undefined,
      githubTransport(next, { state: "ready", authorizationUrl: url }),
      async () => ({
        authorizationUrl: linkAuthorization,
        continue: async () => {
          opened++;
          return "connected";
        },
        cancel: () => {},
      }),
    );
    await ctx.manager.signInWithGitHub({ origin, connectGitHub: true });
    expect(opened).toBe(0);
    expect(ctx.manager.status().githubConnection?.state).toBe("failed");
    expect(ctx.saved()).toEqual(next);
  }
});

test("opt-out and identity binding never prepare a data connection or request repository permission", async () => {
  const next = grant();
  let prepared = 0;
  const ctx = setup(undefined, githubTransport(next), async () => {
    prepared++;
    throw new Error("must not prepare");
  });
  await ctx.manager.signInWithGitHub({ origin, connectGitHub: false });
  expect(prepared).toBe(0);
  expect(ctx.manager.status().githubConnection?.state).toBe("skipped");
  expect(
    (ctx.requests.find((req) => req.path.endsWith("start"))!.body as any).linkAuthorization,
  ).toBeUndefined();
  const denied = setup(undefined, githubTransport(next, undefined, { scope: "repo read:user" }));
  await expect(denied.manager.signInWithGitHub({ origin, connectGitHub: false })).rejects.toThrow(
    "地址无效",
  );
  expect(denied.launched).toHaveLength(0);
  expect(denied.saved()).toBeUndefined();
});

test("GitHub Link configuration is validated and projected without private fields", async () => {
  const ctx = setup(undefined, async () => ({
    registrationAllowed: true,
    githubEnabled: true,
    githubLinkEnabled: true,
  }));
  expect(await ctx.manager.capabilities(origin)).toEqual({
    features: {},
    registrationAllowed: true,
    githubEnabled: true,
    githubLinkEnabled: true,
  });
  const invalid = setup(undefined, async () => ({
    registrationAllowed: true,
    githubEnabled: true,
    githubLinkEnabled: "yes",
  }));
  await expect(invalid.manager.capabilities(origin)).rejects.toThrow("能力信息");
});
test("public service capabilities are anonymous, bounded to the selected origin, and ignore extra fields", async () => {
  for (const enabled of [true, false]) {
    const response = {
      registrationAllowed: enabled,
      githubEnabled: enabled,
      accessToken: "must never cross the capabilities bridge",
    };
    const ctx = setup(undefined, async () => response);
    ctx.unavailable();
    const result = await ctx.manager.capabilities(origin);
    expect(result).toEqual({ features: {}, registrationAllowed: enabled, githubEnabled: enabled });
    expect(result).not.toBe(response);
    expect(ctx.requests).toEqual([{ origin, path: "/api/v1/account/status", method: "GET" }]);
    expect(ctx.reads()).toBe(0);
    expect(ctx.preflights()).toBe(0);
    expect(ctx.writes()).toBe(0);
    expect(ctx.events).toHaveLength(0);
    expect(ctx.retired).toHaveLength(0);
    expect(ctx.launched).toHaveLength(0);
  }
});
test("capability discovery preserves an existing session without refreshing or retiring it", async () => {
  const saved = grant({ accessTokenExpiresAt: Date.now() - 1000 });
  const ctx = setup(saved, async () => ({ registrationAllowed: false, githubEnabled: true }));
  const before = ctx.manager.status();
  ctx.unavailable();
  expect(await ctx.manager.capabilities("https://other.example")).toEqual({
    features: {},
    registrationAllowed: false,
    githubEnabled: true,
  });
  expect(ctx.manager.status()).toEqual(before);
  expect(ctx.saved()).toBe(saved);
  expect(ctx.requests).toEqual([
    { origin: "https://other.example", path: "/api/v1/account/status", method: "GET" },
  ]);
  expect(ctx.preflights()).toBe(0);
  expect(ctx.writes()).toBe(0);
  expect(ctx.events).toHaveLength(0);
  expect(ctx.retired).toHaveLength(0);
});
test("capability discovery rejects invalid origins before network or account storage access", async () => {
  const ctx = setup();
  for (const invalid of [
    "",
    "http://account.example",
    "https://account.example/",
    "https://account.example/path",
    "https://account.example?query=true",
    "https://user:password@account.example",
  ])
    await expect(ctx.manager.capabilities(invalid)).rejects.toThrow("HTTPS");
  expect(ctx.requests).toHaveLength(0);
  expect(ctx.reads()).toBe(0);
  expect(ctx.preflights()).toBe(0);
});
test("capability discovery requires boolean registration and GitHub flags", async () => {
  for (const response of [
    undefined,
    null,
    [],
    "enabled",
    {},
    { registrationAllowed: true },
    { githubEnabled: true },
    { registrationAllowed: "true", githubEnabled: true },
    { registrationAllowed: true, githubEnabled: 1 },
    { registrationAllowed: true, githubEnabled: null },
    { registrationAllowed: true, githubEnabled: true, profileEnabled: "true" },
  ]) {
    const ctx = setup(undefined, async () => response);
    await expect(ctx.manager.capabilities(origin)).rejects.toThrow("无效的账号能力信息");
    expect(ctx.reads()).toBe(0);
    expect(ctx.preflights()).toBe(0);
    expect(ctx.writes()).toBe(0);
    expect(ctx.events).toHaveLength(0);
  }
});
test("password login keeps tokens in main and activates the signed-in computer collaboration", async () => {
  const next = grant();
  const ctx = setup(undefined, async () => next);
  const state = await ctx.manager.signIn("login", {
    origin,
    username: "alice",
    password: "long password here",
  });
  expect(state.account).toEqual(next.account);
  expect(ctx.activated).toEqual([{ origin, accountId: next.account.id }]);
  expect(ctx.requests.map((req) => req.path)).toEqual(["/api/v1/account/login"]);
  expect(ctx.retired).toHaveLength(0);
  expect(ctx.saved()?.accessToken).toBe(next.accessToken);
  const publicState = JSON.stringify([state, ctx.events]);
  for (const secret of [next.accessToken, next.refreshToken, "long password here"])
    expect(publicState).not.toContain(secret);
  const before = ctx.requests.length;
  await expect(ctx.manager.getCredential("https://other.example")).rejects.toThrow("登录");
  await expect(ctx.manager.getCredential(origin, randomUUID())).rejects.toThrow("登录");
  expect(ctx.requests).toHaveLength(before);
});
test("keyring preflight rejects login before sending the password", async () => {
  const ctx = setup();
  ctx.unavailable();
  await expect(
    ctx.manager.signIn("register", { origin, username: "alice", password: "long password here" }),
  ).rejects.toThrow("keyring");
  expect(ctx.requests).toHaveLength(0);
});
test("rotating refresh is singleflight, persisted before use and scoped to the same account/session", async () => {
  const old = grant({ accessTokenExpiresAt: Date.now() + 1000 });
  const next = grant({ account: old.account, sessionId: old.sessionId });
  const response = deferred<unknown>();
  const ctx = setup(old, async () => response.promise);
  const a = ctx.manager.getCredential(origin, old.account.id);
  const b = ctx.manager.getCredential(origin, old.account.id);
  expect(ctx.requests).toHaveLength(1);
  expect(ctx.requests[0]?.body).toEqual({ refreshToken: old.refreshToken });
  response.resolve(next);
  expect(await a).toBe(next.accessToken);
  expect(await b).toBe(next.accessToken);
  expect(ctx.saved()?.refreshToken).toBe(next.refreshToken);
  expect(ctx.writes()).toBe(1);
});
test("host disposal commits an in-flight rotation without returning or revoking its token", async () => {
  const old = grant({ accessTokenExpiresAt: Date.now() - 1 });
  const rotated = grant({ account: old.account, sessionId: old.sessionId });
  const response = deferred<SavedCloudAccount>();
  const ctx = setup(old, async () => response.promise);
  const token = ctx.manager.getCredential(origin);
  await waitForRequest(ctx.requests, "/refresh");
  const closing = ctx.manager.dispose();
  expect(ctx.manager.dispose()).toBe(closing);
  await expect(ctx.manager.getCredential(origin)).rejects.toThrow();
  response.resolve(rotated);
  await closing;
  await expect(token).rejects.toThrow();
  expect(ctx.requests.map((r) => r.path)).toEqual(["/api/v1/account/refresh"]);
  const reopened = setup(ctx.saved());
  expect(await reopened.manager.getCredential(origin)).toBe(rotated.accessToken);
  expect(reopened.saved()?.refreshToken).toBe(rotated.refreshToken);
  expect(reopened.requests).toHaveLength(0);
});

test("logout fences late refresh and login results, retiring only account-scoped relay identity", async () => {
  const old = grant({ accessTokenExpiresAt: Date.now() + 1000 });
  const response = deferred<unknown>();
  const ctx = setup(old, async (input) =>
    input.path.endsWith("refresh") ? response.promise : { ok: true },
  );
  const pending = ctx.manager.getCredential(origin).catch(() => "cancelled");
  const logout = ctx.manager.logout();
  expect(ctx.manager.status().state).toBe("signed-out");
  response.resolve(grant({ account: old.account, sessionId: old.sessionId }));
  expect(await logout).toEqual({ state: "signed-out", revocation: "confirmed" });
  expect(await pending).toBe("cancelled");
  expect(ctx.saved()).toBeUndefined();
  expect(ctx.manager.status()).toEqual({ state: "signed-out" });
  expect(ctx.retired).toEqual([{ origin, accountId: old.account.id }]);

  const late = deferred<unknown>();
  const signIn = setup(undefined, async (input) =>
    input.path.endsWith("login") ? late.promise : {},
  );
  const result = signIn.manager
    .signIn("login", { origin, username: "alice", password: "long password here" })
    .catch(() => "cancelled");
  await new Promise((done) => setTimeout(done, 0));
  await signIn.manager.logout();
  late.resolve(grant());
  expect(await result).toBe("cancelled");
  expect(signIn.saved()).toBeUndefined();
  expect(signIn.requests.some((req) => req.path.endsWith("logout"))).toBe(true);
});
test("authorization failure clears cloud account but temporary network failure preserves it", async () => {
  const old = grant({ accessTokenExpiresAt: Date.now() + 1000 });
  const offline = setup(old, async () => {
    throw new CloudAccountHttpError(0);
  });
  await expect(offline.manager.getCredential(origin)).rejects.toThrow();
  expect(offline.saved()).toEqual(old);
  const revoked = setup(old, async (input) => {
    if (input.path.endsWith("refresh")) throw new CloudAccountHttpError(401);
    return {};
  });
  await expect(revoked.manager.getCredential(origin)).rejects.toThrow();
  expect(revoked.saved()).toBeUndefined();
  expect(revoked.retired).toHaveLength(1);
});
test("GitHub login opens only fixed provider URL with PKCE, keeps proof private, and explicit linking preserves the account session", async () => {
  const receipt = token();
  let challenge = "";
  const next = grant();
  const transport: CloudAccountTransport = async (req) => {
    if (req.path.endsWith("status")) return { enabled: true };
    if (req.path.endsWith("start")) {
      challenge = (req.body as { codeChallenge: string }).codeChallenge;
      return {
        authorizationUrl: `https://github.com/login/oauth/authorize?code_challenge=${challenge}&code_challenge_method=S256`,
        receipt,
        expiresAt: Date.now() + 60_000,
        pollIntervalMs: 1000,
      };
    }
    if (req.path.endsWith("poll")) {
      const proof = req.body as { codeVerifier: string };
      expect(createHash("sha256").update(proof.codeVerifier).digest("base64url")).toBe(challenge);
      return next;
    }
    return {};
  };
  const ctx = setup(undefined, transport);
  await ctx.manager.signInWithGitHub({ origin });
  expect(ctx.launched).toHaveLength(1);
  expect(ctx.launched[0]).not.toContain(receipt);
  expect(JSON.stringify(ctx.events)).not.toContain(receipt);
  expect(ctx.manager.status().account?.id).toBe(next.account.id);

  const linked = setup(next, async (req) =>
    req.path.endsWith("poll") ? { linked: true, account: next.account } : transport(req),
  );
  await linked.manager.linkGitHub();
  expect(linked.saved()).toEqual(next);
  expect(linked.retired).toHaveLength(0);
  const start = linked.requests.find((req) => req.path.endsWith("start"))!;
  expect(start.token).toBe(next.accessToken);
  expect((start.body as { mode: string }).mode).toBe("link");
});
test("disabled GitHub login fails before starting OAuth, opening a browser, or storing a grant", async () => {
  const ctx = setup(undefined, async () => ({ enabled: false }));
  await expect(ctx.manager.signInWithGitHub({ origin })).rejects.toThrow("尚未配置 GitHub 登录");
  expect(ctx.requests.map((request) => request.path)).toEqual(["/api/v1/account/github/status"]);
  expect(ctx.launched).toHaveLength(0);
  expect(ctx.writes()).toBe(0);
  expect(ctx.saved()).toBeUndefined();
  expect(ctx.manager.status()).toEqual({ state: "signed-out" });
});
test("malicious provider navigation is rejected before browser launch", async () => {
  const ctx = setup(undefined, async (req) =>
    req.path.endsWith("status")
      ? { enabled: true }
      : {
          authorizationUrl: "https://evil.example/login/oauth/authorize",
          receipt: token(),
          expiresAt: Date.now() + 60_000,
        },
  );
  await expect(ctx.manager.signInWithGitHub({ origin })).rejects.toThrow("地址无效");
  expect(ctx.launched).toHaveLength(0);
  expect(ctx.saved()).toBeUndefined();
});

test("switching accounts revokes a rotated grant that arrives after the old refresh was fenced", async () => {
  const old = grant({ accessTokenExpiresAt: Date.now() + 1000 });
  const rotated = grant({ account: old.account, sessionId: old.sessionId });
  const next = grant({ account: { id: randomUUID(), username: "bob" } });
  const response = deferred<unknown>();
  const ctx = setup(old, async (req) => {
    if (req.path.endsWith("refresh")) return response.promise;
    if (req.path.endsWith("login")) return next;
    return {};
  });
  const refreshing = ctx.manager.getCredential(origin).catch(() => "cancelled");
  await ctx.manager.signIn("login", { origin, username: "bob", password: "another long password" });
  response.resolve(rotated);
  expect(await refreshing).toBe("cancelled");
  expect(ctx.saved()?.sessionId).toBe(next.sessionId);
  expect(
    ctx.requests.some((req) => req.path.endsWith("logout") && req.token === rotated.accessToken),
  ).toBe(true);
});

test("failed server revocation returns uncertainty after local logout; local credentials remain erased", async () => {
  const old = grant();
  const ctx = setup(old, async () => {
    throw new CloudAccountHttpError(0);
  });
  expect(await ctx.manager.logout()).toEqual({ state: "signed-out", revocation: "unconfirmed" });
  expect(ctx.saved()).toBeUndefined();
  expect(ctx.manager.status().state).toBe("signed-out");
  expect(ctx.retired).toHaveLength(1);
});

test.each([{}, { ok: false }, { revoked: false }, { revoked: true }, { ok: "true" }, null, []])(
  "Account logout does not confirm an invalid revocation acknowledgement: %j",
  async (ack) => {
    const old = grant();
    const ctx = setup(old, async () => ack);
    expect(await ctx.manager.logout()).toEqual({ state: "signed-out", revocation: "unconfirmed" });
    expect(ctx.saved()).toBeUndefined();
    expect(ctx.manager.status().state).toBe("signed-out");
    expect(ctx.retired).toEqual([{ origin, accountId: old.account.id }]);
    expect(ctx.requests).toMatchObject([
      { origin, path: "/api/v1/account/logout", token: old.accessToken, body: {} },
    ]);
  },
);

test("Account logout accepts the real service revocation acknowledgement", async () => {
  const ctx = setup(grant(), async () => ({ ok: true }));
  expect(await ctx.manager.logout()).toEqual({ state: "signed-out", revocation: "confirmed" });
  expect(ctx.saved()).toBeUndefined();
  expect(ctx.manager.status().state).toBe("signed-out");
});

test.each([true, false])(
  "logout revokes an in-flight rotated session after the saved refresh expires (ack: %j)",
  async (ack) => {
    let now = Date.now();
    const old = grant({
      accessTokenExpiresAt: now + 1000,
      refreshTokenExpiresAt: now + 2000,
    });
    const rotated = grant({ account: old.account, sessionId: old.sessionId });
    const response = deferred<unknown>();
    const ctx = setup(
      old,
      async (req) => (req.path.endsWith("refresh") ? response.promise : { ok: ack }),
      undefined,
      () => now,
    );
    const pending = ctx.manager.getCredential(origin).catch(() => "cancelled");
    expect(ctx.requests[0].path).toBe("/api/v1/account/refresh");
    now = old.refreshTokenExpiresAt;
    const logout = ctx.manager.logout();
    expect(ctx.saved()).toBeUndefined();
    response.resolve(rotated);
    expect(await logout).toEqual({
      state: "signed-out",
      revocation: ack ? "confirmed" : "unconfirmed",
    });
    expect(await pending).toBe("cancelled");
    expect(ctx.requests.filter((req) => req.path.endsWith("logout"))).toMatchObject([
      { token: rotated.accessToken, body: {} },
    ]);
    expect(ctx.saved()).toBeUndefined();
  },
);

test("local credential deletion failure still rejects logout after attempting remote revocation", async () => {
  const old = grant();
  const ctx = setup(old);
  ctx.failForget();
  await expect(ctx.manager.logout()).rejects.toThrow("无法移除账号登记");
  expect(ctx.saved()).toBe(old);
  expect(ctx.manager.status()).toEqual({ state: "storage-error" });
  expect(ctx.retired).toEqual([{ origin, accountId: old.account.id }]);
  expect(ctx.requests).toMatchObject([{ path: "/api/v1/account/logout", token: old.accessToken }]);
});

test("already signed-out logout succeeds without contacting the service", async () => {
  const ctx = setup();
  expect(await ctx.manager.logout()).toEqual({ state: "signed-out", revocation: "confirmed" });
  expect(ctx.requests).toHaveLength(0);
  expect(ctx.retired).toHaveLength(0);
});

test("an expired session without an in-flight refresh needs no server request", async () => {
  const now = Date.now();
  const ctx = setup(
    grant({
      accessTokenExpiresAt: now - 2000,
      refreshTokenExpiresAt: now - 1000,
    }),
  );
  expect(await ctx.manager.logout()).toEqual({ state: "signed-out", revocation: "confirmed" });
  expect(ctx.requests).toHaveLength(0);
  expect(ctx.saved()).toBeUndefined();
});

test("a newer login cannot hide a previous logout's local deletion failure", async () => {
  const old = grant();
  const next = grant({ account: { id: randomUUID(), username: "bob" } });
  const response = deferred<unknown>();
  const ctx = setup(old, async (req) => (req.path.endsWith("logout") ? response.promise : next));
  ctx.failForget();
  const logout = ctx.manager.logout();
  await waitForRequest(ctx.requests, "logout");
  await ctx.manager.signIn("login", { origin, username: "bob", password: "long fixture password" });
  response.resolve({ ok: true });
  await expect(logout).rejects.toThrow("无法移除账号登记");
  expect(ctx.manager.status().account?.id).toBe(next.account.id);
  expect(ctx.saved()?.sessionId).toBe(next.sessionId);
});

test("cancelling GitHub login aborts the private polling proof and cannot accept a late grant", async () => {
  const receipt = token();
  const response = deferred<unknown>();
  const ctx = setup(undefined, async (req) => {
    if (req.path.endsWith("status")) return { enabled: true };
    if (req.path.endsWith("start"))
      return {
        authorizationUrl: `https://github.com/login/oauth/authorize?code_challenge=${(req.body as any).codeChallenge}&code_challenge_method=S256`,
        receipt,
        expiresAt: Date.now() + 60_000,
        pollIntervalMs: 1000,
      };
    if (req.path.endsWith("poll")) return response.promise;
    return {};
  });
  const pending = ctx.manager.signInWithGitHub({ origin }).catch(() => "cancelled");
  while (!ctx.requests.some((req) => req.path.endsWith("poll")))
    await new Promise((done) => setTimeout(done, 0));
  ctx.manager.cancelSignIn();
  response.resolve(grant());
  expect(await pending).toBe("cancelled");
  expect(ctx.saved()).toBeUndefined();
  expect(ctx.requests.find((req) => req.path.endsWith("poll"))!.signal!.aborted).toBe(true);
  expect(ctx.requests.some((req) => req.path.endsWith("cancel"))).toBe(true);
});

test("relay cleanup failure cannot skip root-session revocation or leave sign-in permanently pending", async () => {
  const old = grant();
  const ctx = setup(old);
  ctx.failRetire();
  await expect(ctx.manager.logout()).rejects.toThrow("relay store");
  expect(ctx.saved()).toBeUndefined();
  expect(
    ctx.requests.some((req) => req.path.endsWith("logout") && req.token === old.accessToken),
  ).toBe(true);
  const login = setup(old);
  login.failRetire();
  await expect(
    login.manager.signIn("login", { origin, username: "alice", password: "long fixture password" }),
  ).rejects.toThrow("relay store");
  expect(login.manager.status().state).toBe("signed-in");
  expect(login.requests).toHaveLength(0);
});

test("refresh persistence and relay cleanup failures still revoke the rotated root grant", async () => {
  const old = grant({ accessTokenExpiresAt: Date.now() + 1000 });
  const next = grant({ account: old.account, sessionId: old.sessionId });
  const ctx = setup(old, async (req) => (req.path.endsWith("refresh") ? next : {}));
  ctx.failSave();
  ctx.failRetire();
  await expect(ctx.manager.getCredential(origin)).rejects.toThrow("relay store");
  expect(ctx.manager.status().state).toBe("storage-error");
  expect(ctx.writes()).toBe(1);
  expect(ctx.retired).toEqual([{ origin, accountId: old.account.id }]);
  expect(ctx.requests.filter((req) => req.path.endsWith("logout")).map((req) => req.token)).toEqual(
    [next.accessToken],
  );
  await expect(ctx.manager.getCredential(origin)).rejects.toThrow("登录");
});

test("profile edits keep the same session, persist the normalized nickname, and expose no server fields", async () => {
  const old = grant();
  const ctx = setup(old, async () => ({
    account: {
      ...old.account,
      username: "alice-new",
      displayName: "é 👩‍💻",
      accessToken: "private-response-value",
    },
  }));
  const result = await ctx.manager.profile({
    origin,
    accountId: old.account.id,
    action: "update",
    username: " Alice-New ",
    displayName: " e\u0301 👩‍💻 ",
  });
  const request = ctx.requests[0];
  expect(request.method).toBe("PATCH");
  expect(request.path).toBe("/api/v1/account/profile");
  expect(request.token).toBe(old.accessToken);
  expect(request.body).toEqual({ username: "alice-new", displayName: "é 👩‍💻" });
  expect(result.account).toEqual({
    id: old.account.id,
    username: "alice-new",
    displayName: "é 👩‍💻",
  });
  expect(ctx.saved()).toEqual({ ...old, account: result.account });
  expect(ctx.retired).toHaveLength(0);
  expect(JSON.stringify(ctx.events)).not.toContain("private-response-value");
  expect(JSON.stringify(ctx.events)).not.toContain(old.accessToken);
});

test("profile calls reject cross-account authority and invalid names before any request", async () => {
  const old = grant();
  const ctx = setup(old);
  for (const identity of [
    { origin: "https://other.example", accountId: old.account.id },
    { origin, accountId: randomUUID() },
  ]) {
    await expect(ctx.manager.profile({ ...identity, action: "read" })).rejects.toThrow();
  }
  for (const displayName of [
    "",
    " ",
    "a\u0000b",
    "a\u202eb",
    "a\u061cb",
    "\nAlice",
    "\ufeffAlice",
    "a\u200bb",
    "\ud800",
    "界".repeat(65),
  ]) {
    await expect(
      ctx.manager.profile({ origin, accountId: old.account.id, action: "update", displayName }),
    ).rejects.toThrow();
  }
  for (const username of ["ab", "中文名", "a b", "a".repeat(65)]) {
    await expect(
      ctx.manager.profile({ origin, accountId: old.account.id, action: "update", username }),
    ).rejects.toThrow();
  }
  expect(ctx.requests).toHaveLength(0);
  expect(ctx.writes()).toBe(0);
});

test("profile read validates the returned account and saving failure never publishes success", async () => {
  const old = grant();
  for (const account of [
    { ...old.account, id: randomUUID(), displayName: "Alice" },
    { ...old.account, displayName: "bad\u2066name" },
    { ...old.account, displayName: "" },
  ]) {
    const ctx = setup(old, async () => ({ account }));
    await expect(
      ctx.manager.profile({ origin, accountId: old.account.id, action: "read" }),
    ).rejects.toThrow();
    expect(ctx.saved()).toEqual(old);
    expect(ctx.writes()).toBe(0);
  }
  const ctx = setup(old, async () => ({
    account: { ...old.account, displayName: "New nickname" },
  }));
  ctx.failSave();
  await expect(
    ctx.manager.profile({
      origin,
      accountId: old.account.id,
      action: "update",
      displayName: "New nickname",
    }),
  ).rejects.toThrow("无法保存到本机");
  expect(ctx.saved()).toEqual(old);
  expect(ctx.events).toHaveLength(0);
});

test("logout, session replacement and owner closure fence a late profile response", async () => {
  for (const action of ["logout", "replace", "same-account", "owner"] as const) {
    const old = grant();
    const next = grant({
      account: {
        id: action === "same-account" ? old.account.id : randomUUID(),
        username: "bob",
        displayName: "Bob",
      },
    });
    let authorized = true;
    const response = deferred<unknown>();
    const ctx = setup(old, async (request) =>
      request.path.endsWith("profile")
        ? response.promise
        : request.path.endsWith("login")
          ? next
          : request.path.endsWith("logout")
            ? { ok: true }
            : {},
    );
    const result = ctx.manager
      .profile({ origin, accountId: old.account.id, action: "read" }, () => authorized)
      .catch((error) => error);
    await waitForRequest(ctx.requests, "profile");
    if (action === "logout") await ctx.manager.logout();
    else if (action === "owner") authorized = false;
    else
      await ctx.manager.signIn("login", {
        origin,
        username: "bob",
        password: "another fixture password",
      });
    response.resolve({ account: { ...old.account, displayName: "Late nickname" } });
    expect((await result).message).toContain("取消");
    expect(ctx.saved()?.account).toEqual(
      action === "logout" ? undefined : action === "owner" ? old.account : next.account,
    );
  }
});

test("a profile read started before an edit cannot restore its older label", async () => {
  const old = grant();
  const response = deferred<unknown>();
  const ctx = setup(old, async (request) =>
    request.method === "GET"
      ? response.promise
      : { account: { ...old.account, displayName: "New nickname" } },
  );
  const reading = ctx.manager
    .profile({ origin, accountId: old.account.id, action: "read" })
    .catch((error) => error);
  await waitForRequest(ctx.requests);
  await ctx.manager.profile({
    origin,
    accountId: old.account.id,
    action: "update",
    displayName: "New nickname",
  });
  response.resolve({ account: { ...old.account, displayName: "Old nickname" } });
  expect((await reading).message).toContain("取消");
  expect(ctx.saved()?.account.displayName).toBe("New nickname");
});

test("a refresh already in flight preserves a nickname saved after it started", async () => {
  const old = grant();
  const profile = deferred<unknown>();
  const refresh = deferred<unknown>();
  const ctx = setup(old, async (request) =>
    request.path.endsWith("profile") ? profile.promise : refresh.promise,
  );
  const editing = ctx.manager.profile({
    origin,
    accountId: old.account.id,
    action: "update",
    displayName: "New nickname",
  });
  await waitForRequest(ctx.requests);
  old.accessTokenExpiresAt = Date.now() + 1000;
  const refreshing = ctx.manager.getCredential(origin);
  const rotated = grant({
    account: { ...old.account, displayName: "Old nickname" },
    sessionId: old.sessionId,
  });
  profile.resolve({ account: { ...old.account, displayName: "New nickname" } });
  await editing;
  refresh.resolve(rotated);
  expect(await refreshing).toBe(rotated.accessToken);
  expect(ctx.saved()?.account.displayName).toBe("New nickname");
  expect(ctx.saved()?.refreshToken).toBe(rotated.refreshToken);
});

test("another window cannot overlap or cancel an active profile edit", async () => {
  const old = grant();
  const response = deferred<unknown>();
  const ctx = setup(old, async () => response.promise);
  const editing = ctx.manager.profile({
    origin,
    accountId: old.account.id,
    action: "update",
    displayName: "First nickname",
  });
  await waitForRequest(ctx.requests);
  for (const action of ["read", "update"] as const) {
    await expect(
      ctx.manager.profile({
        origin,
        accountId: old.account.id,
        action,
        ...(action === "update" ? { displayName: "Second nickname" } : {}),
      }),
    ).rejects.toThrow("正在保存");
  }
  expect(ctx.requests).toHaveLength(1);
  response.resolve({ account: { ...old.account, displayName: "First nickname" } });
  await editing;
  expect(ctx.saved()?.account.displayName).toBe("First nickname");
});

test("an expired root account lease fails locally without refreshing or retiring credentials", () => {
  const clock = Date.now();
  const saved = grant({
    accessTokenExpiresAt: clock - 10_000,
    refreshTokenExpiresAt: clock - 1,
  });
  const ctx = setup(saved, undefined, undefined, () => clock);
  expect(() => ctx.manager.captureRootAccount(origin, saved.account.id, () => true)).toThrow();
  expect(ctx.requests).toEqual([]);
  expect(ctx.retired).toEqual([]);
  expect(ctx.writes()).toBe(0);
  expect(ctx.saved()).toEqual(saved);
});

test("a previously captured root lease stops at its refresh expiry without changing custody", () => {
  let clock = Date.now();
  const saved = grant({
    accessTokenExpiresAt: clock + 10_000,
    refreshTokenExpiresAt: clock + 20_000,
  });
  const ctx = setup(saved, undefined, undefined, () => clock);
  const lease = ctx.manager.captureRootAccount(origin, saved.account.id, () => true);
  expect(() => lease.current()).not.toThrow();
  clock = saved.refreshTokenExpiresAt;
  expect(() => lease.current()).toThrow();
  expect(ctx.requests).toEqual([]);
  expect(ctx.retired).toEqual([]);
  expect(ctx.writes()).toBe(0);
  expect(ctx.saved()).toEqual(saved);
});

test("access expiry alone does not make a refreshable root identity perform network I/O", () => {
  const clock = Date.now();
  const saved = grant({
    accessTokenExpiresAt: clock - 1,
    refreshTokenExpiresAt: clock + 60_000,
  });
  const ctx = setup(saved, undefined, undefined, () => clock);
  const lease = ctx.manager.captureRootAccount(origin, saved.account.id, () => true);
  expect(() => lease.current()).not.toThrow();
  expect(ctx.requests).toEqual([]);
  expect(ctx.retired).toEqual([]);
  expect(ctx.writes()).toBe(0);
  expect(ctx.saved()).toEqual(saved);
});

test("explicit resume is singleflight and retryable; constructor/status and token refresh never register a computer", async () => {
  const saved = grant();
  const ctx = setup(saved);
  expect(ctx.manager.status().state).toBe("signed-in");
  expect(ctx.activated).toEqual([]);
  expect(ctx.requests).toEqual([]);
  await Promise.all([ctx.manager.resume(), ctx.manager.resume()]);
  expect(ctx.activated).toEqual([{ origin, accountId: saved.account.id }]);
  await ctx.manager.resume();
  await ctx.manager.getCredential(origin, saved.account.id);
  expect(ctx.activated).toEqual([
    { origin, accountId: saved.account.id },
    { origin, accountId: saved.account.id },
  ]);
  expect(ctx.requests).toEqual([]);
});

test("relay failure leaves successful account login usable and retryable by explicit resume", async () => {
  const saved = grant();
  const ctx = setup(
    undefined,
    async () => saved,
    undefined,
    undefined,
    async () => {
      throw new Error("relay unavailable");
    },
  );
  expect(
    (await ctx.manager.signIn("login", { origin, username: "alice", password: "long-password" }))
      .state,
  ).toBe("signed-in");
  expect(ctx.saved()?.sessionId).toBe(saved.sessionId);
  await ctx.manager.resume();
  expect(ctx.activated).toHaveLength(2);
  expect(ctx.requests.map((request) => request.path)).toEqual(["/api/v1/account/login"]);
});

test("relay discovery accepts only the signed-in exact origin and supported account handoff version", async () => {
  const relay = {
    enabled: true,
    directoryOrigin: origin,
    protocolVersion: 1,
    accountHandoffVersion: 1,
  };
  for (const invalid of [
    { ...relay, directoryOrigin: "https://attacker.example" },
    { ...relay, accountHandoffVersion: 2 },
  ]) {
    const ctx = setup(undefined, async () => ({
      registrationAllowed: true,
      githubEnabled: false,
      relay: invalid,
    }));
    await expect(ctx.manager.capabilities(origin)).rejects.toThrow();
    expect(ctx.requests[0]!.token).toBeUndefined();
  }
  const ctx = setup(undefined, async () => ({
    registrationAllowed: true,
    githubEnabled: false,
    relay,
  }));
  expect((await ctx.manager.capabilities(origin)).relay).toEqual(relay);
});

test("logout while the asynchronous keyring is protecting a rotated grant retires it before commit", async () => {
  const saved = grant({ accessTokenExpiresAt: Date.now() - 1 });
  const rotated = grant({ account: saved.account, sessionId: saved.sessionId });
  let persisted: SavedCloudAccount | undefined = saved;
  const entered = deferred<void>(),
    release = deferred<void>();
  const manager = new CloudAccountManager({
    store: {
      load: async () => persisted,
      preflight: async () => {},
      save: async (value, current) => {
        entered.resolve();
        await release.promise;
        current?.();
        persisted = value;
      },
      forget: () => {
        persisted = undefined;
      },
    },
    request: async (input) => (input.path.endsWith("/refresh") ? rotated : {}),
    openExternal: async () => {},
    changed: () => {},
  });
  const token = manager.getCredential(origin, saved.account.id);
  await entered.promise;
  await manager.logout();
  release.resolve();
  await expect(token).rejects.toThrow();
  expect(persisted).toBeUndefined();
  expect(manager.status()).toEqual({ state: "signed-out" });
  manager.dispose();
});
test("a sign-in rejected by keyring preflight leaves the saved session's relay activation valid", async () => {
  const saved = grant();
  const activating = deferred<void>();
  let stillAuthorized: (() => boolean) | undefined;
  const ctx = setup(saved, undefined, undefined, undefined, async (_identity, authorized) => {
    stillAuthorized = authorized;
    await activating.promise;
  });
  const resumed = ctx.manager.resume();
  await settleConnection();
  expect(stillAuthorized?.()).toBe(true);
  ctx.unavailable();
  await expect(
    ctx.manager.signIn("login", { origin, username: "alice", password: "long password here" }),
  ).rejects.toThrow("keyring");
  expect(stillAuthorized?.()).toBe(true);
  expect(ctx.manager.status().state).toBe("signed-in");
  expect(ctx.requests).toHaveLength(0);
  activating.resolve();
  await resumed;
});
