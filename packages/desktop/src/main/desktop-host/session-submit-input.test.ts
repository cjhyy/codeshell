import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SessionCommandQueue, SessionWriters } from "@cjhyy/code-shell-host/session-v2";
import type { HostRequestContext } from "./authority.js";
import { DesktopHostServer, WorkerCommandError } from "./server.js";
import type { sessionV2Methods, SessionV2Storage } from "./session-v2-methods.js";
import { hello, historyPorts, result } from "./session-history-ports.fixture.js";

const submit = "session-v2/sessions/submitInput";
const receipt = "session-v2/sessions/getInputReceipt";
const { fixture, storage } = historyPorts();
type Dispatch = NonNullable<Parameters<typeof sessionV2Methods>[7]>;

type Reserve = NonNullable<SessionV2Storage["inputReservation"]>;

async function host(
  dispatch: Dispatch,
  commands = new SessionCommandQueue(),
  directory = false,
  reservation = (request: Reserve): Reserve => request,
  writers?: SessionWriters,
) {
  const f = await fixture();
  const { db } = storage();
  const source: SessionV2Storage = {
    ...f.adapter,
    prepareDesktopDraft: (...args) => db.request("session-v2/prepareDesktopDraft", args),
    stageDraftSettings: (...args) => db.request("session-v2/stageDraftSettings", args),
    inputReservation: reservation((...args) => db.request("session-v2/inputReservation", args)),
    inputEvidence: (key, token) => db.request("session-v2/inputEvidence", { ...key, token }),
    rejectInput: (...args) => db.request("session-v2/rejectInput", args),
  };
  const { desktop, methods } = f.endpoints(source, true, directory, dispatch, commands, undefined, writers);
  result(await desktop("initialize", hello));
  const key = (inputId: string) => ({ ...f.scope, inputId, operationId: inputId });
  return {
    f,
    desktop,
    methods,
    key,
    send: (id: string) =>
      desktop(submit, { ...key(id), channel: "native", input: { task: "hi" } }, "send-" + id),
    read: async (id: string) => result(await desktop(receipt, key(id), "read-" + id)),
    /** What the Engine writes when it opens a run for this input. */
    record(id: string, params: Record<string, unknown>) {
      appendFileSync(
        join(f.manager.getStorageDir(), f.address.sessionId, "transcript.jsonl"),
        JSON.stringify({
          id: "turn-" + id,
          type: "message",
          timestamp: Date.now(),
          data: {
            role: "user",
            content: "hi",
            clientMessageId: id,
            sessionInputToken: params.sessionInputToken,
          },
        }) + "\n",
      );
    },
  };
}

test("the Host pins first input to the approved mount, replays refusals and keeps unknowns passive", async () => {
  const calls: Record<string, unknown>[] = [];
  const h = await host(async (_, params, ctx) => {
    calls.push(params);
    ctx.progress!.handedOff();
    if (calls.length === 1) return { reason: "image_error", text: "bad image", turnCount: 0 };
    throw Error("lost");
  });
  const scope = { ...h.f.scope, sessionId: "s-test-" + randomUUID() };
  const prepare = "session-v2/sessions/prepareDraft";
  const { draftId } = result(await h.desktop(prepare, scope));
  expect(draftId).toBeString();
  const key = { ...scope, operationId: "first", inputId: "i" };
  const input = { task: "hi", target: { kind: "draft", draftId } };
  const send = (payload = input, k = key) => h.desktop(submit, { ...k, channel: "native", input: payload });
  expect(result(await h.desktop(receipt, key))).toMatchObject({ status: "missing" });
  for (const patch of [
    { target: { kind: "draft", draftId: "forged" } },
    { cwd: "/forged" }, { requireExisting: false }, { sessionInputToken: "fake" },
  ]) expect(await send({ ...input, ...patch })).toHaveProperty("error");
  expect(calls).toHaveLength(0);
  for (let i = 0; i < 2; i++)
    expect(result(await send())).toMatchObject({ receipt: { status: "rejected" } });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ cwd: h.f.main, projectId: key.projectId, clientMessageId: "i" });
  expect(calls[0]).not.toHaveProperty("target");
  expect(calls[0]).not.toHaveProperty("requireExisting");
  expect(calls[0]).not.toHaveProperty("requireUnarchived");
  const second = { ...key, operationId: "next", inputId: "j" };
  await send(input, second);
  expect(result(await h.desktop(receipt, second))).toMatchObject({ status: "unknown" });
  expect(result(await send(input, second))).toMatchObject({ receipt: { status: "unknown" } });
  expect(calls).toHaveLength(2);
});

