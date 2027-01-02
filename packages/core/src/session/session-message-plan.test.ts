import { describe, expect, test } from "bun:test";
import { SessionMessagePlan, type SessionMessageTurn } from "./session-message-plan.js";
import { validSessionMessagePlan } from "./validate-message-plan.js";
import { BackgroundResultDelivery } from "./background-continuation.js";
import { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { sessionMessageResultNotification } from "../protocol/session-message-result.js";
import { createWorkOrderHost } from "./work-order.fixture.js";
import {
  deliveredReports,
  SourceSessionCancelled,
  type WorkOrderDispatch,
} from "./work-order-dispatch.js";
import type { SessionState } from "../types.js";
import type { SessionMessageRouter } from "./session-message.js";

const owner = {
  sessionId: "lead",
  startedAt: 1,
  sessionMessagePlan: { members: ["a", "b", "review"], steps: [["a", "b"], ["review"], ["a"]] },
} as SessionState;
const catalog = ["a", "b", "review"].map((sessionId) => ({
  sessionId,
  title: sessionId,
  workspaceRoot: "/project",
}));
const input = (id: string) => ({
  sourceSessionId: owner.sessionId,
  target: catalog.find((target) => target.sessionId === id)!,
  message: "return evidence",
  catalog,
});
const queued: SessionMessageRouter = async ({ workOrder }) => {
  workOrder!.queued();
  return { status: "queued", messageId: workOrder!.order.messageId };
};

/** One user turn of the lead over a record that outlives it. */
function turn(
  sessionMessagePlan = owner.sessionMessagePlan!,
  host = createWorkOrderHost(sessionMessagePlan),
  fields: Partial<SessionMessageTurn> = {},
) {
  let waits = 0;
  const plan = new SessionMessagePlan({ ...owner, sessionMessagePlan }, host.port, {
    runId: "run-1",
    trigger: "user",
    received: [],
    waitForReports: () => waits++,
    ...fields,
  });
  const reply = (id: string, status: "completed" | "failed" = "completed") => {
    const order = host.orders.findLast(
      (row) => row.targetSessionId === id && row.status !== "refused",
    )!;
    const end = status === "failed" ? { status, reason: "run_failed" as const } : { status };
    host.notify({
      kind: "reported",
      sourceSessionId: "lead",
      reports: [{ messageId: order.messageId, targetSessionId: id, ...end }],
    });
  };
  return { host, plan, reply, waits: () => waits };
}

describe("native Session message plan", () => {
  test("validates bounded stages of distinct peers, allowing later reuse", () => {
    expect(validSessionMessagePlan(owner.sessionMessagePlan, "lead")).toBe(true);
    for (const value of [
      null,
      {},
      [],
      { members: [] },
      { members: ["lead"] },
      { members: ["a", "a"] },
      { members: ["../peer"] },
      { members: [".hidden"] },
      { members: ["x".repeat(129)] },
      { members: ["a"], teamId: { id: "lead" } },
      { members: ["a"], teamId: "../team" },
      { members: ["a"], teamId: "a".repeat(129) },
      { members: Array.from("abcdefgh") },
      { members: ["a"], steps: [] },
      { members: ["a"], steps: [[]] },
      { members: ["a"], steps: [["b"]] },
      { members: ["a", "b"], steps: [["a", "a"]] },
      { members: ["a"], steps: Array(13).fill(["a"]) },
    ]) {
      expect(validSessionMessagePlan(value, "lead")).toBe(false);
    }
  });

  test("a flexible lead can follow up with the same member after a matching reply", async () => {
    const team = { members: ["a", "review"] };
    expect(validSessionMessagePlan(team, "lead")).toBe(true);
    const { plan, reply } = turn(team);
    const peers = plan.select(catalog);
    expect(peers.map((peer) => peer.sessionId)).toEqual(["a", "review"]);
    const route = plan.wrap(queued);
    const send = (id: string, list = peers) => route({ ...input(id), catalog: list });
    await expect(send("b", catalog)).rejects.toThrow("Session is outside the team.");
    await send("a");
    await expect(send("a")).rejects.toThrow("Wait for this member's reply before following up.");
    reply("a");
    await send("a");
    await send("review");
    reply("a", "failed");
    await expect(send("review")).rejects.toThrow(
      "Workflow blocked. Report the failed step to the user.",
    );
  });

  test("reserves concurrent sends and waits for the complete group", async () => {
    const { plan, reply, host } = turn();
    expect(plan.select([...catalog, { ...catalog[0]!, sessionId: "another" }])).toEqual(catalog);
    const sent: string[] = [];
    const route = plan.wrap(async (request) => {
      expect(request.catalog).toEqual([]);
      sent.push(request.target.sessionId);
      return queued(request);
    });
    await expect(route(input("review"))).rejects.toThrow(/Step 1/);
    const first = route({ ...input("a"), toolCallId: "call-a" });
    await expect(route(input("a"))).rejects.toThrow(/Step 1/);
    await Promise.all([first, route(input("b"))]);
    reply("b");
    await expect(route(input("review"))).rejects.toThrow(/Step 1/);
    reply("a");
    await route(input("review"));
    reply("review");
    await route(input("a"));
    reply("a");
    await expect(route(input("a"))).rejects.toThrow(/finished/);
    expect(sent).toEqual(["a", "b", "review", "a"]);
    expect(host.events.find(({ kind }) => kind === "queued")).toMatchObject({
      toolCallId: "call-a",
      sourceRunId: "run-1",
      sourceSessionId: "lead",
      targetSessionId: "a",
    });
  });

  test("only parks a full step after its last outstanding dispatch is confirmed", async () => {
    const { plan, reply, waits } = turn();
    const gate = Promise.withResolvers<void>();
    const route = plan.wrap(async (request) => {
      if (request.target.sessionId === "a") await gate.promise;
      return queued(request);
    });
    const a = route(input("a"));
    await route(input("b"));
    expect(waits()).toBe(0);
    gate.resolve();
    await a;
    expect(waits()).toBe(1);
    reply("a");
    reply("b");
    await route(input("review"));
    expect(waits()).toBe(2);
  });

  test("does not park for inline answers, failed sends or unplanned groups", async () => {
    const { plan, waits } = turn();
    const inline: SessionMessageRouter = async ({ workOrder }) => {
      workOrder!.finished({ status: "completed" }, true);
      return { messageId: workOrder!.order.messageId, status: "completed" };
    };
    await Promise.all([plan.wrap(inline)(input("a")), plan.wrap(inline)(input("b"))]);
    await expect(plan.wrap(async () => undefined)(input("review"))).rejects.toThrow(
      "No workflow receipt. Do not resend.",
    );
    expect(waits()).toBe(0);
    const free = turn({ members: ["a"] });
    await free.plan.wrap(queued)(input("a"));
    expect(free.waits()).toBe(0);
  });

  test("another turn, or another worker, goes on from the same record", async () => {
    const { plan, host, reply } = turn();
    await Promise.all(["a", "b"].map((id) => plan.wrap(queued)(input(id))));
    const question = turn(owner.sessionMessagePlan, host, { runId: "run-2" });
    await expect(question.plan.wrap(queued)(input("a"))).rejects.toThrow(/Step 1/);
    reply("a");
    reply("b");
    const wake = turn(owner.sessionMessagePlan, host, { runId: "run-3", trigger: "wake" });
    await wake.plan.wrap(queued)(input("review"));
    reply("review", "failed");
    await expect(wake.plan.wrap(queued)(input("a"))).rejects.toThrow(/blocked/);
    const next = turn(owner.sessionMessagePlan, host, { runId: "run-4" });
    await next.plan.wrap(queued)(input("a"));
  });

  test("a narrowed catalog never substitutes a peer, and a refusal is recorded", async () => {
    const { plan, host } = turn();
    await expect(plan.wrap(queued)({ ...input("a"), catalog: [catalog[0]!] })).rejects.toThrow(
      "A required workflow Session is unavailable. Do not substitute another Session.",
    );
    await plan.refuse("b", ["a"]);
    expect(host.orders).toMatchObject([
      { targetSessionId: "a", reason: "step_member_unavailable" },
      { targetSessionId: "b", reason: "not_allowed" },
    ]);
    await plan.wrap(queued)(input("a"));
  });

  test("an unknown dispatch cannot be retried", async () => {
    const { plan, host } = turn();
    await expect(plan.wrap(async () => undefined)(input("a"))).rejects.toThrow(
      /No workflow receipt/,
    );
    expect(host.orders[0]).toMatchObject({ status: "failed", reason: "start_failed" });
    await expect(plan.wrap(queued)(input("b"))).rejects.toThrow(/blocked/);
  });

  test("without a Host record, or without its answer, nothing is sent", async () => {
    const sent: string[] = [];
    const router: SessionMessageRouter = async (request) => {
      sent.push(request.target.sessionId);
      return queued(request);
    };
    const fields = { runId: "run", trigger: "user", received: [] } as const;
    const alone = new SessionMessagePlan(owner, undefined, fields);
    await expect(alone.wrap(router)(input("a"))).rejects.toThrow(/no verifiable record/);
    await alone.refuse("b", []);

    const events: object[] = [];
    const silent = new SessionMessagePlan(
      owner,
      { decide: () => new Promise(() => {}), notify: (event) => events.push(event) },
      fields,
    );
    const stop = new AbortController();
    const sending = silent.wrap(router)({ ...input("a"), signal: stop.signal });
    stop.abort();
    await expect(sending).rejects.toMatchObject({ name: "AbortError" });
    // The Host may still have accepted it, so the order is called off by name.
    expect(events).toEqual([
      {
        kind: "finished",
        status: "cancelled",
        reason: "source_cancelled",
        messageId: expect.any(String),
        sourceSessionId: "lead",
        targetSessionId: "a",
        sourceRunId: "run",
      },
    ]);
    expect(sent).toEqual([]);
  });

  test("an error after the ruling says whether the member or its admission refused", async () => {
    for (const [fail, status, reason] of [
      [() => {}, "refused", "member_unavailable"],
      [(order: WorkOrderDispatch) => order.admitting(), "refused", "admission_refused"],
    ] as const) {
      const { plan, host } = turn();
      const router: SessionMessageRouter = async ({ workOrder }) => {
        fail(workOrder!);
        throw Error("no");
      };
      await expect(plan.wrap(router)(input("a"))).rejects.toThrow("no");
      expect(host.orders[0]).toMatchObject({ status, reason });
    }
    const { plan, host } = turn();
    const cancelled: SessionMessageRouter = async () => {
      throw new SourceSessionCancelled("gone");
    };
    await expect(plan.wrap(cancelled)(input("a"))).rejects.toThrow("gone");
    expect(host.orders[0]).toMatchObject({ status: "cancelled", reason: "source_cancelled" });
  });

  test("only an envelope addressed to this lead counts as a received result", () => {
    const mailbox = new NotificationQueue();
    for (const [id, status] of [
      ["a", "completed"],
      ["b", "failed"],
      ["review", "cancelled"],
    ] as const)
      mailbox.enqueue(
        sessionMessageResultNotification(input(id), "message-" + id, { status, text: "evidence" }),
      );
    const delivery = new BackgroundResultDelivery(mailbox.claimResults("lead")!);
    expect(deliveredReports("lead", delivery)).toEqual([
      { messageId: "message-a", targetSessionId: "a", status: "completed" },
      { messageId: "message-b", targetSessionId: "b", status: "failed", reason: "run_failed" },
      {
        messageId: "message-review",
        targetSessionId: "review",
        status: "cancelled",
        reason: "stopped",
      },
    ]);
    expect(deliveredReports("other", delivery)).toEqual([]);
    expect(deliveredReports("lead", undefined)).toEqual([]);
  });
});
