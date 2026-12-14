// Regression cases from the 6.3 Astra in-process review, adapted to this checkout.
import { afterEach, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { Transcript } from "@cjhyy/code-shell-core";
import { acpAdapter } from "../../../coding/src/external-runtimes/adapters/acp";
import { parseExternalRuntimeDescriptor } from "../../../coding/src/external-runtimes/registry/descriptor";
import {
  askUserApprovalRequest,
  ExternalRuntimeApprovals,
  settleWindowDecision,
} from "./external-runtime-approvals";
import { externalRuntimeApprovalOptions } from "./external-runtime-native-approvals";
import {
  ExternalRuntimeSessionRecorder,
  bindExternalRuntimeOutput,
} from "./external-runtime-state";
import { transcriptToFoldItems } from "./transcript-reader";
import { foldTranscript } from "../renderer/automation/foldTranscript";
import { projectAskUserToolCards } from "../renderer/messages/askUserToolProjection";
import { readApprovalSubmission, externalDecisionPayload } from "../preload/approval-submission";
import { submitAskUserAnswer } from "../renderer/app/submitAskUserAnswer";
import { transcriptsReducer } from "../renderer/transcriptsReducer";
import { findAskUserOrigin } from "../renderer/streamRouting";
import { questionAnswerTooLong } from "../shared/structured-question-answer";
import type { ExternalRuntimeSessionOptions } from "@cjhyy/code-shell-capability-coding/external-runtimes";

const q = "选哪一项？",
  provider = "memory-peer",
  biz = "memory-business";
const clean: Array<() => Promise<void>> = [];
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(async () => {
  for (const stop of clean.splice(0).reverse()) await stop();
});
const text = { type: "string" },
  one = (...labels: string[]) => ({ ...text, enum: labels }),
  many = (...labels: string[]) => ({ type: "array", items: one(...labels) });
function form(id: string | number, field: any = text, name = "字段 / v.2", sessionId = provider) {
  return {
    id,
    method: "elicitation/create",
    params: {
      mode: "form",
      sessionId,
      message: q,
      requestedSchema: { type: "object", properties: { [name]: field }, required: [name] },
    },
  };
}
function router(owner = 33, other = false) {
  const cards: any[] = [],
    closed: any[] = [],
    log: any[] = [],
    failures: any[] = [];
  const w = (id: number) => ({
    isDestroyed: () => false,
    webContents: {
      id,
      send: (c: string, p: any) => {
        const row = { target: id, ...structuredClone(p) };
        if (c.endsWith("approvalRequest")) cards.push(row);
        else if (c.endsWith("approvalResolved")) closed.push(row);
        else throw Error("unexpected channel");
      },
    },
  });
  const a = new ExternalRuntimeApprovals({
    windows: () => [w(other ? 42 : 33)] as any,
    ownerWebContentsId: () => owner,
    approvalLog: {
      append: (e: any) => void log.push(e),
      failed: (e: any) => void failures.push(e),
    },
  });
  return { a, cards, closed, log, failures };
}
const tr = (k: string) => k;
async function start({
  sessionId = biz,
  route = router(),
  hostId = sessionId,
  grant = true,
  enabled = true,
  allowAsk = true,
}: {
  sessionId?: string;
  route?: ReturnType<typeof router>;
  hostId?: string;
  grant?: boolean;
  enabled?: boolean;
  allowAsk?: boolean;
} = {}) {
  const { a, cards, failures } = route;
  const readable = new PassThrough(),
    writable = new PassThrough(),
    revoke = new AbortController();
  const iter = createInterface({ input: writable })[Symbol.asyncIterator]();
  const wire: any[] = [];
  const send = (...msgs: any[]) =>
    readable.write(msgs.map((v) => JSON.stringify({ jsonrpc: "2.0", ...v }) + "\n").join(""));
  async function read() {
    const frame = await iter.next();
    if (frame.done) throw Error("wire closed");
    const v = JSON.parse(frame.value);
    wire.push(v);
    return v;
  }
  const transport = {
    readable,
    writable,
    async close() {
      readable.destroy();
      writable.end();
    },
  };
  const t = Transcript.inMemory(sessionId);
  const live: any[] = [],
    j: any[] = [],
    states: any[] = [],
    errors: any[] = [];
  const usage = {
    promptTokens: 0,
    completionTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };
  const rec: any = Object.assign(Object.create(ExternalRuntimeSessionRecorder.prototype), {
    runId: "mem-turn",
    sessionId,
    runClosed: false,
    assertOwner() {},
    transcript: t,
    manager: {
      updateSessionRunState: (id: any, run: any, fn: any) =>
        states.push([id, run, fn({ tokenUsage: { ...usage, totalTokens: 0 } })]),
    },
    pendingToolBlocks: [],
    deferredToolUses: new Map(),
    unresolvedTools: new Map(),
    receipts: new Map(),
    receiptOperations: new Map(),
    usage,
    usageAtTurnStart: { ...usage },
    textBuffer: "",
    finalText: "",
    replyText: "",
    journal: {},
    deltaJournal: {
      commitWith(ev: any) {
        j.push(JSON.parse(JSON.stringify(ev)));
        return "mem-" + j.length;
      },
    },
  });
  const lifecycle: any = { active: true, turnActive: true, goalRunActive: false };
  const { forwardEvent } = bindExternalRuntimeOutput({
    sessionId,
    recorder: rec,
    lifecycle,
    currentEntry: () => undefined,
    emit: (ev: any) => live.push(ev),
    finishOperations: () => errors.push("output failure"),
    needsOperationFinalization: () => false,
    finalizeOperations: (r) => r,
    observeUsage: () => {},
  });
  const auth = { enabled };
  const options = externalRuntimeApprovalOptions({
    sessionId: hostId,
    policy: {} as any,
    readOnly: true,
    current: () => lifecycle.active && !revoke.signal.aborted,
    ask: allowAsk ? a.request.bind(a, hostId) : undefined,
    onEvent: forwardEvent,
  });
  const descriptor = parseExternalRuntimeDescriptor({
    id: "memory-peer",
    protocol: "acp",
    displayName: "Memory",
    launch: { command: "unused" },
  });
  const opts: ExternalRuntimeSessionOptions = {
    kind: "acp",
    projectTrusted: true,
    cwd: process.cwd(),
    businessSessionId: sessionId,
    permissionMode: "default",
    registry: {} as ExternalRuntimeSessionOptions["registry"],
    presetRules: [],
    planMode: false,
    visibility: {} as ExternalRuntimeSessionOptions["visibility"],
    admission: {
      descriptor,
      revision: "memory-only",
      command: "/unused-synthetic",
      environment: {},
      assertCurrent: () => revoke.signal.throwIfAborted(),
      signal: revoke.signal,
      acpProcess: { cwd: process.cwd(), open: async () => transport },
      ...(grant ? { acpStructuredQuestions: true } : {}),
    },
    getRuntimeToolAuthorization: () => auth.enabled,
    ...options,
  };
  acpAdapter.validateStart!(opts);
  const connecting = acpAdapter.prepare({ descriptor, options: opts, host: {} as any }).connect({
    bridge: {
      url: "http://127.0.0.1:43210/mcp",
      token: "synthetic-unused",
      tokenEnvVar: "SYNTHETIC_MCP_TOKEN",
      close: async () => {},
    },
    exposedToolNames: [],
    hostMcpServers: [],
    own() {},
    disconnected() {},
    log() {},
  });
  clean.push(async () => {
    revoke.abort();
    await connecting.then(
      (c) => c.close(),
      () => {},
    );
    await transport.close();
  });
  const init = await read();
  send({ id: init.id, result: { protocolVersion: 1 } });
  const setup = await read();
  expect(setup.params.mcpServers).toEqual([]);
  send({ id: setup.id, result: { sessionId: provider } });
  const runtime = await connecting,
    turn = await runtime.send({ text: "only memory" }, forwardEvent),
    prompt = await read();
  const stop = (reason = "end_turn") => send({ id: prompt.id, result: { stopReason: reason } });
  const complete = async () => {
    await turn.done;
    await tick();
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
    expect(lifecycle.faulted).toBeFalsy();
    expect(lifecycle.turnActive).toBe(false);
    expect(rec.runClosed).toBe(true);
    expect(rec.unresolvedTools.size).toBe(0);
    expect(rec.deferredToolUses.size).toBe(0);
    expect(states).toHaveLength(1);
    expect(t.getEvents("external_run_result")).toHaveLength(1);
    expect(j.filter((e) => e.type === "turn_complete")).toHaveLength(1);
    const items = transcriptToFoldItems(
      t
        .getEvents()
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const cold: any[] = foldTranscript(items).messages;
    const projected: any[] = projectAskUserToolCards(cold, tr as any) as any;
    return {
      items,
      cold,
      projected,
      results: t.getEvents("tool_result").map((e) => e.data),
      starts: t.getEvents("tool_use").map((e) => e.data),
    };
  };
  async function ask(...frames: any[]) {
    const before = cards.length;
    send(...frames);
    await tick();
    expect(cards).toHaveLength(before + 1);
    return cards.at(-1);
  }
  async function submit(card: any, answer: string, skip = false) {
    const old = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        codeshell: {
          approve: async (input: any) => {
            const p = externalDecisionPayload(readApprovalSubmission([input]));
            const ok = settleWindowDecision(a, p, card.target);
            if (!ok) throw Error("stale");
            return { ok };
          },
        },
      },
    });
    try {
      return await submitAskUserAnswer(sessionId, card.requestId, answer, () => true, skip);
    } finally {
      if (old) Object.defineProperty(globalThis, "window", old);
      else delete (globalThis as any).window;
    }
  }
  return {
    ...route,
    rec,
    turn,
    wire,
    live,
    j,
    t,
    read,
    send,
    ask,
    stop,
    complete,
    submit,
    runtime,
    revoke,
    auth,
    init,
    lifecycle,
    readable,
    forwardEvent,
  };
}
function observation(name: string, row: any) {
  console.log("EVIDENCE", JSON.stringify({ name, ...row }));
}
function uiPayload(card: any, indices: number[], draft = "") {
  const m = card.request.args;
  const labels = Array.from(new Set(indices)).map((i) => m.options[i].label);
  return (
    m.multiSelect
      ? [...labels, ...(draft.trim() ? [draft.trim()] : [])].join(", ")
      : draft.trim() || labels[0] || ""
  ).trim();
}
for (const [caseName, id, name, field, indices, draft, want] of [
  ["free", 0, " 自由.1 ", text, [], "  第一行，A, B！  ", "第一行，A, B！"],
  ["single", "0", "原字段：?", one("选项, 甲", "乙"), [0], "", "选项, 甲"],
  [
    "multi",
    41,
    "列：字段/甲.乙",
    many("中文，甲", "折线、图", "C++: 🐈 / x"),
    [2, 0],
    "",
    ["C++: 🐈 / x", "中文，甲"],
  ],
  ["array-one", "41", "__proto__", many("中文，甲", "蓝、绿"), [1], "", ["蓝、绿"]],
  ["edge-id", '问.号"\\', "constructor", one("甲", "乙"), [0], "", "甲"],
] as any[]) {
  test("round trip " + caseName, async () => {
    const f = await start();
    const req = form(id, field, name),
      card = await f.ask(req, req);
    const args = card.request.args;
    const answer = uiPayload(card, indices, draft);
    expect(f.init.params.clientCapabilities.elicitation).toEqual({ form: {} });
    expect(card.sessionId).toBe(biz);
    expect(card.request.toolName).toBe("__ask_user__");
    expect(args.question).toBe(q);
    expect(args.requestId).toBe(id);
    expect(card.requestId).toStartWith("external-approval-");
    expect(args.toolCallId).toBe(f.j[0].toolCall.id);
    expect(args.multiSelect === true).toBe(Array.isArray(want));
    if (indices.length) expect(args.optionsOnly).toBe(true);
    const bucket = "proj::" + biz;
    let state: any = {};
    const put = (action: any) => (state = transcriptsReducer(state, { bucket, ...action }));
    put({ type: "stream", event: f.live[0] });
    const presentation = {
      type: "ask_user",
      question: q,
      options: args.options,
      optionsOnly: args.optionsOnly,
      multiSelect: !!args.multiSelect,
      requestId: card.requestId,
      toolCallId: args.toolCallId,
      engineSessionId: card.sessionId,
      source: "external-runtime",
    };
    put(presentation);
    put(presentation);
    expect(findAskUserOrigin(state, card.requestId)?.engineSessionId).toBe(biz);
    expect(
      projectAskUserToolCards(state[bucket].messages, tr as any).filter(
        (x) => x.kind === "ask_user",
      ),
    ).toHaveLength(1);
    expect(
      f.a.settleForSession("another", card.requestId, { approved: true, answer: "wrong" }, 33),
    ).toBe(false);
    expect(
      settleWindowDecision(f.a, { requestId: card.requestId, approved: true, answer: "other" }, 44),
    ).toBe(false);
    expect(await f.submit(card, answer)).toBe(true);
    const reply = await f.read();
    expect(reply.id).toBe(id);
    expect(reply.result.action).toBe("accept");
    expect(Object.keys(reply.result.content)).toEqual([name]);
    expect(reply.result.content[name]).toEqual(want);
    expect(
      settleWindowDecision(f.a, { requestId: card.requestId, approved: true, answer: "late" }, 33),
    ).toBe(false);
    f.send(req);
    f.stop();
    const h = await f.complete();
    put({ type: "ask_user_answered", requestId: card.requestId, answer });
    for (const event of f.live.slice(1)) put({ type: "stream", event });
    const visible = projectAskUserToolCards(state[bucket].messages, tr as any);
    expect(visible.filter((x) => x.kind === "ask_user" || x.kind === "tool")).toHaveLength(1);
    expect(f.cards).toHaveLength(1);
    expect(f.closed).toHaveLength(1);
    expect(f.log).toHaveLength(1);
    expect(f.a.pendingCount).toBe(0);
    expect(f.j.map((e) => e.type)).toEqual(["tool_use_start", "tool_result", "turn_complete"]);
    expect(h.starts).toHaveLength(1);
    expect(h.results).toHaveLength(1);
    expect((h.starts[0].args as any).requestId).toBe(id);
    const outcome = { status: "answered", answer };
    expect(h.results[0]).toMatchObject({
      toolCallId: args.toolCallId,
      result: answer,
      question: outcome,
    });
    expect(f.j[1].result.question).toEqual(outcome);
    const tools = h.cold.filter((x) => x.kind === "tool");
    expect(tools).toHaveLength(1);
    expect(JSON.parse(tools[0].args).requestId).toBe(id);
    expect(tools[0].question).toEqual(outcome);
    const shown = h.projected.filter((x) => x.kind === "ask_user");
    expect(shown).toHaveLength(1);
    expect(shown[0].answer).toBe(answer);
    observation(caseName, {
      args,
      reply,
      record: h.results[0],
      cold: tools[0].question,
      rendered: shown[0].answer,
      cards: f.cards.length,
      resolutions: f.closed.length,
      logged: f.log.length,
    });
  });
}
for (const mode of [
  "timeout",
  "withdraw",
  "session-cancel",
  "skip",
  "bare",
  "denial",
  "non-choice",
  "dup-choice",
  "wrong-separator",
  "too-long",
  "max-answer",
]) {
  test("decision " + mode, async () => {
    const f = await start();
    const field = mode.endsWith("answer") || mode === "too-long" ? text : many("甲", "乙");
    const card = await f.ask(form(18, field));
    const rid = card.requestId;
    const decide = (fields: any) =>
      settleWindowDecision(f.a, { requestId: rid, manual: true, ...fields }, 33);
    const input =
      mode === "max-answer"
        ? "字".repeat(8000)
        : mode === "too-long"
          ? "字".repeat(8001)
          : mode === "non-choice"
            ? "甲, 丙"
            : mode === "dup-choice"
              ? "甲, 甲"
              : "甲，乙";
    if (mode === "timeout") expect(f.a.expire(rid)).toBe(true);
    else if (mode === "withdraw") f.send({ method: "$/cancel_request", params: { requestId: 18 } });
    else if (mode === "session-cancel") f.a.cancelSession(biz);
    else if (mode === "skip") expect(await f.submit(card, "skipped-label", true)).toBe(true);
    else if (mode === "bare") expect(decide({ approved: true })).toBe(true);
    else if (mode === "denial") expect(decide({ approved: false, reason: "非回答" })).toBe(true);
    else if (mode === "max-answer") expect(await f.submit(card, input)).toBe(true);
    else {
      expect(f.a.settleForSession(biz, rid, { approved: true, answer: input }, 33)).toBe(false);
      await expect(f.submit(card, input)).rejects.toThrow();
      expect(f.a.pendingCount).toBe(1);
      expect(f.closed).toHaveLength(0);
      expect(f.log).toHaveLength(0);
      expect(f.j.map((event) => event.type)).toEqual(["tool_use_start"]);
      expect(await f.submit(card, "skipped-label", true)).toBe(true);
    }
    const reply = await f.read();
    f.stop();
    const h = await f.complete();
    expect(f.a.pendingCount).toBe(0);
    expect(f.closed).toHaveLength(1);
    expect(decide({ approved: true, answer: "late" })).toBe(false);
    const status =
      mode === "timeout"
        ? "timed_out"
        : ["withdraw", "session-cancel"].includes(mode)
          ? "cancelled"
          : mode === "max-answer"
            ? "answered"
            : "skipped";
    const outcome = status === "answered" ? { status, answer: input } : { status };
    expect(h.results).toHaveLength(1);
    expect(h.results[0].question).toEqual(outcome);
    expect(h.cold.find((x) => x.kind === "tool").question).toEqual(outcome);
    expect(f.j[1].result.question).toEqual(outcome);
    if (status === "answered") expect(reply.result.content["字段 / v.2"]).toBe(input);
    else {
      expect(reply).toEqual({
        id: 18,
        jsonrpc: "2.0",
        result: { action: status === "skipped" ? "decline" : "cancel" },
      });
      expect(h.results[0].result).toBeUndefined();
    }
    if (["timeout", "withdraw", "session-cancel"].includes(mode)) expect(f.log).toHaveLength(0);
    const msg = h.cold.find((x) => x.kind === "tool");
    const projection = projectAskUserToolCards(
      [
        msg,
        {
          kind: "ask_user",
          id: "live",
          toolCallId: card.request.args.toolCallId,
          requestId: rid,
          question: q,
          answer: f.closed[0].answer,
          multiSelect: !!card.request.args.multiSelect,
        },
      ],
      tr as any,
    )[0] as any;
    observation(mode, {
      approved: f.closed[0].approved,
      mainAnswerLength: f.closed[0].answer?.length,
      manualLog: f.log[0]?.result,
      reply: reply.result.action,
      record: status,
      liveShown: projection.answer?.length,
      coldShown: h.projected.find((x) => x.kind === "ask_user")?.answer?.slice(0, 32),
    });
  });
}
for (const mode of ["end_turn", "cancelled", "interrupt", "close", "revoke", "disconnect"]) {
  test("pending at " + mode, async () => {
    const f = await start();
    const card = await f.ask(form(60));
    let closing: Promise<void> | undefined;
    if (mode === "revoke") f.revoke.abort();
    else if (mode === "disconnect") f.readable.end();
    else if (mode === "interrupt" || mode === "close") {
      if (mode === "close") closing = f.runtime.close();
      else await f.runtime.interrupt();
      expect((await f.read()).method).toBe("session/cancel");
      f.stop("cancelled");
    } else f.stop(mode);
    const h = await f.complete();
    await closing;
    if (!["revoke", "disconnect"].includes(mode))
      expect(await f.read()).toEqual({ jsonrpc: "2.0", id: 60, result: { action: "cancel" } });
    expect(f.a.pendingCount).toBe(0);
    expect(f.closed).toHaveLength(1);
    expect(f.log).toHaveLength(0);
    expect(
      settleWindowDecision(
        f.a,
        { requestId: card.requestId, approved: true, manual: true, answer: "late" },
        33,
      ),
    ).toBe(false);
    expect(h.starts).toHaveLength(1);
    expect(h.results).toHaveLength(1);
    expect(h.results[0].toolCallId).toBe(card.request.args.toolCallId);
    expect(h.results[0].result).toBeUndefined();
    expect((h.results[0].question as any)?.answer).toBeUndefined();
    expect(h.cold.filter((x) => x.kind === "tool" && x.status === "running")).toHaveLength(0);
    const tool = h.cold.find((x) => x.kind === "tool");
    expect(h.starts[0].args).toMatchObject({ requestId: 60 });
    expect(tool.question).toEqual({ status: "cancelled" });
    expect(f.j.slice(-2)).toMatchObject([
      {
        type: "tool_result",
        result: { id: card.request.args.toolCallId, question: { status: "cancelled" } },
      },
      { type: "turn_complete" },
    ]);
    expect(h.projected.filter((x) => x.kind === "ask_user")).toHaveLength(1);
    observation(mode, {
      wireResults: f.wire.filter((e) => e.id === 60),
      journal: f.j.map((e) => e.type),
      terminal: f.j.at(-1).reason,
      syntheticError: h.results[0].error,
      question: tool.question ?? null,
      coldStatus: tool.status,
      coldCards: h.projected.filter((x) => x.kind === "ask_user").length,
      pending: f.a.pendingCount,
      closed: f.closed.length,
    });
  });
}
test("simultaneous lookalike IDs, mismatched cancel and exact withdrawal", async () => {
  const f = await start();
  const card = await f.ask(form(17), form("17"));
  expect(await f.read()).toMatchObject({ id: "17", result: { action: "cancel" } });
  f.send({ method: "$/cancel_request", params: { requestId: "17" } });
  await tick();
  expect(f.a.pendingCount).toBe(1);
  f.send({ method: "$/cancel_request", params: { requestId: 17 } });
  expect(await f.read()).toMatchObject({ id: 17, result: { action: "cancel" } });
  f.send(form(17), form("17"));
  const next = await f.ask(form(18));
  expect(next.requestId).not.toBe(card.requestId);
  expect(f.a.settle(card.requestId, { approved: true, answer: "late" }, 33)).toBe(false);
  await f.submit(next, "新答案");
  expect(await f.read()).toMatchObject({
    id: 18,
    result: { action: "accept", content: { "字段 / v.2": "新答案" } },
  });
  f.stop();
  const h = await f.complete();
  expect(h.results.map((x) => x.question)).toEqual([
    { status: "cancelled" },
    { status: "answered", answer: "新答案" },
  ]);
  expect(f.log).toHaveLength(1);
  expect(f.closed).toHaveLength(2);
});
test("business session replacement, same wire ID, old host ID cannot settle new card", async () => {
  const route = router(),
    first = await start({ route });
  const old = await first.ask(form("复用"));
  first.stop("cancelled");
  await first.complete();
  await first.read();
  await first.runtime.close();
  const second = await start({ route, sessionId: "second-biz" });
  const curr = await second.ask(form("复用"));
  expect(curr.sessionId).toBe("second-biz");
  expect(curr.requestId).not.toBe(old.requestId);
  expect(curr.request.args.toolCallId).not.toBe(old.request.args.toolCallId);
  expect(second.a.settle(old.requestId, { approved: true, answer: "late" }, 33)).toBe(false);
  expect(
    second.a.settleForSession(biz, curr.requestId, { approved: true, answer: "wrong" }, 33),
  ).toBe(false);
  expect(await second.submit(curr, "只给新会话")).toBe(true);
  expect((await second.read()).result.content).toEqual({ "字段 / v.2": "只给新会话" });
  second.stop();
  const h = await second.complete();
  expect(h.results).toHaveLength(1);
  expect(second.log).toHaveLength(1);
});
test("wrong provider, wrong business and no duplicate card", async () => {
  const f = await start({ hostId: "different-biz" });
  f.send(form(3, text, "field", "different-peer"), form(4));
  expect((await f.read()).result.action).toBe("cancel");
  expect((await f.read()).result.action).toBe("cancel");
  f.stop();
  const h = await f.complete();
  expect(f.cards).toHaveLength(0);
  expect(h.results.map((x) => x.question)).toEqual([{ status: "cancelled" }]);
});
test("frozen unavailable at initialize even if authority later opens, original unsupported order", async () => {
  const f = await start({ enabled: false });
  f.auth.enabled = true;
  expect(f.init.params.clientCapabilities.elicitation).toBeUndefined();
  f.send(form(7), {
    method: "session/request_permission",
    id: 8,
    params: { sessionId: provider, toolCall: { toolCallId: "none" }, options: [] },
  });
  expect(await f.read()).toMatchObject({ id: 7, error: { code: -32601 } });
  expect(await f.read()).toMatchObject({ id: 8, result: { outcome: { outcome: "cancelled" } } });
  f.stop();
  await f.complete();
  expect(f.cards).toHaveLength(0);
});
test("authority check again when the answer arrives", async () => {
  const f = await start();
  const card = await f.ask(form(56));
  f.auth.enabled = false;
  expect(f.runtime.acpCapabilities?.structuredQuestions).toBe("unsupported");
  await f.submit(card, "late");
  expect(await f.read()).toMatchObject({ id: 56, result: { action: "cancel" } });
  f.send(form(57));
  expect(await f.read()).toMatchObject({ id: 57, error: { code: -32601 } });
  f.stop();
  const h = await f.complete();
  expect(h.results[0].result).toBeUndefined();
  expect(f.a.pendingCount).toBe(0);
});
test("multi-select ASCII comma with and without following space vs full-width label", async () => {
  const f = await start();
  for (const [id, value] of [
    [101, "A,B"],
    [102, "甲, 乙"],
  ] as const) {
    f.send(form(id, many(value, "丙")));
    const r = await f.read();
    expect(r).toMatchObject({ id, error: { code: -32602 } });
    expect(f.cards).toHaveLength(0);
    observation("punctuation", { value, error: r.error, cards: f.cards.length });
  }
  const card = await f.ask(form(103, many("甲，乙", "丙")));
  await f.submit(card, uiPayload(card, [0, 1]));
  expect((await f.read()).result.content["字段 / v.2"]).toEqual(["甲，乙", "丙"]);
  f.stop();
  await f.complete();
});
test("router fallback without owner, isolated from provider admission", async () => {
  const f = await start({ route: router(33, true) });
  const card = await f.ask(form(9));
  expect(card.target).toBe(42);
  expect(await f.submit(card, "来自备用窗口")).toBe(true);
  const res = await f.read();
  f.stop();
  await f.complete();
  observation("fallback", { owner: 33, delivered: card.target, action: res.result.action });
});
test("malformed persisted metadata and legacy text do not create answers", () => {
  const data = { toolName: "AskUserQuestion", toolCallId: "only", result: "文字" };
  const answers = [
    undefined,
    { status: "answered", answer: "不一致" },
    { status: "answered", answer: 4 },
    { status: "cancelled", answer: "多余" },
  ];
  const items = transcriptToFoldItems(
    answers
      .map((question, i) =>
        JSON.stringify({
          id: String(i),
          type: "tool_result",
          turnNumber: 0,
          timestamp: 1,
          data: { ...data, question },
        }),
      )
      .join("\n"),
  );
  const outcomes = items.flatMap((x: any) =>
    x.event?.type === "tool_result" ? [x.event.result.question] : [],
  );
  expect(outcomes).toEqual([undefined, undefined, undefined, { status: "cancelled" }]);
});
// Explicit consistency assertions below. Every failure is retained, independent of the original suites.
for (const point of ["tool_use_start", "tool_result"]) {
  test("contract record fails at " + point + " must not deliver an accepted answer", async () => {
    const f = await start();
    const states: any[] = [];
    f.rec.manager.updateSessionState = (...a: any[]) => states.push(a);
    const commit = f.rec.deltaJournal.commitWith;
    f.rec.deltaJournal.commitWith = (e: any) => {
      if (e.type === point) throw Error("synthetic in-memory append rejected");
      return commit(e);
    };
    f.send(form(78));
    await tick();
    const cards = f.cards.length;
    if (cards) await f.submit(f.cards[0], "只应在有效记录中交付");
    const reply = await f.read();
    f.stop();
    await f.turn.done;
    await tick();
    expect(f.rec.outputFailed).toBe(true);
    expect(f.lifecycle.turnActive).toBe(false);
    expect(f.lifecycle.faulted).toBe(true);
    expect(states).toHaveLength(1);
    observation("append-failure-" + point, {
      cards,
      reply,
      outputFailed: f.rec.outputFailed,
      active: f.lifecycle.active,
      turnActive: f.lifecycle.turnActive,
      live: f.live.map((e) => [e.type, e.reason, e.outputRecovery]),
      journal: f.j.map((e) => e.type),
      records: f.t.getEvents().map((e) => e.type),
      states: states.map((x) => x[1]),
      manual: f.log[0]?.result,
      closed: f.closed.length,
    });
    expect({ accepted: reply.result?.action === "accept", cards }).toEqual({
      accepted: false,
      cards: point === "tool_use_start" ? 0 : 1,
    });
  });
}
test("contract no answered receipt paired with skipped cold outcome on long free text", async () => {
  const f = await start();
  const card = await f.ask(form(79));
  const rejected = "🐈".repeat(4000) + "字";
  const answer = "🐈".repeat(3999) + "字";
  expect(rejected.length).toBe(8001);
  expect(answer.length).toBe(7999);
  expect(questionAnswerTooLong(rejected, card.request.args.maxAnswerLength)).toBe(true);
  expect(questionAnswerTooLong("🐈".repeat(4000), card.request.args.maxAnswerLength)).toBe(false);
  expect(questionAnswerTooLong(answer, card.request.args.maxAnswerLength)).toBe(false);
  expect(questionAnswerTooLong(rejected, undefined)).toBe(false);
  let state: any = {};
  const put = (action: any) => (state = transcriptsReducer(state, { bucket: biz, ...action }));
  put({ type: "stream", event: f.live[0] });
  put({
    type: "ask_user",
    question: q,
    requestId: card.requestId,
    toolCallId: card.request.args.toolCallId,
    engineSessionId: biz,
    source: "external-runtime",
    multiSelect: false,
  });
  await expect(f.submit(card, uiPayload(card, [], rejected))).rejects.toThrow();
  const pending = projectAskUserToolCards(state[biz].messages, tr as any).find(
    (x) => x.kind === "ask_user",
  ) as any;
  expect(pending.answer).toBeUndefined();
  expect(f.a.pendingCount).toBe(1);
  expect(f.log).toHaveLength(0);
  expect(f.closed).toHaveLength(0);
  expect(f.j.map((event) => event.type)).toEqual(["tool_use_start"]);
  expect(await f.submit(card, uiPayload(card, [], answer))).toBe(true);
  const reply = await f.read();
  expect(reply).toMatchObject({
    id: 79,
    result: { action: "accept", content: { "字段 / v.2": answer } },
  });
  f.stop();
  const h = await f.complete();
  const recorded = h.cold.find((x) => x.kind === "tool");
  put({ type: "ask_user_answered", requestId: card.requestId, answer });
  for (const event of f.live.slice(1)) put({ type: "stream", event });
  const visible = projectAskUserToolCards(state[biz].messages, tr as any).find(
    (x) => x.kind === "ask_user",
  ) as any;
  observation("long-UI-crosscheck", {
    rejectedLength: rejected.length,
    shownLength: visible.answer.length,
    manual: f.log[0]?.result,
    wire: reply.result.action,
    cold: recorded.question.status,
  });
  expect(visible.answer).toBe(answer);
  expect(recorded.question).toEqual({ status: "answered", answer });
  expect(f.log.map((entry) => entry.result)).toEqual(["answered"]);
});
test("contract pending question preserves a typed cancellation across a cancelled terminal", async () => {
  const f = await start();
  const card = await f.ask(form(80));
  f.stop("cancelled");
  const h = await f.complete();
  const r = await f.read();
  expect(r.result.action).toBe("cancel");
  expect(f.a.pendingCount).toBe(0);
  expect(f.closed[0].requestId).toBe(card.requestId);
  expect(h.results).toHaveLength(1);
  const call = h.cold.find((x) => x.kind === "tool");
  observation("cancelled-UI-crosscheck", {
    wire: r.result.action,
    live: f.live.map((x) => x.type),
    journal: f.j.map((x) => x.type),
    error: call.error,
    cold: call.question ?? null,
  });
  expect(call.question).toEqual({ status: "cancelled" });
});

