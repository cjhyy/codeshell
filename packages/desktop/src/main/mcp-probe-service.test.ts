import { setTestHome } from "../../../../tests/helpers/test-home.js";
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EncryptionCipher } from "@cjhyy/code-shell-core";
import { installFixtureNetworkGuard } from "../../../../tests/helpers/network-fixture.js";
const origin = "http://127.0.0.1:34724";
let status = 200;
const authorizations: string[] = [];
const network = installFixtureNetworkGuard((async (input: any, init?: RequestInit) => {
  const request = new Request(input, init);
  expect(request.redirect).toBe("error");
  if (request.method !== "POST") return new Response(null, { status: 405 });
  authorizations.push(request.headers.get("authorization") ?? "");
  if (status !== 200) return new Response("upstream-private-secret", { status });
  const body = await request.json();
  if (body.id === undefined) return new Response(null, { status: 202 });
  return Response.json({
    jsonrpc: "2.0",
    id: body.id,
    result:
      body.method === "initialize"
        ? {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          }
        : { tools: [{ name: "run_query", inputSchema: { type: "object", properties: {} } }] },
  });
}) as typeof fetch);
network.allowOrigin(origin);
afterAll(() => network.restore());
const { CredentialStore, PlaintextCipher, getDefaultCredentialCipher, setDefaultCredentialCipher } =
  await import("@cjhyy/code-shell-core");
const { setProjectTrustResolver } = await import("@cjhyy/code-shell-core/internal");
const { mcpProbeDigest, probeMcpServer, invalidateMcpProbeCache } =
  await import("./mcp-probe-service.js");
