import { afterEach, expect, test } from "bun:test";
import { stageImageBytes } from "@cjhyy/code-shell-server/storage";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SessionManager } from "@cjhyy/code-shell-core";
import { createPetModule } from "@cjhyy/code-shell-pet/capability";
import type { ExternalRuntimeControlStartRequest } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  PetExecutionDirectory,
  type MimiDirectorySource,
  PetWorkDelegationHost,
  petDelegationTaskId,
  petDelegationClientMessageId,
  PetLongTaskStore,
  PetLongTaskCoordinator,
  PetHostActionReceiptStore,
  workspaceIdForPath,
  PetDispatchService,
} from "@cjhyy/code-shell-pet/host";
import { mimiWorkSubmission } from "./mimi-work-submission.js";
import { injectMobileRunAndAwaitAcceptance } from "@cjhyy/code-shell-server/mobile-remote";
import { mimiAttachmentStore, mimiProfileRules } from "../shell/mimi-external-adapters.js";
import { petProfileParams } from "../../../../pet/src/host/__fixtures__/pet-run-world.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const snapshot = {
  workerState: "active" as const,
  generation: 1,
  version: 1,
  observedAt: 1,
  sessions: [],
  pending: [],
  workMemorySegments: [],
};
const profile = { kind: "profile" as const, name: "editor" };
const runtime = (id: string) => ({ kind: "runtime" as const, id });
const request = {
  workspacePath: "/work",
  clientMessageId: "mimi-one",
  task: "fix the build",
  executionTarget: profile,
};

