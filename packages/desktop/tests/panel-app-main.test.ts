// Run through panel-app-protocol.test.ts in a fresh Bun process so Electron
// ESM mocks cannot collide with the rest of the repository's test modules.
// That spawner is the supported entry point and sets
// CODESHELL_PANEL_APP_FIXTURE; run it, or set the variable yourself:
//
//   bun test packages/desktop/src/main/panel-app-protocol.test.ts
//   CODESHELL_PANEL_APP_FIXTURE=1 bun test packages/desktop/tests/panel-app-main.test.ts
//
// Without the flag this file registers no tests. It previously hid in
// `tests/.fixtures/` for the same reason, but a dot-directory is invisible to
// `bun test` AND to CI's explicit path list, so 30 tests covering Cookie
// credentials and workspace writes silently never ran.
import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { admitRunSettings, type SessionSettingChoices } from "@cjhyy/code-shell-host/session-v2";
import { panelExecutionGate } from "@cjhyy/code-shell-server/panels";
import type { AdmitRun } from "../src/main/run-admission-client.js";
import { PANEL_APP_API_VERSION } from "../src/shared/panel-apps.js";
import {
  installPanelAppElectronMock,
  panelAppElectronMock,
  resetPanelAppOwnerWindow,
} from "./panel-app-electron-mock.js";
import { registerAgentTaskScenarios } from "./panel-app-agent-task.scenarios.js";
import { registerAgentToolScopeScenarios } from "./panel-app-agent-tool-scope.scenarios.js";
import { registerLocalPageGuestScenarios } from "./local-page-guest.scenarios.js";
import { registerOpenLocalScenarios } from "./open-local.scenarios.js";
import { registerUnreadableSettingsScenarios } from "./panel-app-unreadable-settings.scenarios.js";

let api: typeof import("../src/main/panel-app-protocol.js");
let PanelAppBridge: typeof import("../src/main/panel-app-bridge.js").PanelAppBridge;

const isolated = process.env.CODESHELL_PANEL_APP_FIXTURE === "1";
// `describe.skip` still registers the suite without running its bodies, so the
// Electron mocks below never load in a shared process.
const describeIsolated = isolated ? describe : describe.skip;

if (isolated) installPanelAppElectronMock();

beforeAll(async () => {
  if (!isolated) return;
  installPanelAppElectronMock();
  api = await import("../src/main/panel-app-protocol.js");
  ({ PanelAppBridge } = await import("../src/main/panel-app-bridge.js"));
});

afterAll(() => {
  if (isolated) mock.restore();
});

