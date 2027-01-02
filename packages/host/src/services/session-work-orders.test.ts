import { afterEach, expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { saveWorkspaceProfile } from "@cjhyy/code-shell-core/internal";
import { sqliteDriver } from "@cjhyy/code-shell-core/internal/storage";
import type {
  WorkOrderChange,
  WorkOrderEvent,
  WorkOrderRequest,
} from "@cjhyy/code-shell-core/session-v2";
import {
  directoryMethods as methods,
  SessionDirectoryService,
  type DirectoryAuthority,
} from "./session-directory-service.js";
import { SessionV2Directory } from "./session-v2-directory.js";
import { newWorkerEpoch } from "./session-work-orders.js";
import { TeamWorkOrders } from "./team-work-orders.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const members = ["member-web", "member-qa", "member-ops"];
const epoch = newWorkerEpoch(1);

const slot = "s-bot-00000000-0000-4000-8000-000000000001";
function fixture({
  steps = true,
  register = true,
  leadOnly = false,
  reserve = [] as string[],
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "work-orders-")));
  const sessions = join(root, "sessions");
  const path = join(root, "v2");
  const home = process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME = join(root, "home");
  const names = ["manager", "web", "qa", "ops"];
  for (const name of names) saveWorkspaceProfile({ name, label: name, basePreset: "general" });
  const manager = new SessionManager(sessions);
  let time = 1000;
  const open = () => new SessionV2Directory(path, sessions, undefined, () => time++);
  let store = open();
  const db = sqliteDriver()!(join(path, "directory.sqlite"));
  cleanups.push(() => {
    store.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
    if (home === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = home;
  });
  const create = (sessionId: string, fields: object) => {
    const { state } = manager.create(root, "model", "provider", sessionId);
    manager.saveStateOrUpdateFields(state, {
      project: { projectId: "a", mainRootId: "r" },
      ...fields,
    });
    return () =>
      store.register({
        sessionId,
        projectId: "a",
        createdAt: state.startedAt,
        source: { origin: "desktop", runtime: "native" },
      });
  };
  const plan = {
    teamId: "team.example",
    ...(reserve.length && { inviteSlots: reserve }),
    members,
    group: {
      name: "Release",
      roster: names.map((name) => ({ profileName: name, label: name.toUpperCase() })),
      ...(steps && { steps: [["web", "qa"], ["ops"]] }),
      ...(leadOnly && { leadOnly }),
    },
    ...(steps && { steps: [members.slice(0, 2), members.slice(2)] }),
  };
  const registerLead = create("lead", { workspaceProfile: "manager", sessionMessagePlan: plan });
  if (register) expect(registerLead()).toBe(true);
  let id = 0;
  const request = (
    targetSessionId: string,
    fields: Partial<WorkOrderRequest> = {},
  ): WorkOrderRequest => ({
    epoch,
    messageId: `m${++id}`,
    toolCallId: `t${id}`,
    sourceRunId: "run-1",
    targetSessionId,
    trigger: "user",
    allowed: members,
    received: [],
    ...fields,
  });
  const decide = (value: unknown, sourceSessionId = "lead") =>
    store.workOrders.run({ kind: "decide", sourceSessionId, request: value });
  const observe = (event: WorkOrderEvent | object, from = epoch) =>
    store.workOrders.run({ kind: "observe", epoch: from, event });
  /** What the worker says about one order. */
  const say = (asked: WorkOrderRequest, event: object, from = epoch) => {
    const { messageId, toolCallId, sourceRunId, targetSessionId } = asked;
    observe(
      { messageId, toolCallId, sourceRunId, targetSessionId, sourceSessionId: "lead", ...event },
      from,
    );
  };
  const order = ({ messageId }: { messageId: string }) =>
    db.get<Record<string, unknown>>("SELECT * FROM work_orders WHERE messageId=?", [messageId]);
  const team = () => db.get<Record<string, unknown>>("SELECT * FROM team_runs");
  /** Since when a member waits for its lead, by order. */
  const questions = () =>
    db.all<{ messageId: string; askedAt: number }>("SELECT * FROM work_order_questions");
  const count = (table: string) => db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)!.n;
  const report = (asked: WorkOrderRequest, status = "completed", reason?: string) => ({
    messageId: asked.messageId,
    targetSessionId: asked.targetSessionId,
    status,
    ...(reason && { reason }),
  });
  /** Accepted, run and received. */
  const complete = (targetSessionId: string, fields: Partial<WorkOrderRequest> = {}) => {
    const asked = request(targetSessionId, fields);
    expect(decide(asked)).toMatchObject({ status: "accepted" });
    say(asked, { kind: "finished", status: "completed" });
    observe({ kind: "reported", sourceSessionId: "lead", reports: [report(asked)] });
    return asked;
  };
  return {
    ...{ request, decide, observe, say, order, team, count, report, complete, create },
    ...{
      questions,
      registerLead,
      sessions,
      db,
      plan,
      manager,
      file: join(path, "directory.sqlite"),
    },
    get store() {
      return store;
    },
    reopen(between = () => {}) {
      store.close();
      between();
      store = open();
    },
  };
}