function fixture(cwd = "/work") {
  const root = mkdtempSync(join(tmpdir(), "mimi-targets-"));
  roots.push(root);
  const filename = join(root, "tasks.json");
  const projects = [{ name: "work", path: cwd }];
  type Catalog = Awaited<ReturnType<MimiDirectorySource["catalog"]>>;
  const model = { label: "test", maxContextTokens: 1000, supportsVision: true };
  const saved = {
    name: "editor",
    runtime: { id: "claude-code", model: "sonnet" },
    permissionCeiling: "default" as const,
    mainInstruction: "PRIVATE",
  };
  const catalog: Catalog = {
    mode: "default",
    fallback: "api",
    native: ["api"],
    profiles: [saved, { name: "engine" }, { name: "missing", runtime: { id: "gone" } }],
    external: [
      { ...model, kind: "codex", provider: "codex", key: "codex/fast" },
      { ...model, kind: "claude-code", provider: "claude-code", key: "claude-code/sonnet" },
    ],
  };
  const env: {
    state: ReturnType<MimiDirectorySource["state"]>;
    beforeInput?: () => void;
    lost?: boolean;
    refuse?: boolean;
    noGoal?: boolean;
    badReceipt?: "wrong" | "missing";
    revoked?: boolean;
  } = { state: undefined };
  const workspace = async () => ({
    mainRoot: cwd,
    cwd,
    assertStartAuthority() {
      if (env.revoked) throw Error("revoked");
    },
  });
  const directory = new PetExecutionDirectory({
    profileRules: mimiProfileRules,
    projects: async () => projects,
    noWorkspaceCwd: "/none",
    state: () => env.state,
    workspace,
    catalog: async () => catalog,
    native: () => ({
      provider: "test",
      model: "text",
      fingerprint: "a".repeat(64),
      supportsVision: true,
    }),
  });
  const starts: ExternalRuntimeControlStartRequest[] = [];
  const sends: unknown[] = [];
  const injected: unknown[] = [];
  const forgotten: string[] = [];
  const submission = mimiWorkSubmission({
    sessions: { readSessionState: () => env.state } as unknown as SessionManager,
    initialContext: async () => undefined,
    mirror: { hasSession: () => !!env.state, isSessionRunning: () => false },
    resolveStartWorkspace: workspace,
    ownerWindow: () => undefined,
    control: () => ({
      epoch: 1,
      lookupSubmission: async () => undefined,
      stop: async () => undefined,
      interrupt: async () => {
        throw Error("Unexpected automation interrupt during Mimi submission");
      },
      prepareSubmission: async (req) => {
        await req.authorize?.();
        if (env.refuse) throw Error("Worker unavailable before Session creation");
        starts.push(req);
        env.state ??= {
          sessionId: req.sessionId,
          kind: "work",
          origin: "desktop",
          startedAt: 1,
          cwd: req.mainRoot!,
          provider: req.kind,
          model: req.modelKey!,
          profileChoice: req.profileChoice,
        };
        return { started: { kind: req.kind, tools: [] } };
      },
      send: async (sessionId, input, owner, goal, hooks) => {
        env.beforeInput?.();
        await hooks!.beforeInput();
        if (typeof input === "string") throw Error("missing operation");
        sends.push({ sessionId, input, owner, goal });
        if (env.lost) throw Error("lost reply");
        if (env.badReceipt === "missing") hooks!.accepted();
        else
          hooks!.accepted({
            operationId: env.badReceipt === "wrong" ? "other" : input.clientMessageId!,
            sessionId,
            turnId: "run-" + sends.length,
          });
        return { ok: true, reason: "completed", streamed: true };
      },
    }),
  });
  const listeners = new Set<(line: string) => void>();
  const launcher = new PetWorkDelegationHost({
    injectRun: injectMobileRunAndAwaitAcceptance,
    attachments: mimiAttachmentStore,
    directory,
    noWorkspaceCwd: "/none",
    external: {
      modelKey: async () => {
        throw Error("unexpected fallback");
      },
      run: submission.run,
    },
    bridge: {
      subscribeOutbound(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      injectWorkerMessage(line, meta) {
        const { id, params } = JSON.parse(line);
        if (env.refuse) {
          queueMicrotask(() => {
            for (const listener of listeners)
              listener(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id,
                  error: { code: -1, message: "Worker refused" },
                }),
              );
          });
          return;
        }
        injected.push({ params, meta });
        queueMicrotask(() => {
          for (const listener of listeners)
            listener(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "agent/runAccepted",
                params: { requestId: id },
              }),
            );
        });
      },
      hasKnownSession: () => !!env.state,
      reserveHostSession() {},
      forgetSession: (id) => {
        forgotten.push(id);
      },
      broadcastPetDelegationSession() {},
    },
  });
  function open() {
    const store = new PetLongTaskStore(filename);
    const coordinator = new PetLongTaskCoordinator({
      store,
      launcher,
      projection: { getSnapshot: () => snapshot, subscribe: () => () => {} },
      worker: {
        hasLiveWorker: () => false,
        requestWorker: async () => ({
          ok: true,
          result: env.noGoal
            ? { goal: null, paused: false }
            : { goal: "verify build", goalId: "goal", revision: 4, paused: false },
        }),
      },
    });
    return { store, coordinator };
  }
  return {
    projects,
    catalog,
    env,
    directory,
    starts,
    sends,
    injected,
    forgotten,
    launcher,
    root,
    open,
    ...open(),
  };
}

test("available identities come from the current directory without profile bodies or launch settings", async () => {
  const h = fixture();
  const options = async () =>
    (await h.directory.options()).find((w) => w.workspacePath === "/work")!.targets;
  expect(await options()).toEqual([
    runtime("native"),
    runtime("codex"),
    runtime("claude-code"),
    profile,
    { kind: "profile", name: "engine" },
    { kind: "profile", name: "missing", unavailable: "model" },
  ]);
  h.catalog.external = [
    ...h.catalog.external,
    {
      kind: "acp",
      runtimeId: "third",
      provider: "third",
      key: "external-runtime/acp/third/",
      label: "PRIVATE",
      supportsVision: false,
      maxContextTokens: 4096,
    },
  ];
  expect(await options()).toContainEqual({ ...runtime("third"), unavailable: "unsupported" });
  await expect(h.launcher.start({ ...request, executionTarget: runtime("third") })).rejects.toThrow(
    "不支持",
  );
  expect(h.starts).toHaveLength(0);
  expect(h.injected).toHaveLength(0);
});

