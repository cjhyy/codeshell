import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../src/test-utils/renderHook.js";
import { AccountSessionProvider, useAccountSession } from "./AccountSessionProvider.js";
import { AccountSettings } from "./AccountSettings.js";
import { AdminConsole } from "./AdminConsole.js";
import { WebsiteLogin } from "./WebsiteLogin.js";
import type { WebsiteRoute } from "./website-routes.js";
import { AccountFeaturesContext } from "./useAccountFeature.js";
import type { AccountFeatureSnapshot } from "../src/account/features.js";

const accountId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const otherSessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const deviceId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const phoneId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const nativeFetch = globalThis.fetch;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  globalThis.fetch = nativeFetch;
});
function all(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(all)];
}
function text(node: any): string {
  return `${node.nodeValue ?? node.textContent ?? ""}${Array.from(node.childNodes ?? [])
    .map(text)
    .join("")}`;
}
function props(node: any) {
  return node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];
}
function control(container: HTMLElement, tag: string, match: (node: any) => boolean) {
  const node = all(container).find((item) => item.tagName === tag && match(item));
  if (!node) throw new Error(`Missing controlled ${tag}`);
  return props(node);
}
async function action(run: () => unknown) {
  await act(async () => {
    run();
    await flushMicrotasks();
  });
}
async function until(predicate: () => boolean) {
  for (let index = 0; index < 200; index++) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error("Controlled browser operation did not reach its boundary");
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture({
  role = "member",
  hasPassword = true,
  section = "profile",
  admin = false,
  signedIn = true,
  renderLogin = false,
  legacyLogins = false,
  registration = false,
  featureResponse = {} as unknown,
  capabilityResponse = undefined as (() => Response | Promise<Response>) | undefined,
} = {}) {
  ensureMiniDom();
  for (const [name, value] of [
    ["location", new URL("https://cloud.fixture.invalid/")],
    ["confirm", () => true],
    ["open", () => popup],
    ["focus", () => {}],
    ["isSecureContext", true],
  ] as const) {
    const previous = Object.getOwnPropertyDescriptor(window, name);
    Object.defineProperty(window, name, { configurable: true, value });
    cleanups.push(() => {
      if (previous) Object.defineProperty(window, name, previous);
      else delete (window as any)[name];
    });
  }
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const priorCredential = Object.getOwnPropertyDescriptor(globalThis, "PublicKeyCredential");
  Object.defineProperty(globalThis, "PublicKeyCredential", {
    configurable: true,
    value: function PublicKeyCredential() {},
  });
  cleanups.push(() => {
    if (priorCredential) Object.defineProperty(globalThis, "PublicKeyCredential", priorCredential);
    else delete (globalThis as any).PublicKeyCredential;
  });
  let queue = Promise.resolve();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      credentials: {
        async get() {
          const bytes = new Uint8Array([1, 2, 3]).buffer;
          return {
            id: "AQID",
            rawId: bytes,
            type: "public-key",
            response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes },
            getClientExtensionResults: () => ({}),
          };
        },
      },
      locks: {
        request(_name: string, _options: unknown, operation: () => Promise<unknown>) {
          const current = queue.then(operation);
          queue = current.then(
            () => {},
            () => {},
          );
          return current;
        },
      },
    },
  });
  cleanups.push(() => {
    if (priorNavigator) Object.defineProperty(globalThis, "navigator", priorNavigator);
    else delete (globalThis as any).navigator;
  });
  const popup = { location: { href: "" }, opener: undefined, close() {}, blur() {} };
  let authenticated = signedIn;
  let currentSessionId = sessionId;
  let profile = { id: accountId, username: "fixture-user", displayName: "原昵称", role };
  let sessions = [
    {
      id: sessionId,
      kind: "account",
      deviceName: "当前浏览器",
      current: true,
      createdAt: 1,
      expiresAt: Date.now() + 600000,
    },
    {
      id: otherSessionId,
      kind: "account",
      deviceName: "旧浏览器",
      current: false,
      createdAt: 1,
      expiresAt: Date.now() + 600000,
    },
  ];
  const listed = { createdAt: 1, lastSeenAt: 2, online: false, using: [] as string[] };
  let devices: any[] = [
    { ...listed, id: deviceId, kind: "browser", name: "Chrome · macOS", current: true },
    {
      ...listed,
      id: phoneId,
      kind: "phone",
      name: "iPhone 17 Pro",
      current: false,
      online: true,
      using: ["书房的 Mac"],
    },
  ];
  let accountFeatures = featureResponse;
  const overview = () => ({
    features: accountFeatures,
    account: profile,
    security: { hasPassword, githubLinked: false },
    capabilities: {
      sessions: true,
      passwordChange: hasPassword,
      admin: role === "admin",
      links: false,
    },
    stats: { activeSessions: sessions.length, loginMethods: 1 },
  });
  const snapshot = () => ({
    authenticated,
    cloudTarget: { enabled: false },
    ...(authenticated
      ? {
          csrfToken: "C".repeat(43),
          account: profile,
          overview: overview(),
          session: { id: currentSessionId, expiresAt: Date.now() + 600000 },
        }
      : { refreshRequired: false }),
  });
  const calls: Array<{ path: string; init?: RequestInit; body?: any }> = [];
  const overrides = new Map<
    string,
    (call: (typeof calls)[number]) => Response | Promise<Response>
  >();
  globalThis.fetch = (async (url, init) => {
    const path = String(url);
    expect(path.startsWith("/api/v1/account/")).toBe(true);
    const call = { path, init, body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    const override = overrides.get(`${init?.method ?? "GET"} ${path}`);
    if (override) return override(call);
    if (path === "/api/v1/account/status")
      return (
        capabilityResponse?.() ??
        Response.json({ registrationAllowed: true, githubEnabled: true, features: {} })
      );
    if (path === "/api/v1/account/web/session") {
      if (init?.method === "POST") authenticated = true;
      return Response.json(snapshot());
    }
    if (path === "/api/v1/account/login" || path === "/api/v1/account/register")
      return Response.json({
        account: profile,
        sessionId,
        accessToken: "A".repeat(43),
        refreshToken: "R".repeat(43),
        accessTokenExpiresAt: Date.now() + 600000,
        refreshTokenExpiresAt: Date.now() + 86400000,
      });
    if (path === "/api/v1/account/web/overview") return Response.json(overview());
    if (path === "/api/v1/account/web/passkeys")
      return Response.json({
        passkeys: [],
        bootstrap: { password: hasPassword, github: !hasPassword },
      });
    if (path === "/api/v1/account/web/passkeys/authentication/options") {
      expect(call.body).toEqual({ purpose: "github-link", target: accountId });
      return Response.json({
        ceremonyId: "K".repeat(43),
        optionsJSON: {
          rpId: "cloud.fixture.invalid",
          challenge: "Q".repeat(43),
          userVerification: "required",
        },
      });
    }
    if (path === "/api/v1/account/web/passkeys/authentication/verify")
      return Response.json({ stepUpToken: "S".repeat(43), expiresAt: Date.now() + 60000 });
    if (path === "/api/v1/account/web/profile") {
      if (init?.method === "PATCH") profile = { ...profile, ...call.body };
      const { id, username, displayName } = profile;
      return Response.json({ account: { id, username, displayName } });
    }
    if (path === "/api/v1/account/web/sessions")
      return Response.json({ sessions, total: sessions.length, hasMore: false });
    if (path.startsWith("/api/v1/account/web/sessions/") && init?.method === "DELETE") {
      sessions = sessions.filter((item) => item.id !== path.split("/").at(-1));
      return Response.json({ ok: true, current: false });
    }
    if (path === "/api/v1/account/web/device") return Response.json({ device: { id: deviceId } });
    if (path === "/api/v1/account/web/devices" && legacyLogins)
      return Response.json({ error: "account_endpoint_not_found" }, { status: 404 });
    if (path === "/api/v1/account/web/devices") return Response.json({ devices });
    if (path.startsWith("/api/v1/account/web/devices/")) {
      const id = path.split("/").at(-1);
      if (init?.method === "DELETE") devices = devices.filter((item) => item.id !== id);
      else devices = devices.map((item) => (item.id === id ? { ...item, ...call.body } : item));
      return Response.json({ ok: true });
    }
    if (path === "/api/v1/account/web/logout") {
      authenticated = false;
      return Response.json({ ok: true });
    }
    if (path === "/api/v1/account/web/github/cancel") return Response.json({ ok: true });
    throw new Error(`Unexpected controlled Account request ${init?.method ?? "GET"} ${path}`);
  }) as typeof fetch;
  let context!: ReturnType<typeof useAccountSession>;
  let featureViews: AccountFeatureSnapshot | null = null;
  function Content() {
    context = useAccountSession();
    featureViews = React.useContext(AccountFeaturesContext);
    const route: WebsiteRoute = admin
      ? { kind: "admin", section: "users" }
      : { kind: "account", section: section as any };
    return context.session?.authenticated ? (
      route.kind === "admin" ? (
        <AdminConsole
          key={`${context.session.account!.id}:${context.session.session!.id}`}
          section={route.section}
          go={() => {}}
        />
      ) : (
        <AccountSettings
          go={() => {}}
          key={`${context.session.account!.id}:${context.session.session!.id}`}
          route={route}
        />
      )
    ) : renderLogin ? (
      <WebsiteLogin registration={registration} />
    ) : (
      <p>请登录</p>
    );
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  cleanups.push(async () => {
    await action(() => root.unmount());
  });
  await action(() =>
    root.render(
      <React.StrictMode>
        <AccountSessionProvider>
          <Content />
        </AccountSessionProvider>
      </React.StrictMode>,
    ),
  );
  await until(() => context.ready && !context.busy);
  await action(() => {});
  return {
    container,
    calls,
    overrides,
    snapshot,
    get features() {
      return featureViews!;
    },
    setFeatures(value: unknown) {
      accountFeatures = value;
    },
    switchIdentity() {
      profile = {
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        username: "next-user",
        displayName: "新账号昵称",
        role,
      };
      currentSessionId = otherSessionId;
    },
    get context() {
      return context;
    },
  };
}

test("a restored website cookie opens account settings without another login or any runtime request", async () => {
  const view = await fixture();
  expect(text(view.container)).toContain("昵称用于显示，用户名用于密码登录");
  expect(
    control(view.container, "INPUT", (node) => props(node).autoComplete === "nickname").value,
  ).toBe("原昵称");
  expect(view.calls.some((call) => call.path.includes("/login"))).toBe(false);
  expect(view.calls.every((call) => call.path.startsWith("/api/v1/account/"))).toBe(true);
});

test.each([{ role: "member" }, { role: "admin" }])(
  "profile edits preserve $role role from the authoritative session",
  async ({ role }) => {
    const view = await fixture({ role });
    const profile = await view.context.request<{ account: Record<string, unknown> }>("/profile");
    expect(Object.keys(profile.account).sort()).toEqual(["displayName", "id", "username"]);
    await action(() =>
      control(view.container, "INPUT", (node) => props(node).autoComplete === "nickname").onChange({
        target: { value: "新昵称 <script>" },
      }),
    );
    await action(() =>
      control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }),
    );
    const patch = view.calls.find((call) => call.init?.method === "PATCH")!;
    expect(patch.body).toEqual({ displayName: "新昵称 <script>" });
    expect(new Headers(patch.init?.headers).get("X-CodeShell-CSRF")).toBe("C".repeat(43));
    expect(new Headers(patch.init?.headers).has("Authorization")).toBe(false);
    expect(text(view.container)).toContain("账号资料已保存");
    expect(view.context.session?.account?.role).toBe(role);
    expect(all(view.container).some((node) => node.tagName === "SCRIPT")).toBe(false);
  },
);

