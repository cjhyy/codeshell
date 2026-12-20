import { afterEach, expect, test } from "bun:test";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { sessionV3, type SessionItem } from "@cjhyy/code-shell-core/session-v2";
import {
  cleanupHistoryFixtures,
  context,
  done,
  everyItem,
  home,
  HOST,
  MiB,
  openPage,
  reader,
  session,
  started,
  user,
} from "./session-history-pages.fixture.js";
import { readSessionHistoryItems } from "./session-history-read.js";
import { SESSION_HISTORY_FILE } from "./session-history-store.js";

afterEach(cleanupHistoryFixtures);
const sessionId = "details",
  runId = "one",
  prefix = "同".repeat(24000),
  offset = Buffer.byteLength(prefix);
const long = (key: string) => prefix + "🍊" + key;
const progress = (round: number, body: object) => ({
  type: "goal_progress",
  status: "not_met",
  goalId: "g",
  revision: 2,
  round,
  ...body,
});
const question = (id: string, question: object, extra: object = {}) => [
  {
    type: "tool_use_start",
    toolCall: { id, toolName: "sample", presentation: "question", args: { question: "pick" } },
  },
  { type: "tool_result", result: { id, toolName: "sample", question, result: "other", ...extra } },
];
function setup(events: object[]) {
  const h = home(),
    s = session(h, sessionId);
  let r = reader(h);
  s.write([started(runId), user(runId, "initial"), ...events.map((e) => ({ runId, ...e }))]);
  function request(
    itemId: string,
    field: string,
    start = offset,
    length = 256 * 1024,
    turnId = runId,
  ) {
    return readSessionHistoryItems(
      r.index,
      h.root,
      {
        sessionId,
        hostId: HOST,
        turnId,
        itemIds: [itemId],
        range: { field, offset: start, length },
      },
      context,
    );
  }
  function range(...args: Parameters<typeof request>) {
    const response = request(...args);
    if (response.status !== "ok") throw Error(response.status);
    expect(response.bytes + 1024).toBeLessThanOrEqual(MiB);
    return sessionV3["session-v2/items/read"].result.parse(response.result).range;
  }
  return {
    s,
    range,
    request,
    get pages() {
      return r.pages;
    },
    items: () => everyItem(r.pages, { sessionId, turnId: runId }),
    rebuild() {
      r.index.close();
      unlinkSync(join(h.v2, SESSION_HISTORY_FILE));
      r = reader(h);
    },
    metadata() {
      return r.db.all("SELECT detailFrom FROM items");
    },
    project() {
      const p = r.index.project(sessionId);
      if (p.status !== "ok") throw Error(p.status);
      return p;
    },
  };
}
test("independent progress selectors survive identical prefixes, UTF-8 cuts, co-located fields and rebuild", () => {
  const f = setup([
    { type: "goal_set", objective: long("old"), goalId: "g", revision: 1, replaced: false },
    { type: "goal_updated", objective: long("new"), goalId: "g", revision: 2 },
    ...[1, 2].map((n) =>
      progress(n, {
        gaps: long("gap" + n),
        waitingForUser: long("wait" + n),
        openQuestion: long("open" + n),
      }),
    ),
    {
      type: "context_transfer",
      summary: long("transfer"),
      sourceSessionId: "source",
      sourceEventCount: 3,
    },
  ]);
  for (const rebuild of [false, true]) {
    if (rebuild) f.rebuild();
    const items = f.items().filter((i) => i.type === "goal" || i.type === "contextCompaction");
    expect(items).toHaveLength(5);
    const check = (i: number, field: string, key: string) =>
      expect(f.range(items[i]!.itemId, field)).toMatchObject({
        field,
        status: "ok",
        text: "🍊" + key,
        end: true,
      });
    check(0, "objective", "old");
    check(1, "objective", "new");
    for (const n of [1, 2]) {
      check(n + 1, "gaps", "gap" + n);
      check(n + 1, "waitingForUser", "wait" + n);
      check(n + 1, "openQuestion", "open" + n);
    }
    check(4, "transferSummary", "transfer");
    const id = items[1]!.itemId;
    expect(f.range(id, "objective", offset, 5)).toMatchObject({ text: "🍊n", end: false });
    expect(f.request(id, "objective", offset + 1).status).toBe("invalid");
    expect(f.range(id, "answer", 0)).toEqual({ status: "missing" });
    expect(JSON.stringify(f.metadata()).length).toBeLessThan(4096);
  }
});
test("answers select the request on the original turn, independent of steer and next-turn display text", () => {
  const f = setup([
    ...question("a", { status: "answered", answer: long("direct") }),
    ...question("b", { status: "asked", requestId: "first" }),
    ...question("c", { status: "asked", requestId: "second" }),
    {
      type: "steer_injected",
      id: "reply1",
      clientMessageId: "reply1",
      text: long("original1"),
      asyncAnswer: { requestId: "second", answer: long("steer") },
    },
    done(runId, "wait"),
  ]);
  f.project();
  f.s.write([
    started("next"),
    {
      ...user("next", long("original2")),
      clientMessageId: "reply2",
      asyncAnswer: { requestId: "first", answer: long("next") },
    },
  ]);
  for (const rebuild of [false, true]) {
    if (rebuild) f.rebuild();
    expect(f.range("a", "answer")).toMatchObject({ text: "🍊direct" });
    expect(f.range("b", "answer")).toMatchObject({ text: "🍊next" });
    expect(f.range("c", "answer")).toMatchObject({ text: "🍊steer" });
    expect(f.range("reply1", "text")).toMatchObject({ text: "🍊original1" });
    expect(f.range("reply2", "text", offset, 100, "next")).toMatchObject({ text: "🍊original2" });
    expect(f.range("reply1", "answer", 0)).toEqual({ status: "missing" });
  }
});
test("withheld, sensitive and hidden questions cannot expose an answer", () => {
  const f = setup(
    [{ withheld: true }, { sensitive: true }, { uiVisibility: "hidden" }].flatMap((extra, i) =>
      question("q" + i, { status: "answered", answer: long("private") }, extra),
    ),
  );
  expect(JSON.stringify(f.items())).not.toContain("同");
  for (const id of ["q0", "q1", "q2"])
    expect(f.range(id, "answer", 0)).toEqual({ status: "missing" });
});
test("escaped progress is bounded in changes, list and range without losing its suffix", () => {
  const data = "\u0001".repeat(220000);
  const f = setup([
    progress(1, { gaps: data + "g", waitingForUser: data + "w", openQuestion: data + "o" }),
  ]);
  const { incarnation } = openPage(f.pages, sessionId, { itemsView: "full" });
  const changes = f.pages.changes({ hostId: HOST, sessionId, incarnation, since: 0 }, context);
  if (changes.status !== "ok" || changes.result.reset) throw Error("no preview in changes");
  expect(changes.bytes + 1024).toBeLessThanOrEqual(MiB);
  const goal = (rows: SessionItem[]) => rows.find((i) => i.type === "goal")!;
  expect(goal(changes.result.items).gaps).toMatchObject({ truncated: true, totalLength: 220001 });
  const id = goal(f.items()).itemId;
  expect(f.range(id, "gaps", 0)).toMatchObject({ end: false });
  expect(f.range(id, "openQuestion", 220000)).toMatchObject({ text: "o", end: true });
});
test("retired objective stays archived across index reconstruction", () => {
  const f = setup([
    { type: "goal_set", objective: long("old"), goalId: "g", revision: 1, replaced: false },
  ]);
  const id = f.items().find((i) => i.type === "goal")!.itemId;
  const through = f.project().watermark;
  for (let n = 0; n < 24 && f.project().floor.sequence < through; n++)
    f.s.write([{ type: "session_title", runId, title: "x".repeat(11_000_000) }]);
  expect(f.range(id, "objective")).toEqual({ status: "archived" });
  f.rebuild();
  expect(f.range(id, "objective")).toEqual({ status: "archived" });
});
test("a contradictory delivery id never closes a different request or authorizes its selector", () => {
  const f = setup([
    ...question("q", { status: "asked", requestId: "one" }),
    ...question("other", { status: "asked", requestId: "two" }),
    {
      ...user(runId, "original"),
      clientMessageId: "ask-user-one",
      asyncAnswer: { requestId: "two", answer: long("contradiction") },
    },
  ]);
  expect(f.items().filter((i) => i.type === "question" && i.status === "waiting")).toHaveLength(2);
  for (const id of ["q", "other"]) expect(f.range(id, "answer", 0)).toEqual({ status: "missing" });
});
