import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionManager } from "@cjhyy/code-shell-core";
import { resolvePetDelegatedPermissionMode } from "@cjhyy/code-shell-pet/browser";
import { createPetModule, PET_MANAGER_TOOL_CATALOG } from "@cjhyy/code-shell-pet/capability";
import {
  PetDispatchService,
  PetLongTaskCoordinator,
  PetLongTaskStore,
  PetWorkDelegationHost,
} from "@cjhyy/code-shell-pet/host";
import { injectMobileRunAndAwaitAcceptance } from "@cjhyy/code-shell-server/mobile-remote";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { createAutomationResumeTurn } from "../automation-resume-turn.js";
import { mimiWorkSubmission } from "../pet/mimi-work-submission.js";
import { admitRunThroughHost, admittedRunFields } from "../run-admission-client.js";
import { mimiAttachmentStore, mimiRunAdmission } from "../shell/mimi-external-adapters.js";
import { sessionRunAdmissions } from "./session-run-admission.js";

const SESSION = "s-existing";
const EXTERNAL_MODEL = "codex/gpt-test";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Settings = { permission?: string; model?: string; effort?: string };
/** What reached an engine: the `agent/run` of a native worker, or the start of an external one. */
type Sent = { sessionId?: unknown; permissionMode?: unknown; planMode?: unknown; goal?: string };

/** One existing Session behind the Host's real admission. `userDefault` is the owner's default mode. */
function host(settings: Settings, userDefault: string) {
  let revision = 1;
  const admissions = sessionRunAdmissions({
    hostId: async () => "host",
    registeredProject: async (id) => (id === SESSION ? "project" : null),
    record: async () => ({
      projectId: "project",
      createdAt: 1,
      directoryVersion: revision,
      revision: String(revision),
      settings,
      meta: {},
      source: { origin: "unknown" },
    }),
    authority: async () => ({
      mainRoot: "/repo",
      projectId: "project",
      rootId: "root",
      assertCurrent() {},
    }),
    exists: (id) => id === SESSION,
    trusted: () => false,
    noRepo: () => false,
    userHome: () => "/home",
    readFile: () => JSON.stringify({ permissionMode: userDefault }),
  });
  const call = async (method: string, input: any) =>
    method === "session/admitRun"
      ? (await admissions.admit(input)).admission
      : admissions.assertCurrent(input.request, input.admission);
  return {
    sent: [] as Sent[],
    userDefault,
    settings: () => settings,
    admitRun: admitRunThroughHost(call as CallShellBusiness),
    permissions: (ids: string[]) =>
      admissions.permissions(ids, {
        request: async () =>
          ({
            kind: "rows",
            rows: [
              {
                candidate: { sessionId: SESSION, projectId: "project", mainRoot: "/repo" },
                settings,
              },
            ],
          }) as never,
      }),
    choose(next: Settings) {
      settings = { ...settings, ...next };
      revision += 1;
    },
  };
}
type Host = ReturnType<typeof host>;

/** Mimi's launcher with both kinds of engine behind it; each accepts whatever it is sent. */
function launcher({ sent, settings, userDefault, admitRun }: Host) {
  const external = mimiWorkSubmission({
    admitRun,
    sessions: {
      readSessionState: () => ({
        sessionId: SESSION,
        startedAt: 1,
        cwd: "/repo",
        provider: "codex",
        model: EXTERNAL_MODEL,
      }),
    } as unknown as SessionManager,
    initialContext: async () => undefined,
    mirror: { hasSession: () => true, isSessionRunning: () => false },
    resolveStartWorkspace: async () => ({
      cwd: "/repo",
      mainRoot: "/repo",
      assertStartAuthority() {},
    }),
    ownerWindow: () => undefined,
    control: () => ({
      epoch: 1,
      lookupSubmission: async () => undefined,
      stop: async () => undefined,
      interrupt: async () => {
        throw Error("unexpected interrupt");
      },
      prepareSubmission: async (request) => {
        await request.authorize?.();
        sent.push(request);
        return { started: { kind: request.kind, tools: [] } };
      },
      send: async (sessionId, input, _owner, _goal, hooks) => {
        if (typeof input === "string") throw Error("missing operation");
        await hooks!.beforeInput();
        hooks!.accepted({
          operationId: input.clientMessageId!,
          sessionId,
          turnId: `turn-${sent.length}`,
        });
        return { ok: true, reason: "completed", streamed: true };
      },
    }),
  });
  const listeners = new Set<(line: string) => void>();
  return new PetWorkDelegationHost({
    admitRun: mimiRunAdmission(admitRun),
    injectRun: injectMobileRunAndAwaitAcceptance,
    attachments: mimiAttachmentStore,
    noWorkspaceCwd: "/no-repo",
    permissionMode: async () =>
      resolvePetDelegatedPermissionMode({ user: { permissionMode: userDefault } }),
    external: { modelKey: async () => settings().model ?? null, run: external.run },
    bridge: {
      subscribeOutbound(listener) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      injectWorkerMessage(line) {
        const { id, params } = JSON.parse(line);
        sent.push(params);
        for (const listener of listeners)
          listener(JSON.stringify({ method: "agent/runAccepted", params: { requestId: id } }));
      },
      hasKnownSession: () => true,
      reserveHostSession() {},
      forgetSession() {},
      broadcastPetDelegationSession() {},
    },
  });
}

