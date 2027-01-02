import { randomUUID } from "node:crypto";
import {
  openExternalRuntimeSession,
  type ExternalRuntimeControl,
} from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { contextForks } from "./context-fork.js";
import { ingressMethods } from "./ingress-methods.js";

import { afterEach, expect, test } from "bun:test";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, UsageLedger } from "@cjhyy/code-shell-core";
import { readPublishedOutputStream, SessionOutputJournal } from "@cjhyy/code-shell-core/internal";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { RoomManager } from "@cjhyy/code-shell-host/external-rooms";
import { externalRuntimeWorkbench } from "../../host/composition/external-runtime-workbench.js";
import { observeRoomTurn } from "../../host/rooms/session-room-shared.js";
import { SessionCreation, SessionCreationConflict, type Creation } from "./session-creation.js";
import { admittedRunFields, backgroundHostAction } from "../run-admission-client.js";
import { createAutomationResumeTurn } from "../automation-resume-turn.js";
import { PetWorkDelegationHost } from "@cjhyy/code-shell-pet/host";
import { mimiAttachmentStore, mimiRunAdmission } from "../shell/mimi-external-adapters.js";
import { injectMobileRunAndAwaitAcceptance } from "@cjhyy/code-shell-server/mobile-remote";
import { startExternalRendererSession } from "../external-runtime-renderer-start.js";
import type { AdmitRun } from "../run-admission-client.js";
import { applyNativeRunAdmission, type PreparedAgentRunMetadata } from "../agent-run-metadata.js";
import { admitWorkbenchRun, sessionRunAdmissions } from "./session-run-admission.js";
import { SessionTitles } from "./session-title.js";
import { workRuntimeInput } from "./work-input-fields.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "v2-creation-")));
  const root = join(home, "sessions");
  const cwd = join(home, "project");
  const noRepo = join(home, "no-repo");
  const other = join(home, "unmounted");
  for (const path of [cwd, noRepo, other]) mkdirSync(path);
  const project = { projectId: "project", mainRootId: "root" };
  const sessions = new SessionManager(root);
  const directory = new SessionV2Directory(join(home, "v2"), root, noRepo);
  const { hostId } = directory;
  cleanups.push(() => {
    directory.close();
    rmSync(home, { recursive: true, force: true });
  });
  const writes: Creation[] = [];
  const creation = new SessionCreation(
    async (input) => {
      writes.push(input);
      return directory.commitCreation(input);
    },
    sessions,
    (path) => (path === cwd ? project : undefined),
    () => noRepo,
  );
  const record = (sessionId: string, rootId = "root") =>
    directory.sessionRecord({ hostId, sessionId }, [rootId]);
  const native = (sessionId: string, path = cwd, origin: "automation" | "desktop" = "desktop") => {
    const proofId = "trusted-" + sessionId;
    const { state } = sessions.create(
      path,
      "model",
      "openai",
      sessionId,
      null,
      origin,
      "work",
      false,
      undefined,
      {
        capture: true,
        project: path === cwd ? project : undefined,
        proof: { runtime: "native", origin, id: proofId },
      },
    );
    return {
      sessionId,
      proofId,
      cwd: path,
      createdAt: state.startedAt,
      projectId: state.project?.projectId ?? unassignedSessionProject,
      rootId: state.project?.mainRootId ?? unassignedSessionProject,
    };
  };
  return {
    home,
    root,
    cwd,
    noRepo,
    other,
    project,
    hostId,
    directory,
    creation,
    writes,
    sessions,
    record,
    native,
  };
}

function admissions(f: ReturnType<typeof fixture>) {
  return sessionRunAdmissions({
    hostId: async () => f.hostId,
    registeredProject: async (id) => f.directory.registeredProject(id) ?? null,
    record: async (...args) => f.directory.sessionRecord(...args),
    authority: async () => ({
      mainRoot: f.cwd,
      projectId: "project",
      rootId: "root",
      assertCurrent() {},
    }),
    exists: (id) => f.sessions.exists(id),
    trusted: () => false,
    noRepo: () => false,
    userHome: () => f.home,
  });
}

function workbench(f: ReturnType<typeof fixture>) {
  const service = admissions(f);
  const sessionId = "shared-work";
  const prepare = async (params: Record<string, unknown>, version: 3 = 3) => {
    const parsed = { jsonrpc: "2.0", id: 1, method: "agent/run", params: { sessionId, ...params } };
    const frame: PreparedAgentRunMetadata = {
      sessionId,
      parsed,
      outLine: JSON.stringify(parsed),
      meta: { origin: "renderer", producer: "agent:msg" },
      ...(!f.sessions.exists(sessionId) && { tentative: { cwd: f.cwd } }),
    };
    const admitted = (await admitWorkbenchRun(service, frame, version))!;
    const line = applyNativeRunAdmission(frame, admitted.admission);
    return { ...admitted, params: JSON.parse(line.outLine).params };
  };
  const create = async (initial: Record<string, unknown>) => {
    const first = await prepare(initial);
    await first.assertCurrent();
    expect(
      await f.creation.native({ ...f.native(sessionId), settings: first.admission.initial }),
    ).toBe(true);
    await first.assertCurrent();
    return first;
  };
  const update = (
    operationId: string,
    patch: Parameters<SessionV2Directory["updateSettings"]>[1],
  ) =>
    f.directory.updateSettings({ hostId: f.hostId, sessionId, operationId }, patch, {
      principal: "second-window",
      rootIds: ["root"],
    });
  return { sessionId, service, create, prepare, update };
}

test("a registered workbench Session ignores uncommitted model and permission changes", async () => {
  const f = fixture();
  const { sessionId, create, prepare } = workbench(f);
  const initial = { model: "mock-plain-text", effort: "high", permissionMode: "default" };
  const first = await create(initial);
  expect(first.params).toMatchObject(initial);
  const stored = f.record(sessionId);
  expect(stored?.settings).toEqual({ permission: "default", model: initial.model, effort: "high" });
  const tool = await prepare({ model: "mock-tool-call", permissionMode: "bypassPermissions" });
  await tool.assertCurrent();
  expect(tool.params).toMatchObject(initial);
  expect((await prepare({})).params).toMatchObject(initial);
  expect(
    (await prepare({ model: "mock-tool-call", sessionVersion: 2, version: 2 }, 3)).params,
  ).toMatchObject(initial);
  expect(f.record(sessionId)).toEqual(stored);
});

