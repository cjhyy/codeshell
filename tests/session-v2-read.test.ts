import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sessionV2,
  sessionV3,
  sessionV3ReadMethods,
  sessionHostMethodAvailable,
  mobileReadWorkspaceFile,
  sessionReadMethods,
  sessionV2JsonSchema,
  type SessionV2Method,
  type SessionV2Params,
  type SessionV2Result,
} from "@cjhyy/code-shell-core/session-v2";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import type { SessionV2Reader, SessionV2Request } from "../packages/web/src/session-v2.js";
import type { RpcResponse } from "../packages/desktop/src/shared/desktop-host-protocol.js";
import { installFixtureNetworkGuard } from "./helpers/network-fixture.js";
import fixture from "./fixtures/session-v2-receive.json";
import schema from "./fixtures/session-v2.schema.json";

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
  let beforeRead: (() => Promise<void>) | undefined;
  const methods = sessionV2Methods(
    {
      hostId: async () => {
        await beforeHostId?.();
        return directory.hostId;
      },
      registeredProject: async (id) => directory.registeredProject(id) ?? null,
      inputReservation: async (...args) => directory.inputReservation(...args),
      inputEvidence: async () => null,
      list: async (params, access) => directory.list(params, access),
      async output(params, roots, mobile) {
        const page = directory.output(params, roots, undefined, mobile);
        await beforeRead?.();
        return page;
      },
      item: async (params, roots) => directory.item(params, roots),
      attachment: async (params, roots) => directory.attachment(params, roots),
    },
    async ({ identity }) =>
      structuredClone(identity.webContentsId === 1 ? projects : projects.slice(1)),
    (ctx, id) => server.allowsSessionV2Read(id, ctx.identity.webContentsId),
    fence,
    (): number => server.sessionV2VisibilityRevision(),
  );
  const server = new DesktopHostServer(
    "fixture",
    desktopHostMethods(async () => ({ sessions: [], nextCursor: null })),
    undefined,
    methods,
  );
  let generation = 0;
  function connect(windowId = 1) {
    const { port1, port2 } = new MessageChannel();
    cleanups.push(() => {
      port1.close();
      port2.close();
    });
    server.bind(
      {
        webContentsId: windowId,
        frameToken: "fixture",
        frameGeneration: ++generation,
        windowKind: "workbench",
      },
      {
        on(event: string, listener) {
          port1.addEventListener(event, listener);
        },
        start: () => port1.start(),
        close: () => port1.close(),
        postMessage: (value) => port1.postMessage(value),
      },
    );
    return port2;
  }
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
    connect,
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
    mobile(
      method: import("@cjhyy/code-shell-core/session-v2").MobileSessionReadMethod,
      params: unknown,
      visible: boolean | readonly string[] = true,
      withWorkspace = false,
    ) {
      if (
        method !== "initialize" &&
        method !== mobileReadWorkspaceFile &&
        !sessionHostMethodAvailable(method, 2)
      )
        throw Error("Unexpected method at the mobile Host");
      return methods.mobileRead(method, params, {
        key: "fixture-phone",
        principal: "fixture-phone",
        assertCurrent() {},
        projects: async () =>
          projects.filter(
            ({ id }) => visible === true || (visible !== false && visible.includes(id)),
          ),
        visible: () => visible !== false,
        ...((withWorkspace || method === "session-v2/sessions/readWorkspaceFile") && {
          capture: async ({ sessionId }: { sessionId: string }) => ({
            cwd: workspaces.get(sessionId)!,
            assertCurrent() {},
          }),
        }),
      });
    },
    attachment(input: import("@cjhyy/code-shell-core/session-v2").SessionAttachmentParams) {
      return methods.mobileAttachment(input, {
        key: "fixture-phone",
        principal: "fixture-phone",
        assertCurrent() {},
        projects: async () => projects,
        visible: () => true,
        capture: async () => ({ cwd: base, assertCurrent() {} }),
      }, new AbortController().signal);
    },
    beforeOutput(run: typeof beforeRead) {
      beforeRead = run;
    },
  };
}

type Received = { method: SessionV2Method; params: Record<string, unknown>; reply: RpcResponse };

function portRequest(port: MessagePort) {
  let id = 0;
  const pending = new Map<RpcResponse["id"], (reply: RpcResponse) => void>();
  port.addEventListener("message", ({ data }: MessageEvent<RpcResponse>) => {
    const finish = pending.get(data.id);
    pending.delete(data.id);
    finish?.(data);
  });
  port.start();
  return (method: string, params: object): Promise<RpcResponse> =>
    new Promise((resolve, reject) => {
      const requestId = ++id;
      const timeout = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`Timed out waiting for ${method} (${requestId})`));
      }, 2_500);
      pending.set(requestId, (data) => {
        clearTimeout(timeout);
        resolve(data);
      });
      port.postMessage({ jsonrpc: "2.0", id: requestId, method, params });
    });
}

function wire(port: MessagePort, received?: Received[]) {
  const request = portRequest(port);
  return async function call<M extends SessionV2Method>(
    method: M,
    params: SessionV2Params<M>,
  ): Promise<SessionV2Result<M>> {
    sessionV2[method].params.parse(params);
    const reply = await request(method, params);
    received?.push({ method, params, reply });
    if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
    return sessionV2[method].result.parse(reply.result) as SessionV2Result<M>;
  };
}

function replay(received: Received[]): SessionV2Request {
  return async (method, params) => {
    const frame = received.shift();
    expect(frame?.method).toBe(method);
    expect(frame?.params).toEqual(JSON.parse(JSON.stringify(params)));
    return frame!.reply.result;
  };
}

function bindReplayPort(port: MessagePort, request: SessionV2Request) {
  port.addEventListener("message", ({ data }) => {
    const { id, method, params } = data;
    const result =
      method === "initialize" && params.protocolVersions
        ? {
            protocolVersion: "2.0",
            host: { kind: "electron", version: "fixture" },
            methods: ["links/listLocalProviders"],
          }
        : request(method, params);
    void Promise.resolve(result).then((value) =>
      port.postMessage({ jsonrpc: "2.0", id, result: value }),
    );
  });
  port.start();
}

test("the published schema snapshot matches the Host payload validators", () => {
  expect(sessionV2JsonSchema()).toEqual(schema);
});

test("one validated Host receive sequence drives desktop preload and native mobile replay", async () => {
  offline();
  const host = await temporaryHost();
  const { DesktopHostClient } =
    await import("../packages/desktop/src/preload/desktop-host-client.js");
  const { createMobileSessionV2Reader } = await import("../apps/mobile/src/session-v2.js");
  const { sessionId, journal, runId, frame } = host.session();
  host.session(fixture.oldSession);
  const { hostId } = host;
  const scope = { hostId, projectId: fixture.projectA, sessionId };
  const handshake = { sessionVersions: [2], inputReceipts: true as const };
  const received: Received[] = [];
  const beforeRegister = wire(host.connect());
  await beforeRegister("initialize", handshake);
  const project = { hostId, projectId: fixture.projectA };
  expect(await beforeRegister("session-v2/sessions/list", project)).toMatchObject({
    sessions: [],
    directoryVersion: 0,
  });
  expect(host.register({ ...frame, requestId: "legacy" })).toBe(false);
  expect(host.register(frame)).toBe(true);
  expect(host.register(frame)).toBe(false);
  const other = host.session(fixture.otherSession, fixture.projectB);
  expect(host.register(other.frame, fixture.projectB)).toBe(true);
  host.reopen();

  let ask = wire(host.connect(), received);
  expect(await ask("initialize", handshake)).toMatchObject({ hostId, sessionVersion: 2 });
  expect(await ask("session-v2/projects/list", { hostId })).toMatchObject({
    projects: [{ projectId: fixture.projectA }, { projectId: fixture.projectB }],
  });
  const list = await ask("session-v2/sessions/list", project);
  expect(list.directoryVersion).toBe(1);
  expect(list.sessions.map((row) => row.sessionId)).toEqual([sessionId]);

  journal.append({ type: "text_delta", text: fixture.outputText });
  journal.append({ type: "turn_complete", reason: "completed", agentId: "child" });
  journal.append({ type: "turn_complete", reason: fixture.unknownState } as StreamEvent);
  const page1 = await ask("session-v2/sessions/readOutput", { ...scope, limit: 2 });
  if (page1.journal.status !== "ok") throw new Error("Expected a frozen prefix");
  expect(page1.journal.complete).toBe(false);
  expect(page1.items.map((row) => row.turnId)).toEqual([runId, runId]);
  expect(page1.items.map((row) => row.source.producer)).toEqual(["protocol", "protocol"]);

  journal.append({ type: "text_delta", text: "after the frozen head" });
  host.manager.updateSessionState(sessionId, { status: fixture.unknownState } as never);
  ask = wire(host.connect(), received);
  await ask("initialize", handshake);
  const page2Params = { ...scope, after: page1.journal.next, through: page1.journal.through };
  const page2 = await ask("session-v2/sessions/readOutput", page2Params);
  expect(page2.journal).toMatchObject({
    status: "ok",
    complete: true,
    through: page1.journal.through,
  });
  expect(page2.state.stateVersion).toBeGreaterThan(page1.state.stateVersion);
  expect(page2.state.status).toEqual({ kind: "unknown", reported: fixture.unknownState });
  expect(page2.turns).toEqual([
    expect.objectContaining({
      turnId: runId,
      status: { kind: "unknown", reported: fixture.unknownState },
    }),
  ]);
  expect(page2.items.map((row) => row.kind)).toEqual(["turn_complete", "turn_complete"]);
  expect(page2.items[0].source.agentId).toBe("child");
  // The same previously delivered reply is replayed by the fixture transport.
  received.push(structuredClone(received.at(-1)!));
  const detail = page1.items[1].detail;
  expect(await ask("session-v2/sessions/readItem", detail)).toMatchObject({
    text: fixture.outputText,
    status: "ok",
  });
  expect(received.map(({ method }) => method)).toEqual(fixture.receive);

  for (const client of ["desktop", "mobile"] as const) {
    const sequence = structuredClone(received);
    let reader: SessionV2Reader;
    let replace: () => Promise<void>;
    if (client === "desktop") {
      const desktop = new DesktopHostClient(1500);
      cleanups.push(() => desktop.disconnect("unavailable"));
      reader = desktop.sessionV2;
      replace = async () => {
        const { port1, port2 } = new MessageChannel();
        cleanups.push(() => port2.close());
        bindReplayPort(port2, replay(sequence));
        await desktop.attach(port1);
      };
      await replace();
    } else {
      const phone = createMobileSessionV2Reader(hostId, replay(sequence));
      reader = phone.reader;
      replace = async () => phone.reconnect(replay(sequence));
    }
    expect(await reader.initialize()).toMatchObject({ hostId });
    await reader.listProjects(hostId);
    expect(await reader.listSessions(project)).toEqual(list);
    expect(await reader.readOutput({ ...scope, limit: 2 })).toEqual(page1);
    await replace();
    expect(reader.output(scope)).toBeUndefined();
    await reader.initialize();
    expect(reader.output(scope)).toBeUndefined();
    expect(await reader.readOutput(scope)).toEqual(page2);
    expect(await reader.readOutput(page2Params)).toEqual(page2);
    expect(await reader.readItem(detail)).toMatchObject({ text: fixture.outputText });
    expect(reader.output(scope)).toMatchObject({
      state: page2.state,
      turns: page2.turns,
      items: [...page1.items, ...page2.items],
      cursor: page1.journal.through,
    });
    expect(sequence).toEqual([]);
  }
});