test("ordinary unfinished tools retain their existing fallback on a cancelled ACP turn", async () => {
  const f = await start();
  f.forwardEvent({
    type: "tool_use_start",
    toolCall: { id: "legacy-question", toolName: "AskUserQuestion", args: { question: q } },
  });
  const card = await f.ask(form(83));
  f.stop("cancelled");
  const h = await f.complete();
  expect(await f.read()).toMatchObject({ id: 83, result: { action: "cancel" } });
  expect(h.results).toMatchObject([
    {
      toolCallId: "legacy-question",
      error: "External runtime turn ended before this tool returned a result.",
    },
    { toolCallId: card.request.args.toolCallId, question: { status: "cancelled" } },
  ]);
  expect(h.results[0].question).toBeUndefined();
  expect(f.live.at(-1)?.type).toBe("turn_complete");
});
test("contract rejected in-memory transcript result prevents an affirmative wire reply", async () => {
  const f = await start();
  const states: any[] = [];
  f.rec.manager.updateSessionState = (...a: any[]) => states.push(a);
  const append = f.t.append.bind(f.t);
  f.t.append = ((kind: any, data: any) => {
    if (kind === "tool_result") throw Error("synthetic transcript rejection");
    return append(kind, data);
  }) as any;
  const card = await f.ask(form(81));
  await f.submit(card, "有效显式回答");
  const reply = await f.read();
  f.stop();
  await f.turn.done;
  expect(f.rec.outputFailed).toBe(true);
  expect(f.t.getEvents("tool_result")).toHaveLength(0);
  expect(f.lifecycle.turnActive).toBe(false);
  observation("transcript-rejected", {
    reply,
    failed: f.rec.outputFailed,
    journal: f.j.map((e) => e.type),
    records: f.t.getEvents().map((e) => e.type),
    modelError: states[0]?.[1].status,
    closed: f.closed.length,
  });
  expect(reply.result?.action).not.toBe("accept");
});
test("contract output failure during an open card retires it before a late click", async () => {
  const f = await start();
  const states: any[] = [];
  f.rec.manager.updateSessionState = (...a: any[]) => states.push(a);
  const card = await f.ask(form(82));
  expect(f.a.pendingCount).toBe(1);
  // Same callback as the recorder's failed timer checkpoint, no writer or timers involved.
  f.rec.live.failed(new Error("synthetic checkpoint failed"));
  await tick();
  expect(f.rec.outputFailed).toBe(true);
  expect(f.lifecycle.turnActive).toBe(false);
  expect(f.live.at(-1)).toMatchObject({
    type: "turn_complete",
    reason: "model_error",
    outputRecovery: "incomplete",
  });
  const pendingAfterTerminal = f.a.pendingCount,
    closedAfterTerminal = f.closed.length;
  const click = settleWindowDecision(
    f.a,
    { requestId: card.requestId, approved: true, manual: true, answer: "终态后的答复" },
    33,
  );
  if (!click && f.a.pendingCount > 0) f.a.cancelSession(biz);
  const response = await f.read();
  f.stop();
  await f.turn.done;
  await tick();
  const outcome = {
    pendingAfterTerminal,
    closedAfterTerminal,
    click,
    action: response.result.action,
  };
  observation("late-after-output-failure", {
    ...outcome,
    live: f.live.map((x) => [x.type, x.reason]),
    manual: f.log[0]?.result,
    journal: f.j.map((e) => e.type),
    records: f.t.getEvents().map((e) => e.type),
    states: states.length,
  });
  expect(outcome).toEqual({
    pendingAfterTerminal: 0,
    closedAfterTerminal: 1,
    click: false,
    action: "cancel",
  });
});

