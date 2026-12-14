import { expect, test } from "bun:test";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { Transcript, type StreamEvent } from "@cjhyy/code-shell-core";
import { connectAcpSession } from "../../../coding/src/external-runtimes/acp/session.js";
import {
  bindExternalRuntimeOutput,
  ExternalRuntimeSessionRecorder,
} from "./external-runtime-state.js";
import { transcriptToFoldItems } from "./transcript-reader.js";
import { ExternalRuntimeApprovals } from "./external-runtime-approvals.js";
import { externalRuntimeApprovalOptions } from "./external-runtime-native-approvals.js";

const sessionId = "synthetic-desktop-session";
const question = "What goes in the synthetic report?";
const toolCallId = "acp-question-synthetic-17";

function fixture({
  timeoutMs,
  interactive = true,
}: { timeoutMs?: number; interactive?: boolean } = {}) {
  const cards: Array<Record<string, any>> = [];
  const owners = [
    {
      isDestroyed: () => false,
      webContents: {
        id: 23,
        send: (channel: string, payload: Record<string, unknown>) => {
          if (channel === "externalRuntime:approvalRequest") cards.push(payload);
        },
      },
    },
  ];
  const approvals = new ExternalRuntimeApprovals({
    approvalLog: { append: () => {}, failed: () => {} },
    windows: () => owners as never,
    ownerWebContentsId: () => 23,
    timeoutMs,
  });
  const scope = new AbortController();
  const options = externalRuntimeApprovalOptions({
    sessionId,
    policy: {} as Parameters<typeof externalRuntimeApprovalOptions>[0]["policy"],
    current: () => !scope.signal.aborted,
    readOnly: true,
    onEvent: () => {},
    ask: interactive ? approvals.request.bind(approvals, sessionId) : undefined,
  });
  return {
    approvals,
    cards,
    scope,
    handler: options.hooks?.onStructuredQuestion,
    ask(signal = scope.signal) {
      if (!options.hooks?.onStructuredQuestion) throw new Error("No structured question handler");
      return options.hooks.onStructuredQuestion({
        businessSessionId: sessionId,
        requestId: 17,
        question,
        toolCallId,
        multiSelect: true,
        optionsOnly: true,
        options: [
          { label: "Summary", description: "" },
          { label: "Table", description: "" },
        ],
        signal,
      });
    },
  };
}

test("Desktop displays the original ACP question and accepts an explicit answer only from its owner", async () => {
  const f = fixture();
  const pending = f.ask();
  try {
    expect(f.cards).toHaveLength(1);
    const [card] = f.cards;
    expect(card).toMatchObject({
      sessionId,
      request: {
        toolName: "__ask_user__",
        args: { requestId: 17, toolCallId, question, multiSelect: true, optionsOnly: true },
      },
    });
    expect(f.approvals.settle(card.requestId, { approved: true, answer: "wrong owner" }, 99)).toBe(
      false,
    );
    expect(
      f.approvals.settleForSession(
        "wrong session",
        card.requestId,
        { approved: true, answer: "wrong session" },
        23,
      ),
    ).toBe(false);
    expect(
      f.approvals.settle(card.requestId, { approved: true, answer: "Summary, Table" }, 23),
    ).toBe(true);
    expect(f.approvals.settle(card.requestId, { approved: true, answer: "duplicate" }, 23)).toBe(
      false,
    );
    expect(await pending).toEqual({ status: "answered", answer: "Summary, Table" });
  } finally {
    f.scope.abort();
  }
});

test("Desktop registers no structured question handler without an interactive route", () => {
  expect(fixture({ interactive: false }).handler).toBeUndefined();
});

test("a bare approval and a refusal reason do not constitute a question answer", async () => {
  const f = fixture();
  for (const decision of [{ approved: true }, { approved: false, reason: "synthetic dismissal" }]) {
    const pending = f.ask();
    try {
      expect(f.approvals.settle(f.cards.at(-1)!.requestId, decision, 23)).toBe(true);
      expect(await pending).toEqual({ status: "skipped" });
    } finally {
      f.approvals.cancelSession(sessionId);
    }
  }
});

test("Desktop timeout and cancellation reject late answers", async () => {
  const timeout = fixture({ timeoutMs: 1 });
  const pending = timeout.ask();
  const deadline = setTimeout(() => {}, 100);
  try {
    expect(await pending).toEqual({ status: "timed_out" });
    expect(
      timeout.approvals.settle(timeout.cards[0].requestId, { approved: true, answer: "late" }, 23),
    ).toBe(false);
  } finally {
    clearTimeout(deadline);
    timeout.scope.abort();
  }

  const f = fixture();
  const interrupted = f.ask();
  f.scope.abort();
  expect(await interrupted).toEqual({ status: "cancelled" });
  expect(f.approvals.settle(f.cards[0].requestId, { approved: true, answer: "late" }, 23)).toBe(
    false,
  );
});

