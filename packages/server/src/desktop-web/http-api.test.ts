import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "node:fs/promises";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  ModelTraceStore,
  setProjectTrustResolver,
  type ModelTraceRecord,
} from "@cjhyy/code-shell-core/internal";
import { sessionAttachmentParamsV3 } from "@cjhyy/code-shell-core/session-v2";
import { createDesktopWebApi, type DesktopWebApiOptions } from "./http-api.js";
import { RemoteHostManager } from "../mobile-remote/remote-host-manager.js";
import { TrustedDeviceStore } from "../mobile-remote/trusted-device-store.js";
import { AccessPasscode } from "../mobile-remote/access-passcode.js";
import type { AccountRelayAccessProvider } from "../mobile-remote/account-relay-access.js";

// This suite boots a native server. Renderer suites share Bun's process and
// may have installed a mini DOM; preserve the production SDK browser guard.
const nativeHostGlobals = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
  for (const name of ["window", "document"]) {
    nativeHostGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Reflect.deleteProperty(globalThis, name);
  }
});
afterAll(() => {
  for (const [name, descriptor] of nativeHostGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(overrides: Partial<DesktopWebApiOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "desktop-web-api-"));
  const cwd = join(root, "项目 %20");
  const other = join(root, "other");
  const dataDir = join(root, "desktop");
  const sessionRootDir = join(root, "sessions");
  for (const path of [cwd, other, dataDir, sessionRootDir, join(root, "mobile")])
    mkdirSync(path, { recursive: true });
  writeFileSync(join(root, "mobile", "index.html"), "<title>Shared Web fixture</title>");
  const settingsFile = join(cwd, ".code-shell", "settings.local.json");
  mkdirSync(join(cwd, ".code-shell"));
  const seed = {
    defaults: { text: "desktop-http-test" },
    credentials: [
      { id: "desktop-http-secret", catalogId: "openai", apiKey: "only-a-synthetic-fixture-secret" },
    ],
    modelConnections: [
      {
        id: "desktop-http-test",
        catalogId: "openai",
        tag: "text",
        model: "fixture-model",
        baseUrl: "http://127.0.0.1:1/v1",
        credentialId: "desktop-http-secret",
      },
    ],
  };
  writeFileSync(settingsFile, JSON.stringify(seed));
  writeFileSync(join(cwd, "hello.txt"), "中文 workspace file\n");
  writeFileSync(join(other, "hello.txt"), "other workspace file\n");
  const devices = new TrustedDeviceStore(join(root, "devices.json"));
  const device = devices.addDevice({
    name: "Browser fixture",
    secretHash: "synthetic-pairing-secret",
  });
  const changed: string[] = [];
  const revoked: string[] = [];
  const running = new Set<string>();
  let busy = false;
  let mutations = 0;
  const api = createDesktopWebApi({
    devices,
    dataDir,
    sessionRootDir,
    resolveWorkspace: (input, id) =>
      id === device.id && [undefined, cwd, other].includes(input) ? (input ?? cwd) : undefined,
    withConfigurationMutation: async (_cwd, write) => {
      if (busy) throw Object.assign(new Error("busy"), { status: 409 });
      const result = await write();
      mutations++;
      return result;
    },
    isRunning: (id) => running.has(id),
    onSessionsChanged: (_cwd, id) => changed.push(id),
    onSessionRevoked: (id) => revoked.push(id),
    ...overrides,
  });
  const host = new RemoteHostManager({
    devices,
    onClientEvent: () => {},
    webApi: api,
    mobileRootDir: join(root, "mobile"),
  });
  let started = await host.start({ host: "127.0.0.1", port: 0 });
  cleanup.push(async () => {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const request = (path: string, cookie?: string, options: RequestInit = {}) => {
    const headers = new Headers({
      origin: started.url,
      ...Object.fromEntries(new Headers(options.headers)),
    });
    if (cookie) headers.set("cookie", cookie);
    return fetch(started.url + path, { ...options, headers });
  };
  const login = () =>
    request("/api/v1/desktop/session", undefined, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceId: device.id, secretHash: "synthetic-pairing-secret" }),
    });
  const authenticate = async () => {
    const response = await login();
    expect(response.status).toBe(200);
    return response.headers.get("set-cookie")!.split(";", 1)[0]!;
  };
  const put = (path: string, cookie: string, body: unknown) =>
    request(path, cookie, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return {
    root,
    cwd,
    other,
    dataDir,
    settingsFile,
    seed,
    sessionRootDir,
    devices,
    device,
    host,
    api,
    request,
    login,
    authenticate,
    put,
    changed,
    revoked,
    running,
    setBusy: (value: boolean) => {
      busy = value;
    },
    getMutations: () => mutations,
    origin: () => started.url,
    restart: async () => {
      await host.stop();
      started = await host.start({ host: "127.0.0.1", port: 0 });
    },
    startRelay: async (origin: string, provider: AccountRelayAccessProvider) => {
      await host.stop();
      host.setAccountRelayAccess(provider);
      started = await host.start({ host: "127.0.0.1", port: 0, mode: "relay" });
      host.setPublicBaseUrl(origin);
      return started;
    },
  };
}

test("directly paired global settings share the desktop user layer and keep project overrides", async () => {
  const f = await fixture();
  const restoreHome = setTestHome(f.root);
  try {
    const dir = join(f.root, ".code-shell");
    mkdirSync(join(dir, "skills", "phone-sync"), { recursive: true });
    writeFileSync(
      join(dir, "skills", "phone-sync", "SKILL.md"),
      "---\ndescription: Example\n---\nBody",
    );
    const cookie = await f.authenticate();
    const global = "/api/v1/configuration/global";
    expect((await f.request(global)).status).toBe(401);
    expect((await f.put(global + "/permissions", cookie, { mode: "invalid" })).status).toBe(400);
    const changed = await f.put(global + "/permissions", cookie, { mode: "acceptEdits" });
    expect(changed.status).toBe(200);
    expect((await changed.json()).defaults.permissionMode).toBe("acceptEdits");
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toMatchObject({
      permissionMode: "accept_edits",
      permissions: { defaultMode: "acceptEdits" },
    });
    const view = await (await f.request(global, cookie)).json();
    expect(view.workspace).toMatchObject({ path: "", settingsScope: "user" });
    expect(
      view.connections.some((c: { id: string }) => c.id === f.seed.modelConnections[0]!.id),
    ).toBe(false);
    expect(
      (await f.put(global + "/skills", cookie, { name: "phone-sync", enabled: false })).status,
    ).toBe(200);
    expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).disabledSkills).toContain(
      "phone-sync",
    );
    expect(
      (await f.put("/api/v1/configuration/skills", cookie, { name: "phone-sync", enabled: true }))
        .status,
    ).toBe(200);
    const enabled = async (path: string) =>
      (await (await f.request(path, cookie)).json()).skills.find(
        (s: { name: string }) => s.name === "phone-sync",
      ).enabled;
    expect(await enabled("/api/v1/configuration")).toBe(true);
    expect(await enabled(global)).toBe(false);
    expect((await f.put(global + "/connections", cookie, {})).status).toBe(400);
    const create = {
      id: "phone-model",
      catalogId: "openai",
      model: "test-model",
      expectedRevision: null,
      apiKey: "test-key-private",
    };
    const written = await f.put(global + "/connections", cookie, create);
    expect(written.status).toBe(200);
    const redacted = await written.text();
    expect(redacted).not.toContain("test-key-private");
    const conn = JSON.parse(redacted).connections.find((c: { id: string }) => c.id === create.id);
    expect(conn.hasApiKey).toBe(true);
    expect((await f.put(global + "/connections", cookie, create)).status).toBe(409);
    expect(
      (
        await f.put(global + "/connections", cookie, {
          ...create,
          model: "replacement",
          expectedRevision: conn.revision,
        })
      ).status,
    ).toBe(200);
    expect(
      JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).modelConnections[0].model,
    ).toBe("replacement");
    expect((await f.request(global + "/connections", cookie)).status).toBe(404);
  } finally {
    restoreHome();
  }
});

