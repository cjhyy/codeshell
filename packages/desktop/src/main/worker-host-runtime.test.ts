import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentServer,
  ChatSessionManager,
  createInProcessTransport,
  type Engine,
} from "@cjhyy/code-shell-core";
import { getInteractiveApprovalBackend } from "@cjhyy/code-shell-core/internal";
import { createDesktopWorkerHost, type DesktopWorkerHostHandlers } from "./worker-host-runtime.js";
import { createNativePluginHostCapabilities } from "./native-plugin-host-capabilities.js";
import { parseWorkerLine } from "./worker-line.js";

const hosts: ReturnType<typeof createDesktopWorkerHost>[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.runtime.stop();
});

type Route = Exclude<keyof DesktopWorkerHostHandlers, "sendLine">;

function fixture() {
  const handled: { route: Route; line: string }[] = [];
  const workerReplies: string[] = [];
  const clientLines: string[] = [];
  const route = (name: Route) => (line: string) => {
    handled.push({ route: name, line });
    return true;
  };
  const host = createDesktopWorkerHost({
    operationBatch: route("operationBatch"),
    credentials: route("credentials"),
    browser: route("browser"),
    credentialCookie: route("credentialCookie"),
    workspace: route("workspace"),
    panel: route("panel"),
    hostAction: route("hostAction"),
    automation: route("automation"),
    pluginCapability: route("pluginCapability"),
    sendLine: (line) => workerReplies.push(line),
  });
  hosts.push(host);
  return {
    host,
    handled,
    workerReplies,
    clientLines,
    deliver(line: string) {
      // AgentBridge forwards only lines the production adapter did not consume.
      const intercepted = host.intercept(line);
      if (!intercepted) clientLines.push(line);
      return intercepted;
    },
  };
}

function approval(toolName: string, args: Record<string, unknown> = {}) {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: "agent/approvalRequest",
    params: {
      sessionId: "desktop-session",
      requestId: "private-worker-request",
      connectionId: "desktop-connection",
      generation: 7,
      request: { toolName, args },
    },
  });
}