test("only a confirmed, reserved member of the current free team can take the next order", () => {
  const f = fixture({ steps: false, leadOnly: true, reserve: [slot] });
  saveWorkspaceProfile({ name: "audit", label: "Audit", basePreset: "general" });
  const fields = { invitedProfile: "audit", allowed: [...members, slot] };
  expect(f.decide(f.request(slot, fields))).toMatchObject({ status: "refused" });
  expect(f.count("team_run_members")).toBe(4);
  const lead = f.manager.readSessionState("lead")!;
  expect(
    f.manager.saveStateOrUpdateFields(lead, {
      sessionMessagePlan: {
        ...f.plan,
        inviteSlots: [],
        members: fields.allowed,
        group: {
          ...f.plan.group,
          roster: [...f.plan.group.roster, { profileName: "audit", label: "Audit" }],
        },
      },
    }),
  ).toBe(true);
  expect(f.decide(f.request(slot, { ...fields, invitedProfile: "ops" }))).toMatchObject({
    status: "refused",
  });
  const asked = f.request(slot, { ...fields, trigger: "wake" });
  expect(f.decide(asked)).toMatchObject({ status: "accepted" });
  expect(f.count("team_run_members")).toBe(5);
  f.reopen();
  expect(f.decide(asked)).toMatchObject({ status: "accepted" });
  expect(f.count("team_run_members")).toBe(5);
});

test("a confirmed member whose first order never reached the Host joins on a later turn", () => {
  const second = "s-bot-00000000-0000-4000-8000-000000000002";
  const f = fixture({ steps: false, leadOnly: true, reserve: [slot, second] });
  for (const name of ["audit", "legal"])
    saveWorkspaceProfile({ name, label: name, basePreset: "general" });
  const everyone = [...members, slot, second];
  const invited = (names: string[], ids = everyone.slice(0, members.length + names.length)) =>
    expect(
      f.manager.saveStateOrUpdateFields(f.manager.readSessionState("lead")!, {
        sessionMessagePlan: {
          ...f.plan,
          members: ids,
          inviteSlots: everyone.slice(ids.length),
          group: {
            ...f.plan.group,
            roster: [
              ...f.plan.group.roster,
              ...names.map((name) => ({ profileName: name, label: name })),
            ],
          },
        },
      }),
    ).toBe(true);
  const ask = (target: string, invitedProfile: string, fields = {}) =>
    f.decide(
      f.request(target, { sourceRunId: "run-2", allowed: everyone, invitedProfile, ...fields }),
    );

  // The turn is stopped while its question is out, so the order is buried first.
  invited(["audit"]);
  const lost = f.request(slot, { allowed: [...members, slot], invitedProfile: "audit" });
  f.say(lost, { kind: "finished", status: "cancelled", reason: "source_cancelled" });
  expect(f.decide(lost)).toBeUndefined();
  expect(f.count("team_run_members")).toBe(4);

  // Nor does the first order of a second one. Both wait in the plan.
  invited(["audit", "legal"]);
  for (const [target, profile, fields] of [
    [slot, "legal", {}],
    [second, "audit", {}],
    ["stranger", "audit", { allowed: [...everyone, "stranger"] }],
    [second, "legal", { allowed: everyone.slice(0, -1) }],
  ] as const)
    expect(ask(target, profile, fields)).toMatchObject({ status: "refused" });
  // The plan alone admits nobody. The lead has to say whom it means.
  expect(f.decide(f.request(slot, { sourceRunId: "run-2", allowed: everyone }))).toMatchObject({
    reason: "outside_team",
  });
  // A plan cannot name an address that was never reserved for this lead.
  invited(["audit", "legal"], [...members, "stranger", second]);
  expect(ask(second, "legal")).toMatchObject({ reason: "outside_team" });
  expect(f.count("team_run_members")).toBe(4);

  invited(["audit", "legal"]);
  // This input names only the later one. The other one joins its place, unaddressed.
  const allowed = [...members, second];
  expect(ask(second, "legal", { allowed })).toMatchObject({ status: "accepted" });
  expect(
    f.db.all(
      "SELECT position, memberId, profileName FROM team_run_members WHERE position>3 ORDER BY position",
    ),
  ).toEqual([
    { position: 4, memberId: slot, profileName: "audit" },
    { position: 5, memberId: second, profileName: "legal" },
  ] as never);
  expect(ask(slot, "audit", { trigger: "wake" })).toMatchObject({ reason: "not_allowed" });
  expect(ask(slot, "audit")).toMatchObject({ status: "accepted" });
  expect(f.count("team_run_members")).toBe(6);
});

test("the lead's first registration records its team, and nothing else does", () => {
  const f = fixture();
  expect(f.team()).toMatchObject({
    teamId: "team.example",
    sessionId: "lead",
    projectId: "a",
    round: 1,
    allowedJson: null,
    repliedAt: null,
  });
  expect(
    f.db.all("SELECT position, memberId, profileName FROM team_run_members ORDER BY position"),
  ).toEqual(
    [
      ["lead", "manager"],
      ["member-web", "web"],
      ["member-qa", "qa"],
      ["member-ops", "ops"],
    ].map(([memberId, profileName], position) => ({ position, memberId, profileName })) as never,
  );
  // A copy carries the same team id in its files. It is not a second lead.
  f.create("copy", { workspaceProfile: "manager", sessionMessagePlan: f.plan })();
  expect(f.count("team_runs")).toBe(1);
  expect(f.decide(f.request("member-web"), "copy")).toMatchObject({ reason: "team_unverified" });
  f.reopen();
  expect(f.count("team_runs")).toBe(1);
  expect(f.decide(f.request("member-web"), "stranger")).toBe("unregistered");
});

test("parallel dispatches to one member succeed once", () => {
  const f = fixture();
  const asked = [f.request("member-web"), f.request("member-web"), f.request("member-qa")];
  const answers = asked.map((value) => f.decide(value));
  expect(answers).toMatchObject([
    { status: "accepted", step: 0, progress: { unassigned: 1, pending: ["m1"] } },
    { status: "refused", reason: "already_sent", step: 0 },
    { status: "accepted", step: 0, progress: { unassigned: 0, pending: ["m1", "m3"] } },
  ]);
  expect(asked.map((value) => f.order(value)?.status)).toEqual(["accepted", "refused", "accepted"]);
  expect(f.order(asked[0]!)).toMatchObject({
    issuer: "team_lead",
    toolCallId: "t1",
    sourceRunId: "run-1",
    round: 1,
    workerEpoch: epoch,
  });
});