test.each([
  { field: "displayName", input: "nickname", original: "原昵称", next: "修改后的昵称" },
  { field: "username", input: "username", original: "fixture-user", next: "renamed-user" },
])("a saved $field can be changed back without leaving the settings page", async (change) => {
  const view = await fixture();
  const edit = async (value: string) => {
    await action(() =>
      control(
        view.container,
        "INPUT",
        (node) => props(node).autoComplete === change.input,
      ).onChange({
        target: { value },
      }),
    );
    await action(() =>
      control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }),
    );
  };
  await edit(change.next);
  await until(() => !view.context.busy);
  expect(view.snapshot().account?.[change.field as "displayName" | "username"]).toBe(change.next);
  await edit(change.original);
  await until(() => !view.context.busy);
  expect(
    view.calls.filter((call) => call.init?.method === "PATCH").map((call) => call.body),
  ).toEqual([{ [change.field]: change.next }, { [change.field]: change.original }]);
  expect(view.snapshot().account?.[change.field as "displayName" | "username"]).toBe(
    change.original,
  );
  expect(text(view.container)).toContain("账号资料已保存");
});

test("a malformed profile result cannot replace the saved form baseline", async () => {
  const view = await fixture();
  view.overrides.set("PATCH /api/v1/account/web/profile", () =>
    Response.json({
      account: { id: accountId, username: "bad username", displayName: null },
    }),
  );
  await action(() =>
    control(view.container, "INPUT", (node) => props(node).autoComplete === "nickname").onChange({
      target: { value: "未确认的昵称" },
    }),
  );
  await action(() => control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }));
  expect(text(view.container)).toContain("账号资料结果无效");
  expect(text(view.container)).not.toContain("账号资料已保存");
  expect(
    control(view.container, "INPUT", (node) => props(node).autoComplete === "nickname").value,
  ).toBe("未确认的昵称");
  view.overrides.delete("PATCH /api/v1/account/web/profile");
  await action(() => control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }));
  expect(view.snapshot().account?.displayName).toBe("未确认的昵称");
  expect(text(view.container)).toContain("账号资料已保存");
});

