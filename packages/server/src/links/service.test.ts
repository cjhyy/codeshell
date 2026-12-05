import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import {
  CredentialStore,
  PlaintextCipher,
  getCredentialAccess,
  setDefaultCredentialAccess,
  linkActionTool,
  type RemoteLinkConfiguration,
} from "@cjhyy/code-shell-core";
import {
  credentialFileCommand,
  type CredentialFileSnapshot,
} from "@cjhyy/code-shell-core/internal/storage";
import { LinkDeviceOAuthBroker } from "./device-oauth.js";
import {
  createLinkService,
  HostLinkOAuthError,
  type LinkService,
  type LinkServiceOptions,
} from "./service.js";
import type { LinkOperationContext } from "./types.js";
import { RemoteLinkCatalogError } from "./remote-catalog.js";

const directories: string[] = [];
const services: LinkService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const owner: LinkOperationContext = { ownerId: "device-one", authorize: () => true };
const other: LinkOperationContext = { ownerId: "device-two", authorize: () => true };
const input = {
  providerId: "github",
  methodId: "fine-grained-pat",
  label: "Fixture account",
  token: "synthetic-provider-secret",
  expectedRevision: null,
};
const validation = {
  providerId: "github",
  identity: {
    externalAccountId: "fixture-42",
    label: "fixture-user",
    resourceLabels: ["fixture/repository"],
  },
  capabilityIds: ["github.list_repos"],
  verifiedAt: "2026-09-08T00:00:00.000Z",
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("async Link storage retries the store operation and notifies only after adoption", async () => {
  const dir = mkdtempSync(join(tmpdir(), "link-detached-"));
  directories.push(dir);
  const store = new CredentialStore(undefined, new PlaintextCipher(), dir);
  let reads = 0;
  let attempts = 0;
  let notifications = 0;
  let allowed = true;
  let expireDuringCommit = false;
  const context = { ownerId: "native", authorize: () => allowed };
  const service = createLinkService({
    validateToken: async () => validation,
    credentials: {
      pendingRetirements: async () => 0,
      read: (work) => {
        reads++;
        return store.withAsyncCipher(files, ["user"], undefined, work);
      },
      write: (work, current) =>
        store.withAsyncCipher(
          {
            ...files,
            async commit(address, expectedRevision, file) {
              attempts++;
              if (expireDuringCommit) allowed = false;
              await current?.();
              if (attempts === 1) return false;
              return (
                credentialFileCommand(dir, "credentials/commit", {
                  ...address,
                  expectedRevision,
                  file,
                }) === true
              );
            },
          },
          ["user"],
          "user",
          work,
        ),
    },
    onChanged: () => {
      notifications++;
    },
  });
  const files = {
    read: async (address: { scope: "user" | "project"; cwd?: string }) =>
      credentialFileCommand(dir, "credentials/read", address) as CredentialFileSnapshot,
    commit: async () => {
      throw new Error("Unexpected read-only write");
    },
  };
  services.push(service);
  await service.retryRemoteCleanup();
  expect(reads).toBe(0);
  const saved = await service.connectToken(context, input);
  expect(attempts).toBe(2);
  expect(notifications).toBe(1);
  expect((await service.snapshotAsync()).connections.map((record) => record.id)).toEqual([
    saved.id,
  ]);
  expect(store.resolve(saved.id)?.secret).toBe(input.token);
  expireDuringCommit = true;
  await expect(
    service.rename(context, saved.id, "Stale window", saved.revision),
  ).rejects.toMatchObject({ code: "login_required" });
  expect(notifications).toBe(1);
  expect(store.resolve(saved.id)?.label).toBe(input.label);
});

function fixture(options: Partial<LinkServiceOptions> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "link-service-"));
  directories.push(cwd);
  const userDirectory = join(cwd, "user");
  const store = new CredentialStore(cwd, new PlaintextCipher(), userDirectory);
  const service = createLinkService({
    cwd,
    store,
    validateToken: async () => validation,
    ...options,
  });
  services.push(service);
  return { cwd, userDirectory, store, service };
}

test("legacy cleanup publishes the disabled connection before draining and checks the same owner at removal", async () => {
  const drain = deferred();
  const disabled = deferred();
  const f = fixture();
  const states: string[] = [];
  let authorized = true;
  const context = { ownerId: owner.ownerId, authorize: () => authorized };
  const service = createLinkService({
    store: f.store,
    legacyCleanup: {
      operationRoots: [join(f.cwd, "operations")],
      async drainDisabledConnections(entries) {
        expect(entries.map((entry) => entry.id)).toEqual(["legacy"]);
        expect(states.at(-1)).toBe("disabled");
        disabled.resolve();
        await drain.promise;
      },
    },
    onChanged() {
      const current = f.store.resolve("legacy");
      states.push(current?.meta?.linkCleanupDisabled ? "disabled" : current ? "live" : "removed");
    },
  });
  services.push(service);
  f.store.save("user", {
    id: "legacy",
    type: "link",
    label: "Legacy fixture",
    secret: "synthetic",
    meta: {
      linkProvider: "github",
      linkConnectionMethod: "fine-grained-pat",
      linkExecutionRuntime: "local",
      linkExecutionBackend: "http-token",
    },
  });

  await expect(f.service.cleanupLegacyConnections(context)).rejects.toMatchObject({
    code: "unavailable",
  });
  const first = service.cleanupLegacyConnections(context);
  await disabled.promise;
  authorized = false;
  drain.resolve();
  await expect(first).rejects.toMatchObject({ code: "login_required" });
  expect(states).toEqual(["disabled", "disabled"]);
  authorized = true;
  await expect(service.cleanupLegacyConnections(context)).resolves.toMatchObject({
    removed: [{ id: "legacy" }],
  });
  expect(states.at(-1)).toBe("removed");
});