test("one id has one answer, and never a second content", () => {
  const f = fixture();
  const asked = f.request("member-web");
  const first = f.decide(asked);
  expect(f.decide(asked)).toEqual(first);
  f.say(asked, { kind: "queued" });
  expect(f.decide(asked)).toMatchObject({ status: "accepted", step: 0 });
  expect(f.decide({ ...asked, targetSessionId: "member-qa" })).toBeUndefined();
  expect(f.decide({ ...asked, sourceRunId: "run-2" })).toBeUndefined();
  const refused = f.request("member-ops");
  expect(f.decide(refused)).toMatchObject({ status: "refused", reason: "not_in_step" });
  expect(f.decide(refused)).toMatchObject({ status: "refused", reason: "not_in_step" });
  expect(f.count("work_orders")).toBe(2);
  expect(f.decide({ ...f.request("member-qa"), extra: true })).toBeUndefined();
});

test("events only move an order forward, whatever order they arrive in", () => {
  const f = fixture();
  const asked = f.request("member-web");
  f.decide(asked);
  f.say(asked, { kind: "started", targetRunId: "target-run" });
  const started = f.order(asked)!;
  f.say(asked, { kind: "queued" });
  expect(f.order(asked)).toMatchObject({ status: "started", startedAt: started.startedAt });
  expect(f.order(asked)!.queuedAt).not.toBeNull();
  f.say(asked, { kind: "finished", status: "failed", reason: "run_failed" });
  const ended = f.order(asked);
  const { version } = f.team()!;
  for (const event of [
    { kind: "finished", status: "failed", reason: "run_failed" },
    { kind: "finished", status: "completed" },
    { kind: "queued" },
    { kind: "refused", reason: "member_unavailable" },
  ])
    f.say(asked, event);
  expect(f.order(asked)).toEqual(ended);
  expect(f.team()!.version).toBe(version);
  expect(ended).toMatchObject({ targetRunId: "target-run", reason: "run_failed" });
});

test("a started order records since when its member waits for the lead", () => {
  const f = fixture();
  const asked = f.request("member-web");
  f.decide(asked);
  const version = () => f.team()!.version as number;
  const moves = (event: object, by: number, from = epoch) => {
    const before = version();
    f.say(asked, event, from);
    expect(version() - before).toBe(by);
  };
  moves({ kind: "asked" }, 0);
  f.say(asked, { kind: "queued" });
  moves({ kind: "asked" }, 0);
  expect(f.questions()).toEqual([]);
  f.say(asked, { kind: "started" });
  moves({ kind: "answered" }, 0);
  moves({ kind: "asked" }, 0, newWorkerEpoch(1));
  moves({ kind: "asked", sourceSessionId: "member-qa" }, 0);
  moves({ kind: "asked", text: "secret" }, 0);
  expect(f.questions()).toEqual([]);
  moves({ kind: "asked" }, 1);
  const open = f.questions();
  expect(open).toEqual([{ messageId: asked.messageId, askedAt: expect.any(Number) }]);
  // Told twice, or about something else: the member has waited since the first time.
  moves({ kind: "asked" }, 0);
  f.say(asked, { kind: "queued" });
  f.say(asked, { kind: "started", targetRunId: "target-run" });
  moves({ kind: "answered" }, 0, newWorkerEpoch(1));
  expect(f.questions()).toEqual(open);
  expect(f.order(asked)).toMatchObject({ status: "started", finishedAt: null });
  moves({ kind: "answered" }, 1);
  moves({ kind: "answered" }, 0);
  expect(f.questions()).toEqual([]);
  moves({ kind: "asked" }, 1);
  expect(f.questions()).toHaveLength(1);
});

test("nobody waits for a lead on an order that ended", () => {
  const ends: [
    name: string,
    end: (f: ReturnType<typeof fixture>, asked: WorkOrderRequest) => void,
  ][] = [
    ["finished", (f, asked) => f.say(asked, { kind: "finished", status: "completed" })],
    [
      "stopped",
      (f, asked) => f.say(asked, { kind: "finished", status: "cancelled", reason: "stopped" }),
    ],
    [
      "reported first",
      (f, asked) =>
        f.observe({ kind: "reported", sourceSessionId: "lead", reports: [f.report(asked)] }),
    ],
    ["worker gone", (f) => f.store.workOrders.run({ kind: "workerExited", epoch })],
  ];
  for (const [name, end] of ends) {
    const f = fixture();
    const asked = f.request("member-web");
    f.decide(asked);
    f.say(asked, { kind: "started" });
    f.say(asked, { kind: "asked" });
    expect(f.questions(), name).toHaveLength(1);
    const before = f.team()!.version as number;
    end(f, asked);
    expect(f.questions(), name).toEqual([]);
    expect(f.team()!.version, name).toBe(before + 1);
    f.say(asked, { kind: "asked" });
    f.say(asked, { kind: "answered" });
    expect(f.questions(), name).toEqual([]);
    expect(f.team()!.version, name).toBe(before + 1);
  }
});

test("a Host start closes the questions of a dead Host, and keeps a living one's", () => {
  const f = fixture();
  const dead = JSON.stringify({ ...JSON.parse(epoch), pid: 2 ** 22 + 12345 });
  const web = f.request("member-web", { epoch: dead });
  const qa = f.request("member-qa");
  for (const [asked, from] of [
    [web, dead],
    [qa, epoch],
  ] as const) {
    f.decide(asked);
    f.say(asked, { kind: "started" }, from);
    f.say(asked, { kind: "asked" }, from);
  }
  expect(f.questions()).toHaveLength(2);
  f.reopen();
  expect(f.order(web)).toMatchObject({ reason: "worker_lost" });
  expect(f.questions()).toMatchObject([{ messageId: qa.messageId }]);
});

