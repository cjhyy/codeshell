// Actual production external producer/Main projection + authenticated WS + Mobile hook.
// Synthetic stdio CLI only; this is not vendor CLI or physical-phone acceptance.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { act } from "react";
import { SessionManager, sessionsRoot } from "@cjhyy/code-shell-core";
import { SessionOutputCoverageStore } from "@cjhyy/code-shell-core/internal";
import { RemoteHostManager, TrustedDeviceStore } from "@cjhyy/code-shell-server/mobile-remote";
import { inProcessControl } from "../../packages/desktop/src/main/__fixtures__/in-process-external-runtime.js";
import { ExternalRuntimeService } from "../../packages/desktop/src/main/external-runtime-service.js";
import { ExternalRuntimeMirror } from "../../packages/coding/src/external-runtimes/host/external-runtime-control.js";
import { ExternalRuntimeMainCallbacks } from "../../packages/coding/src/external-runtimes/host/external-runtime-main-callbacks.js";
import { SessionSnapshotStore } from "../../packages/desktop/src/main/SessionSnapshotStore.js";
import { publishOwnedExternalStream } from "../../packages/desktop/src/main/owned-external-stream.js";
import { SessionCreation } from "../../packages/desktop/src/main/desktop-host/session-creation.js";
import { setTrust } from "../../packages/desktop/src/main/trust-store.js";
import { openV3Host, v3Workers, pairedSocket, open } from "./mobile-v3-host.js";
import { submitPhoneSessionInput } from "../../packages/desktop/src/main/mobile-remote/session-v2-input.js";
import { dispatchSessionInput } from "../../packages/desktop/src/main/mobile-remote/dispatch-session-input.js";
import { captureMobileRunAdmission } from "../../packages/desktop/src/main/mobile-remote/run-admission.js";
import {
  MobileExternalRuntimeCommands,
  isPersistedExternalRuntime,
} from "../../packages/desktop/src/main/mobile-remote/external-runtime-commands.js";
import { mobileSessionCommandAuthority } from "../../packages/desktop/src/main/mobile-remote/output-recovery-authority.js";
import { requireRendererProjectEntryPath } from "../../packages/desktop/src/main/renderer-project-path.js";
import {
  handleClientEvent,
  type OrchestratorCtx,
} from "../../packages/desktop/src/main/mobile-remote/handle-client-event.js";
import { getProjectStore } from "../../packages/desktop/src/main/project-store.js";
import {
  ensureMiniDom,
  flushMicrotasks,
  renderHook,
} from "../../packages/web/src/test-utils/renderHook.js";
import { useRemoteApp } from "../../packages/web/src/hooks/useRemoteApp.js";
import { runRuntimeLifecycle } from "./mobile-runtime-lifecycle.js";
export { runRuntimeLifecycle };
import { runLegacyLifecycle } from "./mobile-legacy-lifecycle.js";
export { runLegacyLifecycle };

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const part = (index: number) =>
  `${index.toString().padStart(4, "0")}-汉🙂${"x".repeat(48 * 1024)}\n`;
