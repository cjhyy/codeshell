import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import { sessionV3 } from "@cjhyy/code-shell-core/session-v2";
import { DirectoryError } from "@cjhyy/code-shell-host/session-v2";
import { HubInputDispatcher } from "./hub-input-dispatch.js";
import { answerHubBackground } from "./hub-run-settings.js";
import { createHubSessionInput, isHubSessionMethod } from "./hub-session-input.js";
import { routeHubSessionInput } from "./hub-session-route.js";

const MiB = 1024 * 1024;

type Run = {
  params: Record<string, unknown>;
  workerParams: {
    sessionInputToken: string;
    workspaceContext: { projectId: string; sessionMainRootId: string };
  };
  checkDispatch(): string | undefined;
  finish(rejection?: string): { receipt: { status: string; turnId?: string } };
};

/** Real Hub handler and SQLite ledger; the Worker is replaced by synthetic durable rows. */
function hub(settingDefaults?: Parameters<typeof createHubSessionInput>[6]) {
  const root = mkdtempSync(join(tmpdir(), "codeshell-hub-input-"));
  const workspace = join(root, "workspace");
  const dataDir = join(root, "data");
  mkdirSync(workspace);
  const sessions = new SessionManager(join(root, "sessions"));
  const handler = createHubSessionInput(
    dataDir, workspace, "hub-project", sessions, undefined, undefined, settingDefaults,
  );
  if (!handler) throw new Error("SQLite is required for Hub input");
  const connection = {};
  const call = (method: string, params: unknown) =>
    handler.handle(method, params, "synthetic", connection) as any;
  const hello = call("initialize", {
    sessionVersions: [3],
    inputReceipts: true,
    ordinaryInput: true,
  });
  const hostId: string = hello.result.hostId;
  const key = (sessionId: string, name: string) => ({
    hostId,
    projectId: "hub-project",
    sessionId,
    operationId: `op-${name}`,
    inputId: `in-${name}`,
  });
  const submit = (sessionId: string, name: string) =>
    call("session-v2/sessions/submitInput", {
      ...key(sessionId, name),
      channel: "native",
      input: { task: name, displayText: name },
    });
  const receipt = (sessionId: string, name: string) =>
    call("session-v2/sessions/getInputReceipt", key(sessionId, name)).result;
  return { root, workspace, sessions, handler, submit, receipt, call, hostId };
}

