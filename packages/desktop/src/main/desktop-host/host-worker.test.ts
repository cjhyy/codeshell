import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";
import { kernelDecisionLog } from "../../host/composition/approval-log.js";
import { HostApprovalState } from "./approval-state.js";
import { sessionRunAdmissions } from "./session-run-admission.js";
import { ErrorCodes, SessionManager } from "@cjhyy/code-shell-core";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import { SessionCommandQueue, SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { SessionCreation } from "./session-creation.js";
import { bindHostWorker } from "./host-worker.js";
import { sessionIdle } from "./session-directory.js";
import type { WorkbenchAdmission, WorkbenchRequest } from "./ingress-wire.js";
import { createWorkspaceContext } from "@cjhyy/code-shell-core/internal";
import type { WorkerPort } from "./worker-wire.js";

// A stand-in Core: accepts every decision except a stale one, dies on "crash",
// keeps the Session "busy", and writes any frame a request asks it to emit
// before answering.
const FIXTURE = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.params?.requestId === "crash") process.exit(3);
  if (message.params?.emit) process.stdout.write(JSON.stringify(message.params.emit) + "\\n");
  const reply =
    message.method === "agent/cancel" && message.params.sessionId === "qchat-host-idle"
      ? { error: { code: ${ErrorCodes.SessionClosed}, message: "No such session" } }
      : message.method === "agent/cancel" && message.params.sessionId === "qchat-host-failed"
      ? { error: { code: -32603, message: "Cannot cancel" } }
      : message.method === "agent/cancel"
      ? { result: { ok: true, stopped: message.params.expectedRunId === "current" } }
      : message.params?.requestId === "stale"
      ? { error: { code: -32602, message: "No pending approval" } }
      : message.params?.onlyIfIdle && message.params.sessionId === "busy"
      ? { error: { code: -32602, message: "Session is not idle" } }
      : { result: { ok: true, received: message.params } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }) + "\\n");
});
`;

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

type WorkerObservers = Parameters<typeof bindHostWorker>[2];

async function startWorker(
  observers: Omit<WorkerObservers, "dispatchApproval"> & Partial<Pick<WorkerObservers, "dispatchApproval">>,
  prepare?: (request: WorkbenchRequest, cwd: string) => WorkbenchAdmission,
) {
  const directory = mkdtempSync(join(tmpdir(), "host-worker-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const entryPath = join(directory, "core.mjs");
  writeFileSync(entryPath, FIXTURE);
  const listeners: ((event: { data: unknown; ports: [] }) => void)[] = [];
  const posted: { type?: string; line?: string }[] = [];
  const port = {
    postMessage: (message: { type: string; call: number; request: WorkbenchRequest }) => {
      posted.push(message);
      if (message.type === "renderer-prepare" && prepare)
        queueMicrotask(() => {
          for (const listener of listeners)
            listener({
              data: {
                type: "renderer-admitted",
                call: message.call,
                admission: prepare(message.request, directory),
              },
              ports: [],
            });
        });
    },
    on: (event: string, listener: never) => {
      if (event === "message") listeners.push(listener);
    },
    start() {},
    close() {},
  } as unknown as WorkerPort;
  const approvals = new HostApprovalState(() => true);
  const worker = bindHostWorker(port, { execPath: process.execPath, entryPath }, {
    ...approvals.workerObservers({ recordWindowDecision() {} }, () => {}),
    ...observers,
  });
  cleanup.push(() => worker.close());
  for (const listener of listeners)
    listener({
      data: { type: "start", generation: 1, cwd: directory, env: { PATH: process.env.PATH } },
      ports: [],
    });
  for (let i = 0; i < 200 && !posted.some((message) => message.type === "started"); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  return {
    ...worker,
    forwarded(method: string) {
      return posted.flatMap(({ type, line }) =>
        type === "line" && line && JSON.parse(line).method === method ? [JSON.parse(line).params] : []);
    },
    async prompt({ sessionId, requestId, connectionId, generation }: {
      sessionId: string; requestId: string; connectionId?: string; generation?: number;
    }) {
      const params = { sessionId, requestId, connectionId, generation, request: { toolName: "Bash" } };
      await worker.rendererCommand({
        identity, id: "workbench:prompt", method: "agent/query",
        params: { emit: { jsonrpc: "2.0", method: "agent/approvalRequest", params } },
      }, () => {});
    },
    write(line: string, extra: object = {}) {
      for (const listener of listeners)
        listener({
          data: { type: "write", generation: 1, line, userInput: true, ...extra },
          ports: [],
        });
    },
  };
}

test.each(["old", "current"])("a phone Stop for %s keeps its RPC reply and fences only a matched turn", async (expectedRunId) => {
  const commands = new SessionCommandQueue();
  const slot = await commands.lease("s", 10_000);
  const response = Promise.withResolvers<unknown>();
  const worker = await startWorker({
    inputs: { commands, takeMobileInput() {}, pendingMobileStop: () => undefined },
    approvalAccepted() {},
    observeWorkerLine: ({ message }) => response.resolve(message),
  });
  worker.write(JSON.stringify({
    jsonrpc: "2.0", id: "phone-stop", method: "agent/cancel", params: { sessionId: "s", expectedRunId },
  }));
  const decision = slot.pendingStop();
  expect(decision).toBeDefined();
  expect(await response.promise).toMatchObject({
    id: "phone-stop", result: { stopped: expectedRunId === "current" },
  });
  await decision;
  if (expectedRunId === "current") expect(() => slot.assertCurrent()).toThrow();
  else slot.assertCurrent();
  slot.release();
});

test("automatic Quick Chat refusal is private and cannot approve a regular Session", async () => {
  const accepted: unknown[] = [];
  const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
  const route = { sessionId: "qchat-host-phone", requestId: "r", connectionId: "phone", generation: 3 };
  await worker.prompt(route);
  await expect(worker.declineQuickChatApproval({ ...route, sessionId: "s1" })).rejects.toThrow();
  expect(await worker.declineQuickChatApproval(route)).toMatchObject({
    received: { ...route, decision: { approved: false, reason: expect.stringContaining("桌面") } },
  });
  expect(accepted).toEqual([]);
});

test("a Session is idle only when no automation, external runtime or worker of this Host runs it", async () => {
  const worker = await startWorker({ approvalAccepted() {} });
  const runs = { isRunning: (id: string) => id === "automated" };
  const runtimes = { view: (id: string) => ({ live: id === "external" }) };
  const idle = (id: string) => sessionIdle(id, { runs, runtimes, worker });
  expect(await idle("s")).toBe(true);
  for (const id of ["busy", "automated", "external"]) expect(await idle(id)).toBe(false);
  // A Host that has just started has no worker and no external runtimes to ask.
  expect(await sessionIdle("busy", { runs })).toBe(true);
  await worker.close();
  expect(await idle("busy")).toBe(true);
});

test("Quick Chat cleanup accepts an unloaded child but propagates cancellation failures", async () => {
  const worker = await startWorker({ approvalAccepted() {} });
  expect(await worker.cancelQuickChat("qchat-host-idle")).toEqual({ stopped: false });
  await expect(worker.cancelQuickChat("qchat-host-idle", "run")).rejects.toThrow("No such session");
  await expect(worker.cancelQuickChat("qchat-host-failed")).rejects.toThrow("Cannot cancel");
});

const identity = { webContentsId: 7 } as unknown as DesktopHostIdentity;
test("a Host quick chat uses the checked parent decision and stops only its current physical turn", async () => {
  const sessionId = "qchat-host-test";
  const calls: string[] = [];
  const worker = await startWorker({
    approvalAccepted() {},
    runAdmission: {
      async admit() { throw Error("child admission must not override its parent"); },
      async assertCurrent() { throw Error("unexpected recheck"); },
    },
  }, (request, cwd) => {
    calls.push(request.quickChat ? "private" : "ordinary");
    return {
      type: "dispatch", id: request.id, generation: 1,
      facts: { session: { id: sessionId, cached: { sessionId, cwd, status: "confirmed" } },
        trust: { cwd, result: true }, persisted: cwd },
    };
  });
  const request: WorkbenchRequest = {
    identity, id: "workbench:side", method: "agent/run",
    params: { sessionId, task: "hi", quickChatClaimId: "forged", permissionMode: "bypassPermissions" },
  };
  await expect(worker.rendererCommand(request, () => {})).rejects.toThrow();
  for (const id of ["qchat-closed", "QCHAT-host-test"])
    await expect(worker.rendererCommand(
      { ...request, params: { sessionId: id, task: "hi" } }, () => {},
    )).rejects.toThrow("Quick Chat requires a Session view");
  expect(calls).toEqual([]);
  let stale = false;
  const progress = {
    quickChat: {
      sessionId, admission: { permissionMode: "default" as const, model: "parent-model",
        modelExplicit: true, settingsRevision: "parent", planMode: false },
      async assertCurrent() { calls.push("recheck"); if (stale) throw Error("changed parent"); },
    },
    accepted() {},
    handedOff() {
      expect(worker.hasQuickChatRun(sessionId)).toBe(true);
      expect(worker.hasQuickChatRun("qchat-host-other")).toBe(false);
      calls.push("sent");
    },
  };
  const submit = () => worker.rendererCommand(
    { ...request, params: { sessionId, task: "hi", behaviorMode: "quickChatRestricted" } },
    () => {}, undefined, undefined, progress,
  );
  expect(await submit()).toMatchObject({ received: {
    sessionId, model: "parent-model", permissionMode: "default", behaviorMode: "quickChatRestricted",
  } });
  expect(worker.hasQuickChatRun(sessionId)).toBe(false);
  expect(calls.splice(0)).toEqual(["private", "recheck", "sent"]);
  stale = true;
  await expect(submit()).rejects.toThrow("changed parent");
  expect(calls).toEqual(["private", "recheck"]);
  expect(worker.hasQuickChatRun(sessionId)).toBe(false);
  await expect(worker.cancelQuickChat("s-parent", "current")).rejects.toThrow();
  expect(await worker.cancelQuickChat(sessionId, "old")).toEqual({ stopped: false });
  expect(await worker.cancelQuickChat(sessionId, "current")).toEqual({ stopped: true });
});

function approve(params: Record<string, unknown>): WorkbenchRequest {
  return { identity, id: "workbench:test", method: "agent/approve", params };
}
const decision = { approved: true, always: true, scope: "session" };

describe("a window's approval through the Host", () => {
  test("a private child only accepts Host-authorized decisions on the live worker", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    const params = { sessionId: "qchat-host-test", requestId: "r1", decision };
    await worker.prompt(params);
    const send = (request: WorkbenchRequest) => worker.rendererCommand(request, () => {});
    await expect(send(approve({ ...params, quickChat: true }))).rejects.toThrow();
    const authorized = { ...approve({ ...params, manual: true }), quickChat: true as const };
    await expect(send({ ...authorized, method: "agent/steer" })).rejects.toThrow();
    await expect(send({ ...authorized, params: { ...params, sessionId: "s1" } })).rejects.toThrow();
    expect(await send(authorized)).toEqual({
      ok: true,
      received: { ...params, decidedOn: "desktop" },
    });
    expect(accepted).toEqual([{ ...params, decidedOn: "desktop" }]);
  });

  test("a person's decision is reported once Core accepts it, and its marker never reaches Core", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    const params = { sessionId: "s1", requestId: "r1", decision };
    await worker.prompt(params);
    expect(await worker.rendererCommand(approve({ ...params, manual: true }), () => {})).toEqual({
      ok: true,
      // The Host, not the window, names the surface for the history event.
      received: { ...params, decidedOn: "desktop" },
    });
    expect(accepted).toEqual([{ ...params, decidedOn: "desktop" }]);
  });

  test("an answer nobody marked as a person's is not reported", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    // Full access approving, an automatic denial, and
    // anything but an explicit true.
    for (const params of [
      { sessionId: "s1", requestId: "r2", decision: { approved: true }, decidedOn: "mobile" },
      {
        sessionId: "s1",
        requestId: "r3",
        decision: { approved: false, reason: "request expired" },
      },
      { sessionId: "s1", requestId: "r4", decision, manual: false },
      { sessionId: "s1", requestId: "r5", decision, manual: "true" },
    ]) {
      await worker.prompt(params);
      const { manual: _manual, decidedOn: _client, ...forCore } = params as Record<string, unknown>;
      expect(await worker.rendererCommand(approve(params), () => {})).toEqual({
        ok: true,
        received: forCore,
      });
    }
    expect(accepted).toEqual([]);
  });

  test("is not reported when Core refuses it or the worker ends first", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    await worker.prompt({ sessionId: "s1", requestId: "stale" });
    await worker.prompt({ sessionId: "s1", requestId: "crash" });
    await expect(
      worker.rendererCommand(
        approve({ sessionId: "s1", requestId: "stale", decision, manual: true }),
        () => {},
      ),
    ).rejects.toThrow("No pending approval");
    await expect(
      worker.rendererCommand(
        approve({ sessionId: "s1", requestId: "crash", decision, manual: true }),
        () => {},
      ),
    ).rejects.toThrow();
    expect(accepted).toEqual([]);
  });

  test("a log that throws cannot fail an accepted approval", async () => {
    const worker = await startWorker({
      approvalAccepted: () => {
        throw new Error("log unavailable");
      },
    });
    await worker.prompt({ sessionId: "s1", requestId: "r3" });
    expect(
      await worker.rendererCommand(
        approve({ sessionId: "s1", requestId: "r3", decision, manual: true }),
        () => {},
      ),
    ).toMatchObject({ ok: true });
  });

  test("other commands are neither reported nor stripped", async () => {
    const accepted: unknown[] = [];
    const worker = await startWorker({ approvalAccepted: (params) => accepted.push(params) });
    const params = { sessionId: "s1", requestId: "r4", manual: true };
    await worker.prompt(params);
    expect(
      await worker.rendererCommand(
        { identity, id: "workbench:keep", method: "agent/approvalKeepWaiting", params },
        () => {},
      ),
    ).toEqual({ ok: true, received: params });
    expect(accepted).toEqual([]);
  });

  test("the Host's wiring writes one record for a person's accepted decision, with what Core asked", async () => {
    const writes: unknown[] = [];
    const failures: unknown[] = [];
    const approvals = new HostApprovalState(() => true);
    const storage = Promise.resolve({
      request: async <T>(command: string, payload?: unknown) => {
        writes.push([command, payload]);
        return { ids: ["id-1"] } as T;
      },
    });
    const log = kernelDecisionLog(storage, (accepted) => approvals.logEntry(accepted));
    const worker = await startWorker(
      approvals.workerObservers(log, (error) => failures.push(error)),
    );
    const asked = {
      sessionId: "s1",
      requestId: "r1",
      request: { toolName: "Bash", args: { command: "npm publish" } },
    };
    // Core asks; the Host sees the request on its way to the window.
    await worker.rendererCommand(
      {
        identity,
        id: "workbench:emit",
        method: "agent/query",
        params: { emit: { jsonrpc: "2.0", method: "agent/approvalRequest", params: asked } },
      },
      () => {},
    );
    const before = Date.now();
    await worker.rendererCommand(
      approve({ sessionId: "s1", requestId: "r1", decision: { approved: true }, manual: true }),
      () => {},
    );
    await worker.rendererCommand({
      identity, id: "workbench:emit2", method: "agent/query",
      params: { emit: { jsonrpc: "2.0", method: "agent/approvalRequest",
        params: { ...asked, requestId: "r9" } } },
    }, () => {});
    // Full access answering the same kind of request writes nothing.
    await worker.rendererCommand(
      approve({ sessionId: "s1", requestId: "r9", decision: { approved: true } }),
      () => {},
    );
    for (let i = 0; i < 50 && writes.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual([
      [
        "approvalLog/append",
        {
          input: {
            records: [
              {
                at: expect.any(Number),
                via: { kind: "desktop" },
                sessionId: "s1",
                requestId: "r1",
                toolName: "Bash",
                summary: "npm publish",
                result: "approved",
              },
            ],
          },
        },
      ],
    ]);
    const [[, written]] = writes as [[string, { input: { records: [{ at: number }] } }]];
    expect(written.input.records[0].at).toBeGreaterThanOrEqual(before);
    expect(failures).toEqual([]);
  });
});

test("a second workbench can withdraw full access while the first window awaits dispatch", async () => {
  const sessionId = "windows";
  let permission = "bypassPermissions";
  let version = 1;
  const service = sessionRunAdmissions({
    hostId: async () => "host",
    registeredProject: async () => "project",
    record: async () => ({
      projectId: "project",
      createdAt: 1,
      source: { origin: "desktop", runtime: "native" },
      settings: { permission },
      meta: {},
      directoryVersion: version,
    }),
    trusted: () => false,
    exists: () => true,
    noRepo: () => false,
    userHome: () => "/fixture",
    authority: async () => ({
      mainRoot: "/fixture",
      rootId: "root",
      projectId: "project",
      assertCurrent() {},
    }),
  });
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const worker = await startWorker(
    {
      approvalAccepted() {},
      runAdmission: {
        ...service,
        async assertCurrent(request, admission) {
          if (admission.permissionMode === "bypassPermissions") {
            ready.resolve();
            await release.promise;
          }
          return service.assertCurrent(request, admission);
        },
      },
    },
    (request, cwd) => ({
      type: "dispatch",
      id: request.id,
      generation: 1,
      facts: {
        session: { id: sessionId, cached: { sessionId, cwd, status: "confirmed" } },
        trust: { cwd, result: true },
        persisted: cwd,
      },
    }),
  );
  const run = (webContentsId: number) =>
    worker.rendererCommand(
      {
        identity: { ...identity, webContentsId },
        id: "workbench:window-" + webContentsId,
        method: "agent/run",
        params: { sessionId, task: "test", permissionMode: "bypassPermissions" },
        sessionProtocol: 3,
      },
      () => {},
    );
  const first = run(1);
  try {
    await Promise.race([ready.promise, first]);
    permission = "default";
    version++;
    expect(await run(2)).toMatchObject({ received: { permissionMode: "default" } });
  } finally {
    release.resolve();
  }
  await expect(first).rejects.toThrow("会话设置已改变");
});

test("only a complete private worker creation reaches the team registrar, never a window", async () => {
  const registered: unknown[] = [];
  const method = "host/teamSessionCreated";
  const worker = await startWorker({
    approvalAccepted() {},
    sessionRegistration: {
      async register(receipt, proof) {
        registered.push({ receipt, proof });
        return true;
      },
      async recover() { throw Error("unexpected recovery"); },
      failed() { throw Error("unexpected registration failure"); },
    },
  });
  const receipt = { sessionId: "worker", projectId: "p", createdAt: 10 };
  const proof = { ...receipt, teamId: "team.first", rootId: "root", cwd: "/project", proofId: "proof" };
  let index = 0;
  for (const emit of [
    { method, params: { ...proof, proofId: null } },
    { method, params: { ...proof, teamId: "" } },
    { method, id: 15, params: proof },
    { method, params: { ...proof, settings: { permission: "bypassPermissions" } } },
  ]) {
    await worker.rendererCommand({
      identity, id: "workbench:team" + index++, method: "agent/query",
      params: { emit: { jsonrpc: "2.0", ...emit } },
    }, () => {});
  }
  expect(registered).toEqual([{ receipt, proof }]);
  expect(worker.forwarded(method)).toEqual([]);
});

test("an admitted creation is scoped to its Run and registration recovery precedes its reply", async () => {
  const sessionId = "new-project-session";
  const projectId = "local-project";
  const id = "workbench:project-run";
  const calls: unknown[] = [];
  const initial = { permission: "default", model: "test-model", effort: "high" };
  const proofs: unknown[] = [];
  const recovering = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<boolean>();
  const receipt = {
    origin: "worker" as const,
    requestId: id,
    envelope: {
      sessionId,
      event: { type: "session_started", sessionId, outputCursor: "cursor", createdSessionAt: 1 },
    },
  };
  const worker = await startWorker(
    {
      approvalAccepted() {},
      observeWorkerLine({ message }) {
        if ((message as { method?: string } | null)?.method === "agent/streamEvent") {
          worker.observeSessionCreation({ ...receipt, requestId: "workbench:unsolicited" });
          worker.observeSessionCreation({
            ...receipt,
            envelope: { ...receipt.envelope, sessionId: "other-session" },
          });
          worker.observeSessionCreation(receipt);
          worker.observeSessionCreation(receipt);
        }
      },
      runAdmission: {
        async admit() {
          return {
            admission: {
              initial,
              creating: true,
              permissionMode: "default",
              modelExplicit: true,
              model: initial.model,
              effort: initial.effort,
              planMode: false,
              settingsRevision: "first",
            },
          };
        },
        async assertCurrent() {},
      },
      sessionRegistration: {
        async register(input, proof) {
          proofs.push(proof.settings);
          calls.push(input);
          throw new Error("temporary registration failure");
        },
        recover(input, proof) {
          proofs.push(proof.settings);
          calls.push(input);
          recovering.resolve();
          return finish.promise;
        },
        failed(error) {
          calls.push((error as Error).message);
        },
      },
    },
    (request, cwd) => {
      const root = "primary";
      const workspaceContext = createWorkspaceContext({
        projectId,
        projectRevision: 1,
        sessionMainRootId: root,
        roots: [{ id: root, path: cwd, role: "primary" }],
      });
      return {
        type: "dispatch",
        id: request.id,
        generation: 1,
        facts: {
          session: { id: sessionId },
          project: {
            id: projectId,
            session: sessionId,
            result: {
              cwd,
              trustCwd: cwd,
              projectId,
              workspaceContext,
              mainRootId: root,
              projectPrimaryRootId: root,
            },
          },
          trust: { cwd, result: true },
        },
      };
    },
  );
  worker.observeSessionCreation(receipt);
  let settled = false;
  const result = worker.rendererCommand(
    {
      identity,
      id,
      method: "agent/run",
      params: {
        sessionId,
        projectId,
        task: "fixture",
        emit: { jsonrpc: "2.0", method: "agent/streamEvent", params: { sessionId, requestId: id } },
      },
    },
    () => {},
  ).finally(() => { settled = true; });
  try {
    await Promise.race([recovering.promise, result]);
    expect(proofs).toEqual([initial, initial]);
    expect(settled).toBe(false);
    expect(calls).toEqual([
      { sessionId, projectId, createdAt: 1 },
      "temporary registration failure",
      { sessionId, projectId },
    ]);
  } finally {
    finish.resolve(true);
    await result;
  }
  worker.observeSessionCreation(receipt);
  expect(calls).toHaveLength(3);
});

test("a Session Mimi's delegation creates is registered, in or out of a project", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-delegated-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "sessions");
  const cwd = join(home, "project");
  const noRepo = join(home, "no-repo");
  for (const path of [cwd, noRepo]) mkdirSync(path);
  const project = { projectId: "mounted", mainRootId: "primary" };
  const directory = new SessionV2Directory(join(home, "directory"), root, noRepo);
  cleanup.push(() => directory.close());
  const sessions = new SessionManager(root);
  const creation = new SessionCreation(
    async (input) => directory.commitCreation(input),
    sessions,
    (path) => (path === cwd ? project : undefined),
    () => noRepo,
  );
  const registration = creation.workbench({
    directory: join(home, "private"),
    hostId: async () => directory.hostId,
    authorize: async () => {
      throw Error("not a retry");
    },
  });
  const settled = new Map<string, () => void>();
  const worker = await startWorker({
    approvalAccepted() {},
    observeMobileRun: (_id, sessionId) => () => settled.get(sessionId)!(),
    sessionRegistration: {
      ...registration,
      async recover(scope, proof) {
        // Stand in for the Core which created the Session with the private nonce.
        sessions.create(
          proof.cwd,
          "local",
          "fixture",
          scope.sessionId,
          null,
          "desktop",
          "work",
          false,
          undefined,
          {
            capture: true,
            project: proof.cwd === cwd ? project : undefined,
            proof: { id: proof.proofId, origin: "desktop", runtime: "native" },
          },
        );
        return registration.recover(scope, proof);
      },
    },
  });
  const run = async (sessionId: string, params: object, creates?: object) => {
    const done = new Promise<void>((resolve) => settled.set(sessionId, resolve));
    worker.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "run-" + sessionId,
        method: "agent/run",
        params: { sessionId, task: "look", clientMessageId: "c-" + sessionId, ...params },
      }),
      { mobileChat: true, ...(creates && { creates }) },
    );
    await done;
  };
  await run("pet-work-a", { cwd: noRepo }, { model: "local" });
  await run("pet-work-b", { cwd, projectId: "mounted", rootId: "primary" }, {});
  await run("phone-turn", { cwd: noRepo });
  expect(directory.registeredProject("pet-work-a")).toBe(unassignedSessionProject);
  expect(directory.registeredProject("pet-work-b")).toBe("mounted");
  expect(directory.registeredProject("phone-turn")).toBeFalsy();
  expect(
    directory.sessionRecord({ hostId: directory.hostId, sessionId: "pet-work-a" }, [
      unassignedSessionProject,
    ]),
  ).toMatchObject({ settings: { model: "local" }, source: { origin: "desktop" } });
});

test("a restarted workbench retries only the admitted creation before dispatching the next turn", async () => {
  const home = mkdtempSync(join(tmpdir(), "host-retry-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "sessions");
  const cwd = home;
  const sessionId = "deferred";
  const projectId = "mounted";
  const mainRootId = "primary";
  const project = { projectId, mainRootId };
  const directory = new SessionV2Directory(join(home, "directory"), root);
  cleanup.push(() => directory.close());
  const { hostId } = directory;
  const writes: string[] = [];
  const failures: unknown[] = [];
  const launch = async (locked: boolean) => {
    const sessions = new SessionManager(root);
    const authority = async () => ({
      projectId,
      rootId: mainRootId,
      mainRoot: cwd,
      assertCurrent() {},
    });
    const creation = new SessionCreation(
      async (input) => {
        if (locked) throw new Error("directory locked");
        writes.push(input.proofId);
        return directory.commitCreation(input);
      },
      sessions,
      () => project,
      undefined,
      (error) => failures.push(error),
    );
    const registration = creation.workbench({
      directory: join(home, "private"),
      hostId: async () => hostId,
      authorize: authority,
    });
    const worker = await startWorker(
      {
        approvalAccepted() {},
        runAdmission: sessionRunAdmissions({
          hostId: async () => hostId,
          registeredProject: async (id) => directory.registeredProject(id) ?? null,
          record: async (...args) => directory.sessionRecord(...args),
          authority,
          exists: (id) => sessions.exists(id),
          trusted: () => true,
          noRepo: () => false,
          userHome: () => home,
        }),
        sessionRegistration: {
          ...registration,
          async recover(scope, proof) {
            // Stand in for the Core which won create; drain sees the same private nonce.
            if (!sessions.exists(sessionId))
              sessions.create(
                cwd,
                "local",
                "fixture",
                sessionId,
                null,
                "desktop",
                "work",
                false,
                undefined,
                {
                  capture: true,
                  project,
                  proof: { id: proof.proofId, origin: "desktop", runtime: "native" },
                },
              );
            return registration.recover(scope, proof);
          },
        },
      },
      (request) => ({
        type: "dispatch",
        id: request.id,
        generation: 1,
        facts: {
          session: {
            id: sessionId,
            ...(sessions.exists(sessionId) && {
              cached: { sessionId, ...project, cwd, status: "confirmed" as const },
            }),
          },
          project: {
            id: projectId,
            session: sessionId,
            result: {
              ...project,
              cwd,
              trustCwd: cwd,
              projectPrimaryRootId: mainRootId,
              workspaceContext: createWorkspaceContext({
                projectId,
                projectRevision: 1,
                sessionMainRootId: mainRootId,
                roots: [{ id: mainRootId, path: cwd, role: "primary" }],
              }),
            },
          },
          trust: { cwd, result: true },
        },
      }),
    );
    return {
      close: () => worker.close(),
      run: async (id: string, choices: Record<string, unknown>) => {
        const result = (await worker.rendererCommand(
          {
            identity,
            id,
            method: "agent/run",
            params: { sessionId, projectId, task: id, ...choices },
          },
          () => {},
        )) as { received: Record<string, unknown> };
        return result.received;
      },
    };
  };
  const first = await launch(true);
  const initial = { permissionMode: "default", model: "first", effort: "high" };
  const sent = await first.run("workbench:first", initial);
  expect(sent).toMatchObject(initial);
  expect(failures).toHaveLength(1);
  await first.close();
  const restarted = await launch(false);
  expect(directory.registeredProject(sessionId)).toBeFalsy();
  const next = await restarted.run("workbench:second", {
    model: "second",
    permissionMode: "bypassPermissions",
    captureSessionV2Creation: "forged",
  });
  const record = () => directory.sessionRecord({ hostId, sessionId }, [mainRootId]);
  expect(record()).toMatchObject({
    settings: { permission: "default", model: "first", effort: "high" },
    directoryVersion: 1,
  });
  expect(next).toMatchObject({
    model: "first",
    permissionMode: "default",
    task: "workbench:second",
  });
  expect(next.captureSessionV2Creation).toBeUndefined();
  expect(next.effort).toBe("high");
  expect(await restarted.run("workbench:third", {})).toMatchObject(initial);
  expect(writes).toEqual([sent.captureSessionV2Creation]);
  expect(record()?.directoryVersion).toBe(1);
});

describe("HO-8: where a command counts as sent", () => {
  test("a local command is sent at the worker write; a lost worker answer is unknown", async () => {
    const worker = await startWorker({ approvalAccepted: () => {} });
    let sent = 0;
    for (const requestId of ["r1", "r2", "crash"]) await worker.prompt({ sessionId: "s1", requestId });
    const blocked = worker.rendererCommand(
      approve({ sessionId: "s1", requestId: "r1", decision }),
      () => {},
      () => {
        throw new Error("document changed");
      },
      () => sent++,
    );
    await expect(blocked).rejects.toThrow("document changed");
    expect(sent).toBe(0);
    expect(
      await worker.rendererCommand(
        approve({ sessionId: "s1", requestId: "r2", decision }),
        () => {},
        undefined,
        () => sent++,
      ),
    ).toMatchObject({ ok: true });
    expect(sent).toBe(1);
    const lost = await worker
      .rendererCommand(
        approve({ sessionId: "s1", requestId: "crash", decision }),
        () => {},
        undefined,
        () => sent++,
      )
      .catch((error) => error);
    expect(sent).toBe(2);
    expect((lost as { rpcError?: unknown }).rpcError).toMatchObject({
      code: -32002,
      data: { delivery: "unknown" },
    });
  });

  test("a Main-admitted command counts as sent before Main sees it; a Main refusal stays definitive", async () => {
    let sent = 0;
    const seenBySent: number[] = [];
    const worker = await startWorker({ approvalAccepted: () => {} }, () => {
      seenBySent.push(sent);
      return {
        type: "reply",
        error: { code: -32602, message: "quick-chat claim is no longer active" },
      };
    });
    const refused = await worker
      .rendererCommand(
        { identity, id: "workbench:cancel", method: "agent/cancel", params: { sessionId: "s1" } },
        () => {},
        undefined,
        () => sent++,
      )
      .catch((error) => error);
    expect(seenBySent).toEqual([1]);
    expect((refused as { rpcError?: unknown }).rpcError).toEqual({
      code: -32602,
      message: "quick-chat claim is no longer active",
    });
  });
});

test("a command's progress follows the worker: taken before the write, accepted on Core's notice", async () => {
  const steps: string[] = [];
  const worker = await startWorker({ approvalAccepted() {} });
  const id = "workbench:progress";
  const accepted = (requestId: string) => ({
    jsonrpc: "2.0",
    method: "agent/runAccepted",
    params: { requestId, sessionId: "s1" },
  });
  const progress = {
    handedOff: () => void steps.push("taken"),
    accepted: () => void steps.push("accepted"),
  };
  const run = async (requestId: string) => {
    await worker.rendererCommand(
      {
        identity,
        id,
        method: "agent/query",
        params: { type: "compact", sessionId: "s1", emit: accepted(requestId) },
      },
      () => {},
      undefined,
      undefined,
      progress,
    );
    steps.push("ended");
  };
  await run("workbench:another-run");
  expect(steps.splice(0)).toEqual(["taken", "ended"]);
  await run(id);
  expect(steps).toEqual(["taken", "accepted", "ended"]);
});

test("a phone and a window can deliver only one answer to the same worker", async () => {
  const approvals = new HostApprovalState(() => true);
  const observers = approvals.workerObservers({ recordWindowDecision() {} }, () => {});
  const reply = Promise.withResolvers<unknown>();
  const worker = await startWorker({
    ...observers,
    observeWorkerLine(line) {
      observers.observeWorkerLine(line);
      if ((line.message as { id?: string })?.id === "phone-reply") reply.resolve(line.message);
    },
  });
  const route = { sessionId: "s1", requestId: "same" };
  await worker.prompt(route);
  worker.write(JSON.stringify({
    jsonrpc: "2.0", id: "phone-reply", method: "agent/approve",
    params: { ...route, decidedOn: "mobile", decision: { approved: false } },
  }));
  // The fixture would accept both and never emits an approvalResolved event.
  const second = () => worker.rendererCommand(approve({ ...route, decision: { approved: true } }), () => {});
  await expect(second()).rejects.toThrow(/already|pending/);
  expect(await reply.promise).toMatchObject({ result: { ok: true } });
  await expect(second()).rejects.toThrow(/pending/);
  expect(approvals.native["approvals/replay"]({ scope: "session", sessionId: "s1" })).toEqual([]);
});

test("a stale producer ending cannot remove the current card from the window or phone", async () => {
  const worker = await startWorker({ approvalAccepted() {} });
  const route = { sessionId: "s1", requestId: "r", connectionId: "source", generation: 7 };
  const method = "agent/approvalResolved";
  const end = (params: object) => worker.rendererCommand({
    identity, id: "workbench:end", method: "agent/query",
    params: { emit: { jsonrpc: "2.0", method, params } },
  }, () => {});
  await worker.prompt(route);
  await end({ ...route, generation: 6 });
  await end({ requestId: "r" });
  expect(worker.forwarded(method)).toEqual([]);
  await end(route);
  expect(worker.forwarded(method)).toEqual([route]);
});