export async function run(root: string, port: number) {
  assert(
    globalThis[Symbol.for("codeshell.external-output.fixture-guard")],
    "pre-Core guard required",
  );
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { mode: 0o700 });
  const project = await getProjectStore().createFromPath(cwd);
  const owners = new Map<string, number>();
  let snapshots = new SessionSnapshotStore({
    coverage: new SessionOutputCoverageStore(sessionsRoot),
  });
  const desktop: Array<{ id: number; event: unknown }> = [];
  const windows = [77, 88].map((id) => ({
    isDestroyed: () => false,
    webContents: { id, send: (_channel: string, event: unknown) => desktop.push({ id, event }) },
  }));
  const owner = windows[0]!;
  const devices = new TrustedDeviceStore(join(root, "trusted-devices.json"));
  const device = devices.addDevice({
    name: "Synthetic phone",
    secretHash: "synthetic-mobile-secret",
  });
  await setTrust(cwd, "trusted");
  const host = await openV3Host(v3Workers(dirname(process.env.CODESHELL_OUTPUT_ADAPTERS!)));
  const creation = new SessionCreation((input) =>
    host.db.request("session-v2/commitCreation", input),
  );
  let nativeStarts = 0;
  let context: OrchestratorCtx;
  const selected = new Map<string, string>();
  let bindings = 0;
  const submissions: any[] = [];
  const reservedTokens: string[] = [];
  const submit = "session-v2/sessions/submitInput";
  const read = host.sessionRead.read.bind(host.sessionRead);
  host.sessionRead.read = async (input, lifetime) => {
    if (input.method !== submit) return read(input, lifetime);
    submissions.push(input);
    return submitPhoneSessionInput(
      {
        lookup: (id, key, signal) =>
          host.methods.mobileRead("session-v2/sessions/getInputReceipt", key, {
            ...host.mobile(id, () => signal.throwIfAborted()),
            version: 3,
          }),
        reserve: async (id, params, signal) => {
          const admission = await host.methods.mobileReserve(
            params,
            host.mobile(id, () => signal.throwIfAborted()),
          );
          if ("token" in admission) reservedTokens.push(admission.token);
          return admission;
        },
        renew: async (token, signal) => {
          signal.throwIfAborted();
          return host.methods.renewMobileInput(token);
        },
        reject: async (key, token, message, signal) => {
          signal.throwIfAborted();
          await host.db.request("session-v2/rejectInput", [key, token, message]);
          host.methods.releaseMobileInput(token);
        },
        capture: async (viewer, device, key, signal) => {
          const choice = commands.captureSelectedAuthority(viewer, device, key.sessionId);
          const workspace = await mobileSessionCommandAuthority(key.sessionId, true);
          assert.equal(key.projectId, workspace.projectId);
          const admission = captureMobileRunAdmission(remote, key.sessionId);
          return {
            ...workspace,
            projectId: key.projectId,
            release: admission.release,
            assertCurrent() {
              signal.throwIfAborted();
              admission.assertCurrent();
              workspace.assertCurrent();
              assert.equal(
                commands.captureSelectedAuthority(viewer, device, key.sessionId).key,
                choice.key,
              );
            },
          };
        },
        dispatch: ({ deviceId, viewerId, sessionVersion, key, input }, token, authority) =>
          dispatchSessionInput(context, {
            deviceId,
            viewerId,
            sessionVersion,
            sessionId: key.sessionId,
            clientMessageId: key.inputId,
            input,
            selection: { fallbackCwd: () => authority.cwd, freshNative: false },
            reserved: { authority, token, uploadOwner: { ...key, viewerId } },
          }),
      },
      input,
      lifetime,
    );
  };
  const remote = new RemoteHostManager({
    devices,
    sessionRead: host.sessionRead,
    async onClientEvent(event) {
      assert(remote.hasAuthenticatedViewer(event.viewerId!, event.deviceId!));
      if (event.type === "session.select" || event.type === "run.stop") {
        await handleClientEvent(context, event);
        if (event.type === "session.select") {
          bindings++;
          selected.set(event.viewerId!, event.sessionId);
        }
      }
    },
  });
  // Main reads runtime state through the mirror and acts through the control, as in the app.
  const mirror = new ExternalRuntimeMirror();
  const authorities = new ExternalRuntimeMainCallbacks();
  const service = new ExternalRuntimeService({
    featureFlags: () => ({ external_agent_runtime: true, external_host_tools: true }),
    mainCallbacks: authorities,
    creation,
    registerSession: (id, _cwd, ownerId) => {
      if (ownerId !== undefined) owners.set(id, ownerId);
    },
    releaseSession: (id) => {
      owners.delete(id);
    },
    readMainAuthority: () => ({
      projectTrusted: true,
      projectBinding: { projectId: project.id, mainRootId: project.roots[0]!.id },
    }),
    prepareCodexLaunch: async () => ({ command: join(root, "bin/codex"), env: process.env }),
    emit: (id, event) => {
      const entry = publishOwnedExternalStream(snapshots, windows, owners.get(id), id, event);
      if (entry) host.methods.liveSource?.publish(id, event);
    },
  });
  service.subscribeViews((id, view) => mirror.apply(id, view));
  const control = inProcessControl(service, 1, authorities, host.methods);
  const commands = new MobileExternalRuntimeCommands({
    authenticated: (viewer, id) => remote.hasAuthenticatedViewer(viewer, id),
    authority: mobileSessionCommandAuthority,
    owner: (id) => owners.get(id),
    control: () => control,
    mirror,
    isExternal: (id) =>
      mirror.hasSession(id) ||
      isPersistedExternalRuntime(new SessionManager().readSessionState(id)),
    exists: (id) => !!new SessionManager().readSessionState(id),
    attachmentPath: requireRendererProjectEntryPath,
  });
  remote.on("viewer-offline", ({ viewerId }: { viewerId: string }) => {
    selected.delete(viewerId);
    commands.revoke(viewerId, true);
  });
  const states = new Map();
  const settingsBroadcasts: Parameters<OrchestratorCtx["broadcastDesktopSessionSettings"]>[0][] =
    [];
  context = {
    externalCommands: commands,
    remote,
    getBridge: () => ({
      getLastRunContext: () => ({}),
      getSnapshot: (id: string, since: number) => snapshots.get(id, since),
      injectWorkerMessage: () => {
        nativeStarts++;
        throw new Error("External session must never start native worker");
      },
    }),
    deviceState: (id: string) => {
      if (!states.has(id)) states.set(id, {});
      return states.get(id);
    },
    mobilePermissionModes: new Map(),
    mobileSessionCwds: new Map(),
    lookupDiskSessionCwd: async () => cwd,
    effectiveMobileRunCwd: () => cwd,
    resolveSessionWorkspaceRoot: async () => cwd,
    sendMobilePermissionMode() {},
    broadcastDesktopSessionSettings: (settings) => settingsBroadcasts.push(settings),
    replayPendingMobileApprovals() {},
    broadcastMobileSession() {},
    uploads: {
      claim() {
        throw new Error("unexpected upload");
      },
      async release() {},
      async finalize() {},
    },
  } satisfies Pick<OrchestratorCtx, "broadcastDesktopSessionSettings"> &
    Record<string, unknown> as unknown as OrchestratorCtx;
  const requests = () => {
    try {
      return readFileSync(process.env.CODESHELL_OUTPUT_REQUEST_LOG!, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw error;
    }
  };
  const turns = () => requests().filter((entry) => entry.event === "physical-turn").length;
  const output: Record<string, unknown> = {
    cases: [],
    actualPid: process.pid,
    ppid: process.ppid,
    homeHash: hash(process.env.HOME!),
    nodeVersion: process.versions.node,
    execPath: process.execPath,
    nodeBinaryHash: hash(readFileSync(process.execPath)),
    syntheticCliOnly: true,
    actualMobileHook: true,
  };
  const cases = output.cases as string[];
  let cleanupHook = async () => {};
  try {
    await remote.start({ host: "127.0.0.1", port });
    const origin = `http://127.0.0.1:${port}`;
    process.env.CODESHELL_OUTPUT_PARTS = "192";
    await service.start({
      creation: { origin: "desktop", settings: {} },
      sessionId: "external-mobile",
      kind: "codex",
      cwd,
      model: "synthetic",
      ownerWebContentsId: owner.webContents.id,
    });
    const first = await service.send(
      "external-mobile",
      { text: "first", displayText: "first", clientMessageId: "desktop-first" },
      77,
    );
    assert.equal(first.reason, "completed", first.text?.slice(0, 2000));
    const expected = Array.from({ length: 192 }, (_, index) => part(index)).join("");
    assert(Buffer.byteLength(expected) > 8 * 1024 * 1024);
    assert(snapshots.get("external-mobile").events[0]!.seq > 1, "actual snapshot eviction");
    await mobileSessionCommandAuthority("external-mobile");
    const NativeEvent = globalThis.Event;
    ensureMiniDom();
    Reflect.deleteProperty(globalThis, "navigator");
    Object.defineProperty(globalThis, "Event", { configurable: true, value: NativeEvent });
    const storage = new Map([
      ["cs.deviceId", device.id],
      ["cs.deviceSecret", "synthetic-mobile-secret"],
      ["cs.deviceName", "Synthetic phone"],
    ]);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    });
    const NativeWebSocket = globalThis.WebSocket;
    class FixtureWebSocket extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        assert.equal(
          String(url),
          origin.replace(/^http/, "ws") + "/ws",
          "Non-fixture WebSocket refused",
        );
        super(url, protocols);
      }
    }
    assert.throws(() => new FixtureWebSocket("wss://example.invalid/ws"), /Non-fixture/);
    Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FixtureWebSocket });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { origin, pathname: "/mobile", search: "" },
    });
    Object.defineProperty(window, "history", { configurable: true, value: { replaceState() {} } });
    // MiniDOM supplies no browser fetch; use the actual pre-Core guarded Node transport.
    Object.defineProperty(window, "fetch", { configurable: true, value: globalThis.fetch });
    const hook = await renderHook(() => useRemoteApp());
    cleanupHook = () => hook.unmount();
    let phase = "connect";
    const app = () => hook.result.current;
    const session = () => app().workSessionRead.selection?.session;
    const until = async (predicate: () => boolean) => {
      for (let i = 0; i < 1200; i++) {
        await act(async () => {
          await sleep(10);
          await flushMicrotasks();
        });
        if (predicate()) return;
      }
      throw Error(
        JSON.stringify({
          phase,
          notice: app().notice,
          status: app().status,
          read: app().workSessionRead.status,
          selection: app().workSessionRead.selection?.phase,
          turns: session()?.turns.map((t) => [
            t.turnId,
            t.status,
            session()
              ?.items.filter((i) => i.turnId === t.turnId)
              .map((i) => i.type),
          ]),
        }),
      );
    };
    const select = async (id: string) => {
      phase = "select " + id;
      await act(async () => app().selectSession(id));
      await until(
        () =>
          app().workSessionRead.selection?.phase === "ready" && [...selected.values()].includes(id),
      );
    };
    const waitComplete = async (n: number) =>
      until(
        () =>
          session()?.turns.filter((t) => t.status === "completed").length === n &&
          session()?.items.filter((i) => i.type === "userMessage").length === n,
      );
    await until(
      () =>
        app().status === "online" &&
        app().workSessionRead.sessions.some((s) => s.sessionId === "external-mobile"),
    );
    await select("external-mobile");
    await waitComplete(1);
    assert(session()?.visibleItems.some((i) => i.type === "agentMessage" && i.text.truncated));
    const url = origin.replace(/^http/, "ws") + "/ws";
    const other = await pairedSocket(url, device.id, "synthetic-mobile-secret");
    const address = { hostId: host.hostId, sessionId: "external-mobile" };
    const firstBody = await readBody(host, other, address.sessionId);
    assert.equal(hash(firstBody.text), hash(expected));
    assert(firstBody.pages > 1);
    assert.equal(turns(), 1);
    cases.push(
      "paired real phone hook reads a truncated summary and WS ranges recover the evicted output",
    );
    phase = "live second";
    const second = await service.send(
      "external-mobile",
      { text: "second", displayText: "second", clientMessageId: "desktop-second" },
      77,
    );
    assert.equal(second.reason, "completed");
    await waitComplete(2);
    assert.equal(turns(), 2);
    cases.push("v3 subscription joins a second Desktop turn exactly once");
    const send = async (text: string, attachments: any[] = []) => {
      let accepted = false;
      await act(async () => {
        accepted = await app().sendChat({ text, attachments });
      });
      assert(
        accepted,
        JSON.stringify({
          phase,
          notice: app().notice,
          submissions: submissions.length,
          status: app().status,
          selection: app().workSessionRead.selection?.phase,
          project: app().workSessionRead.selection?.projectId,
        }),
      );
    };
    phase = "v3 input";
    await send("mobile third");
    await waitComplete(3);
    assert.equal(turns(), 3);
    assert.equal(nativeStarts, 0);
    assert.equal(reservedTokens.length, 1);
    assert.equal(host.methods.renewMobileInput(reservedTokens[0]!), false, "handoff consumed the lease");
    cases.push("actual phone submits to the selected external producer exactly once");
    const input = submissions.at(-1);
    const signal = new AbortController().signal;
    const repeated = await host.sessionRead.read(input, signal);
    assert.equal(repeated.result?.receipt?.status, "accepted");
    const conflict = await host.sessionRead.read(
      { ...input, params: { ...input.params, input: { ...input.params.input, task: "conflict" } } },
      signal,
    );
    assert(conflict.error || conflict.result?.receipt?.status === "rejected");
    assert.equal(turns(), 3);
    cases.push("same and conflicting duplicate input ids execute zero additional turns");
    phase = "reconnect";
    const oldEpoch = snapshots.epoch;
    const beforeBindings = bindings;
    await act(async () => {
      await remote.stop();
      await sleep(20);
    });
    await until(() => app().status !== "online");
    selected.clear();
    snapshots = new SessionSnapshotStore({
      coverage: new SessionOutputCoverageStore(sessionsRoot),
    });
    await remote.start({ host: "127.0.0.1", port });
    await until(
      () => app().status === "online" && [...selected.values()].includes("external-mobile"),
    );
    await waitComplete(3);
    assert.notEqual(snapshots.epoch, oldEpoch);
    assert.equal(turns(), 3);
    cases.push("authenticated reconnect after replacing the Main snapshot store");
    process.env.CODESHELL_OUTPUT_PARTS = "1";
    phase = "attachment";
    await send("", [
      {
        clientId: "phone-image",
        file: new File(
          [
            Buffer.from(
              "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              "base64",
            ),
          ],
          "phone.png",
          { type: "image/png" },
        ),
      },
    ]);
    await waitComplete(4);
    assert.equal(bindings, beforeBindings + 1, "resume rebinds only once, after v3 is ready");
    assert.equal(turns(), 4);
    const image = session()?.items.findLast((i) => i.type === "userMessage");
    assert(image?.type === "userMessage" && image.attachments?.length === 1);
    assert(!JSON.stringify(image).includes("base64"));
    cases.push("attachment-only phone input appears once with metadata");
    const text = () => expected.repeat(3) + part(0);
    const beforeColdRead = turns();
    const coldChild = spawn(
      process.execPath,
      [process.env.CODESHELL_OUTPUT_COLD_ENTRY!, "cold", "external-mobile"],
      { cwd: process.cwd(), env: process.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let coldOut = "",
      coldErr = "";
    coldChild.stdout.on("data", (chunk) => {
      coldOut += chunk;
      assert(coldOut.length < 64 * 1024);
    });
    coldChild.stderr.on("data", (chunk) => {
      coldErr += chunk;
      assert(coldErr.length < 64 * 1024);
    });
    const coldCode = await new Promise((done, reject) => {
      coldChild.once("error", reject);
      coldChild.once("close", done);
    });
    assert.equal(coldCode, 0, coldErr);
    const coldReceipt = JSON.parse(coldOut.trim());
    assert.notEqual(coldReceipt.pid, process.pid);
    assert.equal(coldReceipt.ppid, process.pid);
    assert.equal(coldReceipt.textHash, hash(text()));
    assert.equal(coldReceipt.run, "completed");
    assert.equal(coldReceipt.nodeVersion, process.versions.node);
    assert.equal(coldReceipt.homeHash, hash(process.env.HOME!));
    assert.equal(turns(), beforeColdRead);
    output.coldMain = coldReceipt;
    cases.push(
      "second actual Node Main with empty RAM recovers authenticated pages without CLI construction",
    );
    await service.stop("external-mobile", 77);
    const beforeColdSend = turns();
    await act(async () => {
      assert.equal(await app().sendChat({ text: "cold must reject", attachments: [] }), false);
    });
    assert.equal(turns(), beforeColdSend);
    assert.equal(nativeStarts, 0);
    cases.push("cold producer cannot fall back to native");
    const start = async (sessionId: string) =>
      service.start({
        creation: { origin: "desktop", settings: {} },
        sessionId,
        kind: "codex",
        cwd,
        model: "synthetic",
        ownerWebContentsId: 77,
      });
    await start("external-first-mobile");
    await select("external-first-mobile");
    assert.equal(session()?.turns.length, 0);
    await send("first phone input");
    await waitComplete(1);
    assert.equal(turns(), beforeColdSend + 1);
    await service.stop("external-first-mobile", 77);
    cases.push("first input to an empty live producer");
    process.env.CODESHELL_OUTPUT_HOLD = "1";
    await start("external-held");
    const held = service.send(
      "external-held",
      { text: "held", displayText: "held", clientMessageId: "held-input" },
      77,
    );
    await select("external-held");
    await until(
      () =>
        session()?.turns.at(-1)?.status === "inProgress" &&
        session()?.items.some((i) => i.type === "agentMessage") === true,
    );
    const beforeCancel = turns();
    await act(async () => app().stopRun());
    assert.equal((await held).reason, "aborted_streaming");
    assert.equal(turns(), beforeCancel);
    await service.stop("external-held", 77);
    delete process.env.CODESHELL_OUTPUT_HOLD;
    cases.push("phone stop targets only the captured external turn");
    // Actual authenticated sockets exercise the bounded command/source maps.
    // No Runtime is constructed for this metadata-only capacity Session.
    const capacityId = "capacity-reused";
    const capacityManager = new SessionManager();
    capacityManager.create(cwd, "codex/synthetic", "codex", capacityId);
    capacityManager.migrateSessionMainRoot(
      capacityId,
      { projectId: project.id, mainRootId: project.roots[0]!.id },
      cwd,
    );
    owners.set(capacityId, 77);
    let observedSelection: (() => void) | undefined;
    const actualViewers = new Set<string>();
    let capacityCommands!: MobileExternalRuntimeCommands;
    const capacityRemote = new RemoteHostManager({
      devices,
      onClientEvent: async (raw) => {
        const event = raw as Parameters<typeof handleClientEvent>[1];
        assert(capacityRemote.hasAuthenticatedViewer(event.viewerId!, event.deviceId!));
        actualViewers.add(event.viewerId!);
        if (event.type === "session.select") {
          await capacityCommands.observe(event);
          observedSelection?.();
        } else
          await handleClientEvent(
            {
              ...context,
              remote: capacityRemote,
              externalCommands: capacityCommands,
            },
            event,
          );
      },
    });
    capacityCommands = new MobileExternalRuntimeCommands({
      authenticated: (viewer, id) => capacityRemote.hasAuthenticatedViewer(viewer, id),
      authority: mobileSessionCommandAuthority,
      owner: (id) => owners.get(id),
      control: () => control,
      mirror,
      isExternal: (id) => isPersistedExternalRuntime(capacityManager.readSessionState(id)),
      exists: (id) => !!capacityManager.readSessionState(id),
      attachmentPath: requireRendererProjectEntryPath,
    });
    const capacitySockets: WebSocket[] = [];
    const waitMessage = (socket: WebSocket, match: (event: any) => boolean) =>
      new Promise<any>((done, reject) => {
        const timer = setTimeout(() => {
          socket.removeEventListener("message", listener);
          reject(new Error("capacity socket reply deadline"));
        }, 5000);
        const listener = (message: MessageEvent) => {
          const event = JSON.parse(String(message.data));
          if (match(event)) {
            clearTimeout(timer);
            socket.removeEventListener("message", listener);
            done(event);
          }
        };
        socket.addEventListener("message", listener);
      });
    try {
      const started = await capacityRemote.start({ host: "127.0.0.1", port: 0 });
      for (let i = 0; i < 129; i++) {
        const socket = new NativeWebSocket(`ws://127.0.0.1:${started.port}/ws`);
        capacitySockets.push(socket);
        await new Promise<void>((done, reject) => {
          socket.addEventListener("open", () => done(), { once: true });
          socket.addEventListener("error", reject, { once: true });
        });
        const authenticated = waitMessage(socket, (event) => event.type === "auth.ok");
        socket.send(
          JSON.stringify({
            type: "auth.device",
            deviceId: device.id,
            secretHash: "synthetic-mobile-secret",
          }),
        );
        await authenticated;
        const observed = new Promise<void>((done) => {
          observedSelection = done;
        });
        socket.send(JSON.stringify({ type: "session.select", sessionId: capacityId }));
        await observed;
      }
      assert.equal(actualViewers.size, 129);
      renameSync(join(sessionsRoot(), capacityId), join(root, "retired-capacity-session"));
      capacityManager.create(cwd, "gpt-4o", "openai", capacityId);
      capacityManager.migrateSessionMainRoot(
        capacityId,
        { projectId: project.id, mainRootId: project.roots[0]!.id },
        cwd,
      );
      assert(!isPersistedExternalRuntime(capacityManager.readSessionState(capacityId)));
      const beforeCapacity = turns();
      for (const i of [0, 128]) {
        const socket = capacitySockets[i]!;
        const clientMessageId = `capacity-denied-${i}`;
        const denied = waitMessage(
          socket,
          (event) => event.type === "error" && event.clientMessageId === clientMessageId,
        );
        socket.send(
          JSON.stringify({
            type: "chat.send",
            sessionId: capacityId,
            text: "must not switch producer",
            clientMessageId,
          }),
        );
        await denied;
      }
      assert.equal(turns(), beforeCapacity);
      assert.equal(nativeStarts, 0);
      assert.equal(
        capacityManager
          .resume(capacityId)
          .transcript.getEvents()
          .filter((event) => event.type === "message").length,
        0,
      );
      output.authenticatedCapacityViewers = actualViewers.size;
      cases.push(
        "129 actual authenticated viewers preserve old external source at capacity and deny same-ID native fallback with zero input/execution",
      );
    } finally {
      for (const socket of capacitySockets) socket.close();
      await capacityRemote.stop();
      owners.delete(capacityId);
    }
    assert(!other.notices.some((n) => n.method === "agent/streamEvent"));
    other.close();
    assert(!desktop.some((event) => event.id === 88));
    const pages = firstBody.pages,
      maxPageBytes = other.maxReplyBytes();
    assert(maxPageBytes <= 1024 * 1024 + 16 * 1024);
    await getProjectStore().remove(project.id);
    await assert.rejects(host.direct(open, address));
    devices.revoke(device.id);
    remote.revokeDevice(device.id);
    await until(() => !remote.onlineDeviceIds().length);
    cases.push("project/device revocation and non-owner window isolation");
    Object.assign(output, {
      pages,
      maxPageBytes,
      physicalTurns: turns(),
      nativeStarts,
      recoveredBytes: Buffer.byteLength(expected),
      journalBytes: statSync(join(sessionsRoot(), "external-mobile", "output-journal.jsonl")).size,
      textHash: hash(text()),
      desktopOwnerOnly: true,
    });
    console.log(JSON.stringify(output));
  } finally {
    await cleanupHook();
    await service.stopAll();
    await remote.stop();
    await host.close();
  }
  await runRuntimeLifecycle(root);
  await runLegacyLifecycle(root);
}