test("a delayed profile save cannot update the new account after its session changes", async () => {
  const view = await fixture();
  const late = deferred<Response>();
  view.overrides.set("PATCH /api/v1/account/web/profile", () => late.promise);
  await action(() =>
    control(view.container, "INPUT", (node) => props(node).autoComplete === "nickname").onChange({
      target: { value: "旧账号晚到的修改" },
    }),
  );
  await action(() => control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }));
  await until(() => view.calls.some((call) => call.init?.method === "PATCH"));
  view.switchIdentity();
  await action(() => view.context.restore());
  await until(() => !view.context.busy);
  const restoredRequests = view.calls.filter((call) => call.path.endsWith("/web/session")).length;
  late.resolve(
    Response.json({
      account: {
        id: accountId,
        username: "fixture-user",
        displayName: "旧账号晚到的修改",
      },
    }),
  );
  await action(() => {});
  expect(view.context.session?.account?.username).toBe("next-user");
  expect(
    control(view.container, "INPUT", (node) => props(node).autoComplete === "nickname").value,
  ).toBe("新账号昵称");
  expect(text(view.container)).not.toContain("账号资料已保存");
  expect(text(view.container)).not.toContain("旧账号晚到的修改");
  expect(view.calls.filter((call) => call.path.endsWith("/web/session"))).toHaveLength(
    restoredRequests,
  );
});