test("paired phones read recorded usage without a project and query quotas only on explicit POST", async () => {
  const queries: string[] = [];
  const f = await fixture({
    resolveWorkspace: () => undefined,
    usage: {
      listProviders: () => [{ id: "cli:codex" }],
      query: async (id) => {
        queries.push(id);
        return { provider: "codex" };
      },
      history: async (range) => ({ range, totalTokens: 0 }),
    },
  });
  const list = "/api/v1/usage/providers";
  const path = list + "/cli:codex";
  expect((await f.request(list)).status).toBe(401);
  const cookie = await f.authenticate();
  expect(await (await f.request(list, cookie)).json()).toEqual([{ id: "cli:codex" }]);
  expect(await (await f.request("/api/v1/usage/history?range=24h", cookie)).json()).toEqual({
    range: "24h",
    totalTokens: 0,
  });
  expect((await f.request("/api/v1/usage/history?range=x", cookie)).status).toBe(400);
  expect((await f.request(path, cookie)).status).toBe(404);
  expect(
    (
      await f.request(path, cookie, {
        method: "POST",
        headers: { origin: "https://other.example" },
      })
    ).status,
  ).toBe(403);
  expect(queries).toEqual([]);
  expect((await f.request(path, cookie, { method: "POST" })).status).toBe(200);
  expect(queries).toEqual(["cli:codex"]);
});

test("relay devices read usage and refresh quotas with their live lease", async () => {
  const queries: string[] = [];
  const f = await fixture({
    usage: {
      listProviders: () => [{ id: "cli:codex" }],
      query: async (id) => {
        queries.push(id);
        return { provider: "codex" };
      },
      history: async (range) => ({ range, totalTokens: 0 }),
    },
  });
  const origin = "https://phone-usage.example";
  const { port } = await f.startRelay(origin, {
    hostId: "fixture-host",
    environmentId: "fixture-environment",
    accountId: "fixture-account",
    accountOrigin: "https://account.example.test",
    listProjects: async () => [],
    redeem: async () => ({
      authorizationKind: "passkey-remote",
      sourceKind: "device",
      sourceHostId: "fixture-phone",
      authorizationId: "fixture-phone-authorization",
      accountId: "fixture-account",
      rootSessionId: "fixture-root",
      hostId: "fixture-host",
      environmentId: "fixture-environment",
      leaseId: "fixture-lease",
      expiresAt: Date.now() + 60_000,
    }),
  });
  const visit = (pathname: string, headers: Record<string, string> = {}, body?: object) =>
    new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: pathname,
            method: body ? "POST" : "GET",
            headers: {
              Host: new URL(origin).host,
              Origin: origin,
              ...headers,
              ...(body ? { "content-type": "application/json" } : {}),
            },
          },
          (response) => {
            response.setEncoding("utf8");
            let text = "";
            response.on("data", (chunk) => (text += chunk));
            response.on("error", reject);
            response.on("end", () =>
              resolve({ status: response.statusCode!, headers: response.headers, body: text }),
            );
          },
        );
        request.on("error", reject);
        request.end(body && JSON.stringify(body));
      },
    );
  // The phone's relay entry: a Host-access cookie from the handshake, then the paired-device
  // cookie from the usual credential exchange.
  const handshake = await visit("/api/v1/relay/session", {}, { handoff: "U".repeat(43) });
  expect(handshake.status).toBe(200);
  const { hostAccessToken, deviceId, secretHash } = JSON.parse(handshake.body);
  const hostCookie = handshake.headers["set-cookie"]![0]!.split(";", 1)[0]!;
  const exchanged = await visit(
    "/api/v1/desktop/session",
    { "X-CodeShell-Host-Access": hostAccessToken },
    { deviceId, secretHash },
  );
  expect(exchanged.status).toBe(200);
  const auth = {
    Cookie: hostCookie + "; " + exchanged.headers["set-cookie"]![0]!.split(";", 1)[0]!,
  };

  expect(JSON.parse((await visit("/api/v1/usage/providers", auth)).body)).toEqual([
    { id: "cli:codex" },
  ]);
  expect((await visit("/api/v1/usage/history?range=7d", auth)).status).toBe(200);
  expect((await visit("/api/v1/usage/providers/cli:codex", auth, {})).status).toBe(200);
  expect(queries).toEqual(["cli:codex"]);
  expect((await visit("/api/v1/configuration/global", auth)).status).toBe(200);
  expect((await visit("/api/v1/configuration/global", { Cookie: hostCookie })).status).toBe(401);
});

test("Mimi is a direct-pair global resource and rechecks authorization before writing", async () => {
  let visible = false;
  let reads = 0;
  const f = await fixture({
    mimi: {
      async read() {
        reads++;
        return { visible };
      },
      async update(input, authorize) {
        await authorize();
        if (typeof input.visible !== "boolean") return { error: "invalid visibility", status: 400 };
        visible = input.visible;
      },
    },
  });
  const path = "/api/v1/configuration/global/mimi";
  expect((await f.request(path)).status).toBe(401);
  const cookie = await f.authenticate();
  expect((await f.request("/api/v1/configuration/mimi", cookie)).status).toBe(404);
  expect(reads).toBe(0);
  expect(await (await f.request(path, cookie)).json()).toEqual({ visible: false });
  expect((await f.put(path, cookie, {})).status).toBe(400);
  expect(await (await f.put(path, cookie, { visible: true })).json()).toEqual({ visible: true });
});

test("paired credentials exchange a private cookie without creating a Hub account; logout preserves pairing", async () => {
  const f = await fixture();
  expect(await (await f.request("/api/v1/auth/status")).json()).toEqual({
    host: "desktop",
    initialized: true,
    authenticated: false,
  });
  expect((await f.request("/api/v1/configuration")).status).toBe(401);
  const login = await f.login();
  const cookie = login.headers.get("set-cookie")!;
  expect(cookie).toContain("HttpOnly; SameSite=Strict; Max-Age=1800");
  expect(cookie).not.toContain("synthetic-pairing-secret");
  const body = await login.json();
  expect(body).toMatchObject({
    host: "desktop",
    authenticated: true,
    session: { username: "Browser fixture", deviceName: "Browser fixture" },
  });
  expect(JSON.stringify(body)).not.toContain("secret");
  const token = cookie.split(";", 1)[0]!;
  expect((await f.request("/api/v1/auth/status", token)).status).toBe(200);
  expect((await f.request("/api/v1/auth/logout", token, { method: "POST" })).status).toBe(200);
  expect((await f.request("/api/v1/configuration", token)).status).toBe(401);
  expect(f.revoked).toContain(body.session.id);
  expect(f.devices.authenticate(f.device.id, "synthetic-pairing-secret")?.id).toBe(f.device.id);
  expect((await f.request("/mobile/", token)).status).toBe(200);
});

