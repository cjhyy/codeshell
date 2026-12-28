import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as rootApi from "./index.js";
import * as storageApi from "./index.storage.js";
import * as workerApi from "./index.worker.js";
import * as mobileRemoteApi from "./index.mobile-remote.js";
import * as serveApi from "./index.serve.js";
import * as desktopWebApi from "./index.desktop-web.js";
import * as linksApi from "./index.links.js";
import * as panelsApi from "./index.panels.js";
import * as consoleApi from "./index.panel-console.js";
import * as remoteRelayApi from "./index.remote-relay.js";
import * as authApi from "./index.auth.js";
import { environmentIdentity } from "./environment-identity.js";
import { createHubAuth, HUB_SESSION_COOKIE } from "./hub/auth-http.js";

const repoRoot = join(import.meta.dir, "../../..");

describe("Server package public entry contracts", () => {
  test("keeps focused entries root-compatible without crossing responsibilities", () => {
    const focusedKeys = [
      ...new Set([
        ...Object.keys(storageApi),
        ...Object.keys(workerApi),
        ...Object.keys(mobileRemoteApi),
        ...Object.keys(serveApi),
        ...Object.keys(desktopWebApi),
        ...Object.keys(linksApi),
        ...Object.keys(panelsApi),
      ]),
    ].sort();
    expect(Object.keys(rootApi).sort()).toEqual(focusedKeys);
    expect(storageApi.listDiskSessions).toBe(rootApi.listDiskSessions);
    expect(workerApi.WorkerBridgeCore).toBe(rootApi.WorkerBridgeCore);
    expect(mobileRemoteApi.RemoteHostManager).toBe(rootApi.RemoteHostManager);
    expect(serveApi.startHeadlessServer).toBe(rootApi.startHeadlessServer);
    expect(desktopWebApi.createDesktopWebApi).toBe(rootApi.createDesktopWebApi);
    expect(linksApi.createLinkService).toBe(rootApi.createLinkService);
    expect(panelsApi.createPanelHttp).toBe(rootApi.createPanelHttp);

    expect("RemoteHostManager" in storageApi).toBe(false);
    expect("WorkerBridgeCore" in storageApi).toBe(false);
    expect("startHeadlessServer" in storageApi).toBe(false);
    expect("listDiskSessions" in mobileRemoteApi).toBe(false);
    expect("WorkerBridgeCore" in mobileRemoteApi).toBe(false);
    expect("startHeadlessServer" in mobileRemoteApi).toBe(false);
    expect(Object.keys(workerApi).sort()).toEqual([
      "WorkerBridgeCore",
      "headlessWorkerEnv",
      "previewLine",
    ]);
  });

  test("keeps outbound transport and enrollment identity in the focused remote-relay capability", () => {
    expect(Object.keys(remoteRelayApi).sort()).toEqual([
      "RELAY_CONNECT_PATH",
      "RELAY_CONTINUITY_HEADER",
      "RELAY_CONTROL_MAX_BYTES",
      "RELAY_DATA_CHUNK_BYTES",
      "RELAY_DATA_MAX_BYTES",
      "RELAY_FEATURES_HEADER",
      "RELAY_FEATURE_PAIRING",
      "RELAY_MAX_STREAMS",
      "RELAY_PING_INTERVAL_MS",
      "RELAY_PONG_TIMEOUT_MS",
      "RELAY_PROTOCOL_VERSION",
      "RELAY_SETUP_TIMEOUT_MS",
      "RELAY_STREAMS_PATH",
      "createDeviceRelayConnector",
      "createRelayByteStream",
      "environmentIdentity",
      "isRelayHostId",
      "isRelayOrigin",
      "isRelayToken",
      "parseRelayControlMessage",
    ]);
    expect(remoteRelayApi.environmentIdentity).toBe(environmentIdentity);
    expect("environmentIdentity" in rootApi).toBe(false);
    expect(typeof remoteRelayApi.createDeviceRelayConnector).toBe("function");
    expect(typeof remoteRelayApi.createRelayByteStream).toBe("function");
    expect(typeof remoteRelayApi.parseRelayControlMessage).toBe("function");
    expect(remoteRelayApi.RELAY_STREAMS_PATH).toBe("/api/v1/remote-hosts/streams/");
    expect("RemoteHostManager" in remoteRelayApi).toBe(false);
    expect("createHubAuth" in remoteRelayApi).toBe(false);
    expect("WorkerBridgeCore" in remoteRelayApi).toBe(false);
  });

  test("keeps single-owner auth explicit and reuses the existing implementation", () => {
    expect(Object.keys(authApi).sort()).toEqual(["HUB_SESSION_COOKIE", "createHubAuth"]);
    expect(authApi.createHubAuth).toBe(createHubAuth);
    expect(authApi.HUB_SESSION_COOKIE).toBe(HUB_SESSION_COOKIE);
    expect("createHubAuth" in rootApi).toBe(false);
    expect("HUB_SESSION_COOKIE" in rootApi).toBe(false);
  });

  test("a foreground console uses the same executable lookup and environment as the process service", () => {
    expect(Object.keys(consoleApi).sort()).toEqual([
      "PanelConsoleUsageError",
      "inspectPanelConsoleProject",
      "panelConsoleDirectory",
      "panelConsoleEntry",
      "panelProcessEnvironment",
      "preparePanelConsole",
      "resolvePanelExecutable",
    ]);
    expect(consoleApi).toMatchObject({
      panelConsoleEntry: panelsApi.panelConsoleEntry,
      panelProcessEnvironment: panelsApi.panelProcessEnvironment,
      resolvePanelExecutable: panelsApi.resolvePanelExecutable,
    });
  });

  test("declares exact package exports and source aliases", () => {
    const manifest = JSON.parse(
      readFileSync(join(repoRoot, "packages/server/package.json"), "utf8"),
    ) as {
      exports: Record<string, { types: string; import: string }>;
    };
    expect(Object.keys(manifest.exports).sort()).toEqual([
      ".",
      "./account",
      "./auth",
      "./desktop-web",
      "./links",
      "./mobile-remote",
      "./panels",
      "./panels/console",
      "./remote-relay",
      "./serve",
      "./storage",
      "./worker",
    ]);
    expect(manifest.exports["./account"]).toEqual({
      types: "./dist/index.account.d.ts",
      import: "./dist/index.account.js",
    });
    expect(manifest.exports["./panels/console"]).toEqual({
      types: "./dist/index.panel-console.d.ts",
      import: "./dist/index.panel-console.js",
    });
    expect(manifest.exports["./remote-relay"]).toEqual({
      types: "./dist/index.remote-relay.d.ts",
      import: "./dist/index.remote-relay.js",
    });
    expect(manifest.exports["./auth"]).toEqual({
      types: "./dist/index.auth.d.ts",
      import: "./dist/index.auth.js",
    });
    expect(manifest.exports["./storage"]).toEqual({
      types: "./dist/index.storage.d.ts",
      import: "./dist/index.storage.js",
    });
    expect(manifest.exports["./mobile-remote"]).toEqual({
      types: "./dist/index.mobile-remote.d.ts",
      import: "./dist/index.mobile-remote.js",
    });

    const tsconfig = JSON.parse(readFileSync(join(repoRoot, "tsconfig.json"), "utf8")) as {
      compilerOptions: { paths: Record<string, string[]> };
    };
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/*"]).toBeUndefined();
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/account"]).toEqual([
      "packages/server/src/index.account.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/remote-relay"]).toEqual([
      "packages/server/src/index.remote-relay.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/auth"]).toEqual([
      "packages/server/src/index.auth.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/storage"]).toEqual([
      "packages/server/src/index.storage.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/mobile-remote"]).toEqual([
      "packages/server/src/index.mobile-remote.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/serve"]).toEqual([
      "packages/server/src/index.serve.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/worker"]).toEqual([
      "packages/server/src/index.worker.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/desktop-web"]).toEqual([
      "packages/server/src/index.desktop-web.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/links"]).toEqual([
      "packages/server/src/index.links.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/panels"]).toEqual([
      "packages/server/src/index.panels.ts",
    ]);
    expect(tsconfig.compilerOptions.paths["@cjhyy/code-shell-server/panels/console"]).toEqual([
      "packages/server/src/index.panel-console.ts",
    ]);
  });

  test("keeps Coding/Web composition out of storage and transport modules", () => {
    const mobileRemotePaths = readdirSync(join(repoRoot, "packages/server/src/mobile-remote"), {
      recursive: true,
      encoding: "utf8",
    })
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))
      .map((path) => `mobile-remote/${path}`);
    const sourcePaths = [
      "index.storage.ts",
      "index.worker.ts",
      "index.mobile-remote.ts",
      "attachment-service.ts",
      "client-message-id.ts",
      "image-byte-probe.ts",
      "sessions-service.ts",
      "worker-bridge-core.ts",
      ...mobileRemotePaths,
    ];
    const compositionImports = sourcePaths.flatMap((path) => {
      const source = readFileSync(join(repoRoot, "packages/server/src", path), "utf8");
      return source.match(/@cjhyy\/code-shell-(?:capability-coding|web)/g) ?? [];
    });
    expect(compositionImports).toEqual([]);

    const serveCli = readFileSync(join(repoRoot, "packages/server/src/serve/cli.ts"), "utf8");
    expect(serveCli).toContain("@cjhyy/code-shell-core/bin/agent-server-stdio");
    expect(serveCli).toContain("#createCodingModule");
    expect(serveCli).toContain("@cjhyy/code-shell-web/package.json");
  });
});