type SessionCall = (
  method: string,
  params: object,
) => Promise<Pick<RpcResponse, "result" | "error">>;

async function checkSessionVersions(hostId: string, old: SessionCall, next: SessionCall) {
  const project = { hostId, projectId: fixture.projectB };
  const list = "session-v2/sessions/list";
  const projects = "session-v2/projects/list";
  for (const sessionVersions of [[], ["3"], [3.5], Array(17).fill(2)]) {
    expect((await next("initialize", { sessionVersions })).error?.code).toBe(-32602);
  }
  expect((await next("initialize", { sessionVersions: [1, 4] })).error?.code).toBe(-32020);
  expect((await next(projects, { hostId })).error?.code).toBe(-32600);
  const hello = await old("initialize", { sessionVersions: [2] });
  expect(sessionV2.initialize.result.parse(hello.result)).toEqual({
    sessionVersion: 2,
    hostId,
    capabilities: { methods: [...sessionReadMethods], maxPageFrames: 64 },
  });
  for (const sessionVersions of [[3], [2, 3], [3, 2], [1, 3]]) {
    const answer = await next("initialize", {
      sessionVersions,
      inputReceipts: true,
      ordinaryInput: true,
    });
    expect(sessionV3.initialize.result.parse(answer.result)).toEqual({
      sessionVersion: 3,
      hostId,
      capabilities: {
        methods: [projects],
        maxTurnsPage: 100,
        maxItemsPage: 200,
        push: false,
        inputReceipts: true,
        ordinaryInput: true,
      },
    });
  }
  expect((await next("initialize", { sessionVersions: [2], extra: true })).error?.code).toBe(
    -32602,
  );
  expect((await next("initialize", { sessionVersions: [4] })).error?.code).toBe(-32020);
  expect(sessionV3[projects].result.parse((await next(projects, { hostId })).result).hostId).toBe(
    hostId,
  );
  expect((await next(projects, { hostId: "other" })).error?.code).toBe(-32010);
  for (const method of [
    "session-v2/resolve",
    "session-v2/sessions/readItem",
    "session-v2/sessions/readOutput",
    ...sessionV3ReadMethods,
  ]) {
    expect((await next(method, project)).error?.code).toBe(-32601);
  }
  for (const method of sessionV3ReadMethods) {
    if (method !== list) expect((await old(method, project)).error?.code).toBe(-32601);
  }
  expect((await old(list, project)).result).toMatchObject({ ...project, sessions: [] });
  expect((await next("initialize", { sessionVersions: [2] })).result).toMatchObject({
    sessionVersion: 2,
  });
  expect((await next(list, project)).result).toMatchObject({ ...project, sessions: [] });
}

test("session negotiation belongs to one desktop port, independently of Desktop Host", async () => {
  offline();
  const h = await temporaryHost();
  const old = portRequest(h.connect());
  const next = portRequest(h.connect(2));
  await checkSessionVersions(h.hostId, old, next);
  const hello = await next("initialize", { sessionVersions: [3], ordinaryInput: true });
  expect(sessionV3.initialize.result.parse(hello.result).capabilities.ordinaryInput).toBe(true);
  const { frame, sessionId } = h.session(fixture.otherSession, fixture.projectB);
  expect(h.register(frame, fixture.projectB)).toBe(true);
  h.server.setOwner(sessionId, 2);
  const key = {
    hostId: h.hostId,
    projectId: fixture.projectB,
    sessionId,
    inputId: "i",
    operationId: "op",
  };
  const receipt = "session-v2/sessions/getInputReceipt";
  expect((await next(receipt, key)).result).toEqual({ ...key, status: "missing" });
  expect(
    (await next("session-v2/sessions/submitInput", { ...key, channel: "mobile", input: {} })).error
      ?.code,
  ).toBe(-32602);
  h.server.setOwner(sessionId, 1);
  expect((await next(receipt, key)).error?.code).toBe(-32010);
  expect((await next("sessions/listDisk", {})).error?.code).toBe(-32600);
  expect((await next("initialize", { protocolVersions: ["2.0"] })).result).toMatchObject({
    protocolVersion: "2.0",
  });
  expect((await next("sessions/listDisk", {})).result).toMatchObject({ sessions: [] });
  expect((await next("session-v2/sessions/list", {})).error?.code).toBe(-32601);
  const replacement = portRequest(h.connect(2));
  expect((await replacement("session-v2/projects/list", { hostId: h.hostId })).error?.code).toBe(
    -32600,
  );
});

test("normal dispatch fences Host, project, window, version and old catalog access", async () => {
  offline();
  const host = await temporaryHost();
  const second = await temporaryHost();
  const { DesktopHostClient } =
    await import("../packages/desktop/src/preload/desktop-host-client.js");
  const { createMobileSessionV2Reader } = await import("../apps/mobile/src/session-v2.js");
  const a = host.session();
  const b = host.session(fixture.otherSession, fixture.projectB);
  const sameId = second.session();
  expect(host.register(a.frame)).toBe(true);
  expect(host.register(b.frame, fixture.projectB)).toBe(true);
  expect(second.register(sameId.frame)).toBe(true);
  host.session(fixture.oldSession);
  expect(second.hostId).not.toBe(host.hostId);
  const scope = { hostId: host.hostId, projectId: fixture.projectA, sessionId: a.sessionId };
  const port = host.connect();
  const ask = wire(port);
  expect(
    await ask("initialize", { sessionVersions: [1, 4] }).catch((error: unknown) => error),
  ).toMatchObject({
    code: -32020,
    data: { supportedSessionVersions: [2, 3] },
    message: expect.stringContaining("Upgrade"),
  });
  expect(
    await ask("session-v2/sessions/readOutput", scope).catch((error: unknown) => error),
  ).toMatchObject({ code: -32600 });

  const phone = createMobileSessionV2Reader(host.hostId, ask as SessionV2Request);
  const { reader } = phone;
  await reader.initialize();
  expect(
    await reader
      .readOutput({ ...scope, sessionId: fixture.oldSession })
      .catch((error: unknown) => error),
  ).toMatchObject({ code: -32010 });
  const bPage = await reader.readOutput({
    ...scope,
    projectId: fixture.projectB,
    sessionId: b.sessionId,
  });
  expect(
    await reader
      .readItem({ ...bPage.items[0].detail, projectId: fixture.projectA })
      .catch((error: unknown) => error),
  ).toMatchObject({ code: -32010 });

  const restricted = wire(host.connect(2));
  await restricted("initialize", { sessionVersions: [2] });
  expect(await restricted("session-v2/projects/list", { hostId: host.hostId })).toMatchObject({
    projects: [{ projectId: fixture.projectB }],
  });
  expect(
    await restricted("session-v2/sessions/readOutput", scope).catch((error: unknown) => error),
  ).toMatchObject({ code: -32010 });
  const { hostId, projectId } = scope;
  expect(
    await restricted("session-v2/sessions/list", { hostId, projectId }).catch(
      (error: unknown) => error,
    ),
  ).toMatchObject({
    code: -32010,
  });

  const otherHost = wire(second.connect());
  await otherHost("initialize", { sessionVersions: [2] });
  expect(
    await otherHost("session-v2/sessions/readOutput", scope).catch((error: unknown) => error),
  ).toMatchObject({ code: -32010 });
  phone.reconnect(otherHost as SessionV2Request);
  expect(
    ((await reader.readOutput(scope).catch((error: unknown) => error)) as Error).message,
  ).toContain("authenticated Host");
  expect(reader.output(scope)).toBeUndefined();

  const desktop = new DesktopHostClient(1500);
  cleanups.push(() => desktop.disconnect("unavailable"));
  await desktop.attach(host.connect());
  expect(await desktop.sessionV2.readOutput(scope)).toMatchObject({
    journal: { status: "ok" },
  });
  host.server.setOwner(a.sessionId, 3);
  expect(await desktop.sessionV2.listSessions({ hostId, projectId })).toMatchObject({
    sessions: [],
  });
  expect(await desktop.sessionV2.readOutput(scope).catch((error: unknown) => error)).toMatchObject({
    code: -32010,
  });
  host.server.setOwner(a.sessionId, null);

  // Revoke after storage produced a valid page but before the Host sends it.
  host.beforeOutput(async () => {
    host.projects[0].revision++;
  });
  expect(await desktop.sessionV2.readOutput(scope).catch((error: unknown) => error)).toMatchObject({
    code: -32010,
  });
});