test("a same-value Host choice invalidates a queued admission even when the visible version stays put", async () => {
  const f = fixture();
  const { create, prepare, update } = workbench(f);
  await create({ model: "first", permissionMode: "bypassPermissions", effort: "high" });
  const queued = await prepare({ model: "first", permissionMode: "default" });
  expect(queued.params.permissionMode).toBe("bypassPermissions");
  expect(update("pin", { model: "first" })).toMatchObject({ kind: "committed", changed: false });
  await expect(queued.assertCurrent()).rejects.toThrow("会话设置已改变");
  expect((await prepare({ model: "next", effort: "low" })).params).toMatchObject({
    model: "first",
    effort: "high",
  });
  expect(update("clear", { model: null, permission: null })).toMatchObject({ kind: "committed" });
  const stale = await prepare({
    model: "first",
    effort: "high",
    permissionMode: "bypassPermissions",
  });
  expect(stale.params.model).toBeUndefined();
  expect(stale.params.effort).toBeUndefined();
  expect(stale.params.permissionMode).toBe("default");
  // Reserved Host and mobile selectors cannot reinstate the old model on agent/run.
  for (const field of ["configuredModel", "turnModel"]) {
    const next = await prepare({ [field]: { id: "first", expectedFingerprint: "stale" } }, 3);
    expect(next.params).not.toHaveProperty(field);
  }
});

test("a model is written only over the one its picker saw", async () => {
  const f = fixture();
  const { sessionId, create, update } = workbench(f);
  await create({ model: "first", permissionMode: "default" });
  const pick = { model: "second", expectedModel: "first" };
  expect(update("pick", pick)).toMatchObject({ kind: "committed", changed: true });
  // The answer was lost: the same operation is answered again, not judged again.
  expect(update("pick", pick)).toMatchObject({ kind: "committed" });
  const before = f.record(sessionId);
  expect(update("late", { model: "third", expectedModel: "first" })).toEqual({ kind: "changed" });
  expect(update("unset", { model: "third", expectedModel: null })).toEqual({ kind: "changed" });
  expect(f.record(sessionId)).toEqual(before);
  expect(before!.settings.model).toBe("second");
  expect(update("clear", { model: null, expectedModel: "second" })).toMatchObject({
    kind: "committed",
  });
  expect(update("again", { model: "third", expectedModel: null })).toMatchObject({
    kind: "committed",
  });
  // Older clients send no expectation.
  expect(update("plain", { model: "fourth" })).toMatchObject({ kind: "committed" });
});

test("other Sessions and labels in the same project leave a prepared turn valid", async () => {
  const f = fixture();
  const { sessionId, create, prepare } = workbench(f);
  await create({ model: "first", permissionMode: "default" });
  const queued = await prepare({});
  const before = f.record(sessionId)!.directoryVersion;
  const meta = (id: string, operationId: string, patch: object) =>
    f.directory.updateMeta({ hostId: f.hostId, sessionId: id, operationId }, patch, {
      principal: "second-window",
      rootIds: ["root"],
    });

  expect(await f.creation.native(f.native("neighbour"))).toBe(true);
  await queued.assertCurrent();
  f.directory.updateSettings(
    { hostId: f.hostId, sessionId: "neighbour", operationId: "s" },
    { model: "other", permission: "plan" },
    { principal: "second-window", rootIds: ["root"] },
  );
  meta("neighbour", "archive", { archived: true });
  await queued.assertCurrent();
  // A name or a pin on the Session itself does not change what its turn runs with.
  meta(sessionId, "rename", { customTitle: "renamed", pinned: true });
  await queued.assertCurrent();
  // The workbench labels where the model came from while its first turn starts.
  meta(sessionId, "model-source", { modelSource: "session" });
  await queued.assertCurrent();
  expect(f.record(sessionId)!.directoryVersion).toBeGreaterThan(before);
});

test("a confirmed provider switch refuses turns prepared before it, even after switching back", async () => {
  const f = fixture();
  const { sessionId, create, prepare } = workbench(f);
  await create({ model: "first", permissionMode: "default" });
  const { startedAt: createdAt } = f.sessions.readSessionState(sessionId)!;
  const external = (at = createdAt) =>
    f.directory.confirmRuntime({ sessionId, createdAt: at, runtime: "codex" });
  const native = (runId: string) =>
    f.directory.confirmRuntime({ sessionId, runtime: "native", runId });

  const beforeSwitch = await prepare({});
  // Nothing confirmed yet: the state still names the native provider.
  expect(external()).toBe(false);
  await beforeSwitch.assertCurrent();
  f.sessions.updateSessionState(sessionId, { provider: "codex" });
  // An event of an earlier occurrence is not this Session's switch.
  expect(external(createdAt - 1)).toBe(false);
  await beforeSwitch.assertCurrent();
  expect(external()).toBe(true);
  expect(f.record(sessionId)!.source.runtime).toBe("codex");
  await expect(beforeSwitch.assertCurrent()).rejects.toThrow("会话设置已改变");

  const whileExternal = await prepare({});
  // Every start confirms its provider again; that changes nothing.
  expect(external()).toBe(false);
  await whileExternal.assertCurrent();

  f.sessions.startSessionRun(f.sessions.readSessionState(sessionId)!, "native-run");
  expect(native("stale-run")).toBe(false);
  await whileExternal.assertCurrent();
  expect(native("native-run")).toBe(true);
  expect(f.record(sessionId)!.source.runtime).toBe("native");
  await expect(whileExternal.assertCurrent()).rejects.toThrow("会话设置已改变");
  // The provider is the first one again, but the Session changed in between.
  await expect(beforeSwitch.assertCurrent()).rejects.toThrow("会话设置已改变");
  await (await prepare({})).assertCurrent();
});

test("a provider switch of another Session leaves a prepared turn valid", async () => {
  const f = fixture();
  const { create, prepare, sessionId } = workbench(f);
  await create({ model: "first", permissionMode: "default" });
  const neighbour = f.native("neighbour");
  await f.creation.native(neighbour);
  const queued = await prepare({});
  const before = f.record(sessionId)!.directoryVersion;
  f.sessions.updateSessionState("neighbour", { provider: "codex" });
  expect(
    f.directory.confirmRuntime({
      sessionId: "neighbour",
      createdAt: neighbour.createdAt,
      runtime: "codex",
    }),
  ).toBe(true);
  expect(f.record(sessionId)!.directoryVersion).toBeGreaterThan(before);
  await queued.assertCurrent();
});