test("native named work pins the actual configured model and preserves Mimi ownership", async () => {
  const h = fixture();
  await h.coordinator.startDelegation({
    ...request,
    executionTarget: { kind: "profile", name: "engine" },
  });
  expect(h.injected).toMatchObject([
    {
      params: {
        profileChoice: { kind: "profile", name: "engine" },
        configuredModel: { id: "api", expectedFingerprint: "a".repeat(64) },
        permissionMode: "default",
        clientMessageId: petDelegationClientMessageId(request.clientMessageId),
      },
      meta: { origin: "host", producer: "pet-work-delegation" },
    },
  ]);
  expect(h.starts).toHaveLength(0);
});

test("profile input, Goal and canonical receipt survive cold reads and an explicit retry", async () => {
  const h = fixture();
  const input = { ...request, goalObjective: "verify build" };
  const [first, duplicate] = await Promise.all([
    h.coordinator.startDelegation(input),
    h.coordinator.startDelegation(input),
  ]);
  expect(duplicate).toEqual(first);
  const { taskId, sessionId } = first;
  const operationId = petDelegationClientMessageId(input.clientMessageId);
  expect(first.receipt).toEqual({ sessionId, operationId, turnId: "run-1" });
  expect(h.starts).toMatchObject([
    {
      model: "sonnet",
      modelKey: "claude-code/sonnet",
      profileChoice: profile,
      permissionMode: "default",
    },
  ]);
  expect(h.sends).toMatchObject([
    { input: { clientMessageId: operationId, goal: "verify build" }, owner: undefined },
  ]);
  const cold = h.open();
  await cold.store.load();
  expect(cold.store.get(taskId)).toMatchObject({
    executionTarget: profile,
    executionBinding: {
      runtimeId: "claude-code",
      modelKey: "claude-code/sonnet",
      choice: "profile:editor",
    },
    runId: "run-1",
    status: "running",
  });
  expect((await cold.coordinator.startDelegation(input)).receipt).toEqual(first.receipt);
  await expect(
    cold.coordinator.startDelegation({ ...input, executionTarget: runtime("codex") }),
  ).rejects.toThrow();
  expect(h.sends).toHaveLength(1);
  await cold.store.transition(taskId, { kind: "failed", error: "test", at: Date.now() });
  h.catalog.profiles = [{ name: "editor", runtime: { id: "codex", model: "fast" } }];
  const again = await cold.coordinator.control({ action: "retry", taskId });
  expect(again).toMatchObject({ ok: true, task: { sessionId, attempt: 2, runId: "run-2" } });
  expect(h.sends[1]).toMatchObject({ sessionId, goal: { goalId: "goal", revision: 4 } });
  expect(h.starts[1]).toMatchObject({ modelKey: "claude-code/sonnet" });
  expect(h.starts[1]!.profileChoice).toBeUndefined();
  const restarted = h.open();
  await restarted.store.load();
  expect((await restarted.coordinator.startDelegation(input)).receipt).toEqual(first.receipt);
  expect(h.sends).toHaveLength(2);
});

test.each([
  "missing",
  "replaced",
  "generation",
  "archive",
  "cwd",
  "model",
  "binding",
  "profile",
  "permission",
  "project",
  "approval",
] as const)("reuse refuses changed %s without creating or rebinding", async (change) => {
  const h = fixture();
  const { taskId } = await h.coordinator.startDelegation(request);
  await h.store.transition(taskId, { kind: "interrupted", reason: "test", at: Date.now() });
  const state = h.env.state!;
  switch (change) {
    case "missing":
      h.env.state = undefined;
      break;
    case "replaced":
      state.sessionId = "other";
      break;
    case "generation":
      state.startedAt = 4;
      break;
    case "archive":
      state.archivedAt = 3;
      break;
    case "cwd":
      state.cwd = "/other";
      break;
    case "model":
      state.model = "claude-code/missing";
      break;
    case "binding":
      state.profileChoice = { kind: "none" };
      break;
    case "profile":
      h.catalog.profiles = [];
      break;
    case "permission":
      h.catalog.profiles = [{ name: "editor", permissionCeiling: "plan" }];
      break;
    case "project":
      h.projects.length = 0;
      break;
    case "approval":
      h.catalog.external = [];
      break;
  }
  expect(await h.coordinator.control({ taskId, action: "resume" })).toMatchObject({ ok: false });
  expect(h.starts).toHaveLength(1);
  expect(h.sends).toHaveLength(1);
  expect(h.injected).toHaveLength(0);
});

