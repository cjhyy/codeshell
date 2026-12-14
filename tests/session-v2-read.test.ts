import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sessionV2,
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
import schema from "../docs/architecture/session-v2.schema.json";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function offline() {
  const guard = installFixtureNetworkGuard();
  cleanups.push(guard.restore);
}

async function temporaryHost() {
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
      hostId: async () => directory.hostId,
      registeredProject: async (id) => directory.registeredProject(id) ?? null,
      inputReservation: async (...args) => directory.inputReservation(...args),
      inputEvidence: async () => null,
      list: async (params, access) => directory.list(params, access),
      async output(params, roots) {
        const page = directory.output(params, roots);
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
  function session(
    sessionId = fixture.session,
    projectId = fixture.projectA,
    rootId = "fixture-root",
  ) {
    const { state, transcript } = manager.create(base, "fixture", "fixture", sessionId);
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
    ) {
      return methods.mobileRead(method, params, {
        key: "fixture-phone",
        principal: "fixture-phone",
        assertCurrent() {},
        projects: async () =>
          projects.filter(
            ({ id }) => visible === true || (visible !== false && visible.includes(id)),
          ),
        visible: () => visible !== false,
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

function wire(port: MessagePort, received?: Received[]) {
  let id = 0;
  const pending = new Map<RpcResponse["id"], (reply: RpcResponse) => void>();
  port.addEventListener("message", ({ data }: MessageEvent<RpcResponse>) => {
    const finish = pending.get(data.id);
    pending.delete(data.id);
    finish?.(data);
  });
  port.start();
  return function call<M extends SessionV2Method>(
    method: M,
    params: SessionV2Params<M>,
  ): Promise<SessionV2Result<M>> {
    sessionV2[method].params.parse(params);
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timeout = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(`Timed out waiting for ${method} (${requestId})`));
      }, 2_500);
      pending.set(requestId, (data) => {
        clearTimeout(timeout);
        received?.push({ method, params, reply: data });
        if (data.error) {
          reject(Object.assign(new Error(data.error.message), data.error));
          return;
        }
        try {
          resolve(sessionV2[method].result.parse(data.result) as SessionV2Result<M>);
        } catch (error) {
          reject(error);
        }
      });
      port.postMessage({ jsonrpc: "2.0", id: requestId, method, params });
    });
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
    await ask("initialize", { sessionVersions: [1, 3] }).catch((error: unknown) => error),
  ).toMatchObject({
    code: -32020,
    data: { supportedSessionVersions: [2] },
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
  const engine = new Engine({
    llm: { provider, model: "fixture", apiKey: "synthetic" } as never,
    cwd: host.base,
    workspaceContext: createWorkspaceContext({
      projectId: fixture.projectA,
      projectRevision: 1,
      sessionMainRootId: "fixture-root",
      roots: [{ id: "fixture-root", path: host.base, role: "primary" }],
    }),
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
});

test("the mobile reader verifies the authenticated Host, restores its persisted prefix, and retires refused output", async () => {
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
  const reader = new MobileSessionReads(storage);
  connect(reader);
  await reader.select(a.sessionId, legacy, () => {});
  await reader.refreshCatalog();
  const first = reader.getSnapshot().selection?.output;
  expect(first?.items.map((item) => item.kind)).toEqual(["session_started"]);
  expect(reader.getSnapshot().sessions.map((item) => item.sessionId)).toEqual([a.sessionId]);
  const checkpoint = first?.cursor;
  expect(checkpoint).toBeDefined();
  expect(values.get("cs.sessionReadCheckpoints")).toContain(checkpoint!);
  reader.disconnect();
  expect(reader.getSnapshot().selection?.output).toBeUndefined();

  const reopened = new MobileSessionReads(storage);
  connect(reopened);
  await reopened.select(a.sessionId, legacy, () => {});
  expect(
    requests
      .filter(({ method }) => method === "session-v2/sessions/readOutput")
      .slice(-2)
      .map(({ params }) => [params.after, params.through]),
  ).toEqual([
    [undefined, checkpoint],
    [checkpoint, undefined],
  ]);
  expect(reopened.getSnapshot().selection?.output?.items).toEqual(first?.items);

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
