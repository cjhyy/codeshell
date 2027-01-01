import { describe, expect, test } from "bun:test";
import { SessionMessagePlan } from "./session-message-plan.js";
import { validSessionMessagePlan } from "./validate-message-plan.js";
import { BackgroundResultDelivery } from "./background-continuation.js";
import { NotificationQueue } from "../tool-system/builtin/agent-notifications.js";
import { sessionMessageResultNotification } from "../protocol/session-message-result.js";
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
const queued: SessionMessageRouter = async ({ target }) => ({
  status: "queued",
  messageId: "message-" + target.sessionId,
});
const reply = (
  id: string,
  status: "completed" | "failed" | "cancelled" = "completed",
  messageId = "message-" + id,
) => {
  const mailbox = new NotificationQueue();
  mailbox.enqueue(
    sessionMessageResultNotification(input(id), messageId, { status, text: "evidence" }),
  );
  return new BackgroundResultDelivery(mailbox.claimResults("lead")!);
};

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
    const state = { ...owner, sessionMessagePlan: { members: ["a", "review"] } };
    expect(validSessionMessagePlan(state.sessionMessagePlan, "lead")).toBe(true);
    const plan = new SessionMessagePlan(state);
    const team = plan.select(catalog);
    expect(team.map((peer) => peer.sessionId)).toEqual(["a", "review"]);
    const route = plan.wrap(queued);
    const send = (id: string) => route({ ...input(id), catalog: team });
    await expect(send("b")).rejects.toThrow(/outside/);
    await send("a");
    await expect(send("a")).rejects.toThrow(/Wait/);
    expect(plan.resume(state, reply("a"))).toEqual(team);
    await send("a");
    await send("review");
    expect(plan.resume(state, reply("review"))).toEqual(team);
    expect(plan.resume(state, reply("a", "cancelled"))).toBeUndefined();
    await expect(send("review")).rejects.toThrow(/blocked/);
  });

  test("reserves concurrent sends, matches both sender and receipt and waits for the complete group", async () => {
    const plan = new SessionMessagePlan(owner);
    expect(plan.select([...catalog, { ...catalog[0], sessionId: "another" }])).toEqual(catalog);
    const sent: string[] = [];
    const route = plan.wrap(async (request) => {
      expect(request.catalog).toEqual([]);
      sent.push(request.target.sessionId);
      return queued(request);
    });
    await expect(route(input("review"))).rejects.toThrow(/Step 1/);
    const first = route(input("a"));
    await expect(route(input("a"))).rejects.toThrow(/Step 1/);
    await Promise.all([first, route(input("b"))]);
    expect(plan.resume({ ...owner, startedAt: 2 }, reply("a"))).toBeUndefined();
    expect(plan.resume(owner, reply("b", "completed", "message-a"))).toBeUndefined();
    expect(plan.resume(owner, reply("b"))).toEqual(catalog);
    expect(plan.resume(owner, reply("b"))).toBeUndefined();
    await expect(route(input("review"))).rejects.toThrow(/Step 1/);
    expect(plan.resume(owner, reply("a"))).toEqual(catalog);
    await route(input("review"));
    plan.resume(owner, reply("review"));
    await route(input("a"));
    plan.resume(owner, reply("a"));
    expect(plan.isActive(owner)).toBe(false);
    await expect(route(input("a"))).rejects.toThrow(/finished/);
    expect(sent).toEqual(["a", "b", "review", "a"]);
  });

  test("only parks a full step after its last outstanding dispatch is confirmed", async () => {
    const plan = new SessionMessagePlan(owner);
    const gate = Promise.withResolvers<void>();
    let waits = 0;
    const route = plan.wrap(
      async (request) => {
        if (request.target.sessionId === "a") await gate.promise;
        return queued(request);
      },
      () => waits++,
    );
    const a = route(input("a"));
    await route(input("b"));
    expect(waits).toBe(0);
    gate.resolve();
    await a;
    expect(waits).toBe(1);
    plan.resume(owner, reply("a"));
    expect(plan.stepProgress()).toEqual({ finished: 0, total: 3, unassigned: 0, pending: 1 });
    plan.resume(owner, reply("b"));
    expect(plan.stepProgress()).toEqual({ finished: 1, total: 3, unassigned: 1, pending: 0 });
    await route(input("review"));
    expect(waits).toBe(2);
  });

  test("batches only current successful partial results in a fully dispatched lead-only step", async () => {
    const state = {
      ...owner,
      sessionMessagePlan: { ...owner.sessionMessagePlan!, group: { leadOnly: true } },
    } as SessionState;
    const plan = new SessionMessagePlan(state);
    const send = plan.wrap(queued);
    const [a, b] = [reply("a").results[0]!, reply("b").results[0]!];
    await send(input("a"));
    expect(plan.waitingForReports(state, [a])).toBe(false);
    await send(input("b"));
    expect(plan.waitingForReports(state, [])).toBe(false);
    expect(plan.waitingForReports(state, [a])).toBe(true);
    expect(plan.waitingForReports(state, [b])).toBe(true);
    expect(plan.waitingForReports({ ...state, startedAt: 2 }, [a])).toBe(false);
    for (const other of [
      b,
      ...reply("b", "failed").results,
      ...reply("b", "cancelled").results,
      ...reply("b", "completed", "old").results,
      ...reply("review").results,
    ]) {
      expect(plan.waitingForReports(state, [a, other])).toBe(false);
    }
    expect(plan.stepProgress()?.pending).toBe(2);
    const group = new SessionMessagePlan(owner);
    await group.wrap(queued)(input("a"));
    await group.wrap(queued)(input("b"));
    expect(group.waitingForReports(owner, [a])).toBe(false);
  });

  test("does not park for inline answers, failed sends or unplanned groups", async () => {
    const plan = new SessionMessagePlan(owner);
    let waits = 0;
    const park = () => waits++;
    const route = plan.wrap(async () => ({ messageId: "ok", status: "completed" }), park);
    await Promise.all([route(input("a")), route(input("b"))]);
    await expect(plan.wrap(async () => undefined, park)(input("review"))).rejects.toThrow(
      /No workflow receipt/,
    );
    const free = new SessionMessagePlan({ ...owner, sessionMessagePlan: { members: ["a"] } });
    await free.wrap(queued, park)(input("a"));
    expect(waits).toBe(0);
  });

  test.each(["failed", "cancelled"] as const)("a %s peer blocks later stages", async (status) => {
    const plan = new SessionMessagePlan(owner);
    const route = plan.wrap(queued);
    await Promise.all([route(input("a")), route(input("b"))]);
    expect(plan.resume(owner, reply("a", status))).toBeUndefined();
    expect(plan.stepProgress()).toBeUndefined();
    expect(plan.resume(owner, reply("b"))).toBeUndefined();
    await expect(route(input("review"))).rejects.toThrow(/blocked/);
  });

  test("a cold or narrowed catalog never reconstructs peers from saved ids", async () => {
    const plan = new SessionMessagePlan(owner);
    expect(plan.resume(owner, reply("a"))).toBeUndefined();
    const route = plan.wrap(queued);
    await expect(route({ ...input("a"), catalog: [catalog[0]] })).rejects.toThrow(/unavailable/);
    await route(input("a"));
    plan.select([catalog[0]]);
    expect(plan.resume(owner, reply("a"))).toEqual([catalog[0]]);
  });

  test("fast completion unlocks the next step, but unknown dispatch cannot be retried", async () => {
    const plan = new SessionMessagePlan(owner);
    const route = plan.wrap(async ({ target }) => {
      if (target.sessionId === "review") return;
      return { messageId: "immediate", status: "completed" };
    });
    await Promise.all([route(input("a")), route(input("b"))]);
    await expect(route(input("review"))).rejects.toThrow(/No workflow receipt/);
    await expect(route(input("review"))).rejects.toThrow(/blocked/);
  });
});