test("a member administrator URL never requests administrator data", async () => {
  const view = await fixture({ admin: true });
  expect(text(view.container)).toContain("当前账号没有管理员权限");
  expect(view.calls.some((call) => call.path.includes("/admin/"))).toBe(false);
});

test("GitHub-only accounts expose no first-password mutation form", async () => {
  const view = await fixture({ section: "security", hasPassword: false });
  expect(text(view.container)).toContain("请继续使用 GitHub");
  expect(
    all(view.container).some((node) => node.tagName === "INPUT" && props(node).type === "password"),
  ).toBe(false);
  expect(view.calls.some((call) => call.path.endsWith("/password"))).toBe(false);
});

test("logout clears the private settings before the server responds and ignores old data", async () => {
  const view = await fixture();
  const late = deferred<Response>();
  view.overrides.set("POST /api/v1/account/web/logout", () => late.promise);
  let logout!: Promise<boolean>;
  await action(() => {
    logout = view.context.logout();
  });
  expect(text(view.container)).toContain("请登录");
  expect(text(view.container)).not.toContain("账号资料");
  late.resolve(Response.json({ ok: true }));
  await action(() => logout);
  expect(view.context.session?.authenticated).toBe(false);
});

test("cancelled GitHub association cannot publish a late failure over a fresh settings status", async () => {
  const view = await fixture({ section: "connections" });
  const late = deferred<Response>();
  view.overrides.set("POST /api/v1/account/web/github/start", (call) => {
    expect(call.body.stepUpToken).toBe("S".repeat(43));
    return Response.json({
      authorizationUrl: `https://github.com/login/oauth/authorize?scope=read%3Auser&code_challenge_method=S256&code_challenge=${call.body.codeChallenge}`,
      receipt: "R".repeat(43),
      expiresAt: Date.now() + 60000,
      pollIntervalMs: 1000,
    });
  });
  view.overrides.set("POST /api/v1/account/web/github/poll", () => late.promise);
  let flow!: Promise<void>;
  await action(() => {
    flow = view.context.github("link");
  });
  await until(() => view.calls.some((call) => call.path.endsWith("/github/poll")));
  await action(() => view.context.cancelGithub());
  late.resolve(
    Response.json({ error: "github_login_failed", reason: "provider_timeout" }, { status: 502 }),
  );
  await action(() => flow);
  expect(view.context.session?.account?.id).toBe(accountId);
  expect(view.context.error).toBe("");
  expect(view.context.status).toContain("已取消关联");
});

test("password login exchanges its transient grant at the fixed Account path and exposes only cookie metadata", async () => {
  const view = await fixture();
  await action(() => view.context.logout());
  await until(() => !view.context.busy);
  let result!: Promise<boolean>;
  await action(() => {
    result = view.context.signIn("login", {
      username: "fixture-user",
      password: "synthetic password",
    });
  });
  await result;
  await action(() => {});
  expect(view.context.session?.authenticated).toBe(true);
  expect("accessToken" in view.context.session!).toBe(false);
  expect("refreshToken" in view.context.session!).toBe(false);
  const native = view.calls.find((call) => call.path === "/api/v1/account/login")!;
  const exchange = view.calls.find(
    (call) => call.path === "/api/v1/account/web/session" && call.init?.method === "POST",
  )!;
  expect(native.init?.credentials).toBe("omit");
  expect(exchange.body).toEqual({ refreshToken: "R".repeat(43) });
  expect(new Headers(exchange.init?.headers).get("Authorization")).toBe("Bearer " + "A".repeat(43));
  expect(view.calls.some((call) => call.path === "/api/v1/account/web/login")).toBe(false);
});