test.each([
  { fault: "nothing written", proven: true },
  { fault: "written, reply lost", proven: false },
  { fault: "nothing written, nothing readable", proven: false },
])("a failed registration is not sent only when the Host proves it ($fault)", async ({ fault, proven }) => {
  const { submitPhoneSessionInput } = await import("../mobile-remote/session-v2-input.js");
  let broken = true;
  const runs: unknown[] = [];
  const h = await host(
    async (_channel, params, ctx) => {
      runs.push(params.clientMessageId);
      ctx.progress!.handedOff();
      h.record(params.clientMessageId as string, params);
      ctx.progress!.accepted();
    },
    undefined,
    false,
    (request) => async (...args) => {
      const reserve = args[4];
      if (broken && reserve && fault === "written, reply lost") await request(...args);
      if (broken && (reserve || fault.endsWith("readable"))) throw Error("database or disk is full");
      return request(...args);
    },
  );
  const phone = h.f.phone();
  const fromPhone = () =>
    submitPhoneSessionInput(
      {
        lookup: (_, query) => h.methods.mobileRead(receipt, query, phone),
        reserve: (_, input) => h.methods.mobileReserve(input, phone),
        reject: async () => {},
        capture: async () => ({
          cwd: h.f.main, projectId: h.f.scope.projectId, assertCurrent() {}, release() {},
        }),
        async dispatch(_, token) {
          h.methods.takeMobileInput(token);
          runs.push("phone");
          h.record("phone", { sessionInputToken: token });
          return { status: "accepted", cwd: h.f.main, clientMessageId: "phone", attachments: [] };
        },
      },
      {
        viewerId: "tab", deviceId: "a",
        params: { ...h.key("phone"), channel: "mobile", input: { text: "hi" } },
      },
      new AbortController().signal,
    ).catch((error) => ({ error }));

  for (const answer of [await h.send("desktop"), await fromPhone()]) {
    expect(answer).toHaveProperty("error");
    const { data } = (answer as { error: { data?: unknown } }).error;
    expect(data).toEqual(proven ? { delivery: "not_sent" } : undefined);
  }
  expect(runs).toEqual([]);
  broken = false;
  if (fault === "written, reply lost") {
    expect(await h.read("desktop")).toMatchObject({ status: "unknown" });
    return;
  }
  // The same key goes through once the disk has room again.
  expect(await h.read("desktop")).toMatchObject({ status: "missing" });
  expect(result(await h.send("desktop"))).toMatchObject({ receipt: { status: "accepted" } });
  expect(await fromPhone()).toMatchObject({ result: { receipt: { status: "accepted" } } });
  expect(runs).toEqual(["desktop", "phone"]);
});

