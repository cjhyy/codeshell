import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import { installFixtureNetworkGuard } from "./helpers/network-fixture.js";
const fixture = {
  projectA: "project-a",
  projectB: "project-b",
  session: "session-shared",
  oldSession: "previous-catalog-session",
  runText: "read fixture input",
  outputText: "read fixture output",
};
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function offline() {
  const guard = installFixtureNetworkGuard();
  cleanups.push(guard.restore);
}

async function temporaryHost(beforeHostId?: () => Promise<void>) {
  const { SessionManager } = await import("@cjhyy/code-shell-core");
  const { SessionOutputJournal } = await import("@cjhyy/code-shell-core/internal");
  const { SessionV2Directory } = await import("../packages/host/src/index.session-v2.js");
  const { sessionV2Methods } =
    await import("../packages/desktop/src/main/desktop-host/session-v2-methods.js");
  const { sessionV2Registration } =
    await import("../packages/desktop/src/main/desktop-host/host-worker.js");
  const { DesktopHostServer, desktopHostMethods } =
    await import("../packages/desktop/src/main/desktop-host/server.js");
  const { OutputHistoryFence } =
    await import("../packages/desktop/src/shared/output-history-fence.js");
  const base = mkdtempSync(join(tmpdir(), "codeshell-session-v2-"));
  cleanups.push(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "sessions");
  const registry = join(base, "v2");
  let directory = new SessionV2Directory(registry, root);
  cleanups.push(() => directory.close());
  const manager = new SessionManager(root);
  const roots = [{ id: "fixture-root", path: base, identity: "fixture" }];
  const projects = [
    { id: fixture.projectA, name: "A", revision: 1, roots },
    { id: fixture.projectB, name: "B", revision: 1, roots },
  ];
  const fence = new OutputHistoryFence();
  const methods = sessionV2Methods(
    {
      hostId: async () => {
        await beforeHostId?.();
        return directory.hostId;
      },
      registeredProject: async (id) => directory.registeredProject(id) ?? null,
      inputReservation: async (...args) => directory.inputReservation(...args),
      rejectInput: async (...args) => directory.rejectInput(...args),
      inputEvidence: async () => null,
    },
    async ({ identity }) =>
      structuredClone(identity.webContentsId === 1 ? projects : projects.slice(1)),
    (ctx, id) => server.allowsSessionV2Read(id, ctx.identity.webContentsId),
    fence,
    (): number => server.sessionV2VisibilityRevision(),
  );
  const server = new DesktopHostServer("fixture", desktopHostMethods(), undefined, methods);
  const workspaces = new Map<string, string>();
  function session(
    sessionId = fixture.session,
    projectId = fixture.projectA,
    rootId = "fixture-root",
    cwd = base,
  ) {
    workspaces.set(sessionId, cwd);
    const { state, transcript } = manager.create(cwd, "fixture", "fixture", sessionId);
    manager.saveStateOrUpdateFields(state, { project: { projectId, mainRootId: rootId } });
    const runId = transcript.appendMessage("user", fixture.runText).id;
    manager.startSessionRun(state, runId);
    const journal = new SessionOutputJournal(root, sessionId, runId);
    const started: StreamEvent = {
      type: "session_started",
      sessionId,
      promptTokens: 0,
      createdSessionAt: state.startedAt,
    };
    const outputCursor = journal.append(started);
    const frame = {
      origin: "worker" as const,
      requestId: "workbench:fixture",
      envelope: { sessionId, event: { ...started, outputCursor } },
    };
    return { sessionId, journal, runId, frame, outputCursor };
  }
  return {
    base,
    root,
    manager,
    projects,
    server,
    session,
    methods,
    get directory() {
      return directory;
    },
    get hostId() {
      return directory.hostId;
    },
    register(frame: Parameters<typeof sessionV2Registration>[0], projectId = fixture.projectA) {
      const admittedProject = frame.requestId === "workbench:fixture" ? projectId : undefined;
      const receipt = sessionV2Registration(frame, admittedProject);
      return receipt ? directory.register(receipt) : false;
    },
    recover(sessionId: string) {
      return directory.recover({ sessionId, projectId: fixture.projectA });
    },
    reopen() {
      directory.close();
      directory = new SessionV2Directory(registry, root);
    },
  };
}
test("a real native Engine creation receipt reaches registration through worker output projection", async () => {
  offline();
  const host = await temporaryHost();
  const { Engine, LLMClientBase, registerProvider } = await import("@cjhyy/code-shell-core");
  const { createWorkspaceContext } = await import("@cjhyy/code-shell-core/internal");
  const { StoredDesktopOutput } =
    await import("../packages/desktop/src/main/desktop-host/stored-output.js");
  class FixtureProvider extends LLMClientBase {
    protected initClient() {}
    async createMessage() {
      return {
        text: fixture.outputText,
        toolCalls: [],
        stopReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    }
  }
  const provider = "session-v2-fixture";
  registerProvider(provider, FixtureProvider);
  const createEngine = (mounted: boolean) =>
    new Engine({
      llm: { provider, model: "fixture", apiKey: "synthetic" } as never,
      cwd: host.base,
      workspaceContext: mounted
        ? createWorkspaceContext({
            projectId: fixture.projectA,
            projectRevision: 1,
            sessionMainRootId: "fixture-root",
            roots: [{ id: "fixture-root", path: host.base, role: "primary" }],
          })
        : undefined,
      sessionStorageDir: host.root,
      settingsScope: "isolated",
      headless: true,
      enabledBuiltinTools: [],
      behaviorProfiles: [
        {
          id: "fixture",
          activateForSessionKinds: ["work"],
          disableSessionTitle: true,
          disableHooks: true,
          disableInstructions: true,
          disableMemoryContext: true,
          disableCapabilityContext: true,
          disableSourcesContext: true,
          disableMcp: true,
        },
      ],
    });
  const engine = createEngine(true);
  cleanups.push(() => engine.dispose());
  const output = new StoredDesktopOutput(host.root);
  async function run(sessionId: string, register = true, capture = true) {
    const lines: string[] = [];
    await engine.run(fixture.runText, {
      sessionId,
      captureSessionV2Creation: capture,
      onStream(event) {
        lines.push(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "agent/streamEvent",
            params: { sessionId, requestId: "workbench:fixture", event },
          }),
        );
      },
    });
    const result = await output.mutate({ type: "worker", lines });
    return register ? result.frames.filter((frame) => host.register(frame)).length : 0;
  }

  expect(await run(fixture.session)).toBe(1);
  expect(await run(fixture.session)).toBe(0);
  host.manager.create(host.base, "fixture", provider, fixture.oldSession);
  expect(await run(fixture.oldSession)).toBe(0);
  expect(host.recover(fixture.oldSession)).toBe(false);
  await run("other-entry", false, false);
  expect(host.recover("other-entry")).toBe(false);
  await run("recoverable", false);
  host.reopen();
  expect(host.recover("recoverable")).toBe(true);
  expect(host.recover("recoverable")).toBe(true);
  const projectId = fixture.projectA;
  for (const id of ["recoverable", fixture.session])
    expect(host.directory.registeredProject(id)).toBe(projectId);
  const { readOutputJournal } = await import("@cjhyy/code-shell-core/internal");
  expect(JSON.stringify(readOutputJournal(host.root, fixture.session))).toContain(
    fixture.outputText,
  );
  // Exercise the private, per-dispatch nonce both with and without a project.
  const { SessionCreation } =
    await import("../packages/desktop/src/main/desktop-host/session-creation.js");
  const { SessionV2Directory } = await import("../packages/host/src/index.session-v2.js");
  const { unassignedSessionProject } = await import("@cjhyy/code-shell-core/session-v2");
  const directory = new SessionV2Directory(join(host.base, "creation"), host.root, host.base);
  const unassigned = createEngine(false);
  cleanups.push(
    () => directory.close(),
    () => unassigned.dispose(),
  );
  for (const mounted of [true, false]) {
    const sessionId = mounted ? "new-work" : "new-unassigned";
    const proofId = "trusted-" + sessionId;
    const project = mounted ? { projectId, mainRootId: "fixture-root" } : undefined;
    const creation = new SessionCreation(
      async (input) => directory.commitCreation(input),
      host.manager,
      () => project,
      () => host.base,
    );
    const admission = {
      sessionId,
      proofId,
      cwd: host.base,
      projectId: project?.projectId ?? unassignedSessionProject,
      rootId: project?.mainRootId ?? unassignedSessionProject,
    };
    const dispatch = async (nonce: string) => {
      const receipts: number[] = [];
      await (mounted ? engine : unassigned).run(fixture.runText, {
        sessionId,
        captureSessionV2Creation: nonce,
        onStream(event) {
          if (event.type === "session_started" && event.createdSessionAt !== undefined)
            receipts.push(event.createdSessionAt);
        },
      });
      return receipts;
    };
    const timestamps = await dispatch(proofId);
    expect(timestamps).toEqual([host.manager.readSessionState(sessionId)!.startedAt]);
    expect(await creation.native({ ...admission, createdAt: timestamps[0] })).toBe(true);
    expect(await dispatch("resume")).toEqual([]);
    expect(await creation.native({ ...admission, proofId: "resume" })).toBe(false);
    expect(
      directory.sessionRecord({ hostId: directory.hostId, sessionId }, [admission.rootId]),
    ).toMatchObject({
      directoryVersion: 1,
      projectId: admission.projectId,
      source: { origin: "desktop", runtime: "native" },
    });
  }
});