test.each(["tool_use_start", "tool_result"] as const)(
  "a recorder that drops %s cannot authorize the ACP response",
  async (stage) => {
    const f = await start();
    const onEvent = f.rec.onEvent.bind(f.rec);
    f.rec.onEvent = (event: { type: string }, providerTerminalOnly: boolean) =>
      event.type === stage ? undefined : onEvent(event, providerTerminalOnly);
    if (stage === "tool_result") {
      const card = await f.ask(form(84));
      expect(await f.submit(card, "不能送达")).toBe(true);
    } else {
      f.send(form(84));
    }
    expect(await f.read()).toEqual({ jsonrpc: "2.0", id: 84, result: { action: "cancel" } });
    f.stop();
    const history = await f.complete();
    expect(f.cards).toHaveLength(stage === "tool_use_start" ? 0 : 1);
    expect(
      history.results.some(
        ({ question }) => (question as { status?: string })?.status === "answered",
      ),
    ).toBe(false);
  },
);

// Controls for the offered capability and the original window router.

for (const grant of [true, false]) {
  test("paired form request with same synthetic offer " + grant, async () => {
    const f = await start({ grant });
    const offered = !!f.init.params.clientCapabilities.elicitation;
    expect(offered).toBe(grant);
    f.send(form(16, many("有，逗号", "甲、乙"), "原字段"));
    await tick();
    if (f.cards.length) await f.submit(f.cards[0], uiPayload(f.cards[0], [1, 0]));
    const reply = await f.read();
    f.stop();
    const h = await f.complete();
    if (!offered) {
      expect(reply.error.code).toBe(-32601);
      expect(f.cards).toHaveLength(0);
      expect(h.results).toHaveLength(0);
    } else {
      expect(reply.result.content).toEqual({ 原字段: ["甲、乙", "有，逗号"] });
      expect(f.cards).toHaveLength(1);
      expect(h.results).toHaveLength(1);
    }
    observation("grant-control", {
      grant,
      offered,
      cards: f.cards.length,
      reply,
      records: h.results.length,
    });
  });
}
test("paired original router fallback and manual approval lacking answer", async () => {
  const { a, cards, log } = router(33, true);
  const pending = a.request(biz, askUserApprovalRequest(q));
  expect(cards[0].target).toBe(42);
  expect(
    settleWindowDecision(a, { requestId: cards[0].requestId, manual: true, approved: true }, 42),
  ).toBe(true);
  const reply = await pending;
  await tick();
  expect(reply.answer).toBeUndefined();
  expect(log).toHaveLength(1);
  observation("legacy-router", {
    target: cards[0].target,
    reply,
    logged: log[0].result,
    hasAnswer: "answer" in log[0],
  });
});
test("paired record failure and same question grant at initialization", async () => {
  const f = await start();
  const states: any[] = [];
  f.rec.manager.updateSessionState = (...a: any[]) => states.push(a);
  f.rec.deltaJournal.commitWith = (e: any) => {
    if (e.type === "tool_use_start") throw Error("synthetic start failure");
    f.j.push(e);
    return "mem";
  };
  f.send(form(78));
  await tick();
  if (f.cards.length) await f.submit(f.cards[0], "synthetic");
  const reply = await f.read();
  f.stop();
  await f.turn.done;
  await tick();
  observation("record-control", {
    cards: f.cards.length,
    reply,
    failed: !!f.rec.outputFailed,
    journal: f.j.map((e) => e.type),
    records: f.t.getEvents().map((e) => e.type),
  });
  expect(reply.id).toBe(78);
});