for (const target of [profile, runtime("native")]) {
  test(
    "a refused first Goal can create its original Session on retry (" + target.kind + ")",
    async () => {
      const h = fixture();
      h.env.noGoal = true;
      h.env.refuse = true;
      const input = { ...request, executionTarget: target, goalObjective: "verify build" };
      await expect(h.coordinator.startDelegation(input)).rejects.toThrow("拒绝");
      const failed = h.store.findByOriginClientMessageId(input.clientMessageId)!;
      expect(failed.status).toBe("failed");
      expect(failed.executionBinding).toBeDefined();
      expect(h.env.state).toBeUndefined();
      h.env.refuse = false;
      const cold = h.open();
      await cold.store.load();
      const result = await cold.coordinator.control({ taskId: failed.id, action: "retry" });
      expect(result.ok && result.task.status).toBe("running");
      const goal = { goal: input.goalObjective, mobileGoalBase: null };
      if (target.kind === "profile") {
        expect(h.sends).toHaveLength(1);
        expect(h.sends[0]).toMatchObject({ sessionId: failed.sessionId, input: goal });
        expect(result.ok && result.task.executionBinding?.sessionStartedAt).toBe(1);
      } else {
        expect(h.injected).toHaveLength(1);
        expect(h.injected[0]).toMatchObject({ params: { ...goal, sessionId: failed.sessionId } });
        expect(h.injected[0]).not.toHaveProperty("params.requireExisting");
      }
    },
  );

  test(
    "a missing previously accepted Goal Session is not recreated on retry (" + target.kind + ")",
    async () => {
      const h = fixture();
      const launch = await h.coordinator.startDelegation({
        ...request,
        executionTarget: target,
        goalObjective: "verify build",
      });
      await h.store.transition(launch.taskId, { kind: "failed", at: Date.now(), error: "stopped" });
      h.env.state = undefined;
      h.env.noGoal = true;
      for (let attempt = 0; attempt < 2; attempt++)
        expect((await h.coordinator.control({ taskId: launch.taskId, action: "retry" })).ok).toBe(
          false,
        );
      expect(h.sends.length + h.injected.length).toBe(1);
    },
  );
}

test("last queue slot revocation refuses before input and releases the new reservation", async () => {
  const h = fixture();
  h.env.beforeInput = () => {
    h.catalog.external = [];
  };
  await expect(h.coordinator.startDelegation(request)).rejects.toThrow("拒绝");
  expect(h.forgotten).toHaveLength(1);
  expect(h.sends).toHaveLength(0);
  expect(h.store.getSnapshot().tasks[0]?.status).toBe("failed");
});

test("unconfirmed external acceptance is neither a rejection nor permission to resend", async () => {
  const h = fixture();
  h.env.lost = true;
  await expect(h.coordinator.startDelegation(request)).rejects.toThrow("awaiting");
  const cold = h.open();
  await cold.store.load();
  const taskId = petDelegationTaskId(request.clientMessageId);
  await expect(cold.coordinator.startDelegation(request)).rejects.toThrow("awaiting");
  await cold.store.transition(taskId, { kind: "interrupted", reason: "restart", at: Date.now() });
  expect(await cold.coordinator.control({ action: "resume", taskId })).toMatchObject({ ok: false });
  expect(h.sends).toHaveLength(1);
  expect(h.forgotten).toHaveLength(0);
});