test("a directory from the release before questions opens with its orders, and that release still writes", () => {
  const f = fixture();
  const asked = f.request("member-web");
  f.decide(asked);
  f.say(asked, { kind: "started" });
  const before = f.order(asked);
  f.reopen(() => f.db.exec("DROP TABLE work_order_questions"));
  expect(f.order(asked)).toEqual(before);
  f.say(asked, { kind: "asked" });
  expect(f.questions()).toHaveLength(1);
  // It inserts by position, and ends an order without knowing of its question.
  f.db.run(
    "INSERT INTO work_orders VALUES (?,'team_lead','lead','run-1',NULL,'member-qa',NULL,'team.example',1,0,'started',NULL,?,1,NULL,1,NULL,NULL)",
    ["from-before", epoch],
  );
  f.db.run("UPDATE work_orders SET status='completed', finishedAt=9 WHERE messageId=?", [
    asked.messageId,
  ]);
  f.say(asked, { kind: "asked" });
  f.say(asked, { kind: "answered" });
  expect(f.order(asked)).toMatchObject({ status: "completed", finishedAt: 9 });
});

test("an event must name the order exactly as it was accepted", () => {
  const f = fixture();
  const asked = f.request("member-web");
  f.decide(asked);
  f.say({ ...asked, targetSessionId: "member-qa" }, { kind: "queued" });
  f.say(asked, { kind: "queued", sourceSessionId: "member-qa" });
  f.say(asked, { kind: "queued" }, newWorkerEpoch(1));
  f.say(asked, { kind: "queued", text: "secret" });
  f.observe({
    kind: "reported",
    sourceSessionId: "member-qa",
    reports: [f.report(asked)],
  });
  expect(f.order(asked)).toMatchObject({ status: "accepted", queuedAt: null });
});

test("steps advance on received results, and the next input opens a round", () => {
  const f = fixture();
  f.complete("member-web");
  const qa = f.request("member-qa");
  f.decide(qa);
  f.say(qa, { kind: "finished", status: "completed" });
  expect(f.decide(f.request("member-ops"))).toMatchObject({ reason: "not_in_step" });
  // The next dispatch brings the receipt again, in case the event was lost.
  const ops = f.request("member-ops", { received: [f.report(qa)] as never });
  expect(f.decide(ops)).toMatchObject({ status: "accepted", step: 1, progress: { finished: 1 } });
  f.observe({ kind: "replied", sourceSessionId: "lead" });
  expect(f.team()!.repliedAt).toBeNull();
  f.say(ops, { kind: "finished", status: "completed", reported: true });
  expect(f.decide(f.request("member-web"))).toMatchObject({ reason: "steps_finished" });
  f.observe({ kind: "replied", sourceSessionId: "lead" });
  expect(f.team()!.repliedAt).not.toBeNull();
  const next = f.request("member-web", { sourceRunId: "run-2" });
  expect(f.decide(next)).toMatchObject({ status: "accepted", step: 0 });
  expect(f.team()).toMatchObject({ round: 2, repliedAt: null });
  expect(f.order(next)).toMatchObject({ round: 2 });
});

test("a lost worker blocks the round, and its real result corrects that once", () => {
  const f = fixture();
  f.complete("member-web");
  const qa = f.request("member-qa");
  f.decide(qa);
  f.say(qa, { kind: "started" });
  f.store.workOrders.run({ kind: "workerExited", epoch: newWorkerEpoch(1) });
  expect(f.order(qa)).toMatchObject({ status: "started" });
  f.store.workOrders.run({ kind: "workerExited", epoch });
  expect(f.order(qa)).toMatchObject({ status: "failed", reason: "worker_lost" });
  const wake = { sourceRunId: "wake", trigger: "wake" as const };
  expect(f.decide(f.request("member-ops", wake))).toMatchObject({ reason: "round_blocked" });
  // The reply was stored before the worker died, and a later one delivers it.
  const received = [f.report(qa)];
  expect(f.store.workOrders.run({ kind: "wake", sessionId: "lead", received })).toMatchObject({
    progress: { finished: 1, total: 2, unassigned: 1, pending: [], blocked: false },
    targets: members.map((sessionId, at) => ({
      sessionId,
      title: ["WEB", "QA", "OPS"][at],
      workspaceProfile: ["web", "qa", "ops"][at],
    })),
  });
  expect(f.order(qa)).toMatchObject({ reason: "worker_lost", reportedAt: null });
  const ops = f.request("member-ops", { ...wake, received: received as never });
  expect(f.decide(ops)).toMatchObject({ status: "accepted", step: 1 });
  expect(f.order(qa)).toMatchObject({ status: "completed", reason: null });
  f.observe({
    kind: "reported",
    sourceSessionId: "lead",
    reports: [f.report(qa, "failed", "run_failed")],
  });
  expect(f.order(qa)).toMatchObject({ status: "completed" });
});

test("a lead-only step holds its first good reply until the last one, or until a member is lost", () => {
  const f = fixture({ leadOnly: true });
  const [web, qa] = [f.request("member-web"), f.request("member-qa")];
  f.decide(web);
  const wake = (...received: object[]) =>
    f.store.workOrders.run({ kind: "wake", sessionId: "lead", received });
  expect(wake(f.report(web))).not.toHaveProperty("wait");
  f.decide(qa);
  expect(wake(f.report(web))).toMatchObject({ wait: true, progress: { pending: [qa.messageId] } });
  // Only asked: the lead has received nothing yet, also after a Host restart.
  f.reopen();
  expect(f.order(web)).toMatchObject({ reportedAt: null });
  expect(wake(f.report(web))).toMatchObject({ wait: true });
  expect(wake(f.report(web), f.report(qa))).not.toHaveProperty("wait");
  expect(wake(f.report(web), f.report(qa))).toMatchObject({ progress: { finished: 1 } });
  f.store.workOrders.run({ kind: "workerExited", epoch });
  expect(wake(f.report(web))).toBeUndefined();
});