test("paired phones can preview and range-download large computer files only in their authorized workspace", async () => {
  const f = await fixture();
  const bytes = 100 * 1024 * 1024 + 128;
  const file = await open(join(f.cwd, "computer-video.mp4"), "w");
  try {
    await file.truncate(bytes);
    await file.write(Buffer.from("clip-end"), 0, 8, bytes - 8);
  } finally {
    await file.close();
  }
  writeFileSync(join(f.other, "computer-video.mp4"), "other project bytes");
  const cookie = await f.authenticate();
  const url = `/api/v1/files/content?path=computer-video.mp4&workspace=${encodeURIComponent(f.cwd)}`;
  const preview = await f.request(url + "&preview=true", cookie);
  expect(preview.status).toBe(200);
  expect(await preview.json()).toMatchObject({ kind: "binary", size: bytes });
  const head = await f.request(url, cookie, { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(head.headers.get("content-length")).toBe(String(bytes));
  const tail = await f.request(url, cookie, { headers: { Range: "bytes=-8" } });
  expect(tail.status).toBe(206);
  expect(await tail.text()).toBe("clip-end");
  expect((await f.request(url, undefined, { headers: { Range: "bytes=-8" } })).status).toBe(401);
  expect(
    (await f.request(url.replace(encodeURIComponent(f.cwd), encodeURIComponent(f.root)), cookie))
      .status,
  ).toBe(403);
  f.api.revokeDevice(f.device.id);
  expect((await f.request(url, cookie, { headers: { Range: "bytes=-8" } })).status).toBe(401);
});

test("paired phones render .html pages through a cookie-free capability that dies with the device", async () => {
  const f = await fixture();
  mkdirSync(join(f.cwd, "report"), { recursive: true });
  writeFileSync(join(f.cwd, "report", "preview.html"), '<script src="app.js"></script>');
  writeFileSync(join(f.cwd, "report", "app.js"), "document.title = 'ran'");
  const cookie = await f.authenticate();
  const mintPath = `/api/v1/files/html-preview?path=report/preview.html&workspace=${encodeURIComponent(f.cwd)}`;
  expect((await f.request(mintPath)).status).toBe(401);
  const minted = await f.request(mintPath, cookie);
  expect(minted.status).toBe(200);
  const { url } = (await minted.json()) as { url: string };
  // The sandboxed frame is an opaque origin: Origin:null, cross-site, no cookie.
  const frame = { origin: "null", "sec-fetch-site": "cross-site" };
  const page = await fetch(f.origin() + url, { headers: frame });
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toStartWith("sandbox ");
  const script = await fetch(f.origin() + url.replace(/[^/]+$/, "app.js"), { headers: frame });
  expect(await script.text()).toBe("document.title = 'ran'");
  // The capability does not open any other API to the frame.
  expect((await fetch(f.origin() + "/api/v1/configuration", { headers: frame })).status).toBe(403);
  f.api.revokeDevice(f.device.id);
  expect((await fetch(f.origin() + url, { headers: frame })).status).toBe(410);
  expect((await fetch(f.origin() + url, { headers: frame })).status).toBe(404);
});

test("rejects foreign, absent, null Origin and forged Host while permitting same-origin file navigation", async () => {
  const f = await fixture();
  const credentials = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceId: f.device.id, secretHash: "synthetic-pairing-secret" }),
  };
  expect((await fetch(f.origin() + "/api/v1/desktop/session", credentials)).status).toBe(403);
  for (const origin of ["https://attacker.invalid", "null"])
    expect(
      (
        await f.request("/api/v1/desktop/session", undefined, {
          ...credentials,
          headers: { ...credentials.headers, origin },
        })
      ).status,
    ).toBe(403);
  const cookie = await f.authenticate();
  expect(
    (await f.request("/api/v1/configuration", cookie, { headers: { host: "attacker.invalid" } }))
      .status,
  ).toBe(403);
  expect(
    (
      await f.request("/api/v1/configuration", cookie, {
        headers: { "sec-fetch-site": "cross-site" },
      })
    ).status,
  ).toBe(403);
  expect(
    (await fetch(f.origin() + "/api/v1/files/content?path=hello.txt", { headers: { cookie } }))
      .status,
  ).toBe(200);
});

test("revoking/removing a paired device and stopping/restarting the host invalidate HTTP sessions", async () => {
  const f = await fixture();
  const cookie = await f.authenticate();
  await f.restart();
  expect((await f.request("/api/v1/configuration", cookie)).status).toBe(401);
  const next = await f.authenticate();
  f.devices.revoke(f.device.id);
  expect((await f.request("/api/v1/configuration", next)).status).toBe(401);
  expect((await f.login()).status).toBe(401);
  const fresh = await fixture();
  const removed = await fresh.authenticate();
  fresh.devices.remove(fresh.device.id);
  expect((await fresh.request("/api/v1/configuration", removed)).status).toBe(401);
});

test("expired HTTP sessions are rejected and can be renewed using an existing pairing", async () => {
  let now = 1000;
  const f = await fixture({ now: () => now, sessionTtlMs: 1000 });
  const cookie = await f.authenticate();
  now = 2000;
  expect((await f.request("/api/v1/configuration", cookie)).status).toBe(401);
  expect((await f.request("/api/v1/configuration", await f.authenticate())).status).toBe(200);
});

test("same-device reconnect refreshes cookie expiry without revoking its probe or Link owner", async () => {
  let now = 1000;
  const f = await fixture({ now: () => now, sessionTtlMs: 1000 });
  const login = await f.login();
  const first = await login.json();
  const cookie = login.headers.get("set-cookie")!.split(";", 1)[0]!;
  now = 1500;
  const refreshed = await f.request("/api/v1/desktop/session", cookie, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceId: f.device.id, secretHash: "synthetic-pairing-secret" }),
  });
  expect(refreshed.status).toBe(200);
  expect((await refreshed.json()).session.id).toBe(first.session.id);
  expect(refreshed.headers.get("set-cookie")!.split(";", 1)[0]).toBe(cookie);
  expect(f.revoked).toHaveLength(0);
  now = 2000;
  expect((await f.request("/api/v1/configuration", cookie)).status).toBe(200);
  now = 2500;
  expect((await f.request("/api/v1/configuration", cookie)).status).toBe(401);
  expect(f.revoked).toEqual([first.session.id]);
});