test("directory cursors cross sparse pages without disclosing filtered rows and restart after grant changes", async () => {
  offline();
  const host = await temporaryHost();
  const scope = { hostId: host.hostId, projectId: fixture.projectA };
  for (let index = 0; index < 132; index++) {
    const sessionId = "fixture-" + String(index).padStart(3, "0");
    const rootId = index === 127 ? "removed-root" : undefined;
    const { frame } = host.session(sessionId, scope.projectId, rootId);
    expect(host.register(frame)).toBe(true);
    if (index !== 5 && index !== 127 && index !== 129) host.server.setOwner(sessionId, 2);
  }
  const ask = wire(host.connect());
  await ask("initialize", { sessionVersions: [2] });
  const first = await ask("session-v2/sessions/list", scope);
  const second = await ask("session-v2/sessions/list", { ...scope, after: first.next! });
  const last = await ask("session-v2/sessions/list", { ...scope, after: second.next! });
  expect(first.sessions.map(({ sessionId }) => sessionId)).toEqual(["fixture-005"]);
  expect(second.sessions).toEqual([]);
  expect(last.sessions.map(({ sessionId }) => sessionId)).toEqual(["fixture-129"]);
  expect(last.next).toBeUndefined();
  expect([first.directoryVersion, second.directoryVersion, last.directoryVersion]).toEqual([
    132, 132, 132,
  ]);
  for (const token of [first.next!, second.next!]) {
    expect(token).toHaveLength(208);
    expect(Buffer.from(token, "base64url").includes(Buffer.from("fixture-"))).toBe(false);
  }
  const corrupt = first.next!.replace(/^./, (char) => (char === "a" ? "b" : "a"));
  expect(
    await ask("session-v2/sessions/list", { ...scope, after: corrupt }).catch((error) => error),
  ).toMatchObject({ code: -32021 });
  expect(
    await ask("session-v2/sessions/list", { ...scope, after: "fixture-063" }).catch(
      (error) => error,
    ),
  ).toMatchObject({ code: -32021 });
  expect(
    await ask("session-v2/sessions/list", {
      ...scope,
      projectId: fixture.projectB,
      after: first.next!,
    }).catch((error) => error),
  ).toMatchObject({ code: -32021 });
  expect(
    await ask("session-v2/sessions/readOutput", { ...scope, sessionId: "fixture-127" }).catch(
      (error) => error,
    ),
  ).toMatchObject({ code: -32010 });
  host.server.setOwner("fixture-003", 1);
  expect(
    await ask("session-v2/sessions/list", { ...scope, after: first.next! }).catch((error) => error),
  ).toMatchObject({ code: -32021 });
  expect(
    (await ask("session-v2/sessions/list", scope)).sessions.map(({ sessionId }) => sessionId),
  ).toEqual(["fixture-003", "fixture-005"]);
  host.projects[0].roots = [{ id: "removed-root", path: host.base, identity: "replacement" }];
  expect(
    await ask("session-v2/sessions/list", { ...scope, after: second.next! }).catch(
      (error) => error,
    ),
  ).toMatchObject({ code: -32021 });
  const newFirst = await ask("session-v2/sessions/list", scope);
  const newSecond = await ask("session-v2/sessions/list", { ...scope, after: newFirst.next! });
  expect(newFirst.sessions).toEqual([]);
  expect(newSecond.sessions.map(({ sessionId }) => sessionId)).toEqual(["fixture-127"]);
  host.manager.migrateSessionMainRoot(
    "fixture-005",
    { projectId: scope.projectId, mainRootId: "removed-root" },
    host.base,
  );
  host.server.sessionV2WorkspaceChanged("fixture-005");
  expect(
    await ask("session-v2/sessions/list", { ...scope, after: newSecond.next }).catch(
      (error) => error,
    ),
  ).toMatchObject({ code: -32021 });
  expect(
    (await ask("session-v2/sessions/list", scope)).sessions.map(({ sessionId }) => sessionId),
  ).toEqual(["fixture-005"]);
}, 30_000);

test("output resumes through its workbench handoff while a real loss revokes an in-flight page", async () => {
  offline();
  const host = await temporaryHost();
  const { DesktopHostClient } =
    await import("../packages/desktop/src/preload/desktop-host-client.js");
  const { frame, journal, sessionId } = host.session();
  journal.append({ type: "text_delta", text: "second" });
  journal.append({ type: "text_delta", text: "third" });
  expect(host.register(frame)).toBe(true);
  const scope = { hostId: host.hostId, projectId: fixture.projectA, sessionId };
  const desktop = new DesktopHostClient(1500);
  cleanups.push(() => desktop.disconnect("unavailable"));
  await desktop.attach(host.connect());
  const reader = desktop.sessionV2;
  const first = await reader.readOutput({ ...scope, limit: 1 });
  if (first.journal.status !== "ok") throw Error("Missing first page");
  host.beforeOutput(async () => {
    host.server.setOwner(sessionId, 1);
  });
  const second = await reader.readOutput({ ...scope, limit: 1 });
  expect(second.journal).toMatchObject({
    from: first.journal.next,
    through: first.journal.through,
  });
  if (second.journal.status !== "ok") throw Error("Missing second page");
  const committed = second.journal.next;
  expect(reader.output(scope)?.items.map(({ preview }) => preview)).toEqual([undefined, "second"]);
  host.beforeOutput(async () => {
    host.server.setOwner(sessionId, 2);
    host.server.setOwner(sessionId, 1);
  });
  expect(await reader.readOutput(scope).catch((error) => error)).toMatchObject({ code: -32010 });
  expect(reader.output(scope)).toBeUndefined();
  host.beforeOutput(undefined);
  const final = await reader.readOutput({
    ...scope,
    after: committed,
    through: second.journal.through,
  });
  expect(final.journal).toMatchObject({ from: committed, complete: true });
  expect(final.items.map(({ preview }) => preview)).toEqual(["third"]);
});

test("replacement and denial prevent late or malformed replies from exposing cached output", async () => {
  const { SessionV2Reader } = await import("../packages/web/src/session-v2.js");
  const reader = new SessionV2Reader();
  const scope = { hostId: "host", projectId: "project", sessionId: "session" };
  const hello = {
    hostId: scope.hostId,
    sessionVersion: 2,
    capabilities: { methods: sessionReadMethods, maxPageFrames: 64 },
  };
  const late = Promise.withResolvers<unknown>();
  const started = Promise.withResolvers<void>();
  const page = (from: string, next: string, through = "end") => ({
    ...scope,
    state: { stateVersion: 1, status: { kind: "active" } },
    journal: {
      status: "ok",
      from,
      next,
      through,
      complete: next === through,
      historicalGap: false,
    },
    items: [],
    turns: [],
  });
  reader.attach(async (method, params) => {
    if (method === "initialize") return hello;
    if (params.after === undefined) return page("start", "committed");
    started.resolve();
    return late.promise;
  }, scope.hostId);
  await reader.readOutput(scope);
  expect(reader.output(scope)?.cursor).toBe("committed");
  const previous = reader.readOutput(scope);
  await started.promise;
  reader.attach(async (method, params) => {
    if (method === "initialize") return hello;
    expect(params.after).toBe("committed");
    throw Object.assign(new Error("Guest denied"), { code: -32010 });
  }, scope.hostId);
  expect(reader.output(scope)).toBeUndefined();
  expect(await reader.readOutput(scope).catch((error) => error)).toMatchObject({ code: -32010 });
  late.resolve(page("committed", "end"));
  await expect(previous).rejects.toThrow("connection changed");
  expect(reader.output(scope)).toBeUndefined();
  reader.attach(async (method, params) => {
    if (method === "initialize") return hello;
    expect(params.after).toBeUndefined();
    return { ...page("start", "end"), state: { stateVersion: -1, status: { kind: "active" } } };
  }, scope.hostId);
  await expect(reader.readOutput(scope)).rejects.toThrow("Invalid session protocol reply");
  expect(reader.output(scope)).toBeUndefined();
});

test("the reader retains a bounded output window and evicts least recently updated sessions", async () => {
  const { SessionV2Reader } = await import("../packages/web/src/session-v2.js");
  const reader = new SessionV2Reader();
  const scope = { hostId: "host", projectId: "project", sessionId: "long" };
  reader.attach(async (method, params) => {
    if (method === "initialize")
      return {
        sessionVersion: 2,
        hostId: scope.hostId,
        capabilities: { methods: sessionReadMethods, maxPageFrames: 64 },
      };
    const from = Number(params.after ?? 0);
    const length = params.sessionId === scope.sessionId ? 64 : 1;
    const next = from + length;
    const through = length === 64 ? 320 : 1;
    const session = { ...scope, sessionId: params.sessionId };
    const source = { runtime: "native", producer: "protocol" };
    const items = Array.from({ length }, (_, index) => {
      const sequence = from + index + 1;
      const itemId = "item-" + sequence;
      return {
        itemId,
        kind: "text_delta",
        sequence,
        source,
        detail: { ...session, itemId, after: String(sequence - 1) },
      };
    });
    return {
      ...session,
      state: { stateVersion: 1, status: { kind: "active" } },
      journal: {
        status: "ok",
        from: String(from),
        next: String(next),
        through: String(through),
        complete: next === through,
        historicalGap: false,
      },
      items,
      turns: items.map(({ sequence }) => ({
        turnId: "turn-" + sequence,
        sequence,
        source,
        status: { kind: "active" },
      })),
    };
  }, scope.hostId);
  for (let page = 0; page < 5; page++) await reader.readOutput(scope);
  expect(reader.output(scope)).toMatchObject({ cursor: "320" });
  expect(reader.output(scope)?.items).toHaveLength(256);
  expect(reader.output(scope)?.items[0].sequence).toBe(65);
  expect(reader.output(scope)?.turns).toHaveLength(128);
  for (let session = 1; session <= 32; session++) {
    await reader.readOutput({ ...scope, sessionId: "session-" + session });
  }
  expect(reader.output(scope)).toBeUndefined();
  expect(reader.output({ ...scope, sessionId: "session-32" })?.items).toHaveLength(1);
});