test("a Host start closes what a dead Host left open, and nothing a living one owns", () => {
  const f = fixture();
  const dead = JSON.stringify({ ...JSON.parse(epoch), pid: 2 ** 22 + 12345 });
  const web = f.request("member-web", { epoch: dead });
  const qa = f.request("member-qa");
  f.decide(web);
  f.decide(qa);
  f.reopen();
  expect(f.order(web)).toMatchObject({ status: "failed", reason: "worker_lost" });
  expect(f.order(qa)).toMatchObject({ status: "accepted" });
});

test("a wake never widens whom the last input allowed", () => {
  const f = fixture({ steps: false });
  f.complete("member-web", { allowed: ["member-web", "member-qa"] });
  f.observe({ kind: "scope", sourceSessionId: "lead", allowed: ["member-qa", "member-ops"] });
  const wake = { sourceRunId: "wake", trigger: "wake" as const };
  expect(f.decide(f.request("member-ops", wake))).toMatchObject({ reason: "not_allowed" });
  const qa = f.request("member-qa", wake);
  expect(f.decide(qa)).toMatchObject({ status: "accepted" });
  const received = [f.report(qa)];
  expect(f.store.workOrders.run({ kind: "wake", sessionId: "lead", received })).toMatchObject({
    targets: [{ sessionId: "member-qa" }],
  });
  expect(f.store.workOrders.run({ kind: "wake", sessionId: "lead", received: [] })).toBeUndefined();
});

/** A team whose web and qa members the user opened in private chats before any
 * order, so no host message ever bound them. */
function privateFirst({ leadFirst = false, reserve = [] as string[] } = {}) {
  const f = fixture({ steps: false, leadOnly: true, register: leadFirst, reserve });
  const { hostId, directory } = f.store;
  let op = 0;
  const meta = (
    sessionId: string,
    patch: { team?: { id: string; role: "lead" | "member" } | null; archived?: boolean },
  ) =>
    expect(
      f.store.updateMeta({ hostId, sessionId, operationId: `op${++op}` }, patch, {
        principal: "desktop",
        rootIds: ["r"],
      }),
    ).toMatchObject({ kind: "committed" });
  const open = (sessionId: string, fields: object) => {
    expect(f.create(sessionId, fields)()).toBe(true);
    meta(sessionId, { team: { id: "team.example", role: "member" } });
  };
  open("member-web", { workspaceProfile: "web" });
  open("member-qa", { workspaceProfile: "qa" });
  if (!leadFirst) expect(f.registerLead()).toBe(true);
  const hidden = new Set<string>();
  /** The run of each waiting request, as the worker announced it to this Host. */
  const waiting: Record<string, string | undefined> = {};
  const auth: DirectoryAuthority = {
    principal: "desktop",
    assertCurrent() {},
    projects: async () => ({ ids: ["a"], scope: "one" }),
    authorize: async () => undefined,
    present: async (row) =>
      hidden.has(row.sessionId)
        ? undefined
        : { ...row, defaults: { user: {} }, pendingApprovals: 0, pendingQuestions: 0 },
    async release() {},
  };
  const service = new SessionDirectoryService({
    hostId: async () => hostId,
    project: async (id) => f.store.registeredProject(id) ?? null,
    request: async (command) => directory.run(command),
    repair: async () => {},
    waitingRun: (sessionId, requestId) => waiting[`${sessionId}/${requestId}`],
  });
  /** Whom a user's next message in the group reaches. */
  const send = async (text: string) => {
    const turn = {
      ...{ projectId: "a", sessionId: "lead", workspaceRoot: "/work", creating: false, text },
      choice: { kind: "reply", teamId: "team.example" },
    };
    const { sessionMessageTargets } = await service.botTurn(auth, turn);
    return sessionMessageTargets?.map(({ sessionId }) => sessionId);
  };
  const relay = (sessionId: string, requestId?: string, teamId = "team.example") =>
    service.read(
      methods.bots,
      {
        ...{ kind: "group", hostId, projectId: "a", sessionId: "lead" },
        relayFor: { sessionId, teamId, requestId },
      },
      auth,
    );
  const available = (sessionId: string) => {
    const group = directory.run({ kind: "botGroup", projectId: "a", sessionId: "lead" });
    if (group.kind !== "botGroup") throw Error("Wrong answer");
    return group.conversation!.peers.find(({ id }) => id === sessionId)!.available;
  };
  const change = (sessionId: string, fields: object) => {
    const state = f.manager.readSessionState(sessionId)!;
    expect(f.manager.saveStateOrUpdateFields(state, fields)).toBe(true);
  };
  return { ...f, meta, open, hidden, waiting, send, relay, available, change };
}

test.each([false, true])(
  "a member opened in a private chat first is part of every turn, without an order (lead registered first: %s)",
  async (leadFirst) => {
    const f = privateFirst({ leadFirst });
    expect(f.count("work_orders")).toBe(0);
    expect(f.available("member-web")).toBe(true);
    expect(await f.send("继续")).toEqual(members);

    // Only qa has an order. Its report may still lead to one for web.
    const qa = f.request("member-qa");
    expect(f.decide(qa)).toMatchObject({ status: "accepted" });
    f.say(qa, { kind: "finished", status: "completed" });
    expect(
      f.store.workOrders.run({ kind: "wake", sessionId: "lead", received: [f.report(qa)] }),
    ).toMatchObject({ targets: members.map((sessionId) => ({ sessionId })) });

    // The caller must still see each member.
    f.hidden.add("member-web");
    await expect(f.send("继续")).rejects.toThrow();
  },
);