test("only authoritative workspaces are exposed; Unicode headers decode once and conflicting query selectors fail", async () => {
  const f = await fixture();
  const cookie = await f.authenticate();
  const header = { "x-codeshell-workspace": encodeURIComponent(f.cwd) };
  const config = await f.request("/api/v1/configuration", cookie, { headers: header });
  expect((await config.json()).workspace.path).toBe(f.cwd);
  const path = "/api/v1/files/content?path=hello.txt&" + new URLSearchParams({ workspace: f.cwd });
  expect(await (await f.request(path, cookie, { headers: header })).text()).toBe(
    "中文 workspace file\n",
  );
  expect(
    (
      await f.request(path, cookie, {
        headers: { "x-codeshell-workspace": encodeURIComponent(f.other) },
      })
    ).status,
  ).toBe(400);
  expect(
    (await f.request("/api/v1/configuration?workspace=" + encodeURIComponent("/etc"), cookie))
      .status,
  ).toBe(403);
  expect((await f.request("/api/v1/configuration?workspace=a&workspace=a", cookie)).status).toBe(
    400,
  );
  expect(
    (
      await f.request("/api/v1/configuration", cookie, {
        headers: { "x-codeshell-workspace": "%GG" },
      })
    ).status,
  ).toBe(400);
  expect(
    await (
      await f.request(
        "/api/v1/files/content?path=hello.txt&" + new URLSearchParams({ workspace: f.other }),
        cookie,
      )
    ).text(),
  ).toBe("other workspace file\n");
});

test("configuration writes use the existing Desktop busy gate, retain revisions, preserve secrets, and share Skills/MCP APIs", async () => {
  const f = await fixture();
  const cookie = await f.authenticate();
  const snapshot = () =>
    f.request("/api/v1/configuration", cookie).then((response) => response.json());
  const first = (await snapshot()).connections.find((row: any) => row.id === "desktop-http-test");
  expect((await snapshot()).connections.find((row: any) => row.id === first.id).revision).toBe(
    first.revision,
  );
  expect(JSON.stringify(first)).not.toContain("synthetic-fixture-secret");
  const update = {
    id: first.id,
    catalogId: "openai",
    model: "second-model",
    expectedRevision: first.revision,
  };
  f.setBusy(true);
  expect((await f.put("/api/v1/configuration/connections", cookie, update)).status).toBe(409);
  expect(JSON.parse(readFileSync(f.settingsFile, "utf8"))).toEqual(f.seed);
  expect(f.getMutations()).toBe(0);
  f.setBusy(false);
  expect((await f.put("/api/v1/configuration/connections", cookie, update)).status).toBe(200);
  expect((await f.put("/api/v1/configuration/connections", cookie, update)).status).toBe(409);
  const current = JSON.parse(readFileSync(f.settingsFile, "utf8"));
  expect(current.credentials[0].apiKey).toBe("only-a-synthetic-fixture-secret");
  expect(f.getMutations()).toBe(1);
  const skill = await f.request("/api/v1/skills/local", cookie, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "desktop-remote-fixture",
      content:
        "---\nname: desktop-remote-fixture\ndescription: fixture\n---\nTemporary instructions.\n",
    }),
  });
  expect(skill.status).toBe(201);
  expect(
    (await (await f.request("/api/v1/skills", cookie)).json()).skills.some(
      (row: any) => row.name === "desktop-remote-fixture",
    ),
  ).toBe(true);
  expect((await f.request("/api/v1/mcp", cookie)).status).toBe(200);
  expect(f.getMutations()).toBe(2);
});

test("paired devices cannot change the settings of a project until the user trusts it", async () => {
  const f = await fixture();
  cleanup.push(async () => setProjectTrustResolver(null));
  const cookie = await f.authenticate();
  const stored = () => JSON.parse(readFileSync(f.settingsFile, "utf8"));
  const connection = {
    id: "added-connection",
    catalogId: "openai",
    model: "added-model",
    apiKey: "another-synthetic-fixture-secret",
    expectedRevision: null,
  };
  const edits: Array<[string, unknown]> = [
    ["/api/v1/configuration/connections", connection],
    ["/api/v1/configuration/defaults", { auxText: null }],
    ["/api/v1/mcp/servers/missing", { enabled: false }],
  ];

  setProjectTrustResolver(() => false);
  const answers = [];
  for (const [path, body] of edits) {
    const response = await f.put(path, cookie, body);
    answers.push([response.status, (await response.json()).error]);
  }
  expect(stored()).toEqual(f.seed);
  const refused = [409, "请先在电脑上信任这个项目，再修改它的设置。"];
  expect(answers).toEqual([refused, refused, refused]);
  expect(f.getMutations()).toBe(0);

  setProjectTrustResolver(() => true);
  const response = await f.put("/api/v1/configuration/connections", cookie, connection);
  expect(response.status).toBe(200);
  expect(stored().modelConnections.map((row: any) => row.id)).toEqual([
    "desktop-http-test",
    "added-connection",
  ]);
  expect(stored().credentials[0]).toEqual(f.seed.credentials[0]);
});

test("queued configuration mutations recheck a revoked identity before writing", async () => {
  const entered = deferred();
  const resume = deferred();
  const f = await fixture({
    withConfigurationMutation: async (_cwd, write) => {
      entered.resolve();
      await resume.promise;
      return write();
    },
  });
  const cookie = await f.authenticate();
  const pending = f.put("/api/v1/configuration/connections", cookie, {
    id: "desktop-http-test",
    catalogId: "openai",
    model: "must-not-write",
  });
  await entered.promise;
  f.devices.revoke(f.device.id);
  resume.resolve();
  expect((await pending).status).toBe(401);
  expect(JSON.parse(readFileSync(f.settingsFile, "utf8"))).toEqual(f.seed);
});

test("the shared session API uses Desktop's existing history and custom titles", async () => {
  const f = await fixture();
  const manager = new SessionManager(f.sessionRootDir);
  const { state } = manager.create(f.cwd, "model", "provider");
  const other = manager.create(f.other, "model", "provider").state;
  const cookie = await f.authenticate();
  const list = await (await f.request("/api/v1/sessions", cookie)).json();
  expect(list.sessions.map((row: any) => row.sessionId)).toEqual([state.sessionId]);
  expect((await f.request(`/api/v1/sessions/${other.sessionId}`, cookie)).status).toBe(404);
  const response = await f.request(`/api/v1/sessions/${state.sessionId}`, cookie, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Desktop shared title", expectedTitle: null }),
  });
  expect(response.status).toBe(200);
  expect(
    JSON.parse(readFileSync(join(f.dataDir, "session-titles.json"), "utf8"))[state.sessionId],
  ).toBe("Desktop shared title");
  expect(f.changed).toEqual([state.sessionId]);
  f.running.add(state.sessionId);
  expect(
    (
      await f.request(`/api/v1/sessions/${state.sessionId}`, cookie, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      })
    ).status,
  ).toBe(409);
});

test("paired session deletion is workspace scoped and rechecks authority before the Host mutates", async () => {
  const entered = deferred();
  const resume = deferred();
  const removed: string[] = [];
  const f = await fixture({
    removeSession: async (id, withCurrent) => {
      entered.resolve();
      await resume.promise;
      await withCurrent(() => {
        removed.push(id);
        rmSync(join(f.sessionRootDir, id), { recursive: true });
      });
    },
  });
  const manager = new SessionManager(f.sessionRootDir);
  const owned = manager.create(f.cwd, "model", "provider").state;
  const foreign = manager.create(f.other, "model", "provider").state;
  const cookie = await f.authenticate();
  const remove = (id: string) => f.request(`/api/v1/sessions/${id}`, cookie, { method: "DELETE" });
  expect((await remove(foreign.sessionId)).status).toBe(404);
  const pending = remove(owned.sessionId)
    .then((response) => response.json())
    .catch(() => null);
  await entered.promise;
  expect((await remove(owned.sessionId)).status).toBe(409);
  expect(f.devices.revoke(f.device.id)).toBe(true);
  resume.resolve();
  // Revocation can terminate the in-flight HTTP response.
  expect(await pending).not.toEqual({ ok: true });
  expect(removed).toEqual([]);
  expect(manager.exists(owned.sessionId)).toBe(true);
  expect(manager.exists(foreign.sessionId)).toBe(true);
  expect(f.changed).toEqual([]);
  expect((await remove(owned.sessionId)).status).toBe(401);
});

