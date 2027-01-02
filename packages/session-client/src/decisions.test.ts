import { expect, test } from "bun:test";
import { decisionUnconfirmed, readDecision } from "./decisions.js";

const item = { turnId: "t1", itemId: "a" };
function view(options: {
  pending?: { approvals?: string[]; questions?: string[] } | null;
  items?: object[];
  read?: object;
}) {
  const calls: string[] = [];
  const entries = (ids: string[] = []) => ids.map((requestId) => ({ requestId, ...item }));
  return {
    calls,
    view: {
      refresh: async () => void calls.push("refresh"),
      state: {
        pending:
          options.pending === null
            ? undefined
            : {
                approvals: entries(options.pending?.approvals),
                questions: entries(options.pending?.questions),
              },
        items: options.items ?? [],
      },
      readItems: async () => {
        calls.push("read");
        return { data: options.read ? [options.read] : [], missing: [] };
      },
    } as never,
  };
}

test("an unanswered request is offered again; an answered one never is", async () => {
  const ask = (options: Parameters<typeof view>[0], address: typeof item | undefined = item) =>
    readDecision(view(options).view, { requestId: "a", item: address });
  expect(await ask({ pending: { approvals: ["a"] } })).toEqual({ state: "waiting" });
  expect(await ask({ pending: { questions: ["a"] } })).toEqual({ state: "waiting" });
  const approval = { ...item, type: "approval", requestId: "a", status: "waiting" };
  expect(await ask({ read: approval })).toEqual({ state: "submitted" });
  const decidedBy = { kind: "user", surface: "desktop" };
  expect(
    await ask({
      read: { ...approval, status: "completed", decision: "denied", decidedBy, completedAt: 7 },
    }),
  ).toEqual({ state: "resolved", decision: "denied", decidedBy, decidedAt: 7 } as never);
  expect(
    await ask({ read: { ...item, type: "question", status: "completed", outcome: "answered" } }),
  ).toMatchObject({ state: "resolved" });
});

test("nothing is concluded from a Host that gave no list or keeps no record", async () => {
  const noList = view({ pending: null });
  expect(await readDecision(noList.view, { requestId: "a", item })).toEqual({ state: "unknown" });
  expect(noList.calls).toEqual(["refresh"]);
  expect(await readDecision(view({}).view, { requestId: "a" })).toEqual({ state: "unknown" });
  expect(await readDecision(view({}).view, { requestId: "a", item })).toEqual({ state: "unknown" });
});

test("only a reply that refuses the answer settles it without asking", () => {
  for (const error of [{ code: -32602 }, { delivery: "not_sent" }, { kind: "not-sent" }])
    expect(decisionUnconfirmed(error)).toBe(false);
  for (const error of [
    {},
    undefined,
    { kind: "timeout" },
    { code: -32000, data: { delivery: "unknown" } },
  ])
    expect(decisionUnconfirmed(error)).toBe(true);
});
