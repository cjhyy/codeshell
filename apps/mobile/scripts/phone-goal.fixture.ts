// Run alone through scripts/run-bun-test-shard.mjs. The external provider is
// replaced before importing Desktop. No installed CLI or user project is used.
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFixtureNetworkGuard } from "../../../tests/helpers/network-fixture";
import type { SessionInputKey } from "@cjhyy/code-shell-core/session-v2";
import type { SessionInputDispatchContext } from "../../../packages/desktop/src/main/mobile-remote/dispatch-session-input";

const guard = installFixtureNetworkGuard();
const runtime = Bun.resolveSync(
  "@cjhyy/code-shell-capability-coding/external-runtimes",
  join(import.meta.dir, "../../../packages/desktop"),
);
const original = { ...(await import(runtime)) };
let calls = 0;
let service: import("../../../packages/desktop/src/main/external-runtime-service").ExternalRuntimeService;
mock.module(runtime, () => ({
  ...original,
  startExternalRuntimeSession: async (args) => ({
    kind: args.kind,
    businessSessionId: args.businessSessionId,
    runtimeSessionId: "controlled-provider",
    listTools: () =>
      [...args.exposure.toolNames].map((name) => ({ name, description: "", inputSchema: {} })),
    async send(input, emit) {
      expect(input.mobileGoalBase).toBeUndefined();
      calls++;
      const { goalId, revision } = service.getGoal(args.businessSessionId);
      await args.registry.executeTool("complete_goal", { goalId, revision });
      (emit ?? args.hooks.onEvent)({ type: "turn_complete", reason: "completed" });
      return { done: Promise.resolve(), accepted: true };
    },
    close: async () => {},
    interrupt: async () => {},
  }),
}));
afterAll(() => {
  mock.module(runtime, () => original);
  guard.restore();
});
const { prepareAgentRunMetadata } =
  await import("../../../packages/desktop/src/main/agent-run-metadata");
const { createWorkspaceContext } = await import("@cjhyy/code-shell-core/internal");
const { SessionManager } = await import("@cjhyy/code-shell-core");
const { RemoteHostManager, TrustedDeviceStore } = await import(
  Bun.resolveSync(
    "@cjhyy/code-shell-server/mobile-remote",
    join(import.meta.dir, "../../../packages/desktop"),
  )
);
const { SessionV2Directory } = await import("../../../packages/host/src/index.session-v2");
const { sessionV2Methods } =
  await import("../../../packages/desktop/src/main/desktop-host/session-v2-methods");
const { OutputHistoryFence } =
  await import("../../../packages/desktop/src/shared/output-history-fence");
const { readStoredGoal } =
  await import("../../../packages/desktop/src/host/composition/goal-recovery");
const { MobileMessageDraft } = await import("../src/message-draft");
const { sendMobileInput } = await import("../../../packages/web/src/hooks/mobileInput");
const { HubV3Fixture } = await import("../../../packages/web/app/hub-v3.fixture");
const { MobileSessionReads } = await import("../../../packages/web/src/hooks/mobileSessionReads");
const { readGoalInput } = await import("../../../packages/desktop/src/main/mobile-remote/composer");
const { submitPhoneSessionInput } =
  await import("../../../packages/desktop/src/main/mobile-remote/session-v2-input");
const { dispatchSessionInput } =
  await import("../../../packages/desktop/src/main/mobile-remote/dispatch-session-input");
const { MobileExternalRuntimeCommands } =
  await import("../../../packages/desktop/src/main/mobile-remote/external-runtime-commands");
const { ExternalRuntimeService } =
  await import("../../../packages/desktop/src/main/external-runtime-service");
const { inProcessControl } =
  await import("../../../packages/desktop/src/main/__fixtures__/in-process-external-runtime");
const { ExternalRuntimeMainCallbacks } =
  await import("../../../packages/coding/src/external-runtimes/host/external-runtime-main-callbacks");
const { ExternalRuntimeMirror } =
  await import("../../../packages/coding/src/external-runtimes/host/external-runtime-control");