function withholdQuestionResult(f: Awaited<ReturnType<typeof start>>, cause: string) {
  const onEvent = f.rec.onEvent;
  if (cause === "auth") f.auth.enabled = false;
  if (cause === "silent") {
    f.rec.onEvent = (event: { type: string }, providerTerminalOnly: boolean) =>
      event.type === "tool_result" ? undefined : onEvent.call(f.rec, event, providerTerminalOnly);
  }
  return () => {
    f.auth.enabled = true;
    f.rec.onEvent = onEvent;
  };
}

function withdrawQuestion(f: Awaited<ReturnType<typeof start>>, requestId: number | string) {
  f.send({ method: "$/cancel_request", params: { requestId } });
}

const cancelledQuestion = { status: "cancelled" };

function cancellationRecords(
  f: Awaited<ReturnType<typeof start>>,
  history: Awaited<ReturnType<Awaited<ReturnType<typeof start>>["complete"]>>,
  card: { request: { args: { toolCallId: string; requestId: string | number } } },
) {
  const { toolCallId: id, requestId } = card.request.args;
  const results = history.results.filter((row) => row.toolCallId === id);
  const cold = history.cold.filter((row) => row.kind === "tool" && row.id === id);
  const forCall = (rows: typeof f.live) =>
    rows.filter((event) => event.type === "tool_result" && event.result.id === id);
  expect(history.starts.filter((row) => row.toolCallId === id)).toMatchObject([
    { args: { requestId } },
  ]);
  return {
    transcript: results.map((row) => ({ question: row.question, answer: row.result })),
    cold: cold.map((row) => row.question),
    journal: forCall(f.j).map((event) => event.result.question),
    live: forCall(f.live).map((event) => event.result.question),
  };
}