test("an expired browser root returns to a usable password login even while its invalid cookies remain", async () => {
  const view = await fixture();
  view.overrides.set("GET /api/v1/account/web/session", () =>
    Response.json({ error: "authentication_required" }, { status: 401 }),
  );
  view.overrides.set("GET /api/v1/account/web/profile", () =>
    Response.json({ error: "authentication_required" }, { status: 401 }),
  );
  await action(() => view.context.request("/profile").catch(() => {}));
  expect(view.context.session?.authenticated).toBe(false);
  expect(view.context.ready).toBe(true);
  let login!: Promise<boolean>;
  await action(() => {
    login = view.context.signIn("login", {
      username: "fixture-user",
      password: "synthetic password",
    });
  });
  expect(await login).toBe(true);
  await action(() => {});
  expect(view.context.session?.authenticated).toBe(true);
});

test("a refresh timer rejected by the Account authority clears both private UI and client authority", async () => {
  const view = await fixture();
  view.overrides.set("GET /api/v1/account/web/session", () =>
    Response.json({ ...view.snapshot(), session: { id: sessionId, expiresAt: Date.now() + 7000 } }),
  );
  await action(() => view.context.restore());
  await until(() => !view.context.busy);
  view.overrides.set("GET /api/v1/account/web/session", () =>
    Response.json({ error: "authentication_required" }, { status: 401 }),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await flushMicrotasks();
  });
  expect(view.context.session?.authenticated).toBe(false);
  expect(view.context.error).toContain("登录已过期");
  expect(text(view.container)).not.toContain("账号资料");
});

test("successful GitHub login exchanges its grant and becomes usable without waiting for receipt cleanup", async () => {
  const view = await fixture();
  await action(() => view.context.logout());
  await until(() => !view.context.busy);
  const cleanupResponse = deferred<Response>();
  view.overrides.set("POST /api/v1/account/github/start", (call) =>
    Response.json({
      authorizationUrl: `https://github.com/login/oauth/authorize?scope=read%3Auser&code_challenge_method=S256&code_challenge=${call.body.codeChallenge}`,
      receipt: "R".repeat(43),
      expiresAt: Date.now() + 60000,
      pollIntervalMs: 1000,
    }),
  );
  view.overrides.set("POST /api/v1/account/github/poll", () =>
    Response.json({
      account: { id: accountId },
      sessionId,
      accessToken: "A".repeat(43),
      refreshToken: "R".repeat(43),
      accessTokenExpiresAt: Date.now() + 600000,
    }),
  );
  view.overrides.set("POST /api/v1/account/github/cancel", () => cleanupResponse.promise);
  let completed = false;
  await action(() =>
    view.context.github("login").then(() => {
      completed = true;
    }),
  );
  await until(() => completed);
  expect(view.context.session?.authenticated).toBe(true);
  expect(view.context.busy).toBe(false);
  expect(view.calls.some((call) => call.path === "/api/v1/account/web/github/start")).toBe(false);
  cleanupResponse.resolve(Response.json({ ok: true }));
});

test("restoring a live account retries failed login capabilities without signing it out", async () => {
  let unavailable = true;
  const view = await fixture({
    capabilityResponse: () =>
      unavailable
        ? Response.json({}, { status: 503 })
        : Response.json({ registrationAllowed: true, githubEnabled: true, features: {} }),
  });
  expect(view.context.githubEnabled).toBe(false);
  expect(view.context.session?.account?.id).toBe(accountId);
  unavailable = false;
  await action(() => view.context.restore());
  await until(() => !view.context.busy);
  expect(view.context.githubEnabled).toBe(true);
  expect(view.context.registrationAllowed).toBe(true);
  expect(view.context.session?.account?.id).toBe(accountId);
  const reads = view.calls.filter((call) => call.path === "/api/v1/account/status");
  expect(reads.length).toBeGreaterThanOrEqual(2);
  for (const call of reads) {
    expect(call.init?.credentials).toBe("omit");
    expect(call.init?.redirect).toBe("error");
    expect(call.init?.cache).toBe("no-store");
    expect(call.init?.headers).toBeUndefined();
  }
});