test("journal damage, invalid cursors and genuine retention expiry are different replies", async () => {
  offline();
  const host = await temporaryHost();
  const damaged = host.session("damaged");
  const expired = host.session("expired");
  expect(host.register(damaged.frame)).toBe(true);
  expect(host.register(expired.frame)).toBe(true);
  const ask = wire(host.connect());
  await ask("initialize", { sessionVersions: [2] });
  const scope = { hostId: host.hostId, projectId: fixture.projectA };
  expect(
    await ask("session-v2/sessions/readOutput", {
      ...scope,
      sessionId: damaged.sessionId,
      after: expired.outputCursor,
    }),
  ).toMatchObject({ journal: { status: "invalid_cursor" }, items: [] });
  truncateSync(join(host.root, damaged.sessionId, "output-journal.jsonl"), 0);
  expect(
    await ask("session-v2/sessions/readOutput", {
      ...scope,
      sessionId: damaged.sessionId,
      after: damaged.outputCursor,
    }),
  ).toMatchObject({ journal: { status: "gap" }, items: [], turns: [] });

  const huge = { type: "text_delta" as const, text: "x".repeat(15 * 1024 * 1024) };
  let through = expired.outputCursor;
  for (let index = 0; index < 14; index++) through = expired.journal.append(huge);
  expect(
    await ask("session-v2/sessions/readOutput", {
      ...scope,
      sessionId: expired.sessionId,
      after: expired.outputCursor,
      through,
    }),
  ).toMatchObject({ journal: { status: "expired" }, items: [], turns: [] });
  expect(
    await ask("session-v2/sessions/readOutput", {
      ...scope,
      sessionId: expired.sessionId,
      after: through,
    }),
  ).toMatchObject({ journal: { status: "ok", complete: true } });
  expired.journal.append({ type: "text_delta", text: "retained ending" });
  const expiredScope = { ...scope, sessionId: expired.sessionId };
  const latest = await ask("session-v2/sessions/readOutput", { ...expiredScope, history: {} });
  expect(latest).toMatchObject({
    journal: { status: "ok", complete: true, earlier: true, historicalGap: true },
  });
  expect(latest.items.map(({ preview }) => preview)).toContain("retained ending");
  const item = latest.items.find(({ preview }) => preview === "retained ending")!;
  expect(await ask("session-v2/sessions/readItem", item.detail)).toMatchObject({
    status: "ok",
    text: "retained ending",
  });
  expect(
    await ask("session-v2/sessions/readOutput", {
      ...expiredScope,
      history: { before: expired.outputCursor },
    }),
  ).toMatchObject({ journal: { status: "expired" } });
}, 30_000);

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
  const ask = wire(host.connect());
  const { hostId } = await ask("initialize", { sessionVersions: [2] });
  const projectId = fixture.projectA;
  expect(await ask("session-v2/sessions/list", { hostId, projectId })).toMatchObject({
    sessions: [{ sessionId: "recoverable" }, { sessionId: fixture.session }].sort((a, b) =>
      a.sessionId.localeCompare(b.sessionId),
    ),
  });
  expect(
    (await ask("session-v2/sessions/readOutput", { hostId, projectId, sessionId: fixture.session }))
      .items,
  ).toContainEqual(expect.objectContaining({ preview: fixture.outputText }));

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

test("the mobile reader opens the latest page even after a cold start and retires refused output", async () => {
  const { MobileSessionReads } = await import("../packages/web/src/hooks/mobileSessionReads.js");
  offline();
  const host = await temporaryHost();
  const a = host.session("phone-read");
  expect(host.register(a.frame)).toBe(true);
  const old = host.session("no-registration");
  expect(host.register({ ...old.frame, requestId: "legacy" })).toBe(false);
  const values = new Map<string, string>();
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const storage = () => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  });
  let authorized = true;
  const auth = {
    type: "auth.ok" as const,
    sessionReadHostId: host.hostId,
    device: { id: "paired-device", name: "Phone fixture", createdAt: 1 },
  };
  const connect = (read: InstanceType<typeof MobileSessionReads>, event = auth) =>
    read.connect(event, (request) => {
      if (request.type !== "session.v2.read") return false;
      requests.push(request);
      const { method, params, requestId } = request;
      void host.mobile(method, params, authorized).then((reply) => {
        const response = { type: "session.v2.reply" as const, requestId, ...reply };
        read.observe(response);
        read.observe(response);
      });
      return true;
    });
  const legacy = () => {
    throw new Error("registered Session fell back to legacy");
  };
  const outputReads = () =>
    requests.filter(({ method }) => method === "session-v2/sessions/readOutput").map(({ params }) => params);
  for (let i = 0; i < 140; i++) a.journal.append({ type: "text_delta", text: "initial-" + i });
  const reader = new MobileSessionReads(storage);
  connect(reader);
  await reader.refreshCatalog();
  const shown: string[] = [];
  reader.subscribe(() => {
    const latest = reader.getSnapshot().selection?.output?.items.at(-1)?.preview;
    if (latest) shown.push(latest);
  });
  await reader.select(a.sessionId, legacy, () => {});
  await reader.refreshCatalog();
  const first = reader.getSnapshot().selection?.output;
  expect(shown).toEqual(["initial-139"]);
  expect(outputReads()).toHaveLength(1);
  expect(outputReads()[0].history).toEqual({});
  expect(first?.items).toHaveLength(64);
  expect(first?.historyBefore).toBeDefined();
  expect(reader.getSnapshot().sessions.map((item) => item.sessionId)).toEqual([a.sessionId]);
  const checkpoint = first?.cursor;
  expect(checkpoint).toBeDefined();
  expect(values.get("cs.sessionReadCheckpoints")).toContain(checkpoint!);
  reader.disconnect();
  expect(reader.getSnapshot().selection?.output).toBeUndefined();

  for (let i = 0; i < 100; i++) a.journal.append({ type: "text_delta", text: "offline-" + i });
  requests.length = 0;
  const reopened = new MobileSessionReads(storage);
  connect(reopened);
  await reopened.select(a.sessionId, legacy, () => {});
  expect(outputReads()).toHaveLength(1);
  expect(outputReads()[0].history).toEqual({});
  expect(outputReads()[0].through).toBeUndefined();
  const latest = reopened.getSnapshot().selection!.output!;
  expect(latest.items.at(-1)?.preview).toBe("offline-99");
  await reopened.loadEarlier();
  expect(outputReads().at(-1)?.history).toEqual({ before: latest.historyBefore });
  expect(reopened.getSnapshot().selection?.history?.items.at(-1)?.preview).toBe("offline-35");
  a.journal.append({ type: "text_delta", text: "while browsing" });
  await reopened.refresh();
  expect(outputReads().at(-1)?.after).toBe(latest.cursor);
  expect(reopened.getSnapshot().selection?.output?.items.at(-1)?.preview).toBe("while browsing");
  expect(reopened.getSnapshot().selection?.history?.items.at(-1)?.preview).toBe("offline-35");

  let oldOpened = 0;
  await reopened.select(
    old.sessionId,
    () => {
      oldOpened++;
    },
    () => {},
  );
  expect(oldOpened).toBe(1);
  expect(reopened.getSnapshot().selection?.phase).toBe("legacy");
  await reopened.select(a.sessionId, legacy, () => {});
  authorized = false;
  await reopened.refresh();
  expect(reopened.getSnapshot().selection).toEqual({ sessionId: a.sessionId, phase: "denied" });
  expect(values.get("cs.sessionReadCheckpoints")).toBe("[]");

  connect(reopened, { ...auth, sessionReadHostId: "00000000-0000-0000-0000-000000000001" });
  await reopened.refresh();
  expect(reopened.getSnapshot().status).toBe("denied");
  expect(reopened.getSnapshot().selection?.output).toBeUndefined();
  connect(reopened, { ...auth, sessionReadHostId: "" });
  await reopened.refresh();
  expect(reopened.getSnapshot().selection?.phase).toBe("upgrade");
});

test("a mobile input scope survives live refresh but expires on reconnect or project denial", async () => {
  offline();
  const host = await temporaryHost();
  const { MobileSessionReads } = await import("../packages/web/src/hooks/mobileSessionReads.js");
  const work = host.session("phone-write-scope");
  expect(host.register(work.frame)).toBe(true);
  const reader = new MobileSessionReads(() => undefined);
  cleanups.push(() => reader.disconnect());
  const auth = {
    type: "auth.ok" as const,
    sessionReadHostId: host.hostId,
    device: { id: "paired-device", name: "Phone fixture", createdAt: 1 },
  };
  let allowed = true;
  const submissions: unknown[] = [];
  const connect = () =>
    reader.connect(auth, (event) => {
      if (event.type !== "session.v2.read") return false;
      const { method, params, requestId } = event;
      const send = (reply: Awaited<ReturnType<typeof host.mobile>>) =>
        reader.observe({ type: "session.v2.reply", requestId, ...reply });
      if (method === "session-v2/sessions/submitInput") {
        submissions.push(params);
        const { channel: _channel, input: _input, ...key } = params;
        send({ result: { receipt: { ...key, status: "accepted", turnId: work.runId } } });
      } else {
        void host.mobile(method, params, allowed).then(send);
      }
      return true;
    });
  connect();
  const onLegacy = () => {
    throw new Error("registered Session fell back to legacy");
  };
  await reader.select(work.sessionId, onLegacy, () => {});
  const first = (await reader.inputScope(work.sessionId))!;
  await reader.refreshCatalog();
  const opened = reader.getSnapshot();
  await reader.refresh();
  expect(reader.getSnapshot()).toBe(opened);
  work.journal.append({ type: "text_delta", text: "another live refresh" });
  await reader.refresh();
  expect(await reader.submitInput(first, "ordinary-input", { text: "draft" })).toMatchObject({
    status: "accepted",
    turnId: work.runId,
  });

  connect();
  await reader.refresh();
  await expect(reader.submitInput(first, "stale-socket", { text: "draft" })).rejects.toThrow();
  const second = (await reader.inputScope(work.sessionId))!;
  await reader.refreshCatalog();
  allowed = false;
  await reader.refreshCatalog();
  await expect(reader.inputScope(work.sessionId)).rejects.toThrow();
  await expect(reader.submitInput(second, "revoked-project", { text: "draft" })).rejects.toThrow();
  expect(submissions).toHaveLength(1);
});

test("older output pages preserve the live checkpoint and reach the first Item", async () => {
  offline();
  const host = await temporaryHost();
  const { SessionV2Reader } = await import("../packages/web/src/session-v2.js");
  const a = host.session("paged-history");
  expect(host.register(a.frame)).toBe(true);
  const scope = { hostId: host.hostId, projectId: fixture.projectA, sessionId: a.sessionId };
  for (let i = 0; i < 370; i++) a.journal.append({ type: "text_delta", text: "page item " + i });
  const ask = wire(host.connect());
  const phone = new SessionV2Reader();
  phone.attach(ask as SessionV2Request, host.hostId);
  let page;
  do {
    page = await phone.readOutput(scope);
  } while (page.journal.status === "ok" && !page.journal.complete);
  const live = phone.output(scope)!;
  const checkpoint = live.cursor;
  expect(live.items).toHaveLength(256);
  const history = [];
  let before = live.historyBefore;
  while (before) {
    const page = await phone.readHistory(scope, before);
    expect(page.items.length).toBeLessThanOrEqual(64);
    expect(page.journal).toMatchObject({
      status: "ok",
      historicalGap: false,
      through: before,
      complete: true,
    });
    if (page.journal.status !== "ok") throw new Error("History unavailable");
    history.unshift(...page.items);
    before = page.journal.earlier ? page.journal.from : undefined;
  }
  expect(history).toHaveLength(115);
  const first = await ask("session-v2/sessions/readOutput", { ...scope, limit: 1 });
  expect(history[0].kind).toBe("session_started");
  expect(history[0]).toEqual(first.items[0]);
  expect([...history, ...live.items].map(({ sequence }) => sequence)).toEqual(
    Array.from({ length: 371 }, (_, i) => i + 1),
  );
  expect(phone.checkpoint(scope)).toBe(checkpoint);
  a.journal.append({ type: "text_delta", text: "new live item" });
  const delta = await phone.readOutput(scope);
  expect(delta.items).toMatchObject([{ preview: "new live item" }]);
  expect((await phone.readOutput(scope)).items).toEqual([]);
});