describe("Desktop worker Host adapter", () => {
  test.each(["withdrawal", "worker exit", "host disconnect"])(
    "%s stops an outstanding plugin schedule and replay cannot dispatch it again",
    async (reason) => {
      const replies: unknown[] = [];
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let calls = 0;
      let writes = 0;
      let withdrawn = false;
      const route = createNativePluginHostCapabilities(
        (line) => replies.push(JSON.parse(line)),
        () => 1,
        {
          authorize: () => true,
          load: async () => ({
            showSystemNotification: () => false,
            openExternal: async () => {},
            showItemInFolder: () => {},
            automation: async (_request, assertCurrent, signal) => {
              calls++;
              signal?.addEventListener("abort", () => {
                withdrawn = true;
              });
              started.resolve();
              await release.promise;
              if (reason === "host disconnect" && calls === 1) throw Error("connection closed");
              assertCurrent();
              writes++;
              return {};
            },
          }),
        },
      );
      const requestId = "native-plugin-capability-" + "a".repeat(36);
      const deliver = (params: unknown, id?: string) => {
        const line = JSON.stringify({ jsonrpc: "2.0", method: "desktop/capability", params, id });
        expect(route(line, parseWorkerLine(line))).toBe(true);
      };
      const params = {
        action: "call",
        capability: "automations",
        method: "create",
        installKey: "fixture@local",
        sessionId: "fixture",
        digest: "a".repeat(64),
        expiresAtMs: Date.now() + 3000,
        input: { name: "Fixture", schedule: "1h", prompt: "Fixture" },
      };
      deliver(params, requestId);
      await started.promise;
      if (reason === "withdrawal") {
        deliver({ action: "cancel", requestId });
        deliver({ action: "cancel", requestId });
      } else if (reason === "worker exit") route.workerExited();
      release.resolve();
      await new Promise((done) => setImmediate(done));
      deliver(params, requestId);
      await new Promise((done) => setImmediate(done));
      expect({ calls, writes, withdrawn }).toEqual({ calls: 1, writes: 0, withdrawn: true });
      expect(replies[0]).toMatchObject({
        error: { message: reason === "host disconnect" ? "OPERATION_FAILED" : "CANCELLED" },
      });
      expect(replies[1]).toMatchObject({ error: { message: "CANCELLED" } });
    },
  );

  test("plugin notices recheck the live grant and Worker generation before delivery", async () => {
    const notices: unknown[] = [];
    const replies: Array<{ result?: boolean; error?: { message: string } }> = [];
    let granted = true;
    let generation = 1;
    const route = createNativePluginHostCapabilities(
      (line) => replies.push(JSON.parse(line)),
      () => generation,
      {
        authorize: () => granted,
        load: async () => ({
          showSystemNotification(input) {
            notices.push(input);
            return true;
          },
          openExternal: async () => {
            throw new Error("Unexpected URL");
          },
          showItemInFolder: () => {
            throw new Error("Unexpected Finder action");
          },
        }),
      },
    );
    const invoke = (number: number, title = "Fixture") => {
      const line = JSON.stringify({
        jsonrpc: "2.0",
        id: `native-plugin-capability-${number.toString(16).padStart(36, "0")}`,
        method: "desktop/capability",
        params: {
          action: "call",
          capability: "notifications",
          method: "send",
          installKey: "fixture@local",
          digest: "f".repeat(64),
          input: { title },
          expiresAtMs: Date.now() + 1_000,
        },
      });
      expect(route(line, parseWorkerLine(line))).toBe(true);
    };
    invoke(1);
    granted = false;
    await new Promise((done) => setImmediate(done));
    expect(replies.at(-1)?.error?.message).toBe("PERMISSION_DENIED");
    granted = true;
    invoke(2);
    ++generation;
    await new Promise((done) => setImmediate(done));
    expect(replies).toHaveLength(1);
    expect(notices).toHaveLength(0);
    invoke(3, "invalid\ntitle");
    expect(replies.at(-1)?.error?.message).toBe("INVALID_ARGUMENT");
    for (let number = 4; number <= 34; number++) invoke(number);
    await new Promise((done) => setImmediate(done));
    expect(notices).toHaveLength(30);
    expect(replies.filter((reply) => reply.result === true)).toHaveLength(30);
    expect(notices[0]).toMatchObject({ title: "Fixture", subtitle: "fixture@local" });
    expect(replies.filter((reply) => reply.error?.message === "RATE_LIMITED")).toHaveLength(1);
  });

  test("plugin external effects require a Session and reject changed paths at the Desktop boundary", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "plugin-host-path-"));
    try {
      const root = realpathSync(scratch);
      const owned = join(root, "owned.txt");
      const other = join(root, "other.txt");
      writeFileSync(owned, "first local fixture");
      writeFileSync(other, "second local fixture");
      const urls: string[] = [],
        paths: string[] = [];
      const replies: Array<{ result?: unknown; error?: { message: string } }> = [];
      const route = createNativePluginHostCapabilities(
        (line) => replies.push(JSON.parse(line)),
        () => 1,
        {
          authorize: (_key, _digest, capability) => capability === "external",
          load: async () => ({
            showSystemNotification: () => false,
            openExternal: async (url) => {
              urls.push(url);
            },
            showItemInFolder: (path) => {
              paths.push(path);
            },
          }),
        },
      );
      function invoke(id: number, overrides: Record<string, unknown>) {
        const line = JSON.stringify({
          jsonrpc: "2.0",
          id: `native-plugin-capability-${id.toString(16).padStart(36, "0")}`,
          method: "desktop/capability",
          params: {
            action: "call",
            capability: "external",
            method: "openUrl",
            input: { url: "https://example.test/fixture" },
            sessionId: "fixture-session",
            installKey: "fixture@local",
            digest: "f".repeat(64),
            expiresAtMs: Date.now() + 1000,
            ...overrides,
          },
        });
        expect(route(line, parseWorkerLine(line))).toBe(true);
      }
      invoke(1, { action: "describe" });
      expect(replies.at(-1)?.result).toEqual({
        capabilities: [{ capability: "external", methods: ["openUrl", "revealPath"] }],
      });
      invoke(2, { sessionId: null });
      expect(replies.at(-1)?.error?.message).toBe("INVALID_ARGUMENT");
      invoke(3, { input: { url: "file:///fixture" } });
      expect(replies.at(-1)?.error?.message).toBe("INVALID_ARGUMENT");
      invoke(4, { expiresAtMs: Date.now() - 1 });
      expect(replies.at(-1)?.error?.message).toBe("TIMEOUT");
      invoke(5, {});
      await new Promise((done) => setImmediate(done));
      expect(urls).toEqual(["https://example.test/fixture"]);
      invoke(6, { method: "revealPath", input: { path: owned, root, source: other } });
      await new Promise((done) => setImmediate(done));
      expect(replies.at(-1)?.error?.message).toBe("PATH_CHANGED");
      expect(paths).toEqual([]);
      invoke(7, { method: "revealPath", input: { path: owned, root, source: owned } });
      await new Promise((done) => setImmediate(done));
      expect(paths).toEqual([owned]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test.each([
    "credentialResolve",
    "credentialMaterializeCookie",
    "oauthAccessResolve",
    "remoteLinkAction",
    "localOAuthLinkAction",
    "mcpLinkAction",
    "modelRequestSign",
  ])("keeps supported desktop/%s on the existing credential authority", (method) => {
    const f = fixture();
    const line = JSON.stringify({
      jsonrpc: "2.0",
      id: "authority-private-id",
      method: `desktop/${method}`,
      params: { id: "fixture-credential" },
    });
    expect(f.deliver(line)).toBe(true);
    expect(f.handled).toEqual([{ route: "credentials", line }]);
    expect(f.workerReplies).toEqual([]);
    expect(f.clientLines).toEqual([]);
  });

  test.each([
    ["desktop/automationCreate", "automation"],
    ["desktop/operationBatch", "operationBatch"],
    ["desktop/capability", "pluginCapability"],
  ] as const)("keeps supported %s requests on their Desktop authority", (method, route) => {
    const f = fixture();
    const line = JSON.stringify({ jsonrpc: "2.0", id: 0, method, params: {} });
    expect(f.deliver(line)).toBe(true);
    expect(f.handled).toEqual([{ route, line }]);
    expect(f.workerReplies).toEqual([]);
    expect(f.clientLines).toEqual([]);
  });

  test.each([
    ["__browser_action__", "browser", { action: "snapshot" }],
    ["__credential_action__", "credentialCookie", { action: "injectCookie" }],
    ["__workspace_action__", "workspace", { action: "resolve_session_run" }],
    ["__panel_action__", "panel", { action: "list" }],
    ["__host_action__", "hostAction", { action: "notice.create", args: {} }],
  ] as const)("routes supported %s privately without an unsupported reply", (tool, route, args) => {
    const f = fixture();
    const line = approval(tool, args);
    expect(f.deliver(line)).toBe(true);
    // The complete original line retains child/connection/session routing data.
    expect(f.handled).toEqual([{ route, line }]);
    expect(f.workerReplies).toEqual([]);
    expect(f.clientLines).toEqual([]);
  });

  test.each(["oauth-private-request", "mcp-private-request"])(
    "consumes batch readiness and Link cancellation notifications privately (%s)",
    (requestId) => {
      const f = fixture();
      const ready = JSON.stringify({
        jsonrpc: "2.0",
        method: "desktop/operationBatch",
        params: { phase: "ready", version: 1 },
      });
      const cancel = JSON.stringify({
        jsonrpc: "2.0",
        method: "desktop/localOAuthLinkActionCancel",
        params: { requestId },
      });
      expect(f.deliver(ready)).toBe(true);
      expect(f.deliver(cancel)).toBe(true);
      expect(f.handled).toEqual([
        { route: "operationBatch", line: ready },
        { route: "credentials", line: cancel },
      ]);
      expect(f.workerReplies).toEqual([]);
      expect(f.clientLines).toEqual([]);
    },
  );

  test.each([
    ["desktop/credentialResolve", "credentials"],
    ["desktop/credentialMaterializeCookie", "credentials"],
    ["desktop/oauthAccessResolve", "credentials"],
    ["desktop/remoteLinkAction", "credentials"],
    ["desktop/localOAuthLinkAction", "credentials"],
    ["desktop/mcpLinkAction", "credentials"],
    ["desktop/modelRequestSign", "credentials"],
    ["desktop/automationCreate", "automation"],
  ] as const)("keeps legacy %s frames without an id private", (method, route) => {
    const f = fixture();
    const line = JSON.stringify({ jsonrpc: "2.0", method, params: {} });
    expect(f.deliver(line)).toBe(true);
    expect(f.handled).toEqual([{ route, line }]);
    expect(f.workerReplies).toEqual([]);
    expect(f.clientLines).toEqual([]);
  });

  test("leaves ordinary tool approvals, synchronous AskUser and asynchronous AskUser to clients", () => {
    const f = fixture();
    const tool = approval("Bash", { command: "printf fixture" });
    const ask = approval("__ask_user__", { question: "Choose a fixture option" });
    const asynchronous = approval("__ask_user__", {
      question: "Choose a fixture option later",
      asynchronous: true,
    });
    const lines = [tool, ask, asynchronous];
    for (const line of lines) expect(f.deliver(line)).toBe(false);
    expect(f.clientLines).toEqual(lines);
    expect(f.handled).toEqual([]);
    expect(f.workerReplies).toEqual([]);
  });

  test.each(["private-authority-id", 0])(
    "rejects an unknown desktop request immediately and never forwards its id (%s)",
    (id) => {
      const f = fixture();
      const method = "desktop/futureCapability";
      expect(f.deliver(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }))).toBe(true);
      expect(f.handled).toEqual([]);
      expect(f.clientLines).toEqual([]);
      expect(f.workerReplies.map((line) => JSON.parse(line))).toEqual([
        {
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `${method} is not supported by this host (Desktop)`,
            data: { failure: "unsupported", capability: method },
          },
        },
      ]);
    },
  );

  test("settles an unknown internal loopback as unsupported without exposing its private id", () => {
    const f = fixture();
    expect(f.deliver(approval("__future_action__"))).toBe(true);
    expect(f.clientLines).toEqual([]);
    expect(f.handled).toEqual([]);
    const response = JSON.parse(f.workerReplies[0]);
    expect(response.id).toStartWith("desktop-host-approve-");
    expect(response).toMatchObject({
      jsonrpc: "2.0",
      method: "agent/approve",
      params: {
        sessionId: "desktop-session",
        requestId: "private-worker-request",
        connectionId: "desktop-connection",
        generation: 7,
        decision: { approved: true },
      },
    });
    expect(JSON.parse(response.params.decision.answer)).toMatchObject({
      ok: false,
      failure: "unsupported",
      capability: "__future_action__",
      detail: "__future_action__ is not supported by this host (Desktop)",
    });
    expect(f.workerReplies).toHaveLength(1);
  });

  test("Core consumes generated unsupported replies and clears the real pending approvals", async () => {
    const [serverTransport, desktopTransport] = createInProcessTransport();
    const manager = new ChatSessionManager({
      runtime: {} as never,
      engineFactory: () =>
        ({ isHeadless: () => false, setAskUser() {}, dispose() {} }) as unknown as Engine,
    });
    const server = new AgentServer({ transport: serverTransport, chatManager: manager });
    const replies: any[] = [];
    const acknowledgements: any[] = [];
    const clientLines: string[] = [];
    const pendingRequestIds: string[] = [];
    const handled = () => true;
    const host = createDesktopWorkerHost({
      operationBatch: handled,
      credentials: handled,
      browser: handled,
      credentialCookie: handled,
      workspace: handled,
      panel: handled,
      hostAction: handled,
      automation: handled,
      sendLine(line) {
        const reply = JSON.parse(line);
        replies.push(reply);
        desktopTransport.send(reply);
      },
    });
    hosts.push(host);
    desktopTransport.onMessage((message) => {
      if ("id" in message && "result" in message) acknowledgements.push(message);
      if ("method" in message && message.method === "agent/approvalRequest") {
        const params = message.params as { sessionId: string; requestId: string };
        expect(manager.get(params.sessionId)?.pendingApprovals.has(params.requestId)).toBe(true);
        pendingRequestIds.push(params.requestId);
      }
      const line = JSON.stringify(message);
      if (!host.intercept(line)) clientLines.push(line);
    });
    try {
      const session = await manager.getOrCreate("desktop-unsupported-session", {});
      for (const capability of ["__future_action__", "__other_future_action__"]) {
        const decision = await getInteractiveApprovalBackend().requestApproval({
          sessionId: session.id,
          toolName: capability,
          args: {},
          description: "fixture host operation",
          riskLevel: "low",
        });
        expect(decision.approved).toBe(true);
        expect(JSON.parse(decision.answer!)).toMatchObject({
          ok: false,
          failure: "unsupported",
          capability,
          detail: `${capability} is not supported by this host (Desktop)`,
        });
        expect(session.pendingApprovals.size).toBe(0);
        expect((server as any).approvalTimers.size).toBe(0);
        expect((server as any).pendingApprovalTargets.size).toBe(0);
      }
      // Missing ids used to make isRequest discard these frames, leaving the
      // promise and its five-minute timer pending. Assert real Core acks too.
      expect(replies).toHaveLength(2);
      expect(new Set(replies.map((reply) => reply.id)).size).toBe(2);
      expect(acknowledgements).toEqual(
        replies.map((reply) => ({ jsonrpc: "2.0", id: reply.id, result: { ok: true } })),
      );
      expect(pendingRequestIds).toHaveLength(2);
      for (const requestId of pendingRequestIds)
        expect(clientLines.some((line) => line.includes(requestId))).toBe(false);
      expect(clientLines.some((line) => line.includes("__future_action__"))).toBe(false);
      expect(clientLines.some((line) => line.includes("__other_future_action__"))).toBe(false);
    } finally {
      server.close();
      desktopTransport.close();
      await manager.closeAllAsync();
    }
  });

  test("leaves stream frames and malformed JSON on the ordinary line path", () => {
    const f = fixture();
    const lines = [
      JSON.stringify({ method: "agent/streamEvent", params: { event: { type: "text" } } }),
      "not-json",
    ];
    for (const line of lines) expect(f.deliver(line)).toBe(false);
    expect(f.clientLines).toEqual(lines);
    expect(f.handled).toEqual([]);
    expect(f.workerReplies).toEqual([]);
  });
});