test("only a reserved external draft may start, and registration alone is not acceptance", async () => {
  const sessionId = "s-ext-" + randomUUID();
  const scopeOf = (): typeof h.f.scope => ({ ...h.f.scope, sessionId });
  const calls: string[] = [];
  const target = randomUUID();
  let token: string | undefined;
  const bridge = new DesktopHostServer("1", new Map([
    ["external/start", { async run(ctx, params) {
      const scope = scopeOf();
      const { db } = storage();
      const { manager, main: cwd, rootId } = h.f;
      calls.push("start");
      expect(params).toEqual({ sessionId, cwd, modelKey: "codex/test", sessionBrief: "brief" });
      const key = { ...scope, operationId: "op", inputId: "first" };
      const reservation = await db.request<{ token: string }>(
        "session-v2/inputReservation", [key, [rootId], "desktop", undefined, false, undefined,
          [{ rootId, identity: "fixture" }]],
      );
      token = ctx.progress?.draftToken;
      expect(token).toBeString();
      expect(reservation?.token).toBe(token);
      const proofId = randomUUID();
      const { state } = manager.create(cwd, "test", "codex", sessionId, null, "desktop", "work", false, undefined, {
        project: { projectId: scope.projectId, mainRootId: rootId },
        proof: { id: proofId, origin: "desktop", runtime: "codex" },
      });
      const command = { ...scope, cwd, rootId, createdAt: state.startedAt, proofId,
        incarnation: state.sessionV2Creation!.coverage, source: { origin: "desktop", runtime: "codex" },
        settings: { model: "codex/test" } };
      const commit = (draftToken?: string) => db.request("session-v2/commitCreation", { ...command, draftToken });
      expect(await commit()).toBe("conflict");
      expect(await commit("forged")).toBe("conflict");
      expect(await commit(token)).toBe("created");
      expect(await commit(token)).toBe("duplicate");
      return { submissionTarget: target };
    } }],
    ["external/send", { async run(ctx, params) {
      calls.push("send");
      expect(params).toEqual({ sessionId, text: "hello", clientMessageId: "first",
        submissionTarget: target, sessionInputToken: token });
      ctx.progress!.handedOff();
      throw Error("connection lost after startup");
    } }],
  ]));
  const h = await host((...args) => bridge.dispatchSessionInput(...args));
  const scope = scopeOf();
  try {
    const { draftId } = result(await h.desktop("session-v2/sessions/prepareDraft", scope));
    const key = { ...scope, inputId: "first", operationId: "op" };
    const startup = { modelKey: "codex/test", sessionBrief: "brief" };
    const send = (patch = {}) => h.desktop(submit, { ...key, channel: "external",
      input: { text: "hello", target: { kind: "draft", draftId }, startup, ...patch } });
    for (const patch of [{ startup: undefined }, { submissionTarget: target },
      { startup: { ...startup, cwd: "/" } }, { startup: { ...startup, draftToken: "forged" } },
      { startup: { ...startup, developerInstructions: "override" } }])
      expect(await send(patch)).toHaveProperty("error");
    expect(calls).toEqual([]);
    await send();
    expect(calls).toEqual(["start", "send"]);
    expect(result(await h.desktop(receipt, key)).status).toBe("unknown");
    expect(result(await send())).toMatchObject({ receipt: { status: "unknown" } });
    expect(calls).toHaveLength(2);
    const record = await storage().db.request("session-v2/sessionRecord", [scope, [h.f.rootId]]);
    expect(record).toMatchObject({ settings: { model: "codex/test" } });
  } finally {
    rmSync(join(h.f.manager.getStorageDir(), sessionId), { recursive: true, force: true });
  }
});

test("first input commits the worker's admitted choices with the durable user row", async () => {
  const sessionId = "s-admit-" + randomUUID();
  let runs = 0;
  const h = await host(async (_, params, ctx) => {
    runs++;
    const { manager, main: cwd, rootId, scope: { projectId } } = h.f;
    const proofId = randomUUID();
    await ctx.progress!.stageCreation!({
      sessionId, proofId, projectId, rootId, cwd, settings: { model: "accepted-model" },
    });
    ctx.progress!.handedOff();
    manager.create(cwd, "fixture", "openai", sessionId, null, "desktop", "work", false, undefined, {
      capture: true, project: { projectId, mainRootId: rootId },
      proof: { id: proofId, origin: "desktop", runtime: "native" },
    });
    appendFileSync(join(manager.getStorageDir(), sessionId, "transcript.jsonl"), JSON.stringify({
      type: "message", id: "first-turn", data: { role: "user", clientMessageId: "i",
        content: "hello", sessionInputToken: params.sessionInputToken },
    }) + "\n");
    ctx.progress!.accepted();
  });
  const scope = { ...h.f.scope, sessionId };
  const key = { ...scope, inputId: "i", operationId: "op" };
  try {
    const initial = await storage().db.request<{ directoryVersion: number }>(
      "session-v2/sessionRecord", [h.f.scope, [h.f.rootId]],
    );
    const { draftId } = result(await h.desktop("session-v2/sessions/prepareDraft", scope));
    const send = () => h.desktop(submit, {
      ...key, channel: "native", input: { task: "hello", target: { kind: "draft", draftId } },
    });
    const accepted = { ...key, status: "accepted", turnId: "first-turn" };
    expect(result(await send())).toEqual({ receipt: accepted });
    expect(result(await h.desktop(receipt, key))).toEqual(accepted);
    expect(result(await send())).toEqual({ receipt: accepted });
    expect(runs).toBe(1);
    const record = await storage().db.request("session-v2/sessionRecord", [scope, [h.f.rootId]]);
    expect(record).toMatchObject({
      settings: { model: "accepted-model" }, directoryVersion: initial!.directoryVersion + 1,
    });
  } finally {
    rmSync(join(h.f.manager.getStorageDir(), sessionId), { recursive: true, force: true });
  }
});