test("the tunnel passcode still gates auth exchange, including secure public-origin cookies", async () => {
  const f = await fixture();
  await f.host.stop();
  const passcode = new AccessPasscode({ filePath: join(f.root, "passcode.json") });
  passcode.set("fixture-passcode");
  const started = await f.host.start({ host: "127.0.0.1", port: 0, mode: "tunnel", passcode });
  f.host.setPublicBaseUrl("https://desktop.example.test");
  const params = {
    method: "POST",
    headers: {
      host: "desktop.example.test",
      origin: "https://desktop.example.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ deviceId: f.device.id, secretHash: "synthetic-pairing-secret" }),
  };
  expect((await fetch(started.url + "/api/v1/desktop/session", params)).status).toBe(401);
  const token = passcode.verify("fixture-passcode")!;
  const authorized = await fetch(started.url + "/api/v1/desktop/session", {
    ...params,
    headers: { ...params.headers, cookie: `cs_access=${token}` },
  });
  expect(authorized.status).toBe(200);
  expect(authorized.headers.get("set-cookie")).toContain("; Secure");

  // A rendered .html frame has neither the passcode nor the session cookie;
  // only its minted capability crosses the public gate.
  writeFileSync(join(f.cwd, "page.html"), "<h1>public</h1>");
  const gate = `cs_access=${token}; ${authorized.headers.get("set-cookie")!.split(";", 1)[0]}`;
  const minted = await fetch(
    `${started.url}/api/v1/files/html-preview?path=page.html&workspace=${encodeURIComponent(f.cwd)}`,
    { headers: { host: "desktop.example.test", cookie: gate } },
  );
  expect(minted.status).toBe(200);
  const { url } = (await minted.json()) as { url: string };
  const frame = { host: "desktop.example.test", origin: "null" };
  expect(await (await fetch(started.url + url, { headers: frame })).text()).toBe("<h1>public</h1>");
  expect(
    (
      await fetch(started.url + url.replace(/[A-Za-z0-9_-]{43}/, "B".repeat(43)), {
        headers: frame,
      })
    ).status,
  ).toBe(401);
});

test("passcode rotation revokes original request authority and admission across workspace awaits", async () => {
  const entered = deferred();
  const resume = deferred();
  let waitForWorkspace = false;
  const authorities: Array<() => Promise<boolean>> = [];
  const f = await fixture({
    resolveWorkspace: async (cwd) => {
      if (waitForWorkspace) {
        entered.resolve();
        await resume.promise;
      }
      return cwd;
    },
    handleExtra: async (_req, res, context) => {
      authorities.push(context.isAuthorized);
      res.end("derived grant");
      return true;
    },
  });
  await f.host.stop();
  const passcode = new AccessPasscode({ filePath: join(f.root, "passcode.json") });
  passcode.set("original-passcode");
  const started = await f.host.start({ host: "127.0.0.1", port: 0, mode: "tunnel", passcode });
  const entrance = `cs_access=${passcode.verify("original-passcode")!}`;
  const login = await fetch(started.url + "/api/v1/desktop/session", {
    method: "POST",
    headers: { origin: started.url, cookie: entrance, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: f.device.id, secretHash: "synthetic-pairing-secret" }),
  });
  expect(login.status).toBe(200);
  const paired = login.headers.get("set-cookie")!.split(";", 1)[0]!;
  const request = (access: string) =>
    fetch(started.url + "/api/v1/derived-grant", {
      headers: {
        origin: started.url,
        cookie: `${paired}; ${access}`,
        "x-codeshell-workspace": encodeURIComponent(f.cwd),
      },
    });
  expect((await request(entrance)).status).toBe(200);
  expect(await authorities[0]!()).toBe(true);
  waitForWorkspace = true;
  const pending = request(entrance);
  try {
    await entered.promise;
    passcode.set("rotated-passcode");
  } finally {
    waitForWorkspace = false;
    resume.resolve();
  }
  expect((await pending).status).toBe(401);
  expect(authorities).toHaveLength(1);
  expect(await authorities[0]!()).toBe(false);
  expect((await request(`cs_access=${passcode.verify("rotated-passcode")!}`)).status).toBe(200);
  expect(await authorities[1]!()).toBe(true);
  expect(await authorities[0]!()).toBe(false);
});

test("logout cancels a real local model probe and forwards extra-route lifecycle ownership", async () => {
  const entered = deferred();
  const model: Server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.flushHeaders();
    entered.resolve();
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
  });
  let owner: string | undefined;
  let stopped = 0;
  const f = await fixture({
    handleExtra: async (_req, res, context) => {
      owner = context.sessionId;
      expect(await context.isAuthorized()).toBe(true);
      res.end("extra route");
      return true;
    },
    onClose: () => {
      stopped++;
    },
  });
  const seed = structuredClone(f.seed);
  Object.assign(seed.modelConnections[0]!, {
    baseUrl: `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`,
  });
  writeFileSync(f.settingsFile, JSON.stringify(seed));
  const cookie = await f.authenticate();
  expect(await (await f.request("/api/v1/extra", cookie)).text()).toBe("extra route");
  const pending = f.request("/api/v1/configuration/connections/probe", cookie, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "desktop-http-test" }),
  });
  await Promise.race([
    entered.promise,
    pending.then(async (response) => {
      throw new Error(
        `Probe returned before reaching local fixture: ${response.status} ${JSON.stringify(await response.json())}`,
      );
    }),
  ]);
  // Native Node aborts the response; Bun's HTTP shim can finish it empty.
  // Neither transport may return the protected probe result after revocation.
  const pendingBody = pending.then((response) => response.text()).catch(() => null);
  expect((await f.request("/api/v1/auth/logout", cookie, { method: "POST" })).status).toBe(200);
  expect([null, ""]).toContain(await pendingBody);
  expect(f.revoked).toContain(owner!);
  await f.host.stop();
  expect(stopped).toBe(1);
}, 10_000);

test("paired devices discover the same desktop identity without disclosing workspace paths", async () => {
  const f = await fixture();
  expect((await f.request("/api/v1/environment")).status).toBe(401);
  const cookie = await f.authenticate();
  const response = await f.request("/api/v1/environment", cookie);
  expect(response.status).toBe(200);
  const environment = (await response.json()) as any;
  expect(environment.kind).toBe("desktop");
  expect(environment.entryPath).toBe("/mobile");
  expect(JSON.stringify(environment)).not.toContain(f.root);
  expect(((await (await f.request("/api/v1/environment", cookie)).json()) as any).id).toBe(
    environment.id,
  );
  f.devices.revoke(f.device.id);
  expect((await f.request("/api/v1/environment", cookie)).status).toBe(401);
});