function brokerFactory(
  options: {
    start?: Promise<void>;
    complete?: Promise<void>;
    token?: () => Promise<void>;
    now?: () => number;
  } = {},
) {
  return () =>
    new LinkDeviceOAuthBroker({
      clientIds: { github: "public-fixture-client" },
      environment: {},
      now: options.now,
      sleep: async () => {
        await options.complete;
      },
      fetch: async (url) => {
        if (new Request(url).url.endsWith("/device/code")) {
          await options.start;
          return Response.json({
            device_code: "secret-device-code",
            user_code: "ABCD-EFGH",
            verification_uri: "https://github.com/login/device",
            expires_in: 600,
            interval: 1,
          });
        }
        await options.token?.();
        return Response.json({
          access_token: "synthetic-oauth-access",
          refresh_token: "synthetic-oauth-refresh",
          token_type: "Bearer",
          expires_in: 7200,
        });
      },
    });
}
async function settled(service: LinkService, id: string, context = owner) {
  for (let i = 0; i < 100; i++) {
    const status = await service.authorization(context, id);
    if (status.state !== "pending") return status;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("fixture authorization did not settle");
}

const catalogConfiguration: RemoteLinkConfiguration = {
  issuer: "https://catalog.example",
  clientId: "synthetic-catalog-client",
  redirectUri: "http://127.0.0.1:9876/callback",
};
function remoteMode(service: LinkService, provider = "figma") {
  return service
    .snapshot()
    .providers.find((item) => item.id === provider)
    ?.authModes?.find((mode) => mode.id === "remote-link");
}
function saveRemoteFigma(store: CredentialStore, issuer = catalogConfiguration.issuer) {
  store.save("user", {
    id: "saved-remote-figma",
    type: "oauth",
    label: "Saved Figma account",
    secret: JSON.stringify({
      version: 1,
      accessToken: "synthetic-private-access",
      refreshToken: "synthetic-private-refresh",
      tokenType: "Bearer",
      issuer,
      clientId: "synthetic-catalog-client",
      expiresAt: "2099-01-01T00:00:00Z",
    }),
    meta: {
      linkProvider: "figma",
      linkConnectionMethod: "remote-link",
      linkExecutionRuntime: "server",
      linkExecutionBackend: "remote",
      linkRemoteState: "connected",
      linkRemoteIssuer: issuer,
      linkRemoteConnectionId: "selected-connection",
      linkRemoteGrantId: "selected-grant",
      linkAccountId: "selected-account",
      linkAccountLabel: "Saved designer",
      linkResourceGroups: [{ id: "files", items: [{ id: "ExactFile", label: "Selected design" }] }],
      linkCapabilityIds: ["figma.get_file"],
      agentExposable: false,
    },
  });
}

describe("Link catalog health and saved account management", () => {
  test("unconfigured and undiscovered catalogs differ from a verified empty catalog", async () => {
    let configuration: RemoteLinkConfiguration | undefined = undefined;
    const clock = Date.parse("2026-10-15T00:00:00Z");
    let requests = 0;
    const { service } = fixture({
      now: () => clock,
      remoteLink: () => configuration,
      readRemoteCatalog: async () => {
        requests++;
        return [];
      },
    });
    expect(service.snapshot().remoteCatalog).toEqual({ state: "unconfigured" });
    await service.refreshRemoteCatalog(owner);
    expect(requests).toBe(0);
    configuration = catalogConfiguration;
    expect(service.snapshot().remoteCatalog).toEqual({ state: "unknown" });
    expect(service.snapshot().capabilities.remoteAuth).toBe(false);
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog).toMatchObject({
      state: "ready",
      checkedAt: new Date(clock).toISOString(),
      lastSuccessAt: new Date(clock).toISOString(),
    });
    expect(service.snapshot().remoteCatalog?.errorCode).toBeUndefined();
    expect(service.snapshot().capabilities.remoteAuth).toBe(false);
    expect(requests).toBe(1);
  });

  test("cold discovery failure keeps saved accounts editable and retries after fifteen seconds", async () => {
    let clock = Date.parse("2026-10-15T00:00:00Z");
    let requests = 0;
    const { service, store } = fixture({
      now: () => clock,
      remoteLink: () => catalogConfiguration,
      readRemoteCatalog: async () => {
        requests++;
        throw new RemoteLinkCatalogError("http_status", 503);
      },
    });
    saveRemoteFigma(store);
    const secret = store.resolve("saved-remote-figma")!.secret;
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog).toMatchObject({
      state: "unavailable",
      checkedAt: new Date(clock).toISOString(),
      errorCode: "http_error",
      httpStatus: 503,
    });
    expect(service.snapshot().remoteCatalog?.lastSuccessAt).toBeUndefined();
    expect(service.snapshot().capabilities.remoteAuth).toBe(false);
    expect(remoteMode(service)).toMatchObject({ available: false, methodId: "remote-link" });
    const connection = service
      .snapshot()
      .connections.find((item) => item.id === "saved-remote-figma")!;
    expect(connection).toMatchObject({
      status: "connected",
      editable: true,
      account: { id: "selected-account" },
    });
    expect(
      await service.rename(owner, connection.id, "Renamed while offline", connection.revision),
    ).toMatchObject({ label: "Renamed while offline", status: "connected" });
    expect(store.resolve(connection.id)?.secret).toBe(secret);
    expect(JSON.stringify(service.snapshot())).not.toContain("synthetic-private");
    await service.refreshRemoteCatalog(owner);
    clock += 14_999;
    await service.refreshRemoteCatalog(owner);
    expect(requests).toBe(1);
    clock += 1;
    await service.refreshRemoteCatalog(owner);
    expect(requests).toBe(2);
  });

  test("last good catalog becomes stale without new authorization and recovers independently", async () => {
    let clock = Date.parse("2026-10-15T00:00:00Z");
    const firstSuccess = new Date(clock).toISOString();
    let requests = 0,
      fail = false,
      empty = false;
    const { service } = fixture({
      now: () => clock,
      remoteLink: () => catalogConfiguration,
      readRemoteCatalog: async () => {
        requests++;
        if (fail) throw new RemoteLinkCatalogError("invalid_json");
        return empty ? [] : ["figma"];
      },
    });
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog?.state).toBe("ready");
    expect(remoteMode(service)?.available).toBe(true);
    expect(service.snapshot().capabilities.remoteAuth).toBe(true);
    fail = true;
    clock += 59_999;
    await service.refreshRemoteCatalog(owner);
    expect(requests).toBe(1);
    clock += 1;
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog).toMatchObject({
      state: "stale",
      checkedAt: new Date(clock).toISOString(),
      lastSuccessAt: firstSuccess,
      errorCode: "invalid_response",
    });
    expect(remoteMode(service)).toMatchObject({ available: false, methodId: "remote-link" });
    expect(service.snapshot().capabilities.remoteAuth).toBe(false);
    await expect(
      service.startAuthorization(
        owner,
        {
          providerId: "figma",
          methodId: "remote-link",
          label: "New Figma",
          expectedRevision: null,
        },
        "remote-link",
      ),
    ).rejects.toThrow();
    expect(requests).toBe(3);
    fail = false;
    clock += 15_000;
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog).toMatchObject({
      state: "ready",
      checkedAt: new Date(clock).toISOString(),
      lastSuccessAt: new Date(clock).toISOString(),
    });
    expect(service.snapshot().remoteCatalog?.errorCode).toBeUndefined();
    expect(service.snapshot().remoteCatalog?.httpStatus).toBeUndefined();
    expect(remoteMode(service)?.available).toBe(true);
    expect(service.snapshot().capabilities.remoteAuth).toBe(true);
    empty = true;
    clock += 60_000;
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog?.state).toBe("ready");
    expect(remoteMode(service)?.available ?? false).toBe(false);
    expect(service.snapshot().capabilities.remoteAuth).toBe(false);
  });

  test("explicit authorization refreshes a cached ready catalog before using its capabilities", async () => {
    let requests = 0;
    const { service } = fixture({
      remoteLink: () => catalogConfiguration,
      readRemoteCatalog: async () => {
        requests++;
        if (requests > 1) throw new RemoteLinkCatalogError("network");
        return ["figma"];
      },
    });
    await service.refreshRemoteCatalog(owner);
    expect(remoteMode(service)?.available).toBe(true);
    await expect(
      service.startAuthorization(
        owner,
        {
          providerId: "figma",
          methodId: "remote-link",
          label: "New Figma",
          expectedRevision: null,
        },
        "remote-link",
      ),
    ).rejects.toThrow();
    expect(requests).toBe(2);
    expect(service.snapshot().remoteCatalog?.state).toBe("stale");
    expect(service.snapshot().capabilities.remoteAuth).toBe(false);
  });

  test("a direct remote start refreshes a cached ready catalog before creating an authorization", async () => {
    let requests = 0;
    const { service } = fixture({
      remoteLink: () => catalogConfiguration,
      readRemoteCatalog: async () => {
        requests++;
        if (requests > 1) throw new RemoteLinkCatalogError("network");
        return ["figma"];
      },
    });
    await service.refreshRemoteCatalog(owner);
    expect(remoteMode(service)?.available).toBe(true);
    await expect(
      service.startRemoteAuth(owner, {
        providerId: "figma",
        methodId: "remote-link",
        label: "Direct Figma",
        expectedRevision: null,
      }),
    ).rejects.toMatchObject({ status: 503, code: "unavailable" });
    expect(requests).toBe(2);
    expect(service.snapshot().remoteCatalog?.state).toBe("stale");
    expect(remoteMode(service)?.available).toBe(false);
  });

  test("a pending issuer does not block direct authorization through a different issuer", async () => {
    const firstCatalog = deferred();
    const firstStarted = deferred();
    const secondStarted = deferred();
    let configuration = catalogConfiguration;
    const requests: string[] = [];
    const { service } = fixture({
      remoteLink: () => configuration,
      readRemoteCatalog: async (config) => {
        requests.push(config.issuer);
        if (config.issuer === catalogConfiguration.issuer) {
          firstStarted.resolve();
          await firstCatalog.promise;
          return ["github"];
        }
        secondStarted.resolve();
        return ["figma"];
      },
    });
    const firstRefresh = service.refreshRemoteCatalog(owner);
    await firstStarted.promise;
    configuration = { ...catalogConfiguration, issuer: "https://second-catalog.example" };
    const starting = service.startRemoteAuth(owner, {
      providerId: "figma",
      methodId: "remote-link",
      label: "Second deployment",
      expectedRevision: null,
    });
    try {
      await secondStarted.promise;
      const authorization = await starting;
      expect(new URL(authorization.redirect!.authorizationUrl).origin).toBe(configuration.issuer);
      expect(requests).toEqual([catalogConfiguration.issuer, configuration.issuer]);
      expect(service.snapshot().remoteCatalog?.state).toBe("ready");
      expect(remoteMode(service)?.available).toBe(true);
      expect(remoteMode(service, "github")?.available ?? false).toBe(false);
    } finally {
      firstCatalog.resolve();
      await firstRefresh;
    }
    // The late first-issuer result cannot replace the selected issuer's catalog.
    expect(service.snapshot().remoteServer?.issuer).toBe(configuration.issuer);
    expect(remoteMode(service)?.available).toBe(true);
    expect(remoteMode(service, "github")?.available ?? false).toBe(false);
  });

  test("a direct start selects the current issuer after its final owner check", async () => {
    const finalOwnerCheck = deferred();
    const finalOwnerCheckStarted = deferred();
    let configuration = catalogConfiguration;
    let ownerChecks = 0;
    const requests: string[] = [];
    const checkingOwner: LinkOperationContext = {
      ownerId: owner.ownerId,
      authorize: async () => {
        ownerChecks++;
        if (ownerChecks === 3) {
          finalOwnerCheckStarted.resolve();
          await finalOwnerCheck.promise;
        } else if (ownerChecks > 3) {
          // Another asynchronous owner check after selection would let the
          // deployment change before the selected authorization URL is created.
          configuration = { ...catalogConfiguration, issuer: "https://third-catalog.example" };
        }
        return true;
      },
    };
    const { service } = fixture({
      remoteLink: () => configuration,
      readRemoteCatalog: async (config) => {
        requests.push(config.issuer);
        return ["figma"];
      },
    });
    const starting = service.startRemoteAuth(checkingOwner, {
      providerId: "figma",
      methodId: "remote-link",
      label: "Current deployment",
      expectedRevision: null,
    });
    await finalOwnerCheckStarted.promise;
    configuration = { ...catalogConfiguration, issuer: "https://second-catalog.example" };
    try {
      await service.refreshRemoteCatalog(owner);
    } finally {
      finalOwnerCheck.resolve();
    }
    const authorization = await starting;
    expect(new URL(authorization.redirect!.authorizationUrl).origin).toBe(configuration.issuer);
    expect(configuration.issuer).toBe("https://second-catalog.example");
    expect(requests).toEqual([catalogConfiguration.issuer, configuration.issuer]);
    expect(service.snapshot().remoteCatalog?.state).toBe("ready");
  });

  test("a different issuer cannot borrow the previous catalog or success timestamp", async () => {
    let clock = Date.parse("2026-10-15T00:00:00Z");
    let configuration = catalogConfiguration;
    let fail = false;
    const requests: string[] = [];
    const { service, store } = fixture({
      now: () => clock,
      remoteLink: () => configuration,
      readRemoteCatalog: async (config) => {
        requests.push(config.issuer);
        if (fail) throw new RemoteLinkCatalogError("network");
        return config.issuer === catalogConfiguration.issuer ? ["figma"] : ["github"];
      },
    });
    saveRemoteFigma(store);
    await service.refreshRemoteCatalog(owner);
    configuration = { ...catalogConfiguration, issuer: "https://other-catalog.example" };
    fail = true;
    expect(service.snapshot().remoteCatalog).toEqual({ state: "unknown" });
    expect(remoteMode(service)?.available ?? false).toBe(false);
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog).toMatchObject({
      state: "unavailable",
      errorCode: "network_error",
    });
    expect(service.snapshot().remoteCatalog?.lastSuccessAt).toBeUndefined();
    expect(remoteMode(service)?.available ?? false).toBe(false);
    fail = false;
    clock += 15_000;
    await service.refreshRemoteCatalog(owner);
    expect(service.snapshot().remoteCatalog?.state).toBe("ready");
    expect(remoteMode(service, "github")?.available).toBe(true);
    expect(remoteMode(service)).toMatchObject({ available: false });
    expect(requests).toEqual([
      catalogConfiguration.issuer,
      configuration.issuer,
      configuration.issuer,
    ]);
  });

  test("an unconfigured catalog retains saved account management and local revocation", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.setHeader("Content-Type", "application/json");
      response.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing loopback fixture address");
      const { service, store } = fixture();
      saveRemoteFigma(store, `http://127.0.0.1:${address.port}`);
      expect(service.snapshot().remoteCatalog?.state).toBe("unconfigured");
      expect(remoteMode(service)).toMatchObject({ available: false });
      const connection = service
        .snapshot()
        .connections.find((item) => item.id === "saved-remote-figma")!;
      const renamed = await service.rename(
        owner,
        connection.id,
        "Offline managed account",
        connection.revision,
      );
      await service.disconnect(owner, renamed.id, renamed.revision);
      expect(store.resolve(connection.id)).toBeUndefined();
      expect(requests).toEqual(["POST /oauth/revoke"]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Host OAuth failure projection", () => {
  const failure = {
    code: "protocol_error" as const,
    stage: "credential_verification" as const,
    verificationStage: "account_verification" as const,
    reason: "account_tool_error" as const,
    httpStatus: 403,
  };
  test("only reviewed failure fields survive construction and input mutation", () => {
    const input = {
      ...failure,
      message: "synthetic-private-provider-text",
      accessToken: "synthetic-private-access",
      callbackUrl: "https://example.invalid/callback?code=synthetic-private-code",
    };
    const error = new HostLinkOAuthError(input);
    input.httpStatus = 500;
    expect(error.failure).toEqual(failure);
    expect(Object.isFrozen(error.failure)).toBe(true);
    expect(JSON.stringify(error)).not.toContain("synthetic-private");
    expect(error.message).not.toContain("synthetic-private");
  });

  test("unreviewed stages, reasons, codes and HTTP statuses cannot be published", () => {
    for (const override of [
      { code: "provider-private-error" },
      { stage: "provider-private-stage" },
      { verificationStage: "provider-private-stage" },
      { reason: "provider-private-reason" },
      { httpStatus: 399 },
      { httpStatus: 600 },
      { httpStatus: 403.5 },
    ]) {
      expect(() => new HostLinkOAuthError({ ...failure, ...override } as typeof failure)).toThrow(
        "Link 请求参数无效",
      );
    }
  });

  test("authorization state projects reviewed failures and omits arbitrary errors and raw messages", async () => {
    for (const reviewed of [true, false]) {
      const error = reviewed
        ? new HostLinkOAuthError({
            ...failure,
            message: "synthetic-private-provider-text",
          } as typeof failure)
        : Object.assign(new Error("synthetic-private-provider-text"), {
            failure,
            accessToken: "synthetic-private-access",
          });
      error.message = "synthetic-private-provider-text";
      const { service, store } = fixture({
        hostOAuthAdapters: [
          {
            providerId: "figma",
            methodId: "mcp",
            authModeId: "mcp-oauth",
            label: "Fixture OAuth",
            authorize: async () => {
              throw error;
            },
            openAuthorizationUrl: async () => {
              throw new Error("A failed flow cannot open a browser");
            },
          },
        ],
      });
      const job = await service.startAuthorization(
        owner,
        { providerId: "figma", methodId: "mcp", label: "Fixture Figma", expectedRevision: null },
        "mcp-oauth",
      );
      const result = await settled(service, job.id);
      expect(result).toMatchObject({ state: "failed", errorCode: "authorization_failed" });
      expect(result.failure).toEqual(reviewed ? failure : undefined);
      expect(JSON.stringify(result)).not.toContain("synthetic-private");
      expect(store.list()).toEqual([]);
    }
  });
});