const oneCancellation = {
  transcript: [{ question: cancelledQuestion, answer: undefined }],
  cold: [cancelledQuestion],
  journal: [cancelledQuestion],
  live: [cancelledQuestion],
};

test.each(["silent", "auth", "normal-withdraw"])("two questions one turn %s", async (cause) => {
  const f = await start();
  const first = await f.ask(form(923));
  const restore = withholdQuestionResult(f, cause);
  if (cause === "normal-withdraw") withdrawQuestion(f, 923);
  else expect(await f.submit(first, "未交付")).toBe(true);
  const cancelled = await f.read();
  expect(cancelled).toMatchObject({ id: 923, result: { action: "cancel" } });
  restore();

  const second = await f.ask(form("923"));
  expect(second.request.args.toolCallId).not.toBe(first.request.args.toolCallId);
  expect(f.a.settle(first.requestId, { approved: true, answer: "迟答" }, 33)).toBe(false);
  expect(await f.submit(second, "第二题")).toBe(true);
  const answered = await f.read();
  expect(answered).toMatchObject({
    id: "923",
    result: { action: "accept", content: { "字段 / v.2": "第二题" } },
  });
  f.stop("cancelled");
  const history = await f.complete();
  const result = cancellationRecords(f, history, first);
  observation("two-questions", { cause, cancelled, answered, first: result });
  expect(history.results).toHaveLength(2);
  expect(f.closed).toHaveLength(2);
  expect(f.a.pendingCount).toBe(0);
  expect(
    history.results.find((row) => row.toolCallId === second.request.args.toolCallId),
  ).toMatchObject({ question: { status: "answered", answer: "第二题" } });
  expect(result).toEqual(oneCancellation);
});

