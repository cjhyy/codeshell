import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import { sessionV3, type WorkOrderEvent } from "@cjhyy/code-shell-core/session-v2";
import {
  directoryMethods as methods,
  SessionDirectoryService,
  type DirectoryAuthority,
} from "./session-directory-service.js";
import {
  SessionDirectorySubscriptions,
  type DirectoryNotice,
} from "./session-directory-subscriptions.js";
import { SessionV2Directory } from "./session-v2-directory.js";
import { newWorkerEpoch } from "./session-work-orders.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const members = ["member-web", "member-qa"];
const names = ["manager", "web", "qa"];
const teamId = "team.example";
const epoch = newWorkerEpoch(1);

function fixture({ steps = true } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "team-run-")));
  const sessions = join(root, "sessions");
  const manager = new SessionManager(sessions);
  let time = 1000;
  const store = new SessionV2Directory(join(root, "v2"), sessions, undefined, () => time++);
  const { hostId } = store;
  const db = sqliteDriver()!(join(root, "v2", "directory.sqlite"));
  cleanups.push(() => {
    store.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const create = (sessionId: string, fields: object) => {
    const { state } = manager.create(root, "secret-model", "provider", sessionId);
    manager.saveStateOrUpdateFields(state, {
      project: { projectId: "a", mainRootId: "r" },
      ...fields,
    });
    expect(
      store.register({
        sessionId,
        projectId: "a",
        createdAt: state.startedAt,
        source: { origin: "desktop", runtime: "native" },
      }),
    ).toBe(true);
  };
  create("lead", {
    workspaceProfile: "manager",
    sessionBrief: "secret-guide",
    sessionMessagePlan: {
      teamId,
      members,
      group: {
        name: "Release",
        leadOnly: true,
        roster: names.map((profileName) => ({ profileName, label: profileName })),
        ...(steps && { steps: [["web"], ["qa"]] }),
      },
      ...(steps && { steps: [[members[0]], [members[1]]] }),
    },
  });
  const grants = { revoked: false, scope: "one", projects: ["a", "b"] };
  const hidden = new Set<string>();
  const auth: DirectoryAuthority = {
    principal: "mobile:phone",
    assertCurrent() {
      if (grants.revoked) throw Error("revoked");
    },
    projects: async (id) => ({
      ids: grants.projects.filter((project) => !id || project === id),
      scope: grants.scope,
    }),
    authorize: async () => undefined,
    present: async (row) =>
      hidden.has(row.sessionId)
        ? undefined
        : { ...row, defaults: { user: {} }, pendingApprovals: 0, pendingQuestions: 0 },
    async release() {},
  };
  let during = () => {};
  const service = new SessionDirectoryService({
    hostId: async () => hostId,
    project: async (id) => store.registeredProject(id) ?? null,
    request: async (command) => {
      const answer = store.directory.run(command);
      if (command.kind === "teamRun") during();
      return answer;
    },
    repair: async () => {},
  });
  const read = async (fields: object = {}) => {
    const answer = sessionV3[methods.bots].result.parse(
      await service.read(
        methods.bots,
        { kind: "run", hostId, projectId: "a", sessionId: "lead", ...fields },
        auth,
      ),
    );
    if (answer.kind !== "run") throw Error("Wrong answer");
    return answer;
  };
  const apply = (command: Parameters<typeof store.workOrders.apply>[0]) => {
    const { answer, changed } = store.workOrders.apply(command);
    void service.follow(changed);
    return answer;
  };
  let id = 0;
  const dispatch = (targetSessionId: string, fields: object = {}) => {
    const order = {
      messageId: `m${++id}`,
      toolCallId: `t${id}`,
      sourceRunId: "run-1",
      targetSessionId,
    };
    const request = { ...order, epoch, trigger: "user", allowed: members, received: [], ...fields };
    apply({ kind: "decide", sourceSessionId: "lead", request });
    return order;
  };
  const say = (order: ReturnType<typeof dispatch>, event: object) =>
    apply({
      kind: "observe",
      epoch,
      event: { ...order, sourceSessionId: "lead", ...event } as WorkOrderEvent,
    });
  const replied = () =>
    apply({ kind: "observe", epoch, event: { kind: "replied", sourceSessionId: "lead" } });
  const done = { kind: "finished", status: "completed", reported: true };
  const member = (index: number) =>
    create(members[index]!, {
      workspaceProfile: names[index + 1],
      sessionMessageTeamId: teamId,
    });
  return {
    ...{ root, sessions, store, db, hostId, service, auth, grants, hidden },
    ...{ create, read, dispatch, say, replied, done, member },
    while(act: () => void) {
      during = act;
    },
  };
}

test("one answer follows a round through its steps, and names members only by profile", async () => {
  const f = fixture();
  expect(await f.read()).toEqual({
    kind: "run",
    hostId: f.hostId,
    projectId: "a",
    sessionId: "lead",
    teamId,
    run: {
      version: 1,
      round: 1,
      phase: "idle",
      steps: { total: 2, finished: 0 },
      members: [
        { profileName: "web", state: "idle" },
        { profileName: "qa", state: "idle" },
      ],
      orders: [],
    },
  });
  const web = f.dispatch("member-web");
  f.dispatch("member-qa");
  f.dispatch("stranger-session");
  f.say(web, { kind: "started", targetRunId: "private-run" });
  const { run } = await f.read();
  expect(run).toMatchObject({
    phase: "working",
    steps: { finished: 0 },
    members: [{ state: "running" }, { state: "idle" }],
    orders: [
      { messageId: "m3", status: "refused" },
      { messageId: "m2", member: "qa", status: "refused", reason: "not_in_step" },
      { messageId: "m1", turnId: "run-1", toolCallId: "t1", member: "web", status: "started" },
    ],
  });
  expect(run!.orders[0]).not.toHaveProperty("member");
  f.say(web, { kind: "finished", status: "completed" });
  expect((await f.read()).run).toMatchObject({
    phase: "working",
    steps: { finished: 0 },
    members: [{ state: "finished" }, { state: "idle" }],
  });
  f.say(web, f.done);
  expect((await f.read()).run).toMatchObject({
    phase: "working",
    steps: { finished: 1 },
    members: [{ state: "reported" }, { state: "idle" }],
  });
  const qa = f.dispatch("member-qa");
  f.say(qa, f.done);
  expect((await f.read()).run).toMatchObject({ phase: "reports_complete", steps: { finished: 2 } });
  f.replied();
  const last = await f.read();
  expect(last.run).toMatchObject({ phase: "replied", orders: [{ step: 1 }, {}, {}, { step: 0 }] });
  const text = JSON.stringify(last);
  for (const secret of [...members, "stranger", "private-run", "secret", f.root, "pid"])
    expect(text).not.toContain(secret);
});

test("a member that asked its lead shows as waiting until the question is settled", async () => {
  const f = fixture({ steps: false });
  const web = f.dispatch("member-web");
  f.say(web, { kind: "started" });
  expect((await f.read()).run!.orders[0]).not.toHaveProperty("askedAt");
  f.say(web, { kind: "asked" });
  const { run } = await f.read();
  expect(run).toMatchObject({
    phase: "working",
    members: [{ state: "waiting" }, { state: "idle" }],
    orders: [{ messageId: "m1", status: "started", askedAt: expect.any(Number) }],
  });
  f.say(web, { kind: "answered" });
  const after = (await f.read()).run!;
  expect(after).toMatchObject({ version: run!.version + 1, members: [{ state: "running" }, {}] });
  expect(after.orders[0]).not.toHaveProperty("askedAt");
  // An older release can end the order and leave the question behind.
  f.say(web, { kind: "asked" });
  f.db.run("UPDATE work_orders SET status='completed', finishedAt=9", []);
  const ended = (await f.read()).run!;
  expect(ended.members[0]).toMatchObject({ state: "finished" });
  expect(ended.orders[0]).not.toHaveProperty("askedAt");
});

test("a lead without a record reads as null, not as an error", async () => {
  const f = fixture();
  f.db.run("DELETE FROM team_runs", []);
  expect(await f.read()).toMatchObject({ teamId, run: null });
  // A launch from before group chats had a public roster.
  f.create("old", { sessionMessagePlan: { teamId: "team.old", members } });
  expect(await f.read({ sessionId: "old" })).toMatchObject({ teamId: "team.old", run: null });
});

test("the record needs the same grants as the group, until the answer leaves", async () => {
  const f = fixture();
  f.dispatch("member-web");
  await expect(f.read({ projectId: "b" })).rejects.toMatchObject({ code: -32010 });
  await expect(f.read({ hostId: "another" })).rejects.toMatchObject({ code: -32010 });
  await expect(f.read({ sessionId: "member-web" })).rejects.toMatchObject({ code: -32010 });
  await expect(f.read({ relayFor: { teamId, sessionId: "member-web" } })).rejects.toMatchObject({
    code: -32602,
  });
  // Grants moved during the read: it starts over, and denies only what is gone.
  f.while(() => (f.grants.scope = "two"));
  expect((await f.read()).run).not.toBeNull();
  f.while(() => (f.grants.scope += "+"));
  await expect(f.read()).rejects.toMatchObject({ code: -32012 });
  f.while(() => Object.assign(f.grants, { scope: "three", projects: ["b"] }));
  await expect(f.read()).rejects.toMatchObject({ code: -32010 });
  f.grants.projects = ["a", "b"];
  f.member(1);
  f.while(() => {
    f.grants.scope = "four";
    f.hidden.add("member-qa");
  });
  expect((await f.read()).run!.members[1]!.state).toBe("unavailable");
  f.while(() => (f.grants.revoked = true));
  await expect(f.read()).rejects.toThrow("revoked");
  f.while(() => {});
  f.grants.revoked = false;
  expect((await f.read()).run).not.toBeNull();
  f.grants.projects = ["b"];
  await expect(f.read()).rejects.toMatchObject({ code: -32010 });
  f.grants.projects = ["a"];
  f.hidden.add("lead");
  await expect(f.read()).rejects.toMatchObject({ code: -32010 });
});

test("a member the reader may not see is unavailable, and nothing else is said", async () => {
  const f = fixture({ steps: false });
  const web = f.dispatch("member-web");
  const qa = f.dispatch("member-qa");
  // Between its start and its registration there is no Session to hide yet.
  mkdirSync(join(f.sessions, "member-web"));
  f.say(web, { kind: "started" });
  expect((await f.read()).run!.members[0]).toEqual({ profileName: "web", state: "running" });
  rmdirSync(join(f.sessions, "member-web"));
  f.member(0);
  f.say(web, { kind: "finished", status: "failed", reason: "run_failed" });
  expect((await f.read()).run!.members[0]).toEqual({ profileName: "web", state: "failed" });
  f.hidden.add("member-web");
  const { run } = await f.read();
  expect(run!.members).toEqual([
    { profileName: "web", state: "unavailable" },
    { profileName: "qa", state: "queued" },
  ]);
  expect(run!.orders.map(({ messageId }) => messageId)).toEqual([qa.messageId]);
  expect(run).not.toHaveProperty("steps");
});

test("orders come in bounded pages, the current round first", async () => {
  const f = fixture({ steps: false });
  for (let i = 0; i < 130; i++) f.say(f.dispatch("member-web"), f.done);
  f.replied();
  for (let i = 0; i < 90; i++) f.say(f.dispatch("member-qa", { sourceRunId: "run-2" }), f.done);
  const { run: first } = await f.read();
  expect(first).toMatchObject({ round: 2, before: first!.orders.at(-1)!.messageId });
  expect(first!.orders.map(({ round }) => round)).toEqual([
    ...Array(90).fill(2),
    ...Array(110).fill(1),
  ]);
  // A new order does not move the cursor.
  f.dispatch("member-web", { sourceRunId: "run-3" });
  const { run: rest } = await f.read({ before: first!.before });
  expect(rest!.orders).toHaveLength(20);
  expect(rest).not.toHaveProperty("before");
  const ids = [...first!.orders, ...rest!.orders].map(({ messageId }) => messageId);
  expect(ids).toEqual(Array.from({ length: 220 }, (_, index) => `m${220 - index}`));
  await expect(f.read({ before: "unknown" })).rejects.toMatchObject({ code: -32602 });
});

test("a changed record sends its lead's row once, and nobody else's", async () => {
  const f = fixture();
  f.member(0);
  const notices: DirectoryNotice[] = [];
  const watch = new SessionDirectorySubscriptions({
    hostId: f.hostId,
    interval: 60_000,
    current: () => true,
    snapshot: (project) => f.service.snapshot(f.auth, project),
    send: (notice) => !!notices.push(notice),
  });
  cleanups.push(() => watch.close());
  await watch.handle(methods.subscribe, { hostId: f.hostId, projectId: "a" });
  const web = f.dispatch("member-web");
  f.say(web, { kind: "queued" });
  // Announced by the change itself, without the periodic pass.
  const until = Date.now() + 5000;
  while (!notices.length && Date.now() < until) await Bun.sleep(20);
  await watch.flush(true);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({
    method: "session-v2/session/upserted",
    params: { n: 1, session: { sessionId: "lead" } },
  });
  expect(JSON.stringify(notices)).not.toMatch(/member-web|ersions|m1/);
  // A late event without news changes nothing.
  f.say(web, { kind: "queued" });
  await watch.flush(true);
  expect(notices).toHaveLength(1);
  f.say(web, { kind: "started" });
  await watch.flush(true);
  expect(notices).toHaveLength(2);
});
