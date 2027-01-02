import { expect, test } from "bun:test";
import type { SessionItem } from "@cjhyy/code-shell-core/session-v2";
import { SessionClient, subAgentState, type SessionTransport, type SubAgentItem } from "./index.js";

const address = { hostId: "h", sessionId: "s" };
const at = (ordinal: number) => ({
  turnId: "t",
  source: { channel: "native" as const },
  ordinal,
  ordinalInFrame: 0,
  updatedOrdinal: ordinal,
});
const agent = (itemId: string, ordinal: number, patch: Partial<SubAgentItem> = {}) =>
  ({
    ...at(ordinal),
    itemId,
    type: "subAgent",
    agentKind: "native",
    description: itemId,
    childCount: 0,
    status: "inProgress",
    ...patch,
  }) as SubAgentItem;
const note = (ordinal: number): SessionItem => ({
  ...at(ordinal),
  itemId: "n" + ordinal,
  type: "agentMessage",
  status: "completed",
  text: { text: "." },
});
const notes = (count: number, from: number) =>
  Array.from({ length: count }, (_, n) => note(from + n));

/** A Host holding one record; `old` refuses the filter like one from before it existed. */
async function host(rows: SessionItem[], old = false) {
  const calls: any[] = [];
  const answers: Record<string, (params: any) => unknown> = {
    initialize: () => ({
      hostId: "h",
      sessionVersion: 3,
      capabilities: {
        methods: ["session-v2/sessions/open", "session-v2/items/list", "session-v2/sessions/list"],
        maxItemsPage: 200,
        maxTurnsPage: 100,
      },
    }),
    "sessions/open": () => ({
      session: {
        ...address,
        projectId: "p",
        kind: "work",
        source: { runtime: "native", origin: "desktop" },
        title: "s",
        titleSource: "custom",
        createdAt: 0,
        lastActivityAt: 1,
        runState: "idle",
        settings: {},
        effective: {},
        pendingQuestions: 0,
        pendingApprovals: 0,
      },
      incarnation: "i",
      watermark: 1,
      pending: { questions: [], approvals: [] },
      turns: [],
    }),
    "items/list": (params) => {
      calls.push(params);
      if (old && params.type) throw Object.assign(Error("rpc"), { code: -32602 });
      const all = rows.filter((row) => !params.type || row.type === params.type);
      const from = Number(params.cursor ?? 0);
      const to = from + params.limit;
      return { data: all.slice(from, to), ...(to < all.length && { nextCursor: String(to) }) };
    },
  };
  const wire = {
    async request(method: string, params: unknown) {
      const answer = answers[method.replace("session-v2/", "")];
      if (!answer) throw Object.assign(Error(method), { code: -32601 });
      return answer(params);
    },
    listen: () => () => {},
  } as unknown as SessionTransport;
  const client = new SessionClient({
    clock: { schedule: () => () => {} },
    profile: "desktop",
  });
  await client.connect(wire, "device");
  return { view: await client.open("s"), calls, close: () => client.dispose() };
}

test("a sub-agent after fifty commands is found in one read", async () => {
  const { view, calls, close } = await host([...notes(60, 1), agent("late", 99)]);
  expect(await view.subAgents()).toMatchObject({ complete: true, items: [{ itemId: "late" }] });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ type: "subAgent", deferOutput: true });
  close();
});

test("a Host without the filter is read on, remembered, and its bound is reported", async () => {
  const short = await host([...notes(250, 1), agent("late", 999)], true);
  expect(await short.view.subAgents()).toMatchObject({
    complete: true,
    items: [{ itemId: "late" }],
  });
  expect(short.calls.map((c) => [c.type, c.cursor])).toEqual([
    ["subAgent", undefined],
    [undefined, undefined],
    [undefined, "200"],
  ]);
  await short.view.subAgents();
  expect(short.calls.filter((c) => c.type)).toHaveLength(1);
  short.close();

  const long = await host([agent("first", 1), ...notes(1200, 2)], true);
  const list = await long.view.subAgents();
  expect(list.complete).toBe(false);
  expect(list.items.map((i) => i.itemId)).toEqual(["first"]);
  long.close();
});

test("only a request a person can still answer makes its own sub-agent wait", () => {
  const ask = { ...note(5), itemId: "ask", parentItemId: "a" };
  const state = {
    items: [ask],
    pending: { questions: [], approvals: [{ turnId: "t", itemId: "ask" }] },
  } as never;
  expect(subAgentState(agent("a", 1), state)).toBe("waiting");
  expect(subAgentState(agent("b", 2), state)).toBe("active");
  expect(subAgentState(agent("a", 1, { status: "waiting" }))).toBe("active");
  expect(subAgentState(agent("a", 1, { status: "completed" }), state)).toBe("completed");
  expect(subAgentState(agent("a", 1, { status: "failed" }), state)).toBe("failed");
  const cancelled = agent("a", 1, { status: "failed", cancelled: true });
  expect(subAgentState(cancelled, state)).toBe("cancelled");
});
