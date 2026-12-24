// Real authenticated WS -> Main dispatcher -> canonical runtime service -> synthetic CLI.
// Electron windows are owner adapters; no runtime, approval or transport result is stubbed.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { SessionOutputCoverageStore } from "@cjhyy/code-shell-core/internal";
import {
  RemoteHostManager,
  TrustedDeviceStore,
  MobileUploadService,
} from "@cjhyy/code-shell-server/mobile-remote";
import { inProcessControl } from "../../packages/desktop/src/main/__fixtures__/in-process-external-runtime.js";
import { ExternalRuntimeService } from "../../packages/desktop/src/main/external-runtime-service.js";
import { ExternalRuntimeMirror } from "../../packages/coding/src/external-runtimes/host/external-runtime-control.js";
import { ExternalRuntimeMainCallbacks } from "../../packages/coding/src/external-runtimes/host/external-runtime-main-callbacks.js";
import { ExternalRuntimeModelService } from "../../packages/coding/src/external-runtimes/host/external-runtime-model-service.js";
import { ExternalRuntimeApprovals } from "../../packages/desktop/src/main/external-runtime-approvals.js";
import { SessionSnapshotStore } from "../../packages/desktop/src/main/SessionSnapshotStore.js";
import { publishOwnedExternalStream } from "../../packages/desktop/src/main/owned-external-stream.js";
import {
  MobileExternalRuntimeCommands,
  isPersistedExternalRuntime,
  persistedExternalRuntimeModelKey,
} from "../../packages/desktop/src/main/mobile-remote/external-runtime-commands.js";
import {
  handleClientEvent,
  type OrchestratorCtx,
} from "../../packages/desktop/src/main/mobile-remote/handle-client-event.js";
import { startMobileExternalRuntime } from "../../packages/desktop/src/main/mobile-remote/start-external-runtime.js";
import {
  mobileNewSessionAuthority,
  mobileSessionCommandAuthority,
} from "../../packages/desktop/src/main/mobile-remote/output-recovery-authority.js";
import { setTrust } from "../../packages/desktop/src/main/trust-store.js";
import { requireRendererProjectEntryPath } from "../../packages/desktop/src/main/renderer-project-path.js";
import { getProjectStore } from "../../packages/desktop/src/main/project-store.js";
import { dirname } from "node:path";
import { openV3Host, v3Workers, hello, open } from "./mobile-v3-host.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const NativeWebSocket = globalThis.WebSocket;
export async function runRuntimeLifecycle(root: string) {
  assert(globalThis[Symbol.for("codeshell.external-output.fixture-guard")]);
  const cwd = join(root, "lifecycle-workspace");
  mkdirSync(cwd);
  const project = await getProjectStore().createFromPath(cwd);
  await setTrust(cwd, "trusted");
  const host = await openV3Host(v3Workers(dirname(process.env.CODESHELL_OUTPUT_ADAPTERS!)));
  const manager = new SessionManager();
  const register = async (sessionId: string) => {
    const state = manager.readSessionState(sessionId)!;
    assert.equal(
      await host.db.request("session-v2/register", {
        sessionId,
        projectId: project.id,
        createdAt: state.startedAt,
        source: { origin: "desktop", runtime: state.provider },
      }),
      true,
    );
  };
  const owners = new Map<string, number>();
  const windows = [{ isDestroyed: () => false, webContents: { id: 177, send() {} } }];
  const devices = new TrustedDeviceStore(join(root, "lifecycle-devices.json"));
  const device = devices.addDevice({
    name: "Lifecycle phone",
    secretHash: "synthetic-lifecycle-secret",
  });
  const snapshots = new SessionSnapshotStore({
    coverage: new SessionOutputCoverageStore(sessionsRoot),
  });
  const uploads = new MobileUploadService({
    rootDir: join(root, "lifecycle-uploads"),
    cleanupIntervalMs: 0,
  });
  const cases: string[] = [];
  const routed: string[] = [];
  let context!: OrchestratorCtx;
  let commands!: MobileExternalRuntimeCommands;
  const remote = new RemoteHostManager({
    devices,
    uploads,
    sessionRead: host.sessionRead,
    async onClientEvent(event) {
      assert(remote.hasAuthenticatedViewer(event.viewerId!, event.deviceId!));
      routed.push(event.type);
      await handleClientEvent(context, event);
    },
  });
  const approvals = new ExternalRuntimeApprovals({
    windows: () => windows as never,
    ownerWebContentsId: (id) => owners.get(id),
    onPendingChange: (event) => {
      void commands.mirrorApproval(event);
    },
  });
  // Main reads runtime state through the mirror and acts through the control, as in the app.
  const mirror = new ExternalRuntimeMirror();
  const authorities = new ExternalRuntimeMainCallbacks();
  const service = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }),
    mainCallbacks: authorities,
    registerSession: (id, _cwd, owner) => {
      if (owner !== undefined) owners.set(id, owner);
    },
    releaseSession: (id) => {
      owners.delete(id);
    },
    readMainAuthority: () => ({
      projectTrusted: true,
      projectBinding: { projectId: project.id, mainRootId: project.roots[0]!.id },
    }),
    prepareCodexLaunch: async () => ({ command: join(root, "bin/codex"), env: process.env }),
    requestApproval: (id, request) => approvals.request(id, request),
    cancelApprovals: (id) => approvals.cancelSession(id),
    emit: (id, event) => {
      const entry = publishOwnedExternalStream(snapshots, windows, owners.get(id), id, event);
      if (entry) host.methods.liveSource?.publish(id, event);
    },
  });
  service.subscribeViews((id, view) => mirror.apply(id, view));
  const control = inProcessControl(service, 1, authorities);
  let nativeStarts = 0;
  const bridge = {
    panelOwnerWebContentsId: (id: string) => owners.get(id),
    isSessionRunning: (id: string) => mirror.hasSession(id) && !!mirror.captureActiveRun(id, 177),
    getLastRunContext: () => ({}),
    getSnapshot: (id: string, since: number) => snapshots.get(id, since),
    injectWorkerMessage: () => {
      nativeStarts++;
      throw new Error("External input reached native worker");
    },
  };
  commands = new MobileExternalRuntimeCommands({
    authenticated: (viewer, id) => remote.hasAuthenticatedViewer(viewer, id),
    authority: mobileSessionCommandAuthority,
    owner: (id) => owners.get(id),
    control: () => control,
    mirror,
    isExternal: (id) =>
      mirror.hasSession(id) || isPersistedExternalRuntime(manager.readSessionState(id)),
    exists: (id) => !!manager.readSessionState(id),
    modelKey: (id) => persistedExternalRuntimeModelKey(manager.readSessionState(id)),
    attachmentPath: requireRendererProjectEntryPath,
    startRuntime: (request) =>
      startMobileExternalRuntime(
        {
          control: () => control,
          mirror,
          bridge: () => bridge as never,
          windows: () => windows as never,
        },
        request,
      ),
    approvals: () => approvals,
    approvalEvent: (viewer, event) => {
      if (event.type === "requested")
        remote.sendRawToViewer(
          viewer,
          JSON.stringify({
            jsonrpc: "2.0",
            method: "agent/approvalRequest",
            params: {
              sessionId: event.sessionId,
              requestId: event.requestId,
              request: event.request,
            },
          }),
        );
      else
        remote.sendToViewer(viewer, {
          type: "approval.resolved",
          approvalId: event.requestId,
          sessionId: event.sessionId,
          approved: event.approved,
          answer: event.answer,
        });
    },
  });
  remote.on("viewer-offline", ({ viewerId }) => {
    commands.revoke(viewerId, true);
  });
  const models = new ExternalRuntimeModelService({ isEnabled: () => true });
  const states = new Map();
  const settingsBroadcasts: Parameters<OrchestratorCtx["broadcastDesktopSessionSettings"]>[0][] =
    [];
  context = {
    remote,
    uploads,
    externalCommands: commands,
    externalRuntimeModels: () => models.list(),
    newSessionAuthority: mobileNewSessionAuthority,
    getBridge: () => bridge,
    deviceState: (id: string) => {
      if (!states.has(id)) states.set(id, {});
      return states.get(id);
    },
    mobileSessionCwds: new Map(),
    mobilePermissionModes: new Map(),
    effectiveMobileRunCwd: (state: any) => state.selectedCwd ?? cwd,
    resolveMobileProjectRoot: (id: string, rootId?: string) => {
      const resolved = getProjectStore().resolveProjectRootByIdSync(id, rootId);
      return { projectId: resolved.project.id, rootId: resolved.mainRoot.id, cwd: resolved.cwd };
    },
    validateMobileSessionCwd: async (path: string) => path === cwd,
    resolveSessionWorkspaceRoot: async (_id: string, path: string) => path,
    lookupDiskSessionCwd: async (id: string) => manager.readSessionState(id)?.cwd,
    sendMobilePermissionMode: (id: string, sessionId: string) =>
      remote.sendToDevice(id, { type: "permission.mode", sessionId, mode: "default" }),
    replayPendingMobileApprovals() {},
    broadcastDesktopSessionSettings: (settings) => settingsBroadcasts.push(settings),
    broadcastMobileSession() {},
  } satisfies Pick<OrchestratorCtx, "broadcastDesktopSessionSettings"> &
    Record<string, unknown> as unknown as OrchestratorCtx;
  const requests = () =>
    readFileSync(process.env.CODESHELL_OUTPUT_REQUEST_LOG!, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const turns = () => requests().filter((item) => item.event === "physical-turn").length;
  let socket!: WebSocket;
  const events: any[] = [];
  let sequence = 0;
  let phase = "connect";
  const until = async (predicate: () => boolean) => {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      if (predicate()) return;
      await sleep(10);
    }
    throw new Error(
      "Lifecycle deadline: " +
        JSON.stringify({
          phase,
          routed: routed.slice(-8),
          events: events.slice(-5).map((event) => ({
            type: event.type ?? event.method,
            message: event.message,
            ok: event.ok,
          })),
        }),
    );
  };
  const send = (event: unknown) => socket.send(JSON.stringify(event));
  const ask = async (event: unknown, predicate: (event: any) => boolean) => {
    const offset = events.length;
    send(event);
    await until(() => events.slice(offset).some(predicate));
    return events.slice(offset).find(predicate);
  };
  const connect = async (port: number) => {
    socket = new NativeWebSocket(`ws://127.0.0.1:${port}/ws`);
    socket.addEventListener("message", (message) => {
      const event = JSON.parse(String(message.data));
      events.push(event);
    });
    await once(socket, "open");
    const auth = await ask(
      { type: "auth.device", deviceId: device.id, secretHash: "synthetic-lifecycle-secret" },
      (event) => event.type === "auth.ok",
    );
    assert.equal(auth.device.id, device.id);
    await rpc("initialize", hello);
  };
  const select = async (sessionId: string) => {
    await ask(
      { type: "session.select", sessionId },
      (event) => event.type === "permission.mode" && event.sessionId === sessionId,
    );
  };
  const rpc = async (method: string, params: object) => {
    const requestId = "read-" + ++sequence;
    const frame = await ask(
      { type: "session.v2.read", method, params, requestId },
      (event) => event.type === "session.v2.reply" && event.requestId === requestId,
    );
    assert(!frame.error, JSON.stringify(frame.error));
    return frame.result;
  };
  const recover = async (sessionId: string) => {
    const page = await rpc(open, {
      hostId: host.hostId,
      sessionId,
      initialTurnsPage: { itemsView: "summary" },
    });
    // sessions/open returns newest first. The first input may occupy a pre-run turn (§13.2).
    return { status: page.turns[0]?.status, items: page.turns.flatMap((turn: any) => turn.items) };
  };
  const idle = (id: string) => !mirror.captureActiveRun(id, 177);
  const submit = async (id: string, text: string, modelKey?: string) => {
    const clientMessageId = `lifecycle-message-${++sequence}`;
    const result = await ask(
      {
        type: "chat.send",
        sessionId: id,
        text,
        clientMessageId,
        ...(modelKey ? { modelKey } : {}),
      },
      (event) =>
        (event.type === "chat.accepted" && event.clientMessageId === clientMessageId) ||
        (event.type === "error" && event.clientMessageId === clientMessageId),
    );
    assert.equal(result.type, "chat.accepted", JSON.stringify(result));
    return clientMessageId;
  };
  try {
    process.env.CODESHELL_OUTPUT_PARTS = "1";
    const started = await remote.start({ host: "127.0.0.1", port: 0 });
    await connect(started.port);
    phase = "runtime catalog";
    const catalog = await ask(
      { type: "runtime.models" },
      (event) => event.type === "runtime.models.ok",
    );
    assert(catalog.models.some((model: any) => model.key === "codex/synthetic"));
    assert(catalog.models.some((model: any) => model.key === "claude-code/sonnet"));
    assert(requests().some((entry) => entry.event === "model-catalog"));
    cases.push(
      "actual synthetic Codex model/list reaches Mobile runtime.models alongside Claude choices",
    );
    for (let index = 0; index < 103; index++) {
      const id = `lifecycle-saved-${index}`;
      const kind = index % 2 ? "codex" : "claude-code";
      manager.create(
        cwd,
        `${kind}/${kind === "codex" ? "synthetic" : "sonnet"}`,
        kind,
        id,
        null,
        "desktop",
        "work",
        false,
        undefined,
        { project: { projectId: project.id, mainRootId: project.roots[0]!.id } },
      );
      await register(id);
    }
    phase = "cold session list pagination";
    const list = (cursor?: string) =>
      rpc("session-v2/sessions/list", {
        hostId: host.hostId,
        projectId: project.id,
        cursor,
        limit: 64,
      });
    const first = await list();
    assert.equal(first.sessions.length, 64);
    assert(first.nextCursor);
    const second = await list(first.nextCursor);
    assert.equal(second.sessions.length, 39);
    const rows = [...first.sessions, ...second.sessions];
    assert.equal(new Set(rows.map((row) => row.sessionId)).size, 103);
    assert(rows.every((row) => ["codex", "claude-code"].includes(row.source.runtime)));
    cases.push(
      "103 cold canonical external sessions paginate over authenticated WS with provider metadata",
    );
    for (const kind of ["codex", "claude-code"] as const) {
      const modelKey = `${kind}/${kind === "codex" ? "synthetic" : "sonnet"}`;
      process.env.CODESHELL_OUTPUT_PARTS = "25";
      phase = `${kind} create and selected model send`;
      const clientRequestId = `lifecycle-create-${kind}`;
      const created = await ask(
        {
          type: "session.create",
          projectId: project.id,
          rootId: project.roots[0]!.id,
          clientRequestId,
        },
        (event) => event.type === "chat.accepted" && event.clientRequestId === clientRequestId,
      );
      const id = created.sessionId;
      assert.deepEqual(settingsBroadcasts.at(-1), { sessionId: id, permissionMode: "default" });
      const before = turns();
      await submit(id, "lifecycle initial", modelKey);
      assert.deepEqual(settingsBroadcasts.filter((item) => item.permissionMode).at(-1), {
        sessionId: id,
        permissionMode: "default",
      });
      // Desktop follows the runtime the phone's accepted turn actually started.
      assert.deepEqual(settingsBroadcasts.filter((item) => item.modelKey).at(-1), {
        sessionId: id,
        modelKey,
      });
      await until(() => idle(id));
      process.env.CODESHELL_OUTPUT_PARTS = "1";
      assert.equal(turns(), before + 1);
      assert(
        requests().some(
          (entry) =>
            entry.kind === kind &&
            entry.model === modelKey.split("/")[1] &&
            entry.resumed === false,
        ),
      );
      assert.equal(manager.readSessionState(id)?.provider, kind);
      assert.equal(manager.readSessionState(id)?.model, modelKey);
      await register(id);
      const initial = await recover(id);
      assert.equal(initial.status, "completed");
      const reply = initial.items.find((i: any) => i.type === "agentMessage");
      assert(reply);
      const full = await host.readWhole(rpc, {
        sessionId: id,
        turnId: reply.turnId,
        itemId: reply.itemId,
      });
      assert(
        full.parts >= 2 && full.text.includes("0000-汉🙂"),
        "both providers must read multiple output ranges",
      );
      await service.stop(id, 177);
      assert.equal(mirror.hasSession(id), false);
      phase = `${kind} saved session resume`;
      await select(id);
      await submit(id, "lifecycle saved continuation");
      await until(() => idle(id));
      assert.equal(turns(), before + 2);
      assert(
        requests().some(
          (entry) =>
            entry.kind === kind && entry.model === modelKey.split("/")[1] && entry.resumed === true,
        ),
      );
      const restored = await recover(id);
      assert.equal(restored.items.filter((item: any) => item.type === "userMessage").length, 2);
      cases.push(
        `${kind}: mobile-selected model creates canonical task; stopped runtime resumes saved history and accepts one turn`,
      );
      phase = `${kind} approval and reconnect replay`;
      await select(id);
      const approvalOffset = events.length;
      await submit(id, "lifecycle-approval");
      await until(() =>
        events
          .slice(approvalOffset)
          .some(
            (event) => event.method === "agent/approvalRequest" && event.params.sessionId === id,
          ),
      );
      const pending = events
        .slice(approvalOffset)
        .find((event) => event.method === "agent/approvalRequest").params;
      socket.close();
      await once(socket, "close");
      await connect(started.port);
      const replayOffset = events.length;
      await select(id);
      await until(() =>
        events
          .slice(replayOffset)
          .some(
            (event) =>
              event.method === "agent/approvalRequest" &&
              event.params.requestId === pending.requestId,
          ),
      );
      const stale = await ask(
        {
          type: "approval.respond",
          sessionId: id,
          approvalId: "stale-request",
          decision: "approve",
        },
        (event) => event.type === "error" && event.approvalId === "stale-request",
      );
      assert(stale.message);
      assert(approvals.hasPendingSession(id));
      send({
        type: "approval.respond",
        sessionId: id,
        approvalId: pending.requestId,
        decision: "approve",
        answer: "accept",
      });
      await until(() => idle(id));
      assert(!approvals.hasPendingSession(id));
      const decision = requests().find(
        (entry) => entry.kind === kind && entry.event === "approval-answer",
      );
      assert(decision);
      if (kind === "codex")
        assert.deepEqual(decision.answers, { fixture: { answers: ["accept"] } });
      else assert.equal(decision.decision, "allow");
      const approved = await recover(id);
      assert.equal(approved.status, "completed");
      cases.push(
        `${kind}: native CLI approval crosses Main and WS, survives reconnect, and returns to physical CLI`,
      );
      phase = `${kind} stop held CLI`;
      await select(id);
      const heldBefore = requests().filter(
        (entry) => entry.kind === kind && entry.event === "turn-held",
      ).length;
      await submit(id, "lifecycle-hold");
      await until(
        () =>
          requests().filter((entry) => entry.kind === kind && entry.event === "turn-held")
            .length ===
          heldBefore + 1,
      );
      assert(mirror.captureActiveRun(id, 177));
      send({ type: "run.stop", sessionId: id });
      await until(() => idle(id));
      const stopped = await recover(id);
      assert.notEqual(stopped.status, "completed");
      assert.equal(turns(), before + 4);
      if (kind === "codex")
        assert(
          requests().some((entry) => entry.kind === kind && entry.event === "turn-interrupted"),
        );
      cases.push(
        `${kind}: Mobile Stop interrupts the owned synthetic process/turn without native fallback`,
      );
      await service.stop(id, 177);
    }
    assert.equal(nativeStarts, 0);
    console.log(
      JSON.stringify({
        mobileRuntimeLifecycle: true,
        cases,
        nativeStarts,
        actualNode: process.versions.node,
        syntheticOnly: true,
      }),
    );
  } finally {
    socket?.close();
    await service.stopAll();
    await remote.stop();
    await host.close();
    await getProjectStore().remove(project.id);
  }
}
