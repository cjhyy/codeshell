import { expect, spyOn, test } from "bun:test";
import type { RouteSessionMessageInput } from "../session/session-message.js";
import { TeamCoordination, type MemberContact } from "../session/team-coordination.js";
import { workOrderEvent, type WorkOrderEvent } from "../session/work-order.js";
import { WorkOrderDispatch } from "../session/work-order-dispatch.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import type { StreamEvent } from "../types.js";
import { ChatSession } from "./chat-session.js";
import type { ChatSessionManager } from "./chat-session-manager.js";
import { deliverSessionMessage } from "./session-message-delivery.js";

/** A member that is busy with its user while the lead's assignment waits. */
function setup() {
  const gate = Promise.withResolvers<void>();
  const ran: string[] = [];
  let asks = async (_contact: MemberContact): Promise<unknown> => {};
  const seen: StreamEvent[] = [];
  const engine = (id: string) =>
    createFakeEngine({
      getSessionManager: undefined,
      getConfig: undefined,
      async run(task, options) {
        options.onStream?.({ type: "session_started", sessionId: id, promptTokens: 0 });
        ran.push(task);
        if (task === "busy") await gate.promise;
        if (task === "ask") await asks(options.teamContact!);
        return {
          text: "done",
          reason: "completed",
          sessionId: id,
          turnCount: 1,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        };
      },
    });
  const lead = new ChatSession({ id: "lead", engine: engine("lead") });
  const peer = new ChatSession({ id: "peer", engine: engine("peer") });
  const manager = {
    get: (id: string) => (id === "lead" ? lead : peer),
    isUnavailable: () => false,
  } as unknown as ChatSessionManager;
  const channel = new TeamCoordination();
  const events: WorkOrderEvent[] = [];
  let orders = 0;
  const deliver = (message: string) => {
    const workOrder = new WorkOrderDispatch(
      {
        messageId: `order-${++orders}`,
        sourceSessionId: "lead",
        targetSessionId: "peer",
        sourceRunId: "run",
      },
      (event) => events.push(event),
    );
    const target = { sessionId: "peer", title: "Peer", workspaceRoot: "/project" };
    const input: RouteSessionMessageInput = {
      sourceSessionId: "lead",
      message,
      catalog: [],
      teamId: "team.example",
      workOrder,
      target,
      // As SessionMessagePlan.wrap does, whose own wiring team-lead-turns.test.ts covers.
      teamPort: channel.bind({ sourceSessionId: "lead", target }, workOrder),
    };
    return deliverSessionMessage({
      input,
      manager,
      sourceSession: lead,
      targetSession: peer,
      targetSlice: {},
      targetAlreadyExists: true,
      assertStillAuthorized: () => {},
      approvalRouter: {} as never,
      workspaceBridgeEnabled: false,
      observeRunBoundary: () => {},
      observeStream: (event) => seen.push(event),
      notify: () => {},
      enqueueResult: () => {},
      wake: () => {},
    });
  };
  const shown = () =>
    seen.flatMap((event) => (event.type === "session_user_message" ? [event.text] : []));
  const settle = async () => {
    gate.resolve();
    while (peer.isBusy() || peer.queueDepth()) await Bun.sleep(1);
  };
  return {
    ...{ channel, deliver, events, gate, lead, peer, ran, seen, settle, shown },
    onAsk: (run: typeof asks) => void (asks = run),
  };
}

test("a member's conversation shows a queued assignment as it ran, and never a withdrawn one", async () => {
  const t = setup();
  void t.peer.enqueueTurn("busy", {});
  expect((await t.deliver("first draft")).status).toBe("queued");
  expect((await t.deliver("never mind")).status).toBe("queued");
  const [edited, withdrawn] = t.channel.pending().queued;
  t.channel.change(edited!.message_id, edited!.revision, "second draft");
  t.channel.change(withdrawn!.message_id, withdrawn!.revision);
  await t.settle();
  expect(t.ran).toEqual(["busy", "second draft"]);
  expect(t.shown()).toEqual(["second draft"]);
  // It opens the member's turn, as an assignment to an idle member does.
  expect(t.seen.map(({ type }) => type)).toEqual(["session_user_message", "session_started"]);
});

test("an idle member shows its assignment at once", async () => {
  const t = setup();
  await t.deliver("draft");
  await t.settle();
  expect(t.seen.map(({ type }) => type)).toEqual(["session_user_message", "session_started"]);
});

test("an assignment that ends before its run still shows what was asked", async () => {
  const t = setup();
  void t.peer.enqueueTurn("busy", {});
  await t.deliver("draft");
  t.peer.cancel();
  await t.settle();
  expect(t.shown()).toEqual(["draft"]);
});

test("the Host hears when a member starts to wait for its lead and when the lead answers", async () => {
  const t = setup();
  let answer = "";
  t.onAsk(async (contact) => {
    await contact("report", "first check");
    answer = await contact("ask", "which interface?");
  });
  await t.deliver("ask");
  while (!t.channel.pending().questions.length) await Bun.sleep(1);
  // An idle member starts inside the call, so `queued` can come after `started`.
  const events = () => t.events.filter(({ kind }) => kind !== "queued");
  const kinds = () => events().map(({ kind }) => kind);
  expect(kinds()).toEqual(["started", "asked"]);
  t.channel.reply(t.channel.pending().questions[0]!.request_id, "v4");
  await t.settle();
  expect(answer).toContain("v4");
  expect(kinds()).toEqual(["started", "asked", "answered", "finished"]);
  const order = {
    messageId: "order-1",
    sourceSessionId: "lead",
    targetSessionId: "peer",
    sourceRunId: "run",
  };
  // Identity only. What was asked and answered stays between the two Sessions.
  expect(events().slice(1, 3)).toEqual([
    { kind: "asked", ...order },
    { kind: "answered", ...order },
  ]);
  expect(t.events.every((event) => workOrderEvent.safeParse(event).success)).toBe(true);
});

test("a question that nobody answers is settled once: on timeout, close or the member's stop", async () => {
  const settled = async (
    end: (t: ReturnType<typeof setup>, stop: AbortController) => void,
  ): Promise<string> => {
    const t = setup();
    const stop = new AbortController();
    let answer = "";
    t.onAsk(async (contact) => {
      answer = await contact("ask", "which interface?", stop.signal).catch(
        ({ name }: Error) => name,
      );
    });
    await t.deliver("ask");
    while (!t.channel.pending().questions.length) await Bun.sleep(1);
    end(t, stop);
    await t.settle();
    const kinds = t.events.map(({ kind }) => kind);
    expect(kinds.filter((kind) => kind === "asked" || kind === "answered")).toEqual([
      "asked",
      "answered",
    ]);
    return answer;
  };
  expect(await settled((t) => t.channel.close())).toContain("Request closed");
  expect(await settled((_, stop) => stop.abort())).toBe("AbortError");
  const { setTimeout: real } = globalThis;
  // Only the ten minutes a question may stay open pass at once.
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    delay?: number,
  ) => real(run, delay === 600_000 ? 5 : delay)) as never);
  try {
    expect(await settled(() => {})).toContain("No reply");
  } finally {
    timers.mockRestore();
  }
});
