import { afterEach, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { saveWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import { openStateStorage, sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { directoryMethods, SessionDirectoryService } from "@cjhyy/code-shell-host/session-v2";
import type { CallShellBusiness } from "../../shared/shell-business-contracts.js";
import { HostActionHandlers } from "../host-action-dispatch.js";
import { backgroundHostAction } from "../run-admission-client.js";
import { parseWorkerLine } from "../worker-line.js";
import { HostApprovalState } from "./approval-state.js";
import { bindHostWorker } from "./host-worker.js";
import { hostLiveDecisions } from "./live-decisions.js";
import { desktopDirectoryService, directoryStorage } from "./session-directory.js";
import { desktopTeamWorkOrders } from "./team-work-orders.js";
import type { WorkerPort } from "./worker-wire.js";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

// A worker that says what it is told to, under the name its Host gave it.
const WORKER = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, params } = JSON.parse(line);
  if (params?.exit) process.exit(3);
  const epoch = process.env.CODE_SHELL_WORKER_EPOCH;
  if (params?.event) process.stdout.write(JSON.stringify({
    jsonrpc: "2.0", method: "host/workOrder", params: { epoch: params.epoch ?? epoch, event: params.event },
  }) + "\\n");
  if (id !== undefined)
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { epoch } }) + "\\n");
});
`;

/** A lead and its two members' plan on disk, and the Host's real storage worker. */
async function fixture(leadOnly = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desktop-team-")));
  const before = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(root, "home");
  cleanup.push(() => {
    if (before === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = before;
    rmSync(root, { recursive: true, force: true });
  });
  const sessions = join(root, "sessions");
  const names = ["manager", "web", "qa"];
  for (const name of names) saveWorkspaceProfile({ name, label: name, basePreset: "general" });
  const members = ["member-web", "member-qa"];
  const manager = new SessionManager(sessions);
  const { state } = manager.create(root, "model", "provider", "lead");
  manager.saveStateOrUpdateFields(state, {
    project: { projectId: "project", mainRootId: "root" },
    workspaceProfile: "manager",
    sessionMessagePlan: {
      teamId: "team.desktop",
      members,
      ...(!leadOnly && { steps: [["member-web"], ["member-qa"]] }),
      group: {
        name: "Release",
        roster: names.map((profileName) => ({ profileName, label: profileName })),
        ...(leadOnly ? { leadOnly } : { steps: [["web"], ["qa"]] }),
      },
    },
  });
  mkdirSync(join(root, "tasks"));
  const storage = await openStateStorage(sessions, {
    workerUrl: new URL("../task-inbox/task-storage-worker.ts", import.meta.url),
    readerUrl: new URL("./storage-reader.ts", import.meta.url),
    workerConfig: {
      taskInboxDirectory: join(root, "tasks"),
      historyDirectory: join(root, "home", "session-v2"),
    },
    readerConfig: {
      historyDirectory: join(root, "home", "session-v2"),
      unassignedRoot: join(root, "home", "no-repo"),
    },
  });
  cleanup.push(() => storage.close());
  const hostId = (await storage.request<string>("session-v2/hostId"))!;
  const authority = {
    principal: "desktop",
    assertCurrent() {},
    projects: async () => ({ ids: ["project"], scope: "" }),
    authorize: async () => undefined,
    present: async (row: object) => ({
      ...row,
      ...{ defaults: {}, pendingApprovals: 0, pendingQuestions: 0 },
    }),
    async release() {},
  } as unknown as Parameters<SessionDirectoryService["read"]>[2];
  return { root, manager, state, members, storage, hostId, authority };
}

test("a desktop worker's dispatches are decided, followed and closed by the Host's record", async () => {
  const { root, state, members, storage, hostId, authority } = await fixture();
  const directory = new SessionDirectoryService({
    ...directoryStorage(Promise.resolve(storage), async () => hostId),
    repair: async () => {},
  });
  let followed = 0;
  const { orders, operations } = desktopTeamWorkOrders(Promise.resolve(storage), {
    async follow(changed) {
      followed += changed.length;
      for (const row of changed) expect(row).toEqual({ projectId: "project", sessionId: "lead" });
      await directory.follow(changed);
    },
  });
  const record = () =>
    directory.read(
      directoryMethods.bots,
      { kind: "run", hostId, projectId: "project", sessionId: "lead" },
      authority,
    );
  const teamVersion = async () =>
    (await directory.snapshot(authority, "project")).teamVersions?.lead;

  const entryPath = join(root, "worker.mjs");
  writeFileSync(entryPath, WORKER);
  const listeners: ((event: { data: unknown; ports: [] }) => void)[] = [];
  const posted: string[] = [];
  const port = {
    postMessage: (message: unknown) => posted.push(JSON.stringify(message)),
    on: (event: string, listener: never) => {
      if (event === "message") listeners.push(listener);
    },
    start() {},
    close() {},
  } as unknown as WorkerPort;
  const worker = bindHostWorker(
    port,
    { execPath: process.execPath, entryPath },
    {
      ...new HostApprovalState(() => true).workerObservers({ recordWindowDecision() {} }, () => {}),
      approvalAccepted() {},
      teamWorkOrders: orders,
    },
  );
  cleanup.push(() => worker.close());
  const start = async (generation: number) => {
    for (const listener of listeners)
      listener({
        data: { type: "start", generation, cwd: root, env: { PATH: process.env.PATH } },
        ports: [],
      });
    await until(() => posted.some((line) => line.includes(`"started","generation":${generation}`)));
  };
  let calls = 0;
  const tell = async (params: object) => {
    const identity = { webContentsId: 1, documentId: "document" } as never;
    const request = { identity, id: `workbench:${++calls}`, method: "agent/query", params };
    return (await worker.rendererCommand(request as never, () => {})) as { epoch: string };
  };
  const order = (id: string) => {
    const database = sqliteDriver()!(join(root, "home", "session-v2", "directory.sqlite"), true);
    try {
      return database.get<Record<string, unknown>>("SELECT * FROM work_orders WHERE messageId=?", [id]);
    } finally {
      database.close();
    }
  };

  // What Main does with the worker's loopback requests: pass them on.
  const actions = new HostActionHandlers();
  const call = ((method: keyof typeof operations, input: never) =>
    operations[method](input)) as unknown as CallShellBusiness;
  const admission = { permissionMode: "default", planMode: false };
  actions.set("session.workOrder", (sessionId, request) =>
    call("session/workOrder", { sessionId, request }),
  );
  actions.set(
    "session.backgroundRun",
    backgroundHostAction(
      async () => ({ admission, assertCurrent: async () => {} }) as never,
      () => undefined,
      (sessionId, args) => call("session/teamWake", { sessionId, args }),
    ),
  );
  const ask = async (action: string, args: object) =>
    JSON.parse(await actions.dispatch({ sessionId: "lead", action, args } as never));

  await start(1);
  const { epoch } = await tell({});
  const dispatch = (messageId: string, targetSessionId: string) => ({
    epoch,
    messageId,
    toolCallId: "call-" + messageId,
    sourceRunId: "run",
    targetSessionId,
    trigger: "user",
    allowed: members,
    received: [],
  });
  // The first dispatch can be faster than the lead's own registration.
  const early = ask("session.workOrder", dispatch("m1", "member-web"));
  await Bun.sleep(50);
  expect(
    await storage.request<boolean>("session-v2/register", {
      sessionId: "lead",
      projectId: "project",
      createdAt: state.startedAt,
      source: { origin: "desktop", runtime: "native" },
    }),
  ).toBe(true);
  expect(await early).toMatchObject({ ok: true, status: "accepted", step: 0 });
  expect(await ask("session.workOrder", dispatch("m2", "member-qa"))).toMatchObject({
    ok: true,
    status: "refused",
    reason: "not_in_step",
  });

  const event = {
    messageId: "m1",
    sourceSessionId: "lead",
    targetSessionId: "member-web",
    sourceRunId: "run",
    toolCallId: "call-m1",
  };
  await tell({ event: { kind: "started", targetRunId: "target", ...event }, epoch: "another" });
  await tell({ event: { kind: "queued", ...event } });
  // Read the committed row only after the Host announced the change. Polling
  // SQLite on a separate connection races the storage worker's write lock.
  // The registration, two rulings and one event: only the last three are announced.
  await until(() => followed === 3);
  expect(order("m1")).toMatchObject({ status: "queued", targetRunId: null, toolCallId: "call-m1" });
  expect(await teamVersion()).toBe(4);
  expect(await record()).toMatchObject({
    kind: "run",
    teamId: "team.desktop",
    run: {
      version: 4,
      phase: "working",
      steps: { total: 2, finished: 0 },
      members: [{ profileName: "web", state: "queued" }, { profileName: "qa" }],
      orders: [
        { messageId: "m2", reason: "not_in_step" },
        { messageId: "m1", toolCallId: "call-m1", turnId: "run" },
      ],
    },
  });
  const received = [{ messageId: "m1", targetSessionId: "member-web", status: "completed" }];
  expect(await ask("session.backgroundRun", { received })).toMatchObject({
    ok: true,
    permissionMode: "default",
    team: {
      progress: { finished: 1, total: 2, unassigned: 1 },
      targets: [{ sessionId: "member-web" }, { sessionId: "member-qa", workspaceRoot: root }],
    },
  });
  expect(await ask("session.backgroundRun", {})).not.toHaveProperty("team");

  await tell({ exit: true }).catch(() => {});
  await until(() => followed === 4);
  expect(order("m1")).toMatchObject({ status: "failed", reason: "worker_lost" });
  await start(2);
  expect((await tell({})).epoch).not.toBe(epoch);
  // The old process is no longer heard, and its reply still arrives by envelope.
  expect(await ask("session.workOrder", dispatch("m3", "member-web"))).toMatchObject({ ok: false });
  await tell({ event: { kind: "reported", sourceSessionId: "lead", reports: received } });
  await until(() => followed === 5);
  expect(order("m1")?.status).toBe("completed");
  expect(posted.join()).not.toContain("host/workOrder");
}, 30_000);

test("a live request is relayed to the lead's chat by the run its worker announced", async () => {
  const { root, manager, state, members, storage, hostId, authority } = await fixture(true);
  const register = (sessionId: string, createdAt: number) =>
    storage.request<boolean>("session-v2/register", {
      sessionId,
      projectId: "project",
      createdAt,
      source: { origin: "desktop", runtime: "native" },
    });
  expect(await register("lead", state.startedAt)).toBe(true);
  const web = manager.create(root, "model", "provider", "member-web").state;
  manager.saveStateOrUpdateFields(web, {
    project: { projectId: "project", mainRootId: "root" },
    workspaceProfile: "web",
    sessionMessageTeamId: "team.desktop",
  });
  expect(await register("member-web", web.startedAt)).toBe(true);

  // The Host's own pieces, joined as utility.ts joins them.
  const live = hostLiveDecisions(join(root, "home", "session-v2"), () => join(root, "sessions"));
  const approvals = new HostApprovalState(() => true, Date.now, live);
  const directory = desktopDirectoryService({
    storage: Promise.resolve(storage),
    hostId: async () => hostId,
    decisions: live.decisions,
    repair: async () => {},
  });
  const { orders } = desktopTeamWorkOrders(Promise.resolve(storage), directory);
  const epoch = orders.workerStarted(1);
  const order = { messageId: "m1", toolCallId: "call-m1", sourceRunId: "run" };
  const asked = { ...order, epoch, trigger: "user", allowed: members, received: [] };
  expect(await orders.decide("lead", { ...asked, targetSessionId: "member-web" })).toMatchObject({
    status: "accepted",
  });
  const target = { sourceSessionId: "lead", targetSessionId: "member-web" };
  await orders.observe(1, {
    epoch,
    event: { kind: "started", targetRunId: "run-assigned", ...order, ...target },
  });

  const announce = (requestId: string, runId: string) =>
    approvals.observe(
      parseWorkerLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "agent/approvalRequest",
          params: {
            sessionId: "member-web",
            requestId,
            runId,
            request: { toolName: "Bash", args: { command: "placeholder" }, description: "run" },
          },
        }),
      ),
    );
  const relay = (requestId: string) =>
    directory.read(
      directoryMethods.bots,
      {
        ...{ kind: "group", hostId, projectId: "project", sessionId: "lead" },
        relayFor: { sessionId: "member-web", teamId: "team.desktop", requestId },
      },
      authority,
    );
  // Not `expect().rejects`: Bun then holds back the storage worker's answer.
  await rejects(relay("assigned"), /会话访问已失效/);
  announce("assigned", "run-assigned");
  announce("private", "run-private");
  expect(await relay("assigned")).toMatchObject({ kind: "group", teamId: "team.desktop" });
  // Waiting just the same, but raised by a turn that no order started.
  expect(live.decisions.find("member-web", "private")).toMatchObject({ runId: "run-private" });
  await rejects(relay("private"), /会话访问已失效/);
}, 30_000);

async function until(ready: () => boolean) {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("The expected change did not happen");
    await Bun.sleep(10);
  }
}