test("the login page distinguishes unavailable capabilities and retries without reloading its session", async () => {
  let unavailable = true;
  const view = await fixture({
    signedIn: false,
    renderLogin: true,
    capabilityResponse: () =>
      unavailable
        ? Response.json({}, { status: 503 })
        : Response.json({ registrationAllowed: true, githubEnabled: true, features: {} }),
  });
  expect(view.context.ready).toBe(true);
  expect(view.context.loginCapabilitiesError).toContain("登录方式暂时无法读取");
  expect(text(view.container)).toContain("重试读取登录方式");
  const sessionReads = view.calls.filter((call) => call.path.endsWith("/web/session")).length;
  unavailable = false;
  await action(() =>
    control(view.container, "BUTTON", (node) => text(node) === "重试读取登录方式").onClick(),
  );
  await until(() => !view.context.loginCapabilitiesLoading);
  expect(view.context.loginCapabilitiesError).toBe("");
  expect(view.context.githubEnabled).toBe(true);
  expect(text(view.container)).toContain("没有账号？创建账号");
  expect(view.calls.filter((call) => call.path.endsWith("/web/session"))).toHaveLength(
    sessionReads,
  );
});

test("focus rereads operator login options and leaves the active account intact", async () => {
  const view = await fixture();
  view.overrides.set("GET /api/v1/account/status", () =>
    Response.json({ registrationAllowed: false, githubEnabled: false, features: {} }),
  );
  await action(() => window.dispatchEvent({ type: "focus" } as Event));
  await until(() => !view.context.busy && !view.context.loginCapabilitiesLoading);
  expect(view.context.registrationAllowed).toBe(false);
  expect(view.context.githubEnabled).toBe(false);
  expect(view.context.loginCapabilitiesError).toBe("");
  expect(view.context.session?.account?.id).toBe(accountId);
  expect(view.calls.some((call) => call.path.endsWith("/logout"))).toBe(false);
});

test("a focus refresh keeps account preferences bound instead of reverting to device defaults", async () => {
  const view = await fixture({
    featureResponse: { "sync.preferences": { version: 1, enabled: true } },
  });
  view.overrides.set("GET /api/v1/account/web/context", () =>
    Response.json({ error: "fixture" }, { status: 503 }),
  );
  expect(view.context.preferences.available).toBe(true);
  const held = deferred<Response>();
  view.overrides.set("GET /api/v1/account/web/session", () => held.promise);
  await action(() => window.dispatchEvent({ type: "focus" } as Event));
  await until(() => view.context.busy);
  // Unbinding here would apply no account theme or language until the restore settles.
  expect(view.context.preferences.available).toBe(true);
  held.resolve(Response.json(view.snapshot()));
  await until(() => !view.context.busy);
  expect(view.context.preferences.available).toBe(true);
});

test("closing registration returns to login without obsolete registration errors", async () => {
  const view = await fixture({ signedIn: false, renderLogin: true });
  await action(() =>
    control(view.container, "BUTTON", (node) => text(node) === "没有账号？创建账号").onClick(),
  );
  await action(() => {
    control(view.container, "INPUT", (node) => props(node).autoComplete === "username").onChange({
      target: { value: "x" },
    });
    control(
      view.container,
      "INPUT",
      (node) => props(node).autoComplete === "new-password",
    ).onChange({
      target: { value: "fixture-password-12345" },
    });
  });
  await action(() => control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }));
  expect(text(view.container)).toContain("用户名须为 3–64 位");
  view.overrides.set("GET /api/v1/account/status", () =>
    Response.json({ registrationAllowed: false, githubEnabled: false, features: {} }),
  );
  await action(() => window.dispatchEvent({ type: "focus" } as Event));
  await until(() => !view.context.busy && !view.context.loginCapabilitiesLoading);
  expect(text(view.container)).not.toContain("用户名须为 3–64 位");
  expect(text(view.container)).not.toContain("确认密码");
  expect(
    control(view.container, "INPUT", (node) => props(node).autoComplete === "current-password")
      .value,
  ).toBe("fixture-password-12345");
  await action(() =>
    control(view.container, "INPUT", (node) => props(node).autoComplete === "username").onChange({
      target: { value: "fixture-user" },
    }),
  );
  await action(() => control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }));
  await until(() => !view.context.busy);
  expect(view.context.session?.authenticated).toBe(true);
  expect(view.calls.some((call) => call.path.endsWith("/register"))).toBe(false);
});