/** The member's run for an order, as `session_started` names it. */
const started = (targetRunId: string) => ({ kind: "started", targetRunId });
const group = { kind: "group", teamId: "team.example", unavailable: [] };

test("a request is relayed for the assignment's run, bound or not, and for no other run", async () => {
  const f = privateFirst();
  const asked = f.request("member-web");
  f.decide(asked);
  f.say(asked, started("run-web"));
  f.waiting["member-web/assigned"] = "run-web";
  f.waiting["member-web/private"] = "run-private";
  f.waiting["member-web/unnamed"] = undefined;
  for (const binding of [undefined, "team.example"]) {
    if (binding) f.change("member-web", { sessionMessageTeamId: binding });
    expect(await f.relay("member-web", "assigned")).toMatchObject(group);
    // A turn of its own, a run its worker did not name, and no such request.
    for (const requestId of ["private", "unnamed", "missing"])
      await expect(f.relay("member-web", requestId)).rejects.toThrow();
  }
  // The same request id or run on another member proves nothing.
  await expect(f.relay("member-qa", "assigned")).rejects.toThrow();
  f.waiting["member-qa/assigned"] = "run-web";
  await expect(f.relay("member-qa", "assigned")).rejects.toThrow();
  // It is this team's, and the member must still be one the caller may see.
  await expect(f.relay("member-web", "assigned", "team.other")).rejects.toThrow();
  f.hidden.add("member-web");
  await expect(f.relay("member-web", "assigned")).rejects.toThrow();
  f.hidden.clear();
  // The request can outlive its run's own turn, as one of a sub-agent does.
  f.say(asked, { kind: "finished", status: "completed" });
  expect(await f.relay("member-web", "assigned")).toMatchObject(group);
});

test("an assignment that waited for the member's own turn is relayed from its start on", async () => {
  const f = privateFirst();
  const asked = f.request("member-web");
  f.decide(asked);
  f.say(asked, { kind: "queued" });
  f.waiting["member-web/r"] = "run-web";
  await expect(f.relay("member-web", "r")).rejects.toThrow();
  f.say(asked, started("run-web"));
  expect(await f.relay("member-web", "r")).toMatchObject(group);
});

test("only an order of this lead's present registration is relayed", async () => {
  const f = privateFirst();
  f.waiting["member-web/r"] = "run-web";
  // Mimi sent this one. Nobody's lead did.
  const direct = { issuer: "mimi" as const, messageId: "direct" };
  f.store.workOrders.direct({
    ...{ kind: "open", ...direct, sourceSessionId: "lead", targetSessionId: "member-web" },
  });
  f.store.workOrders.direct({
    ...{ kind: "advance", ...direct, targetSessionId: "member-web" },
    change: { kind: "started", targetRunId: "run-web" } as WorkOrderChange,
  });
  expect(f.order(direct)).toMatchObject({ targetRunId: "run-web" });
  await expect(f.relay("member-web", "r")).rejects.toThrow();

  const asked = f.request("member-web");
  f.decide(asked);
  f.say(asked, started("run-web"));
  expect(await f.relay("member-web", "r")).toMatchObject(group);
  // Another team's order for the same run.
  f.db.run("UPDATE work_orders SET teamId='team.other' WHERE messageId=?", [asked.messageId]);
  await expect(f.relay("member-web", "r")).rejects.toThrow();
  f.db.run("UPDATE work_orders SET teamId='team.example' WHERE messageId=?", [asked.messageId]);
  // The record belongs to an earlier registration of the lead.
  f.db.run("UPDATE team_runs SET incarnation='earlier'", []);
  await expect(f.relay("member-web", "r")).rejects.toThrow();
});

test("a lead's chat may ask for a member's waiting requests without naming one", async () => {
  const f = privateFirst();
  expect(await f.relay("member-web")).toMatchObject(group);
  await expect(f.relay("member-ops")).rejects.toThrow();
});

test("an invited member opened in a private chat first can still take its first order", () => {
  const f = privateFirst({ reserve: [slot] });
  saveWorkspaceProfile({ name: "audit", label: "Audit", basePreset: "general" });
  const allowed = [...members, slot];
  f.change("lead", {
    sessionMessagePlan: {
      ...f.plan,
      inviteSlots: [],
      members: allowed,
      group: {
        ...f.plan.group,
        roster: [...f.plan.group.roster, { profileName: "audit", label: "Audit" }],
      },
    },
  });
  f.open(slot, { workspaceProfile: "audit" });
  expect(f.decide(f.request(slot, { invitedProfile: "audit", allowed }))).toMatchObject({
    status: "accepted",
  });
});

test("an unbound member still needs every other proof", async () => {
  const f = privateFirst();
  expect(f.available("member-web")).toBe(true);
  const refused = (act: () => void, undo: () => void) => {
    act();
    expect(f.available("member-web")).toBe(false);
    undo();
    expect(f.available("member-web")).toBe(true);
  };
  const member = { id: "team.example", role: "member" as const };
  for (const team of [null, { ...member, id: "team.other" }, { ...member, role: "lead" as const }])
    refused(
      () => f.meta("member-web", { team }),
      () => f.meta("member-web", { team: member }),
    );
  refused(
    () => f.meta("member-web", { archived: true }),
    () => f.meta("member-web", { archived: false }),
  );
  refused(
    () => f.change("member-web", { workspaceProfile: "ops" }),
    () => f.change("member-web", { workspaceProfile: "web" }),
  );
  // A Session that claims the team, without the address this lead reserved.
  f.open("stranger", { workspaceProfile: "web" });
  const group = f.store.directory.run({ kind: "botGroup", projectId: "a", sessionId: "lead" });
  expect(JSON.stringify(group)).not.toContain("stranger");
  // It leads a team of its own, or another team already runs it. An order
  // this lead gave it before does not change that.
  f.complete("member-web");
  f.change("member-web", { sessionMessagePlan: { members: ["stranger"], teamId: "team.other" } });
  expect(f.available("member-web")).toBe(false);
  await expect(f.send("继续")).rejects.toThrow();
  f.complete("member-qa", { sourceRunId: "run-2" });
  expect(f.available("member-qa")).toBe(true);
  f.change("member-qa", { sessionMessageTeamId: "team.other" });
  expect(f.available("member-qa")).toBe(false);
});