test("a prepared turn is refused after its own Session was changed, archived or restored", async () => {
  const f = fixture();
  const { sessionId, create, prepare, update } = workbench(f);
  await create({ model: "first", permissionMode: "default" });
  const meta = (operationId: string, patch: object) =>
    f.directory.updateMeta({ hostId: f.hostId, sessionId, operationId }, patch, {
      principal: "second-window",
      rootIds: ["root"],
    });
  // Changed and put back: equal values are still another decision.
  const settings = await prepare({});
  update("there", { model: "second" });
  update("back", { model: "first" });
  await expect(settings.assertCurrent()).rejects.toThrow("会话设置已改变");

  const archived = await prepare({});
  meta("archive", { archived: true });
  await expect(archived.assertCurrent()).rejects.toThrow("已归档");
  meta("restore", { archived: false });
  await expect(archived.assertCurrent()).rejects.toThrow("会话设置已改变");
  await (await prepare({})).assertCurrent();
});

test("a Session recreated under the same id at the same instant does not inherit a prepared turn", async () => {
  const f = fixture();
  const { sessionId, create, prepare } = workbench(f);
  const clock = Date.now;
  const at = clock();
  Date.now = () => at;
  try {
    await create({ model: "first", permissionMode: "default" });
    const queued = await prepare({});
    const { createdAt } = f.record(sessionId)!;
    await f.directory.deleteSession(sessionId, async () =>
      rmSync(join(f.root, sessionId), { recursive: true }),
    );
    const again = f.native(sessionId);
    expect(again.createdAt).toBe(createdAt);
    const settings = queued.admission.initial ?? { model: "first", permission: "default" };
    expect(await f.creation.native({ ...again, settings })).toBe(true);
    await expect(queued.assertCurrent()).rejects.toThrow("会话设置已改变");
  } finally {
    Date.now = clock;
  }
});

test("a committed model change can cross executors, but each executor must match the admitted target", async () => {
  const f = fixture();
  const { sessionId, service, create, prepare, update } = workbench(f);
  await create({ model: "native", effort: "high", permissionMode: "default" });
  const request = {
    sessionId,
    version: 3 as const,
    requested: { model: "codex/new", permission: "bypass" },
  };
  const { admission } = await service.admit(request);
  expect(admission.model).toBe("native");
  expect(admission.effort).toBe("high");
  expect(admission.permissionMode).toBe("default");
  update("external", { model: "codex/new" });
  await expect(prepare({ model: "native" })).rejects.toThrow("外部运行时模型");
  update("protect", { permission: "plan" });
  await expect(service.assertCurrent(request, admission)).rejects.toThrow("会话设置已改变");
  expect((await service.admit(request)).admission).toMatchObject({
    model: "codex/new",
    permissionMode: "plan",
  });
  update("choose", { model: "claude-code/other" });
  await expect(prepare({ model: "native" })).rejects.toThrow("外部运行时模型");
});

test("external startup binds the Host's reserved token to the recorder's creation proof", async () => {
  const f = fixture();
  const service = admissions(f);
  const sessionId = "s-test-" + randomUUID();
  const scope = { hostId: f.hostId, sessionId, projectId: f.project.projectId };
  const root = { rootId: "root", identity: "mount", cwd: f.cwd };
  const draftId = f.directory.prepareDesktopDraft(scope, root)!;
  const key = { ...scope, inputId: "i", operationId: "o" };
  const claim = f.directory.inputReservation(key, ["root"], "desktop", "digest", true,
    { ...root, draftId }, [root]);
  if (claim?.kind !== "reserved") throw Error("Expected reservation");
  const methods = externalRuntimeWorkbench(
    (request, current) => startExternalRendererSession({
      async ensure(start: Parameters<ExternalRuntimeControl["ensure"]>[0]) {
        await start.authorize();
        const opened = openExternalRuntimeSession(f.sessions, sessionId, f.cwd, "test", "codex",
          "work", f.project, start.creation);
        expect(opened.creation?.draftToken).toBe(claim.token);
        await f.creation.external(opened.creation!);
        return { kind: "codex", tools: [], submissionTarget: randomUUID() };
      },
    } as unknown as ExternalRuntimeControl, request.params, 1, current, (async () => ({})) as never,
      (async () => ({ cwd: f.cwd, mainRoot: f.cwd, assertStartAuthority() {} })) as never,
      async (input) => {
        const { admission } = await service.admit(input);
        return { admission, assertCurrent: () => service.assertCurrent(input, admission) };
      }, request.sessionProtocol, request.draftToken),
    async () => { throw Error("unexpected live command"); },
  );
  await methods.get("external/start")!.run({
    assertCurrent() {}, identity: {}, sessionProtocol: 3, progress: { draftToken: claim.token },
  } as never, { sessionId, modelKey: "codex/test", draftToken: "forged", sessionBrief: "brief" });
  expect(f.record(sessionId)).toMatchObject({ settings: { model: "codex/test" } });
  expect(f.sessions.readSessionState(sessionId)).toMatchObject({
    sessionBrief: "brief", sessionV2Creation: { ready: true },
  });
  expect(f.directory.inputReservation(key, ["root"], "desktop")).toMatchObject({
    kind: "existing", token: claim.token, turnId: null,
  });
});

test("the external start takes its protocol from the port, including on a switch back to native", async () => {
  const f = fixture();
  const { sessionId, service, create, prepare, update } = workbench(f);
  await create({ model: "native", effort: "high", permissionMode: "bypassPermissions" });
  const started: string[] = [];
  const methods = externalRuntimeWorkbench(
    (request, current) =>
      startExternalRendererSession(
        {
          async ensure(start: {
            authorize(): Promise<void>;
            modelKey: string;
            permissionMode: string;
          }) {
            await start.authorize();
            expect(start.permissionMode).toBe("default");
            started.push(start.modelKey);
            return { kind: "codex", tools: [] };
          },
        } as unknown as ExternalRuntimeControl,
        request.params,
        1,
        current,
        (async () => ({})) as never,
        (async () => ({ cwd: f.cwd, mainRoot: f.cwd, assertStartAuthority() {} })) as never,
        async (input) => {
          const { admission } = await service.admit(input);
          return { admission, assertCurrent: () => service.assertCurrent(input, admission) };
        },
        request.sessionProtocol,
      ),
    async () => {
      throw Error("unexpected live command");
    },
  );
  const start = async () =>
    methods
      .get("external/start")!
      .run({ assertCurrent() {}, sessionProtocol: 3, identity: {} } as never, {
        sessionId,
        modelKey: "codex/other",
        permissionMode: "default",
        sessionProtocol: 2,
        version: 2,
      });
  await expect(start()).rejects.toThrow("不是外部运行时模型");
  update("external", { model: "codex/other", permission: "default" });
  await start();
  update("back", { model: "back" });
  expect((await prepare({ model: "back", permissionMode: "default" })).params).toMatchObject({
    model: "back",
    permissionMode: "default",
  });
  update("clear", { model: null });
  await expect(start()).rejects.toThrow("不是外部运行时模型");
  expect(started).toEqual(["codex/other"]);
});