test("project revocation clears every session checkpoint and invalidates replies in flight", async () => {
  offline();
  const host = await temporaryHost();
  const { MobileSessionReads } = await import("../packages/web/src/hooks/mobileSessionReads.js");
  const [a, b, c] = [
    host.session("phone-a"),
    host.session("phone-b"),
    host.session("phone-c", fixture.projectB),
  ];
  for (const session of [a, b, c])
    expect(host.register(session.frame, session === c ? fixture.projectB : fixture.projectA)).toBe(
      true,
    );
  const values = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  });
  const reader = new MobileSessionReads(storage);
  let projects = [fixture.projectA, fixture.projectB];
  let hold = false;
  const delayed = Promise.withResolvers<() => void>();
  const connect = (phone: typeof reader, deviceId: string) =>
    phone.connect(
      {
        type: "auth.ok",
        sessionReadHostId: host.hostId,
        device: { id: deviceId, name: "Fixture", createdAt: 1 },
      },
      (event) => {
        if (event.type !== "session.v2.read") return false;
        void host.mobile(event.method, event.params, projects).then((reply) => {
          const finish = () =>
            phone.observe({ type: "session.v2.reply", requestId: event.requestId, ...reply });
          if (hold && event.method === "session-v2/sessions/readOutput") {
            hold = false;
            delayed.resolve(finish);
          } else finish();
        });
        return true;
      },
    );
  const checkpoints = () =>
    new Map<string, string>(JSON.parse(values.get("cs.sessionReadCheckpoints") ?? "[]"));
  const key = (device: string, project: string, session: string) =>
    JSON.stringify([host.hostId, device, project, session]);
  const onLegacy = () => {
    throw new Error("registered Session fell back to legacy");
  };
  const select = (phone: typeof reader, session: string) =>
    phone.select(session, onLegacy, () => {});
  const other = new MobileSessionReads(storage);
  connect(other, "other-device");
  await select(other, a.sessionId);
  await other.refreshCatalog();
  other.disconnect();
  connect(reader, "primary-device");
  await reader.refreshCatalog();
  for (const { sessionId } of [b, c, a]) await select(reader, sessionId);
  const before = checkpoints();
  expect(before.size).toBe(4);

  hold = true;
  const refresh = reader.refresh();
  const reply = await delayed.promise;
  projects = [fixture.projectB];
  await reader.refreshCatalog();
  expect(reader.getSnapshot().selection?.phase).toBe("denied");
  reply();
  await refresh;
  expect(reader.getSnapshot().selection?.phase).toBe("denied");
  expect(reader.getSnapshot().selection?.output).toBeUndefined();
  const anotherProject = key("primary-device", fixture.projectB, c.sessionId);
  const anotherDevice = key("other-device", fixture.projectA, a.sessionId);
  const remaining = new Map([
    [anotherDevice, before.get(anotherDevice)!],
    [anotherProject, before.get(anotherProject)!],
  ]);
  expect(checkpoints()).toEqual(remaining);
  reader.disconnect();
  const reopened = new MobileSessionReads(storage);
  connect(reopened, "primary-device");
  await reopened.refreshCatalog();
  await select(reopened, b.sessionId);
  expect(reopened.getSnapshot().selection?.phase).toBe("denied");
  expect(checkpoints()).toEqual(remaining);
  reopened.disconnect(true);
  expect(checkpoints()).toEqual(new Map([[anotherDevice, before.get(anotherDevice)!]]));
});

test("history bytes require the owned Item and its immutable staged copy after reopening storage", async () => {
  offline();
  const h = await temporaryHost();
  const session = h.session();
  expect(h.register(session.frame)).toBe(true);
  const bytes = Buffer.from("%PDF-1.4\noriginal\n");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const leaf = sha256.slice(0, 16) + "-sample.pdf";
  const attachmentId = "att_" + sha256.slice(0, 16) + "_11111111-1111-1111-1111-111111111111";
  const dir = join(h.base, ".code-shell", "attachments", session.sessionId);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, leaf);
  writeFileSync(path, bytes);
  session.journal.append({
    type: "session_user_message",
    text: "",
    historyAttachments: {
      text: "recorded message",
      files: [{ attachmentId, leaf, name: "sample.pdf", mime: "application/pdf", size: bytes.length, sha256 }],
    },
  });
  session.journal.append({
    type: "session_user_message",
    text: "legacy message",
    attachments: [{ name: "sample.pdf", size: bytes.length, path }],
  });
  const scope = { hostId: h.hostId, projectId: fixture.projectA, sessionId: session.sessionId };
  h.reopen();
  const reply = await h.mobile("session-v2/sessions/readOutput", scope);
  expect("result" in reply).toBe(true);
  if (!("result" in reply)) throw Error("Output read failed");
  const output = sessionV2["session-v2/sessions/readOutput"].result.parse(reply.result);
  const bound = output.items.find(({ preview }) => preview === "recorded message")!;
  const legacy = output.items.find(({ preview }) => preview === "legacy message")!;
  expect(bound.attachments).toEqual([{ attachmentId, name: "sample.pdf", mime: "application/pdf", size: bytes.length }]);
  expect(JSON.stringify(bound)).not.toContain(sha256);
  expect(JSON.stringify(bound)).not.toContain(leaf);
  expect(legacy.attachmentsUnavailable).toBe(true);
  const ref = { ...bound.detail, attachmentId };
  expect(await h.attachment({ ...legacy.detail, attachmentId })).toEqual({ status: "missing" });
  expect(await h.attachment({ ...ref, projectId: fixture.projectB })).toEqual({ status: "denied" });
  expect(await h.attachment(ref)).toEqual({ status: "ok", name: "sample.pdf", mime: "application/pdf", bytes });
  writeFileSync(path, Buffer.alloc(bytes.length, 42));
  expect(await h.attachment(ref)).toEqual({ status: "unavailable" });
  rmSync(path);
  const other = join(h.base, "same-bytes.pdf");
  writeFileSync(other, bytes);
  symlinkSync(other, path);
  expect(await h.attachment(ref)).toEqual({ status: "unavailable" });
});

test.each([
  { text: "q".repeat(30_000), parts: 1 },
  { text: "q".repeat(36_000), parts: 2 },
  { text: "⛅".repeat(13_000) + "汉".repeat(12_000), parts: 3 },
])(
  "history restores old attachment records with $parts frame(s) across pages",
  async ({ text, parts }) => {
    offline();
    const h = await temporaryHost();
    const { readOutputJournal } = await import("@cjhyy/code-shell-core/internal");
    const session = h.session();
    expect(h.register(session.frame)).toBe(true);
    const bytes = Buffer.from("%PDF-1.4\nfragment fixture\n");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const leaf = sha256.slice(0, 16) + "-sample.pdf";
    const attachmentId = "att_" + sha256.slice(0, 16) + "_11111111-1111-1111-1111-111111111111";
    const dir = join(h.base, ".code-shell", "attachments", session.sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, leaf), bytes);
    const publicFile = {
      attachmentId,
      name: "sample.pdf",
      mime: "application/pdf",
      size: bytes.length,
    };
    // Shape emitted by the previous writer, including the duplicated display text.
    const event = {
      type: "session_user_message",
      text: "",
      historyAttachments: { text, files: [{ ...publicFile, leaf, sha256 }] },
      transcriptMessage: { cwd: h.base, content: [{ type: "text", text }] },
    } satisfies StreamEvent;
    const through = session.journal.append(event);
    const first = readOutputJournal(h.root, session.sessionId, { after: session.outputCursor });
    expect(first.frames.length).toBe(parts);
    expect(first.frames[0]?.fragment?.total ?? 1).toBe(parts);
    if (parts === 3) {
      const chunk = Buffer.from(first.frames[0]!.fragment!.data, "base64");
      expect(() => new TextDecoder("utf-8", { fatal: true }).decode(chunk)).toThrow();
    }
    const largeEnd = session.journal.append({
      type: "text_delta",
      text: "z".repeat(2 * 1024 * 1024),
    });
    const scope = { hostId: h.hostId, projectId: fixture.projectA, sessionId: session.sessionId };
    const call = wire(h.connect());
    const page = (position: Partial<SessionV2Params<"session-v2/sessions/readOutput">>) =>
      call("session-v2/sessions/readOutput", { ...scope, limit: 1, ...position });
    h.reopen();
    await call("initialize", { sessionVersions: [2] });
    const forward = await page({ after: session.outputCursor, through });
    const item = forward.items[0]!;
    expect(item).toMatchObject({
      kind: "session_user_message",
      preview: text.slice(0, 2048),
      attachments: [publicFile],
      itemId: createHash("sha256").update(first.frames[0]!.cursor).digest("hex"),
    });
    expect(forward.journal).toMatchObject({
      next: first.frames[0]!.cursor,
      through,
      complete: parts === 1,
    });
    const details = await call("session-v2/sessions/readItem", item.detail);
    expect(details).toMatchObject({ status: "ok", text, truncated: false });
    const ref = { ...item.detail, attachmentId };
    expect(await h.attachment(ref)).toEqual({
      status: "ok",
      name: publicFile.name,
      mime: publicFile.mime,
      bytes,
    });
    if (parts > 1) {
      const continuation = await page({ after: first.frames[0]!.cursor, through });
      expect(continuation.items).toEqual([]);
      expect(await h.attachment({ ...ref, after: first.frames[0]!.cursor })).toEqual({
        status: "missing",
      });
    }
    const backward = await page({ history: { before: first.frames[0]!.cursor } });
    expect(backward.items).toEqual([item]);
    expect(backward.journal).toMatchObject({ through: first.frames[0]!.cursor, complete: true });
    const normalLarge = await page({ after: through, through: largeEnd });
    expect(normalLarge.items[0]).toMatchObject({ kind: "large_output" });
    expect(normalLarge.items[0]?.attachments).toBeUndefined();

    if (parts === 3) {
      const journal = join(h.root, session.sessionId, "output-journal.jsonl");
      const original = readFileSync(journal, "utf8");
      const records = original.trimEnd().split("\n");
      const missing = [...records.slice(0, 3), ...records.slice(4)];
      const reordered = [
        records[0],
        records[1],
        records[2],
        records[4],
        records[3],
        ...records.slice(5),
      ];
      for (const damaged of [missing, reordered]) {
        writeFileSync(journal, damaged.join("\n") + "\n");
        const output = await page({ after: session.outputCursor, through });
        expect(output.journal.status).toBe("gap");
        expect(output.items).toEqual([]);
        expect(await h.attachment(ref)).toEqual({ status: "missing" });
      }
    }
  },
);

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
  reader.connect({
    type: "auth.ok",
    sessionReadHostId: "00000000-0000-0000-0000-000000000001",
    device: { id: "phone", name: "Fixture", createdAt: 1 },
  }, (request) => {
    if (request.type !== "session.v2.read") return false;
    reader.observe({
      type: "session.v2.reply",
      requestId: request.requestId,
      error: { code: -32602, message: "Old initialize validator" },
    });
    return true;
  });
  await reader.refreshCatalog();
  expect(reader.getSnapshot().status).toBe("upgrade");
  await expect(reader.inputScope("work")).rejects.toThrow("升级");
});