// Select the same module definition the native Desktop worker consumes. No
// worker process or external manager is involved in this in-process round trip.
function desktopModule() {
  const flags = { CODESHELL_AGENT_STDIO: "1", CODE_SHELL_WORKSPACE_ACCESS: "host" };
  const before = Object.keys(flags).map((key) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, flags);
    return createPetModule();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test.each([true, false])(
  "Desktop DelegateWork through manager services and dispatch, immediate=%s",
  async (immediate) => {
    const h = fixture();
    const module = desktopModule();
    const behavior = module.engine!.behaviorProfiles!.find((p) => p.id === "pet")!;
    const tool = module
      .engine!.tools!.flatMap((t) => (t.kind === "preset-tags" ? [t.tool] : []))
      .find((t) => t.definition.name === "DelegateWork")!;
    expect(tool.definition.inputSchema).toMatchObject({
      properties: { profile: { type: "string" }, executor: { type: "string" } },
    });
    const replies: string[] = [];
    const service = new PetDispatchService({
      metadata: { ensure: async () => ({ petSessionId: "pet-one" }) },
      aggregator: {
        getSnapshot: () => snapshot,
        resolveNavigation: async () => ({ status: "not-found" }),
      },
      hostCwd: h.root,
      sessionsRootDir: h.root,
      listWorkspaces: async () => h.projects,
      listExecutionTargets: () => h.directory.options(),
      longTasks: { context: () => ({}), get: async (id) => h.store.get(id) },
      ...(immediate && {
        hostActionReceipts: new PetHostActionReceiptStore(join(h.root, "receipts.json")),
      }),
      startWorkSession: (input) => h.coordinator.startDelegation(input),
      worker: {
        requestWorker: async (method, params) => {
          if (method !== "agent/run") return { ok: false, message: "unexpected request" };
          const pet: Record<string, unknown> = {};
          const runScopedServices = behavior.createRunServices!({
            profileParams: petProfileParams(params),
            reportResult: (k, v) => {
              pet[k] = v;
            },
          });
          const call = async (target: Record<string, string>) =>
            String(
              await tool.execute(
                { workspace_id: workspaceIdForPath("/work"), objective: request.task, ...target },
                { sessionId: "pet-one", toolCallId: "call", runScopedServices } as never,
              ),
            );
          if (immediate) {
            replies.push(
              await call({ profile: "editor" }),
              await call({ profile: "editor" }),
              await call({ executor: "codex" }),
            );
          } else replies.push(await call({ executor: "codex" }));
          return { ok: true, result: { text: "started", extensions: { pet } } };
        },
      },
    });
    const observer = module.protocol!.createObserver!({
      getLiveSessionSnapshot: () => [],
      projectionGeneration: () => 1,
      getSessionKind: () => "pet",
      isTransportDisconnected: () => false,
      notify() {},
      registerQuery: () => () => {},
      requestHostAction: (id, _action, args) => service.requestImmediateDelegation(id, args),
    });
    try {
      const result = await service.dispatch({
        type: "chat",
        message: "delegate",
        clientMessageId: "instruction",
      });
      expect(replies[0]).toContain("accepted");
      expect(result).toMatchObject({ ok: true, delegation: { receipt: { turnId: "run-1" } } });
      expect(h.starts).toMatchObject([
        {
          kind: immediate ? "claude-code" : "codex",
          profileChoice: immediate ? profile : { kind: "none" },
        },
      ]);
      expect(h.sends).toHaveLength(1);
      if (immediate) {
        expect(JSON.parse(replies[0]!)).toMatchObject({
          work: {
            executionTarget: profile,
            runtimeId: "claude-code",
            runId: "run-1",
            status: "running",
          },
        });
        expect(replies[1]).toEqual(replies[0]);
        expect(replies[2]).toContain("Error");
      }
    } finally {
      observer.onServerClose?.();
    }
  },
);

test("lost resume receipt survives restart and fences concurrent retry", async () => {
  const h = fixture();
  const { taskId } = await h.coordinator.startDelegation(request);
  await h.store.transition(taskId, { kind: "interrupted", reason: "test", at: Date.now() });
  h.env.lost = true;
  const results = await Promise.all([
    h.coordinator.control({ taskId, action: "resume" }),
    h.coordinator.control({ taskId, action: "retry" }),
  ]);
  expect(results.every((r) => !r.ok)).toBe(true);
  const cold = h.open();
  await cold.store.load();
  expect(cold.store.get(taskId)).toMatchObject({ submissionPending: true, status: "interrupted" });
  expect(await cold.coordinator.control({ taskId, action: "retry" })).toMatchObject({ ok: false });
  expect(h.sends).toHaveLength(2);
});

test("native reuse refuses a different actual model behind the same connection", async () => {
  const h = fixture();
  h.env.state = {
    sessionId: "previous",
    kind: "work",
    origin: "desktop",
    startedAt: 2,
    cwd: "/work",
    modelConnectionId: "api",
    model: "changed",
    provider: "test",
    profileChoice: { kind: "none" },
  };
  await expect(
    h.launcher.start({
      ...request,
      targetSessionId: "previous",
      executionTarget: runtime("native"),
    }),
  ).rejects.toThrow("实际模型");
  expect(h.injected).toHaveLength(0);
});

test("an unapproved profile preference, missing capabilities or changed launch mode cannot select a fallback", async () => {
  const h = fixture();
  h.catalog.profiles = [{ name: "editor", runtime: { id: "missing" } }];
  await expect(h.launcher.start(request)).rejects.toThrow("模型");
  h.catalog.profiles = [{ name: "editor", runtime: { id: "codex" } }];
  const binding = await h.launcher.resolveTarget(request);
  h.catalog.mode = "auto";
  await expect(h.launcher.start({ ...request, executionBinding: binding })).rejects.toThrow("权限");
  h.catalog.external = h.catalog.external.map((e) => ({ ...e, supportsGoal: false }));
  await expect(h.launcher.start({ ...request, goalObjective: "verify" })).rejects.toThrow("Goal");
  expect(h.starts).toHaveLength(0);
  expect(h.injected).toHaveLength(0);
});

test("explicit Codex submission keeps the original operation, stages the selected image and enforces vision", async () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "mimi-image-")));
  roots.push(work);
  const h = fixture(work);
  const cwd = realpathSync(h.root);
  const image = await stageImageBytes({
    cwd,
    sessionId: "manager",
    name: "test.png",
    mime: "image/png",
    bytes: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
    origin: "im-gateway",
  });
  const input = {
    ...request,
    workspacePath: work,
    executionTarget: runtime("codex"),
    task: "inspect " + image.path,
    inputAttachments: { cwd, sessionId: "manager", attachments: [image] },
  };
  const available = h.catalog.external;
  h.catalog.external = available.map((e) => ({ ...e, supportsVision: false }));
  await expect(h.launcher.start(input)).rejects.toThrow("图片");
  expect(h.sends).toHaveLength(0);
  h.catalog.external = available;
  const launch = await h.coordinator.startDelegation(input);
  expect(h.sends).toMatchObject([
    {
      sessionId: launch.sessionId,
      input: {
        clientMessageId: petDelegationClientMessageId(input.clientMessageId),
        attachments: [
          { kind: "image", mime: "image/png", path: expect.stringContaining(launch.sessionId) },
        ],
      },
    },
  ]);
});