test("Hub translates a fresh Goal only after reservation and refuses stale continuation", () => {
  const h = hub();
  try {
    const submit = (action: object) => h.call("session-v2/sessions/submitInput", {
      hostId: h.hostId, projectId: "hub-project", sessionId: "first-goal",
      inputId: "goal", operationId: "op", channel: "native", input: { task: "go", action },
    });
    const start = { kind: "startGoal", objective: "goal", expected: null };
    expect(submit({ ...start, revision: 2 }).error.code).toBe(-32602);
    const stale = h.call("session-v2/sessions/submitInput", {
      hostId: h.hostId, projectId: "hub-project", sessionId: "stale-goal",
      inputId: "stale", operationId: "stale", channel: "native",
      input: { task: "go", action: { kind: "continueGoal", goalId: "g", revision: 2 } },
    });
    expect(stale.result.receipt.status).toBe("rejected");
    const first = submit(start).run;
    expect(first.workerParams).toMatchObject({ goal: "goal", mobileGoalBase: null });
    expect(first.params).not.toHaveProperty("action");
    expect(first.workerParams.sessionInputToken).toBeString();
    expect(submit(start).result.receipt.status).toBe("unknown");
    expect(submit({ ...start, objective: "another" }).error.code).toBe(-32022);
    expect(first.finish("failed").receipt.status).toBe("rejected");
    expect(submit(start).result.receipt.status).toBe("rejected");
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test.each([false, true])("Hub only drops a prepared input when Core confirms the Stop (%s)", async (stopped) => {
  const h = hub();
  try {
    const dispatcher = new HubInputDispatcher();
    const { run } = h.submit("session-a", "work");
    const ready = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    let sent = false;
    const pending = dispatcher.submit(run, async (input) => {
      ready.resolve();
      await proceed.promise;
      const decision = input.pendingStop();
      expect(decision).toBeDefined();
      await decision;
      input.rejection = input.checkDispatch();
      if (input.rejection) return;
      sent = true;
      input.dispatched("worker");
      dispatcher.accepted("worker");
    });
    await ready.promise;
    const settle = dispatcher.beginStop({ sessionId: "session-a", expectedRunId: "turn" })!;
    proceed.resolve();
    await Promise.resolve();
    expect(sent).toBe(false);
    settle({ stopped });
    const answer = await pending.receipt;
    expect(sent).toBe(!stopped);
    expect(answer.status).toBe(stopped ? "rejected" : "unknown");
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub whose disk refuses the registration says that nothing was sent", async () => {
  const h = hub();
  const path = join(h.root, "data", "session-v2");
  const file = readdirSync(path).find((name) => /\.(db|sqlite)$/.test(name))!;
  const db = new Database(join(path, file));
  try {
    db.run(
      "CREATE TRIGGER full BEFORE INSERT ON session_inputs " +
        "BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END",
    );
    expect(h.submit("session-a", "work")).toMatchObject({
      error: { code: -32000, data: { delivery: "not_sent" } },
    });
    // The record itself cannot be read: nothing is proven.
    db.run("ALTER TABLE mobile_session_drafts RENAME TO away");
    expect(() => h.submit("session-a", "work")).toThrow();
    db.run("ALTER TABLE away RENAME TO mobile_session_drafts");
    db.run("DROP TRIGGER full");
    expect(h.submit("session-a", "work").run).toBeDefined();
  } finally {
    db.close();
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub input that cannot be prepared after registration is recorded as refused", () => {
  const h = hub(() => {
    throw Error("settings are unreadable");
  });
  try {
    expect(h.submit("session-a", "work")).toMatchObject({
      result: { receipt: { status: "rejected" } },
    });
    expect(h.receipt("session-a", "work")).toMatchObject({ status: "rejected" });
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub failure after the worker got the input never reads as a refusal", async () => {
  const h = hub();
  const lines: any[] = [];
  try {
    const { run } = h.submit("session-a", "work");
    const dispatcher = new HubInputDispatcher();
    run.finish = () => {
      throw new DirectoryError(-32010, "gone");
    };
    await routeHubSessionInput(
      { quick: h.handler.quick, handle: () => ({ run }) } as any,
      { version: 3 } as any,
      dispatcher,
      { method: "session-v2/sessions/submitInput", id: 1, username: "synthetic" },
      async (_params, input) => {
        input.dispatched("worker");
        dispatcher.accepted("worker");
      },
      (line) => lines.push(JSON.parse(line)),
      () => {},
      async () => {},
    );
    await Bun.sleep(5);
    expect(lines).toMatchObject([{ id: 1, error: { code: -32000 } }]);
    expect(lines[0].error).not.toHaveProperty("data");
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("Hub accepts exact protocol names and only offers ordinary input with receipts", () => {
  for (const method of ["initialize", ...Object.keys(sessionV3)])
    expect(isHubSessionMethod(method)).toBe(true);
  // The framed workbench page was retired with the Hub's v3 reader.
  for (const method of [
    "serve/sessionOutputPage",
    "session-v2/unknown",
    "toString",
    ["initialize"],
  ])
    expect(isHubSessionMethod(method)).toBe(false);
  const h = hub();
  try {
    for (const sessionVersions of [[3], [2, 3], [3, 2]]) {
      const hello = h.handler.handle(
        "initialize",
        { sessionVersions, ordinaryInput: true },
        "synthetic",
      );
      expect(hello).toHaveProperty("result");
      if (!hello || !("result" in hello)) throw Error("Missing initialize reply");
      expect(sessionV3.initialize.result.parse(hello.result).capabilities).toEqual({
        methods: ["session-v2/projects/list"],
        maxTurnsPage: 100,
        maxItemsPage: 200,
        push: false,
      });
    }
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

function userRow(name: string, token: string) {
  return (
    JSON.stringify({
      id: `turn-${name}`,
      type: "message",
      data: {
        role: "user",
        content: name,
        clientMessageId: `in-${name}`,
        sessionInputToken: token,
      },
    }) + "\n"
  );
}

function pad(file: string, bytes: number) {
  const lines: string[] = [];
  let size = statSync(file).size;
  for (let i = 0; size < bytes; i++) {
    const line = `{"id":"pad-${size}-${i}","type":"message","data":{"role":"assistant","content":"${"x".repeat(16 * 1024)}"}}\n`;
    lines.push(line);
    size += line.length;
  }
  appendFileSync(file, lines.join(""));
}

/** The Worker took the input: the Session it creates now exists and is registered. */
function accept(h: ReturnType<typeof hub>, sessionId: string, name: string, run: Run) {
  const { workspaceContext, sessionInputToken } = run.workerParams;
  const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
  h.sessions.saveStateOrUpdateFields(chat.state, {
    project: {
      projectId: workspaceContext.projectId,
      mainRootId: workspaceContext.sessionMainRootId,
    },
    sessionV2CreatedAt: chat.state.startedAt,
  });
  appendFileSync(
    join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl"),
    userRow(name, sessionInputToken),
  );
  expect(h.receipt(sessionId, name)).toMatchObject({ status: "accepted" });
}

test("a registered Hub Session over 16 MiB confirms its durable input and dedupes resubmission", () => {
  const h = hub();
  try {
    const sessionId = "hub-large-chat";
    // First input creates the Session through the Hub's own reservation.
    const first = h.submit(sessionId, "a").run as Run;
    expect(first.finish().receipt.status).toBe("unknown");
    const { workspaceContext, sessionInputToken } = first.workerParams;
    const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
    h.sessions.saveStateOrUpdateFields(chat.state, {
      project: {
        projectId: workspaceContext.projectId,
        mainRootId: workspaceContext.sessionMainRootId,
      },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    const transcript = join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl");
    appendFileSync(transcript, userRow("a", sessionInputToken));
    expect(h.receipt(sessionId, "a")).toMatchObject({ status: "accepted", turnId: "turn-a" });

    pad(transcript, 17 * MiB);
    const second = h.submit(sessionId, "b").run as Run;
    expect(second).toBeDefined();
    expect(second.finish().receipt.status).toBe("unknown");
    appendFileSync(transcript, userRow("b", second.workerParams.sessionInputToken));
    // Output after the row pushes the record further past any whole-file bound.
    pad(transcript, 18 * MiB);
    expect(h.receipt(sessionId, "b")).toMatchObject({ status: "accepted", turnId: "turn-b" });
    // The same identifiers settle from the stored receipt and never dispatch again.
    const again = h.submit(sessionId, "b");
    expect(again.run).toBeUndefined();
    expect(again.result.receipt).toMatchObject({ status: "accepted", turnId: "turn-b" });
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("Hub settings storage follows the workspace authority and is not reachable from a socket", () => {
  const h = hub();
  try {
    const sessionId = "hub-settings-chat";
    const { settings } = h.handler;
    const op = (operationId: string) => ({ sessionId, operationId });
    // A draft is not a registered Session yet.
    const first = h.submit(sessionId, "a").run as Run;
    expect(settings.update("synthetic", op("early"), { model: "m" })).toBeNull();
    const { workspaceContext, sessionInputToken } = first.workerParams;
    const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
    h.sessions.saveStateOrUpdateFields(chat.state, {
      project: {
        projectId: workspaceContext.projectId,
        mainRootId: workspaceContext.sessionMainRootId,
      },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    appendFileSync(
      join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl"),
      userRow("a", sessionInputToken),
    );
    expect(h.receipt(sessionId, "a")).toMatchObject({ status: "accepted" });
    // The trusted reservation, including its origin, was committed with the first receipt.
    expect(settings.record(sessionId)).toMatchObject({
      projectId: "hub-project",
      directoryVersion: 1,
      settings: {},
      meta: {},
      source: { origin: "hub", runtime: "native" },
    });

    const patch = { permission: "acceptEdits", model: "model-1" };
    expect(settings.update("synthetic", op("op"), patch)).toEqual({
      kind: "committed",
      changed: true,
      replayed: false,
      directoryVersion: 2,
      value: patch,
    });
    expect(settings.update("synthetic", op("op"), patch)).toMatchObject({
      changed: false,
      replayed: true,
      directoryVersion: 2,
    });
    expect(settings.update("synthetic", op("op"), { model: "model-2" })).toEqual({
      kind: "conflict",
    });
    // Another Hub user is another principal: the same id is a new operation.
    expect(settings.update("someone-else", op("op"), { effort: "high" })).toMatchObject({
      changed: true,
      replayed: false,
      directoryVersion: 3,
    });
    expect(settings.updateMeta("synthetic", op("op"), { pinned: true })).toMatchObject({
      changed: true,
      directoryVersion: 4,
    });
    expect(settings.record(sessionId)).toMatchObject({
      directoryVersion: 4,
      settings: { ...patch, effort: "high" },
      meta: { pinnedAt: expect.any(Number) },
    });
    expect(settings.update("synthetic", op("x"), { model: "m" })).toMatchObject({ changed: true });
    expect(
      settings.update("synthetic", { sessionId: "missing", operationId: "x" }, { model: "m" }),
    ).toBeNull();

    // No connection dispatches the write methods in this step.
    const connection = {};
    const call = (method: string, params: unknown) =>
      h.handler.handle(method, params, "synthetic", connection) as any;
    const hostId: string = call("initialize", { sessionVersions: [3] }).result.hostId;
    for (const method of ["session-v2/sessions/updateSettings", "session-v2/sessions/updateMeta"])
      expect(
        call(method, { hostId, sessionId, operationId: "socket", model: "m" }).error.code,
      ).toBe(-32601);
    expect(settings.record(sessionId)?.directoryVersion).toBe(5);

    // Once the workspace is replaced, the storage refuses reads, writes and replays alike.
    // The original directory stays on disk, so the new one cannot reuse its identity.
    renameSync(h.workspace, `${h.workspace}-replaced`);
    mkdirSync(h.workspace);
    expect(settings.record(sessionId)).toBeNull();
    expect(settings.update("synthetic", op("op"), patch)).toBeNull();
    expect(settings.updateMeta("synthetic", op("late"), { archived: true })).toBeNull();
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub input whose row is absent stays unknown and is never redispatched", () => {
  const h = hub();
  try {
    const sessionId = "hub-unknown-chat";
    const first = h.submit(sessionId, "a").run as Run;
    first.finish();
    const { workspaceContext, sessionInputToken } = first.workerParams;
    const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
    h.sessions.saveStateOrUpdateFields(chat.state, {
      project: {
        projectId: workspaceContext.projectId,
        mainRootId: workspaceContext.sessionMainRootId,
      },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    const transcript = join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl");
    appendFileSync(transcript, userRow("a", sessionInputToken));
    expect(h.receipt(sessionId, "a").status).toBe("accepted");
    const second = h.submit(sessionId, "b").run as Run;
    second.finish();
    appendFileSync(transcript, userRow("b", "not-the-reserved-token"));
    expect(h.receipt(sessionId, "b").status).toBe("unknown");
    const again = h.submit(sessionId, "b");
    expect(again.run).toBeUndefined();
    expect(again.result.receipt.status).toBe("unknown");
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub input whose suffix outgrew the scan window stays unknown, even if its row exists", () => {
  const h = hub();
  try {
    const sessionId = "hub-long-suffix-chat";
    const first = h.submit(sessionId, "a").run as Run;
    first.finish();
    const { workspaceContext, sessionInputToken } = first.workerParams;
    const chat = h.sessions.create(h.workspace, "fixture", "openai", sessionId);
    h.sessions.saveStateOrUpdateFields(chat.state, {
      project: {
        projectId: workspaceContext.projectId,
        mainRootId: workspaceContext.sessionMainRootId,
      },
      sessionV2CreatedAt: chat.state.startedAt,
    });
    const transcript = join(h.sessions.getStorageDir(), sessionId, "transcript.jsonl");
    appendFileSync(transcript, userRow("a", sessionInputToken));
    expect(h.receipt(sessionId, "a").status).toBe("accepted");
    const second = h.submit(sessionId, "b").run as Run;
    second.finish();
    const offset = statSync(transcript).size;
    appendFileSync(transcript, userRow("b", second.workerParams.sessionInputToken));
    // Uniqueness of turn-b cannot be decided without reading the whole suffix.
    pad(transcript, offset + 17 * MiB);
    appendFileSync(transcript, userRow("b", second.workerParams.sessionInputToken));
    expect(h.receipt(sessionId, "b").status).toBe("unknown");
    const again = h.submit(sessionId, "b");
    expect(again.run).toBeUndefined();
    expect(again.result.receipt.status).toBe("unknown");
    // The earlier, already confirmed input keeps its stored receipt.
    expect(h.receipt(sessionId, "a")).toMatchObject({ status: "accepted", turnId: "turn-a" });
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a background wake follows the current inherited model after clearing the choice", () => {
  let model = "inherited-one";
  const h = hub(() => ({ user: { model }, project: {} }));
  try {
    const sessionId = "hub-inherited";
    accept(h, sessionId, "a", h.submit(sessionId, "a").run as Run);
    const choose = (operationId: string, model: string | null) =>
      h.handler.settings.update("synthetic", { sessionId, operationId }, { model });
    choose("choose", "explicit");
    choose("clear", null);
    const wake = () => {
      let answer;
      const request = {
        toolName: "__host_action__",
        args: { action: "session.backgroundRun", args: {} },
      };
      answerHubBackground(
        {
          async request(_method, params) {
            answer = JSON.parse((params as { decision: { answer: string } }).decision.answer);
            return { status: "result", result: null };
          },
        },
        { method: "agent/approvalRequest", params: { sessionId, requestId: "wake", request } },
        h.handler.hostRun,
      );
      return answer;
    };
    expect(wake()).toMatchObject({ ok: true, model });
    model = "inherited-two";
    expect(wake()).toMatchObject({ ok: true, model });
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub turn runs with the Session's directory choice, decided again for every input", () => {
  const h = hub();
  try {
    const sessionId = "hub-run-settings";
    const { settings } = h.handler;
    // The first input creates the Session: nothing is chosen, the worker follows its own model.
    const first = h.submit(sessionId, "a").run as Run;
    expect(first.params).toEqual({
      task: "a",
      displayText: "a",
      sessionId,
      clientMessageId: "in-a",
      permissionMode: "acceptEdits",
      planMode: false,
    });
    accept(h, sessionId, "a", first);

    // A browser cannot put a permission or a model on its input at all.
    const smuggled = h.call("session-v2/sessions/submitInput", {
      hostId: h.hostId,
      projectId: "hub-project",
      sessionId,
      operationId: "op-smuggled",
      inputId: "in-smuggled",
      channel: "native",
      input: { task: "x", permissionMode: "bypassPermissions", model: "other" },
    }) as any;
    expect(smuggled.error.code).toBe(-32602);

    // The Session's own choice is put on the next turn.
    const op = (operationId: string) => ({ sessionId, operationId });
    // Even clearing a field already following the defaults transfers its authority.
    const pending = h.handler.hostRun(sessionId, "default");
    pending.assertCurrent();
    settings.update("synthetic", op("clear-empty"), { model: null });
    expect(pending.assertCurrent).toThrow();
    settings.update("synthetic", op("set"), {
      permission: "acceptEdits",
      model: "model-1",
      effort: "high",
    });
    const wake = (permissionMode?: string) => {
      let result;
      const args = { action: "session.backgroundRun", args: { permissionMode } };
      const request = { toolName: "__host_action__", args };
      const answered = answerHubBackground(
        {
          async request(_method, params) {
            result = JSON.parse((params as { decision: { answer: string } }).decision.answer);
            return { status: "result", result: null };
          },
        },
        { method: "agent/approvalRequest", params: { sessionId, requestId: "wake", request } },
        h.handler.hostRun,
      );
      expect(answered).toBe(true);
      return result;
    };
    expect(wake("default")).toEqual({
      ok: true,
      permissionMode: "default",
      model: "model-1",
      effort: "high",
    });
    expect(wake("acceptEdits")).toMatchObject({ ok: true, permissionMode: "acceptEdits" });
    // Never more than the Session allows now, which is also what a turn without one gets.
    expect(wake("bypassPermissions")).toMatchObject({ ok: true, permissionMode: "acceptEdits" });
    expect(wake()).toMatchObject({ ok: true, permissionMode: "acceptEdits" });
    expect(wake("root")).toMatchObject({ ok: false });
    const task = h.handler.hostRun(sessionId, "dontAsk");
    expect(task.admission).toMatchObject({
      permissionMode: "dontAsk",
      model: "model-1",
      effort: "high",
    });
    task.assertCurrent();
    const second = h.submit(sessionId, "b").run as Run;
    expect(second.params).toMatchObject({
      permissionMode: "acceptEdits",
      planMode: false,
      model: "model-1",
      effort: "high",
    });
    expect(second.checkDispatch()).toBeUndefined();
    settings.update("synthetic", op("change"), { permission: "default" });
    settings.update("synthetic", op("restore"), { permission: "acceptEdits" });
    expect(task.assertCurrent).toThrow();
    expect(second.checkDispatch()).toBeString();
    second.finish("stopped by the test");
    // Changed in between, from any device: the following input runs with the new value.
    settings.update("synthetic", op("lower"), { permission: "plan", model: null });
    const third = h.submit(sessionId, "c").run as Run;
    expect(third.params).toMatchObject({ permissionMode: "plan", planMode: true });
    expect(third.params).not.toHaveProperty("model");
    expect(third.params).not.toHaveProperty("effort");
    third.finish("stopped by the test");
    // Back to following the defaults, which the turn names as well.
    settings.update("synthetic", op("clear"), { permission: null });
    const fourth = h.submit(sessionId, "d").run as Run;
    expect(fourth.params).toMatchObject({ permissionMode: "acceptEdits", planMode: false });
    expect(fourth.checkDispatch()).toBeUndefined();
    settings.updateMeta("synthetic", op("before-dispatch"), { archived: true });
    expect(wake("default")).toEqual({ ok: false, error: expect.stringContaining("archived") });
    expect(fourth.checkDispatch()).toBeString();
    settings.updateMeta("synthetic", op("restore-meta"), { archived: false });
    fourth.finish("stopped by the test");

    // An archived Session takes no input, and the refusal is the input's durable receipt.
    settings.updateMeta("synthetic", op("archive"), { archived: true });
    const archived = h.submit(sessionId, "e");
    expect(archived.run).toBeUndefined();
    expect(archived.result.receipt).toMatchObject({ status: "rejected" });
    expect(h.receipt(sessionId, "e")).toMatchObject({ status: "rejected" });
    // Sending the same input again only reads that receipt.
    expect(h.submit(sessionId, "e").result.receipt).toMatchObject({ status: "rejected" });
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub turn runs with the configured permission until its Session has its own", () => {
  const previousHome = process.env.CODE_SHELL_HOME;
  const h = hub();
  const home = join(h.root, "home");
  const state = join(h.workspace, ".code-shell");
  mkdirSync(home);
  mkdirSync(state);
  const files = {
    managed: join(home, "settings.managed.json"),
    user: join(home, "settings.json"),
    project: join(state, "settings.json"),
    local: join(state, "settings.local.json"),
  };
  const configure = (file: keyof typeof files, defaultMode: string) =>
    writeFileSync(files[file], JSON.stringify({ permissions: { defaultMode } }));
  let turns = 0;
  const turn = (sessionId?: string) => {
    const name = `turn-${++turns}`;
    const run = h.submit(sessionId ?? name, name).run as Run;
    expect(run.checkDispatch()).toBeUndefined();
    run.finish("stopped by the test");
    return run.params;
  };
  process.env.CODE_SHELL_HOME = home;
  try {
    // Nothing is configured.
    expect(turn()).toMatchObject({ permissionMode: "acceptEdits", planMode: false });
    // Every file a Hub is configured with counts, in the same order as for the worker.
    configure("managed", "plan");
    expect(turn()).toMatchObject({ permissionMode: "plan", planMode: true });
    configure("user", "default");
    expect(turn()).toMatchObject({ permissionMode: "default", planMode: false });
    configure("project", "dontAsk");
    expect(turn()).toMatchObject({ permissionMode: "dontAsk", planMode: false });
    configure("local", "default");
    expect(turn()).toMatchObject({ permissionMode: "default", planMode: false });
    // The settings page keeps models in the local file, and an empty default once none is left.
    writeFileSync(files.local, JSON.stringify({ defaults: { text: "" } }));
    expect(turn()).toMatchObject({ permissionMode: "dontAsk" });

    // A setting changed while the turn was prepared applies before it is sent.
    const prepared = h.submit("prepared", "prepared").run as Run;
    configure("local", "plan");
    expect(prepared.checkDispatch()).toBeString();
    prepared.finish("stopped by the test");

    // The Session's own choice comes first, until it follows the configuration again.
    const sessionId = "own-choice";
    accept(h, sessionId, "first", h.submit(sessionId, "first").run);
    const choose = (operationId: string, permission: string | null) =>
      h.handler.settings.update("synthetic", { sessionId, operationId }, { permission });
    choose("choose", "acceptEdits");
    expect(turn(sessionId)).toMatchObject({ permissionMode: "acceptEdits", planMode: false });
    choose("follow", null);
    expect(turn(sessionId)).toMatchObject({ permissionMode: "plan", planMode: true });

    // A file nobody can read is not an empty one, and is left as it is.
    writeFileSync(files.local, "{");
    const refused = h.submit("unreadable", "unreadable");
    expect(refused.run).toBeUndefined();
    expect(refused.result.receipt).toMatchObject({ status: "rejected" });
    expect(readFileSync(files.local, "utf8")).toBe("{");
  } finally {
    if (previousHome === undefined) delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME = previousHome;
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub input is refused while a default its Session follows cannot be read", () => {
  const root = mkdtempSync(join(tmpdir(), "codeshell-hub-defaults-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  let defaults: { user: { permission?: string } | null; project: { permission?: string } | null } =
    {
      user: { permission: "bypassPermissions" },
      project: null,
    };
  const handler = createHubSessionInput(
    join(root, "data"),
    workspace,
    "hub-project",
    new SessionManager(join(root, "sessions")),
    undefined,
    undefined,
    () => defaults,
  );
  try {
    const connection = {};
    const call = (method: string, params: unknown) =>
      handler.handle(method, params, "synthetic", connection) as any;
    const hostId = call("initialize", { sessionVersions: [3], ordinaryInput: true }).result.hostId;
    const submit = (name: string) =>
      call("session-v2/sessions/submitInput", {
        hostId,
        projectId: "hub-project",
        sessionId: "hub-defaults",
        operationId: `op-${name}`,
        inputId: `in-${name}`,
        channel: "native",
        input: { task: name },
      });
    // The user's full access is not used in place of the unreadable workspace file.
    const refused = submit("a");
    expect(refused.run).toBeUndefined();
    expect(refused.result.receipt).toMatchObject({ status: "rejected" });
    defaults = { user: { permission: "bypassPermissions" }, project: {} };
    expect(submit("b").run.params).toEqual({
      task: "b",
      sessionId: "hub-defaults",
      clientMessageId: "in-b",
      permissionMode: "bypassPermissions",
      planMode: false,
    });
  } finally {
    handler.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a prepared Hub draft cannot run after a replacement or workspace revocation", () => {
  const h = hub();
  try {
    const id = "first-input";
    const first = h.submit(id, "a").run as Run;
    expect(first.checkDispatch()).toBeUndefined();
    h.sessions.create(h.workspace, "fixture", "openai", id);
    expect(first.checkDispatch()).toBeString();
    const other = h.submit("other-input", "b").run as Run;
    renameSync(h.workspace, join(h.root, "old"));
    mkdirSync(h.workspace);
    const rejection = other.checkDispatch();
    expect(rejection).toBeString();
    expect(other.finish(rejection).receipt.status).toBe("rejected");
  } finally {
    h.handler.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a Hub keeps its durable workspace across restarts and fences live replacements", async () => {
  const {hubWorkspaceIdentity}=await import("./hub-workspace-identity.js");
  const {createHash}=await import("node:crypto");
  const h=hub();
  try {
    const data=join(h.root,"data");
    const before=hubWorkspaceIdentity(data,h.workspace,"hub-project",h.sessions);
    const legacy=createHash("sha256").update(before.identity).digest("hex");
    const {state}=h.sessions.create(h.workspace,"fixture","openai","legacy-root");
    h.sessions.saveStateOrUpdateFields(state,{
      project:{projectId:"hub-project",mainRootId:legacy},sessionV2CreatedAt:state.startedAt,
    });
    const old=h.sessions.readSessionState("legacy-root")!;
    renameSync(h.workspace,join(h.root,"previous"));
    mkdirSync(h.workspace);
    expect(before.current()).toBe(false);
    expect(before.migrateRoot(old)).toBe(false);
    const after=hubWorkspaceIdentity(data,h.workspace,"hub-project",h.sessions);
    expect(after.rootId).toBe(before.rootId);
    expect(after.identity).not.toBe(before.identity);
    expect(after.migrateRoot({...old,cwd:h.root})).toBe(false);
    expect(after.migrateRoot({...old,project:{projectId:"another",mainRootId:legacy}})).toBe(false);
    expect(after.migrateRoot(old)).toBe(true);
    expect(h.sessions.readSessionState("legacy-root")?.project?.mainRootId).toBe(after.rootId);
    expect(after.migrateRoot(old)).toBe(false);
    expect(hubWorkspaceIdentity(data,h.root,"hub-project",h.sessions).rootId).not.toBe(after.rootId);
  } finally {
    h.handler.close();
    rmSync(h.root,{recursive:true,force:true});
  }
});

test("Hub seals bot addresses behind the reservation and refuses mixed or stale launch intents",()=>{
  const h=hub();
  const previous=process.env.CODE_SHELL_HOME;
  process.env.CODE_SHELL_HOME=join(h.root,"profile-store");
  try{
    for(const [name,label] of [["owner","负责人"],["web","前端"],["qa","测试"]]){
      const path=join(process.env.CODE_SHELL_HOME,"profiles",name!);
      mkdirSync(path,{recursive:true});
      writeFileSync(join(path,"profile.json"),JSON.stringify({
        name,label,basePreset:"general",mainInstruction:"private",plugins:[],skills:[],portableMemory:false
      }));
    }
    const bot={kind:"group",members:["web","qa","owner"],lead:"owner",name:"注册体验"};
    const key={hostId:h.hostId,projectId:"hub-project",sessionId:"fresh-chat",inputId:"input",operationId:"op"};
    const send=(choice:object,extra:object={},channel="work")=>h.call("session-v2/sessions/submitInput",{
      ...key,channel,input:{task:"@前端 检查",bot:choice,...extra},
    });
    expect(send(bot,{},"native").error.code).toBe(-32602);
    expect(send(bot,{sessionBrief:"bad"}).error.code).toBe(-32602);
    expect(send({...bot,sessionMessageTargets:[]}).error.code).toBe(-32602);
    const first=send(bot).run;
    expect(first.params).not.toHaveProperty("bot");
    expect(first.params).not.toHaveProperty("sessionMessagePlan");
    expect(first.workerParams.workspaceProfile).toBe("owner");
    const {members,group}=first.workerParams.sessionMessagePlan;
    expect(group.name).toBe(bot.name);
    expect(members).toHaveLength(2);
    expect(first.workerParams.sessionMessageTargets.map((t:any)=>t.sessionId)).toEqual([members[0]]);
    expect(send(bot).result.receipt.status).toBe("unknown");
    expect(send({...bot,name:"other"}).error.code).toBe(-32022);
    expect(first.finish("cancelled").receipt.status).toBe("rejected");
    expect(send(bot).result.receipt.status).toBe("rejected");
  }finally{
    h.handler.close();
    if(previous===undefined)delete process.env.CODE_SHELL_HOME;
    else process.env.CODE_SHELL_HOME=previous;
    rmSync(h.root,{recursive:true,force:true});
  }
});