const snapshot = () => ({
  version: 1,
  generation: 1,
  workerState: "active" as const,
  sessions: [],
  pending: [],
  observedAt: 1,
  workMemorySegments: [],
});

/** Mimi's task list, which retries and resumes what the launcher started. */
function tasks(h: Host) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "session-ceiling-")));
  roots.push(root);
  const store = new PetLongTaskStore(join(root, "tasks.json"));
  const list = new PetLongTaskCoordinator({
    store,
    launcher: launcher(h),
    projection: { getSnapshot: snapshot, subscribe: () => () => {} },
    worker: {
      hasLiveWorker: () => false,
      requestWorker: async (method, params) => {
        // A cold native worker reads the saved Goal before asking the Host to resume it.
        const goal = h.sent.findLast((run) => run.sessionId === params.sessionId && run.goal)?.goal;
        if (method === "agent/goalGet" && goal)
          return { ok: true, result: { goal, goalId: "original", revision: 1, paused: false } };
        return { ok: false, message: "no worker" };
      },
    },
  });
  return { store, list };
}

const work = { clientMessageId: "work", task: "fix the build", workspacePath: "/repo" };
const engines = [
  ["native", "api"],
  ["external", EXTERNAL_MODEL],
] as const;
/** External engines keep plan mode apart from the permission. */
const runs = (engine: string, mode: string) => ({
  sessionId: SESSION,
  permissionMode: mode === "plan" && engine === "external" ? "default" : mode,
  planMode: mode === "plan",
});

describe.each(engines)("Mimi's work in an existing %s Session", (engine, model) => {
  test.each([
    ["plan", "default", "plan"],
    ["plan", "acceptEdits", "plan"],
    ["plan", "bypassPermissions", "plan"],
    ["default", "default", "default"],
    ["default", "acceptEdits", "default"],
    ["default", "bypassPermissions", "default"],
    ["acceptEdits", "default", "default"],
    ["acceptEdits", "acceptEdits", "acceptEdits"],
    ["acceptEdits", "bypassPermissions", "acceptEdits"],
    ["bypassPermissions", "default", "default"],
    ["bypassPermissions", "acceptEdits", "acceptEdits"],
    ["bypassPermissions", "bypassPermissions", "bypassPermissions"],
  ])("set to %s runs with %s work as %s", async (own, delegated, expected) => {
    const h = host({ permission: own, model }, delegated);
    await launcher(h).start({ ...work, targetSessionId: SESSION });
    expect(h.sent).toMatchObject([runs(engine, expected)]);
  });

  test("a retry and a resume follow the Session's setting of that moment", async () => {
    const h = host({ permission: "acceptEdits", model }, "bypassPermissions");
    const { store, list } = tasks(h);
    const { taskId } = await list.startDelegation({ ...work, targetSessionId: SESSION });
    h.choose({ permission: "default" });
    await store.transition(taskId, { kind: "failed", at: Date.now(), error: "model_error" });
    expect(await list.control({ taskId, action: "retry" })).toMatchObject({ ok: true });
    h.choose({ permission: "plan" });
    await store.transition(taskId, { kind: "interrupted", at: Date.now(), reason: "limit" });
    expect(await list.control({ taskId, action: "resume" })).toMatchObject({ ok: true });
    expect(h.sent).toMatchObject([
      runs(engine, "acceptEdits"),
      runs(engine, "default"),
      runs(engine, "plan"),
    ]);
  });
});