test("mobile directory and process summaries use authorized V2 rows, distinct tool owners and live evidence", async () => {
  offline();
  const host = await temporaryHost();
  const a = host.session("parallel-a");
  const b = host.session("parallel-b");
  expect(host.register(a.frame)).toBe(true);
  expect(host.register(b.frame)).toBe(true);
  host.manager.updateSessionState(b.sessionId, { origin: "automation", status: "model_error" });
  const scope = { hostId: host.hostId, projectId: fixture.projectA };
  const page = await host.mobile("session-v2/sessions/list", scope);
  expect(page).toMatchObject({
    activity: {
      sessions: [
        { sessionId: a.sessionId, status: "active" },
        { sessionId: b.sessionId, origin: "automation", status: "failed", updatedAt: expect.any(Number) },
      ],
    },
  });
  if (!("result" in page)) throw Error("no page");
  expect(sessionV2["session-v2/sessions/list"].result.safeParse(page.result).success).toBe(true);
  for (const agentId of ["left", "right"])
    a.journal.append({
      type: "tool_use_start",
      agentId,
      toolCall: { id: "same", toolName: "Read", args: { path: "private-fixture" } },
    });
  for (const agentId of ["right", "left"])
    a.journal.append({
      type: "tool_result",
      agentId,
      result: {
        id: "same",
        toolName: "Read",
        isError: agentId === "right",
        result: "private-fixture",
      },
    });
  a.journal.append({
    type: "assistant_message",
    message: { role: "assistant", content: "可读的最终答复" },
  } as StreamEvent);
  a.journal.append({ type: "turn_complete", reason: "completed", text: "可读的最终答复" });
  const target = { ...scope, sessionId: a.sessionId };
  host.reopen();
  const read = await host.mobile("session-v2/sessions/readOutput", target);
  if (!("result" in read)) throw Error("no output");
  const parsed = sessionV2["session-v2/sessions/readOutput"].result.parse(read.result);
  expect(read.activity?.steps).toHaveLength(4);
  expect(JSON.stringify(read.activity)).not.toContain("private-fixture");
  const { workSteps, activityLabel } = await import("../apps/mobile/src/work-activity.js");
  const { MobileActivityCache } = await import("../packages/web/src/hooks/mobileActivity.js");
  const activity = new MobileActivityCache();
  const method = "session-v2/sessions/readOutput";
  activity.observe(method, target, { ...read.activity, live: true });
  expect(activity.output(parsed, parsed.items).live).toBe(true);
  activity.reconnect();
  expect(activity.output(parsed, parsed.items).live).toBeUndefined();
  expect(activity.output({ ...parsed, projectId: "another" }, parsed.items).steps).toBeUndefined();
  activity.observe(method, target, { steps: [], live: false });
  const recovered = activity.output(parsed, parsed.items);
  expect(recovered.live).toBe(false);
  const rows = workSteps([...parsed.items, ...parsed.items], recovered.steps);
  expect(
    rows.filter((row) => row.step).map((row) => [row.item.source.agentId, row.step!.status]),
  ).toEqual([
    ["left", "succeeded"],
    ["right", "failed"],
  ]);
  const reversed = workSteps([...parsed.items].reverse(), recovered.steps);
  expect(reversed.filter((row) => row.step).map((row) => [
    row.item.source.agentId, row.start?.source.agentId, row.start?.kind, row.step!.status,
  ])).toEqual([
    ["left", "left", "tool_use_start", "succeeded"],
    ["right", "right", "tool_use_start", "failed"],
  ]);
  expect(rows.filter((row) => row.item.preview === "可读的最终答复")).toHaveLength(1);
  expect(activityLabel({ status: "active" })).toBeUndefined();
  expect(activityLabel({ status: "active", live: true })).toBe("运行中");
  expect(activityLabel({ status: "failed" })).toBe("失败");
  expect(activityLabel({ status: "unknown" })).toBeUndefined();
  expect(await host.mobile("session-v2/sessions/readOutput", target, false)).not.toHaveProperty(
    "activity",
  );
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
      await call("initialize", { sessionVersions: [2], inputReceipts: true, ordinaryInput: true }),
    ).toMatchObject({ result: { sessionVersion: 2 } });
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
  expect(
    await b.call("session-v2/sessions/list", { hostId: h.hostId, projectId: fixture.projectA }),
  ).toMatchObject({ activity: { sessions: [{ sessionId }] } });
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

test("one mixed turn survives cold storage and a second phone's local native relay", async () => {
  const network = installFixtureNetworkGuard();
  cleanups.push(network.restore);
  const h = await temporaryHost();
  const { historyAttachmentInput } = await import("@cjhyy/code-shell-core/internal");
  const { stageImageBytes } =
    await import("../packages/server/src/attachment-service.js");
  const session = h.session("mixed-attachments");
  const other = h.session("other-attachments");
  expect(h.register(session.frame)).toBe(true);
  expect(h.register(other.frame)).toBe(true);
  const { sessionId } = session;
  const scope = { hostId: h.hostId, projectId: fixture.projectA, sessionId };
  const images = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC",
  ].map((value) => Buffer.from(value, "base64"));
  const files = [...images, Buffer.from("%PDF-1.4\n%%EOF\n")];
  const metas: import("@cjhyy/code-shell-core/internal").InputAttachmentMeta[] = [];
  const direct = await historyPhone(h, network, false, (batch) => {
    metas.push(...batch);
    session.journal.append({
      type: "session_user_message",
      text: "mixed",
      historyAttachments: historyAttachmentInput(batch, sessionId, "mixed"),
    });
  });
  const uploads = files.map((file, i) => ({
    clientId: "upload-" + i,
    name: i === 2 ? "notes.pdf" : "same.png",
    mime: i === 2 ? "application/pdf" : "image/png",
    size: file.length,
  }));
  const key = { ...scope, operationId: "mixed-input", inputId: "mixed-input" };
  const peer = await direct.open();
  await peer.call("initialize", { sessionVersions: [3] });
  expect((await peer.call("session-v2/sessions/prepareAttachments", {})).error.code).toBe(-32602);
  const prepared = await direct.command("prepareAttachments", { ...key, uploads });
  expect(prepared.result).toHaveLength(3);
  const attachments = await Promise.all(
    uploads.map(async (file, i) => {
      const { uploadId, putUrl } = prepared.result[i];
      const result = await direct.visit(putUrl, files[i], file.mime);
      expect(result.status).toBe(201);
      return { ...file, transport: "upload", uploadId };
    }),
  );
  const input = { ...key, channel: "mobile", input: { text: "mixed", attachments } };
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await direct.command("submitInput", input)).toMatchObject({
      result: { receipt: { status: "accepted", turnId: "mixed-turn" } },
    });
  expect(metas).toHaveLength(3);
  const pasted = await stageImageBytes({
    cwd: h.base,
    sessionId,
    name: "same.png",
    origin: "paste",
    mime: "image/png",
    bytes: images[1],
  });
  session.journal.append({
    type: "session_user_message",
    text: "desktop",
    historyAttachments: historyAttachmentInput([pasted], sessionId, "desktop"),
  });
  const initial = await direct.read(scope);
  await direct.stop();
  h.reopen();
  const phone = await historyPhone(h, network, true);
  expect(phone.id).not.toBe(direct.id);
  const page = await phone.read(scope);
  const mixed = page.result.items.find((item) => item.preview === "mixed");
  const desktop = page.result.items.find((item) => item.preview === "desktop");
  expect(mixed).toEqual(initial.result.items.find((item) => item.preview === "mixed"));
  expect(new Set(mixed.attachments.map((a) => a.attachmentId)).size).toBe(3);
  const fetchFile = (ref, thumbnail = false) =>
    phone.visit(
      "/api/v1/session-attachments/content?" +
        new URLSearchParams(ref) +
        (thumbnail ? "&variant=thumbnail" : ""),
    );
  for (const [i, a] of mixed.attachments.entries()) {
    const ref = { ...mixed.detail, attachmentId: a.attachmentId };
    expect(a.name).toBe(i === 2 ? "notes.pdf" : "same.png");
    const thumb = await fetchFile(ref, true);
    expect(thumb.status).toBe(i === 2 ? 410 : 200);
    if (i !== 2) expect(thumb.bytes).toEqual(images[i]);
    const original = await fetchFile(ref);
    expect(original.status).toBe(200);
    expect(original.bytes).toEqual(files[i]);
    expect((await fetchFile({ ...ref, sessionId: other.sessionId })).status).not.toBe(200);
    expect((await fetchFile({ ...ref, projectId: fixture.projectB })).status).toBe(403);
    expect((await fetchFile({ ...desktop.detail, attachmentId: a.attachmentId })).status).toBe(410);
  }
  const ref = { ...desktop.detail, attachmentId: pasted.id };
  expect((await fetchFile(ref)).bytes).toEqual(images[1]);
  rmSync(pasted.absPath);
  expect((await fetchFile(ref)).status).toBe(410);
  phone.revoke();
  expect((await fetchFile({ ...mixed.detail, attachmentId: metas[0]!.id })).status).not.toBe(200);
  expect(page.activity?.media?.filter((m) => m.itemId === mixed.itemId)).toMatchObject([
    { attachmentId: metas[0]!.id, width: 1, height: 1, preview: "thumbnail" },
    { attachmentId: metas[1]!.id, width: 1, height: 1, preview: "thumbnail" },
    { attachmentId: metas[2]!.id, preview: "file" },
  ]);
});

