import { expect, test } from "bun:test";
import type { RouteSessionMessageInput } from "../session/session-message.js";
import { TeamCoordination } from "../session/team-coordination.js";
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
  const seen: StreamEvent[] = [];
  const engine = (id: string) =>
    createFakeEngine({
      getSessionManager: undefined,
      getConfig: undefined,
      async run(task, options) {
        options.onStream?.({ type: "session_started", sessionId: id, promptTokens: 0 });
        ran.push(task);
        if (task === "busy") await gate.promise;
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
  let orders = 0;
  const deliver = (message: string) => {
    const input: RouteSessionMessageInput = {
      sourceSessionId: "lead",
      message,
      catalog: [],
      teamId: "team.example",
      workOrder: new WorkOrderDispatch(
        {
          messageId: `order-${++orders}`,
          sourceSessionId: "lead",
          targetSessionId: "peer",
          sourceRunId: "run",
        },
        () => {},
      ),
      target: { sessionId: "peer", title: "Peer", workspaceRoot: "/project" },
    };
    input.teamPort = channel.bind(input);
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
  return { channel, deliver, gate, peer, ran, seen, settle, shown };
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