test("Goal input is versioned, reserved once, and never forwards client control fields", async () => {
  const calls: Record<string, unknown>[] = [];
  const h = await host(async (_, params, ctx) => {
    calls.push(params);
    ctx.progress!.handedOff();
    h.record(params.clientMessageId as string, params);
    ctx.progress!.accepted();
  });
  const send = (id: string, action: object, fields = {}) =>
    h.desktop(submit, { ...h.key(id), channel: "native", input: { task: "work", action, ...fields } });
  const revision = { goalId: "g1", revision: 2 };
  const start = { kind: "startGoal", objective: "finish", expected: null };
  for (const bad of [
    { ...start, objective: " " }, { ...start, paused: true },
    { kind: "continueGoal", ...revision, revision: 0 }, { kind: "continueGoal" },
  ]) expect(await send("bad", bad)).toHaveProperty("error");
  expect(await send("bad", start, { disableGoal: true })).toHaveProperty("error");
  expect(await send("bad", start, { mobileGoalBase: revision })).toHaveProperty("error");
  expect(calls).toHaveLength(0);
  for (let i = 0; i < 2; i++)
    expect(result(await send("a", start))).toMatchObject({ receipt: { turnId: "turn-a" } });
  expect(await send("a", { ...start, objective: "different" })).toMatchObject({ error: { code: -32022 } });
  expect(result(await send("b", { ...start, expected: revision }))).toMatchObject({ receipt: { status: "accepted" } });
  expect(result(await send("c", { kind: "continueGoal", ...revision }))).toMatchObject({ receipt: { status: "accepted" } });
  const questionKey = JSON.stringify(["g1", 2, "which?"]);
  const answer = { kind: "answerGoal", ...revision, questionKey };
  expect(await send("wrong", { ...answer, revision: 3 })).toHaveProperty("error");
  expect(await send("wrong", { ...answer, questionKey: "broken" })).toHaveProperty("error");
  expect(result(await send("reply", answer))).toMatchObject({ receipt: { status: "accepted" } });
  expect(calls).toHaveLength(4);
  expect(calls[3]).toMatchObject({ goalContinuation: { ...revision, questionKey } });
  expect(calls[0]).toMatchObject({ goal: "finish", mobileGoalBase: null });
  expect(calls[1]).toMatchObject({ goal: "finish", mobileGoalBase: revision });
  expect(calls[2]).toMatchObject({ goalContinuation: revision });
  expect(calls[2]).not.toHaveProperty("goal");
  for (const params of calls) {
    expect(params).not.toHaveProperty("action");
    expect(params.sessionInputToken).toBeString();
  }
});

test("a live Goal answer keeps the physical run, and a declined answer starts once under the same key", async () => {
  const calls: string[] = [];
  const questionKey = JSON.stringify(["g", 1, "which?"]);
  const runtime = new DesktopHostServer("1", new Map([
    ["external/answerRunningGoal", { run(ctx, p) {
      calls.push("answer");
      expect(p?.key).toBe(questionKey);
      if (p?.clientMessageId === "parked") return false;
      ctx.progress!.handedOff();
      const path = join(h.f.manager.getStorageDir(), h.f.address.sessionId, "transcript.jsonl");
      appendFileSync(path, JSON.stringify({ type: "message", id: "choice-row", data: {
        role: "user", source: "goal-control", content: "yes", clientMessageId: "live",
        sessionInputToken: p?.sessionInputToken, externalRuntimeSubmission: { sourceRunId: "physical" },
      } }) + "\n");
      return true;
    } }],
    ["external/send", { run(ctx, p) {
      calls.push("send");
      ctx.progress!.handedOff();
      h.record("parked", p!);
      ctx.progress!.accepted();
    } }],
  ]));
  const h = await host((...args) => runtime.dispatchSessionInput(...args));
  const answer = (id: string) => h.desktop(submit, { ...h.key(id), channel: "external", input: {
    text: "yes", action: { kind: "answerGoal", goalId: "g", revision: 1, questionKey },
  } });
  for (let i = 0; i < 2; i++) {
    expect(result(await answer("live"))).toMatchObject({ receipt: { turnId: "physical" } });
    expect(result(await answer("parked"))).toMatchObject({ receipt: { turnId: "turn-parked" } });
  }
  expect(calls).toEqual(["answer", "answer", "send"]);
});