test("an account-registered desktop points paired devices at the account computer list", async () => {
  const relay: { list?: string } = {};
  const f = await fixture({ accountComputers: () => relay.list });
  const cookie = await f.authenticate();
  const read = async () => (await (await f.request("/api/v1/environment", cookie)).json()) as any;
  expect(await read()).not.toHaveProperty("accountComputers");
  relay.list = "https://account.example/";
  expect((await read()).accountComputers).toBe("https://account.example/");
});

test("paired Desktop trace HTTP remains workspace scoped and cannot change native capture policy", async () => {
  const f = await fixture();
  const store = new ModelTraceStore({ storageDir: join(f.sessionRootDir, ".model-traces") });
  const originalConfig = store.getConfig();
  for (const [id, workspacePath] of [
    ["current-workspace", f.cwd],
    ["other-workspace", f.other],
    ["unknown-workspace", undefined],
  ] as const) {
    store.write({
      version: 1,
      id,
      traceId: id,
      workspacePath,
      source: "fixture",
      purpose: "main",
      provider: "fixture",
      model: "fixture",
      startedAt: Date.now(),
      status: "completed",
      stream: false,
      inputState: "not-recorded",
      outputState: "not-recorded",
      attempts: [],
    } satisfies ModelTraceRecord);
  }
  expect((await f.request("/api/v1/model-traces")).status).toBe(401);
  const cookie = await f.authenticate();
  const page = await (await f.request("/api/v1/model-traces", cookie)).json();
  expect(page.items.map((item: any) => item.id)).toEqual(["current-workspace"]);
  expect((await f.request("/api/v1/model-traces/other-workspace", cookie)).status).toBe(404);
  expect((await f.request("/api/v1/model-traces/unknown-workspace", cookie)).status).toBe(404);
  const switched = await f.request("/api/v1/model-traces", cookie, {
    headers: { "x-codeshell-workspace": encodeURIComponent(f.other) },
  });
  expect((await switched.json()).items.map((item: any) => item.id)).toEqual(["other-workspace"]);
  expect(
    (await f.put("/api/v1/model-traces/config", cookie, { captureContent: true })).status,
  ).toBe(405);
  expect(store.getConfig()).toEqual(originalConfig);
  f.devices.revoke(f.device.id);
  expect((await f.request("/api/v1/model-traces/current-workspace", cookie)).status).toBe(401);
});

test("Desktop model history resolves related Panel scopes per paired device and rechecks root revocation", async () => {
  const related = { projectRoot: "" };
  let authorizedRoot = true;
  let rootChecks = 0;
  const checkedDevices: string[] = [];
  const f = await fixture({
    resolveModelTraceScopes: async (_cwd, deviceId) => {
      checkedDevices.push(deviceId);
      rootChecks++;
      return authorizedRoot
        ? [{ workspacePath: related.projectRoot, sourcePrefix: "panel:" }]
        : undefined;
    },
  });
  related.projectRoot = f.root;
  const store = new ModelTraceStore({ storageDir: join(f.sessionRootDir, ".model-traces") });
  const now = Date.now();
  for (const [id, workspacePath, source, offset] of [
    ["worktree-call", f.cwd, "desktop", 1],
    ["project-panel-call", f.root, "panel:video:tts", 2],
    ["project-chat-call", f.root, "desktop", 3],
    ["unrelated-panel-call", f.other, "panel:video:tts", 4],
  ] as const)
    store.write({
      version: 1,
      id,
      traceId: id,
      workspacePath,
      source,
      purpose: "main",
      provider: "fixture",
      model: "fixture",
      startedAt: now - offset,
      status: "completed",
      stream: false,
      inputState: "not-recorded",
      outputState: "not-recorded",
      attempts: [],
    });
  const cookie = await f.authenticate();
  const first = await (await f.request("/api/v1/model-traces?limit=1", cookie)).json();
  expect(first.total).toBe(2);
  expect(first.items.map((item: any) => item.id)).toEqual(["worktree-call"]);
  const second = await (
    await f.request(
      "/api/v1/model-traces?limit=1&cursor=" + encodeURIComponent(first.nextCursor),
      cookie,
    )
  ).json();
  expect(second.items.map((item: any) => item.id)).toEqual(["project-panel-call"]);
  expect((await f.request("/api/v1/model-traces/project-panel-call", cookie)).status).toBe(200);
  for (const id of ["project-chat-call", "unrelated-panel-call"])
    expect((await f.request("/api/v1/model-traces/" + id, cookie)).status).toBe(404);
  expect((await f.request("/api/v1/model-traces?workspaceScopes=/attacker", cookie)).status).toBe(
    400,
  );
  expect(checkedDevices.every((deviceId) => deviceId === f.device.id)).toBe(true);
  expect(rootChecks).toBeGreaterThanOrEqual(8);
  authorizedRoot = false;
  expect((await f.request("/api/v1/model-traces/project-panel-call", cookie)).status).toBe(404);
  expect(
    (await (await f.request("/api/v1/model-traces", cookie)).json()).items.map(
      (item: any) => item.id,
    ),
  ).toEqual(["worktree-call"]);
  f.devices.revoke(f.device.id);
  expect((await f.request("/api/v1/model-traces", cookie)).status).toBe(401);
});

test("phone Panel entry is one-use, fixed to one workspace and revoked with its device", async () => {
  let now = 10_000;
  const f = await fixture({
    now: () => now,
    handleExtra(request, response, context) {
      if (!request.url?.startsWith("/api/v1/panels")) return false;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ workspace: context.cwd, deviceId: context.deviceId }));
      return true;
    },
  });
  const entryPage = await f.request("/mobile/?phonePanels=en");
  expect(entryPage.headers.get("permissions-policy")).toContain("camera=()");
  expect((await f.request("/mobile/")).headers.has("permissions-policy")).toBe(false);
  const root = "/api/v1/desktop/panel-entry";
  const panel = "/api/v1/panels";
  const post = (path: string, body: Record<string, string>, origin = f.origin()) =>
    f.request(path, undefined, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const credentials = { deviceId: f.device.id, secretHash: "synthetic-pairing-secret" };
  const issue = (workspace: string) =>
    post(root + "?workspace=" + encodeURIComponent(workspace), credentials);
  const consume = (ticket: string) => post(root + "/consume", { ticket });

  expect((await issue("/outside-the-projects")).status).toBe(403);
  expect((await post(root, { ...credentials, secretHash: "invalid" })).status).toBe(401);
  const expired = await (await issue(f.other)).json();
  now += 30_001;
  expect((await consume(expired.ticket)).status).toBe(401);

  const issued = await issue(f.other);
  expect(issued.status).toBe(200);
  expect(issued.headers.has("set-cookie")).toBe(false);
  const { ticket } = await issued.json();
  expect((await post(root + "/consume", { ticket }, "http://different.invalid")).status).toBe(403);
  const outcomes = await Promise.all([consume(ticket), consume(ticket)]);
  expect(outcomes.map((reply) => reply.status).sort()).toEqual([200, 401]);
  const consumed = outcomes.find((reply) => reply.status === 200)!;
  expect(consumed.headers.get("set-cookie")).toContain("HttpOnly");
  const cookie = consumed.headers.get("set-cookie")!.split(";", 1)[0]!;
  expect(await (await f.request(panel, cookie)).json()).toEqual({
    workspace: f.other,
    deviceId: f.device.id,
  });
  expect((await f.request(panel + "?workspace=" + encodeURIComponent(f.cwd), cookie)).status).toBe(
    403,
  );
  expect((await f.request(panel + "/install", cookie, { method: "POST" })).status).toBe(403);
  expect((await f.request("/api/v1/environment", cookie)).status).toBe(403);
  expect((await f.request(panel + "/runtime/prepare", cookie, { method: "POST" })).status).toBe(
    200,
  );

  const unspent = await (await issue(f.other)).json();
  f.devices.revoke(f.device.id);
  expect((await f.request(panel, cookie)).status).toBe(401);
  expect((await consume(unspent.ticket)).status).toBe(401);
});