const { probeHubMcp } = await import("../../../server/src/hub/mcp-probe.js");
let directory: string, restoreHome: () => void;
let previousCipher: EncryptionCipher;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "desktop-probe-production-"));
  restoreHome = setTestHome(join(directory, "home"));
  mkdirSync(join(directory, "home"));
  previousCipher = getDefaultCredentialCipher();
  setDefaultCredentialCipher(new PlaintextCipher());
  status = 200;
  authorizations.length = 0;
});
afterEach(() => {
  try {
    invalidateMcpProbeCache();
    restoreHome();
    rmSync(directory, { recursive: true, force: true });
  } finally {
    setDefaultCredentialCipher(previousCipher);
  }
  expect(getDefaultCredentialCipher()).toBe(previousCipher);
});
const config = () => ({
  name: "fixture",
  url: `${origin}/mcp`,
  headers: { Authorization: "Bearer fixture-secret" },
});
test.each([401, 403])(
  "real HTTP probe retains Desktop auth guidance and bounded detail (%s)",
  async (code) => {
    status = code;
    const result = await probeMcpServer(config(), { cwd: directory });
    expect(result.status).toBe("error");
    expect(result.errorMessage).toContain(String(code));
    expect(result.errorMessage).toContain(code === 401 ? "自定义认证 Header" : "权限");
    expect(result.errorDetail).toContain(code === 401 ? "unauthorized" : "forbidden");
    expect(result.errorDetail).not.toBe(result.errorMessage);
    expect(JSON.stringify(result)).not.toMatch(/fixture-secret|upstream-private-secret/);
  },
);
test.each(["bearerTokenEnvVar", "envHeaders"] as const)(
  "missing env uses a validated variable name and field from the real path (%s)",
  async (field) => {
    const name = "CODESHELL_FIXTURE_MISSING_MCP_TOKEN";
    const previous = process.env[name];
    delete process.env[name];
    try {
      const result = await probeMcpServer(
        {
          name: "missing-env",
          url: `${origin}/mcp`,
          ...(field === "envHeaders"
            ? { envHeaders: { "X-API-Key": name } }
            : { bearerTokenEnvVar: name }),
        },
        { cwd: directory },
      );
      expect(result.status).toBe("error");
      expect(result.errorMessage).toContain(name);
      expect(result.errorMessage).toContain(field);
      expect(authorizations).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    }
  },
);
test("actual missing stdio command receives local wording while Hub retains server wording", async () => {
  const cfg = { name: "missing-command", command: join(directory, "no-command") };
  const desktop = await probeMcpServer(cfg, { cwd: directory });
  const hub = await probeHubMcp(cfg, { cwd: directory, signal: new AbortController().signal });
  expect(desktop.errorMessage).toContain("找不到命令");
  expect(desktop.errorMessage).not.toContain("服务器");
  expect(hub.error?.message).toContain("服务器上");
  expect(hub.error?.code).toBe("command_missing");
  expect(desktop.errorDetail).toContain("command_missing");
});
test.each(["token", "link"] as const)(
  "credentialRef %s is resolved by the real authenticated HTTP probe",
  async (type) => {
    new CredentialStore().save("user", {
      id: "stored",
      type,
      label: "Fixture",
      secret: "stored-secret",
    });
    const result = await probeMcpServer(
      { name: "stored", url: `${origin}/mcp`, credentialRef: "stored" },
      { cwd: directory },
    );
    expect(result.status).toBe("ok");
    expect(authorizations).toContain("Bearer stored-secret");
  },
);
test("OAuth callback uses the stored account and reports expiry without reflecting secrets", async () => {
  new CredentialStore().save("user", {
    id: "oauth",
    type: "oauth",
    label: "Fixture",
    meta: { mcpServerUrl: `${origin}/mcp`, resource: `${origin}/`, issuer: `${origin}/auth` },
    secret: JSON.stringify({
      accessToken: "access-secret",
      expiresAt: "2030-01-01T00:00:00.000Z",
      resource: `${origin}/`,
      issuer: `${origin}/auth`,
    }),
  });
  const cfg = { name: "oauth", url: `${origin}/mcp`, credentialRef: "oauth" };
  const result = await probeMcpServer(cfg, {
    cwd: directory,
    oauthService: {
      resolveAccessToken: async (id, options) => {
        expect(id).toBe("oauth");
        expect(options.serverUrl).toBe(cfg.url);
        return { accessToken: "access-secret" };
      },
    },
  });
  expect(result.status).toBe("ok");
  expect(authorizations).toContain("Bearer access-secret");
  const expired = await probeMcpServer(cfg, {
    cwd: directory,
    oauthService: {
      resolveAccessToken: async () => {
        throw new Error("oauth credential access token expired access-secret");
      },
    },
  });
  expect(expired.errorMessage).toContain("OAuth");
  expect(expired.errorMessage).toContain("刷新");
  expect(JSON.stringify(expired)).not.toContain("access-secret");
});
test("OAuth probe rejects a different endpoint before resolving or sending credentials", async () => {
  new CredentialStore().save("user", {
    id: "bound-oauth",
    type: "oauth",
    label: "Fixture",
    meta: { mcpServerUrl: `${origin}/mcp`, resource: `${origin}/`, issuer: `${origin}/auth` },
    secret: JSON.stringify({
      accessToken: "bound-secret",
      resource: `${origin}/`,
      issuer: `${origin}/auth`,
    }),
  });
  let resolutions = 0;
  const result = await probeMcpServer(
    { name: "wrong-endpoint", url: `${origin}/other`, credentialRef: "bound-oauth" },
    {
      cwd: directory,
      oauthService: {
        resolveAccessToken: async () => {
          resolutions++;
          return { accessToken: "bound-secret" };
        },
      },
    },
  );
  expect(result.status).toBe("error");
  expect(resolutions).toBe(0);
  expect(authorizations).toEqual([]);
  expect(JSON.stringify(result)).not.toContain("bound-secret");
});
class UnavailableSafeCipher implements EncryptionCipher {
  encrypt(value: string) {
    return `enc:safeStorage:${Buffer.from(value).toString("base64")}`;
  }
  decrypt() {
    throw new Error("safeStorage unavailable");
  }
  canDecrypt(value: string) {
    return !value.startsWith("enc:");
  }
}
test("foreign safeStorage ciphertext never reaches an Authorization header or error detail", async () => {
  setDefaultCredentialCipher(new UnavailableSafeCipher());
  new CredentialStore().save("user", {
    id: "foreign",
    type: "token",
    label: "Foreign",
    secret: "secret-value",
  });
  const result = await probeMcpServer(
    { name: "foreign", url: `${origin}/mcp`, credentialRef: "foreign" },
    { cwd: directory },
  );
  expect(result.status).toBe("error");
  expect(authorizations).toEqual([]);
  expect(JSON.stringify(result)).not.toMatch(/enc:safeStorage|secret-value/);
});

