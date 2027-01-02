import { expect, test } from "bun:test";
import {
  workOrderReasons,
  workOrderStatuses,
  type SessionItem,
  type TeamRunView,
  type WorkOrderReason,
} from "@cjhyy/code-shell-core/session-v2";
import {
  memberDelivery,
  teamEntries,
  teamProgress,
  teamReasonDetail,
  type TeamDispatch,
  type TeamScope,
} from "./index.js";

type Order = TeamRunView["orders"][number];
const roster = ["lead", "web", "qa"].map((id) => ({ profileName: id, label: id, sessionId: id }));
const base = { turnId: "t", source: { channel: "native" }, status: "completed" };
const call = (itemId: string, target: string, extra: object = {}) =>
  ({
    ...{ ...base, type: "toolCall", itemId, toolName: "SendMessageToSession" },
    args: { value: { target_session_id: target, message: "Check " + itemId } },
    result: { text: "raw result of " + itemId },
    ...extra,
  }) as unknown as SessionItem;
const report = (messageId: string, extra: object = {}) =>
  ({
    ...{ ...base, type: "subAgent", itemId: "r-" + messageId, background: true },
    ...{ agentId: messageId, description: "any words at all", result: { text: "report" } },
    ...extra,
  }) as unknown as SessionItem;
const order = (id: string, member: string | undefined, extra: Partial<Order> = {}): Order => ({
  ...{ messageId: "m-" + id, turnId: "t", toolCallId: id, round: 1, createdAt: 1 },
  ...(member && { member }),
  status: "started",
  ...extra,
});
const done = { status: "completed", finishedAt: 2, reportedAt: 3 } as const;
const run = (orders: Order[], extra: Partial<TeamRunView> = {}): TeamRunView => ({
  ...{ version: 1, round: 1, phase: "working", members: [], orders },
  ...extra,
});
const scope = (value: TeamScope["run"]): TeamScope => ({
  leadSessionId: "lead",
  roster,
  run: value,
});
const entries = (items: SessionItem[], value: TeamScope["run"]) =>
  items.map((item) => teamEntries(items, scope(value)).get(item));

test("turn, tool call and message id place the cards, and no text does", () => {
  const items = [
    call("a", "qa"),
    // The same call id in another turn is another dispatch.
    call("a", "qa", { turnId: "u" }),
    call("b", "web"),
    report("m-b"),
    report("m-a", { cancelled: true, status: "failed" }),
    report("m-x", { description: "Reply to message m-a from Session qa: Check" }),
    report("m-a", { parentItemId: "child", itemId: "nested" }),
  ];
  const [a, other, b, webReport, qaReport, stranger, nested] = entries(
    items,
    run([order("b", "web", done), order("a", "qa", { status: "cancelled", reason: "stopped" })]),
  );
  expect(a).toMatchObject({ target: { label: "qa" }, status: "cancelled", paired: true });
  expect(other).toMatchObject({ kind: "dispatch" });
  expect((other as TeamDispatch).status).toBeUndefined();
  expect(b).toMatchObject({ target: { label: "web" }, status: "responded", paired: true });
  expect((b as TeamDispatch).outcome).toBeUndefined();
  expect(webReport).toMatchObject({ kind: "report", sender: { label: "web" }, status: "reply" });
  expect(qaReport).toMatchObject({ sender: { label: "qa" }, status: "cancelled", paired: true });
  expect([stranger, nested]).toEqual([undefined, undefined]);
});

test("a pair needs both ends on the page and exactly one destination", () => {
  const record = run([order("a", "qa", done)]);
  expect(entries([call("a", "qa")], record)[0]!.paired).toBeUndefined();
  expect(entries([report("m-a")], record)[0]).toMatchObject({ kind: "report", status: "reply" });
  expect(entries([report("m-a")], record)[0]!.paired).toBeUndefined();
  const twice = [call("a", "qa"), report("m-a"), report("m-a", { itemId: "again" })];
  expect(entries(twice, record).some((entry) => entry!.paired)).toBe(false);
});

test("a member that finished inside the call leaves the tool result as it is", () => {
  expect(entries([call("a", "qa")], run([order("a", "qa", done)]))[0]).toMatchObject({
    status: "responded",
    outcome: "result",
  });
  // Done, but the lead has to wait for it: the result only says it was sent.
  const waiting = order("a", "qa", { status: "completed", finishedAt: 2 });
  const [entry] = entries([call("a", "qa")], run([waiting]));
  expect(entry).toMatchObject({ status: "finished" });
  expect((entry as TeamDispatch).outcome).toBeUndefined();
});

test("every status and every reason has its own presentation", () => {
  const shown = workOrderStatuses.map(
    (status) => entries([call("a", "qa")], run([order("a", "qa", { status })]))[0]!.status,
  );
  expect(shown).toEqual(["sent", "queued", "running", "finished", "failed", "cancelled", "denied"]);
  expect(Object.keys(teamReasonDetail).sort()).toEqual([...workOrderReasons].sort());
  for (const reason of workOrderReasons) {
    const [entry] = entries(
      [call("a", "qa")],
      run([order("a", "qa", { status: "failed", reason })]),
    );
    expect((entry as TeamDispatch).detail).toBe(teamReasonDetail[reason]);
  }
});