test("an accepted input is answered while its turn is still running", async () => {
  const turn = Promise.withResolvers<unknown>();
  const h = await host(async (_channel, params, ctx) => {
    ctx.progress!.handedOff();
    h.record("a", params);
    ctx.progress!.accepted();
    return turn.promise;
  });
  expect(result(await h.send("a"))).toEqual({
    receipt: { ...h.key("a"), status: "accepted", turnId: "turn-a" },
  });
  turn.reject(new Error("the model failed later"));
  expect(await h.read("a")).toMatchObject({ status: "accepted", turnId: "turn-a" });
});

test("an occupied writer blocks stale sends and queue claims but preserves an accepted receipt", async () => {
  let calls = 0;
  const writers = new SessionWriters(() => {}, async () => { throw Error("Unexpected fork"); });
  const h = await host(async (_channel, params, ctx) => {
    calls++;
    ctx.progress!.handedOff();
    h.record("original", params);
    ctx.progress!.accepted();
    return new Promise(() => {});
  }, undefined, true, undefined, writers);
  const accepted = result(await h.send("original"));
  expect(accepted).toMatchObject({ receipt: { status: "accepted" } });
  const { sessionId, projectId } = h.f.scope;
  writers.report(sessionId, {
    projectId, cwd: h.f.main, createdAt: h.f.state.startedAt,
    retry: async () => false,
    fork: async () => { throw Error("Unexpected fork"); },
  });
  expect(result(await h.send("original"))).toEqual(accepted);
  expect(await h.send("late")).toMatchObject({ error: { code: -32012 } });
  expect(await h.read("late")).toMatchObject({ status: "missing" });
  const queue = (action: object) => h.desktop("session-v2/sessions/queue", { ...h.f.address, action });
  const { generation } = result(await queue({ kind: "read" }));
  const { version } = result(await queue({
    kind: "enqueue", generation, item: { id: "later", inputId: "later", text: "hi" },
  }));
  expect(await queue({ kind: "claim", generation, id: "later", mode: "send", expected: version }))
    .toHaveProperty("error");
  expect(calls).toBe(1);
});

test("a refused desktop queue submission retains the rejection and retry dispatches one fresh input", async () => {
  const runs: string[] = [];
  const h = await host(async (_channel, params, ctx) => {
    const key = String(params.clientMessageId);
    runs.push(key);
    ctx.progress!.handedOff();
    if (key === "a") return { reason: "image_error", text: "unsupported", turnCount: 0 };
    h.record(key, params);
    ctx.progress!.accepted();
    return new Promise(() => {});
  }, undefined, true);
  const queue = async (action: object) => result(await h.desktop("session-v2/sessions/queue",
    { ...h.f.address, action })) as import("@cjhyy/code-shell-core/session-v2").SessionV3Result<"session-v2/sessions/queue">;
  const { generation } = await queue({ kind: "read" });
  const push = await queue({ kind: "enqueue", generation, item: { id: "a", inputId: "a", text: "hi" } });
  const held = await queue({ kind: "claim", generation, id: "a", mode: "send", expected: push.version });
  expect(result(await h.send("a"))).toMatchObject({ receipt: { status: "rejected" } });
  const failed = await queue({ kind: "resolve", id: "a", token: held.token, generation, outcome: "unconfirmed" });
  expect(failed.items[0]).toMatchObject({ status: "rejected", retryable: true });
  const retry = await queue({ kind: "retry", generation, expected: failed.version, id: "a" });
  const { id, inputId } = retry.items[0]!;
  expect(inputId).not.toBe("a");
  await queue({ kind: "claim", generation, mode: "send", expected: retry.version, id });
  expect(result(await h.send(inputId))).toMatchObject({ receipt: { status: "accepted" } });
  expect(result(await h.send(inputId))).toMatchObject({ receipt: { status: "accepted" } });
  expect(await h.read("a")).toMatchObject({ status: "rejected" });
  expect(runs).toEqual(["a", inputId]);
  expect((await queue({ kind: "read" })).items).toEqual([]);
});