test("native relay opens Panels with a one-use Host ticket and a workspace-scoped cookie", async () => {
  const f = await fixture({
    resolveWorkspace(input) {
      return input === workspace ? workspace : undefined;
    },
    handleExtra(request, response, context) {
      if (request.url?.split("?", 1)[0] !== "/api/v1/panels") return false;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ workspace: context.cwd, panels: [] }));
      return true;
    },
  });
  const workspace = f.other;
  const origin = "https://phone-panel.example";
  const { port } = await f.startRelay(origin, {
    hostId: "fixture-host",
    environmentId: "fixture-environment",
    listProjects: async () => [],
    redeem: async () => ({
      authorizationKind: "passkey-remote",
      clientKind: "native-app",
      sourceKind: "browser",
      authorizationId: "fixture-phone-authorization",
      accountId: "fixture-account",
      rootSessionId: "fixture-root",
      hostId: "fixture-host",
      environmentId: "fixture-environment",
      leaseId: "fixture-lease",
      expiresAt: Date.now() + 60_000,
    }),
  });
  const visit = (
    pathname: string,
    headers: Record<string, string> = {},
    body?: Record<string, string>,
  ) =>
    new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          {
            hostname: "127.0.0.1",
            port,
            path: pathname,
            method: body ? "POST" : "GET",
            headers: {
              Host: new URL(origin).host,
              Origin: origin,
              ...headers,
              ...(body ? { "content-type": "application/json" } : {}),
            },
          },
          (response) => {
            response.setEncoding("utf8");
            let text = "";
            response.on("data", (chunk) => (text += chunk));
            response.on("error", reject);
            response.on("end", () =>
              resolve({ status: response.statusCode!, headers: response.headers, body: text }),
            );
          },
        );
        request.on("error", reject);
        request.end(body && JSON.stringify(body));
      },
    );

  const redemption = await visit("/api/v1/relay/session/native", {}, { handoff: "R".repeat(43) });
  expect(redemption.status).toBe(200);
  const { hostAccessToken, deviceId, secretHash } = JSON.parse(redemption.body);
  const nativeHeaders = { "x-codeshell-host-access": hostAccessToken };
  const exchanged = await visit("/api/v1/desktop/session", nativeHeaders, { deviceId, secretHash });
  expect(exchanged.status).toBe(200);
  const pairedHeaders = {
    ...nativeHeaders,
    "x-codeshell-desktop-session": JSON.parse(exchanged.body).desktopSession,
  };
  expect((await visit("/api/v1/configuration/global", pairedHeaders)).status).toBe(200);
  const issued = await visit(
    "/api/v1/desktop/panel-entry?workspace=" + encodeURIComponent(workspace),
    nativeHeaders,
    { deviceId, secretHash },
  );
  expect(issued.status).toBe(200);
  const { ticket } = JSON.parse(issued.body);
  expect(issued.headers["x-codeshell-panel-entry"]).toEqual(ticket);
  expect(issued.headers["set-cookie"]).toBeUndefined();
  const page = "/mobile/?phonePanels=en";
  const launchHeaders = { "x-codeshell-panel-entry": ticket };
  expect(
    (await visit("/api/v1/desktop/panel-entry/consume", nativeHeaders, { ticket })).status,
  ).toBe(401);
  expect((await visit("/mobile/?phonePanels=en&extra=1", launchHeaders)).status).not.toBe(200);
  expect(
    (await visit(page, { ...launchHeaders, Origin: "https://wrong.example" })).status,
  ).not.toBe(200);

  const opened = await visit(page, launchHeaders);
  expect(opened.status).toBe(200);
  expect(opened.headers["x-codeshell-panel-opened"]).toBe("1");
  expect(opened.headers["set-cookie"]?.[0]).toContain(
    "HttpOnly; SameSite=Strict; Max-Age=600; Secure",
  );
  expect(opened.body).not.toContain(hostAccessToken);
  expect(opened.body).not.toContain(secretHash);
  const cookie = { Cookie: opened.headers["set-cookie"]![0]!.split(";", 1)[0]! };
  expect((await visit(page, launchHeaders)).headers["x-codeshell-panel-opened"]).toBeUndefined();
  expect((await visit(page, cookie)).status).toBe(200);
  expect(JSON.parse((await visit("/api/v1/panels", cookie)).body).workspace).toBe(workspace);
  expect(
    (await visit("/api/v1/panels?workspace=" + encodeURIComponent(f.cwd), cookie)).status,
  ).toBe(403);
  expect((await visit("/api/v1/environment", cookie)).status).toBe(401);

  expect((await visit("/api/v1/relay/session/native/logout", nativeHeaders, {})).status).toBe(200);
  expect((await visit("/api/v1/panels", cookie)).status).toBe(401);
  expect((await visit("/api/v1/configuration/global", pairedHeaders)).status).not.toBe(200);
});

test("history attachment HTTP binds the current paired device and releases cancelled reads", async () => {
  const pending: AbortSignal[] = [];
  const allStarted = deferred();
  const oneCancelled = deferred();
  let hold = true;
  const f = await fixture({
    async sessionAttachmentV3(deviceId, input, signal) {
      expect(deviceId).toBe(f.device.id);
      expect(input.sessionId).toBe("bound-session");
      if (hold) {
        await new Promise<void>((release) => {
          signal.addEventListener(
            "abort",
            () => {
              release();
              oneCancelled.resolve();
            },
            { once: true },
          );
          pending.push(signal);
          if (pending.length === 4) allStarted.resolve();
        });
      }
      return {
        status: "ok",
        mime: "text/html",
        name: "sample.html",
        bytes: Buffer.from("<p>bytes</p>"),
      };
    },
  });
  const cookie = await f.authenticate();
  const query = new URLSearchParams({
    hostId: "host",
    sessionId: "bound-session",
    itemId: "item",
    turnId: "turn",
    attachmentId: "att_1111111111111111_11111111-1111-1111-1111-111111111111",
  });
  const path = "/api/v1/session-attachments/content?" + query;
  expect((await f.request(path)).status).toBe(401);
  expect((await f.request(path + "&workspace=/tmp", cookie)).status).toBe(400);
  expect((await f.request(path + "&itemId=duplicate", cookie)).status).toBe(400);
  const requests = Array.from({ length: 4 }, () => {
    const req = httpRequest(f.origin() + path, {
      agent: false,
      headers: { cookie, origin: f.origin() },
    });
    const closed = new Promise<void>((done) => req.once("close", done));
    req.on("error", () => {});
    req.end();
    return { req, closed };
  });
  try {
    await allStarted.promise;
    expect((await f.request(path, cookie)).status).toBe(429);
    requests[0]!.req.destroy();
    await oneCancelled.promise;
    expect(pending.filter(({ aborted }) => aborted)).toHaveLength(1);
    hold = false;
    const content = await f.request(path, cookie);
    expect(content.status).toBe(200);
    expect(content.headers.get("content-type")).toBe("application/octet-stream");
    expect(content.headers.get("content-disposition")).toStartWith("attachment;");
    expect(content.headers.get("cache-control")).toBe("no-store");
    expect(await content.text()).toBe("<p>bytes</p>");
    f.devices.revoke(f.device.id);
    f.host.revokeDevice(f.device.id);
    await Promise.all(requests.map(({ closed }) => closed));
    expect(pending.every(({ aborted }) => aborted)).toBe(true);
    expect((await f.request(path, cookie)).status).toBe(401);
  } finally {
    for (const { req } of requests) req.destroy();
    await Promise.all(requests.map(({ closed }) => closed));
  }
});