const { Engine } = await import("../../../packages/core/src/engine/engine");
const { ChatSession } = await import("../../../packages/core/src/protocol/chat-session");
const { LLMClientBase } = await import("../../../packages/core/src/llm/client-base");
const { registerProvider } = await import("../../../packages/core/src/llm/client-factory");
const provider = "phone-integration";
class LocalClient extends LLMClientBase {
  protected initClient() {}
  async createMessage() {
    calls++;
    return {
      text: "done",
      toolCalls: [],
      stopReason: "stop" as const,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    };
  }
}
registerProvider(provider, LocalClient);
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const sessionId = "phone-session";
const projectId = "book";
const rootId = "book-root";
const base = { goalId: "original", revision: 1 };
const old = { ...base, objective: "reviewed" };
const submit = "session-v2/sessions/submitInput";
const inputId = "phone-input";
const changes = ["create", "edit", "clear", "complete"] as const;
type Change = (typeof changes)[number];

async function fixture(
  external: boolean,
  action: "create" | "continue" | "replace",
  change?: Change,
  drop = false,
) {
  const cwd = mkdtempSync(join(tmpdir(), "phone-goals-"));
  const home = process.env.CODE_SHELL_HOME!;
  process.env.CODE_SHELL_HOME = join(cwd, "home");
  cleanups.push(() => {
    process.env.CODE_SHELL_HOME = home;
    rmSync(cwd, { recursive: true, force: true });
  });
  const manager = new SessionManager();
  const root = manager.getStorageDir();
  const engine = new Engine({
    cwd,
    sessionStorageDir: root,
    headless: true,
    maxTurns: 1,
    llm: { provider, model: "fixture", apiKey: "fixture" } as never,
  });
  cleanups.push(() => engine.dispose());
  const chat = new ChatSession({ id: sessionId, engine });
  const callbacks = new ExternalRuntimeMainCallbacks();
  const mirror = new ExternalRuntimeMirror();
  service = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }) as never,
    mainCallbacks: callbacks,
    registerSession() {},
    releaseSession() {},
    emit() {},
    sessionStateChanged() {},
    readMainAuthority: () => ({ projectTrusted: true }),
    prepareRuntimeLaunch: async () => ({ command: join(cwd, "no-executable"), env: { PATH: cwd } }),
  });
  cleanups.push(() => service.stopAll());
  service.subscribeViews((id, view) => mirror.apply(id, view));
  if (external) await service.start({ kind: "codex", sessionId, cwd, ownerWebContentsId: 77 });
  else manager.create(cwd, "fixture", provider, sessionId);
  const state = manager.readSessionState(sessionId)!;
  manager.saveStateOrUpdateFields(state, {
    title: "Books",
    project: { projectId, mainRootId: rootId },
    sessionV2CreatedAt: state.startedAt,
  });
  if (action !== "create") expect(manager.saveActiveGoal(state, old)).toBe(true);

  const registry = join(cwd, "v2");
  let directory = new SessionV2Directory(registry, root);
  cleanups.push(() => directory.close());
  expect(directory.recover({ sessionId, projectId })).toBe(true);
  const projects = [
    {
      id: projectId,
      name: "Books",
      revision: 1,
      roots: [{ id: rootId, path: cwd, identity: "fixture" }],
    },
  ];
  const methods = sessionV2Methods(
    {
      hostId: async () => directory.hostId,
      registeredProject: async (id) => directory.registeredProject(id) ?? null,
      inputReservation: async (...args) => directory.inputReservation(...args),
      inputEvidence: async (key, token) => directory.confirmInputFromTranscript(key, token, cwd),
      list: async (...args) => directory.list(...args),
      output: async (params, roots, mobile) => directory.output(params, roots, undefined, mobile),
      item: async (...args) => directory.item(...args),
      attachment: async (...args) => directory.attachment(...args),
    },
    async () => projects,
    () => true,
    new OutputHistoryFence(),
    () => 0,
  );

  const control = inProcessControl(service, 1, callbacks, methods);

  // Pause inside the real save call, after queue admission and version checks.
  // The second manager never runs through the phone's reservation.
  const desktop = new SessionManager(root);
  let winner: typeof state.goalLifecycle;
  const interleave = () => {
    if (!change || winner) return;
    const fresh = desktop.readSessionState(sessionId)!;
    if (change === "create")
      expect(
        desktop.saveActiveGoal(fresh, { ...old, goalId: "desktop", objective: "desktop" }),
      ).toBe(true);
    if (change === "edit")
      expect(
        desktop.updateActiveGoal(sessionId, {
          objective: "edited",
          expectedGoalId: base.goalId,
          expectedRevision: 1,
        }),
      ).toBeDefined();
    if (change === "clear") expect(desktop.clearActiveGoal(sessionId, base)).toBe(true);
    if (change === "complete") expect(desktop.saveGoalTerminal(fresh, old, "completed")).toBe(true);
    winner = desktop.readSessionState(sessionId)!.goalLifecycle;
  };
  const saves = external ? SessionManager.prototype : engine.getSessionManager();
  const save = saves.saveActiveGoal;
  saves.saveActiveGoal = function (...args) {
    if (args[2]?.condition) interleave();
    return save.apply(this, args);
  };
  cleanups.push(() => {
    saves.saveActiveGoal = save;
  });
  const devices = new TrustedDeviceStore(join(cwd, "devices.json"));
  const device = devices.addDevice({ name: "fixture", secretHash: "synthetic" });
  const commands = new MobileExternalRuntimeCommands({
    authenticated: (viewer, id) => gateway.hasAuthenticatedViewer(viewer, id),
    authority: async () => ({ stamp: "fixture", cwd, projectId, rootId, assertCurrent() {} }),
    owner: () => 77,
    ownerRevision: () => 1,
    control: () => control,
    mirror,
    isExternal: () => external,
    exists: () => true,
    isGoalConsentTrusted: () => true,
    attachmentPath: async () => {
      throw Error("no attachments");
    },
  });
  const outbound = new Set<(line: string) => void>();
  let turn: ReturnType<typeof chat.enqueueTurn> | undefined;
  const bridge = {
    subscribeOutbound(fn: (line: string) => void) {
      outbound.add(fn);
      return () => outbound.delete(fn);
    },
    injectWorkerMessage(line: string, meta) {
      const prepared = prepareAgentRunMetadata(line, meta, {
        isProjectTrusted: () => true,
        isNoRepoCwd: () => false,
        lookupSession: () => ({
          sessionId,
          cwd,
          workspaceRoot: cwd,
          status: "confirmed",
          projectId,
          startedAt: state.startedAt,
        }),
        resolveProjectRun: () => ({
          cwd,
          trustCwd: cwd,
          projectId,
          mainRootId: rootId,
          projectPrimaryRootId: rootId,
          workspaceContext: createWorkspaceContext({
            projectId,
            projectRevision: 1,
            sessionMainRootId: rootId,
            roots: [{ id: rootId, path: cwd, role: "primary" }],
          }),
        }),
      });
      const { id, params } = JSON.parse(prepared.outLine);
      expect(params.sessionId).toBe(sessionId);
      expect(params.clientMessageId).toBe(inputId);
      methods.takeMobileInput(params.sessionInputToken);
      turn = chat.enqueueTurn(params.task, params);
      for (const fn of outbound)
        fn(JSON.stringify({ method: "agent/runAccepted", params: { requestId: id } }));
    },
  };
  const ctx: SessionInputDispatchContext = {
    remote: {},
    getBridge: () => bridge as never,
    externalCommands: commands,
    readColdGoal: async (id) =>
      (await readStoredGoal("goals/read", { sessionId: id }, new SessionManager(root))) as Awaited<
        ReturnType<NonNullable<SessionInputDispatchContext["readColdGoal"]>>
      >,
    uploads: { release: async () => {}, finalize: async () => {} } as never,
    mobileSessionCwds: new Map(),
    mobilePermissionModes: new Map(),
    resolveSessionWorkspaceRoot: async () => cwd,
    broadcastDesktopSessionSettings() {},
    broadcastMobileSession() {},
  };
  let viewerId = "";
  let dispatched = 0;
  let handedOff: string | undefined;
  let key: SessionInputKey;
  let admission: Awaited<ReturnType<typeof dispatchSessionInput>> | undefined;
  const history = new HubV3Fixture(directory.hostId, projectId).session(sessionId);
  const gateway = new RemoteHostManager({
    devices,
    onClientEvent() {
      throw Error("no fallback");
    },
    sessionRead: {
      hostId: async () => directory.hostId,
      async read(request, signal) {
        viewerId = request.viewerId;
        const { deviceId, params, method } = request;
        const access = {
          key: deviceId,
          principal: "mobile:" + deviceId,
          assertCurrent: () => signal.throwIfAborted(),
          visible: () => true,
          projects: async () => projects,
        };
        if (method !== "session-v2/sessions/getInputReceipt" && method !== submit) {
          const { result } = history.answer({
            id: 1,
            method,
            params: params as Record<string, unknown>,
          }) as { result: unknown };
          return { result };
        }
        if (method !== submit) return methods.mobileRead(method, params, { ...access, version: 3 });
        return submitPhoneSessionInput(
          {
            lookup: (_, query) =>
              methods.mobileRead("session-v2/sessions/getInputReceipt", query, {
                ...access,
                version: 3,
              }),
            reserve: (_, value) => methods.mobileReserve(value, access),
            reject: async (k, t, m) => {
              directory.rejectInput(k, t, m);
            },
            capture: async () => ({
              cwd,
              projectId,
              rootId,
              assertCurrent: access.assertCurrent,
              release() {},
            }),
            async dispatch(command, token, authority) {
              dispatched++;
              key = command.key;
              const result = await dispatchSessionInput(ctx, {
                viewerId,
                deviceId,
                sessionId,
                clientMessageId: key.inputId,
                input: command.input,
                selection: { fallbackCwd: () => cwd },
                reserved: { token, authority, uploadOwner: { ...key, viewerId } },
              });
              handedOff = token;
              if (turn) await turn;
              admission = result;
              return result;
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
  guard.allowOrigin(url);
  const stored = new Map<string, string>();
  const sent: Array<{ requestId: string; params: unknown }> = [];
  let reply: any;
  const replay = Promise.withResolvers<any>();
  async function connect() {
    const ws = new WebSocket(url.replace("http:", "ws:") + "/ws");
    const reader = new MobileSessionReads(() => ({
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => stored.set(k, v),
      removeItem: (k) => stored.delete(k),
    }));
    cleanups.push(() => {
      reader.disconnect();
      ws.close();
    });
    const ready = Promise.withResolvers<void>();
    ws.onopen = () =>
      ws.send(
        JSON.stringify({ type: "auth.device", deviceId: device.id, secretHash: "synthetic" }),
      );
    ws.onmessage = ({ data }) => {
      const event = JSON.parse(String(data));
      if (event.type === "auth.ok") {
        reader.connect(event, (message) => {
          if (message.type === "session.v2.read" && message.method === submit) sent.push(message);
          ws.send(JSON.stringify(message));
          return true;
        });
        ready.resolve();
      } else if (event.requestId === "duplicate") {
        replay.resolve(event);
      } else if (event.requestId === sent[0]?.requestId && event.result?.receipt) {
        reply = event;
        if (drop) {
          reader.disconnect();
          ws.close();
        } else {
          reader.observe(event);
          reader.observe(event);
        }
      } else reader.observe(event);
    };
    await ready.promise;
    for (let i = 0; i < 200 && !reader.getSnapshot().sessions.length; i++) await Bun.sleep(5);
    expect(reader.getSnapshot().sessions).toHaveLength(1);
    await reader.select(
      sessionId,
      () => {
        throw Error("legacy");
      },
      () => {},
    );
    const scope = await reader.inputScope(sessionId);
    await commands.observe({ type: "session.select", sessionId, deviceId: device.id, viewerId });
    return { reader, scope, ws };
  }
  const a = await connect();
  const catalog = () => readGoalInput(ctx, { sessionId, deviceId: device.id, viewerId });
  const { revision, current } = await catalog();
  const goalInput =
    action === "create"
      ? { action, revision }
      : { action, revision, expectedGoalId: current!.goalId, expectedRevision: current!.revision };
  calls = 0;
  const draft = new MobileMessageDraft();
  draft.edit("phone");
  draft.setGoal(goalInput);
  const notices: string[] = [];
  const services = {
    current: () => ({
      sessionId,
      generation: 1,
      revision: 1,
      outputGeneration: 1,
      mode: "default",
    }),
    finishCreation() {},
    sessionPins: new Map(),
    fences: new Set(),
    messages: new Map(),
    uploads: new Set(),
    socket: { status: "online" },
    composerGeneration: 1,
    sessionReads: a.reader,
    setNotice: (text: string) => notices.push(text),
  } as unknown as Parameters<typeof sendMobileInput>[0];
  await draft.send(
    (input) => sendMobileInput(services, { ...input, clientMessageId: inputId }),
    sessionId,
    () => {},
  );
  expect(sent).toHaveLength(1);
  expect(reply).toBeDefined();
  expect(handedOff).toBeDefined();
  expect(methods.renewMobileInput(handedOff!)).toBe(false);
  const receipt = reply.result.receipt;
  expect(draft.deliveryUncertain).toBe(drop || receipt.status === "unknown");
  if (external && !change) {
    for (let i = 0; i < 200 && mirror.isSessionRunning(sessionId); i++) await Bun.sleep(10);
    expect(mirror.isSessionRunning(sessionId)).toBe(false);
  }
  const settledCalls = calls;
  const { transcript } = new SessionManager(root).resume(sessionId);
  const rows = transcript
    .getEvents("message")
    .filter((row) => row.data.clientMessageId === inputId);
  expect(rows).toHaveLength(external && change ? 0 : 1);
  if (!change) expect(receipt.turnId).toBe(rows[0].id);
  const saved = new SessionManager(root).readSessionState(sessionId)!.goalLifecycle;
  expect(key!).toMatchObject({ inputId, operationId: inputId, sessionId });
  if (change) {
    expect(winner).toBeDefined();
    expect(saved).toEqual(winner!);
    expect(calls).toBe(0);
    if (!external) {
      expect(await turn).toMatchObject({
        reason: "model_error",
        turnCount: 0,
        sessionId,
        text: expect.stringContaining("Goal"),
      });
      // The worker queued the run, but the lost Goal write left its input
      // pending. Only a matching durable admission can prove acceptance.
      expect(rows[0].data.pendingRunInput).toBe(true);
      expect(
        transcript.getEvents("run_input_admitted").some((row) => row.data.inputEventId === rows[0].id),
      ).toBe(false);
    }
    expect(receipt.status).toBe("unknown");
    expect(receipt.turnId).toBeUndefined();
    expect(notices.length).toBeGreaterThan(0);
    expect(draft.text).toBe("phone");
  } else {
    expect(admission).toMatchObject({ status: "accepted" });
    expect(receipt.status).toBe("accepted");
    if (external) expect(calls).toBe(1);
    else {
      expect(await turn).toMatchObject({ sessionId, turnCount: 1 });
      expect(calls).toBeGreaterThan(0);
    }
    expect(saved?.config.objective).toBe(action === "continue" ? "reviewed" : "phone");
    expect(saved?.goalId === base.goalId).toBe(action === "continue");
  }
  a.reader.disconnect();
  a.ws.close();
  directory.close();
  directory = new SessionV2Directory(registry, root);
  const b = await connect();
  const next = await catalog();
  if (change === "edit") expect(next.current?.objective).toBe("edited");
  if (change === "create") expect(next.current?.objective).toBe("desktop");
  if (change === "clear" || change === "complete") expect(next.current).toBeNull();
  if (draft.deliveryUncertain) {
    expect(await b.reader.recoverInput(sessionId, inputId)).toEqual(receipt);
    await expect(b.reader.recoverInput("other", inputId)).rejects.toThrow();
    await draft.verify(
      async (_kind, id, input) => {
        const confirmed = await b.reader.recoverInput(id, input);
        return confirmed?.status ?? "unknown";
      },
      "session",
      sessionId,
      () => {},
    );
    expect(Boolean(draft.deliveryUncertain)).toBe(receipt.status === "unknown");
  }
  if (receipt.status === "accepted") expect(draft.empty).toBe(true);
  b.ws.send(JSON.stringify({ ...sent[0], requestId: "duplicate" }));
  expect(await replay.promise).toMatchObject({ result: { receipt } });
  expect(calls).toBe(settledCalls);
  expect(await b.reader.recoverInput("other", "unrelated")).toBeUndefined();
  expect(sent).toHaveLength(1);
  expect(dispatched).toBe(1);
  expect(new SessionManager(root).readSessionState(sessionId)?.goalLifecycle).toEqual(saved);
}
for (const external of [false, true]) {
  const runtime = external ? "managed" : "native";
  for (const action of ["create", "continue", "replace"] as const)
    test(runtime + " admits " + action + " over authenticated mobile v3", () =>
      fixture(external, action),
    );
  test(runtime + " reconnects after losing the accepted reply", () =>
    fixture(external, "create", undefined, true),
  );
  for (const change of changes)
    test(runtime + " phone loses to desktop " + change + " at save", () =>
      fixture(
        external,
        change === "create" ? "create" : change === "edit" ? "continue" : "replace",
        change,
      ),
    );
}