test.each(["auth", "silent", "control"])(
  "two withdrawals no submitted answers %s",
  async (cause) => {
    const f = await start();
    const first = await f.ask(form(940));
    const restore = withholdQuestionResult(f, cause);
    withdrawQuestion(f, 940);
    const cancelledFirst = await f.read();
    expect(cancelledFirst).toMatchObject({ id: 940, result: { action: "cancel" } });
    restore();

    const second = await f.ask(form(941));
    f.stop("cancelled");
    const history = await f.complete();
    const cancelledSecond = await f.read();
    expect(cancelledSecond).toMatchObject({ id: 941, result: { action: "cancel" } });
    const results = [first, second].map((card) => cancellationRecords(f, history, card));
    observation("two-withdrawals", { cause, cancelledFirst, cancelledSecond, results });
    expect(f.a.pendingCount).toBe(0);
    expect(f.closed).toHaveLength(2);
    expect(f.log).toHaveLength(0);
    for (const card of [first, second])
      expect(f.a.settle(card.requestId, { approved: true, answer: "迟答" })).toBe(false);
    expect(history.results).toHaveLength(2);
    expect(results).toEqual([oneCancellation, oneCancellation]);
  },
);

test("three questions keep a missing cancellation, a chosen skip, and a timeout distinct", async () => {
  const f = await start();
  const first = await f.ask(form(950));
  const restore = withholdQuestionResult(f, "silent");
  withdrawQuestion(f, 950);
  expect(await f.read()).toMatchObject({ id: 950, result: { action: "cancel" } });
  restore();
  const second = await f.ask(form(951));
  expect(await f.submit(second, "跳过", true)).toBe(true);
  expect(await f.read()).toMatchObject({ id: 951, result: { action: "decline" } });
  const third = await f.ask(form(952));
  expect(f.a.expire(third.requestId)).toBe(true);
  expect(await f.read()).toMatchObject({ id: 952, result: { action: "cancel" } });
  f.stop("cancelled");
  const history = await f.complete();
  expect(cancellationRecords(f, history, first)).toEqual(oneCancellation);
  expect(history.results.map((row) => [row.toolCallId, row.question])).toEqual([
    [second.request.args.toolCallId, { status: "skipped" }],
    [third.request.args.toolCallId, { status: "timed_out" }],
    [first.request.args.toolCallId, cancelledQuestion],
  ]);
  expect(history.results.every((row) => row.result === undefined)).toBe(true);
  expect(f.closed).toHaveLength(3);
  expect(f.log.map((row) => row.result)).toEqual(["skipped"]);
});