async function historyPhone(
  h: Awaited<ReturnType<typeof temporaryHost>>,
  network: ReturnType<typeof installFixtureNetworkGuard>,
  relay: boolean,
  produce?: (files: import("@cjhyy/code-shell-core/internal").InputAttachmentMeta[]) => void,
  beforeHandoff?: (permission?: string) => void,
) {
  const { RemoteHostManager, TrustedDeviceStore, MobileUploadService, materializeMobileAttachments } =
    await import("@cjhyy/code-shell-server/mobile-remote");
  const { preparePhoneInputAttachments, submitPhoneSessionInput } =
    await import("../packages/desktop/src/main/mobile-remote/session-v2-input.js");
  const uploads = new MobileUploadService({ rootDir: join(h.base, "spool"), cleanupIntervalMs: 0 });
  await uploads.ready();
  cleanups.push(() => uploads.dispose());
  const { createDesktopWebApi } = await import("@cjhyy/code-shell-server/desktop-web");
  const { request } = await import("node:http");
  const devices = new TrustedDeviceStore(join(h.base, "phones.json"));
  const webApi = createDesktopWebApi({
    devices,
    dataDir: h.base,
    sessionRootDir: h.root,
    isRunning: () => false,
    onSessionsChanged() {},
    withConfigurationMutation: async (_cwd, write) => write(),
    resolveWorkspace: async (cwd) => (cwd === h.base ? cwd : undefined),
    sessionAttachment: (deviceId, params, signal) =>
      h.methods.mobileAttachment(
        params,
        {
          key: deviceId,
          principal: "mobile:" + deviceId,
          assertCurrent: () => signal.throwIfAborted(),
          projects: async () => h.projects,
          visible: () => true,
          capture: async () => ({ cwd: h.base, assertCurrent() {} }),
        },
        signal,
      ),
    // The synthetic images are already one pixel, matching the desktop no-resize case.
    sessionAttachmentThumbnail: ({ bytes, mime }) => ({ bytes, mime }),
  });
  const host = new RemoteHostManager({
    devices,
    uploads,
    webApi,
    onClientEvent() {
      throw Error("unexpected command");
    },
    sessionRead: {
      workFilePreview: true,
      hostId: async () => h.hostId,
      workAttachmentUploads: true,
      async read(request, signal) {
        const { method, params, deviceId } = request;
        if (
          !produce ||
          (method !== "session-v2/sessions/prepareAttachments" &&
            method !== "session-v2/sessions/submitInput")
        )
          return h.mobile(method, params);
        const authority = {
          key: deviceId,
          principal: "mobile:" + deviceId,
          visible: () => true,
          projects: async () => h.projects,
          assertCurrent: () => signal.throwIfAborted(),
        };
        const common = {
          uploads,
          lookup: (_: string, value: unknown) =>
            h.methods.mobileRead("session-v2/sessions/getInputReceipt", value, authority),
          capture: async () => ({
            cwd: h.base,
            projectId: fixture.projectA,
            assertCurrent: authority.assertCurrent,
            release() {},
          }),
        };
        if (method === "session-v2/sessions/prepareAttachments")
          return preparePhoneInputAttachments(
            { ...common, imagesOnly: () => false },
            request,
            signal,
          );
        return submitPhoneSessionInput(
          {
            ...common,
            reserve: (_, value) => h.methods.mobileReserve(value, authority),
            async reject(key, token, message) {
              h.directory.rejectInput(key, token, message);
            },
            async dispatch({ input, viewerId, key, sessionVersion }, token, selection) {
              if (beforeHandoff) {
                const { sessionRunAdmissions } =
                  await import("../packages/desktop/src/main/desktop-host/session-run-admission.js");
                const { dispatchSessionInput } =
                  await import("../packages/desktop/src/main/mobile-remote/dispatch-session-input.js");
                const service = sessionRunAdmissions({
                  hostId: async () => h.hostId,
                  registeredProject: async (id) => h.directory.registeredProject(id) ?? null,
                  record: async (...args) => h.directory.sessionRecord(...args),
                  authority: async () => ({
                    mainRoot: h.base,
                    projectId: fixture.projectA,
                    rootId: "fixture-root",
                    assertCurrent: authority.assertCurrent,
                  }),
                  exists: (id) => h.manager.exists(id),
                  trusted: () => false,
                  noRepo: () => false,
                  userHome: () => h.base,
                });
                const bridge = {
                  subscribeOutbound: () => () => {},
                  injectWorkerMessage: () => {
                    produce([]);
                    throw Error("unexpected dispatch");
                  },
                } as unknown as import("../packages/desktop/src/main/agent-bridge.js").AgentBridge;
                return dispatchSessionInput(
                  {
                    admitRun: async (request) => {
                      if (request.version !== (relay ? 3 : 2)) throw Error("Wrong negotiated version");
                      const { admission } = await service.admit(request);
                      return {
                        admission,
                        assertCurrent: () => service.assertCurrent(request, admission),
                      };
                    },
                    getBridge: () => bridge,
                    remote: {},
                    uploads,
                    mobileSessionCwds: new Map(),
                    mobilePermissionModes: new Map(),
                    resolveSessionWorkspaceRoot: async () => h.base,
                    broadcastMobileSession() {},
                    broadcastDesktopSessionSettings: ({ permissionMode }) =>
                      beforeHandoff(permissionMode),
                  },
                  {
                    viewerId,
                    deviceId,
                    sessionVersion,
                    sessionId: key.sessionId,
                    clientMessageId: key.inputId,
                    input,
                    selection: { fallbackCwd: () => h.base },
                    reserved: { token, authority: selection, uploadOwner: { ...key, viewerId } },
                  },
                );
              }
              const { metas, claims, summaries } = await materializeMobileAttachments({
                uploads,
                deviceId,
                cwd: h.base,
                sessionId: key.sessionId,
                attachments: input.attachments,
                uploadOwner: { ...key, viewerId },
              });
              // Substitute only the producer. Its durable event uses the production staging result.
              produce(metas);
              h.directory.rememberInput(key, token, "mixed-turn");
              for (const claim of claims)
                await uploads.finalize(deviceId, claim.uploadId, claim.claimId);
              return {
                status: "accepted",
                cwd: h.base,
                clientMessageId: key.inputId,
                attachments: summaries,
              };
            },
          },
          request,
          signal,
        );
      },
    },
  });
  if (relay)
    host.setAccountRelayAccess({
      hostId: "fixture-host",
      environmentId: "fixture-environment",
      listProjects: async () => [],
      redeem: async () => ({
        authorizationKind: "passkey-remote",
        clientKind: "native-app",
        sourceKind: "browser",
        authorizationId: "fixture-authorization",
        accountId: "fixture-account",
        rootSessionId: "fixture-root",
        hostId: "fixture-host",
        environmentId: "fixture-environment",
        leaseId: "fixture-lease",
        expiresAt: Date.now() + 60000,
      }),
    });
  const { port, url } = await host.start({
    host: "127.0.0.1",
    port: 0,
    ...(relay && { mode: "relay" as const }),
  });
  const stop = () => host.stop();
  cleanups.push(stop);
  network.allowOrigin(url);
  const origin = relay ? "https://fixture.example" : url;
  if (relay) host.setPublicBaseUrl(origin);
  const headers: Record<string, string> = { Origin: origin, Host: new URL(origin).host };
  function visit(path: string, body?: object, mime?: string) {
    return new Promise<{
      status: number;
      bytes: Buffer;
      headers: import("node:http").IncomingHttpHeaders;
    }>((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: mime ? "PUT" : body ? "POST" : "GET",
          headers: { ...headers, ...(body && { "content-type": mime ?? "application/json" }) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("error", reject);
          res.on("data", (b) => chunks.push(b));
          res.on("end", () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              bytes: Buffer.concat(chunks),
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(Buffer.isBuffer(body) ? body : body && JSON.stringify(body));
    });
  }
  const secretHash = "synthetic";
  const phone = relay
    ? JSON.parse(
        (await visit("/api/v1/relay/session/native", { handoff: "H".repeat(43) })).bytes.toString(),
      )
    : { deviceId: devices.addDevice({ name: "fixture", secretHash }).id, secretHash };
  if (relay) headers["x-codeshell-host-access"] = phone.hostAccessToken;
  const { deviceId: id } = phone;
  const login = await visit("/api/v1/desktop/session", {
    deviceId: id,
    secretHash: phone.secretHash,
  });
  expect(login.status).toBe(200);
  if (relay)
    headers["x-codeshell-desktop-session"] = JSON.parse(login.bytes.toString()).desktopSession;
  else headers.Cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
  async function open() {
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/ws", { headers });
    cleanups.push(() => ws.close());
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = reject;
    });
    const exchange = (message: { type: string; requestId?: string; [key: string]: unknown }) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("no reply")), 3000);
        const receive = (event: MessageEvent) => {
          const answer = JSON.parse(String(event.data));
          if (answer.requestId !== message.requestId) return;
          ws.removeEventListener("message", receive);
          clearTimeout(timer);
          resolve(answer);
        };
        ws.addEventListener("message", receive);
        ws.send(JSON.stringify(message));
      });
    const auth = async () => {
      expect(
        await exchange({ type: "auth.device", deviceId: id, secretHash: phone.secretHash }),
      ).toMatchObject({ type: "auth.ok", sessionReadHostId: h.hostId, workFilePreview: 1 });
    };
    await auth();
    let n = 0;
    const call = async (method: string, params: object) => {
      const requestId = String(++n);
      const reply = await exchange({ type: "session.v2.read", requestId, method, params });
      expect(reply).toMatchObject({ type: "session.v2.reply", requestId });
      return reply;
    };
    return { call, auth };
  }
  const { call } = await open();
  expect(
    await call("initialize", { sessionVersions: [2], inputReceipts: true, ordinaryInput: true }),
  ).toMatchObject({ result: { sessionVersion: 2 } });
  return {
    id,
    call,
    open,
    visit,
    stop,
    revoke: () => {
      devices.revoke(id);
      host.revokeDevice(id);
    },
    command: (name: string, params: object) => call("session-v2/sessions/" + name, params),
    file: (params: object) => call(mobileReadWorkspaceFile, params),
    read: (params: object) => call("session-v2/sessions/readOutput", params),
  };
}