test("an input the Engine refuses before opening a turn leaves a rejection receipt", async () => {
  let runs = 0;
  const h = await host(async (_channel, _params, ctx) => {
    runs++;
    ctx.progress!.handedOff();
    return { reason: "image_error", text: "ERROR: this model cannot read images", turnCount: 0 };
  });
  const rejected = {
    ...h.key("a"),
    status: "rejected",
    message: "this model cannot read images",
  };
  expect(result(await h.send("a"))).toEqual({ receipt: rejected });
  expect(await h.read("a")).toEqual(rejected);
  expect(result(await h.send("a"))).toEqual({ receipt: rejected });
  expect(runs).toBe(1);
});

test("a refused admission and a worker's own error are rejections; a lost worker is unknown", async () => {
  const failures: Record<string, (ctx: HostRequestContext) => never> = {
    archived: () => {
      throw new WorkerCommandError({ code: -32001, message: "Session is archived" });
    },
    answered: (ctx) => {
      ctx.progress!.handedOff();
      throw new WorkerCommandError({ code: -32602, message: "No such model" });
    },
    lost: (ctx) => {
      ctx.progress!.handedOff();
      throw new WorkerCommandError({
        code: -32002,
        message: "Worker request ended: workerExit",
        data: { delivery: "unknown" },
      });
    },
  };
  const h = await host(async (_channel, params, ctx) =>
    failures[params.clientMessageId as string]!(ctx),
  );
  await h.send("archived");
  expect(await h.read("archived")).toMatchObject({
    status: "rejected",
    message: "Session is archived",
  });
  await h.send("answered");
  expect(await h.read("answered")).toMatchObject({ status: "rejected", message: "No such model" });
  expect(await h.send("lost")).toMatchObject({ error: { code: -32002 } });
  expect(await h.read("lost")).toMatchObject({ status: "unknown" });
});

test("two inputs reach the worker in the order they were sent, without waiting for a turn", async () => {
  const admission = Promise.withResolvers<void>();
  const order: string[] = [];
  const h = await host(async (_channel, params, ctx) => {
    const id = params.clientMessageId as string;
    if (id === "a") await admission.promise;
    ctx.progress!.handedOff();
    order.push(id);
    h.record(id, params);
    ctx.progress!.accepted();
    return new Promise(() => {});
  });
  const replies = [h.send("a"), h.send("b")];
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(order).toEqual([]);
  admission.resolve();
  for (const reply of await Promise.all(replies))
    expect(result(reply)).toMatchObject({ receipt: { status: "accepted" } });
  expect(order).toEqual(["a", "b"]);
});

test("Stop during admission rejects the input instead of letting it start afterwards", async () => {
  const commands = new SessionCommandQueue();
  const admitting = Promise.withResolvers<void>();
  const admission = Promise.withResolvers<void>();
  let sent = false;
  const h = await host(async (_channel, _params, ctx) => {
    admitting.resolve();
    await admission.promise;
    ctx.assertCurrent();
    sent = true;
    return new Promise(() => {});
  }, commands);
  const reply = h.send("a");
  await admitting.promise;
  commands.stop(h.f.address.sessionId);
  admission.resolve();
  expect(result(await reply)).toMatchObject({ receipt: { status: "rejected" } });
  expect(sent).toBe(false);
});