test("a new external Session without a picked permission follows the user's default", async () => {
  const f = fixture();
  const { sessionId, service } = workbench(f);
  writeFileSync(
    join(f.home, "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
  );
  const { input } = workRuntimeInput({ task: "hi", model: "codex/test" });
  const started: unknown[] = [];
  await startExternalRendererSession(
    {
      async ensure(start: Parameters<ExternalRuntimeControl["ensure"]>[0]) {
        started.push([start.permissionMode, start.creation?.settings]);
        return { kind: "codex", tools: [] };
      },
    } as unknown as ExternalRuntimeControl,
    { ...(input.startup as object), sessionId },
    1,
    () => {},
    (async () => ({})) as never,
    (async () => ({ cwd: f.cwd, mainRoot: f.cwd, assertStartAuthority() {} })) as never,
    async (request) => {
      const { admission } = await service.admit(request);
      return { admission, assertCurrent: () => service.assertCurrent(request, admission) };
    },
  );
  // The default stays a default: only the picked model becomes the Session's own.
  expect(started).toEqual([["acceptEdits", { model: "codex/test" }]]);
});

test("registration, a second window, task resume and Mimi share the same live directory", async () => {
  const f = fixture();
  const sessionId = "shared-work";
  const service = admissions(f);
  const admitRun: AdmitRun = async (request) => {
    const { admission } = await service.admit(request);
    return { admission, assertCurrent: () => service.assertCurrent(request, admission) };
  };
  const first = await admitRun({
    sessionId,
    version: 3,
    created: { mainRoot: f.cwd },
    requested: { permission: "bypass", model: "native-one", effort: "high" },
  });
  await first.assertCurrent();
  expect(
    await f.creation.native({ ...f.native(sessionId), settings: first.admission.initial }),
  ).toBe(true);
  const second = await admitRun({ sessionId, version: 3, requested: { permission: "default" } });
  expect(second.admission).toMatchObject({
    permissionMode: "bypassPermissions",
    model: "native-one",
    effort: "high",
  });
  const calls: Record<string, unknown>[] = [];
  const resume = createAutomationResumeTurn({
    notifyMissingTarget: async () => {},
    bridge: () => ({ requestWorker: async () => ({ ok: true, result: {} }) }),
    host: {
      // As the queue dispatches it: with the Session's own permission.
      async run({ modelPin }) {
        const fields = await admittedRunFields(
          admitRun,
          { sessionId, version: 3, requested: {} },
          modelPin,
        );
        calls.push(fields);
        return { status: "ended", reason: "completed" };
      },
      withdraw: async () => false,
      archived: async () => false,
    },
  });
  let reply: (line: string) => void;
  const mimi = new PetWorkDelegationHost({
    noWorkspaceCwd: f.noRepo,
    admitRun: mimiRunAdmission(admitRun),
    injectRun: injectMobileRunAndAwaitAcceptance,
    attachments: mimiAttachmentStore,
    bridge: {
      hasKnownSession: () => true,
      reserveHostSession() {},
      forgetSession() {},
      broadcastPetDelegationSession() {},
      subscribeOutbound(listener) {
        reply = listener;
        return () => {};
      },
      injectWorkerMessage(line) {
        const { id, params } = JSON.parse(line);
        calls.push(params);
        reply(JSON.stringify({ method: "agent/runAccepted", params: { requestId: id } }));
      },
    },
  });
  let attempt = 0;
  const delegate = () =>
    mimi.start({
      targetSessionId: sessionId,
      clientMessageId: "pet:shared-" + ++attempt,
      task: "continue",
      workspacePath: f.cwd,
    });
  let foreign: string | undefined;
  const wake = backgroundHostAction(admitRun, () => foreign);
  // Another producer holds the Session: a background result must wait, not take it over.
  foreign = "外部运行时";
  await expect(wake(sessionId, { permissionMode: "dontAsk" })).rejects.toThrow("外部运行时");
  foreign = undefined;
  expect(await wake(sessionId, { permissionMode: "dontAsk" })).toMatchObject({
    permissionMode: "dontAsk",
    model: "native-one",
    effort: "high",
  });
  // The Session has full access, so the turn after a full-access run keeps it.
  expect(await wake(sessionId, { permissionMode: "bypassPermissions" })).toMatchObject({
    permissionMode: "bypassPermissions",
  });
  // A run Mimi or a schedule started with less is not raised.
  expect(await wake(sessionId, { permissionMode: "default" })).toMatchObject({
    permissionMode: "default",
  });
  // A turn its user asked for follows no run: it has what the Session allows.
  expect(await wake(sessionId, {})).toMatchObject({
    permissionMode: "bypassPermissions",
    model: "native-one",
    effort: "high",
  });
  await expect(wake(sessionId, { permissionMode: "root" })).rejects.toThrow();
  await resume(sessionId, "resume");
  await delegate();
  // The scheduled turn has what the Session allows, Mimi's work only what her owner lets her have.
  expect(calls).toMatchObject(
    ["bypassPermissions", "default"].map((permissionMode) => ({
      permissionMode,
      model: "native-one",
      effort: "high",
    })),
  );
  expect(f.record(sessionId)?.settings.permission).toBe("bypassPermissions");

  const update = (operationId: string, patch: { permission?: string; model?: string }) =>
    f.directory.updateSettings({ hostId: f.hostId, sessionId, operationId }, patch, {
      principal: "second-window",
      rootIds: ["root"],
    });
  update("restrict", { permission: "default" });
  expect(await wake(sessionId, { permissionMode: "bypassPermissions" })).toMatchObject({
    permissionMode: "default",
  });
  await expect(second.assertCurrent()).rejects.toThrow("会话设置已改变");
  update("codex", { model: "codex/gpt-6" });
  await expect(wake(sessionId, { permissionMode: "default" })).rejects.toThrow("模型已改变");
  await expect(resume(sessionId, "stale")).rejects.toThrow("模型已改变");
  await expect(delegate()).rejects.toThrow("模型已改变");
  expect(calls).toHaveLength(2);
  const started: string[] = [];
  let replace = true;
  const external = () =>
    startExternalRendererSession(
      {
        async ensure(request: { authorize(): Promise<void>; modelKey: string }) {
          if (replace) {
            replace = false;
            update("claude", { model: "claude-code/sonnet" });
          }
          await request.authorize();
          started.push(request.modelKey);
          return { kind: "claude-code", tools: [] };
        },
      } as unknown as ExternalRuntimeControl,
      { sessionId, modelKey: "codex/gpt-6" },
      2,
      () => {},
      (async () => ({})) as never,
      (async () => ({ cwd: f.cwd, mainRoot: f.cwd, assertStartAuthority() {} })) as never,
      admitRun,
    );
  await expect(external()).rejects.toThrow("会话设置已改变");
  await external();
  update("native", { model: "native-two" });
  await expect(external()).rejects.toThrow("不是外部运行时模型");
  expect(started).toEqual(["claude-code/sonnet"]);
  await resume(sessionId, "back");
  expect(calls[2]?.model).toBe("native-two");
  expect(calls[2]?.effort).toBeUndefined();
});

test("a delegated member must match the private worker proof, admitted team and project", async () => {
  const f = fixture();
  const member = f.native("new-worker");
  const issued = { ...member, teamId: "team.test" };
  const channel = f.creation.workbench({
    directory: join(f.home, "private-retry"),
    hostId: async () => f.hostId,
    authorize: async () => ({ mainRoot: f.cwd, rootId: member.rootId, assertCurrent() {} }),
  });
  expect(await channel.register(member, issued)).toBe(false);
  f.sessions.updateSessionState(member.sessionId, { sessionMessageTeamId: issued.teamId });
  expect(await channel.register(member, { ...issued, teamId: "team.other" })).toBe(false);
  expect(await channel.register(member, { ...issued, proofId: "other" })).toBe(false);
  expect(await channel.register(member, { ...issued, sessionId: "lead" })).toBe(false);
  expect(await channel.register(member, { ...issued, rootId: "other" })).toBe(false);
  expect(await channel.register({ ...member, createdAt: member.createdAt + 1 }, issued)).toBe(false);
  expect(f.record(member.sessionId)).toBeNull();
  expect(await channel.register(member, issued)).toBe(true);
  expect(await channel.register(member, issued)).toBe(true);
  expect(f.record(member.sessionId)).toMatchObject({
    source: { origin: "desktop", runtime: "native" }, directoryVersion: 1,
  });
  const orphan = f.native("orphan", f.noRepo);
  f.sessions.updateSessionState(orphan.sessionId, { sessionMessageTeamId: issued.teamId });
  expect(await channel.register(orphan, { ...orphan, teamId: issued.teamId })).toBe(false);
  expect(f.record(orphan.sessionId)).toBeNull();
});

test("native event and drain agree on the nonce, root, time, and incarnation", async () => {
  const f = fixture();
  const input = f.native("work");
  expect(await f.creation.native({ ...input, createdAt: input.createdAt + 1 })).toBe(false);
  expect(await f.creation.native({ ...input, cwd: f.other })).toBe(false);
  expect(await f.creation.native({ ...input, rootId: "other" })).toBe(false);
  expect(await f.creation.native({ ...input, proofId: "another-admission" })).toBe(false);
  expect(f.record(input.sessionId)).toBeNull();
  expect(f.directory.register(input)).toBe(false);
  const settings = { permission: "plan", model: "chosen", effort: "high" };
  expect(await f.creation.native({ ...input, settings })).toBe(true);
  expect(await f.creation.native(input)).toBe(true);
  expect(f.record("work")).toMatchObject({
    projectId: "project",
    source: { runtime: "native", origin: "desktop" },
    settings,
    directoryVersion: 1,
  });
  expect(f.directory.registeredProject(input.sessionId)).toBe("project");
  const receipt = f.writes[0];
  for (const patch of [
    { proofId: "fake" },
    { createdAt: 0 },
    { incarnation: "fake" },
    { source: { runtime: "native", origin: "automation" } as const },
  ])
    expect(f.directory.commitCreation({ ...receipt, ...patch })).toBe("conflict");
  renameSync(join(f.root, "work"), join(f.root, "backup"));
  cpSync(join(f.root, "backup"), join(f.root, "work"), { recursive: true });
  expect(f.directory.commitCreation(receipt)).toBe("conflict");
  expect(f.record("work")).toBeNull();
});

function retryFixture() {
  const f = fixture();
  const sessionId = "deferred";
  const event = f.native(sessionId);
  const directory = join(f.home, "host-only");
  const scope = {
    sessionId,
    projectId: event.projectId,
    trusted: true,
    registered: false,
    async revalidate() {},
  };
  const context = {
    directory,
    hostId: async () => f.hostId,
    authorize: async () => ({ mainRoot: f.cwd, rootId: event.rootId, assertCurrent() {} }),
  };
  const restart = () => f.creation.workbench(context).retry(scope, () => {});
  const defer = async (committed = false) => {
    const first = new SessionCreation(
      async (input) => {
        if (committed) f.directory.commitCreation(input);
        throw Error(committed ? "lost reply" : "locked");
      },
      f.sessions,
      () => f.project,
    );
    const registration = first.workbench(context);
    await expect(
      registration.register(event, {
        ...event,
        settings: committed ? { permission: "plan" } : undefined,
      }),
    ).rejects.toThrow(committed ? "lost reply" : "locked");
  };
  const files = () => readdirSync(directory).filter((name) => name !== "key");
  return {
    ...f,
    sessionId,
    event,
    directoryPath: directory,
    context,
    scope,
    restart,
    defer,
    files,
  };
}

test("only the private Host admission can retry, never a matching Session alone", async () => {
  const f = retryFixture();
  // Even a valid Core proof without its independent Host receipt is insufficient.
  expect(await f.restart()).toBe(false);
  expect(
    await f.creation.workbench(f.context).recover(f.scope, { ...f.event, proofId: "another-run" }),
  ).toBe(false);
  expect(await f.restart()).toBe(false);
  await f.defer();
  const file = join(f.directoryPath, f.files()[0]);
  const data = readFileSync(file, "utf8");
  rmSync(file);
  expect(await f.restart()).toBe(false);
  writeFileSync(
    file,
    data.replace('"source":', '"settings":{"permission":"bypassPermissions"},"source":'),
    { mode: 0o600 },
  );
  expect(await f.restart()).toBe(false);
  expect(f.files()).toEqual([]);
  expect(f.writes).toEqual([]);
  expect(f.record(f.sessionId)).toBeNull();
});

test("retry rechecks the grant after async admission and preserves omitted choices", async () => {
  const f = retryFixture();
  await f.defer();
  f.scope.trusted = false;
  await expect(f.restart()).rejects.toThrow("authority");
  f.scope.trusted = true;
  f.scope.projectId = "different";
  await expect(f.restart()).rejects.toThrow("authority");
  f.scope.projectId = f.event.projectId;
  let current = true;
  f.scope.revalidate = async () => {
    current = false;
  };
  await expect(
    f.creation.workbench(f.context).retry(f.scope, () => {
      if (!current) throw Error("window revoked");
    }),
  ).rejects.toThrow("window revoked");
  f.context.authorize = async () => ({
    mainRoot: f.cwd,
    rootId: f.event.rootId,
    assertCurrent() {
      if (!current) throw Error("trust revoked");
    },
  });
  current = true;
  await expect(f.restart()).rejects.toThrow("trust revoked");
  expect(f.writes).toEqual([]);
  current = true;
  f.scope.revalidate = async () => {};
  expect(await f.restart()).toBe(true);
  expect(f.record(f.sessionId)?.settings).toEqual({});
  expect(f.writes[0].settings).toBeUndefined();
  expect(await f.restart()).toBe(false);
  expect(f.writes).toHaveLength(1);
  expect(f.files()).toEqual([]);
});

test("an unconfirmed reply cannot replay a registration over a later explicit write", async () => {
  const f = retryFixture();
  await f.defer(true);
  expect(f.record(f.sessionId)?.settings.permission).toBe("plan");
  f.directory.updateSettings(
    { hostId: f.hostId, sessionId: f.sessionId, operationId: "later" },
    { permission: "default", model: "selected" },
    { principal: "window", rootIds: ["root"] },
  );
  const after = f.record(f.sessionId);
  expect(after?.settings).toEqual({ permission: "default", model: "selected" });
  f.scope.registered = true;
  expect(await f.restart()).toBe(false);
  expect(f.record(f.sessionId)).toEqual(after);
  expect(f.writes).toEqual([]);
  expect(f.files()).toEqual([]);
});

test("replacing the mount, root binding, Host or Session never replays the pending command", async () => {
  for (const change of ["mount", "root", "host", "session"]) {
    const f = retryFixture();
    await f.defer();
    if (change === "mount") {
      renameSync(f.cwd, join(f.home, "parked"));
      mkdirSync(f.cwd);
    } else if (change === "root") {
      f.context.authorize = async () => ({ mainRoot: f.cwd, rootId: "other", assertCurrent() {} });
    } else if (change === "host") {
      f.context.hostId = async () => "other";
    } else {
      const path = join(f.root, f.sessionId);
      const old = join(f.root, "old");
      renameSync(path, old);
      cpSync(old, path, { recursive: true });
    }
    if (change === "mount" || change === "root")
      await expect(f.restart()).rejects.toThrow("root changed");
    else {
      expect(await f.restart()).toBe(false);
      expect(f.files()).toEqual([]);
    }
    expect(f.writes).toEqual([]);
  }
});

test("a changed creation proof, clock, role or coverage cannot spend an authentic receipt", async () => {
  for (const patch of [
    { sessionV2Creation: null },
    { sessionV2CreatedAt: 1 },
    { startedAt: 1 },
    { parentSessionId: "parent" },
    { ephemeral: true },
    { kind: "pet" },
    { archivedAt: 1 },
    { outputRecoveryIncomplete: true },
    { proof: { id: "changed" } },
    { proof: { coverage: "changed" } },
    { proof: { origin: "automation" } },
    { proof: { runtime: "codex" } },
  ]) {
    const f = retryFixture();
    await f.defer();
    const path = join(f.root, f.sessionId, "state.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    if (patch.proof) Object.assign(state.sessionV2Creation, patch.proof);
    else Object.assign(state, patch);
    writeFileSync(path, JSON.stringify(state));
    expect(await f.restart()).toBe(false);
    expect(f.writes).toEqual([]);
    expect(f.record(f.sessionId)).toBeNull();
  }
});

test("a confirmed provider switch preserves creation origin, choices and legacy visibility", async () => {
  const f = fixture();
  const input = f.native("switched");
  const { sessionId, createdAt, projectId } = input;
  const confirm = () => f.directory.confirmRuntime({ sessionId, createdAt, runtime: "codex" });
  expect(confirm()).toBe(false);
  await f.creation.native({ ...input, settings: { model: "explicit" } });
  expect(confirm()).toBe(false);
  f.sessions.updateSessionState(sessionId, { provider: "codex" });
  expect(confirm()).toBe(true);
  expect(confirm()).toBe(false);
  expect(await f.creation.native(input)).toBe(true);
  expect(f.record(sessionId)).toMatchObject({
    source: { origin: "desktop", runtime: "codex" },
    settings: { model: "explicit" },
    directoryVersion: 2,
  });
  expect(f.directory.registeredProject(sessionId)).toBe(projectId);
  f.sessions.startSessionRun(f.sessions.readSessionState(sessionId)!, "native-run");
  expect(f.directory.confirmRuntime({ sessionId, runtime: "native", runId: "stale" })).toBe(false);
  expect(f.directory.confirmRuntime({ sessionId, runtime: "native", runId: "native-run" })).toBe(
    true,
  );
  expect(f.record(sessionId)).toMatchObject({
    source: { origin: "desktop", runtime: "native" },
    directoryVersion: 3,
  });
});

test("only the controlled root is unassigned and automation keeps its execution directory", async () => {
  const f = fixture();
  const chat = f.native("without-project", f.noRepo);
  expect(await f.creation.native(chat)).toBe(true);
  expect(f.record(chat.sessionId, unassignedSessionProject)).toMatchObject({
    projectId: unassignedSessionProject,
    source: { runtime: "native", origin: "desktop" },
  });
  expect(f.sessions.readSessionState(chat.sessionId)?.project).toBeUndefined();
  const task = f.native("headless", f.cwd, "automation");
  const settings = { model: "task-model", effort: "high" };
  await f.creation.automation(task.sessionId, task.proofId, task.createdAt, f.cwd, settings);
  expect(f.record(task.sessionId)).toMatchObject({
    projectId: "project",
    settings,
    source: { origin: "automation", runtime: "native" },
  });
  const refused = f.native("not-mounted", f.other, "automation");
  await expect(
    f.creation.automation(refused.sessionId, refused.proofId, refused.createdAt, f.other),
  ).rejects.toThrow("no valid project binding");
  expect(f.sessions.readSessionState(refused.sessionId)?.cwd).toBe(f.other);
  expect(f.directory.registeredProject(refused.sessionId)).toBeUndefined();
  const replaced = f.native("replaced");
  renameSync(f.cwd, join(f.home, "parked"));
  mkdirSync(f.cwd);
  await expect(f.creation.native(replaced)).rejects.toThrow("proof mismatch");
});

test("direct and planned room creation and observation share the registration hook, never takeover", async () => {
  const f = fixture();
  const registrations: Promise<unknown>[] = [];
  const titles = new SessionTitles(
    async (cmd) => f.directory.generatedTitle(cmd),
    f.sessions,
    async () =>
      ({
        async createMessage(input: any) {
          expect(input.messages[0].content).toBe("User: 问题\n\nAssistant: 最终回答\n\nTitle:");
          return {
            text: "房间标题",
            usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 },
          };
        },
      }) as never,
    () => {},
  );
  const linked = { externalSessionId: "linked", cwd: f.other, kind: "claude-code" as const };
  const manager = new RoomManager({
    rootDir: join(f.home, "rooms"),
    onRoomCreated(room) {
      registrations.push(f.creation.room(room));
    },
    onTurnAccepted: (...args) => titles.roomAccepted(...args),
    resolveLinkedSession: () => linked,
    createAgent: () => ({
      start() {},
      stop() {},
      send: () => false,
      isRunning: () => true,
      async submitTurn(_input, ctx) {
        ctx.handoff();
        const output = observeRoomTurn(ctx);
        output.observe({ type: "text_delta", text: "child", agentId: "child" } as never);
        output.observe({ type: "text_delta", text: "最终回答" });
        output.observe({ type: "turn_complete", reason: "completed" });
        output.finish();
        return "accepted";
      },
    }),
  });
  cleanups.push(() => manager.closeAll());
  const direct = manager.createRoom({ cwd: f.cwd, kind: "codex" });
  const plan = manager.planSessionOpen({
    sessionId: "planned",
    cwd: f.cwd,
    kind: "codex",
    view: true,
  });
  await manager.applySessionOpen(plan);
  const observed = manager.openLinkedSession(linked.externalSessionId, f.other, linked.kind);
  await Promise.all(registrations);
  expect(registrations).toHaveLength(3);
  for (const id of [direct.id, plan.roomId]) {
    expect(f.record("room-" + id)).toMatchObject({
      source: { origin: "cli-room", runtime: "codex" },
      projectId: "project",
    });
  }
  const linkedId = "room-" + observed.roomId;
  expect(f.record(linkedId, unassignedSessionProject)).toMatchObject({
    source: { origin: "cli-room", runtime: "claude-code" },
    projectId: unassignedSessionProject,
  });
  expect(f.sessions.readSessionState(linkedId)?.cwd).toBe(f.noRepo);
  expect(manager.getRoom(observed.roomId)?.cwd).toBe(f.other);
  expect(
    f.directory.inputReservation(
      {
        hostId: f.hostId,
        projectId: unassignedSessionProject,
        sessionId: linkedId,
        inputId: "input",
        operationId: "op",
      },
      [unassignedSessionProject],
      "desktop",
      "digest",
    ),
  ).toBeNull();
  await manager.takeOverLinkedSession(
    observed.roomId,
    linked.externalSessionId,
    f.other,
    linked.kind,
  );
  expect(registrations).toHaveLength(3);
  expect(f.sessions.readSessionState(linkedId)?.title).toBeUndefined();
  expect(await manager.sendTurn(direct.id, "问题")).toBe(true);
  await new Promise((resolve) => setImmediate(resolve));
  const id = "room-" + direct.id;
  expect(f.sessions.readSessionState(id)).toMatchObject({
    title: "房间标题",
    turnCount: 1,
    tokenUsage: { totalTokens: 6 },
  });
  expect(readPublishedOutputStream(f.root, id, {}, () => {}).status).toBe("absent");
  expect(f.record(id)?.directoryVersion).toBe(3);
  expect(await manager.sendTurn(direct.id, "second")).toBe(true);
  expect(f.sessions.readSessionState(id)?.turnCount).toBe(2);
});

for (const race of ["failure", "cancel", "rename", "manual", "second", "revoked", "hidden"]) {
  test("first title does not overwrite or retry after " + race, async () => {
    const f = fixture();
    const id = "title";
    const key = f.native(id);
    await f.creation.native(key);
    const ledger = new UsageLedger({ sessionsRoot: f.root });
    f.sessions.updateSessionState(id, {
      runId: "first",
      status: "completed",
      turnCount: 1,
      costState: ledger.sessionReference(id, f.root),
    });
    const controller = new AbortController();
    let current = true;
    let calls = 0;
    const titles = new SessionTitles(
      async (input) => f.directory.generatedTitle(input),
      f.sessions,
      async () =>
        ({
          async createMessage() {
            calls++;
            if (race === "failure") throw Error("model unavailable");
            if (race === "cancel") controller.abort();
            if (race === "rename") f.sessions.updateSessionState(id, { title: "manual" });
            if (race === "manual")
              f.directory.updateMeta(
                { hostId: f.hostId, sessionId: id, operationId: "rename" },
                { customTitle: "manual" },
                { principal: "desktop", rootIds: ["root"] },
              );
            if (race === "second") f.sessions.updateSessionState(id, { runId: "second" });
            if (race === "revoked") current = false;
            return {
              text: "late title",
              usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
            };
          },
        }) as never,
      () => {},
    );
    const finish = () =>
      titles.generate({
        sessionId: id,
        runId: "first",
        displayText: race === "hidden" ? "" : "question",
        answer: "reply",
        signal: controller.signal,
        assertCurrent() {
          if (!current) throw Error("revoked");
        },
      });
    expect(await finish()).not.toBe("saved");
    expect(await finish()).not.toBe("saved");
    expect(calls).toBe(race === "hidden" ? 0 : 1);
    const state = f.sessions.readSessionState(id)!;
    expect(state.title).toBe(race === "rename" ? "manual" : undefined);
    if (race === "manual") expect(f.record(id)?.meta.customTitle).toBe("manual");
    if (race === "second") expect(state.tokenUsage.totalTokens).toBe(3);
  });
}

test("Quick Chats register hidden: a blank one through its first run, a fork through Main", async () => {
  const f = fixture();
  const parent = f.native("parent");
  expect(await f.creation.native(parent)).toBe(true);
  const blank = "qchat-blank";
  const { state } = f.sessions.create(
    f.cwd,
    "model",
    "openai",
    blank,
    null,
    "desktop",
    "work",
    true,
    undefined,
    { capture: true, project: f.project, proof: { runtime: "native", origin: "desktop", id: "b" } },
  );
  expect(state.ephemeral).toBe(true);
  const input = { ...parent, sessionId: blank, proofId: "b", createdAt: state.startedAt };
  expect(await f.creation.native(input)).toBe(true);
  // A fork without a proof is never registered.
  f.sessions.fork("parent", { targetSessionId: "qchat-plain", ephemeral: true });
  await expect(f.creation.quickChatFork("qchat-plain")).rejects.toThrow(SessionCreationConflict);
  f.sessions.fork("parent", {
    targetSessionId: "qchat-fork",
    ephemeral: true,
    creationProofId: "f",
  });
  expect(await f.creation.quickChatFork("qchat-fork")).toBe("created");
  expect(await f.creation.quickChatFork("qchat-fork")).toBe("duplicate");
  for (const id of [blank, "qchat-fork"]) expect(f.directory.registeredProject(id)).toBe("project");
  expect(f.directory.registeredProject("qchat-plain")).toBeUndefined();
  expect(f.directory.registeredProject("parent")).toBe("project");
  // An ordinary Session cannot take the Quick Chat path.
  await expect(f.creation.quickChatFork("parent")).rejects.toThrow(SessionCreationConflict);
});

test.each([
  {
    settings: { model: "model", permission: "default", effort: "high" },
    effective: { model: "model", permission: "default" },
  },
  { settings: {}, effective: { model: "global-model", permission: "plan" } },
])(
  "context fork checks the v3 source before dispatch and pins its effective model and permission without Goal (%j)",
  async ({ settings, effective }) => {
    const f = fixture();
    await f.creation.native(f.native("source"));
    const { transcript, state } = f.sessions.resume("source");
    expect(
      f.sessions.saveActiveGoal(state, { objective: "source goal", goalId: "goal", revision: 1 }),
    ).toBe(true);
    transcript.appendMessage("user", "one", { clientMessageId: "id" });
    transcript.appendMessage("assistant", "answer");
    transcript.sync();
    const journal = new SessionOutputJournal(f.root, "source", { kind: "host", id: "owner" });
    journal.append({
      type: "session_user_message",
      runId: "turn",
      sessionId: "source",
      text: "one",
      clientMessageId: "id",
    });
    journal.append({ type: "turn_complete", runId: "turn", text: "answer", reason: "completed" });
    const read = readPublishedOutputStream(f.root, "source", {}, () => {});
    if (read.status !== "ok") throw Error(read.status);
    const snapshot = { incarnation: read.incarnation, watermark: read.next.sequence };
    const update = (permission: string) => f.directory.updateSettings(
      { hostId: f.hostId, sessionId: "source", operationId: "settings-" + permission },
      { ...settings, permission }, { principal: "desktop", rootIds: ["root"] },
    );
    if (settings.permission) expect(update(settings.permission)?.kind).toBe("committed");
    const session = {
      createdAt: state.startedAt,
      sessionId: "source",
      projectId: "project",
      source: { origin: "desktop" },
      runState: "idle",
      settings,
      effective,
    };
    let revoked = false;
    const guard = contextForks(
      {
        reads: new Map([
          [
            "session-v2/sessions/open",
            {
              run: (_, params) => {
                expect(params?.sessionId).toBe("source");
                expect(params?.hostId).toBe(f.hostId);
                return { session, ...snapshot };
              },
            },
          ],
        ]),
        checkDelivery() {
          if (revoked) throw Error("revoked");
        },
      },
      f.creation,
      async () => f.hostId,
    );
    let sent = 0;
    const method = ingressMethods(
      async ({ params }, _, before) => {
        before();
        sent++;
        const selection = params as typeof snapshot & { turnIds: string[] };
        const result = f.sessions.createSelectionFork("source", selection);
        return { sessionId: result.bundle.state.sessionId, mode: result.lineage.mode };
      },
      async () => "visible",
      undefined,
      guard,
    ).get("agent/forkSession")!;
    const ctx = {
      identity: {
        webContentsId: 1,
        frameToken: "frame",
        frameGeneration: 1,
        windowKind: "workbench" as const,
      },
      historical: false,
      assertCurrent() {},
      sessionProtocol: 3 as const,
    };
    const input = { mode: "selection", sourceSessionId: "source", turnIds: ["turn"], ...snapshot };
    for (const wrong of [
      { incarnation: "another" },
      { watermark: 0 },
      { ranges: [] },
      { targetSessionId: "claimed" },
    ])
      await expect(method.run(ctx, { ...input, ...wrong })).rejects.toThrow();
    await expect(method.run({ ...ctx, sessionProtocol: undefined }, input)).rejects.toThrow();
    revoked = true;
    await expect(method.run(ctx, input)).rejects.toThrow();
    expect(sent).toBe(0);
    revoked = false;
    const { sessionId } = (await method.run(ctx, input)) as { sessionId: string };
    expect(f.record(sessionId)?.source).toMatchObject({ origin: "desktop", runtime: "native" });
    expect(f.record(sessionId)?.projectId).toBe("project");
    expect(f.record(sessionId)?.settings).toEqual({ ...settings, ...effective });
    expect(f.sessions.readActiveGoal("source")?.objective).toBe("source goal");
    expect(f.sessions.readActiveGoal(sessionId)).toBeUndefined();
    expect(update("plan")?.kind).toBe("committed");
    await expect(method.run(ctx, input)).rejects.toThrow();
    expect(f.directory.registeredProject(f.writes.at(-1)!.sessionId)).toBeUndefined();
    await expect(
      f.creation.contextFork(sessionId, { ...session, sessionId: "foreign" }, "selection"),
    ).rejects.toThrow();
  },
);