test("late capability failure from an older operation cannot overwrite logout discovery", async () => {
  const view = await fixture();
  const old = deferred<Response>();
  view.overrides.set("GET /api/v1/account/status", () => old.promise);
  await action(() => view.context.refreshLoginCapabilities());
  expect(view.context.loginCapabilitiesLoading).toBe(true);
  view.overrides.set("GET /api/v1/account/status", () =>
    Response.json({ registrationAllowed: false, githubEnabled: true, features: {} }),
  );
  await action(() => view.context.logout());
  await until(() => !view.context.busy && !view.context.loginCapabilitiesLoading);
  expect(view.context.session?.authenticated).toBe(false);
  old.resolve(Response.json({}, { status: 503 }));
  await action(() => {});
  expect(view.context.loginCapabilitiesError).toBe("");
  expect(view.context.githubEnabled).toBe(true);
  expect(view.context.registrationAllowed).toBe(false);
  expect(view.context.session?.authenticated).toBe(false);
});

test("unavailable or malformed login options do not block an existing password account", async () => {
  const view = await fixture({
    signedIn: false,
    capabilityResponse: () => Response.json({ registrationAllowed: "yes", githubEnabled: true }),
  });
  expect(view.context.loginCapabilitiesError).toContain("登录方式数据无效");
  expect(view.context.ready).toBe(true);
  await action(() =>
    view.context.signIn("login", { username: "fixture-user", password: "fixture-password-12345" }),
  );
  await until(() => !view.context.busy && !view.context.loginCapabilitiesLoading);
  expect(view.context.session?.account?.id).toBe(accountId);
  expect(view.context.session?.authenticated).toBe(true);
  expect(view.context.githubEnabled).toBe(false);
  expect(view.context.error).toBe("");
});

const enabledFeatures = {
  "links.remote": { version: 1, enabled: true },
  "relay.phone": { version: 1, enabled: true },
  "devices.dispatch": { version: 1, enabled: true },
};
const featureStatus = (features: unknown = enabledFeatures) =>
  Response.json({ registrationAllowed: true, githubEnabled: true, features });

test("website features use anonymous discovery, account policy and browser support independently", async () => {
  const view = await fixture({ signedIn: false, capabilityResponse: () => featureStatus() });
  expect(view.features["links.remote"].state).toBe("sign-in");
  expect(view.features["relay.phone"].state).toBe("sign-in");
  expect(view.features["devices.dispatch"].state).toBe("hidden");
  view.setFeatures(enabledFeatures);
  await action(() =>
    view.context.signIn("login", { username: "fixture-user", password: "fixture-password-12345" }),
  );
  await until(() => !view.context.busy);
  expect(view.features["links.remote"].state).toBe("ready");
  expect(view.features["relay.phone"].state).toBe("ready");
  await action(() => view.context.logout());
  await until(() => !view.context.busy);
  expect(view.features["links.remote"].state).toBe("sign-in");
});

test.each([{}, null, { "links.remote": { version: 2, enabled: true } }])(
  "explicit unsupported or empty account features fail closed (%j)",
  async (features) => {
    const view = await fixture({
      featureResponse: features,
      capabilityResponse: () => featureStatus(),
    });
    expect(view.features["links.remote"].state).toBe("hidden");
    expect(view.features["relay.phone"].state).toBe("hidden");
  },
);

test.each(["deployment", "account"])(
  "missing %s feature declarations cannot be supplied by a cloud-session target",
  async (missingLayer) => {
    const cloudOrigin = "https://cloud.fixture.invalid";
    const features = {
      "cloud.projects": { version: 1, enabled: true, params: { cloudOrigin } },
    };
    const view = await fixture({
      featureResponse: features,
      capabilityResponse: () => featureStatus(features),
    });
    expect(view.features["cloud.projects"].state).toBe("ready");
    view.overrides.set("GET /api/v1/account/status", () =>
      missingLayer === "deployment"
        ? Response.json({ registrationAllowed: true, githubEnabled: true })
        : featureStatus(features),
    );
    const original = view.snapshot();
    const { features: _features, ...withoutFeatures } = original.overview!;
    const overview = missingLayer === "account" ? withoutFeatures : original.overview;
    view.overrides.set("GET /api/v1/account/web/session", () =>
      Response.json({
        ...original,
        overview,
        cloudTarget: {
          enabled: true,
          cloudOrigin,
          accountOrigin: cloudOrigin,
          installationId: accountId,
        },
      }),
    );
    view.overrides.set("GET /api/v1/account/web/overview", () => Response.json(overview));
    await action(() => view.context.restore());
    await until(() => !view.context.busy);
    expect(view.context.session?.cloudTarget?.cloudOrigin).toBe(cloudOrigin);
    expect(view.context.registrationAllowed).toBe(true);
    expect(view.context.githubEnabled).toBe(true);
    expect(view.features["cloud.projects"].state).toBe("hidden");
  },
);