describeIsolated("Panel App protocol", () => {
  let root = "";

  afterEach(() => {
    api.revokePanelAppMediaReads();
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
    panelAppElectronMock.protocolHandler = null;
    panelAppElectronMock.permissionRequestHandler = null;
    panelAppElectronMock.permissionCheckHandler = null;
    panelAppElectronMock.privilegedSchemeRegistrations.length = 0;
    panelAppElectronMock.dialogResponse = 1;
    panelAppElectronMock.openedUrls.length = 0;
  });

  async function arrange(hostId: string, permissions: string[] = []) {
    api.setPanelAppCaptureAuthorizer(() => true);
    root = mkdtempSync(join(tmpdir(), "cspanel-protocol-"));
    mkdirSync(join(root, "panels", "dashboard"), { recursive: true });
    writeFileSync(join(root, "panels", "dashboard", "index.html"), "<h1>safe</h1>");
    writeFileSync(join(root, "panels", "dashboard", "app.js"), "console.log('safe')");
    const descriptor = {
      id: `panel-app:${hostId}`,
      appId: hostId,
      title: "Demo",
      version: "1.0.0",
      icon: "panel" as const,
      singleton: true,
      permissions: permissions as any,
      hostId,
      revision: hostId,
    };
    api.replacePanelAppResources([{ descriptor, root, entry: "panels/dashboard/index.html" }]);
    const prepared = await api.preparePanelApp(descriptor.id, "/repo/alpha");
    expect(panelAppElectronMock.protocolHandler).not.toBeNull();
    return prepared;
  }

  test("registers Panel, theme, media, and HTML preview schemes together as secure before app readiness", () => {
    api.registerPanelAppSchemePrivileges();

    expect(panelAppElectronMock.privilegedSchemeRegistrations).toHaveLength(1);
    const schemes = panelAppElectronMock.privilegedSchemeRegistrations[0];
    // Electron accepts a single privileged-scheme registration for the app.
    expect(schemes.map(({ scheme }) => scheme)).toEqual([
      "cshtml",
      "csmedia",
      "cspanel",
      "cstheme",
    ]);
    expect(schemes.every(({ privileges }) => privileges?.standard && privileges.secure)).toBe(true);
    for (const scheme of ["cspanel", "cshtml"])
      expect(schemes.find((value) => value.scheme === scheme)?.privileges).toMatchObject({
        supportFetchAPI: true,
        corsEnabled: true,
      });
    for (const scheme of ["csmedia", "cstheme"])
      expect(schemes.find((value) => value.scheme === scheme)?.privileges.supportFetchAPI).toBe(
        false,
      );
  });

  test("serves declared static assets with strict security headers", async () => {
    const prepared = await arrange("safehost");
    const html = await panelAppElectronMock.protocolHandler!(new Request(prepared.src));
    expect(html.status).toBe(200);
    expect(await html.text()).toContain("safe");
    expect(html.headers.get("content-security-policy")).toContain("connect-src 'self'");
    expect(html.headers.get("content-security-policy")).toContain("frame-src 'self'");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");

    const script = await panelAppElectronMock.protocolHandler!(
      new Request("cspanel://safehost/panels/dashboard/app.js"),
    );
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("text/javascript");
  });

  test("serves package Wasm bytes without granting unsafe-eval or remote fetch", async () => {
    const prepared = await arrange("wasmhost");
    const bytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
    writeFileSync(join(root, "panels", "dashboard", "engine.wasm"), bytes);
    const response = await panelAppElectronMock.protocolHandler!(
      new Request("cspanel://wasmhost/panels/dashboard/engine.wasm"),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/wasm");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    const html = await panelAppElectronMock.protocolHandler!(new Request(prepared.src));
    const csp = html.headers.get("content-security-policy")!;
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toContain("https:");
    expect(csp).not.toContain("worker-src blob:");
    const head = await panelAppElectronMock.protocolHandler!(
      new Request("cspanel://wasmhost/panels/dashboard/engine.wasm", { method: "HEAD" }),
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  test("serves installed MP3 and WAV files with audio MIME types and strict headers", async () => {
    await arrange("staticaudio");
    for (const [extension, mime] of [
      ["mp3", "audio/mpeg"],
      ["wav", "audio/wav"],
    ]) {
      const bytes = readFileSync(
        new URL(`../../core/src/panel-apps/fixtures/static-tone.${extension}`, import.meta.url),
      );
      writeFileSync(join(root, "panels", "dashboard", `tone.${extension}`), bytes);
      const url = `cspanel://staticaudio/panels/dashboard/tone.${extension}`;
      const audio = await panelAppElectronMock.protocolHandler!(new Request(url));
      expect(audio.status).toBe(200);
      expect(audio.headers.get("content-type")).toBe(mime);
      expect(audio.headers.get("x-content-type-options")).toBe("nosniff");
      expect(audio.headers.get("content-security-policy")).toContain("connect-src 'self'");
      expect(Buffer.from(await audio.arrayBuffer())).toEqual(bytes);
      const head = await panelAppElectronMock.protocolHandler!(
        new Request(url, { method: "HEAD" }),
      );
      expect(head.status).toBe(200);
      expect(head.headers.get("content-type")).toBe(mime);
      expect(await head.text()).toBe("");
    }
  });

  test("streams managed media with Range only from its bound app and project", async () => {
    await arrange("managedmedia", ["media", "context.workspace"]);
    const id = `asset-${"a".repeat(64)}`;
    let reads = 0;
    api.setPanelAppMediaReader(async (scope, assetId, request) => {
      reads++;
      expect(scope).toEqual({ appId: "managedmedia", projectPath: "/repo/alpha" });
      expect(assetId).toBe(id);
      expect(request).toMatchObject({ method: "GET", range: "bytes=1-3" });
      expect(request.signal).toBeInstanceOf(AbortSignal);
      return {
        status: 206,
        headers: {
          "Content-Type": "video/mp4",
          "Content-Range": "bytes 1-3/9",
          "Content-Length": "3",
        },
        body: Readable.from([Buffer.from("abc")]),
      };
    });
    const handler = panelAppElectronMock.protocolHandler!;
    const result = await handler(
      new Request(`cspanel://managedmedia/media/${id}`, { headers: { Range: "bytes=1-3" } }),
    );
    expect(result.status).toBe(206);
    expect(result.headers.get("content-range")).toBe("bytes 1-3/9");
    expect(result.headers.get("content-security-policy")).toContain("sandbox");
    expect(result.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await result.text()).toBe("abc");
    expect((await handler(new Request("cspanel://managedmedia/media/private-file"))).status).toBe(
      403,
    );
    expect(reads).toBe(1);
  });

  test("managed media rejects a missing permission and a cross-app partition", async () => {
    await arrange("withoutmedia");
    let reads = 0;
    api.setPanelAppMediaReader(async () => {
      reads++;
      throw new Error("must not be called");
    });
    const firstHandler = panelAppElectronMock.protocolHandler!;
    const id = `asset-${"b".repeat(64)}`;
    expect((await firstHandler(new Request(`cspanel://withoutmedia/media/${id}`))).status).toBe(
      403,
    );
    rmSync(root, { recursive: true, force: true });
    await arrange("othermedia", ["media", "context.workspace"]);
    expect((await firstHandler(new Request(`cspanel://othermedia/media/${id}`))).status).toBe(403);
    expect(reads).toBe(0);
  });

  test("external media uses the same scoped Range route and requires resources permission", async () => {
    await arrange("externalmedia", ["media", "resources"]);
    const id = `external-${"d".repeat(64)}`;
    api.setPanelAppMediaReader(async (scope, resourceId, request) => {
      expect(scope).toEqual({ appId: "externalmedia", projectPath: "/repo/alpha" });
      expect(resourceId).toBe(id);
      expect(request).toMatchObject({ method: "HEAD", range: "bytes=4-7" });
      return {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 4-7/12",
          "content-length": "4",
        },
        body: null,
      };
    });
    const result = await panelAppElectronMock.protocolHandler!(
      new Request(`cspanel://externalmedia/media/${id}`, {
        method: "HEAD",
        headers: { range: "bytes=4-7" },
      }),
    );
    expect(result.status).toBe(206);
    expect(result.headers.get("content-range")).toBe("bytes 4-7/12");
    expect(await result.text()).toBe("");
    rmSync(root, { recursive: true, force: true });
    await arrange("externaldenied", ["media"]);
    expect(
      (
        await panelAppElectronMock.protocolHandler!(
          new Request(`cspanel://externaldenied/media/${id}`),
        )
      ).status,
    ).toBe(403);
  });

  for (const reason of ["request", "app", "uninstall"] as const)
    test(`external media closes active streams on ${reason} revocation`, async () => {
      await arrange(`externalclose${reason}`, ["media", "resources"]);
      const body = new Readable({ read() {} });
      let readSignal: AbortSignal | undefined;
      api.setPanelAppMediaReader(async (_scope, _id, request) => {
        readSignal = request.signal;
        return { status: 200, headers: { "content-type": "video/mp4" }, body };
      });
      const controller = new AbortController();
      const result = await panelAppElectronMock.protocolHandler!(
        new Request(`cspanel://externalclose${reason}/media/external-${"e".repeat(64)}`, {
          signal: controller.signal,
        }),
      );
      expect(result.status).toBe(200);
      if (reason === "request") controller.abort();
      else if (reason === "app") api.revokePanelAppMediaReads(`externalclose${reason}`);
      else api.replacePanelAppResources([]);
      expect(readSignal?.aborted).toBe(true);
      expect(body.destroyed).toBe(true);
    });

  test("revoking media during a pending open prevents late publication and closes its body", async () => {
    await arrange("externalpending", ["media", "resources"]);
    let resolveRead!: (value: any) => void;
    let signal: AbortSignal | undefined;
    api.setPanelAppMediaReader(async (_scope, _id, request) => {
      signal = request.signal;
      return new Promise((resolve) => {
        resolveRead = resolve;
      });
    });
    const pending = panelAppElectronMock.protocolHandler!(
      new Request(`cspanel://externalpending/media/external-${"f".repeat(64)}`),
    );
    api.replacePanelAppResources([]);
    const body = new Readable({ read() {} });
    resolveRead({ status: 200, headers: { "content-type": "video/mp4" }, body });
    expect((await pending).status).toBe(404);
    expect(signal?.aborted).toBe(true);
    expect(body.destroyed).toBe(true);
  });

  test("managed media refuses active or non-media MIME types and closes rejected streams", async () => {
    await arrange("mediatypes", ["media", "context.workspace"]);
    for (const mime of [
      "text/html",
      "image/svg+xml",
      "application/json",
      "application/octet-stream",
    ]) {
      const body = Readable.from([Buffer.from("not safe media")]);
      api.setPanelAppMediaReader(async () => ({
        status: 200,
        headers: { "content-type": mime },
        body,
      }));
      const result = await panelAppElectronMock.protocolHandler!(
        new Request(`cspanel://mediatypes/media/asset-${"a".repeat(64)}`),
      );
      expect(result.status).toBe(415);
      expect(body.destroyed).toBe(true);
    }
  });

  test("rejects traversal, query strings, dotfiles, and assets outside the panel tree", async () => {
    await arrange("rejecthost");
    const urls = [
      "cspanel://rejecthost/panels/dashboard/%2e%2e/secret.json",
      "cspanel://rejecthost/panels/dashboard/app.js?token=x",
      "cspanel://rejecthost/panels/dashboard/.secret.json",
      "cspanel://rejecthost/other/app.js",
    ];
    for (const url of urls) {
      const result = await panelAppElectronMock.protocolHandler!(new Request(url));
      expect(result.status).toBeGreaterThanOrEqual(400);
    }
  });

  test("permits local blob media previews while keeping execution and network isolated", async () => {
    const prepared = await arrange("localmediahost");
    const html = await panelAppElectronMock.protocolHandler!(new Request(prepared.src));
    const directives = new Map(
      html.headers
        .get("content-security-policy")!
        .split(";")
        .map((directive) => {
          const [name, ...sources] = directive.trim().split(/\s+/);
          return [name, sources] as const;
        }),
    );

    expect(directives.get("media-src")).toEqual(["'self'", "blob:"]);
    expect(directives.get("img-src")).toEqual(["'self'", "data:", "blob:"]);
    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("script-src")).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(directives.get("connect-src")).toEqual(["'self'"]);
    expect(directives.get("frame-src")).toEqual(["'self'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
  });

  test("rejects a symlink escape even when the extension is allowed", async () => {
    await arrange("symlinkhost");
    const outside = join(root, "..", `outside-${process.pid}.json`);
    writeFileSync(outside, '{"secret":true}');
    symlinkSync(outside, join(root, "panels", "dashboard", "escape.json"));
    try {
      const result = await panelAppElectronMock.protocolHandler!(
        new Request("cspanel://symlinkhost/panels/dashboard/escape.json"),
      );
      expect(result.status).toBe(403);
    } finally {
      rmSync(outside, { force: true });
    }
  });

  test("uses separate WebView partitions for separate projects", async () => {
    const first = await arrange("scopedhost");
    const second = await api.preparePanelApp("panel-app:scopedhost", "/repo/beta");
    expect(first.partition).not.toBe(second.partition);
    expect(api.preparedPanelAppPartitionProjectPath("scopedhost", first.partition)).toBe(
      "/repo/alpha",
    );
    expect(api.preparedPanelAppPartitionProjectPath("scopedhost", second.partition)).toBe(
      "/repo/beta",
    );
  });

  test("capture permission is scoped, revocable and requires explicit screen selection", async () => {
    const prepared = await arrange("recordinghost", ["context.workspace", "media.capture"]);
    const webContents = { getURL: () => prepared.src };
    const check = (mediaType: string, isMainFrame = true) =>
      panelAppElectronMock.permissionCheckHandler!(webContents, "media", prepared.src, {
        requestingUrl: prepared.src,
        isMainFrame,
        mediaType,
      });
    const displayPermission = async (isMainFrame: boolean) => {
      const details = { requestingUrl: prepared.src, isMainFrame };
      const checked = panelAppElectronMock.permissionCheckHandler!(
        webContents,
        "display-capture",
        prepared.src,
        details,
      );
      const requested = await new Promise<boolean>((resolve) =>
        panelAppElectronMock.permissionRequestHandler!(
          webContents,
          "display-capture",
          resolve,
          details,
        ),
      );
      return [checked, requested];
    };
    expect(await displayPermission(true)).toEqual([true, true]);
    expect(await displayPermission(false)).toEqual([false, false]);
    expect(check("video")).toBe(true);
    expect(check("audio")).toBe(true);
    expect(check("video", false)).toBe(false);
    api.setPanelAppCaptureAuthorizer(() => false);
    expect(check("video")).toBe(false);
    expect(await displayPermission(true)).toEqual([false, false]);
    api.setPanelAppCaptureAuthorizer(undefined);
    expect(check("audio")).toBe(false);
    api.setPanelAppCaptureAuthorizer(() => true);
    const capture = (request: Record<string, unknown>) =>
      new Promise<any>((resolve) =>
        panelAppElectronMock.displayMediaRequestHandler!(request, resolve),
      );
    const request = {
      frame: { url: prepared.src, parent: null },
      videoRequested: true,
      audioRequested: false,
      userGesture: true,
    };
    panelAppElectronMock.displaySources = [
      { id: "screen:1", name: "First screen" },
      { id: "screen:2", name: "Second screen" },
    ];
    expect(await capture({ ...request, userGesture: false })).toEqual({});
    panelAppElectronMock.dialogResponse = 0;
    expect(await capture(request)).toEqual({});
    panelAppElectronMock.dialogResponse = 2;
    expect((await capture(request)).video.id).toBe("screen:2");
    panelAppElectronMock.dialogResponse = 1;
    api.setPanelAppCaptureAuthorizer(() => false);
    expect(await capture(request)).toEqual({});
  });

  test("grants microphone-only media access only to a reviewed audio Panel App", async () => {
    const prepared = await arrange("audiohost", ["context.workspace", "audio.transcribe"]);
    const webContents = { getURL: () => prepared.src };
    const request = (permission: string, details: Record<string, unknown>) =>
      new Promise<boolean>((resolvePermission) => {
        panelAppElectronMock.permissionRequestHandler!(
          webContents,
          permission,
          resolvePermission,
          details,
        );
      });

    expect(
      await request("media", {
        requestingUrl: prepared.src,
        isMainFrame: true,
        mediaTypes: ["audio"],
      }),
    ).toBe(true);
    expect(
      await request("media", {
        requestingUrl: prepared.src,
        isMainFrame: true,
        mediaTypes: ["video"],
      }),
    ).toBe(false);
    expect(
      await request("media", {
        requestingUrl: prepared.src,
        isMainFrame: false,
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
    expect(
      panelAppElectronMock.permissionCheckHandler!(webContents, "media", prepared.src, {
        requestingUrl: prepared.src,
        isMainFrame: true,
        mediaType: "audio",
      }),
    ).toBe(true);
    expect(
      panelAppElectronMock.permissionCheckHandler!(webContents, "media", prepared.src, {
        requestingUrl: prepared.src,
        isMainFrame: true,
        mediaType: "video",
      }),
    ).toBe(false);

    expect(
      await request("display-capture", {
        requestingUrl: prepared.src,
        isMainFrame: true,
      }),
    ).toBe(false);
    const denied = await arrange("noaudiohost");
    expect(
      await request("media", {
        requestingUrl: denied.src,
        isMainFrame: true,
        mediaTypes: ["audio"],
      }),
    ).toBe(false);
  });
});

function fakeGuest(
  id: number,
  onSend?: (channel: string, payload: Record<string, unknown>) => void,
) {
  const once = new Map<string, () => void>();
  const sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  return {
    id,
    isDestroyed: () => false,
    once: (event: string, listener: () => void) => once.set(event, listener),
    on: () => undefined,
    setWindowOpenHandler: () => undefined,
    send: (channel: string, payload: Record<string, unknown>) => {
      sent.push({ channel, payload });
      onSend?.(channel, payload);
    },
    stop: () => undefined,
    destroyForTest: () => once.get("destroyed")?.(),
    sent,
  };
}

// This protocol fixture stubs transport, while the separate Main durability
// suite exercises the real captured producer. Keep its observation callback
// bound to the submission Session before the asynchronous worker returns.
function captureMockOutputSource(
  this: { ingestExternalEvent(sessionId: string, event: unknown): unknown },
  sessionId: string,
) {
  return { publish: this.ingestExternalEvent.bind(this, sessionId) };
}

function bridgeResource(
  permissions: string[] = [],
  agentTools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    readOnly: boolean;
  }> = [],
) {
  return {
    descriptor: {
      id: "panel-app:demo",
      appId: "demo",
      title: "Dashboard",
      version: "1.0.0",
      icon: "panel" as const,
      singleton: true,
      permissions: permissions as any,
      ...(agentTools.length > 0 ? { agent: { tools: agentTools, skills: [] } } : {}),
      hostId: "host",
      revision: "revision-1",
    },
    root: "/plugin",
    entry: "panels/index.html",
  };
}

/** Capture the handler and model preload's typed-error unwrapping. */
function panelGuestHandler() {
  const handler = panelAppElectronMock.ipcHandlers.get("panel-app:call")!;
  return async (event: any, method: string, params?: unknown): Promise<any> => {
    const result = await handler(event, method, params);
    if (result?.__codeshellPanelError) {
      const { code, message, retryAfterMs } = result.__codeshellPanelError;
      throw Object.assign(new Error(message), {
        code,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      });
    }
    return result;
  };
}

async function bindBridgeGuest(guestId: number, overrides: Record<string, unknown> = {}) {
  return panelAppElectronMock.ipcHandlers.get("panel-apps:bind")!(
    { sender: panelAppElectronMock.trustedSender },
    {
      guestId,
      appDescriptorId: "panel-app:demo",
      tabId: `tab-${guestId}`,
      bucket: "repo::session-1",
      sessionId: "session-1",
      projectPath: "/repo",
      cwd: "/repo",
      visible: true,
      busy: false,
      theme: "dark",
      locale: "zh-CN",
      ...overrides,
    },
  );
}

async function resolveTestExternalRuntimeAuthority(sessionId: string, workspaceHint: string) {
  expect(sessionId).toBe("session-1");
  expect(workspaceHint).toBe("/repo");
  return { cwd: "/repo", mainRoot: "/repo", assertStartAuthority() {} };
}

/** The Host's decision for a Session it keeps these settings for; without any, for a new Session. */
function admitRunWith(settings?: SessionSettingChoices, assertCurrent = async () => {}): AdmitRun {
  return async ({ sessionId, version, requested, created }) => {
    expect([sessionId, created]).toEqual(["session-1", { mainRoot: "/repo" }]);
    const decided = admitRunSettings({
      session: settings
        ? { state: "registered", settings, directoryVersion: 1 }
        : { state: "created" },
      version,
      requested,
      defaults: { user: {} },
    });
    if (decided.kind !== "admitted") throw new Error(decided.kind);
    return { admission: decided.admission, assertCurrent };
  };
}

describeIsolated("Local HTML page guests", registerLocalPageGuestScenarios);

describeIsolated("Opening local files with the default app", registerOpenLocalScenarios);

describeIsolated("PanelAppBridge", () => {
  afterEach(() => {
    // A settled confirmation removes its window listener; none may outlive a test.
    expect(resetPanelAppOwnerWindow()).toBe(0);
    panelAppElectronMock.ipcHandlers.clear();
    panelAppElectronMock.ipcListeners.clear();
    panelAppElectronMock.openDialogResult = { canceled: true, filePaths: [] };
    panelAppElectronMock.openedPaths.length = 0;
    panelAppElectronMock.revealedPaths.length = 0;
    panelAppElectronMock.messageBoxes.length = 0;
    panelAppElectronMock.whileMessageBoxOpen = undefined;
  });

  registerAgentToolScopeScenarios({
    PanelAppBridge: () => PanelAppBridge,
    fakeGuest: fakeGuest as never,
    bindBridgeGuest,
  });
  registerUnreadableSettingsScenarios({
    PanelAppBridge: () => PanelAppBridge,
    fakeGuest,
    bindBridgeGuest,
    panelGuestHandler,
  });
  registerAgentTaskScenarios({
    PanelAppBridge: () => PanelAppBridge,
    fakeGuest: fakeGuest as never,
    bridgeResource,
    bindBridgeGuest,
    panelGuestHandler,
  });

  test("native reference selection returns opaque persistent resources and previews selected original ranges", async () => {
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "panel-reference-pick-")));
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    const { dialog } = await import("electron");
    const selectedPaths = [join(directory, "original.mp4"), join(directory, "voice.wav")];
    selectedPaths.forEach((path) => writeFileSync(path, "0123456789"));
    const picker = spyOn(dialog, "showOpenDialog").mockResolvedValue({
      canceled: false,
      filePaths: selectedPaths,
    });
    try {
      panelAppElectronMock.userDataPath = join(directory, "host-data");
      bridge.registerIpc();
      const guest = fakeGuest(111);
      const resource = bridgeResource(["resources", "media"]);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        resource as any,
        directory,
      );
      await bindBridgeGuest(111, { projectPath: directory, cwd: directory });
      const call = (method: string, params: unknown = {}) =>
        panelGuestHandler()({ sender: guest }, method, params);
      const { references } = await call("resources.references.pick", {
        multiple: true,
        filters: [{ name: "Media", extensions: ["mp4", "wav"] }],
      });
      expect(references).toHaveLength(2);
      expect(references[0]).toMatchObject({
        name: "original.mp4",
        mimeType: "video/mp4",
        bytes: 10,
        state: "available",
      });
      expect(references[0].id).toMatch(/^external-[a-f0-9]{64}$/);
      expect(references[1].mimeType).toBe("audio/wav");
      expect(JSON.stringify(references)).not.toContain(directory);
      const deniedGuest = fakeGuest(113);
      bridge.registerGuest(
        deniedGuest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource([]) as any,
        directory,
      );
      await bindBridgeGuest(113, { projectPath: directory, cwd: directory });
      await expect(
        panelGuestHandler()({ sender: deniedGuest }, "resources.references.pick", {}),
      ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(picker).toHaveBeenCalledTimes(1);
      expect(
        await (bridge as any)
          .getResourceService()
          .library.list({ appId: "demo", projectPath: directory }),
      ).toEqual([]);
      expect(picker.mock.calls[0][1]).toMatchObject({
        properties: ["openFile", "multiSelections"],
      });
      api.replacePanelAppResources([resource as any]);
      const prepared = await api.preparePanelApp(resource.descriptor.id, directory);
      expect(api.validatePanelAppEntryUrl(prepared.src)?.descriptor.permissions).toEqual([
        "resources",
        "media",
      ]);
      expect(api.preparedPanelAppPartitionProjectPath("host", prepared.partition)).toBe(directory);
      const preview = await panelAppElectronMock.protocolHandler!(
        new Request(`cspanel://host/media/${references[0].id}`, {
          headers: { range: "bytes=3-6" },
        }),
      );
      expect(preview.status).toBe(206);
      expect(preview.headers.get("content-range")).toBe("bytes 3-6/10");
      expect(await preview.text()).toBe("3456");
      picker.mockResolvedValue({ canceled: false, filePaths: [selectedPaths[1]] });
      const wrongFile = await call("resources.references.pick", { id: references[0].id }).then(
        () => null,
        (error) => error,
      );
      expect(wrongFile).toMatchObject({ code: "OPERATION_FAILED" });
      expect(wrongFile.message).not.toContain(directory);
      const moved = join(directory, "moved.mp4");
      renameSync(selectedPaths[0], moved);
      expect(
        (await call("resources.references.get", { id: references[0].id })).reference.state,
      ).toBe("missing");
      picker.mockResolvedValue({ canceled: false, filePaths: [moved] });
      expect(
        (await call("resources.references.pick", { id: references[0].id, multiple: true }))
          .references[0].id,
      ).toBe(references[0].id);
      expect(picker.mock.calls.at(-1)?.[1]).toMatchObject({ properties: ["openFile"] });
      // Restoring the service reads only its metadata and reopens the original.
      await bridge.shutdownMedia();
      const { PanelResourceService } = await import("@cjhyy/code-shell-server/panels");
      const restored = new PanelResourceService({
        rootDirectory: join(panelAppElectronMock.userDataPath, "panel-app-media"),
        isScopeAuthorized: () => true,
      });
      try {
        const read = await restored.openRead(
          { appId: "demo", projectPath: directory },
          references[0].id,
          { range: "bytes=-2" },
        );
        expect(read.status).toBe(206);
        let content = "";
        for await (const chunk of read.body!) content += chunk.toString();
        expect(content).toBe("89");
      } finally {
        await restored.shutdown();
      }
      expect(readFileSync(moved, "utf8")).toBe("0123456789");
    } finally {
      picker.mockRestore();
      await bridge.shutdownMedia();
      panelAppElectronMock.userDataPath = previousUserDataPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const reason of ["guest", "trust", "shutdown", "deadline"] as const)
    test(`reference picker rejects a late native selection after ${reason} revocation`, async () => {
      const previousUserDataPath = panelAppElectronMock.userDataPath;
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "panel-reference-revoke-")));
      let trusted = true;
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => trusted,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        ...(reason === "deadline" ? { limits: { resourceTransferTimeoutMs: 200 } } : {}),
      });
      const { dialog } = await import("electron");
      let finishSelection!: (value: { canceled: boolean; filePaths: string[] }) => void;
      const picker = spyOn(dialog, "showOpenDialog").mockImplementation(
        () =>
          new Promise((resolve) => {
            finishSelection = resolve;
          }),
      );
      try {
        panelAppElectronMock.userDataPath = join(directory, "host-data");
        bridge.registerIpc();
        const guest = fakeGuest(112);
        bridge.registerGuest(
          guest as any,
          panelAppElectronMock.ownerWindow as any,
          bridgeResource(["context.workspace", "resources"]) as any,
          directory,
        );
        await bindBridgeGuest(112, { projectPath: directory, cwd: directory });
        const call = (params: unknown) =>
          panelGuestHandler()({ sender: guest }, "resources.references.pick", params);
        await expect(call({ paths: [join(directory, "must-not-open")] })).rejects.toMatchObject({
          code: "INVALID_ARGUMENT",
        });
        await expect(
          call({ filters: [{ name: "bad", extensions: ["../mp4"] }] }),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        expect(picker).not.toHaveBeenCalled();
        const service = (bridge as any).getResourceService();
        const create = spyOn(service.references, "createFromSelectedPath");
        const pending = call({ multiple: true }).then(
          () => null,
          (error) => error,
        );
        const until = Date.now() + 2000;
        while (!finishSelection && Date.now() < until)
          await new Promise((resolve) => setTimeout(resolve, 5));
        expect(finishSelection).toBeFunction();
        if (reason === "guest") bridge.revokeGuest(guest.id);
        else if (reason === "trust") trusted = false;
        else if (reason === "shutdown") await bridge.shutdownMedia();
        else expect(await pending).toMatchObject({ code: "TIMEOUT" });
        finishSelection({ canceled: false, filePaths: [join(directory, "must-not-open.mp4")] });
        expect(await pending).toMatchObject({
          code: reason === "deadline" ? "TIMEOUT" : "REVOKED",
        });
        expect(create).not.toHaveBeenCalled();
        create.mockRestore();
      } finally {
        picker.mockRestore();
        await bridge.shutdownMedia();
        panelAppElectronMock.userDataPath = previousUserDataPath;
        rmSync(directory, { recursive: true, force: true });
      }
    });

  test("whole-file resource transfers outlive ordinary RPCs and return their committed receipts", async () => {
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "panel-resource-deadline-")));
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      // Setup calls share this budget; a cold resource store on a busy runner
      // took over 250 ms, so keep headroom while transfers still exceed it.
      limits: { callTimeoutMs: 1_000 },
    });
    try {
      panelAppElectronMock.userDataPath = directory;
      bridge.registerIpc();
      const guest = fakeGuest(103);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "resources", "process"]) as any,
        directory,
      );
      await bindBridgeGuest(103, { projectPath: directory, cwd: directory });
      const call = (method: string, params: unknown = {}) =>
        panelGuestHandler()({ sender: guest }, method, params);
      const tool = await call("filesystem.getKnownDirectory", { name: "app-data" });
      const source = Buffer.from("a small fixture standing in for a slow whole-file transfer");
      const upload = await call("resources.upload.begin", {
        name: "source.txt",
        expectedBytes: source.length,
      });
      await call("resources.upload.write", {
        sessionId: upload.sessionId,
        sequence: 0,
        offset: 0,
        dataBase64: source.toString("base64"),
      });
      const service = (bridge as any).getResourceService();
      const dispatch = service.dispatch.bind(service);
      service.dispatch = async (...args: any[]) => {
        // Delay only the transfer, after it has crossed the real IPC wrapper.
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        return dispatch(...args);
      };
      const { asset } = await call("resources.upload.finish", { sessionId: upload.sessionId });
      const materialized = await call("resources.materialize", {
        assetId: asset.id,
        directoryHandle: tool.handle,
        path: "source.txt",
      });
      expect(materialized).toMatchObject({ assetId: asset.id, bytes: source.length });
      const captured = await call("resources.capture", {
        directoryHandle: tool.handle,
        path: "source.txt",
        expectedBytes: source.length,
      });
      expect(captured.asset).toEqual(asset);
      service.dispatch = dispatch;
      expect(await call("resources.get", { id: captured.asset.id })).toEqual({ asset });
      expect((bridge as any).resourceTransfers.size).toBe(0);
    } finally {
      await bridge.shutdownMedia();
      panelAppElectronMock.userDataPath = previousUserDataPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const stop of ["deadline", "guest", "shutdown"] as const)
    test(`a resource capture interrupted by ${stop} stops copying and cleans its partial file`, async () => {
      const previousUserDataPath = panelAppElectronMock.userDataPath;
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "panel-resource-abort-")));
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => true,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        ...(stop === "deadline" ? { limits: { resourceTransferTimeoutMs: 1_000 } } : {}),
      });
      let release!: () => void;
      try {
        panelAppElectronMock.userDataPath = directory;
        bridge.registerIpc();
        const guest = fakeGuest(104);
        bridge.registerGuest(
          guest as any,
          panelAppElectronMock.ownerWindow as any,
          bridgeResource(["context.workspace", "resources", "process"]) as any,
          directory,
        );
        await bindBridgeGuest(104, { projectPath: directory, cwd: directory });
        const call = (method: string, params: unknown = {}) =>
          panelGuestHandler()({ sender: guest }, method, params);
        const tool = await call("filesystem.getKnownDirectory", { name: "app-data" });
        const source = Buffer.alloc(3 * 1024 * 1024, 42);
        const file = join(tool.path, "source.bin");
        writeFileSync(file, source);
        const service = (bridge as any).getResourceService();
        const importFile = service.library.importFile.bind(service.library);
        let reached!: () => void;
        const copying = new Promise<void>((resolve) => {
          reached = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let copied = 0;
        service.library.importFile = (scope: unknown, path: string, options: any) =>
          importFile(scope, path, {
            ...options,
            onProgress(bytes: number) {
              copied = bytes;
            },
            async assertAuthorized() {
              if (copied) {
                reached();
                // Hold shutdown's cleanup open while a guest tries its next file.
                if (stop !== "shutdown") {
                  options.signal.addEventListener("abort", release, { once: true });
                  if (options.signal.aborted) release();
                }
                await gate;
              }
              await options.assertAuthorized();
            },
          });
        const result = call("resources.capture", {
          directoryHandle: tool.handle,
          path: "source.bin",
          expectedBytes: source.length,
        }).then(
          (value) => ({ value, error: undefined }),
          (error) => ({ value: undefined, error }),
        );
        await copying;
        const transfers = [...(bridge as any).resourceTransfers.values()] as Array<{
          settled: Promise<void>;
        }>;
        expect(transfers).toHaveLength(1);
        if (stop === "guest") bridge.revokeGuest(104);
        if (stop === "shutdown") {
          const closing = bridge.shutdownMedia();
          const dispatch = spyOn(service, "dispatch");
          try {
            for (const method of [
              "resources.capture",
              "resources.materialize",
              "resources.upload.finish",
            ])
              await expect(call(method, {})).rejects.toMatchObject({
                code: "REVOKED",
                message: "Resource transfers are shutting down",
              });
            expect(dispatch).not.toHaveBeenCalled();
            expect((bridge as any).resourceTransfers.size).toBe(1);
          } finally {
            dispatch.mockRestore();
            release();
            await closing;
          }
          await expect(call("resources.capture", {})).rejects.toMatchObject({ code: "REVOKED" });
        }
        const outcome = await result;
        expect(outcome.value).toBeUndefined();
        expect(outcome.error).toBeDefined();
        if (stop === "deadline") expect(outcome.error.code).toBe("TIMEOUT");
        await Promise.all(transfers.map((transfer) => transfer.settled));
        expect(copied).toBeGreaterThan(0);
        expect(copied).toBeLessThan(source.length);
        expect(readFileSync(file)).toEqual(source);
        expect((bridge as any).resourceTransfers.size).toBe(0);
        const paths = readdirSync(join(directory, "panel-app-media"), { recursive: true });
        expect(paths.some((path) => String(path).endsWith(".partial"))).toBe(false);
        expect(paths.some((path) => String(path).endsWith("asset.json"))).toBe(false);
      } finally {
        release?.();
        await bridge.shutdownMedia();
        panelAppElectronMock.userDataPath = previousUserDataPath;
        rmSync(directory, { recursive: true, force: true });
      }
    });

  test("generic resources cross the bridge with bounded bytes, scoped tool hand-off and capability-gated tasks", async () => {
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "panel-resource-bridge-")));
    const worktree = join(directory, "worktree");
    mkdirSync(worktree);
    mkdirSync(join(directory, ".git"));
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(directory, ".git", "worktrees", "test")}\n`,
    );
    let bound = true;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: (cwd) => cwd === directory || cwd === worktree,
      isPanelAppBound: (projectPath) => bound && projectPath === directory,
      getAgentBridge: () => null,
    });
    try {
      panelAppElectronMock.userDataPath = directory;
      bridge.registerIpc();
      const guest = fakeGuest(94);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "resources", "process"]) as any,
        directory,
      );
      await bindBridgeGuest(94, { projectPath: directory, cwd: worktree });
      const call = (method: string, params: unknown = {}) =>
        panelGuestHandler()({ sender: guest }, method, params);
      const context = await call("context.get");
      expect(context.availableMethods).toContain("resources.materialize");
      expect(context.availableMethods).toContain("tasks.start");
      expect(context.availableMethods).not.toContain("media.tts");
      expect(context.capabilities.resources.maxChunkBytes).toBe(32768);
      const bytes = Buffer.from("%PDF opaque plugin document");
      const session = await call("resources.upload.begin", {
        name: "document.pdf",
        expectedBytes: bytes.length,
      });
      await call("resources.upload.write", {
        sessionId: session.sessionId,
        sequence: 0,
        offset: 0,
        dataBase64: bytes.toString("base64"),
      });
      const { asset } = await call("resources.upload.finish", { sessionId: session.sessionId });
      const read = await call("resources.read", { assetId: asset.id, offset: 0, length: 32768 });
      expect(Buffer.from(read.dataBase64, "base64")).toEqual(bytes);
      expect(JSON.stringify(read)).not.toContain(directory);
      const tool = await call("filesystem.getKnownDirectory", { name: "app-data" });
      await call("resources.materialize", {
        assetId: asset.id,
        directoryHandle: tool.handle,
        path: "inputs/source.pdf",
      });
      expect(readFileSync(join(tool.path, "inputs/source.pdf"))).toEqual(bytes);
      writeFileSync(join(tool.path, "result.csv"), "name,value\nplugin,1\n");
      const captured = await call("resources.capture", {
        directoryHandle: tool.handle,
        path: "result.csv",
      });
      expect(captured.asset.mimeType).toBe("text/csv");
      expect(JSON.stringify(captured)).not.toContain(directory);
      const restricted = fakeGuest(95);
      bridge.registerGuest(
        restricted as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "resources"]) as any,
        directory,
      );
      await bindBridgeGuest(95, { projectPath: directory, cwd: directory });
      const restrictedCall = (method: string, params: unknown = {}) =>
        panelGuestHandler()({ sender: restricted }, method, params);
      const restrictedContext = await restrictedCall("context.get");
      expect(restrictedContext.availableMethods).not.toContain("tasks.start");
      expect(restrictedContext.capabilities.resources).toMatchObject({
        materialize: false,
        capture: false,
      });
      // A panel reopened in the main checkout retains the worktree's project library.
      const projectRead = await restrictedCall("resources.read", {
        assetId: asset.id,
        offset: 0,
        length: 32768,
      });
      expect(Buffer.from(projectRead.dataBase64, "base64")).toEqual(bytes);
      const denied = await panelAppElectronMock.ipcHandlers.get("panel-app:call")!(
        { sender: restricted },
        "tasks.start",
        { entry: "tool", input: {} },
      );
      expect(denied).toMatchObject({ __codeshellPanelError: { code: "PERMISSION_DENIED" } });

      await expect(restrictedCall("tasks.start", { entry: "tool", input: {} })).rejects.toThrow(
        "permission denied: process",
      );
      await expect(
        restrictedCall("resources.capture", { directoryHandle: tool.handle, path: "result.csv" }),
      ).rejects.toThrow("permission denied: process");
      bound = false;
      await expect(
        call("resources.read", { assetId: asset.id, offset: 0, length: 1 }),
      ).rejects.toThrow("no longer bound");
    } finally {
      await bridge.shutdownMedia();
      panelAppElectronMock.userDataPath = previousUserDataPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("background task routing uses the stable project and isolates revision events", async () => {
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    const project = realpathSync(mkdtempSync(join(tmpdir(), "panel-task-scope-")));
    const worktree = join(project, "worktree");
    const otherProject = join(project, "unrelated");
    mkdirSync(worktree);
    mkdirSync(otherProject);
    mkdirSync(join(otherProject, ".git"));
    mkdirSync(join(project, ".git"));
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(project, ".git", "worktrees", "test")}\n`,
    );
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    try {
      panelAppElectronMock.userDataPath = project;
      bridge.registerIpc();
      const connect = async (
        id: number,
        revision: string,
        projectPath: string,
        cwd: string,
        permissions = ["context.workspace", "process", "resources"],
      ) => {
        const guest = fakeGuest(id);
        const resource = bridgeResource(permissions);
        resource.descriptor.revision = revision;
        bridge.registerGuest(
          guest as any,
          panelAppElectronMock.ownerWindow as any,
          resource as any,
          projectPath,
        );
        await bindBridgeGuest(id, { projectPath, cwd });
        return guest;
      };
      const current = await connect(96, "revision-2", project, worktree);
      const reopened = await connect(97, "revision-2", project, project);
      const oldRevision = await connect(98, "revision-1", project, project);
      const other = await connect(99, "revision-2", otherProject, otherProject);
      const noProcess = await connect(100, "revision-2", project, project, [
        "context.workspace",
        "resources",
      ]);
      const service = (bridge as any).getToolJobService();
      const list = spyOn(service, "list").mockResolvedValue([]);
      try {
        await panelGuestHandler()({ sender: current }, "tasks.list", {});
        expect(list).toHaveBeenCalledWith({
          appId: "demo",
          projectPath: project,
          revision: "revision-2",
        });
        await expect(
          panelGuestHandler()({ sender: current }, "tasks.list", { limit: 51 }),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      } finally {
        list.mockRestore();
      }
      // Inject the queue's public notification, exercising the real bridge recipient filter.
      // Queue execution and persistence are independently covered by tool-jobs.test.ts.
      service.options.onEvent({
        id: "task-scoped",
        scope: { appId: "demo", projectPath: project, revision: "revision-2" },
        status: "running",
        progress: { fraction: 0.5 },
        input: { hidden: "private input" },
        result: { hidden: "private result" },
      });
      const changes = (guest: ReturnType<typeof fakeGuest>) =>
        guest.sent.filter((item) => item.payload.event === "tasks.changed");
      for (const guest of [current, reopened]) {
        expect(changes(guest)).toHaveLength(1);
        expect(changes(guest)[0]!.payload.payload).toMatchObject({
          id: "task-scoped",
          status: "running",
        });
        expect(changes(guest)[0]!.payload.payload).not.toHaveProperty("input");
        expect(changes(guest)[0]!.payload.payload).not.toHaveProperty("result");
      }
      for (const guest of [oldRevision, other, noProcess]) expect(changes(guest)).toHaveLength(0);
    } finally {
      await bridge.shutdownMedia();
      panelAppElectronMock.userDataPath = previousUserDataPath;
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("a prepared project panel can use resources and tasks before a new chat has a cwd", async () => {
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    const project = realpathSync(mkdtempSync(join(tmpdir(), "panel-new-chat-scope-")));
    let bound = true;
    let trusted = true;
    const bridge = new PanelAppBridge({
      isTrustedHost: (sender) => sender === panelAppElectronMock.trustedSender,
      isWorkspaceTrusted: (cwd) => trusted && cwd === project,
      isPanelAppBound: (path, appId) => bound && path === project && appId === "demo",
      getAgentBridge: () => null,
    });
    try {
      panelAppElectronMock.userDataPath = project;
      bridge.registerIpc();
      const resource = bridgeResource(["context.workspace", "resources", "process"]);
      resource.root = project;
      mkdirSync(join(project, "panels"));
      writeFileSync(join(project, resource.entry), "<h1>Project panel</h1>");
      api.replacePanelAppResources([resource as any]);
      const prepared = await panelAppElectronMock.ipcHandlers.get("panel-apps:prepare")!(
        { sender: panelAppElectronMock.trustedSender },
        resource.descriptor.id,
        project,
      );
      expect(prepared.id).toBe(resource.descriptor.id);
      const guest = fakeGuest(101);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        resource as any,
        project,
      );
      const call = (method: string, params: unknown = {}) =>
        panelGuestHandler()({ sender: guest }, method, params);
      const getContext = () =>
        panelAppElectronMock.ipcHandlers.get("panel-app:get-context")!({ sender: guest });

      // New UI sessions can exist before Main has any corresponding session root.
      await bindBridgeGuest(101, { projectPath: project, cwd: null, sessionId: "new-chat" });
      expect(await getContext()).toMatchObject({ cwd: project, trusted: true });
      expect((await getContext()).availableMethods).toContain("tasks.start");
      const bytes = Buffer.from("Saved before the first chat message");
      const upload = await call("resources.upload.begin", {
        name: "draft.txt",
        expectedBytes: bytes.length,
      });
      await call("resources.upload.write", {
        sessionId: upload.sessionId,
        sequence: 0,
        offset: 0,
        dataBase64: bytes.toString("base64"),
      });
      const { asset } = await call("resources.upload.finish", { sessionId: upload.sessionId });
      const read = await call("resources.read", { assetId: asset.id, offset: 0, length: 32768 });
      expect(Buffer.from(read.dataBase64, "base64")).toEqual(bytes);
      const service = (bridge as any).getToolJobService();
      const list = spyOn(service, "list").mockResolvedValue([]);
      try {
        await expect(call("tasks.list")).resolves.toEqual([]);
        expect(list).toHaveBeenCalledWith({
          appId: "demo",
          projectPath: project,
          revision: resource.descriptor.revision,
        });
        await expect(
          bindBridgeGuest(101, { projectPath: project, cwd: join(project, "other") }),
        ).rejects.toThrow("does not belong to its bound project");
        await expect(
          bindBridgeGuest(101, { projectPath: join(project, "other"), cwd: null }),
        ).rejects.toThrow("does not match its prepared scope");
        expect(await getContext()).toMatchObject({ cwd: project });
        await bindBridgeGuest(101, { projectPath: project, cwd: undefined, sessionId: null });
        expect(await getContext()).toMatchObject({ cwd: project, trusted: true });

        trusted = false;
        await bindBridgeGuest(101, { projectPath: project, cwd: null });
        expect(await getContext()).toMatchObject({ cwd: project, trusted: false });
        await expect(call("resources.read", { assetId: asset.id })).rejects.toThrow(
          "trusted workspace",
        );
        await expect(call("tasks.list")).rejects.toThrow("trusted workspace");
        expect(list).toHaveBeenCalledTimes(1);
        trusted = true;
        bound = false;
        expect(() => getContext()).toThrow("no longer bound");
        await expect(call("resources.read", { assetId: asset.id })).rejects.toThrow(
          "no longer bound",
        );
        await expect(call("tasks.list")).rejects.toThrow("no longer bound");
        expect(list).toHaveBeenCalledTimes(1);
      } finally {
        list.mockRestore();
      }

      bound = true;
      const restricted = fakeGuest(102);
      bridge.registerGuest(
        restricted as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource() as any,
        project,
      );
      await bindBridgeGuest(102, { projectPath: project, cwd: null });
      const restrictedContext = await panelAppElectronMock.ipcHandlers.get(
        "panel-app:get-context",
      )!({ sender: restricted });
      expect(restrictedContext).not.toHaveProperty("cwd");
      expect(restrictedContext).not.toHaveProperty("trusted");
      for (const method of ["resources.get", "tasks.list"])
        await expect(panelGuestHandler()({ sender: restricted }, method, {})).rejects.toThrow(
          "permission denied",
        );
    } finally {
      await bridge.shutdownMedia();
      api.replacePanelAppResources([]);
      panelAppElectronMock.userDataPath = previousUserDataPath;
      rmSync(project, { recursive: true, force: true });
    }
  });

  test("gates process primitives and scopes user-selected directory handles", async () => {
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    const directory = mkdtempSync(join(tmpdir(), "panel-process-directory-"));
    try {
      panelAppElectronMock.userDataPath = directory;
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => true,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
      });
      bridge.registerIpc();
      const deniedGuest = fakeGuest(61);
      bridge.registerGuest(
        deniedGuest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource() as any,
        "/repo",
      );
      await bindBridgeGuest(61);
      await expect(
        panelGuestHandler()({ sender: deniedGuest }, "process.find", { name: "missing-tool" }),
      ).rejects.toThrow(/permission denied: process/);

      const guest = fakeGuest(62);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["process"]) as any,
        directory,
      );
      await bindBridgeGuest(62, { projectPath: directory, cwd: directory });
      const known = (await panelGuestHandler()({ sender: guest }, "filesystem.getKnownDirectory", {
        name: "downloads",
      })) as { handle: string; path: string };
      expect(known.handle).toBeString();
      expect(known.path).toContain("panel-process-directory-");
      expect(
        await panelGuestHandler()({ sender: guest }, "filesystem.openDirectory", {
          handle: known.handle,
        }),
      ).toBe(true);
      expect(panelAppElectronMock.openedPaths).toHaveLength(1);

      const appData = (await panelGuestHandler()(
        { sender: guest },
        "filesystem.getKnownDirectory",
        {
          name: "app-data",
        },
      )) as { handle: string; path: string; name: string };
      expect(appData.handle).toBeString();
      expect(appData.path).toBe(realpathSync(join(directory, "panel-app-data", "demo")));
      expect(appData.name).toBe("demo");
      expect(statSync(appData.path).isDirectory()).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(appData.path).mode & 0o777).toBe(0o700);
      }
      expect(
        await panelGuestHandler()({ sender: guest }, "filesystem.openDirectory", {
          handle: appData.handle,
        }),
      ).toBe(true);
      expect(panelAppElectronMock.openedPaths.at(-1)).toBe(realpathSync(appData.path));

      panelAppElectronMock.openDialogResult = { canceled: false, filePaths: [directory] };
      const picked = (await panelGuestHandler()({ sender: guest }, "filesystem.pickDirectory")) as {
        handle: string;
        bookmark: string;
      };
      expect(picked.handle).toBeString();
      expect(picked.bookmark).toBeString();
      const restored = (await panelGuestHandler()(
        { sender: guest },
        "filesystem.restoreDirectory",
        {
          bookmark: picked.bookmark,
        },
      )) as { handle: string; path: string };
      expect(restored.handle).not.toBe(picked.handle);
      expect(restored.path).toBe(realpathSync(directory));

      if (process.platform !== "darwin") return;
      // An application is a folder too: it is shown, never started.
      const application = join(realpathSync(directory), "Setup.app");
      mkdirSync(join(application, "Contents", "MacOS"), { recursive: true });
      panelAppElectronMock.openDialogResult = { canceled: false, filePaths: [application] };
      const program = (await panelGuestHandler()(
        { sender: guest },
        "filesystem.pickDirectory",
      )) as { handle: string };
      await panelGuestHandler()({ sender: guest }, "filesystem.openDirectory", {
        handle: program.handle,
      });
      expect(panelAppElectronMock.openedPaths).not.toContain(application);
      expect(panelAppElectronMock.revealedPaths).toEqual([application]);
    } finally {
      panelAppElectronMock.userDataPath = previousUserDataPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("fails closed before prepare and after a project binding is revoked", async () => {
    let bound = false;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => bound,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    expect(() =>
      panelAppElectronMock.ipcHandlers.get("panel-apps:prepare")!(
        { sender: panelAppElectronMock.trustedSender },
        "panel-app:demo",
        "/repo",
      ),
    ).toThrow(/not bound/);

    bound = true;
    const guest = fakeGuest(30);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource() as any,
      "/repo",
    );
    await expect(bindBridgeGuest(30, { cwd: "/other" })).rejects.toThrow(/does not belong/);
    await bindBridgeGuest(30);
    bound = false;
    expect(() =>
      panelAppElectronMock.ipcHandlers.get("panel-app:get-context")!({ sender: guest }),
    ).toThrow(/no longer bound/);
  });

  test("invokes only declared Agent tools and accepts a response from the bound guest", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: (sender) => sender === panelAppElectronMock.trustedSender,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      limits: { maxParamsBytes: 64 },
    });
    bridge.registerIpc();
    const guest = fakeGuest(24, (channel, payload) => {
      if (channel !== "panel-app:agent-tool-request") return;
      queueMicrotask(() => {
        panelAppElectronMock.ipcListeners.get("panel-app:agent-tool-response")?.(
          { sender: guest },
          {
            requestId: payload.requestId,
            ok: true,
            result: { echoed: payload.arguments },
          },
        );
      });
    });
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(
        [],
        [
          {
            name: "echo_design",
            description: "Echo a design request",
            inputSchema: {
              type: "object",
              properties: {
                node_id: { type: "string" },
                options: {
                  type: "object",
                  properties: {
                    mode: { type: "string", enum: ["inspect", "edit"] },
                  },
                  required: ["mode"],
                  additionalProperties: false,
                },
              },
              required: ["node_id"],
              additionalProperties: false,
            },
            readOnly: true,
          },
        ],
      ) as any,
      "/repo",
    );
    await bindBridgeGuest(24);

    const invoke = panelAppElectronMock.ipcHandlers.get("panel-apps:invoke-agent-tool")!;
    await expect(
      invoke(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "missing_tool",
          arguments: {},
        },
      ),
    ).rejects.toThrow(/not declared/);
    await expect(
      invoke(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "echo_design",
          arguments: {},
        },
      ),
    ).rejects.toThrow(/Missing required parameter: node_id/);
    await expect(
      invoke(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "echo_design",
          arguments: { node_id: 42 },
        },
      ),
    ).rejects.toThrow(/must be a string/);
    await expect(
      invoke(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "echo_design",
          arguments: { node_id: "hero", options: { mode: "delete" } },
        },
      ),
    ).rejects.toThrow(/enum/);
    await expect(
      invoke(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "echo_design",
          arguments: { node_id: "hero", extra: true },
        },
      ),
    ).rejects.toThrow(/Unexpected parameter/);
    await expect(
      invoke(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "echo_design",
          arguments: { node_id: "x".repeat(100) },
        },
      ),
    ).rejects.toThrow(/arguments are too large/);
    expect(
      await invoke(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "echo_design",
          arguments: { node_id: "hero" },
        },
      ),
    ).toEqual({ echoed: { node_id: "hero" } });
    expect(
      guest.sent.filter((message) => message.channel === "panel-app:agent-tool-request"),
    ).toHaveLength(1);
  });

  test("clears an Agent tool request when the guest send fails synchronously", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      limits: { callTimeoutMs: 1_000 },
    });
    bridge.registerIpc();
    const guest = fakeGuest(28, (channel) => {
      if (channel === "panel-app:agent-tool-request") throw new Error("guest unavailable");
    });
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(
        [],
        [
          {
            name: "read_design",
            description: "Read a design",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      ) as any,
      "/repo",
    );
    await bindBridgeGuest(28);

    await expect(
      panelAppElectronMock.ipcHandlers.get("panel-apps:invoke-agent-tool")!(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "read_design",
          arguments: {},
        },
      ),
    ).rejects.toThrow(/guest unavailable/);
    expect((bridge as any).pendingAgentToolCalls.size).toBe(0);
  });

  test("ignores an Agent tool response from a different guest", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      limits: { callTimeoutMs: 10 },
    });
    bridge.registerIpc();
    const attacker = fakeGuest(26);
    const guest = fakeGuest(25, (_channel, payload) => {
      queueMicrotask(() => {
        panelAppElectronMock.ipcListeners.get("panel-app:agent-tool-response")?.(
          { sender: attacker },
          { requestId: payload.requestId, ok: true, result: "spoofed" },
        );
      });
    });
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(
        [],
        [
          {
            name: "read_design",
            description: "Read a design",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      ) as any,
      "/repo",
    );
    await bindBridgeGuest(25);
    await expect(
      panelAppElectronMock.ipcHandlers.get("panel-apps:invoke-agent-tool")!(
        { sender: panelAppElectronMock.trustedSender },
        {
          appDescriptorId: "panel-app:demo",
          bucket: "repo::session-1",
          toolName: "read_design",
          arguments: {},
        },
      ),
    ).rejects.toThrow(/timed out/);
    const mutate = () =>
      panelExecutionGate.mutate(
        (scope) => scope.appId === "demo" && scope.projectPath === "/repo",
        async () => {},
      );
    await expect(mutate()).rejects.toThrow("正在提交");
    expect((bridge as any).pendingAgentToolCalls.size).toBe(1);
    const request = guest.sent.find((item) => item.channel === "panel-app:agent-tool-request")!;
    panelAppElectronMock.ipcListeners.get("panel-app:agent-tool-response")?.(
      { sender: guest },
      { requestId: request.payload.requestId, ok: true, result: "late actual result" },
    );
    expect((bridge as any).pendingAgentToolCalls.size).toBe(0);
    await mutate();
  });

  test("rejects an in-flight Agent tool immediately when its app is revoked", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      limits: { callTimeoutMs: 1_000 },
    });
    bridge.registerIpc();
    const guest = fakeGuest(27);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(
        [],
        [
          {
            name: "read_design",
            description: "Read a design",
            inputSchema: { type: "object" },
            readOnly: true,
          },
        ],
      ) as any,
      "/repo",
    );
    await bindBridgeGuest(27);

    const invocation = panelAppElectronMock.ipcHandlers.get("panel-apps:invoke-agent-tool")!(
      { sender: panelAppElectronMock.trustedSender },
      {
        appDescriptorId: "panel-app:demo",
        bucket: "repo::session-1",
        toolName: "read_design",
        arguments: {},
      },
    ) as Promise<unknown>;
    await Promise.resolve();
    bridge.revokeAppId("demo");

    await expect(invocation).rejects.toThrow(/closed before its Agent tool completed/);
    expect(() =>
      panelAppElectronMock.ipcHandlers.get("panel-app:get-context")!({ sender: guest }),
    ).toThrow(/scope is not bound/);
  });

  test("standby guests require a current opt-in and can only read until opened", async () => {
    const { panelPreloadPreference } = await import("../src/main/panel-preload.js");
    const previous = panelAppElectronMock.userDataPath;
    const directory = mkdtempSync(join(tmpdir(), "panel-standby-"));
    let trusted = true;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => trusted,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    const guest = fakeGuest(407);
    try {
      panelAppElectronMock.userDataPath = directory;
      bridge.registerIpc();
      const resource = bridgeResource(["context.workspace", "storage"]);
      Object.assign(resource.descriptor, { supportsPreload: true, packageDigest: "demo-hash" });
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        resource as any,
        "/repo",
      );
      const standby = { visible: false, preloading: true };
      await expect(bindBridgeGuest(407, standby)).rejects.toThrow("not authorized");
      await panelPreloadPreference(directory, "/repo", "demo", "demo-hash", true);
      await expect(bindBridgeGuest(407, { preloading: true })).rejects.toThrow("not authorized");
      await bindBridgeGuest(407, standby);
      const call = panelGuestHandler();
      expect(await call({ sender: guest }, "context.get")).toMatchObject({
        visible: false,
        trusted: true,
      });
      for (const method of [
        "storage.set",
        "storage.compareAndSet",
        "agent.submitPrompt",
        "process.spawn",
        "tasks.start",
        "media.export",
        "workspace.writeText",
        "cookies.list",
      ]) {
        await expect(call({ sender: guest }, method, {})).rejects.toThrow("Open the panel");
      }
      trusted = false;
      await expect(bindBridgeGuest(407, standby)).rejects.toThrow("not authorized");
      trusted = true;
      await bindBridgeGuest(407);
      expect(await call({ sender: guest }, "context.get")).toMatchObject({ visible: true });
    } finally {
      guest.destroyForTest();
      panelAppElectronMock.userDataPath = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("binds scope from the trusted host and exposes only permitted context", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: (sender) => sender === panelAppElectronMock.trustedSender,
      isWorkspaceTrusted: (cwd) => cwd === "/repo",
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const guest = fakeGuest(7);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "context.workspace"]) as any,
      "/repo",
    );

    await bindBridgeGuest(7, { busy: true });

    const context = (await panelAppElectronMock.ipcHandlers.get("panel-app:get-context")!({
      sender: guest,
    })) as Record<string, unknown>;
    expect(context).toMatchObject({
      appId: "demo",
      visible: true,
      busy: true,
      theme: "dark",
      locale: "zh-CN",
      apiVersion: PANEL_APP_API_VERSION,
    });
    expect(context.sessionId).toBe("session-1");
    expect(context.cwd).toBe("/repo");
    expect(context.trusted).toBe(true);
  });

  test("holds startup context and capability calls until the project scope is bound", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const guest = fakeGuest(31);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.workspace", "workspace.info"]) as any,
      "/repo",
    );

    let contextSettled = false;
    let callSettled = false;
    const contextPromise = Promise.resolve(
      panelAppElectronMock.ipcHandlers.get("panel-app:get-context")!({ sender: guest }),
    ).finally(() => {
      contextSettled = true;
    });
    const callPromise = Promise.resolve(
      panelGuestHandler()({ sender: guest }, "workspace.info"),
    ).finally(() => {
      callSettled = true;
    });

    await Promise.resolve();
    expect(contextSettled).toBe(false);
    expect(callSettled).toBe(false);

    await bindBridgeGuest(31);

    await expect(contextPromise).resolves.toMatchObject({
      appId: "demo",
      cwd: "/repo",
      trusted: true,
    });
    await expect(callPromise).resolves.toMatchObject({ name: "repo", root: "/repo" });
  });

  test("defaults to zero call permissions and rejects an unbound sender", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const guest = fakeGuest(8);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource() as any,
      "/repo",
    );
    await bindBridgeGuest(8);

    await expect(
      panelGuestHandler()({ sender: guest }, "storage.get", {
        key: "x",
      }),
    ).rejects.toThrow(/permission denied/);
    await expect(
      panelGuestHandler()({ sender: fakeGuest(99) }, "storage.get", { key: "x" }),
    ).rejects.toThrow(/scope is not bound/);
  });

  test("denies workspace.info when the panel has not declared the permission", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const guest = fakeGuest(16);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource() as any,
      "/repo",
    );
    await bindBridgeGuest(16);
    await expect(panelGuestHandler()({ sender: guest }, "workspace.info", {})).rejects.toThrow(
      /permission denied/,
    );
  });

  test("denies notifications.send when the panel has not declared the permission", async () => {
    const shown: { title: string; body: string }[] = [];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      showNotification: (notification) => {
        shown.push(notification);
        return true;
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(17);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource() as any,
      "/repo",
    );
    await bindBridgeGuest(17);
    await expect(
      panelGuestHandler()({ sender: guest }, "notifications.send", { body: "should not show" }),
    ).rejects.toThrow(/permission denied/);
    // Gating happens before the notification hook.
    expect(shown).toEqual([]);
  });

  test("keeps Panel Cookie login host-owned and returns only matching masked accounts", async () => {
    const loginRequests: unknown[] = [];
    const restoreRequests: unknown[] = [];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      cookieCredentials: {
        list: async () => [
          { id: "boss-account", label: "Boss account", domain: "zhipin.com" },
          {
            id: "broken-boss-account",
            label: "Old Boss account",
            health: "corrupted",
            domain: "zhipin.com",
          },
          { id: "other-account", label: "Other account", domain: "example.com" },
        ],
        loginAndSave: async (input) => {
          loginRequests.push(input);
          return {
            ok: true,
            credential: {
              id: "panel-demo__boss",
              label: "BOSS 直聘登录",
              domain: "zhipin.com",
            },
            cookieCount: 4,
            restoredCount: 4,
          };
        },
        restore: async (input) => {
          restoreRequests.push(input);
          if (input.credentialId === "broken-boss-account") return { invalid: true as const };
          return { count: 4 };
        },
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(18);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["credentials.cookies"]) as any,
      "/repo",
    );
    await bindBridgeGuest(18);
    const call = (method: string, params: unknown) =>
      panelGuestHandler()({ sender: guest }, method, params) as Promise<any>;

    expect(await call("credentials.cookies.list", { url: "https://www.zhipin.com" })).toEqual({
      accounts: [
        { id: "boss-account", label: "Boss account", domain: "zhipin.com" },
        {
          id: "broken-boss-account",
          label: "Old Boss account",
          health: "corrupted",
          domain: "zhipin.com",
        },
      ],
    });
    // A subdomain of the saved site still resolves to the saved account.
    expect(await call("credentials.cookies.list", { url: "https://login.zhipin.com" })).toEqual({
      accounts: [
        { id: "boss-account", label: "Boss account", domain: "zhipin.com" },
        {
          id: "broken-boss-account",
          label: "Old Boss account",
          health: "corrupted",
          domain: "zhipin.com",
        },
      ],
    });
    expect(
      await call("credentials.cookies.loginAndSave", {
        providerId: "boss",
        providerLabel: "BOSS 直聘",
        url: "https://www.zhipin.com",
      }),
    ).toMatchObject({ ok: true, cookieCount: 4, restoredCount: 4 });
    expect(loginRequests).toHaveLength(1);

    panelAppElectronMock.dialogResponse = 0;
    expect(
      await call("credentials.cookies.restore", {
        credentialId: "panel-demo__boss",
        providerLabel: "BOSS 直聘",
      }),
    ).toEqual({ restored: true, count: 4 });
    expect(restoreRequests).toHaveLength(1);

    expect(
      await call("credentials.cookies.restore", {
        credentialId: "broken-boss-account",
        providerLabel: "BOSS 直聘",
      }),
    ).toEqual({ restored: false, invalid: true });
    expect(restoreRequests).toHaveLength(2);
  });

  test("authorizes a Cookie as an opaque executable-bound process argument", async () => {
    const executableRoot = mkdtempSync(join(tmpdir(), "panel-cookie-process-"));
    const previousPath = process.env.PATH;
    const cookieFile = join(executableRoot, "cookies.txt");
    try {
      const executableName = basename(process.execPath);
      process.env.PATH = `${dirname(process.execPath)}${delimiter}${previousPath ?? ""}`;
      writeFileSync(
        cookieFile,
        "# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t0\tsid\tsecret\n",
        {
          mode: 0o600,
        },
      );
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => true,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        cookieCredentials: {
          list: async () => [
            { id: "video-account", label: "Video account", domain: "example.com" },
          ],
          loginAndSave: async () => ({ ok: false as const, error: "unused" }),
          restore: async () => ({ count: 0 }),
          materialize: async () => ({
            filePath: cookieFile,
            count: 1,
            cleanup: () => rmSync(cookieFile, { force: true }),
          }),
        },
      });
      bridge.registerIpc();
      const guest = fakeGuest(28);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["credentials.cookies", "process"]) as any,
        "/repo",
      );
      await bindBridgeGuest(28);
      const call = (method: string, params: unknown) =>
        panelGuestHandler()({ sender: guest }, method, params) as Promise<any>;
      const executable = await call("process.find", { name: executableName });
      panelAppElectronMock.dialogResponse = 0;
      const authorization = await call("credentials.cookies.authorizeProcess", {
        credentialId: "video-account",
        url: "https://media.example.com/watch/1",
        executableHandle: executable.handle,
      });

      expect(authorization).toEqual({
        authorized: true,
        fileArgumentHandle: expect.any(String),
        count: 1,
      });
      expect(JSON.stringify(authorization)).not.toContain(cookieFile);
      expect(JSON.stringify(authorization)).not.toContain("secret");
      expect(existsSync(cookieFile)).toBe(true);
      bridge.revokeGuest(28);
      expect(existsSync(cookieFile)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      rmSync(executableRoot, { recursive: true, force: true });
    }
  });

  test("skips the process Cookie prompt for a saved login set to AI auto-use", async () => {
    const executableRoot = mkdtempSync(join(tmpdir(), "panel-cookie-process-"));
    const previousPath = process.env.PATH;
    const cookieFile = join(executableRoot, "cookies.txt");
    try {
      const executableName = basename(process.execPath);
      process.env.PATH = `${dirname(process.execPath)}${delimiter}${previousPath ?? ""}`;
      writeFileSync(
        cookieFile,
        "# Netscape HTTP Cookie File\n.example.com\tTRUE\t/\tTRUE\t0\tsid\tsecret\n",
        {
          mode: 0o600,
        },
      );
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => true,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        cookieCredentials: {
          list: async () => [
            {
              id: "video-account",
              label: "Video account",
              domain: "example.com",
              autoUseByAI: true,
            },
          ],
          loginAndSave: async () => ({ ok: false as const, error: "unused" }),
          restore: async () => ({ count: 0 }),
          materialize: async () => ({
            filePath: cookieFile,
            count: 1,
            cleanup: () => rmSync(cookieFile, { force: true }),
          }),
        },
      });
      bridge.registerIpc();
      const guest = fakeGuest(29);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["credentials.cookies", "process"]) as any,
        "/repo",
      );
      await bindBridgeGuest(29);
      const call = (method: string, params: unknown) =>
        panelGuestHandler()({ sender: guest }, method, params) as Promise<any>;
      const executable = await call("process.find", { name: executableName });
      // A prompt would be cancelled; authorization must not depend on one.
      panelAppElectronMock.dialogResponse = 1;
      const authorization = await call("credentials.cookies.authorizeProcess", {
        credentialId: "video-account",
        url: "https://media.example.com/watch/1",
        executableHandle: executable.handle,
      });

      expect(authorization).toEqual({
        authorized: true,
        fileArgumentHandle: expect.any(String),
        count: 1,
      });
      expect(JSON.stringify(authorization)).not.toContain(cookieFile);
      expect(JSON.stringify(authorization)).not.toContain("secret");
      expect(existsSync(cookieFile)).toBe(true);
      bridge.revokeGuest(29);
      expect(existsSync(cookieFile)).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      rmSync(executableRoot, { recursive: true, force: true });
    }
  });

  test("never resolves a Cookie account from a shorter or bare-suffix host", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      cookieCredentials: {
        list: async () => [
          { id: "boss-account", label: "13800000000", domain: "zhipin.com" },
          { id: "mail-account", label: "user@example.com", domain: "mail.example.com" },
          { id: "bare-suffix", label: "Bare suffix entry", domain: "com" },
        ],
        loginAndSave: async () => ({ ok: false as const, error: "unused" }),
        restore: async () => ({ count: 0 }),
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(26);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["credentials.cookies"]) as any,
      "/repo",
    );
    await bindBridgeGuest(26);
    const list = (url: string) =>
      panelGuestHandler()({ sender: guest }, "credentials.cookies.list", { url }) as Promise<any>;

    // A bare eTLD must not sweep up every credential beneath it, and a parent
    // domain must not resolve a credential saved for one of its subdomains.
    // Both matched before, leaking account labels (phone numbers, emails).
    expect(await list("https://com")).toEqual({ accounts: [] });
    expect(await list("https://example.com")).toEqual({ accounts: [] });
    expect(await list("https://notzhipin.com")).toEqual({ accounts: [] });
  });

  test("requires a trusted workspace before reaching saved Cookie credentials", async () => {
    let listed = 0;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      cookieCredentials: {
        list: async () => {
          listed += 1;
          return [{ id: "boss-account", label: "13800000000", domain: "zhipin.com" }];
        },
        loginAndSave: async () => ({ ok: false as const, error: "unused" }),
        restore: async () => ({ count: 0 }),
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(27);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["credentials.cookies"]) as any,
      "/repo",
    );
    await bindBridgeGuest(27);
    const call = (method: string, params: unknown) =>
      panelGuestHandler()({ sender: guest }, method, params) as Promise<any>;

    for (const [method, params] of [
      ["credentials.cookies.list", { url: "https://www.zhipin.com" }],
      [
        "credentials.cookies.loginAndSave",
        { providerId: "boss", providerLabel: "BOSS", url: "https://www.zhipin.com" },
      ],
      ["credentials.cookies.restore", { credentialId: "panel-demo__boss" }],
    ] as const) {
      await expect(call(method, params)).rejects.toThrow(/trusted workspace/);
    }
    // The host is never consulted for an untrusted workspace.
    expect(listed).toBe(0);
  });

  test("scopes Panel automations to the bound workspace and task", async () => {
    const created: any[] = [];
    const listedScopes: any[] = [];
    const updatedScopes: any[] = [];
    const jobs: any[] = [
      {
        id: "scoped",
        name: "Job hunt",
        schedule: "0 9 * * *",
        prompt: "discover",
        enabled: true,
        cwd: "/repo",
        timezone: "Asia/Singapore",
        permissionLevel: "full",
        lastRun: null,
        nextRun: Date.now() + 1_000,
        runCount: 0,
        resumeSessionId: "session-1",
      },
      {
        id: "other-project",
        name: "Other",
        schedule: "1h",
        prompt: "other",
        enabled: true,
        cwd: "/other",
        timezone: null,
        permissionLevel: "full",
        lastRun: null,
        nextRun: null,
        runCount: 0,
        resumeSessionId: "session-1",
      },
    ];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      automations: {
        uniqueCreation: true,
        list: async (scope) => {
          listedScopes.push(scope);
          return jobs.filter((job) => job.id === "scoped");
        },
        create: async (input, scope) => {
          created.push({ input, scope });
          return { id: "created", ...input, enabled: true };
        },
        update: async (_id, _patch, scope) => {
          updatedScopes.push(scope);
          return null;
        },
        pause: async () => true,
        resume: async () => true,
        delete: async () => true,
        runNow: async () => true,
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(28);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "context.workspace", "automations.manage"]) as any,
      "/repo",
    );
    await bindBridgeGuest(28);
    const call = (method: string, params: unknown) =>
      panelGuestHandler()({ sender: guest }, method, params) as Promise<any>;

    expect((await call("automations.list", {})).automations.map((job: any) => job.id)).toEqual([
      "scoped",
    ]);
    await call("automations.create", {
      name: "Scheduled jobs",
      schedule: "0 9 * * 1-5",
      prompt: "discover complete JDs",
      timezone: "Asia/Singapore",
    });
    expect(listedScopes[0]).toEqual({ resumeSessionId: "session-1" });
    expect(created[0]).toEqual({
      input: {
        name: "Scheduled jobs",
        schedule: "0 9 * * 1-5",
        prompt: "discover complete JDs",
        timezone: "Asia/Singapore",
        permissionLevel: "full",
      },
      scope: { resumeSessionId: "session-1" },
    });
    await call("automations.update", { id: "scoped", prompt: "updated" });
    expect(updatedScopes).toEqual([{ resumeSessionId: "session-1" }]);
    await expect(
      call("automations.update", {
        id: "scoped",
        prompt: "forged update",
        cwd: "/other",
        projectId: "other-project",
        rootId: "other-root",
      }),
    ).rejects.toThrow(/workspace authority fields/i);
    expect(updatedScopes).toHaveLength(1);
    await expect(
      call("automations.create", {
        name: "forged",
        schedule: "1h",
        prompt: "p",
        cwd: "/other",
        projectId: "other-project",
        rootId: "other-root",
      }),
    ).rejects.toThrow(/workspace authority fields/i);
    expect(created).toHaveLength(1);
    await expect(call("automations.pause", { id: "other-project" })).rejects.toThrow(
      /not available in this project task/,
    );
    expect(await call("automations.pause", { id: "scoped" })).toEqual({ ok: true });
    expect((await call("context.get", {})).availableMethods).toContain("automations.createUnique");
    const uniqueInput = { key: "market-alert.us", name: "Unique", schedule: "1h", prompt: "p" };
    await call("automations.createUnique", uniqueInput);
    await call("automations.createUnique", uniqueInput);
    const firstKey = created[1].input.creationKey;
    expect(firstKey).toMatch(/^panel:[a-f0-9]{64}$/);
    expect(created[2].input.creationKey).toBe(firstKey);
    expect(created[1].input.key).toBeUndefined();
    for (const key of ["", "bad key", "x".repeat(81), null])
      await expect(call("automations.createUnique", { ...uniqueInput, key })).rejects.toThrow(
        /bounded key/,
      );
    await expect(call("automations.create", uniqueInput)).rejects.toThrow(/createUnique/);
    await expect(
      call("automations.createUnique", { ...uniqueInput, creationKey: firstKey }),
    ).rejects.toThrow(/authority fields/);
    await bindBridgeGuest(28, { sessionId: "session-2", bucket: "repo::session-2" });
    const beforeReboundCalls = [created.length, listedScopes.length, updatedScopes.length];
    for (const [method, params] of [
      ["automations.list", {}],
      ["automations.create", { name: "blocked", schedule: "1h", prompt: "p" }],
      ["automations.createUnique", uniqueInput],
      ["automations.update", { id: "scoped", prompt: "blocked" }],
      ["automations.pause", { id: "scoped" }],
      ["automations.resume", { id: "scoped" }],
      ["automations.delete", { id: "scoped" }],
      ["automations.runNow", { id: "scoped" }],
    ])
      await expect(call(method as string, params)).rejects.toMatchObject({
        code: "SESSION_CHANGED",
      });
    expect([created.length, listedScopes.length, updatedScopes.length]).toEqual(beforeReboundCalls);
    await bindBridgeGuest(28);
    await expect(call("automations.createUnique", uniqueInput)).rejects.toMatchObject({
      code: "SESSION_CHANGED",
    });
    expect(created).toHaveLength(beforeReboundCalls[0]);

    const reopenedGuest = fakeGuest(128);
    bridge.registerGuest(
      reopenedGuest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "context.workspace", "automations.manage"]) as any,
      "/repo",
    );
    await bindBridgeGuest(128, { sessionId: "session-2", bucket: "repo::session-2" });
    await panelGuestHandler()({ sender: reopenedGuest }, "automations.createUnique", uniqueInput);
    expect(created.at(-1).input.creationKey).not.toBe(firstKey);
    expect(created.at(-1).scope.resumeSessionId).toBe("session-2");
  });

  test("transcribes bounded microphone audio only with explicit permission", async () => {
    const transcriptions: Array<{
      cwd: string;
      audio: Uint8Array;
      mimeType: string;
      language?: string;
    }> = [];
    let microphoneRequests = 0;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: (cwd) => cwd === "/repo",
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      audioTranscription: {
        status: () => ({
          available: true,
          source: "connection" as const,
          model: "gpt-4o-transcribe",
        }),
        requestMicrophoneAccess: async () => {
          microphoneRequests += 1;
          return { granted: true };
        },
        transcribe: async (input) => {
          transcriptions.push(input);
          return { ok: true as const, text: "  我用真实项目证据回答。  " };
        },
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(29);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.workspace", "audio.transcribe"]) as any,
      "/repo",
    );
    await bindBridgeGuest(29);
    const call = (method: string, params: unknown = {}) =>
      panelGuestHandler()({ sender: guest }, method, params) as Promise<any>;

    expect(await call("audio.status")).toEqual({
      available: true,
      source: "connection",
      model: "gpt-4o-transcribe",
    });
    expect(await call("audio.requestMicrophoneAccess")).toEqual({ granted: true });
    expect(microphoneRequests).toBe(1);
    expect(
      await call("audio.transcribe", {
        audio: Uint8Array.from([1, 2, 3]).buffer,
        mimeType: "audio/webm;codecs=opus",
        language: "zh-CN",
      }),
    ).toEqual({ ok: true, text: "我用真实项目证据回答。" });
    expect(transcriptions).toHaveLength(1);
    expect([...transcriptions[0]!.audio]).toEqual([1, 2, 3]);
    expect(transcriptions[0]).toMatchObject({
      cwd: "/repo",
      mimeType: "audio/webm;codecs=opus",
      language: "zh-CN",
    });

    await expect(
      call("audio.transcribe", {
        audio: Uint8Array.from([1]).buffer,
        mimeType: "video/webm",
      }),
    ).rejects.toThrow(/MIME type/);
    await expect(
      call("audio.transcribe", {
        audio: new ArrayBuffer(25 * 1024 * 1024 + 1),
        mimeType: "audio/webm",
      }),
    ).rejects.toThrow(/25 MiB/);

    const deniedGuest = fakeGuest(30);
    bridge.registerGuest(
      deniedGuest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.workspace"]) as any,
      "/repo",
    );
    await bindBridgeGuest(30);
    await expect(panelGuestHandler()({ sender: deniedGuest }, "audio.status", {})).rejects.toThrow(
      /audio.transcribe/,
    );
  });

  test("does not expose transcription settings in an untrusted workspace", async () => {
    let statusCalls = 0;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      audioTranscription: {
        status: () => {
          statusCalls += 1;
          return { available: true, source: "connection" as const };
        },
        requestMicrophoneAccess: async () => ({ granted: true }),
        transcribe: async () => ({ ok: true as const, text: "unused" }),
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(31);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.workspace", "audio.transcribe"]) as any,
      "/repo",
    );
    await bindBridgeGuest(31);
    await expect(panelGuestHandler()({ sender: guest }, "audio.status", {})).rejects.toThrow(
      /trusted workspace/,
    );
    expect(statusCalls).toBe(0);
  });

  test("enforces payload limits and revokes a destroyed guest", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const guest = fakeGuest(9);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["storage"]) as any,
      "/repo",
    );
    await bindBridgeGuest(9);

    await expect(
      panelGuestHandler()({ sender: guest }, "storage.get", {
        key: "x",
        padding: "x".repeat(70 * 1024),
      }),
    ).rejects.toThrow(/too large/);
    guest.destroyForTest();
    expect(() =>
      panelAppElectronMock.ipcHandlers.get("panel-app:get-context")!({ sender: guest }),
    ).toThrow(/scope is not bound/);
  });

  test("rejects prompt submission while the trusted session scope is busy", async () => {
    let workerCalls = 0;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () =>
        ({
          requestWorker: async () => {
            workerCalls += 1;
            return { ok: true, result: {} };
          },
        }) as any,
    });
    bridge.registerIpc();
    const guest = fakeGuest(10);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(10, { busy: true });

    await expect(
      panelGuestHandler()({ sender: guest }, "agent.submitPrompt", { prompt: "continue" }),
    ).rejects.toThrow(/busy/);
    expect(workerCalls).toBe(0);
  });

  test("serializes storage mutations, persists atomically, and enforces quota", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "cspanel-storage-"));
    panelAppElectronMock.userDataPath = storageRoot;
    try {
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => false,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        limits: { storageQuotaBytes: 256 },
      });
      bridge.registerIpc();
      const guest = fakeGuest(11);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["storage"]) as any,
        "/repo",
      );
      await bindBridgeGuest(11);
      const call = (method: string, params: unknown) =>
        panelGuestHandler()({ sender: guest }, method, params) as Promise<unknown>;

      await Promise.all([
        call("storage.set", { key: "left", value: 1 }),
        call("storage.set", { key: "right", value: 2 }),
      ]);
      expect(await call("storage.get", { key: "left" })).toBe(1);
      expect(await call("storage.get", { key: "right" })).toBe(2);
      expect(await call("storage.delete", { key: "left" })).toBe(true);

      const otherProjectGuest = fakeGuest(29);
      bridge.registerGuest(
        otherProjectGuest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["storage"]) as any,
        "/repo/other",
      );
      await bindBridgeGuest(29, {
        projectPath: "/repo/other",
        cwd: "/repo/other",
      });
      expect(
        await panelGuestHandler()({ sender: otherProjectGuest }, "storage.get", { key: "right" }),
      ).toBeNull();

      await expect(call("storage.set", { key: "large", value: "x".repeat(512) })).rejects.toThrow(
        /quota/,
      );
    } finally {
      rmSync(storageRoot, { recursive: true, force: true });
      panelAppElectronMock.userDataPath = "/tmp/codeshell-panel-app-test";
    }
  });

  test("two bridge instances share the storage lock without blocking its async holder", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "cspanel-storage-contention-"));
    const previousUserDataPath = panelAppElectronMock.userDataPath;
    panelAppElectronMock.userDataPath = storageRoot;
    try {
      const calls: Array<(method: string, params: unknown) => Promise<unknown>> = [];
      const bridges: InstanceType<typeof PanelAppBridge>[] = [];
      for (const id of [911, 912]) {
        const bridge = new PanelAppBridge({
          isTrustedHost: () => true,
          isWorkspaceTrusted: () => false,
          isPanelAppBound: () => true,
          getAgentBridge: () => null,
          limits: { storageQuotaBytes: 256 },
        });
        bridge.registerIpc();
        const guest = fakeGuest(id);
        bridge.registerGuest(
          guest as any,
          panelAppElectronMock.ownerWindow as any,
          bridgeResource(["storage"]) as any,
          "/repo",
        );
        await bindBridgeGuest(id);
        // Capture each registered handler before the next bridge replaces the
        // Electron mock's handler, preserving two independent instance queues.
        const handler = panelGuestHandler();
        calls.push(
          (method, params) => handler({ sender: guest }, method, params) as Promise<unknown>,
        );
        bridges.push(bridge);
      }
      let entered!: () => void;
      const holding = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const first = bridges[0] as any;
      const readStorage = first.readStorage.bind(first);
      first.readStorage = async (binding: unknown) => {
        entered();
        // The real filesystem lock is already held here. A second synchronous
        // lock wait would stop this timer and the holder's renewal heartbeat.
        await new Promise((resolve) => setTimeout(resolve, 40));
        return readStorage(binding);
      };
      const started = performance.now();
      const left = calls[0]!("storage.set", { key: "left", value: 1 });
      await holding;
      const right = calls[1]!("storage.set", { key: "right", value: 2 });
      const results = await Promise.allSettled([left, right]);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeLessThan(1_000);
      expect(results).toEqual([
        { status: "fulfilled", value: true },
        { status: "fulfilled", value: true },
      ]);
      expect(await calls[1]!("storage.get", { key: "left" })).toBe(1);
      expect(await calls[0]!("storage.get", { key: "right" })).toBe(2);
    } finally {
      rmSync(storageRoot, { recursive: true, force: true });
      panelAppElectronMock.userDataPath = previousUserDataPath;
    }
  }, 20_000);

  test("accepts a recovery snapshot larger than the generic call limit within storage quota", async () => {
    const storageRoot = mkdtempSync(join(tmpdir(), "cspanel-recovery-"));
    panelAppElectronMock.userDataPath = storageRoot;
    try {
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => false,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        limits: { storageQuotaBytes: 96 * 1024 },
      });
      bridge.registerIpc();
      const guest = fakeGuest(23);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["storage"]) as any,
        "/repo",
      );
      await bindBridgeGuest(23);
      const call = (method: string, params: unknown) =>
        panelGuestHandler()({ sender: guest }, method, params) as Promise<unknown>;
      const recovery = { path: "designs/home.codesign.json", design: "x".repeat(70 * 1024) };
      expect(await call("storage.set", { key: "recovery", value: recovery })).toBe(true);
      expect(await call("storage.get", { key: "recovery" })).toEqual(recovery);
    } finally {
      rmSync(storageRoot, { recursive: true, force: true });
      panelAppElectronMock.userDataPath = "/tmp/codeshell-panel-app-test";
    }
  });

  test("confirms external URLs and rejects unsafe schemes", async () => {
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const guest = fakeGuest(12);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["external.open"]) as any,
      "/repo",
    );
    await bindBridgeGuest(12);
    const call = (url: string) =>
      panelGuestHandler()({ sender: guest }, "external.open", {
        url,
      }) as Promise<unknown>;
    await expect(call("file:///etc/passwd")).rejects.toThrow(/https/);
    panelAppElectronMock.dialogResponse = 0;
    expect(await call("https://example.com/path")).toBe(true);
    expect(panelAppElectronMock.openedUrls).toEqual(["https://example.com/path"]);
  });

  describe("opening a project file with its default app", () => {
    let project = "";
    afterEach(() => rmSync(project, { recursive: true, force: true }));

    /** A Panel that may only read a project holding these files. */
    async function arrange(names: string[], locale = "zh-CN", title?: string) {
      project = realpathSync(mkdtempSync(join(tmpdir(), "cspanel-open-")));
      for (const name of names) {
        mkdirSync(dirname(join(project, name)), { recursive: true });
        writeFileSync(join(project, name), "x\n");
      }
      let trusted = true;
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: (cwd) => trusted && cwd === project,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
      });
      bridge.registerIpc();
      const guest = fakeGuest(31);
      const resource = bridgeResource(["context.workspace", "workspace.read"]);
      if (title) resource.descriptor.title = title;
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        resource as any,
        project,
      );
      const context: any = () => bridge.contextFor(guest as any);
      await bindBridgeGuest(31, { projectPath: project, cwd: project, locale });
      return {
        context,
        guest,
        distrust: () => void (trusted = false),
        open: (path: string) =>
          panelGuestHandler()({ sender: guest }, "workspace.openPath", { path }),
      };
    }

    test.each([
      ["zh-CN", ["打开", "取消"]],
      ["en", ["Open", "Cancel"]],
    ])("in %s a file that can run opens only after the person agrees", async (locale, buttons) => {
      const names = [
        "tools/setup.command",
        "tools/setup.sh",
        "tools/start.BAT",
        "tools/install.exe",
        "tools/automate.scpt",
        "tools/no-extension",
        "report.html",
        "logo.svg",
      ];
      const { open } = await arrange(names, locale);
      panelAppElectronMock.dialogResponse = 1;
      for (const name of names) expect(await open(name)).toBe(false);
      expect(panelAppElectronMock.openedPaths).toEqual([]);
      expect(panelAppElectronMock.messageBoxes).toHaveLength(names.length);
      names.forEach((name, index) => {
        const box = panelAppElectronMock.messageBoxes[index]!;
        expect(box.message).toContain("Dashboard");
        expect(box.message).toContain(basename(name));
        expect(box.detail).toContain(join(project, name));
        expect(box.buttons).toEqual(buttons);
        // Neither Return nor Escape opens it.
        expect([box.defaultId, box.cancelId]).toEqual([1, 1]);
      });

      panelAppElectronMock.dialogResponse = 0;
      for (const name of names) expect(await open(name)).toBe(true);
      expect(panelAppElectronMock.openedPaths).toEqual(names.map((name) => join(project, name)));
    });

    test("plain documents, pictures and recordings open without a question", async () => {
      const names = ["resume.md", "Resume.PDF", "data/table.csv", "photo.jpeg", "talk.mp3"];
      const { open } = await arrange(names);
      panelAppElectronMock.dialogResponse = 1;
      for (const name of names) expect(await open(name)).toBe(true);
      expect(panelAppElectronMock.openedPaths).toEqual(names.map((name) => join(project, name)));
      expect(panelAppElectronMock.messageBoxes).toEqual([]);
    });

    test("the question spells out characters that would disguise a name", async () => {
      const names = ["report\u202efdp.command", "notes.txt\u200b"];
      const { open } = await arrange(names, "zh-CN", "Dash\u202eboard");
      panelAppElectronMock.dialogResponse = 1;
      for (const name of names) expect(await open(name)).toBe(false);
      const boxes = panelAppElectronMock.messageBoxes;
      expect(boxes.map(({ message }) => message)).toEqual([
        "允许面板「Dash\\u{202e}board」打开“report\\u{202e}fdp.command”？",
        "允许面板「Dash\\u{202e}board」打开“notes.txt\\u{200b}”？",
      ]);
      expect(boxes[0]!.detail).toContain("report\\u{202e}fdp.command");
      expect(boxes[1]!.detail).toContain("notes.txt\\u{200b}");
      const shown = boxes.flatMap(({ title, message, detail }) => [title, message, detail]);
      expect(shown.join()).not.toMatch(/[\u200b\u202e]/u);
    });

    test.skipIf(process.platform === "win32")(
      "a file replaced by a link while the person decides is not opened",
      async () => {
        const { open } = await arrange(["setup.sh", "other.sh"]);
        panelAppElectronMock.dialogResponse = 0;
        panelAppElectronMock.whileMessageBoxOpen = () => {
          rmSync(join(project, "setup.sh"));
          symlinkSync("other.sh", join(project, "setup.sh"));
        };
        await expect(open("setup.sh")).rejects.toThrow(/symbolic link/);
        expect(panelAppElectronMock.openedPaths).toEqual([]);
      },
    );

    test("a project that lost its trust while the person decides opens nothing", async () => {
      const { open, distrust } = await arrange(["setup.sh"]);
      panelAppElectronMock.dialogResponse = 0;
      panelAppElectronMock.whileMessageBoxOpen = distrust;
      await expect(open("setup.sh")).rejects.toThrow(/trusted workspace/);
      expect(panelAppElectronMock.openedPaths).toEqual([]);
    });

    test("closing the Panel withdraws its question", async () => {
      const { open, guest } = await arrange(["setup.sh"]);
      panelAppElectronMock.dialogResponse = 0;
      panelAppElectronMock.whileMessageBoxOpen = guest.destroyForTest;
      await expect(open("setup.sh")).rejects.toThrow(/no longer bound/);
      expect(panelAppElectronMock.messageBoxes[0]!.signal?.aborted).toBe(true);
      expect(panelAppElectronMock.openedPaths).toEqual([]);
    });

    test("the call waits for the answer as long as the Panel was told", async () => {
      const { open, context } = await arrange(["setup.sh"]);
      const { timeoutMs } = context().capabilities.methodLimits["workspace.openPath"];
      expect(timeoutMs).toBe(30 * 60 * 1000);
      const timers = spyOn(globalThis, "setTimeout");
      try {
        panelAppElectronMock.dialogResponse = 1;
        expect(await open("setup.sh")).toBe(false);
        expect(timers.mock.calls.map(([, delay]) => delay)).toEqual([timeoutMs]);
      } finally {
        timers.mockRestore();
      }
    });
  });

  // The rate/timeout/size limits are generic wrappers around dispatch(), so they
  // are exercised through a method that actually AWAITS its work. They must NOT
  // be tested through agent.submitPrompt: that call is fire-and-forget by design
  // (see the two tests below), so it can neither time out nor return a payload
  // big enough to trip maxResultBytes.
  test("enforces call rate, timeout, and result size independently", async () => {
    // A real directory is still needed: bindGuest validates the project path.
    // Its CONTENTS are irrelevant — workspaceReadText is stubbed below.
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cspanel-limits-"));
    try {
      let hang = false;
      let finishRead!: (value: unknown) => void;
      const pendingRead = new Promise((done) => {
        finishRead = done;
      });
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => true,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        limits: {
          maxCallsPerWindow: 3,
          rateWindowMs: 60_000,
          // Generous enough that only the deliberately-parked call can trip it.
          // A tight budget (20ms) raced real disk I/O: reading the oversized
          // fixture sometimes took longer, so the size assertion below saw
          // "timed out" instead — flaky for reasons unrelated to the limits.
          callTimeoutMs: 250,
          maxResultBytes: 64,
        },
      });
      // Park the actual operation beyond the RPC deadline, then explicitly finish it.
      (bridge as any).workspaceReadText = async () =>
        hang ? pendingRead : { path: "big.txt", text: "x".repeat(4096) };

      bridge.registerIpc();
      const guest = fakeGuest(13);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["workspace.read"]) as any,
        workspaceRoot,
      );
      await bindBridgeGuest(13, { cwd: workspaceRoot, projectPath: workspaceRoot });
      const call = (path: string) =>
        panelGuestHandler()({ sender: guest }, "workspace.readText", { path }) as Promise<unknown>;

      // 1st call: result exceeds the 64-byte cap.
      await expect(call("big.txt")).rejects.toThrow(/result is too large/);
      // 2nd call: never settles → the timeout wrapper rejects.
      hang = true;
      await expect(call("small.txt")).rejects.toThrow(/timed out/);
      const mutate = () =>
        panelExecutionGate.mutate(
          (scope) => scope.appId === "demo" && scope.projectPath === realpathSync(workspaceRoot),
          async () => {},
        );
      await expect(mutate()).rejects.toThrow("正在提交");
      finishRead({ text: "finished after timeout" });
      await new Promise((done) => setTimeout(done, 0));
      await mutate();
      hang = false;
      // 3rd call: size again — proves a timeout did not consume the size check.
      await expect(call("big.txt")).rejects.toThrow(/result is too large/);
      // 4th call: over maxCallsPerWindow=3 → rate limited regardless of outcome.
      await expect(call("small.txt")).rejects.toThrow(/rate limit/);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("agent.submitPrompt accepts immediately instead of awaiting the agent", async () => {
    // Contract: the Host call returns as soon as the worker has been handed the
    // run. Completion arrives over the session stream, NOT this RPC — so a
    // long-running agent must never block or time out the Panel App call.
    let workerParams: Record<string, unknown> | undefined;
    let ownerClaim: { sessionId: string; webContentsId: number } | undefined;
    const neverSettles = new Promise<never>(() => undefined);
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async (_method: string, params: Record<string, unknown>) => {
            workerParams = params;
            return neverSettles; // agent still running when the Host call returns
          },
          claimSessionPanelOwner: (sessionId: string, webContentsId: number) => {
            ownerClaim = { sessionId, webContentsId };
          },
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: () => undefined,
        }) as any,
      limits: { callTimeoutMs: 50 },
    });
    bridge.registerIpc();
    const guest = fakeGuest(23);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(23);

    const accepted = (await panelGuestHandler()({ sender: guest }, "agent.submitPrompt", {
      prompt: "do the thing",
    })) as { accepted: boolean; clientMessageId: string };

    expect(accepted.accepted).toBe(true);
    // A stable, panel-scoped id is what makes the submission idempotent upstream.
    expect(accepted.clientMessageId).toStartWith("panel:");
    expect(workerParams?.task).toBe("do the thing");
    expect(ownerClaim).toEqual({ sessionId: "session-1", webContentsId: 1 });
  });

  test("agent.submitPrompt routes a Codex session to the external runtime only", async () => {
    let nativeRuns = 0;
    const starts: Array<Record<string, unknown>> = [];
    const sends: Array<{ sessionId: string; input: Record<string, unknown> }> = [];
    const neverSettles = new Promise<never>(() => undefined);
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async () => {
            nativeRuns += 1;
            return { ok: true };
          },
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: () => undefined,
        }) as any,
      externalRuntimeStartContext: resolveTestExternalRuntimeAuthority,
      getExternalRuntimeControl: () =>
        ({
          isCompatible: () => false,
          ensure: async (input: Record<string, unknown>) => {
            starts.push(input);
            return {};
          },
          send: (sessionId: string, input: Record<string, unknown>) => {
            sends.push({ sessionId, input });
            return neverSettles;
          },
        }) as any,
      externalRuntimeInitialContext: async () => "recent transcript",
    });
    bridge.registerIpc();
    const guest = fakeGuest(27);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(27, {
      // The runtime route is the project path (what the chat renderer sends),
      // not the permission-gated workspace cwd: without context.cwd the Panel
      // has no workspace cwd at all, and the route must still resolve.
      cwd: null,
      modelKey: "codex/gpt-5.6-sol",
      permissionMode: "acceptEdits",
      planMode: false,
      hasGoal: true,
    });

    const accepted = (await panelGuestHandler()({ sender: guest }, "agent.submitPrompt", {
      prompt: "full task",
      displayText: "short task",
    })) as { accepted: boolean };
    expect(accepted.accepted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(nativeRuns).toBe(0);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      kind: "codex",
      sessionId: "session-1",
      cwd: "/repo",
      model: "gpt-5.6-sol",
      modelKey: "codex/gpt-5.6-sol",
      permissionMode: "acceptEdits",
      hasGoal: true,
      initialContext: "recent transcript",
    });
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      sessionId: "session-1",
      input: {
        text: "full task",
        displayText: "【Dashboard】 short task",
      },
    });
  });

  test("a Codex startup failure is surfaced without falling back to the native worker", async () => {
    let nativeRuns = 0;
    const ingested: Array<{ sessionId: string; event: unknown }> = [];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async () => {
            nativeRuns += 1;
            return { ok: true };
          },
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: (sessionId: string, event: unknown) =>
            ingested.push({ sessionId, event }),
        }) as any,
      externalRuntimeStartContext: resolveTestExternalRuntimeAuthority,
      getExternalRuntimeControl: () =>
        ({
          isCompatible: () => false,
          ensure: async () => {
            throw new Error("Codex executable unavailable");
          },
          send: async () => ({ ok: true, streamed: true }),
        }) as any,
    });
    bridge.registerIpc();
    const guest = fakeGuest(28);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(28, { modelKey: "codex/gpt-5.6-sol" });

    const accepted = (await panelGuestHandler()({ sender: guest }, "agent.submitPrompt", {
      prompt: "run on Codex",
    })) as { accepted: boolean };
    expect(accepted.accepted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(nativeRuns).toBe(0);
    expect(ingested).toHaveLength(1);
    expect((ingested[0]!.event as { error: string }).error).toContain(
      "Codex executable unavailable",
    );
  });

  test("an external output failure frees the Panel submit slot without native fallback or duplicate error", async () => {
    let calls = 0;
    let nativeRuns = 0;
    const ingested: unknown[] = [];
    const inputs: Array<Record<string, unknown>> = [];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async () => {
            nativeRuns++;
            return { ok: true };
          },
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: (_sessionId: string, event: unknown) => ingested.push(event),
        }) as any,
      externalRuntimeStartContext: resolveTestExternalRuntimeAuthority,
      getExternalRuntimeControl: () =>
        ({
          isCompatible: () => true,
          send: async (_sessionId: string, input: Record<string, unknown>) => {
            inputs.push(input);
            calls++;
            return {
              ok: false,
              reason: "model_error",
              streamed: true,
              text: "Session output recovery is incomplete",
            };
          },
        }) as any,
    });
    bridge.registerIpc();
    const guest = fakeGuest(129);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(129, { modelKey: "codex/gpt-5.6-sol" });
    for (let index = 0; index < 2; index++) {
      const accepted = (await panelGuestHandler()({ sender: guest }, "agent.submitPrompt", {
        prompt: "actual consumer failure",
      })) as { accepted: boolean; clientMessageId: string };
      expect(accepted.accepted).toBe(true);
      expect(accepted.clientMessageId).toStartWith("panel:demo:");
      await new Promise((done) => setTimeout(done, 10));
    }
    expect(calls).toBe(2);
    expect(nativeRuns).toBe(0);
    expect(ingested).toEqual([]);
    expect(inputs[0]!.clientMessageId).not.toBe(inputs[1]!.clientMessageId);
  });

  test("a Panel turn reuses a compatible live Codex runtime without rebuilding handoff", async () => {
    let ensureCalls = 0;
    let handoffCalls = 0;
    let sendCalls = 0;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async () => ({ ok: true }),
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: () => undefined,
        }) as any,
      externalRuntimeStartContext: resolveTestExternalRuntimeAuthority,
      getExternalRuntimeControl: () =>
        ({
          isCompatible: () => true,
          ensure: async () => {
            ensureCalls += 1;
            return {};
          },
          send: async () => {
            sendCalls += 1;
            return { ok: true, reason: "completed", streamed: true };
          },
        }) as any,
      externalRuntimeInitialContext: async () => {
        handoffCalls += 1;
        return "unused";
      },
    });
    bridge.registerIpc();
    const guest = fakeGuest(29);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(29, { modelKey: "codex/gpt-5.6-sol" });

    await panelGuestHandler()({ sender: guest }, "agent.submitPrompt", { prompt: "continue" });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(sendCalls).toBe(1);
    expect(ensureCalls).toBe(0);
    expect(handoffCalls).toBe(0);
  });

  /** Submit one prompt from a panel bound with `execution`; what each executor and the Session got. */
  async function submitPromptWith(admitRun: AdmitRun, execution: Record<string, unknown>) {
    const runs: Record<string, unknown>[] = [];
    const starts: Record<string, unknown>[] = [];
    const events: Record<string, unknown>[] = [];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun,
      getAgentBridge: () =>
        ({
          requestWorker: async (_method: string, params: Record<string, unknown>) => {
            runs.push(params);
            return { ok: true };
          },
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: (_sessionId: string, event: any) => events.push(event),
        }) as any,
      externalRuntimeStartContext: resolveTestExternalRuntimeAuthority,
      getExternalRuntimeControl: () =>
        ({
          isCompatible: () => false,
          ensure: async (input: any) => {
            await input.authorize();
            starts.push(input);
          },
          send: async () => ({ ok: true }),
        }) as any,
    });
    bridge.registerIpc();
    const guest = fakeGuest(30);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(30, execution);
    await panelGuestHandler()({ sender: guest }, "agent.submitPrompt", { prompt: "go" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    return { runs, starts, events };
  }

  test.each([
    ["default", false],
    ["plan", true],
  ])(
    "agent.submitPrompt runs an existing Session with its own %s permission, model and effort",
    async (permissionMode, planMode) => {
      const { runs, starts } = await submitPromptWith(
        admitRunWith({ permission: permissionMode, model: "chosen", effort: "high" }),
        // What this window last showed.
        { permissionMode: "bypassPermissions", modelKey: "stale" },
      );
      expect(starts).toEqual([]);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ permissionMode, planMode, model: "chosen", effort: "high" });
    },
  );

  test("agent.submitPrompt keeps to the plan mode its window shows", async () => {
    const { runs } = await submitPromptWith(admitRunWith({ permission: "acceptEdits" }), {
      planMode: true,
    });
    expect(runs).toMatchObject([{ permissionMode: "acceptEdits", planMode: true }]);
  });

  test("agent.submitPrompt starts a new Session with what its composer shows", async () => {
    const planned = await submitPromptWith(admitRunWith(), { planMode: true, modelKey: "chosen" });
    expect(planned.runs).toMatchObject([
      { permissionMode: "plan", planMode: true, model: "chosen" },
    ]);
    const asking = await submitPromptWith(admitRunWith(), { permissionMode: "default" });
    expect(asking.runs).toMatchObject([{ permissionMode: "default", planMode: false }]);
  });

  test("agent.submitPrompt starts an external runtime with the Session's own permission", async () => {
    const model = "codex/gpt-5.6-sol";
    const stale = { permissionMode: "bypassPermissions", modelKey: model };
    const asking = await submitPromptWith(admitRunWith({ permission: "default", model }), stale);
    expect(asking.starts).toMatchObject([
      { modelKey: model, permissionMode: "default", planMode: false },
    ]);
    const planned = await submitPromptWith(admitRunWith({ permission: "plan", model }), stale);
    expect(planned.starts).toMatchObject([{ permissionMode: "default", planMode: true }]);
    expect([...asking.runs, ...planned.runs]).toEqual([]);
  });

  test("agent.submitPrompt sends nothing and says why when the Host refuses the turn", async () => {
    const external = "codex/gpt-5.6-sol";
    const refuse = async () => {
      throw new Error("会话设置已改变，请重新发送。");
    };
    const cases: [AdmitRun, string, RegExp][] = [
      [async () => refuse(), "chosen", /会话设置已改变/],
      [async () => refuse(), external, /会话设置已改变/],
      [admitRunWith({ model: "chosen" }, refuse), "chosen", /会话设置已改变/],
      [admitRunWith({ model: external }, refuse), external, /会话设置已改变/],
      // The Session moved to the other executor since this window showed it.
      [admitRunWith({ model: external }), "chosen", /模型已改变/],
      [admitRunWith({ model: "chosen" }), external, /模型已改变/],
    ];
    for (const [admitRun, modelKey, reason] of cases) {
      const { runs, starts, events } = await submitPromptWith(admitRun, { modelKey });
      expect([...runs, ...starts]).toEqual([]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "error", error: expect.stringMatching(reason) });
    }
  });

  test("agent.submitPrompt rejects a second submit while the first is in flight", async () => {
    // context.busy is pushed from the renderer, so it lags. Once submitPrompt
    // started returning as soon as the worker accepts, two rapid calls both saw
    // busy === false and both started a run. A binding-level in-flight
    // reservation has to close that window.
    let runsStarted = 0;
    const neverSettles = new Promise<never>(() => undefined);
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async () => {
            runsStarted += 1;
            return neverSettles;
          },
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: () => undefined,
        }) as any,
    });
    bridge.registerIpc();
    const guest = fakeGuest(25);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(25);
    const submit = () =>
      panelGuestHandler()({ sender: guest }, "agent.submitPrompt", {
        prompt: "go",
      }) as Promise<unknown>;

    const first = (await submit()) as { accepted: boolean };
    expect(first.accepted).toBe(true);
    await expect(submit()).rejects.toThrow(/busy/);
    expect(runsStarted).toBe(1);
  });

  test("agent.submitPrompt frees its in-flight slot after the worker fails", async () => {
    // The reservation must be released on the failure path too, or one dropped
    // request would wedge the panel into a permanent "session is busy".
    let runsStarted = 0;
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async () => {
            runsStarted += 1;
            return { ok: false, message: "worker exited" };
          },
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: () => undefined,
        }) as any,
    });
    bridge.registerIpc();
    const guest = fakeGuest(26);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(26);
    const submit = () =>
      panelGuestHandler()({ sender: guest }, "agent.submitPrompt", {
        prompt: "go",
      }) as Promise<unknown>;

    await submit();
    // Let the fire-and-forget continuation settle and release the slot.
    await new Promise((r) => setTimeout(r, 10));
    const second = (await submit()) as { accepted: boolean };
    expect(second.accepted).toBe(true);
    expect(runsStarted).toBe(2);
  });

  test("agent.submitPrompt reports a background worker failure into the session", async () => {
    // Because the Host call already returned, a later worker failure has only one
    // way to reach the user: an error event injected into the owning session.
    const ingested: Array<{ sessionId: string; event: unknown }> = [];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      admitRun: admitRunWith(),
      getAgentBridge: () =>
        ({
          requestWorker: async () => ({ ok: false, message: "worker exited" }),
          claimSessionPanelOwner: () => undefined,
          captureExternalOutputSource: captureMockOutputSource,
          ingestExternalEvent: (sessionId: string, event: unknown) =>
            ingested.push({ sessionId, event }),
        }) as any,
    });
    bridge.registerIpc();
    const guest = fakeGuest(24);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["context.session", "agent.submitPrompt"]) as any,
      "/repo",
    );
    await bindBridgeGuest(24);

    const accepted = (await panelGuestHandler()({ sender: guest }, "agent.submitPrompt", {
      prompt: "will fail",
    })) as { accepted: boolean };
    // Accepted even though the run fails — the failure is asynchronous.
    expect(accepted.accepted).toBe(true);

    // Let the fire-and-forget continuation run.
    await new Promise((r) => setTimeout(r, 10));
    expect(ingested).toHaveLength(1);
    expect((ingested[0]!.event as { type: string }).type).toBe("error");
    expect((ingested[0]!.event as { error: string }).error).toContain("worker exited");
  });

  test("returns read-only workspace metadata with a best-effort git branch", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cspanel-workspace-"));
    mkdirSync(join(workspaceRoot, ".git"), { recursive: true });
    writeFileSync(join(workspaceRoot, ".git", "HEAD"), "ref: refs/heads/feature/x\n");
    try {
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: (cwd) => cwd === workspaceRoot,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
      });
      bridge.registerIpc();
      const guest = fakeGuest(14);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["workspace.info"]) as any,
        workspaceRoot,
      );
      await bindBridgeGuest(14, {
        projectPath: workspaceRoot,
        cwd: workspaceRoot,
      });
      const info = await panelGuestHandler()({ sender: guest }, "workspace.info", {});
      expect(info).toEqual({
        name: basename(workspaceRoot),
        root: workspaceRoot,
        trusted: true,
        gitBranch: "feature/x",
      });
      writeFileSync(join(workspaceRoot, ".git", "HEAD"), "ref: refs/heads/unsafe\tbranch\n");
      expect(await panelGuestHandler()({ sender: guest }, "workspace.info", {})).toMatchObject({
        gitBranch: null,
      });
      writeFileSync(join(workspaceRoot, ".git", "HEAD"), "x".repeat(4 * 1024 + 1));
      expect(await panelGuestHandler()({ sender: guest }, "workspace.info", {})).toMatchObject({
        gitBranch: null,
      });
      if (process.platform !== "win32") {
        rmSync(join(workspaceRoot, ".git"), { recursive: true, force: true });
        mkdirSync(join(workspaceRoot, "git-metadata"));
        writeFileSync(
          join(workspaceRoot, "git-metadata", "HEAD"),
          "ref: refs/heads/should-not-leak\n",
        );
        symlinkSync("git-metadata", join(workspaceRoot, ".git"));
        expect(await panelGuestHandler()({ sender: guest }, "workspace.info", {})).toMatchObject({
          gitBranch: null,
        });
      }
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("reads, lists, and atomically writes allowlisted files in a trusted workspace", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cspanel-files-"));
    try {
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: (cwd) => cwd === workspaceRoot,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
        limits: { maxCallsPerWindow: 50 },
      });
      bridge.registerIpc();
      const guest = fakeGuest(18);
      const printOptions: unknown[] = [];
      (guest as any).printToPDF = async (options: unknown) => {
        printOptions.push(options);
        return Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii");
      };
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "workspace.read", "workspace.write"]) as any,
        workspaceRoot,
      );
      await bindBridgeGuest(18, {
        projectPath: workspaceRoot,
        cwd: workspaceRoot,
      });
      const call = (method: string, params: unknown) =>
        panelGuestHandler()({ sender: guest }, method, params) as Promise<any>;

      const created = await call("workspace.writeText", {
        path: "designs/home.codesign.json",
        content: '{"version":1}\n',
        expectedModifiedAt: null,
      });
      expect(created.path).toBe("designs/home.codesign.json");
      expect(created.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
      const exported = await call("workspace.exportPdf", {
        path: "career-data/resumes/base-resume.pdf",
        expectedModifiedAt: null,
      });
      expect(exported).toMatchObject({
        path: "career-data/resumes/base-resume.pdf",
        size: 35,
      });
      expect(printOptions).toEqual([
        {
          pageSize: "A4",
          printBackground: true,
          preferCSSPageSize: true,
          displayHeaderFooter: false,
          generateTaggedPDF: true,
          generateDocumentOutline: true,
        },
      ]);
      expect(
        readFileSync(join(workspaceRoot, "career-data", "resumes", "base-resume.pdf"))
          .subarray(0, 5)
          .toString("ascii"),
      ).toBe("%PDF-");
      expect(
        await call("workspace.openPath", {
          path: "career-data/resumes/base-resume.pdf",
        }),
      ).toBe(true);
      expect(panelAppElectronMock.openedPaths).toEqual([
        realpathSync(join(workspaceRoot, "career-data", "resumes", "base-resume.pdf")),
      ]);
      expect(
        await call("workspace.revealPath", {
          path: "career-data/resumes/base-resume.pdf",
        }),
      ).toBe(true);
      expect(panelAppElectronMock.revealedPaths).toEqual([
        realpathSync(join(workspaceRoot, "career-data", "resumes", "base-resume.pdf")),
      ]);
      await expect(
        call("workspace.exportPdf", {
          path: "career-data/resumes/base-resume.pdf",
        }),
      ).rejects.toThrow(/prevent blind overwrites/);
      await expect(
        call("workspace.exportPdf", {
          path: "career-data/resumes/base-resume.txt",
          expectedModifiedAt: null,
        }),
      ).rejects.toThrow(/requires a \.pdf path/);
      await expect(
        call("workspace.exportPdf", {
          path: "career-data/resumes/base-resume.pdf",
          expectedModifiedAt: null,
        }),
      ).rejects.toThrow(/changed since it was opened/);
      if (process.platform !== "win32") {
        for (const name of ["unsafe:name.json", "unsafe\\name.json", "unsafe\nname.json"]) {
          writeFileSync(join(workspaceRoot, "designs", name), "{}\n");
        }
      }
      const listing = await call("workspace.list", { path: "designs" });
      expect(listing.entries).toEqual([
        expect.objectContaining({
          name: "home.codesign.json",
          kind: "file",
        }),
      ]);
      if (process.platform !== "win32") {
        const safeNames = listing.entries.map((entry: { name: string }) => entry.name);
        expect(safeNames).not.toContain("unsafe:name.json");
        expect(safeNames).not.toContain("unsafe\\name.json");
        expect(safeNames).not.toContain("unsafe\nname.json");
      }
      const opened = await call("workspace.readText", {
        path: "designs/home.codesign.json",
      });
      expect(opened.content).toBe('{"version":1}\n');
      expect(opened.revision).toBe(created.revision);
      await expect(
        call("workspace.writeText", {
          path: "designs/home.codesign.json",
          content: '{"version":"blind"}\n',
        }),
      ).rejects.toThrow(/prevent blind overwrites/);

      const largeContent = "x".repeat(70 * 1024);
      await call("workspace.writeText", {
        path: "designs/large.json",
        content: largeContent,
        expectedModifiedAt: null,
      });
      expect((await call("workspace.readText", { path: "designs/large.json" })).content).toBe(
        largeContent,
      );

      const heavilyEscapedContent = '"'.repeat(300 * 1024);
      await call("workspace.writeText", {
        path: "designs/escaped.json",
        content: heavilyEscapedContent,
        expectedModifiedAt: null,
      });
      expect((await call("workspace.readText", { path: "designs/escaped.json" })).content).toBe(
        heavilyEscapedContent,
      );

      for (let index = 0; index < 205; index += 1) {
        writeFileSync(
          join(workspaceRoot, "designs", `ignored-${index.toString().padStart(3, "0")}.png`),
          "",
        );
      }
      writeFileSync(join(workspaceRoot, "designs", "z-visible.json"), "{}\n");
      expect(
        (await call("workspace.list", { path: "designs" })).entries.some(
          (entry: { name: string }) => entry.name === "z-visible.json",
        ),
      ).toBe(true);

      mkdirSync(join(workspaceRoot, "many"));
      for (let index = 0; index < 205; index += 1) {
        writeFileSync(join(workspaceRoot, "many", `${index.toString().padStart(3, "0")}.txt`), "");
      }
      const boundedListing = await call("workspace.list", { path: "many" });
      expect(boundedListing.entries).toHaveLength(200);
      expect(boundedListing.truncated).toBe(true);

      if (process.platform !== "win32") {
        const escapedDirectory = '"'.repeat(240);
        mkdirSync(join(workspaceRoot, escapedDirectory));
        for (let index = 0; index < 200; index += 1) {
          const escapedName = `${'"'.repeat(240)}${index.toString().padStart(3, "0")}.txt`;
          writeFileSync(join(workspaceRoot, escapedDirectory, escapedName), "");
        }
        const escapedListing = await call("workspace.list", { path: escapedDirectory });
        expect(escapedListing.entries).toHaveLength(200);
        expect(JSON.stringify(escapedListing).length).toBeGreaterThan(256 * 1024);
      }

      chmodSync(join(workspaceRoot, "designs", "home.codesign.json"), 0o600);
      await call("workspace.writeText", {
        path: "designs/home.codesign.json",
        content: '{"version":2}\n',
        expectedRevision: created.revision,
      });
      if (process.platform !== "win32") {
        expect(statSync(join(workspaceRoot, "designs", "home.codesign.json")).mode & 0o777).toBe(
          0o600,
        );
      }
      await expect(
        call("workspace.writeText", {
          path: "designs/home.codesign.json",
          content: '{"version":3}\n',
          expectedRevision: created.revision,
        }),
      ).rejects.toThrow(/changed since it was opened/);
      await expect(
        call("workspace.writeText", {
          path: "designs/home.codesign.json",
          content: '{"version":3}\n',
          expectedRevision: "not-a-revision",
        }),
      ).rejects.toThrow(/sha256 revision/);

      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          call("workspace.writeText", {
            path: `reports/concurrent/result-${index}.json`,
            content: `${index}\n`,
            expectedModifiedAt: null,
          }),
        ),
      );
      expect((await call("workspace.list", { path: "reports/concurrent" })).entries).toHaveLength(
        12,
      );

      const competingCreates = await Promise.allSettled([
        call("workspace.writeText", {
          path: "reports/concurrent/same-target.json",
          content: "left\n",
          expectedModifiedAt: null,
        }),
        call("workspace.writeText", {
          path: "reports/concurrent/same-target.json",
          content: "right\n",
          expectedModifiedAt: null,
        }),
      ]);
      expect(competingCreates.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(competingCreates.filter((result) => result.status === "rejected")).toHaveLength(1);
      expect(
        ["left\n", "right\n"].includes(
          (
            await call("workspace.readText", {
              path: "reports/concurrent/same-target.json",
            })
          ).content,
        ),
      ).toBe(true);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("media workspace import checks trust for its actual worktree cwd", async () => {
    const projectPath = mkdtempSync(join(tmpdir(), "cspanel-media-trust-"));
    const worktreePath = join(projectPath, "worktree");
    mkdirSync(worktreePath);
    mkdirSync(join(projectPath, ".git"));
    writeFileSync(
      join(worktreePath, ".git"),
      `gitdir: ${join(projectPath, ".git", "worktrees", "test")}\n`,
    );
    try {
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: (cwd) => cwd === projectPath,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
      });
      bridge.registerIpc();
      const guest = fakeGuest(91);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "workspace.read", "media"]) as any,
        projectPath,
      );
      await bindBridgeGuest(91, { projectPath, cwd: worktreePath });
      await expect(
        panelGuestHandler()({ sender: guest }, "media.import", {
          paths: ["video.mp4"],
        }),
      ).rejects.toThrow("trusted workspace");
      await bridge.shutdownMedia();
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  test("keeps workspace read and write permissions independent", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cspanel-file-permissions-"));
    writeFileSync(join(workspaceRoot, "readable.json"), "{}\n");
    try {
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: (cwd) => cwd === workspaceRoot,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
      });
      bridge.registerIpc();
      const readGuest = fakeGuest(21);
      bridge.registerGuest(
        readGuest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "workspace.read"]) as any,
        workspaceRoot,
      );
      await bindBridgeGuest(21, {
        projectPath: workspaceRoot,
        cwd: workspaceRoot,
      });
      expect(
        await panelGuestHandler()({ sender: readGuest }, "workspace.readText", {
          path: "readable.json",
        }),
      ).toMatchObject({ content: "{}\n" });
      await expect(
        panelGuestHandler()({ sender: readGuest }, "workspace.writeText", {
          path: "denied.json",
          content: "{}\n",
        }),
      ).rejects.toThrow(/workspace.write/);
      await expect(
        panelGuestHandler()({ sender: readGuest }, "workspace.exportPdf", {
          path: "denied.pdf",
          expectedModifiedAt: null,
        }),
      ).rejects.toThrow(/workspace.write/);

      const writeGuest = fakeGuest(22);
      bridge.registerGuest(
        writeGuest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "workspace.write"]) as any,
        workspaceRoot,
      );
      await bindBridgeGuest(22, {
        projectPath: workspaceRoot,
        cwd: workspaceRoot,
      });
      await expect(
        panelGuestHandler()({ sender: writeGuest }, "workspace.readText", {
          path: "readable.json",
        }),
      ).rejects.toThrow(/workspace.read/);
      expect(
        await panelGuestHandler()({ sender: writeGuest }, "workspace.writeText", {
          path: "writable.json",
          content: "{}\n",
          expectedModifiedAt: null,
        }),
      ).toMatchObject({ path: "writable.json" });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("rejects traversing, hidden, binary, symlink, and untrusted workspace paths", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "cspanel-files-safe-"));
    const outside = join(workspaceRoot, "..", `cspanel-outside-${process.pid}.json`);
    writeFileSync(outside, '{"secret":true}');
    writeFileSync(join(workspaceRoot, "invalid.json"), Buffer.from([0xff, 0xfe]));
    symlinkSync(outside, join(workspaceRoot, "linked.json"));
    mkdirSync(join(workspaceRoot, ".private"));
    writeFileSync(join(workspaceRoot, ".private", "secret.txt"), "inside secret");
    symlinkSync(join(workspaceRoot, ".private", "secret.txt"), join(workspaceRoot, "alias.txt"));
    mkdirSync(join(workspaceRoot, "visible-directory"));
    writeFileSync(join(workspaceRoot, "visible-directory", "safe.txt"), "safe");
    symlinkSync(join(workspaceRoot, "visible-directory"), join(workspaceRoot, "alias-directory"));
    try {
      const bridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: (cwd) => cwd === workspaceRoot,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
      });
      bridge.registerIpc();
      const guest = fakeGuest(19);
      bridge.registerGuest(
        guest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "workspace.read", "workspace.write"]) as any,
        workspaceRoot,
      );
      await bindBridgeGuest(19, {
        projectPath: workspaceRoot,
        cwd: workspaceRoot,
      });
      const call = (method: string, params: unknown) =>
        panelGuestHandler()({ sender: guest }, method, params) as Promise<unknown>;

      await expect(call("workspace.readText", { path: "../secret.json" })).rejects.toThrow(
        /safe relative/,
      );
      await expect(call("workspace.readText", { path: "C:/secret.json" })).rejects.toThrow(
        /safe relative/,
      );
      await expect(call("workspace.readText", { path: "C:secret.json" })).rejects.toThrow(
        /safe relative/,
      );
      await expect(call("workspace.readText", { path: "CON.txt" })).rejects.toThrow(
        /safe relative/,
      );
      await expect(call("workspace.readText", { path: "designs/AUX.data.json" })).rejects.toThrow(
        /safe relative/,
      );
      await expect(
        call("workspace.readText", { path: "designs/trailing./file.json" }),
      ).rejects.toThrow(/safe relative/);
      await expect(
        call("workspace.readText", { path: "designs/trailing /file.json" }),
      ).rejects.toThrow(/safe relative/);
      await expect(call("workspace.readText", { path: ".env" })).rejects.toThrow(/safe relative/);
      await expect(
        call("workspace.readText", { path: "NODE_MODULES/secret.json" }),
      ).rejects.toThrow(/safe relative/);
      await expect(call("workspace.readText", { path: "line\nbreak.json" })).rejects.toThrow(
        /safe relative/,
      );
      await expect(call("workspace.readText", { path: "image.png" })).rejects.toThrow(/file type/);
      await expect(call("workspace.readText", { path: "invalid.json" })).rejects.toThrow(/UTF-8/);
      await expect(call("workspace.readText", { path: "linked.json" })).rejects.toThrow(
        /symbolic link/,
      );
      await expect(call("workspace.readText", { path: "alias.txt" })).rejects.toThrow(
        /symbolic link/,
      );
      await expect(call("workspace.list", { path: "alias-directory" })).rejects.toThrow(
        /symbolic link/,
      );
      await expect(
        call("workspace.writeText", {
          path: "linked.json",
          content: "{}\n",
          expectedModifiedAt: null,
        }),
      ).rejects.toThrow(/regular file/);

      const untrustedBridge = new PanelAppBridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => false,
        isPanelAppBound: () => true,
        getAgentBridge: () => null,
      });
      untrustedBridge.registerIpc();
      const untrustedGuest = fakeGuest(20);
      untrustedBridge.registerGuest(
        untrustedGuest as any,
        panelAppElectronMock.ownerWindow as any,
        bridgeResource(["context.workspace", "workspace.read"]) as any,
        workspaceRoot,
      );
      await bindBridgeGuest(20, {
        projectPath: workspaceRoot,
        cwd: workspaceRoot,
      });
      await expect(
        panelGuestHandler()({ sender: untrustedGuest }, "workspace.readText", {
          path: "safe.json",
        }),
      ).rejects.toThrow(/trusted workspace/);
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });

  test("sends title-prefixed system notifications under a dedicated per-window cap", async () => {
    const shown: { title: string; body: string }[] = [];
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: () => true,
      getAgentBridge: () => null,
      showNotification: (notification) => {
        shown.push(notification);
        return true;
      },
      limits: { maxNotificationsPerWindow: 2, rateWindowMs: 60_000 },
    });
    bridge.registerIpc();
    const guest = fakeGuest(15);
    bridge.registerGuest(
      guest as any,
      panelAppElectronMock.ownerWindow as any,
      bridgeResource(["notifications.send"]) as any,
      "/repo",
    );
    await bindBridgeGuest(15);
    const call = (params: unknown) =>
      panelGuestHandler()({ sender: guest }, "notifications.send", params) as Promise<unknown>;

    expect(await call({ body: "build finished" })).toBe(true);
    expect(await call({ title: "CI", body: "build finished" })).toBe(true);
    // The panel title always prefixes the notification: no app impersonation.
    expect(shown).toEqual([
      { title: "Dashboard", body: "build finished" },
      { title: "Dashboard: CI", body: "build finished" },
    ]);
    await expect(call({ body: "third" })).rejects.toThrow(/notification limit/);
    await expect(call({ body: "" })).rejects.toThrow(/non-empty body/);
  });
});