describe("shared Link management", () => {
  test("masked remote resource references expose exact selected IDs without private metadata", () => {
    const { service, store } = fixture();
    const base = {
      type: "oauth" as const,
      label: "Figma fixture",
      secret: JSON.stringify({ accessToken: "synthetic-hidden-token" }),
      meta: {
        linkProvider: "figma",
        linkConnectionMethod: "remote-link",
        linkExecutionRuntime: "server" as const,
        linkExecutionBackend: "remote" as const,
        linkRemoteState: "connected" as const,
        linkResourceLabels: ["A display name"],
        linkCapabilityIds: ["figma.get_file"],
      },
    };
    store.save("user", { ...base, id: "missing-groups" });
    store.save("user", {
      ...base,
      id: "empty-files",
      meta: { ...base.meta, linkResourceGroups: [{ id: "files", items: [] }] },
    });
    store.save("user", {
      ...base,
      id: "selected-files",
      meta: {
        ...base.meta,
        linkResourceGroups: [
          {
            id: "files",
            privateField: "synthetic-private-group",
            items: [
              {
                id: "ExactFileId",
                label: "A display name",
                privateField: "synthetic-private-item",
              },
            ],
          },
          { id: "other", items: [{ id: "OtherId", label: "Other resource" }] },
        ] as any,
      },
    });
    const snapshot = service.snapshot();
    expect(
      snapshot.connections.find((item) => item.id === "missing-groups")?.account?.resourceGroups,
    ).toBeUndefined();
    expect(
      snapshot.connections.find((item) => item.id === "empty-files")?.account?.resourceGroups,
    ).toEqual([{ id: "files", items: [] }]);
    const selected = snapshot.connections.find((item) => item.id === "selected-files")!;
    expect(selected.account?.resources).toEqual(["A display name"]);
    expect(selected.account?.resourceGroups).toEqual([
      { id: "files", items: [{ id: "ExactFileId", label: "A display name" }] },
      { id: "other", items: [{ id: "OtherId", label: "Other resource" }] },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain("synthetic-hidden-token");
    expect(JSON.stringify(snapshot)).not.toContain("synthetic-private");
    selected.account!.resourceGroups![0]!.items[0]!.id = "renderer-mutated";
    expect(
      service.snapshot().connections.find((item) => item.id === "selected-files")?.account
        ?.resourceGroups?.[0]?.items[0]?.id,
    ).toBe("ExactFileId");
  });
  test("catalog is shared, cloud methods remain unavailable and responses contain no secrets", async () => {
    const { service, store, userDirectory } = fixture();
    const connection = await service.connectToken(owner, input);
    const snapshot = service.snapshot();
    expect(snapshot.providers).toHaveLength(10);
    expect(
      snapshot.providers.every((provider) =>
        provider.connectionMethods
          .filter((method) => method.executionRuntime === "server")
          .every((method) => method.availability === "coming-soon"),
      ),
    ).toBe(true);
    expect(connection.account?.label).toBe("fixture-user");
    expect(store.resolve(connection.id)?.meta).toMatchObject({
      recordSchemaVersion: 2,
      linkRecipeId: "api-token",
    });
    for (const field of ["linkExecutionRuntime", "linkExecutionBackend", "linkAuthSource"])
      expect(store.resolve(connection.id)?.meta).not.toHaveProperty(field);
    expect(connection.connectionState).toEqual({
      authorization: { state: "authorized" },
      compatibility: { state: "unknown" },
      observation: { state: "unchecked" },
    });
    expect(connection.capabilityIds).toEqual(["github.list_repos"]);
    expect(JSON.stringify(snapshot)).not.toContain(input.token);
    expect(JSON.stringify(snapshot)).not.toContain("secretHint");
    expect(store.resolve(connection.id)?.meta?.agentExposable).toBe(false);
    expect(readFileSync(join(userDirectory, "credentials.json"), "utf8")).toContain(
      "plain:" + input.token,
    );
    expect(service.snapshot().revision).toBe(snapshot.revision);
  });
  test("create-only collision and stale rename/delete are rejected", async () => {
    const { service, store } = fixture();
    const original = await service.connectToken(owner, input);
    await expect(
      service.connectToken(other, { ...input, connectionId: original.id }),
    ).rejects.toMatchObject({
      status: 409,
      code: "conflict",
    });
    const renamed = await service.rename(owner, original.id, "Renamed", original.revision);
    expect(renamed.revision).not.toBe(original.revision);
    expect(store.resolve(original.id)?.secret).toBe(input.token);
    await expect(
      service.rename(owner, original.id, "Stale", original.revision),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(service.disconnect(owner, original.id, original.revision)).rejects.toMatchObject({
      code: "conflict",
    });
    await service.disconnect(owner, renamed.id, renamed.revision);
    expect(store.resolve(original.id)).toBeUndefined();
  });
  test("a fresh connection never revives removed references and supports separate accounts", async () => {
    const { service, store } = fixture({
      validateToken: async (_provider, token) => ({
        ...validation,
        identity: { ...validation.identity, externalAccountId: token },
      }),
    });
    const first = await service.connectToken(owner, input);
    const second = await service.connectToken(owner, { ...input, token: "another-account" });
    expect(second.id).not.toBe(first.id);
    expect(service.snapshot().connections).toHaveLength(2);
    await service.disconnect(owner, first.id, first.revision);
    const reconnected = await service.connectToken(owner, input);
    expect(reconnected.id).not.toBe(first.id);
    expect(store.resolve(first.id)).toBeUndefined();
    expect(store.resolve(second.id)).toBeDefined();
  });
  test("failed token verification does not replace the previous working connection", async () => {
    let reject = false;
    const { service, store } = fixture({
      validateToken: async () => {
        if (reject) throw new Error("Upstream reflected secret-do-not-return");
        return validation;
      },
    });
    const original = await service.connectToken(owner, input);
    reject = true;
    await expect(
      service.connectToken(owner, {
        ...input,
        token: "replacement-secret",
        connectionId: original.id,
        expectedRevision: original.revision,
      }),
    ).rejects.toMatchObject({ code: "provider_rejected" });
    expect(store.resolve(original.id)?.secret).toBe(input.token);
  });
  test("deletion by another instance during validation never resurrects the connection", async () => {
    const gate = deferred();
    let wait = false;
    const { service, store, userDirectory } = fixture({
      validateToken: async () => {
        if (wait) await gate.promise;
        return validation;
      },
    });
    const original = await service.connectToken(owner, input);
    wait = true;
    const updating = service.connectToken(owner, {
      ...input,
      token: "replacement",
      connectionId: original.id,
      expectedRevision: original.revision,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    new CredentialStore(undefined, new PlaintextCipher(), userDirectory).remove(
      "user",
      original.id,
    );
    gate.resolve();
    await expect(updating).rejects.toMatchObject({ code: "conflict" });
    expect(store.resolve(original.id)).toBeUndefined();
  });
  test("revocation aborts verification and cannot save after an ignored abort", async () => {
    const gate = deferred();
    let signal: AbortSignal | undefined;
    const { service, store } = fixture({
      validateToken: async (_provider, _token, options) => {
        signal = options?.signal;
        await gate.promise;
        return validation;
      },
    });
    const pending = service.connectToken(owner, input);
    await new Promise((resolve) => setTimeout(resolve, 0));
    service.cancelOwner(owner.ownerId);
    expect(signal?.aborted).toBe(true);
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ code: "login_required" });
    expect(store.list()).toEqual([]);
  });
  test("reauthorizes inside the host mutation gate and after change notification", async () => {
    let authorized = true;
    const { service, store } = fixture({
      withMutation: async (write) => {
        authorized = false;
        return write();
      },
    });
    await expect(
      service.connectToken({ ...owner, authorize: () => authorized }, input),
    ).rejects.toMatchObject({ code: "login_required" });
    expect(store.list()).toEqual([]);
    const second = fixture({
      onChanged: () => {
        second.service.cancelOwner(owner.ownerId);
      },
    });
    await expect(second.service.connectToken(owner, input)).rejects.toMatchObject({
      code: "login_required",
    });
    expect(second.store.list()).toHaveLength(1);
  });
  test("disconnect bypasses the active-task mutation gate", async () => {
    let busy = false;
    let notifications = 0;
    const { service, store } = fixture({
      withMutation: async (write) => {
        if (busy) throw Object.assign(new Error("busy"), { status: 409 });
        return write();
      },
      onChanged: () => {
        notifications++;
      },
    });
    const connection = await service.connectToken(owner, input);
    busy = true;
    await service.disconnect(owner, connection.id, connection.revision);
    expect(store.list()).toEqual([]);
    expect(notifications).toBe(2);
  });
  test("project credentials are visible but cannot be overwritten from the user scope", async () => {
    const { service, store } = fixture();
    const connection = await service.connectToken(owner, input);
    store.save("project", store.resolve(connection.id)!);
    const current = service.snapshot().connections[0]!;
    expect(current.editable).toBe(false);
    await expect(service.disconnect(owner, current.id, current.revision)).rejects.toMatchObject({
      code: "read_only",
    });
  });
  test("binds only an already logged-in CLI and never returns the private binding marker", async () => {
    let login: boolean | undefined;
    const { service, store } = fixture({
      bindCli: async (_provider, options) => {
        login = options.loginIfNeeded;
        return validation;
      },
      cliStatus: async () => ({
        providerId: "github",
        command: "gh",
        installed: true,
        authenticated: true,
        account: "fixture-user",
        accountId: "42",
        message: "raw-private-diagnostic",
      }),
    });
    const result = await service.connectCli(owner, input);
    expect(login).toBe(false);
    expect(result.authSource).toBe("cli-session");
    expect(store.resolve(result.id)?.meta).toMatchObject({
      recordSchemaVersion: 2,
      linkRecipeId: "cli-session",
    });
    expect(store.resolve(result.id)?.secret).toStartWith("cli-binding:");
    expect(JSON.stringify(result)).not.toContain("cli-binding:");
    const status = await service.cliStatus(owner, "github");
    expect(status).toEqual({
      providerId: "github",
      command: "gh",
      installed: true,
      authenticated: true,
      account: "fixture-user",
      accountId: "42",
    });
    expect(JSON.stringify(status)).not.toContain("raw-private-diagnostic");
  });
  test("rejects arbitrary methods, identifiers and missing CAS instead of invoking a provider", async () => {
    let calls = 0;
    const { service } = fixture({
      validateToken: async () => {
        calls++;
        return validation;
      },
    });
    for (const bad of [
      { ...input, methodId: "managed-oauth" },
      { ...input, connectionId: "../../secret" },
      { ...input, expectedRevision: undefined },
    ])
      await expect(service.connectToken(owner, bad as typeof input)).rejects.toBeDefined();
    expect(calls).toBe(0);
  });
  test("unreadable credential file cannot be overwritten with an empty snapshot", async () => {
    const { service, userDirectory } = fixture();
    mkdirSync(userDirectory, { recursive: true });
    writeFileSync(join(userDirectory, "credentials.json"), "not-json");
    expect(() => service.snapshot()).toThrow("Link 服务暂时不可用");
    await expect(service.connectToken(owner, input)).rejects.toMatchObject({ code: "unavailable" });
    expect(readFileSync(join(userDirectory, "credentials.json"), "utf8")).toBe("not-json");
  });
});

describe("owner-bound Link device authorization", () => {
  test("refreshable browser OAuth stays connected without rotating during snapshots", async () => {
    const { service, store } = fixture();
    const connection = await service.connectToken(owner, input);
    const credential = store.resolve(connection.id)!;
    store.save("user", {
      ...credential,
      meta: { ...credential.meta, linkRecipeId: "api-oauth" },
      secret: JSON.stringify({
        version: 1,
        accessToken: "expired-access",
        refreshToken: "unused-refresh",
        expiresAt: "2000-01-01T00:00:00.000Z",
        tokenType: "Bearer",
        tokenEndpoint: "https://github.com/login/oauth/access_token",
        clientId: "fixture",
      }),
    });
    const current = service.snapshot().connections[0]!;
    expect(current.status).toBe("connected");
    expect(current.expiresAt).toBe("2000-01-01T00:00:00.000Z");
    expect(JSON.stringify(current)).not.toContain("expired-access");
    expect(JSON.stringify(current)).not.toContain("unused-refresh");
    const previous = getCredentialAccess();
    let secretResolutions = 0;
    setDefaultCredentialAccess({
      listMasked: () => store.listMasked(),
      resolveMeta: () => undefined,
      envExposures: () => ({}),
      resolveValue: async () => {
        secretResolutions++;
        throw new Error("expired token must never resolve");
      },
    });
    try {
      const result = JSON.parse(
        await linkActionTool({ provider: "github", action: "list_repositories", params: {} }),
      );
      expect(result.kind).toBe("error");
      expect(secretResolutions).toBe(0);
    } finally {
      setDefaultCredentialAccess(previous);
    }
  });
  test("finishes in the host and returns only masked connection state", async () => {
    const { service, store } = fixture({ createDeviceBroker: brokerFactory() });
    const attempt = await service.startDeviceAuth(owner, input);
    expect(attempt.prompt?.userCode).toBe("ABCD-EFGH");
    expect(JSON.stringify(attempt)).not.toContain("secret-device-code");
    const result = await settled(service, attempt.id);
    expect(result.state).toBe("connected");
    expect(JSON.stringify(result)).not.toContain("synthetic-oauth");
    expect(store.resolve(result.connection!.id)?.secret).toContain("synthetic-oauth-refresh");
  });
  test("other devices cannot read or cancel an authorization", async () => {
    const gate = deferred();
    const { service } = fixture({ createDeviceBroker: brokerFactory({ complete: gate.promise }) });
    const attempt = await service.startDeviceAuth(owner, input);
    await expect(service.authorization(other, attempt.id)).rejects.toMatchObject({ status: 404 });
    await expect(service.cancelAuthorization(other, attempt.id)).rejects.toMatchObject({
      status: 404,
    });
    await service.cancelAuthorization(owner, attempt.id);
    gate.resolve();
    expect((await service.authorization(owner, attempt.id)).state).toBe("cancelled");
  });
  test("same-provider authorizations belong to independent devices", async () => {
    const gate = deferred();
    const { service } = fixture({ createDeviceBroker: brokerFactory({ complete: gate.promise }) });
    const first = await service.startDeviceAuth(owner, input);
    const second = await service.startDeviceAuth(other, {
      ...input,
      connectionId: "other-account",
    });
    await service.cancelAuthorization(owner, first.id);
    expect((await service.authorization(other, second.id)).state).toBe("pending");
    gate.resolve();
    expect((await settled(service, second.id, other)).state).toBe("connected");
  });
  test("revocation during device-code creation cancels the late attempt without persisting", async () => {
    const gate = deferred();
    const { service, store } = fixture({
      createDeviceBroker: brokerFactory({ start: gate.promise }),
    });
    const pending = service.startDeviceAuth(owner, input);
    await new Promise((resolve) => setTimeout(resolve, 0));
    service.cancelOwner(owner.ownerId);
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ code: "login_required" });
    expect(store.list()).toEqual([]);
  });
  test("cancel inside a delayed mutation gate prevents OAuth token persistence", async () => {
    const gate = deferred();
    let entered = false;
    const { service, store } = fixture({
      createDeviceBroker: brokerFactory(),
      withMutation: async (write) => {
        entered = true;
        await gate.promise;
        return write();
      },
    });
    const attempt = await service.startDeviceAuth(owner, input);
    for (let i = 0; !entered && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(entered).toBe(true);
    await service.cancelAuthorization(owner, attempt.id);
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(store.list()).toEqual([]);
    expect((await service.authorization(owner, attempt.id)).state).toBe("cancelled");
  });
  test("a stale device authorization cannot overwrite a newly connected account", async () => {
    const gate = deferred();
    const { service, store } = fixture({
      createDeviceBroker: brokerFactory({ complete: gate.promise }),
    });
    const attempt = await service.startDeviceAuth(owner, input);
    const current = await service.connectToken(other, input);
    gate.resolve();
    expect((await settled(service, attempt.id)).errorCode).toBe("conflict");
    expect(store.resolve(current.id)?.secret).toBe(input.token);
  });
  test("close stops pending token validation even when its fake ignores cancellation", async () => {
    const gate = deferred();
    let validating = false;
    const { service, store } = fixture({
      createDeviceBroker: brokerFactory(),
      validateToken: async () => {
        validating = true;
        await gate.promise;
        return validation;
      },
    });
    await service.startDeviceAuth(owner, input);
    for (let i = 0; !validating && i < 100; i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(validating).toBe(true);
    service.close();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(store.list()).toEqual([]);
    await expect(service.connectToken(owner, input)).rejects.toMatchObject({ code: "unavailable" });
  });
});

for (const boundary of ["provider", "validation", "mutation"] as const) {
  test(`device deadline after ${boundary} await fails without persisting`, async () => {
    let clock = Date.now();
    const entered = deferred();
    const gate = deferred();
    const { service, store } = fixture({
      now: () => clock,
      createDeviceBroker: brokerFactory({
        now: () => clock,
        token: async () => {
          if (boundary === "provider") {
            entered.resolve();
            await gate.promise;
          }
        },
      }),
      validateToken: async () => {
        if (boundary === "validation") {
          entered.resolve();
          await gate.promise;
        }
        return validation;
      },
      withMutation: async (write) => {
        if (boundary === "mutation") {
          entered.resolve();
          await gate.promise;
        }
        return write();
      },
    });
    const job = await service.startDeviceAuth(owner, input);
    await entered.promise;
    clock = Date.parse(job.prompt!.expiresAt) + 1;
    gate.resolve();
    // Give completion a chance to reject before querying (query itself also prunes expiry).
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await service.authorization(owner, job.id)).toMatchObject({
      state: "failed",
      errorCode: "authorization_expired",
    });
    expect(store.list()).toEqual([]);
  });
}

for (const interruption of ["cancel", "expiry", "notification-error"] as const) {
  test(`device save stays connected when ${interruption} occurs during notification`, async () => {
    let clock = Date.now();
    const tokenGate = deferred();
    const entered = deferred();
    const gate = deferred();
    const completed = deferred();
    const { service, store } = fixture({
      now: () => clock,
      createDeviceBroker: brokerFactory({ now: () => clock, complete: tokenGate.promise }),
      withMutation: async (write) => {
        try {
          return await write();
        } finally {
          completed.resolve();
        }
      },
      onChanged: async () => {
        entered.resolve();
        await gate.promise;
        if (interruption === "notification-error") throw new Error("notification failed");
      },
    });
    const job = await service.startDeviceAuth(owner, input);
    clock = Date.parse(job.prompt!.expiresAt) - 1_000;
    tokenGate.resolve();
    await entered.promise;
    expect(store.list()).toHaveLength(1);
    if (interruption === "cancel") await service.cancelAuthorization(owner, job.id);
    else clock += 2_000;
    expect(await service.authorization(owner, job.id)).toMatchObject({ state: "connected" });
    gate.resolve();
    await completed.promise;
    const done = await service.authorization(owner, job.id);
    expect(done.state).toBe("connected");
    expect(store.resolve(done.connection!.id)?.secret).toContain("synthetic-oauth-access");
  });
}