test("thumbnail derives only from an authorized history Item and shares its reference", async () => {
  let conversions = 0;
  const original = Buffer.from("scoped original");
  const f = await fixture({
    async sessionAttachmentV3(deviceId, input) {
      expect(deviceId).toBe(f.device.id);
      if (input.turnId !== "owned-turn") return { status: "denied" };
      if (input.itemId !== "owned-item") return { status: "missing" };
      expect(input).not.toHaveProperty("variant");
      return { status: "ok", name: "test.png", mime: "image/png", bytes: original };
    },
    sessionAttachmentThumbnail({ bytes, mime }) {
      conversions++;
      expect(bytes).toBe(original);
      expect(mime).toBe("image/png");
      return { mime, bytes: Buffer.from("derived") };
    },
  });
  const query = new URLSearchParams({
    hostId: "host",
    sessionId: "session",
    itemId: "owned-item",
    turnId: "owned-turn",
    attachmentId: "att_1111111111111111_11111111-1111-1111-1111-111111111111",
  });
  const contents = "/api/v1/session-attachments/content?";
  const thumbnail = () => contents + query + "&variant=thumbnail";
  expect((await f.request(thumbnail())).status).toBe(401);
  const cookie = await f.authenticate();
  expect((await f.request(thumbnail() + "&variant=thumbnail", cookie)).status).toBe(400);
  expect((await f.request(contents + query + "&variant=other", cookie)).status).toBe(400);
  query.set("turnId", "another-turn");
  expect((await f.request(thumbnail(), cookie)).status).toBe(403);
  query.set("turnId", "owned-turn");
  query.set("itemId", "another-item");
  expect((await f.request(thumbnail(), cookie)).status).toBe(410);
  query.set("itemId", "owned-item");
  expect(conversions).toBe(0);
  expect(await (await f.request(contents + query, cookie)).text()).toBe("scoped original");
  expect(conversions).toBe(0);
  const image = await f.request(thumbnail(), cookie);
  expect(image.status).toBe(200);
  expect(image.headers.get("content-type")).toBe("image/png");
  expect(image.headers.get("cache-control")).toBe("no-store");
  expect(await image.text()).toBe("derived");
  f.devices.revoke(f.device.id);
  f.host.revokeDevice(f.device.id);
  expect((await f.request(thumbnail(), cookie)).status).toBe(401);
  expect(conversions).toBe(1);
});

test("old room coordinates cannot read originals or thumbnails", async () => {
  let calls = 0;
  const f = await fixture({
    sessionAttachmentV3: async () => {
      calls++;
      throw Error("wrong reader");
    },
    sessionAttachmentThumbnail: () => {
      calls++;
      return { bytes: Buffer.from("thumb"), mime: "image/png" };
    },
  });
  const query = new URLSearchParams({
    hostId: "fixture",
    roomId: "room_test_abc",
    thread: "thread",
    workspace: f.cwd,
    seq: "7",
    offset: "240",
    attachmentId: "att_1111111111111111_11111111-1111-1111-1111-111111111111",
  });
  const path = () => "/api/v1/session-attachments/content?" + query;
  const cookie = await f.authenticate();
  expect((await f.request(path())).status).toBe(401);
  expect((await f.request(path() + "&seq=7", cookie)).status).toBe(400);
  expect((await f.request(path() + "&path=x", cookie)).status).toBe(400);
  expect((await f.request(path(), cookie)).status).toBe(400);
  expect((await f.request(path() + "&variant=thumbnail", cookie)).status).toBe(400);
  expect(calls).toBe(0);
});

test("桌面 HTTP 用已配对设备和完整 v3 地址读取原图与缩略图", async () => {
  const address = sessionAttachmentParamsV3.parse({
    hostId: "主机 +&%",
    sessionId: "session-1",
    turnId: "轮次:一/二?#",
    itemId: "条目 +&=%2F🖼️",
    attachmentId: "att_1111111111111111_11111111-1111-1111-1111-111111111111",
  });
  const path = "/api/v1/session-attachments/content?" + new URLSearchParams(address);
  const original = Buffer.from("原图");
  const reads: [string, typeof address][] = [];
  let conversions = 0;
  let otherReads = 0;
  function wrongReader(): never {
    otherReads++;
    throw new Error("非 v3 读取器");
  }
  const f = await fixture({
    resolveWorkspace: wrongReader,
    async sessionAttachmentV3(deviceId, input, signal) {
      reads.push([deviceId, input]);
      expect(signal.aborted).toBe(false);
      if (input.itemId === "failed") throw new Error("private/fixture.png");
      return { status: "ok", name: "图 (1)'*.png", mime: "image/png", bytes: original };
    },
    sessionAttachmentThumbnail({ bytes, mime }) {
      conversions++;
      expect(bytes).toBe(original);
      return { bytes: Buffer.from("缩略图"), mime };
    },
  });
  expect((await f.request(path)).status).toBe(401);
  const cookie = await f.authenticate();
  const file = await f.request(path, cookie);
  const thumb = await f.request(path + "&variant=thumbnail", cookie);
  expect([file.status, thumb.status]).toEqual([200, 200]);
  expect(reads).toEqual([
    [f.device.id, address],
    [f.device.id, address],
  ]);
  expect(file.headers.get("content-disposition")).toBe(
    "attachment; filename*=UTF-8''%E5%9B%BE%20%281%29%27%2a.png",
  );
  expect(thumb.headers.get("content-disposition")).toBe("inline");
  for (const response of [file, thumb]) {
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(await file.text()).toBe("原图");
  expect(await thumb.text()).toBe("缩略图");
  const failed = new URLSearchParams({ ...address, itemId: "failed", variant: "thumbnail" });
  const error = await f.request("/api/v1/session-attachments/content?" + failed, cookie);
  expect(error.status).toBe(500);
  expect(await error.json()).toEqual({ error: "桌面远程请求失败，请稍后重试。" });
  expect(conversions).toBe(1);
  expect(otherReads).toBe(0);
});