test("a phone creation confirmation only releases its own waiting draft", async () => {
  const { MobileSessionReads } = await import("../packages/web/src/hooks/mobileSessionReads.js");
  const reader = new MobileSessionReads(() => undefined);
  reader.creating("project-a");
  const old = reader.waitForCreation("project-a");
  reader.creating("project-b");
  expect(await old).toBeUndefined();
  const current = reader.waitForCreation("project-b");
  reader.finishCreation("project-a", "old-host-session");
  expect(reader.waitForCreation("project-b")).toBe(current);
  reader.finishCreation("project-b", "verified-host-session");
  expect(await current).toBe("verified-host-session");

  reader.creating("another-project");
  const disconnected = reader.waitForCreation("another-project");
  reader.disconnect();
  expect(await disconnected).toBeUndefined();
});

test("the phone reports an upgrade when Host input negotiation is unavailable", async () => {
  const { MobileSessionReads } = await import("../packages/web/src/hooks/mobileSessionReads.js");
  const reader = new MobileSessionReads(() => undefined);
  reader.connect(
    {
      type: "auth.ok",
      sessionReadHostId: "00000000-0000-0000-0000-000000000001",
      device: { id: "phone", name: "Fixture", createdAt: 1 },
    },
    (request) => {
      if (request.type !== "session.v2.read") return false;
      queueMicrotask(() =>
        reader.observe({
          type: "session.v2.reply",
          requestId: request.requestId,
          error: { code: -32602, message: "Old initialize validator" },
        }),
      );
      return true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reader.getSnapshot().status).toBe("upgrade");
  await expect(reader.inputScope("work")).rejects.toThrow("升级");
});

test("authenticated phone Goal intent survives socket and directory restart exactly once", async () => {
  const network = installFixtureNetworkGuard();
  cleanups.push(network.restore);
  const h = await temporaryHost();
  const { RemoteHostManager, TrustedDeviceStore } =
    await import("@cjhyy/code-shell-server/mobile-remote");
  const { submitPhoneSessionInput } =
    await import("../packages/desktop/src/main/mobile-remote/session-v2-input.js");
  const devices = new TrustedDeviceStore(join(h.base, "phone-fixture.json"));
  const phone = devices.addDevice({ name: "fixture", secretHash: "synthetic" });
  const other = devices.addDevice({ name: "second", secretHash: "synthetic-2" });
  const { frame, sessionId } = h.session("work-goal");
  expect(h.register(frame)).toBe(true);
  const scope = { hostId: h.hostId, projectId: fixture.projectA, sessionId };
  const key = { ...scope, operationId: "once", inputId: "once" };
  const input = {
    text: "按章节核对出处",
    goalInput: { action: "create", revision: "a".repeat(64) },
  };
  const intent = { ...key, channel: "mobile", input };
  const submit = "session-v2/sessions/submitInput";
  const dispatches: unknown[] = [];
  const gateway = new RemoteHostManager({
    devices,
    onClientEvent() {
      throw Error("no fallback");
    },
    sessionRead: {
      hostId: async () => h.hostId,
      read(request, signal) {
        const { deviceId, method, params } = request;
        const authority = {
          key: deviceId,
          version: request.sessionVersion,
          principal: "mobile:" + deviceId,
          assertCurrent() {
            signal.throwIfAborted();
          },
          visible: () => true,
          projects: async () => h.projects,
        };
        if (method !== submit) return h.methods.mobileRead(method, params, authority);
        return submitPhoneSessionInput(
          {
            lookup: (_, query) =>
              h.methods.mobileRead("session-v2/sessions/getInputReceipt", query, authority),
            reserve: (_, value) => h.methods.mobileReserve(value, authority),
            async capture() {
              return {
                cwd: h.base,
                projectId: scope.projectId,
                assertCurrent: authority.assertCurrent,
                release() {},
              };
            },
            async reject() {
              throw Error("unexpected rejection");
            },
            async dispatch(command, token) {
              h.methods.takeMobileInput(token);
              expect(h.methods.renewMobileInput(token)).toBe(false);
              dispatches.push([command.deviceId, command.input]);
              // Only the physical producer is substituted. Store its turn through the real registry.
              h.directory.rememberInput(command.key, token, "turn-1");
              return {
                status: "accepted",
                cwd: h.base,
                clientMessageId: key.inputId,
                attachments: [],
              };
            },
          },
          request,
          signal,
        );
      },
    },
  });
  const { url } = await gateway.start({ host: "127.0.0.1", port: 0 });
  cleanups.push(() => gateway.stop());
  network.allowOrigin(url);
  let sequence = 0;
  async function connect(deviceId: string, secretHash: string) {
    const ws = new WebSocket(url.replace(/^http:/, "ws:") + "/ws");
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = reject;
    });
    const exchange = (event: unknown) =>
      new Promise<Record<string, any>>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("no socket reply")), 3000);
        ws.onmessage = (event) => {
          clearTimeout(timer);
          resolve(JSON.parse(String(event.data)));
        };
        ws.send(JSON.stringify(event));
      });
    expect(await exchange({ type: "auth.device", deviceId, secretHash })).toMatchObject({
      type: "auth.ok",
      sessionReadHostId: h.hostId,
    });
    const call = async (method: string, params: unknown) => {
      const requestId = "read-" + ++sequence;
      const reply = await exchange({ type: "session.v2.read", requestId, method, params });
      expect(reply).toMatchObject({ type: "session.v2.reply", requestId });
      return reply;
    };
    expect(
      await call("initialize", { sessionVersions: [3], inputReceipts: true, ordinaryInput: true }),
    ).toMatchObject({ result: { sessionVersion: 3 } });
    return { call, close: () => ws.close() };
  }
  const a = await connect(phone.id, "synthetic");
  const accepted = { result: { receipt: { ...key, status: "accepted", turnId: "turn-1" } } };
  expect(await a.call(submit, intent)).toMatchObject(accepted);
  a.close();
  h.reopen();
  const b = await connect(phone.id, "synthetic");
  expect(await b.call("session-v2/sessions/getInputReceipt", key)).toMatchObject({
    result: accepted.result.receipt,
  });
  expect(await b.call(submit, intent)).toMatchObject(accepted);
  expect(await b.call(submit, { ...intent, input: { text: input.text } })).toHaveProperty("error");
  expect(await b.call(submit, { ...intent, projectId: fixture.projectB })).toHaveProperty("error");
  const c = await connect(other.id, "synthetic-2");
  expect(await c.call(submit, intent)).toHaveProperty("error");
  expect(
    await b.call("initialize", { sessionVersions: [3], inputReceipts: true, ordinaryInput: true }),
  ).toMatchObject({ result: { sessionVersion: 3 } });
  expect(await b.call("session-v2/sessions/getInputReceipt", key)).toMatchObject({
    result: accepted.result.receipt,
  });
  expect(await b.call(submit, intent)).toMatchObject(accepted);
  expect(await b.call(submit, { ...intent, channel: "native" })).toHaveProperty("error");
  expect(dispatches).toEqual([[phone.id, input]]);
});