test("without an order a dispatch is a plain card, and without a record an ordinary item", () => {
  const error = { status: "failed", error: { text: "refused" } };
  const items = [
    call("a", "qa"),
    call("b", "stranger"),
    call("c", "web", { status: "inProgress", result: undefined }),
    call("d", "web", error),
    call("e", "web", { args: { value: { query: "x" } } }),
    call("f", "web", { withheld: true }),
  ];
  const [known, outside, busy, failed, ...rest] = entries(items, run([]));
  expect(known).toMatchObject({ body: "Check a", target: { label: "qa" } });
  expect(known!.status).toBeUndefined();
  expect((outside as TeamDispatch).target).toBeUndefined();
  expect(busy!.status).toBe("sending");
  expect(failed).toMatchObject({ outcome: "error" });
  expect(rest).toEqual([undefined, undefined]);
  // A named order outside the team does not say who it was.
  const [hidden] = entries([call("a", "qa")], run([order("a", undefined, { status: "refused" })]));
  expect((hidden as TeamDispatch).target).toBeUndefined();
  // Not read yet: the cards already stand where they will be.
  expect(entries(items, undefined)[0]).toMatchObject({ kind: "dispatch" });
  expect(entries([...items, report("m-a")], null).every((entry) => !entry)).toBe(true);
});

const plan = [["web", "qa"], ["web"]];

test("progress is the Host's and needs no history", () => {
  const orders = [
    order("c", "web", { step: 1 }),
    order("x", "qa", { step: 1, status: "refused", reason: "not_in_step" }),
    order("b", "web", { ...done, step: 0 }),
    order("a", "qa", { ...done, step: 0 }),
    order("old", "qa", { round: 0, status: "failed", reason: "run_failed" }),
  ];
  const record = run(orders, { steps: { total: 2, finished: 1 } });
  const progress = teamProgress(record, plan)!;
  expect(progress).toMatchObject({ planned: true, total: 3, reports: 2, running: 1, failed: 0 });
  expect(memberDelivery(progress, "web", 0)).toBe("responded");
  expect(memberDelivery(progress, "web", 1)).toBe("running");
  expect(memberDelivery(progress, "qa")).toBe("responded");
  // A member this reader may not see: its step is still finished.
  const partial = teamProgress({ ...record, orders: orders.slice(0, 3) }, plan)!;
  expect(partial.reports).toBe(2);
  expect(memberDelivery(partial, "qa", 0)).toBe("responded");
  // Without the plan only what was sent can be counted.
  expect(teamProgress(record)).toMatchObject({ planned: false, total: 3, reports: 2 });
  expect(memberDelivery(teamProgress(record)!, "web", 1)).toBeUndefined();
  for (const none of [undefined, null, run([], { phase: "idle" })])
    expect(teamProgress(none, plan)).toBeUndefined();
});

test("a blocked round counts what failed and starts nothing later", () => {
  const failure = (reason: WorkOrderReason, status: Order["status"]) =>
    teamProgress(
      run([order("a", "qa", { step: 0, status, reason }), order("b", "web", { step: 0 })], {
        phase: "blocked",
        steps: { total: 2, finished: 0 },
      }),
      plan,
    )!;
  expect(failure("worker_lost", "failed")).toMatchObject({ failed: 1, running: 1, reports: 0 });
  // Undelivered is not one of the refusals that let the round go on.
  expect(failure("member_unavailable", "refused")).toMatchObject({ failed: 1, total: 3 });
  const stopped = failure("stopped", "cancelled");
  expect(stopped).toMatchObject({ failed: 0, cancelled: 1 });
  expect(memberDelivery(stopped, "web", 1)).toBe("notStarted");
});

test("a member that waits for its lead says so and still counts as working", () => {
  const asking = order("a", "qa", { askedAt: 2 });
  const [entry] = entries([call("a", "qa")], run([asking]));
  expect(entry).toMatchObject({ status: "awaitingLead" });
  const progress = teamProgress(run([asking, order("b", "web")]))!;
  expect(progress).toMatchObject({ running: 2, total: 2, reports: 0, queued: 0, failed: 0 });
  expect(memberDelivery(progress, "qa")).toBe("awaitingLead");
  expect(memberDelivery(progress, "web")).toBe("running");
  // The order's own end says more than a question it left open.
  const [ended] = entries([call("a", "qa")], run([order("a", "qa", { ...done, askedAt: 2 })]));
  expect(ended).toMatchObject({ status: "responded" });
});

test("private questions and replies join a real order without settling it or taking its jump link", () => {
  const job = order("send", "web", { messageId: "session-message-123" });
  const note = "team-ask-00000000-0000-4000-8000-000000000001." + job.messageId;
  const items = [
    call("send", "web"),
    report(note),
    report(note.replace("-ask-", "-report-")),
    call("reply", "web", {
      toolName: "CallTool",
      args: {
        value: {
          name: "TeamControl",
          args: { action: "reply", request_id: note, message: "Edition 4" },
        },
      },
    }),
  ];
  const view = run([job]);
  const cards = entries(items, view);
  expect(cards.map((card) => card?.status)).toEqual([
    "running",
    "memberQuestion",
    "progressNote",
    "leadAnswer",
  ]);
  expect(cards.some((card) => card?.paired)).toBe(false);
  expect(teamProgress(view)?.reports).toBe(0);
  expect(entries(items.slice(1), run([]))).toEqual([undefined, undefined, undefined]);
  expect(entries([report(note, { source: { channel: "external" } })], view)).toEqual([undefined]);
});