test("Mimi does not resume a Goal in a Session that is now in plan mode", async () => {
  const h = host({ permission: "acceptEdits", model: "api" }, "acceptEdits");
  const { store, list } = tasks(h);
  const { taskId } = await list.startDelegation({
    ...work,
    goalObjective: work.task,
    targetSessionId: SESSION,
  });
  await store.transition(taskId, { kind: "interrupted", at: Date.now(), reason: "limit" });
  h.choose({ permission: "plan" });
  expect(await list.control({ taskId, action: "resume" })).toMatchObject({
    ok: false,
    message: "计划模式下不能继续目标，请先切换权限模式。",
  });
  expect(h.sent).toHaveLength(1);
});

test("Mimi reads that a Session only plans, in her list and in the answer to her request", async () => {
  const h = host({ permission: "plan", model: "api" }, "acceptEdits");
  const profile = createPetModule().engine!.behaviorProfiles!.find(({ id }) => id === "pet")!;
  const tool = PET_MANAGER_TOOL_CATALOG.find(
    ({ definition }) => definition.name === "DelegateWork",
  )!;
  const read: unknown[] = [];
  const mimi = new PetDispatchService({
    metadata: { ensure: async () => ({ petSessionId: "mimi" }) },
    aggregator: {
      getSnapshot: snapshot,
      resolveNavigation: async () => ({ status: "not-found" }),
    },
    hostCwd: "/no-repo",
    listWorkspaces: async () => [{ path: "/repo", name: "Repo" }],
    listReusableSessions: async () => [
      { sessionId: SESSION, workspacePath: "/repo", title: "Build", updatedAt: 1 },
    ],
    sessionPermissions: h.permissions,
    startWorkSession: (request) => launcher(h).start(request),
    worker: {
      requestWorker: async (_method, params) => {
        const profileParams = params.profileParams as {
          reusableSessions: { id: string; workspaceId: string; name: string }[];
        };
        const session = profileParams.reusableSessions[0]!;
        const pet: Record<string, unknown> = {};
        const answer = await tool.execute(
          {
            workspace_id: session.workspaceId,
            session_id: session.id,
            objective: work.task,
            session_continuation: { prior_thread: session.name, reason: "The same build." },
          },
          {
            sessionId: "mimi",
            runScopedServices: profile.createRunServices!({
              profileParams,
              reportResult: (key, value) => void (pet[key] = value),
            }),
          } as never,
        );
        read.push(session, JSON.parse(String(answer)).session);
        return { ok: true, result: { text: "Handed over.", extensions: { pet } } };
      },
    },
  });
  expect(
    await mimi.dispatch({ type: "chat", message: work.task, clientMessageId: "chat" }),
  ).toMatchObject({ ok: true, delegation: { sessionId: SESSION, reusedSession: true } });
  expect(read).toMatchObject([
    { name: "Build", permission: "plan" },
    {
      mode: "reuse",
      permission: "plan",
      permissionNote: expect.stringContaining("only proposes a plan"),
    },
  ]);
  expect(h.sent).toMatchObject([runs("native", "plan")]);
});

test("a Session Mimi creates keeps the mode her owner chose for such work", async () => {
  for (const mode of ["default", "acceptEdits", "bypassPermissions"]) {
    const h = host({}, mode);
    await launcher(h).start(work);
    expect(h.sent).toMatchObject([{ permissionMode: mode, planMode: false }]);
  }
});

test.each([
  ["plan", "acceptEdits", "plan"],
  ["default", "bypassPermissions", "default"],
  ["acceptEdits", "default", "acceptEdits"],
  ["bypassPermissions", "default", "bypassPermissions"],
  ["nothing", "acceptEdits", "acceptEdits"],
])(
  "a scheduled turn in a Session set to %s runs, with a default of %s, as %s",
  async (own, byDefault, expected) => {
    const h = host({ ...(own !== "nothing" && { permission: own }), model: "chosen", effort: "high" }, byDefault);
    const resume = createAutomationResumeTurn({
      host: {
        // As the queue dispatches it: with the Session's own permission.
        async run(input) {
          h.sent.push({
            sessionId: input.sessionId,
            task: input.text,
            requireExisting: true,
            ...(await admittedRunFields(
              h.admitRun,
              { sessionId: input.sessionId, version: 3, requested: {} },
              input.modelPin,
            )),
          });
          return { status: "ended", reason: "completed" };
        },
        withdraw: async () => false,
        archived: async () => false,
      },
      bridge: () => ({ requestWorker: async () => ({ ok: true, result: {} }) }),
      notifyMissingTarget: async () => {},
    });
    await resume(SESSION, "look at the build again");
    expect(h.sent).toMatchObject([
      { ...runs("native", expected), model: "chosen", effort: "high" },
    ]);
  },
);