test("a later Session at a member's address does not take its place", async () => {
  const f = privateFirst();
  expect(f.available("member-web")).toBe(true);
  await f.store.deleteSession("member-web", async () => {
    rmSync(join(f.sessions, "member-web"), { recursive: true, force: true });
  });
  expect(f.available("member-web")).toBe(false);
  // A deleted id is never registered again. Put another incarnation in its place.
  const { incarnation } = f.db.get<{ incarnation: string }>(
    "SELECT incarnation FROM registered_sessions WHERE sessionId='member-qa'",
  )!;
  expect(f.available("member-qa")).toBe(true);
  f.db.run("UPDATE session_bot_peers SET firstIncarnation='earlier' WHERE peerId='member-qa'");
  expect(f.available("member-qa")).toBe(false);
  f.db.run("UPDATE session_bot_peers SET firstIncarnation=? WHERE peerId='member-qa'", [
    incarnation,
  ]);
  expect(f.available("member-qa")).toBe(true);
});

test("a dispatch its lead called off is never released by a late answer", () => {
  const f = fixture();
  const asked = f.request("member-web");
  f.say(asked, { kind: "finished", status: "cancelled", reason: "source_cancelled" });
  expect(f.decide(asked)).toBeUndefined();
  expect(f.order(asked)).toMatchObject({ status: "cancelled", reason: "source_cancelled" });
  const foreign = f.request("member-web");
  f.say(foreign, {
    kind: "finished",
    status: "cancelled",
    reason: "source_cancelled",
    sourceSessionId: "stranger",
  });
  expect(f.order(foreign)).toBeUndefined();
});

test("deleting the lead removes its team; deleting a member does not", async () => {
  const f = fixture();
  const asked = f.request("member-web");
  f.decide(asked);
  f.create("member-web", { workspaceProfile: "web", sessionMessageTeamId: "team.example" })();
  const insert = (id: string, source: string, target: string) =>
    f.db.run(
      `INSERT INTO work_orders (messageId, issuer, sourceSessionId, targetSessionId, status, createdAt)
       VALUES (?,'mimi',?,?,'completed',1)`,
      [id, source, target],
    );
  f.say(asked, { kind: "started" });
  f.say(asked, { kind: "asked" });
  insert("other-1", "elsewhere", "member-web");
  insert("other-2", "elsewhere", "member-qa");
  const remove = (id: string) =>
    f.store.deleteSession(id, async () => {
      rmSync(join(f.sessions, id), { recursive: true, force: true });
    });
  await remove("member-web");
  expect(f.order(asked)).toMatchObject({ status: "started" });
  expect(f.order({ messageId: "other-1" })).toBeUndefined();
  await remove("lead");
  expect(f.questions()).toEqual([]);
  expect(["team_runs", "team_run_members", "work_orders"].map(f.count)).toEqual([0, 0, 1]);
  f.reopen();
  expect(f.decide(f.request("member-web"))).toBe("unregistered");
});

test("a record that lost orders to damage no longer lets its lead dispatch", () => {
  const f = fixture();
  f.complete("member-web");
  const { rootpage } = f.db.get<{ rootpage: number }>(
    "SELECT rootpage FROM sqlite_master WHERE name='work_orders'",
  )!;
  f.reopen(() => {
    f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const file = openSync(f.file, "r+");
    writeSync(file, Buffer.alloc(4096, 0xff), 0, 4096, (rootpage - 1) * 4096);
    closeSync(file);
  });
  // Without the order that was sent, the member would get the same work again.
  expect(f.decide(f.request("member-web"))).toMatchObject({ reason: "team_unverified" });
});

test("the first dispatch waits for the lead's registration, but not forever", async () => {
  const f = fixture({ register: false });
  let waits = 0;
  let registerAt = 3;
  const orders = new TeamWorkOrders({
    run: (command) => f.store.workOrders.run(command),
    wait: async () => {
      if (++waits === registerAt) f.registerLead();
    },
  });
  const own = orders.workerStarted(1);
  expect(await orders.decide("lead", f.request("member-web", { epoch: own }))).toMatchObject({
    ok: true,
    status: "accepted",
  });
  expect(waits).toBe(3);
  registerAt = -1;
  waits = 0;
  expect(await orders.decide("stranger", f.request("member-web", { epoch: own }))).toEqual({
    ok: true,
    status: "refused",
    reason: "team_unverified",
    version: 0,
  });
  expect(waits).toBe(100);
});

test("only the living worker is heard, and its exit closes what it had out", async () => {
  const f = fixture();
  const orders = new TeamWorkOrders({ run: (command) => f.store.workOrders.run(command) });
  const old = orders.workerStarted(1);
  const asked = f.request("member-web", { epoch: old });
  expect(await orders.decide("lead", asked)).toMatchObject({ ok: true });
  await orders.workerExited(1);
  expect(f.order(asked)).toMatchObject({ reason: "worker_lost" });
  orders.workerStarted(2);
  expect(await orders.decide("lead", f.request("member-qa", { epoch: old }))).toMatchObject({
    ok: false,
  });
  const { messageId, targetSessionId, sourceRunId } = asked;
  const event = { kind: "finished", status: "completed", sourceSessionId: "lead" };
  await orders.observe(2, {
    epoch: old,
    event: { ...event, messageId, targetSessionId, sourceRunId },
  });
  expect(f.order(asked)).toMatchObject({ reason: "worker_lost" });
  expect(await orders.decide("lead", undefined)).toMatchObject({ ok: false });
  expect(f.count("work_orders")).toBe(1);
});