/** Second actual Node Main: empty RAM, real paired WS, production page authority, no runtime construction. */
export async function cold(root: string, port: number, sessionId: string) {
  const host = await openV3Host(v3Workers(dirname(process.env.CODESHELL_OUTPUT_ADAPTERS!)));
  const devices = new TrustedDeviceStore(join(root, "trusted-devices.json"));
  const remote = new RemoteHostManager({ devices, sessionRead: host.sessionRead });
  try {
    await remote.start({ host: "127.0.0.1", port });
    const peer = await pairedSocket(
      "ws://127.0.0.1:" + port + "/ws",
      devices.listDevices()[0]!.id,
      "synthetic-mobile-secret",
    );
    const { text, pages, run } = await readBody(host, peer, sessionId);
    peer.close();
    return {
      textHash: hash(text),
      pages,
      run,
      pid: process.pid,
      ppid: process.ppid,
      nodeVersion: process.versions.node,
      homeHash: hash(process.env.HOME!),
    };
  } finally {
    await remote.stop();
    await host.close();
  }
}
async function readBody(
  host: Awaited<ReturnType<typeof openV3Host>>,
  peer: Awaited<ReturnType<typeof pairedSocket>>,
  sessionId: string,
) {
  const summary: any = await peer.call(open, {
    hostId: host.hostId,
    sessionId,
    initialTurnsPage: { itemsView: "summary" },
  });
  let pages = 0,
    text = "";
  for (const turn of [...summary.turns].reverse()) {
    for (const item of turn.items) {
      if (item.type !== "agentMessage") continue;
      const full = await host.readWhole(peer.call, {
        sessionId,
        turnId: turn.turnId,
        itemId: item.itemId,
      });
      pages += full.parts;
      text += full.text;
    }
  }
  return { text, pages, run: summary.turns[0]?.status };
}