test("a real Desktop question result survives the recorder and a cold transcript fold", async () => {
  const f = fixture();
  const transcript = Transcript.inMemory(sessionId);
  const journal: string[] = [];
  // Run the recorder's event and transcript logic with its disk ownership and
  // output append replaced by process-local test state. Its constructor opens disk storage.
  const recorder: ExternalRuntimeSessionRecorder = Object.assign(
    Object.create(ExternalRuntimeSessionRecorder.prototype),
    {
      runId: "synthetic-turn",
      runClosed: false,
      assertOwner() {},
      transcript,
      pendingToolBlocks: [],
      deferredToolUses: new Map(),
      unresolvedTools: new Map(),
      journal: {},
      textBuffer: "",
      deltaJournal: {
        commitWith(event: StreamEvent) {
          journal.push(JSON.stringify({ event }));
          return "synthetic-cursor";
        },
      },
    },
  );
  const lifecycle = {
    active: true,
    turnActive: true,
    goalRunActive: false,
  } as Parameters<typeof bindExternalRuntimeOutput>[0]["lifecycle"];
  const live: StreamEvent[] = [];
  const { forwardEvent } = bindExternalRuntimeOutput({
    sessionId,
    recorder,
    lifecycle,
    currentEntry: () => undefined,
    emit: (event) => live.push(event),
    finishOperations: () => {},
    needsOperationFinalization: () => false,
    finalizeOperations: (reason) => reason,
    observeUsage: () => {},
  });
  const readable = new PassThrough();
  const writable = new PassThrough();
  const messages = createInterface({ input: writable })[Symbol.asyncIterator]();
  const send = (frame: object) =>
    readable.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  const read = async () => {
    const { value, done } = await messages.next();
    if (done) throw new Error("Synthetic ACP connection closed early");
    return JSON.parse(value);
  };
  const lifetime = new AbortController();
  const connecting = connectAcpSession(
    {
      readable,
      writable,
      async close() {
        readable.destroy();
        writable.end();
      },
    },
    {
      cwd: process.cwd(),
      businessSessionId: sessionId,
      agentName: "Synthetic ACP",
      questionBackend: { isAuthorized: () => !f.scope.signal.aborted, ask: f.handler! },
      signal: lifetime.signal,
    },
  );
  void connecting.catch(() => {});
  try {
    const init = await read();
    expect(init.params.clientCapabilities.elicitation).toEqual({ form: {} });
    send({ id: init.id, result: { protocolVersion: 1 } });
    const setup = await read();
    send({ id: setup.id, result: { sessionId: "synthetic-provider-session" } });
    const runtime = await connecting;
    const turn = await runtime.send({ text: "Synthetic report" }, (event) => {
      if (event.type !== "turn_complete") forwardEvent(event);
    });
    const prompt = await read();
    const cardReady = new Promise<string>((resolve) => {
      const unsubscribe = f.approvals.subscribe((event) => {
        if (event.type !== "requested") return;
        unsubscribe();
        resolve(event.requestId);
      });
    });
    const request = {
      id: "synthetic-ask",
      method: "elicitation/create",
      params: {
        mode: "form",
        sessionId: "synthetic-provider-session",
        message: question,
        requestedSchema: { type: "object", properties: { response: { type: "string" } } },
      },
    };
    send(request);
    send(request);
    const hostId = await cardReady;
    expect(f.cards).toHaveLength(1);
    const args = f.cards[0].request.args;
    expect(args).toMatchObject({ requestId: request.id });
    const answer = "First line\nSecond line";
    expect(f.approvals.settle(hostId, { approved: true, answer }, 23)).toBe(true);
    expect(await read()).toMatchObject({
      id: request.id,
      result: { action: "accept", content: { response: answer } },
    });
    send({ id: prompt.id, result: { stopReason: "end_turn" } });
    await turn.done;
    expect(live.map(({ type }) => type)).toEqual(["tool_use_start", "tool_result"]);
    const result = {
      type: "tool_result",
      result: { id: args.toolCallId, question: { status: "answered", answer } },
    };
    expect(journal.map((row) => JSON.parse(row).event)).toMatchObject([
      { type: "tool_use_start", toolCall: { id: args.toolCallId } },
      result,
    ]);
    const folded = transcriptToFoldItems(
      transcript
        .getEvents()
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
    expect(
      folded.filter((item) => item.kind === "stream" && item.event.type === "tool_result"),
    ).toMatchObject([{ kind: "stream", event: result }]);
    expect(transcript.getEvents("tool_use")).toMatchObject([
      { data: { toolCallId: args.toolCallId, args: { requestId: request.id } } },
    ]);
  } finally {
    f.scope.abort();
    lifetime.abort();
    await connecting.then(
      (runtime) => runtime.close(),
      () => {},
    );
  }
});