test("the next provider turn cannot settle an old question or duplicate terminal records", async () => {
  const f = await start();
  const old = await f.ask(form("old"));
  f.stop("cancelled");
  f.stop("cancelled");
  const first = await f.complete();
  expect(await f.read()).toMatchObject({ id: "old", result: { action: "cancel" } });
  expect(cancellationRecords(f, first, old)).toEqual(oneCancellation);

  // Reuse the recorder's real reset, with the new run and writer ownership in memory.
  f.rec.resetTurn(false);
  f.rec.runClosed = false;
  f.rec.runId = "memory-next";
  f.lifecycle.turnActive = true;
  const next = await f.runtime.send({ text: "next in memory" }, f.forwardEvent);
  const prompt = await f.read();
  f.send(form("old"));
  const fresh = await f.ask(form("new"));
  expect(f.a.settle(old.requestId, { approved: true, answer: "旧回答" })).toBe(false);
  expect(await f.submit(fresh, "新回答")).toBe(true);
  expect(await f.read()).toMatchObject({ id: "new", result: { action: "accept" } });
  f.send({ id: prompt.id, result: { stopReason: "end_turn" } });
  await next.done;
  expect(f.j.filter((event) => event.type === "turn_complete")).toHaveLength(2);
  expect(f.j.filter((event) => event.result?.id === old.request.args.toolCallId)).toHaveLength(1);
  expect(f.t.getEvents("tool_result").map(({ data }) => data.question)).toEqual([
    cancelledQuestion,
    { status: "answered", answer: "新回答" },
  ]);
});