test("a worker that ends while its dispatch is decided leaves no open order", async () => {
  const f = fixture();
  const orders: TeamWorkOrders = new TeamWorkOrders({
    run: async (command) => {
      if (command.kind === "decide") await orders.workerExited(1);
      return f.store.workOrders.run(command);
    },
  });
  const asked = f.request("member-web", { epoch: orders.workerStarted(1) });
  expect(await orders.decide("lead", asked)).toMatchObject({ ok: false });
  expect(f.order(asked)).toMatchObject({ status: "failed", reason: "worker_lost" });
});

test("Mimi's orders are recorded once and only move forward", () => {
  const f = fixture();
  const { direct } = mimi(f);
  const key = { messageId: "pet-delegation:a", targetSessionId: "work" };
  expect(direct.open(key)).toMatchObject([{ status: "accepted", sourceSessionId: "pet-mimi" }]);
  direct.advance(key, { kind: "started", targetRunId: "run-a" });
  // The same delivery keeps its one order, wherever that order stands.
  expect(direct.open(key)).toMatchObject([{ status: "started", targetRunId: "run-a" }]);
  expect(f.count("work_orders")).toBe(1);
  // The same id for anyone else is refused and changes nothing.
  expect(direct.open({ ...key, targetSessionId: "other" })).toEqual([]);
  expect(direct.open(key, "pet-other")).toEqual([]);
  expect(direct.advance({ ...key, targetSessionId: "other" }, { kind: "queued" })).toEqual([]);

  direct.advance(key, { kind: "queued" });
  expect(f.order(key)).toMatchObject({ status: "started", queuedAt: expect.any(Number) });
  direct.advance(key, { kind: "finished", status: "completed" });
  direct.advance(key, { kind: "finished", status: "failed", reason: "run_failed" });
  const store = f.store.workOrders;
  const done = [{ messageId: key.messageId, status: "completed", reason: null }];
  expect(store.direct({ kind: "read", issuer: "mimi", messageId: key.messageId })).toMatchObject(
    done,
  );
  expect(store.direct({ kind: "target", issuer: "mimi", targetSessionId: "work" })).toMatchObject(
    done,
  );
  expect(store.direct({ kind: "unfinished", issuer: "mimi" })).toEqual([]);
});

test("a lead and Mimi dispatch to one Session without touching each other's order", () => {
  const f = fixture();
  const { direct } = mimi(f);
  const asked = f.request("member-web");
  f.decide(asked);
  const key = { messageId: "pet-delegation:a", targetSessionId: "member-web" };
  direct.open(key);
  const version = f.team()!.version;

  // Mimi's side cannot name the team's order, as its own or as a new one.
  const team = { messageId: asked.messageId, targetSessionId: "member-web" };
  expect(direct.open(team, "lead")).toEqual([]);
  expect(direct.advance(team, { kind: "finished", status: "completed" })).toEqual([]);
  expect(
    f.store.workOrders.direct({ kind: "read", issuer: "mimi", messageId: asked.messageId }),
  ).toEqual([]);
  expect(f.order(asked)).toMatchObject({ status: "accepted", issuer: "team_lead" });

  // Nor can the team's side, even when it claims every field of Mimi's order.
  direct.open({ messageId: "pet-delegation:b", targetSessionId: "member-web" }, "lead");
  const claimed = f.request("member-web", { messageId: "pet-delegation:b" });
  expect(f.decide(claimed)).toBeUndefined();
  f.say(claimed, { kind: "started", targetRunId: "run" });
  f.observe({ kind: "reported", sourceSessionId: "lead", reports: [f.report(claimed)] });
  f.store.workOrders.run({ kind: "workerExited", epoch });
  f.reopen();
  expect(f.order(claimed)).toMatchObject({ status: "accepted", issuer: "mimi" });
  expect(f.order(key)).toMatchObject({ status: "accepted", teamId: null, round: null });
  expect(f.order(asked)).toMatchObject({ status: "failed", reason: "worker_lost" });

  direct.advance(key, { kind: "finished", status: "completed" });
  expect(f.order(asked)).toMatchObject({ status: "failed" });
  // Only the team's own change moved its version.
  expect(f.team()!.version).toBe(Number(version) + 1);
});

test("deleting either Session of a Mimi order removes it", async () => {
  const f = fixture();
  const { direct } = mimi(f);
  f.create("member-web", { workspaceProfile: "web" })();
  f.create("pet-mimi", {})();
  direct.open({ messageId: "pet-delegation:a", targetSessionId: "member-web" });
  direct.open({ messageId: "pet-delegation:b", targetSessionId: "member-qa" });
  const remove = (id: string) =>
    f.store.deleteSession(id, async () => {
      rmSync(join(f.sessions, id), { recursive: true, force: true });
    });
  await remove("member-web");
  expect(f.count("work_orders")).toBe(1);
  // A late event of the deleted one does not bring it back.
  const late = { messageId: "pet-delegation:a", targetSessionId: "member-web" };
  expect(direct.advance(late, { kind: "queued" })).toEqual([]);
  await remove("pet-mimi");
  expect(f.count("work_orders")).toBe(0);
});

function mimi(f: ReturnType<typeof fixture>) {
  const issuer = "mimi";
  type Key = { messageId: string; targetSessionId: string };
  return {
    direct: {
      open: (key: Key, sourceSessionId = "pet-mimi") =>
        f.store.workOrders.direct({ kind: "open", issuer, sourceSessionId, ...key }),
      advance: (key: Key, change: WorkOrderChange) =>
        f.store.workOrders.direct({ kind: "advance", issuer, ...key, change }),
    },
  };
}