test.each([false, true])(
  "a window revoking full access stops a reserved phone input before dispatch (relay=%s)",
  async (relay) => {
    const network = installFixtureNetworkGuard();
    cleanups.push(network.restore);
    const h = await temporaryHost();
    const { sessionId, frame } = h.session("phone-mode");
    expect(h.register(frame)).toBe(true);
    const key = { hostId: h.hostId, sessionId };
    const setMode = (permission: string) =>
      h.directory.updateSettings(
        { ...key, operationId: permission },
        { permission },
        { principal: "window", rootIds: ["fixture-root"] },
      );
    setMode("bypassPermissions");
    const modes: (string | undefined)[] = [];
    let sent = 0;
    const phone = await historyPhone(
      h,
      network,
      relay,
      () => sent++,
      (mode) => {
        modes.push(mode);
        setMode("default");
      },
    );
    if (relay)
      expect(
        await phone.call("initialize", {
          sessionVersions: [3],
          inputReceipts: true,
          ordinaryInput: true,
        }),
      ).toMatchObject({ result: { sessionVersion: 3 } });
    const params = {
      ...key,
      projectId: fixture.projectA,
      operationId: "change",
      inputId: "change",
      channel: "mobile",
      input: { text: "go" },
    };
    for (let n = 0; n < 2; n++)
      expect(await phone.command("submitInput", params)).toMatchObject({
        result: { receipt: { status: "rejected", message: "会话设置已改变，请重新发送。" } },
      });
    expect(modes).toEqual(["bypassPermissions"]);
    expect(sent).toBe(0);
  },
);

test.each([false, true])(
  "one phone negotiates per socket and per authentication (relay=%s)",
  async (relay) => {
    const network = installFixtureNetworkGuard();
    cleanups.push(network.restore);
    const h = await temporaryHost();
    const phone = await historyPhone(h, network, relay);
    const second = await phone.open();
    await checkSessionVersions(h.hostId, phone.call, second.call);
    await second.call("initialize", { sessionVersions: [3] });
    expect((await second.call("session-v2/sessions/readWorkspaceFile", {})).error.code).toBe(
      -32602,
    );
    const list = "session-v2/sessions/list";
    const project = { hostId: h.hostId, projectId: fixture.projectA };
    await second.auth();
    expect((await second.call(list, project)).error.code).toBe(-32600);
    expect((await second.call("initialize", { sessionVersions: [2] })).result.sessionVersion).toBe(
      2,
    );
    expect((await second.call(list, project)).result.sessions).toEqual([]);
    expect((await (await phone.open()).call(list, project)).error.code).toBe(-32600);
  },
);

test.each(["desktop", "phone"])(
  "late %s handshakes and pages cannot cross version changes",
  async (transport) => {
    const network = installFixtureNetworkGuard();
    cleanups.push(network.restore);
    let delay: (() => Promise<void>) | undefined;
    const h = await temporaryHost(async () => delay?.());
    const { frame, sessionId } = h.session();
    expect(h.register(frame)).toBe(true);
    const call =
      transport === "desktop"
        ? portRequest(h.connect())
        : (await historyPhone(h, network, false)).call;
    const start = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    delay = () => {
      delay = undefined;
      start.resolve();
      return finish.promise;
    };
    const pending = call("initialize", { sessionVersions: [2] });
    await start.promise;
    const latest = await call("initialize", { sessionVersions: [3] });
    finish.resolve();
    const stale = await pending;
    expect(latest.result).toMatchObject({ sessionVersion: 3 });
    expect(stale.error?.code).toBe(-32600);
    const project = { hostId: h.hostId, projectId: fixture.projectA };
    expect((await call("session-v2/sessions/list", project)).error?.code).toBe(-32601);

    await call("initialize", { sessionVersions: [2] });
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    h.beforeOutput(() => {
      reading.resolve();
      return resume.promise;
    });
    const page = call("session-v2/sessions/readOutput", { ...project, sessionId });
    await reading.promise;
    await call("initialize", { sessionVersions: [3] });
    resume.resolve();
    expect((await page).error?.code).toBe(-32601);
  },
);

test("message file links require the original item and current workspace on direct and local relay", async () => {
  const network = installFixtureNetworkGuard();
  cleanups.push(network.restore);
  const h = await temporaryHost();
  const cases = [fixture.projectA, fixture.projectB].map((projectId, index) => {
    const cwd = join(h.base, "资料 " + index);
    mkdirSync(cwd);
    h.projects[index]!.roots = [{ id: "fixture-root", path: cwd, identity: String(index) }];
    const row = h.session("link-" + index, projectId, "fixture-root", cwd);
    expect(h.register(row.frame, projectId)).toBe(true);
    const absolute = join(cwd, "新 方案.md").replaceAll("\\", "/");
    const file = join(cwd, "TODO.md");
    writeFileSync(file, "workspace " + index);
    writeFileSync(absolute, "# 方案 " + index);
    writeFileSync(join(cwd, "binary.txt"), new Uint8Array([0, 4]));
    writeFileSync(join(cwd, "large.ts"), "x".repeat(600000));
    writeFileSync(join(cwd, "plain.md"), "not linked");
    writeFileSync(join(cwd, ".private.md"), "not public");
    symlinkSync(join(h.base, "outside.md"), join(cwd, "link.md"));
    const text = [
      "[项目](TODO.md:35)",
      "[中文](<" + absolute + ">)",
      "[空格](./新%20方案.md)",
      "[原文](新 方案.md)",
      "[无效](binary.txt)",
      "[大](large.ts)",
      "[跳出](../outside.md)",
      "[别名](link.md)",
      "[私有](.private.md)",
      "plain.md 第 2 行",
      "[外部](https://example.invalid/TODO.md)",
    ].join(" ");
    row.journal.append({ type: "turn_complete", text, turnNumber: 1 });
    return {
      cwd,
      file,
      absolute,
      index,
      scope: { projectId, hostId: h.hostId, sessionId: row.sessionId },
    };
  });
  writeFileSync(join(h.base, "outside.md"), "outside");
  h.reopen();
  for (const relay of [false, true]) {
    const phone = await historyPhone(h, network, relay);
    const refs = [];
    for (const { cwd, scope, index, file, absolute } of cases) {
      writeFileSync(file, "workspace " + index);
      const { result } = await phone.read(scope);
      const item = result.items.find((item) => item.kind === "turn_complete");
      const ref = { ...item.detail, workspace: cwd };
      refs.push(ref);
      const read = (target: string) => phone.file({ ...ref, target });
      expect(await read("TODO.md:35")).toMatchObject({
        result: { status: "ok", text: "workspace " + index },
      });
      for (const path of [absolute, "./新%20方案.md", "新 方案.md"])
        expect(await read(path)).toMatchObject({
          result: { status: "ok", text: "# 方案 " + index },
        });
      for (const path of [
        "plain.md",
        "TODO.md",
        "../outside.md",
        "link.md",
        ".private.md",
        "https://example.invalid/TODO.md",
      ])
        expect(await read(path)).toMatchObject({ result: { status: "denied" } });
      expect(await read("binary.txt")).toMatchObject({ result: { status: "binary" } });
      expect(await read("large.ts")).toMatchObject({ result: { status: "too-large" } });
      writeFileSync(file, "changed");
      expect(await read("TODO.md:35")).toMatchObject({ result: { status: "ok", text: "changed" } });
      rmSync(file);
      expect(await read("TODO.md:35")).toMatchObject({ result: { status: "missing" } });
    }
    for (const patch of [
      { workspace: cases[1]!.cwd },
      { itemId: refs[1].itemId },
      cases[1]!.scope,
      { hostId: "wrong" },
    ]) {
      const reply = await phone.file({ ...refs[0], target: "large.ts", ...patch });
      expect(reply.result ?? reply.error).toBeDefined();
      expect(reply.error || reply.result?.status === "denied").toBeTruthy();
    }
    expect(
      await h.mobile(
        "session-v2/sessions/readWorkspaceFile",
        { ...refs[0], target: "large.ts" },
        false,
      ),
    ).toHaveProperty("error");
    await phone.stop();
  }
});

test("a phone drops delayed workspace bytes on a switch, disconnect or access loss and honors old Hosts", async () => {
  offline();
  const { MobileSessionReads } = await import("../packages/web/src/hooks/mobileSessionReads.js");
  const h = await temporaryHost();
  const first = h.session("first-link");
  const second = h.session("second-link");
  for (const row of [first, second]) {
    expect(h.register(row.frame)).toBe(true);
    row.journal.append({ type: "turn_complete", text: "[清单](TODO.md:35)", turnNumber: 1 });
  }
  writeFileSync(join(h.base, "TODO.md"), "original");
  const reader = new MobileSessionReads(() => undefined);
  let release: (() => void) | undefined;
  let count = 0;
  const connect = (supported: boolean) =>
    reader.connect(
      {
        type: "auth.ok",
        sessionReadHostId: h.hostId,
        device: { id: "test-device", name: "fixture", createdAt: 1 },
        ...(supported && { workFilePreview: 1 as const }),
      },
      (request) => {
        if (request.type !== "session.v2.read") return false;
        const { method, params, requestId } = request;
        const send = async () => {
          const result = await h.mobile(method, params, true, true);
          reader.observe({ type: "session.v2.reply", requestId, ...result });
        };
        if (method === "session-v2/sessions/readWorkspaceFile") {
          count++;
          release = send;
        } else void send();
        return true;
      },
    );
  const select = (id: string) =>
    reader.select(
      id,
      () => {
        throw Error("legacy");
      },
      () => {},
    );
  connect(false);
  await select(first.sessionId);
  const detail = reader.getSnapshot().selection!.output!.items.at(-1)!.detail;
  const read = () => reader.readFile(detail, h.base, "TODO.md:35");
  expect(await read()).toEqual({ status: "upgrade" });
  expect(count).toBe(0);
  reader.disconnect();
  connect(true);
  await reader.refresh();
  const switched = read();
  expect(count).toBe(1);
  await select(second.sessionId);
  await release!();
  expect(await switched).toEqual({ status: "denied" });
  expect(await read()).toEqual({ status: "denied" });
  expect(count).toBe(1);
  await select(first.sessionId);
  const pending = read();
  reader.disconnect();
  await release!();
  expect(await pending).toEqual({ status: "disconnected" });
  connect(true);
  await reader.refresh();
  const revoked = read();
  h.projects.splice(0, 1);
  await release!();
  expect(await revoked).toEqual({ status: "denied" });
  expect(reader.getSnapshot().selection?.output).toBeUndefined();
  reader.disconnect();
});
