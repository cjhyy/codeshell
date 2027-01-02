import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { saveWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { SessionV2Directory } from "@cjhyy/code-shell-host/session-v2";
import { answerHubBackground } from "./hub-run-settings.js";
import { createHubSessionInput } from "./hub-session-input.js";
import { HUB_WORKER, hubWorkerNotice } from "./hub-worker-notices.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

async function hubTeam() {
  const root = mkdtempSync(join(tmpdir(), "codeshell-hub-team-"));
  const before = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(root, "home");
  cleanups.push(() => {
    if (before === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = before;
    rmSync(root, { recursive: true, force: true });
  });
  for (const name of ["manager", "web", "qa"])
    saveWorkspaceProfile({ name, label: name, basePreset: "general" });
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const sessions = new SessionManager(join(root, "sessions"));
  const handler = createHubSessionInput(
    join(root, "data"),
    workspace,
    "hub-project",
    sessions,
    undefined,
    () => ({ readHistory: async () => ({ kind: "unavailable" }) as never }),
  )!;
  cleanups.push(() => handler.close());
  const connection: Parameters<NonNullable<typeof handler.connectDirectory>>[0] = {};
  const call = (method: string, params: unknown) =>
    handler.handle(method, params, "synthetic", connection) as any;
  const sent: any[] = [];
  const browser = (connection.directory = handler.connectDirectory!(connection, {
    login: { username: "synthetic", isAuthorized: () => true } as never,
    send: (line) => !!sent.push(JSON.parse(line)),
    backlogged: () => false,
    live: () => ({ pendingQuestions: 0, pendingApprovals: 0 }),
  }));
  cleanups.push(() => browser.disconnect());
  const { hostId } = call("initialize", {
    sessionVersions: [3],
    inputReceipts: true,
    ordinaryInput: true,
  }).result;
  const read = async (method: string, params: object) => {
    const id = `read-${sent.length}`;
    await browser.handle(method, id, { hostId, projectId: "hub-project", ...params });
    const reply = sent.find((line) => line.id === id);
    if (reply.error) throw Error(JSON.stringify(reply.error));
    return reply.result;
  };
  const leadRows = () =>
    sent.filter(
      ({ method, params }) =>
        method === "session-v2/session/upserted" && params.session.sessionId === "team-lead",
    ).length;
  const key = {
    hostId,
    projectId: "hub-project",
    sessionId: "team-lead",
    operationId: "op",
    inputId: "input",
  };
  const { run } = call("session-v2/sessions/submitInput", {
    ...key,
    channel: "work",
    input: {
      task: "go",
      displayText: "go",
      bot: { kind: "group", name: "Release", members: ["manager", "web", "qa"], lead: "manager" },
    },
  });
  const launch = { ...run.params, ...run.workerParams };
  const members: string[] = launch.sessionMessagePlan.members;

  const answers = new Map<string, any>();
  const bridge = {
    async request(_method: string, params: unknown) {
      const { requestId, decision } = params as { requestId: string; decision: { answer: string } };
      answers.set(requestId, JSON.parse(decision.answer));
      return { status: "result" as const, result: null };
    },
  };
  let requests = 0;
  /** A loopback of the worker, as the Hub routes it. */
  const ask = async (action: string, args: object) => {
    const requestId = `ask-${++requests}`;
    const request = { toolName: "__host_action__", args: { action, args } };
    const message = {
      method: "agent/approvalRequest",
      params: { sessionId: key.sessionId, requestId, request },
    };
    expect(answerHubBackground(bridge, message, handler.hostRun, handler.teams)).toBe(true);
    while (!answers.has(requestId)) await Bun.sleep(5);
    return answers.get(requestId);
  };
  const epoch = handler.teams.workerStarted(HUB_WORKER);
  const notice = (event: object, extra: object = {}) =>
    hubWorkerNotice(
      { jsonrpc: "2.0", method: "host/workOrder", params: { epoch, event }, ...extra },
      { inputs: handler },
    );
  const dispatch = (messageId: string, targetSessionId: string) => ({
    epoch,
    messageId,
    sourceRunId: "turn",
    targetSessionId,
    trigger: "user",
    allowed: members,
    received: [],
  });

  const { workspaceContext, sessionInputToken } = run.workerParams;
  const project = {
    projectId: workspaceContext.projectId,
    mainRootId: workspaceContext.sessionMainRootId,
  };
  const create = (sessionId: string, fields: object) => {
    const { state } = sessions.create(workspace, "fixture", "openai", sessionId);
    sessions.saveStateOrUpdateFields(state, {
      project,
      sessionV2CreatedAt: state.startedAt,
      ...fields,
    });
    return state;
  };
  /** The worker writes the input that created the lead, which confirms it. */
  const createLead = () => {
    create(key.sessionId, {
      workspaceProfile: "manager",
      sessionMessagePlan: launch.sessionMessagePlan,
    });
    appendFileSync(
      join(sessions.getStorageDir(), key.sessionId, "transcript.jsonl"),
      JSON.stringify({
        id: "turn",
        type: "message",
        data: { role: "user", content: "go", clientMessageId: "input", sessionInputToken },
      }) + "\n",
    );
  };
  return {
    ...{ root, sessions, handler, browser, call, read, leadRows, key, members },
    ...{ answers, ask, notice, dispatch, create, createLead },
  };
}

test("a Hub worker's dispatches are decided, followed and closed by the Hub's record", async () => {
  const f = await hubTeam();
  const { root, handler, read, leadRows, key, members, answers, ask, notice, dispatch } = f;
  // The worker asks before the Hub has confirmed the input that created the lead.
  const early = ask("session.workOrder", dispatch("m1", members[0]!));
  await Bun.sleep(30);
  expect(answers.size).toBe(0);
  f.createLead();
  expect(await early).toMatchObject({ ok: true, status: "accepted" });
  expect(await ask("session.workOrder", dispatch("m2", members[0]!))).toMatchObject({
    status: "refused",
    reason: "awaiting_reply",
  });
  expect(await ask("session.workOrder", dispatch("m3", members[1]!))).toMatchObject({
    status: "accepted",
  });

  const database = sqliteDriver()!(join(root, "data", "session-v2", "directory.sqlite"));
  cleanups.push(() => database.close());
  const orders = () =>
    database
      .all<{
        status: string;
        reason: string | null;
      }>("SELECT status, reason FROM work_orders ORDER BY messageId")
      .map(({ status, reason }) => reason ?? status);
  const record = () => read("session-v2/sessions/bots", { kind: "run", sessionId: key.sessionId });
  expect(await record()).toMatchObject({
    kind: "run",
    run: {
      phase: "working",
      members: [
        { profileName: "web", state: "queued" },
        { profileName: "qa", state: "queued" },
      ],
      orders: [{ messageId: "m3" }, { messageId: "m2", reason: "awaiting_reply" }, {}],
    },
  });
  await read("session-v2/sessions/subscribeDirectory", {});
  const started = {
    kind: "started",
    messageId: "m1",
    sourceSessionId: key.sessionId,
    targetSessionId: members[0],
    sourceRunId: "turn",
  };
  // Consumed even when it is malformed: no client may see a private frame.
  expect(notice(started, { id: 1 })).toBe(true);
  expect(notice({ kind: "unknown" })).toBe(true);
  expect(orders()).toEqual(["accepted", "awaiting_reply", "accepted"]);
  expect(notice(started)).toBe(true);
  expect(orders()).toEqual(["started", "awaiting_reply", "accepted"]);
  // An open browser hears about it at once, and reads the record again.
  const until = Date.now() + 3000;
  while (!leadRows() && Date.now() < until) await Bun.sleep(20);
  expect(leadRows()).toBe(1);
  expect((await record()).run.members[0]).toEqual({ profileName: "web", state: "running" });

  const received = [{ messageId: "m1", targetSessionId: members[0], status: "completed" }];
  const wake = await ask("session.backgroundRun", { permissionMode: "default", received });
  expect(wake).toMatchObject({
    ok: true,
    permissionMode: "default",
    team: { progress: { blocked: false, pending: ["m3"] } },
  });
  expect(wake.team.targets.map((target: { sessionId: string }) => target.sessionId)).toEqual(
    members,
  );
  await handler.teams.workerExited(HUB_WORKER);
  expect(orders()).toEqual(["worker_lost", "awaiting_reply", "worker_lost"]);
}, 20_000);

test("a Hub member that no host message bound takes part in replies and wakes without an order", async () => {
  const f = await hubTeam();
  const { root, sessions, call, key, members, ask, dispatch } = f;
  const [web, qa] = members as [string, string];
  f.createLead();
  expect(await ask("session.workOrder", dispatch("m1", qa))).toMatchObject({ status: "accepted" });

  const state = f.create(web, { workspaceProfile: "web" });
  const directory = new SessionV2Directory(
    join(root, "data", "session-v2"),
    sessions.getStorageDir(),
  );
  const { projectId, hostId } = key;
  try {
    const source = { origin: "hub" as const, runtime: "native" as const };
    expect(
      directory.register({ sessionId: web, projectId, createdAt: state.startedAt, source }),
    ).toBe(true);
    const meta = (teamId: string) =>
      expect(
        directory.updateMeta(
          { hostId, sessionId: web, operationId: teamId },
          { team: { id: teamId, role: "member" } },
          { principal: "synthetic", rootIds: [state.project!.mainRootId] },
        ),
      ).toMatchObject({ kind: "committed" });
    const teamId = sessions.readSessionState(key.sessionId)!.sessionMessagePlan!.teamId!;
    const wake = async () => {
      const received = [{ messageId: "m1", targetSessionId: qa, status: "completed" }];
      const answer = await ask("session.backgroundRun", { permissionMode: "default", received });
      return answer.team.targets.map((target: { sessionId: string }) => target.sessionId);
    };
    let input = 0;
    const reply = () => {
      const id = `reply-${++input}`;
      return call("session-v2/sessions/submitInput", {
        ...{ ...key, operationId: id, inputId: id, channel: "work" },
        input: { task: "继续", displayText: "继续", bot: { kind: "reply", teamId } },
      });
    };
    meta("team.other");
    expect(await wake()).toEqual([qa]);
    expect(reply().result.receipt).toMatchObject({ status: "rejected" });
    meta(teamId);
    expect(await wake()).toEqual(members);
    const targets = reply().run.workerParams.sessionMessageTargets;
    expect(targets.map((target: { sessionId: string }) => target.sessionId)).toEqual(members);
  } finally {
    directory.close();
  }
}, 20_000);