describeIsolated("Desktop project package variants", () => {
  test("project-scoped pages and native jobs remain consistent with paired HTTP", async () => {
    const core = await import("@cjhyy/code-shell-core");
    const { createHash } = await import("node:crypto");
    const { createServer } = await import("node:http");
    const { createPanelHttp } = await import("../../server/src/panels/http.js");
    const {
      listPanelAppsForProjects,
      listPanelApps,
      listPanelAppExtensions,
      isPanelAppBoundToProject,
    } = await import("../src/main/panel-apps-service.js");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "desktop-package-variants-")));
    const previousHome = process.env.HOME,
      previousData = panelAppElectronMock.userDataPath;
    process.env.HOME = join(root, "home");
    panelAppElectronMock.userDataPath = join(root, "data");
    // Bind this private fixture to the runner's patched Node. Desktop's normal
    // user-bin/Homebrew discovery must not select an unrelated machine runtime.
    const { resolvePanelExecutable } = await import("../../server/src/panels/process-service.js");
    const fixtureNode = await resolvePanelExecutable("node");
    if (!fixtureNode) throw new Error("Paired native receipt fixture requires safe runner Node");
    mkdirSync(join(panelAppElectronMock.userDataPath, "bin"), { recursive: true });
    symlinkSync(fixtureNode, join(panelAppElectronMock.userDataPath, "bin", "node"));
    const source = join(root, "source"),
      a = join(root, "a"),
      b = join(root, "b");
    for (const path of [a, b, join(source, "app/tools"), join(source, ".codeshell-panel")])
      mkdirSync(path, { recursive: true });
    const bridge = new PanelAppBridge({
      isTrustedHost: () => true,
      isWorkspaceTrusted: () => true,
      isPanelAppBound: isPanelAppBoundToProject,
      getAgentBridge: () => null,
    });
    bridge.registerIpc();
    const phone = createPanelHttp({
      isWorkspaceTrusted: (path) => path === b,
      cwd: b,
      dataDir: panelAppElectronMock.userDataPath,
      host: "desktop",
      projectPackages: true,
      sharedToolJobs: bridge.sharedToolJobs(),
      ownerId: async () => "phone",
      isAuthorized: async () => true,
    });
    const server = createServer((request, response) => {
      void (async () =>
        (await phone.handleAssets(request, response)) || phone.handle(request, response))()
        .then((handled) => {
          if (!handled) response.writeHead(404).end();
        })
        .catch(() => response.writeHead(500).end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const request = (path: string, body?: unknown) =>
      fetch(url + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { origin: url, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    async function install(version: string, overwrite = false) {
      const script = `process.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({type:"result",result:{version:${JSON.stringify(version)}}})));`;
      writeFileSync(join(source, "app/index.html"), `<h1>Package ${version}</h1>`);
      writeFileSync(join(source, "app/tools/version.mjs"), script);
      writeFileSync(
        join(source, ".codeshell-panel/panel.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "demo",
          title: { default: "Demo " + version },
          version,
          entry: "app/index.html",
          icon: "panel",
          placement: "right-dock",
          singleton: true,
          permissions: ["context.workspace", "storage", "process", "resources"],
          nativeEntries: {
            version: {
              entry: "app/tools/version.mjs",
              sha256: createHash("sha256").update(script).digest("hex"),
            },
          },
        }),
      );
      const input = { kind: "dir" as const, path: source };
      const preview = await core.previewLocalPanelApp(input);
      return core.installReviewedLocalPanelApp(
        input,
        preview.reviewToken,
        new Date().toISOString(),
        { overwrite },
      );
    }
    function pin(project: string, installed: Awaited<ReturnType<typeof install>>) {
      new core.SettingsManager(project, "full").mutateSettingsForScope(
        "project",
        project,
        (settings) => {
          settings.panelAppBindings = [installed.id];
          settings.panelAppPins = {
            [installed.id]: {
              version: installed.version,
              packageDigest: installed.packageDigest,
              // A pin holds only if chosen after the latest catalog install.
              pinnedAt: new Date(
                Math.max(Date.now(), (core.installedPanelAppUpdatedAt(installed.id) ?? 0) + 1),
              ).toISOString(),
            },
          };
        },
      );
    }
    try {
      const one = await install("1.0.0");
      pin(a, one);
      pin(b, one);
      const initial = await listPanelAppsForProjects([a, b], "en");
      expect(initial.descriptors).toHaveLength(1);
      expect(initial.descriptors[0]!.projectPaths?.sort()).toEqual([a, b]);
      const preparedA = await api.preparePanelApp("panel-app:demo", a);
      const readerA = panelAppElectronMock.protocolHandler!;
      // A transient package read must not publish a partial catalog or change
      // the revision of a page whose verified package is still selected.
      const fsPromises = await import("node:fs/promises");
      const selectedRoot = api.validatePanelAppEntryUrl(preparedA.src)!.root;
      for (const [fault, failedPath] of [
        ["stat", join(selectedRoot, ".codeshell-panel/panel.json")],
        ["realpath", selectedRoot],
        ["open", join(process.env.HOME!, ".code-shell/panel-apps/installed.json")],
      ] as const) {
        const original = fsPromises[fault];
        let failed = false;
        const injected = spyOn(fsPromises, fault).mockImplementation((...args: any[]) => {
          const target = String(args[0]);
          if (!failed && target === failedPath) {
            failed = true;
            return Promise.reject(
              Object.assign(new Error("transient package read"), { code: "EIO" }),
            );
          }
          return (original as any)(...args);
        });
        try {
          await expect(listPanelApps(a, "en")).rejects.toThrow();
          expect(failed).toBe(true);
        } finally {
          injected.mockRestore();
        }
        expect(api.validatePanelAppEntryUrl(preparedA.src)!.projectPaths).toContain(a);
        expect(await (await readerA(new Request(preparedA.src))).text()).toContain("Package 1.0.0");
      }
      const guestA = fakeGuest(4801),
        guestB = fakeGuest(4802);
      bridge.registerGuest(
        guestA as any,
        panelAppElectronMock.ownerWindow as any,
        api.validatePanelAppEntryUrl(preparedA.src)!,
        a,
      );
      await bindBridgeGuest(4801, { projectPath: a, cwd: a });
      const preparedB = await api.preparePanelApp("panel-app:demo", b);
      const readerB = panelAppElectronMock.protocolHandler!;
      bridge.registerGuest(
        guestB as any,
        panelAppElectronMock.ownerWindow as any,
        api.validatePanelAppEntryUrl(preparedB.src)!,
        b,
      );
      await bindBridgeGuest(4802, { projectPath: b, cwd: b });
      const two = await install("2.0.0", true);
      // The update supersedes both pins; B rolls back before anything reads it.
      pin(b, one);
      pin(a, two);
      // Pin changes revoke the old A guest before a renderer/protocol refresh.
      await expect(
        panelGuestHandler()({ sender: guestA }, "storage.get", { key: "test" }),
      ).rejects.toThrow(/no longer bound/);
      expect((await readerA(new Request(preparedA.src))).status).toBe(403);
      expect(await (await readerB(new Request(preparedB.src))).text()).toContain("Package 1.0.0");
      const variants = await listPanelAppsForProjects([a, b], "en");
      expect(variants.descriptors.map((item) => item.version).sort()).toEqual(["1.0.0", "2.0.0"]);
      expect(new Set(variants.descriptors.map((item) => item.id)).size).toBe(1);
      expect(new Set(variants.descriptors.map((item) => item.hostId)).size).toBe(2);
      expect((await listPanelAppExtensions(a, "en"))[0]?.version).toBe("2.0.0");
      expect((await listPanelAppExtensions(b, "en"))[0]?.version).toBe("1.0.0");
      await listPanelApps(a, "en");
      // A single-window refresh keeps the other window's selected resources.
      expect(await (await readerB(new Request(preparedB.src))).text()).toContain("Package 1.0.0");
      const nextA = await api.preparePanelApp("panel-app:demo", a);
      expect(
        await (await panelAppElectronMock.protocolHandler!(new Request(nextA.src))).text(),
      ).toContain("Package 2.0.0");
      expect(
        api.preparedPanelAppPartitionProjectPath(
          initial.descriptors[0]!.hostId,
          preparedA.partition,
        ),
      ).toBeNull();
      expect(
        api.preparedPanelAppPartitionProjectPath(
          initial.descriptors[0]!.hostId,
          preparedB.partition,
        ),
      ).toBe(b);
      await expect(api.preparePanelApp("panel-app:demo", join(root, "unknown"))).rejects.toThrow();

      const selectedA = (await core.listProjectPanelApps(a))[0]!,
        selectedB = (await core.listProjectPanelApps(b))[0]!;
      const shared = bridge.sharedToolJobs();
      await expect(shared.bind(selectedA, b)).rejects.toThrow(/package changed/);
      const coordinatorA = await shared.bind(selectedA, a),
        coordinatorB = await shared.bind(selectedB, b);
      const jobA = await coordinatorA.start({
        entry: { name: "version", sha256: selectedA.nativeEntries!.version!.sha256 },
        input: { request: {} },
        recovery: "retry",
        requestKey: "desktop-project-a-version",
      });
      const jobB = await panelGuestHandler()({ sender: guestB }, "tasks.start", {
        entry: "version",
        input: { request: {} },
        recovery: "retry",
        requestKey: "desktop-project-b-version",
      });
      for (const [coordinator, job, version, requestKey] of [
        [coordinatorA, jobA, "2.0.0", "desktop-project-a-version"],
        [coordinatorB, jobB, "1.0.0", "desktop-project-b-version"],
      ] as const) {
        let current = await coordinator.get(job.id);
        const deadline = Date.now() + 8000;
        while (["queued", "running"].includes(current.status) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          current = await coordinator.get(job.id);
        }
        if (current.status !== "succeeded") {
          // Native fixture has no credentials; emit only terminal metadata, never
          // task input, stdout or package paths, to make CI execution failures actionable.
          throw new Error(
            `Native version receipt: ${JSON.stringify({
              status: current.status,
              attempt: current.attempt,
              sequence: current.sequence,
              error: current.error,
              expectedVersion: version,
            })}`,
          );
        }
        expect(current).toMatchObject({ status: "succeeded", requestKey, result: { version } });
        expect(await coordinator.find(requestKey)).toMatchObject({ id: job.id, requestKey });
      }
      const phoneCatalog = await (await request("/api/v1/panels")).json();
      expect(phoneCatalog.panels[0].version).toBe("1.0.0");
      const response = await request("/api/v1/panels/runtime/prepare", {
        appId: "demo",
        revision: phoneCatalog.panels[0].revision,
      });
      expect(response.status).toBe(200);
      const preparedPhone = await response.json();
      expect(
        await (await fetch(url + preparedPhone.src, { headers: { origin: "null" } })).text(),
      ).toContain("Package 1.0.0");
      const result = await request(`/api/v1/panels/runtime/${preparedPhone.instanceId}/call`, {
        method: "tasks.get",
        params: { id: jobB.id },
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({
        id: jobB.id,
        status: "succeeded",
        requestKey: "desktop-project-b-version",
        result: { version: "1.0.0" },
      });
      writeFileSync(join(a, ".code-shell/settings.json"), '{"panelAppPins":null}');
      const remaining = await listPanelAppsForProjects([a, b], "en");
      expect(remaining.descriptors).toHaveLength(1);
      expect(remaining.descriptors[0]!.projectPaths).toEqual([b]);
      await expect(api.preparePanelApp("panel-app:demo", a)).rejects.toThrow();
      expect(await (await readerB(new Request(preparedB.src))).text()).toContain("Package 1.0.0");
    } finally {
      await phone.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await bridge.shutdownMedia();
      api.replacePanelAppResources([]);
      api.setPanelAppResourceAuthorizer(undefined);
      panelAppElectronMock.ipcHandlers.clear();
      panelAppElectronMock.userDataPath = previousData;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);
});