test.each(["requested observer", "window delivery"] as const)(
  "withdrawal during registration via %s",
  async (where) => {
    const f = await start();
    f.rec.manager.updateSessionState = () => {};
    const fail = () => f.rec.live.failed(Error("synthetic synchronous output checkpoint"));
    const undo = f.a.subscribe((event) => {
      if (where === "requested observer" && event.type === "requested") fail();
    });
    const push = f.cards.push.bind(f.cards);
    if (where === "window delivery") {
      f.cards.push = (...cards) => {
        const total = push(...cards);
        fail();
        return total;
      };
    }
    const card = await f.ask(form("registered"));
    undo();
    const reply = await f.read();
    const pending = f.a.pendingCount;
    const closed = f.closed.length;
    const click = settleWindowDecision(
      f.a,
      { requestId: card.requestId, approved: true, manual: true, answer: "迟答" },
      card.target,
    );
    f.send(form("registered"), form("after-failure"));
    const next = await f.read();
    f.stop();
    await f.turn.done;
    await tick();
    observation("registration-withdrawal", {
      where,
      pending,
      closed,
      click,
      reply,
      next,
      cards: f.cards.length,
      log: f.log.map((entry) => entry.result),
    });
    expect(reply).toEqual({ jsonrpc: "2.0", id: "registered", result: { action: "cancel" } });
    expect(next).toEqual({ jsonrpc: "2.0", id: "after-failure", result: { action: "cancel" } });
    expect({ pending, closed, click }).toEqual({ pending: 0, closed: 1, click: false });
    expect(f.log).toEqual([]);
    expect(f.cards).toHaveLength(1);
    expect(f.auth.enabled).toBe(true);
    expect(f.revoke.signal.aborted).toBe(false);
  },
);