test("legacy Codex placeholder remains inert through cold read, retry and resume", async () => {
  const h = fixture();
  const task = await h.store.create({
    id: "placeholder",
    originClientMessageId: "legacy",
    objective: request.task,
    workspacePath: "/work",
    sessionId: "old",
    at: 1,
    executionBackend: "codex",
  });
  await h.store.transition(task.id, { kind: "interrupted", at: 2, reason: "unknown" });
  const cold = h.open();
  await cold.store.load();
  expect(cold.store.get(task.id)?.executionBackend).toBe("codex");
  for (const action of ["resume", "retry"] as const)
    expect(await cold.coordinator.control({ taskId: task.id, action })).toMatchObject({
      ok: false,
      code: "invalid-state",
    });
  expect(h.sends).toHaveLength(0);
  expect(h.injected).toHaveLength(0);
});

test.each(["missing", "wrong"] as const)(
  "a %s external receipt cannot confirm a different operation",
  async (kind) => {
    const h = fixture();
    h.env.badReceipt = kind;
    await expect(h.coordinator.startDelegation(request)).rejects.toThrow("awaiting");
    expect(h.store.getSnapshot().tasks[0]?.runId).toBeUndefined();
    expect(h.sends).toHaveLength(1);
  },
);

test("an original active Goal cannot be silently replaced on retry", async () => {
  const h = fixture();
  const { taskId } = await h.coordinator.startDelegation({
    ...request,
    goalObjective: "a different goal",
  });
  await h.store.transition(taskId, { kind: "failed", at: Date.now(), error: "test" });
  expect(await h.coordinator.control({ taskId, action: "retry" })).toMatchObject({
    ok: false,
    message: expect.stringContaining("Goal"),
  });
  expect(h.sends).toHaveLength(1);
});