test("the Host probes only a matching saved connection and returns no OS credential material", async () => {
  const { configuredMcpProbe } = await import("../host/composition/configured-mcp-probe.js");
  using _ownedHome = spyOn(os, "homedir").mockReturnValue(process.env.HOME!);
  const root = join(process.env.HOME!, ".code-shell");
  mkdirSync(root, { recursive: true });
  const basic = { name: "docs", url: origin + "/mcp" };
  const protectedServer = {
    name: "vault",
    url: origin + "/private",
    credentialRef: "test-reference",
  };
  const disabled = { name: "off", url: origin + "/off", enabled: false };
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({ mcpServers: { docs: basic, vault: protectedServer, off: disabled } }),
  );
  expect(mcpProbeDigest({ ...basic, headers: { A: "one", B: "two" } })).toBe(
    mcpProbeDigest({ ...basic, headers: { B: "two", A: "one" } }),
  );
  const request = [basic, protectedServer, disabled, { ...basic, url: origin + "/old" }].map(
    (config) => ({ name: config.name, digest: mcpProbeDigest(config) }),
  );
  const controller = new AbortController();
  const grant = {
    requestId: "current-document",
    permit: new Int32Array(new SharedArrayBuffer(4)),
    signal: controller.signal,
    assertCurrent: () => controller.signal.throwIfAborted(),
  };
  const replies = await configuredMcpProbe["mcp/probeConfigured"](
    { scope: "user", target: null, servers: request, force: true },
    grant,
  );
  expect(replies).toMatchObject([
    { route: "host", result: { name: "docs", status: "ok", toolCount: 1 } },
    { route: "native" },
    { route: "changed" },
    { route: "changed" },
  ]);
  expect(authorizations).toEqual(["", "", ""]);
  controller.abort();
  await expect(
    configuredMcpProbe["mcp/probeConfigured"](
      { scope: "user", target: null, servers: request, force: false },
      grant,
    ),
  ).rejects.toThrow();
});

test("a project's own servers are only listed until the user trusts the project", async () => {
  const { configuredMcpProbe } = await import("../host/composition/configured-mcp-probe.js");
  const { __resetProjectStoreForTest, getProjectStore } = await import("./project-store.js");
  const { registerProjectSettingsTrust } = await import("@cjhyy/code-shell-host/project-trust");
  const { __setTrustFileForTest, setTrust } = await import("@cjhyy/code-shell-host/project-trust");
  const project = join(directory, "project");
  const started = join(directory, "started");
  const servers = {
    local: {
      command: process.execPath,
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(started)}, "")`],
    },
    remote: { url: `${origin}/mcp` },
    vault: { url: `${origin}/private`, credentialRef: "test-reference" },
  };
  mkdirSync(join(project, ".code-shell"), { recursive: true });
  writeFileSync(
    join(project, ".code-shell", "settings.json"),
    JSON.stringify({ mcpServers: servers }),
  );
  __resetProjectStoreForTest();
  __setTrustFileForTest(join(directory, "trust.json"));
  registerProjectSettingsTrust();
  try {
    const { id } = await getProjectStore().createFromPath(project);
    const probe = () =>
      configuredMcpProbe["mcp/probeConfigured"](
        {
          scope: "project",
          target: { projectId: id },
          servers: Object.entries(servers).map(([name, config]) => ({
            name,
            digest: mcpProbeDigest({ name, ...config }),
          })),
          force: true,
        },
        {
          requestId: "current-document",
          permit: new Int32Array(new SharedArrayBuffer(4)),
          signal: new AbortController().signal,
          assertCurrent: () => undefined,
        },
      );
    expect(await probe()).toEqual([
      { route: "host", result: { name: "local", transport: "stdio", status: "untrusted" } },
      {
        route: "host",
        result: { name: "remote", transport: "streamable-http", status: "untrusted" },
      },
      {
        route: "host",
        result: { name: "vault", transport: "streamable-http", status: "untrusted" },
      },
    ]);
    expect(existsSync(started)).toBe(false);
    expect(authorizations).toEqual([]);

    await setTrust(project, "trusted");
    expect(await probe()).toMatchObject([
      { route: "host", result: { name: "local", status: "error" } },
      { route: "host", result: { name: "remote", status: "ok" } },
      { route: "native" },
    ]);
    expect(existsSync(started)).toBe(true);
  } finally {
    setProjectTrustResolver(null);
    __setTrustFileForTest(null);
    __resetProjectStoreForTest();
  }
});