test("a phone reservation survives external startup beyond its lost-owner deadline", async () => {
  const { submitPhoneSessionInput } = await import("../mobile-remote/session-v2-input.js");
  const commands = new SessionCommandQueue();
  const h = await host(async () => { throw Error("unexpected desktop dispatch"); }, commands);
  const key = h.key("slow-phone");
  const phone = h.f.phone();
  let renewals = 0;
  let sent = 0;
  const reply = await submitPhoneSessionInput(
    {
      lookup: (_, query) => h.methods.mobileRead(receipt, query, phone),
      reserve: (_, input) => h.methods.mobileReserve(input, phone),
      renew: async (token) => {
        renewals++;
        if (renewals === 1) throw Error("lost first heartbeat");
        return h.methods.renewMobileInput(token);
      },
      reject: async (scope, token, message) => {
        await storage().db.request("session-v2/rejectInput", [scope, token, message]);
      },
      async capture() {
        return { cwd: h.f.main, projectId: key.projectId, assertCurrent() {}, release() {} };
      },
      async dispatch(_, token) {
        await new Promise((resolve) => setTimeout(resolve, 10_200));
        h.methods.takeMobileInput(token);
        sent++;
        h.record(key.inputId, { sessionInputToken: token });
        expect(h.methods.renewMobileInput(token)).toBe(false);
        return { status: "accepted", cwd: h.f.main, clientMessageId: key.inputId, attachments: [] };
      },
    },
    {
      viewerId: "tab",
      deviceId: "a",
      params: { ...key, channel: "mobile", input: { text: "hi", modelKey: "codex/test" } },
    },
    new AbortController().signal,
  );
  expect(reply).toMatchObject({ result: { receipt: { status: "accepted" } } });
  expect(renewals).toBeGreaterThan(1);
  expect(sent).toBe(1);
  expect(commands.size).toBe(0);
});

test("a stopped phone handoff replays a rejection and permits exactly one new key", async () => {
  const { submitPhoneSessionInput } = await import("../mobile-remote/session-v2-input.js");
  const commands = new SessionCommandQueue();
  const h = await host(async () => { throw Error("unexpected desktop dispatch"); }, commands);
  const phone = h.f.phone();
  const attempts: string[] = [];
  const sent: string[] = [];
  const send = (id: string) => submitPhoneSessionInput(
    {
      lookup: (_, query) => h.methods.mobileRead(receipt, query, phone),
      reserve: (_, input) => h.methods.mobileReserve(input, phone),
      async reject(key, token, message) {
        await storage().db.request("session-v2/rejectInput", [key, token, message]);
      },
      async capture() {
        return { cwd: h.f.main, projectId: h.f.scope.projectId, assertCurrent() {}, release() {} };
      },
      async dispatch(_, token) {
        attempts.push(id);
        if (id === "stopped") commands.stop(h.f.scope.sessionId);
        try {
          h.methods.takeMobileInput(token);
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "SESSION_COMMAND_STOPPED")
            return { status: "rejected", message: error.message };
          throw error;
        }
        sent.push(id);
        h.record(id, { sessionInputToken: token });
        return { status: "accepted", cwd: h.f.main, clientMessageId: id, attachments: [] };
      },
    },
    {
      viewerId: "tab", deviceId: "a",
      params: { ...h.key(id), channel: "mobile", input: { text: "hi", modelKey: "codex/test" } },
    },
    new AbortController().signal,
  );
  for (const id of ["stopped", "stopped", "resend", "resend"]) {
    const status = id === "stopped" ? "rejected" : "accepted";
    expect(await send(id)).toMatchObject({ result: { receipt: { status } } });
  }
  expect(attempts).toEqual(["stopped", "resend"]);
  expect(sent).toEqual(["resend"]);
  expect(commands.size).toBe(0);
});

test("a phone input holds its Session's place until the worker takes it", async () => {
  const commands = new SessionCommandQueue();
  const order: string[] = [];
  const h = await host(async (_channel, params, ctx) => {
    ctx.progress!.handedOff();
    order.push("desktop");
    h.record("desk", params);
    ctx.progress!.accepted();
    return new Promise(() => {});
  }, commands);
  const phone = h.f.phone();
  const admitted = await h.methods.mobileReserve(
    { ...h.key("phone"), channel: "mobile", input: { text: "from the phone" } },
    phone,
    { rootId: h.f.rootId, identity: "fixture" },
  );
  expect(admitted).toMatchObject({ registered: true });
  if (!("token" in admitted)) throw new Error("Expected a reservation");
  const lookup = await h.methods.mobileRead(receipt, h.key("phone"), phone);
  expect(lookup).toMatchObject({ result: { status: "unknown" } });
  expect(commands.size).toBe(1);
  const desktop = h.send("desk");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(order).toEqual([]);
  order.push("phone");
  h.methods.takeMobileInput(admitted.token);
  expect(() => h.methods.takeMobileInput(admitted.token)).toThrow();
  expect(result(await desktop)).toMatchObject({ receipt: { status: "accepted" } });
  expect(order).toEqual(["phone", "desktop"]);

  const next = await h.methods.mobileReserve(
    { ...h.key("phone-2"), channel: "mobile", input: { text: "stopped" } },
    phone,
  );
  if (!("token" in next)) throw new Error("Expected a reservation");
  await h.methods.mobileRead(receipt, h.key("phone-2"), phone);
  commands.stop(h.f.address.sessionId);
  expect(h.methods.renewMobileInput(next.token)).toBe(false);
  expect(() => h.methods.takeMobileInput(next.token)).toThrow(
    expect.objectContaining({ code: "SESSION_COMMAND_STOPPED", message: "已停止，消息没有发送。" }),
  );
  expect(commands.size).toBe(0);
});