test("known website features degrade offline and recover without replacing the account", async () => {
  const view = await fixture({
    featureResponse: enabledFeatures,
    capabilityResponse: () => featureStatus(),
  });
  view.overrides.set("GET /api/v1/account/status", () => Response.json({}, { status: 503 }));
  await action(() => view.context.refreshLoginCapabilities());
  await until(() => !view.context.loginCapabilitiesLoading);
  expect(view.context.session?.account?.id).toBe(accountId);
  expect(view.features["links.remote"]).toEqual({
    id: "links.remote",
    state: "pending",
    reason: "service_unreachable",
  });
  view.overrides.set("GET /api/v1/account/status", () => featureStatus());
  await action(() => view.context.refreshLoginCapabilities());
  await until(() => !view.context.loginCapabilitiesLoading);
  expect(view.features["links.remote"].state).toBe("ready");
  view.switchIdentity();
  view.setFeatures({});
  await action(() => view.context.restore());
  await until(() => !view.context.busy);
  expect(view.context.session?.account?.id).not.toBe(accountId);
  expect(view.features["links.remote"].state).toBe("hidden");
});

test("the fixed registration screen opens creation mode and explains a closed service", async () => {
  const view = await fixture({ signedIn: false, renderLogin: true, registration: true });
  expect(text(view.container)).toContain("创建你的账号");
  expect(text(view.container)).toContain("返回 CodeShell 客户端登录");
  view.overrides.set("GET /api/v1/account/status", () =>
    Response.json({ registrationAllowed: false, githubEnabled: false, features: {} }),
  );
  await action(() => view.context.refreshLoginCapabilities());
  await until(() => !view.context.loginCapabilitiesLoading);
  expect(text(view.container)).toContain("当前服务未开放注册");
  expect(text(view.container)).not.toContain("确认密码");
});

test("starting another sign-in immediately drops the previous account feature grant", async () => {
  const view = await fixture({
    featureResponse: enabledFeatures,
    capabilityResponse: () => featureStatus(),
  });
  expect(view.features["links.remote"].state).toBe("ready");
  const pendingLogin = deferred<Response>();
  view.overrides.set("POST /api/v1/account/login", () => pendingLogin.promise);
  let login!: Promise<boolean>;
  await action(() => {
    login = view.context.signIn("login", {
      username: "other-user",
      password: "fixture-password-12345",
    });
  });
  expect(view.features["links.remote"].state).toBe("sign-in");
  expect(view.context.session?.account).toBeUndefined();
  pendingLogin.resolve(Response.json({ error: "invalid_credentials" }, { status: 401 }));
  await action(() => login);
  expect(view.features["links.remote"].state).toBe("sign-in");
});

test("a signed-in page names its browser once and lists, renames and removes devices", async () => {
  const view = await fixture({ section: "sessions" });
  await until(() => text(view.container).includes("iPhone 17 Pro"));
  const named = view.calls.filter((call) => call.path === "/api/v1/account/web/device");
  expect(named).toHaveLength(1);
  expect(named[0]!.body.kind).toBe("browser");
  expect(text(view.container)).toContain("正在使用 书房的 Mac");
  const press = (label: string, index = 0) =>
    action(() =>
      props(
        all(view.container).filter((node) => node.tagName === "BUTTON" && text(node) === label)[
          index
        ],
      ).onClick(),
    );
  await press("改名", 1);
  await action(() =>
    control(view.container, "INPUT", () => true).onChange({ target: { value: "我的手机" } }),
  );
  await action(() => control(view.container, "FORM", () => true).onSubmit({ preventDefault() {} }));
  await until(() => text(view.container).includes("我的手机"));
  let warning = "";
  Object.defineProperty(window, "confirm", {
    configurable: true,
    value: (message: string) => ((warning = message), true),
  });
  await press("踢下线");
  await until(() => text(view.container).includes("已退出账号"));
  expect(warning).toContain("局域网配对需要在电脑上单独移除");
  expect(text(view.container)).toContain("同时修改密码");
});

test("older Account deployments list logins and revoke only the selected session", async () => {
  const view = await fixture({ section: "sessions", legacyLogins: true });
  await until(() => text(view.container).includes("旧浏览器"));
  expect(text(view.container)).toContain("本机");
  expect(text(view.container)).not.toContain("改名");
  await action(() =>
    control(view.container, "BUTTON", (node) => text(node) === "踢下线").onClick(),
  );
  await until(() => text(view.container).includes("已退出账号"));
  expect(view.calls.filter((c) => c.init?.method === "DELETE").map((c) => c.path)).toEqual([
    `/api/v1/account/web/sessions/${otherSessionId}`,
  ]);
});