test.each(["codex/test", "claude-code/test"])(
  "a changed handoff returns the same receipt and dispatches the winning context once: %s", async model => {
    const calls: unknown[] = [];
    const h = await host(async (channel, params, ctx) => {
      calls.push({ channel, params });
      ctx.progress!.handedOff();
      h.record("paged", params);
      ctx.progress!.accepted();
      return new Promise(() => {});
    });
    const key = h.key("paged");
    const send = (initialContext: string) => h.desktop(submit, {
      ...key, channel: "work", input: { task: "hi", model, initialContext },
    });
    const accepted = { receipt: { ...key, status: "accepted", turnId: "turn-paged" } };
    expect(result(await send("earlier and recent"))).toEqual(accepted);
    expect(result(await send("recent"))).toEqual(accepted);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      channel: "external", params: { text: "hi", startup: { modelKey: model, initialContext: "earlier and recent" } },
    });
  },
);

test("a workflow cannot silently drop its ordered recipient checks on an external runtime", async () => {
  let calls = 0;
  const h = await host(async () => { calls++; return {}; });
  const response = await h.desktop(submit, { ...h.key("workflow"), channel: "work",
    input: { task: "Review", model: "codex/test", sessionMessagePlan: { members: ["peer"], steps: [["peer"]] } },
  });
  expect(response).toHaveProperty("error");
  expect(calls).toBe(0);
});

test("a late original work request after a project reorder returns the accepted turn", async () => {
  let calls = 0;
  const h = await host(async (_channel, params, ctx) => {
    calls++;
    ctx.progress!.handedOff();
    h.record("retry", params);
    ctx.progress!.accepted();
    return new Promise(() => {});
  });
  const key = h.key("retry");
  const send = (ids: string[]) => h.desktop(submit, {
    ...key,
    channel: "work",
    input: {
      task: "hi",
      sessionMessageTargets: ids.map(sessionId => ({ sessionId, title: sessionId, workspaceRoot: "/workspace" })),
    },
  });
  const accepted = { receipt: { ...key, status: "accepted", turnId: "turn-retry" } };
  expect(result(await send(["peer", key.sessionId]))).toEqual(accepted);
  expect(result(await send([key.sessionId, "peer"]))).toEqual(accepted);
  expect(calls).toBe(1);
});

test.each(["fixture-native", "codex/test", "claude-code/test"])(
  "canonical work input keeps one receipt through adapter translation: %s", async model => {
    const calls: unknown[] = [];
    const h = await host(async (channel, params, ctx) => {
      calls.push({ channel, params });
      ctx.progress!.handedOff();
      throw Error("transport lost");
    });
    const key = h.key("work");
    const peer = { sessionId: "peer", title: "Old", workspaceRoot: "/workspace" };
    const input = { task: "hi", model, permissionMode: "acceptEdits", sessionMessageTargets: [peer] };
    const send = (fields = input) => h.desktop(submit, { ...key, input: fields, channel: "work" });
    // A failed transport cannot deliver a receipt. Reconcile from the
    // reservation and verify even an explicit repeat never calls the adapter.
    expect(await send()).toHaveProperty("error");
    expect(await h.read("work")).toMatchObject({ status: "unknown" });
    expect(result(await send())).toMatchObject({ receipt: { status: "unknown" } });
    expect(result(await send({ ...input, sessionMessageTargets: [{ ...peer, title: "New" }] })))
      .toMatchObject({ receipt: { status: "unknown" } });
    expect(await send({ ...input, task: "different" })).toHaveProperty("error");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject(model === "fixture-native"
      ? { channel: "native", params: input }
      : { channel: "external", params: { text: "hi",
          startup: { modelKey: model, permissionMode: "acceptEdits" } } });
  },
);
