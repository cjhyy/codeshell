import { afterEach, expect, test } from "bun:test";
import {
  call,
  cleanupHistoryFixtures,
  done,
  expectedTurns,
  home,
  openPage,
  plain,
  reader,
  reference,
  result,
  run,
  say,
  session,
  started,
  turnsPage,
  user,
} from "./session-history-pages.fixture.js";

// Synthetic placeholder data only.
afterEach(cleanupHistoryFixtures);

const R = run(0);
const commands = (from: number, count: number, output = "ok") =>
  Array.from({ length: count }, (_, n) => [
    call(R, "c" + (from + n)),
    result(R, "c" + (from + n), output),
  ]).flat();

test("the first screen of a turn with 1,000 commands places its steps without reading one", () => {
  const h = home();
  const s = session(h, "thousand");
  // 4 KiB each: listing this turn in full would cost more than 4 MiB.
  const output = "y".repeat(4096);
  s.write([started(R), user(R, "ask"), say(R, "A"), ...commands(0, 400, output)]);
  s.write([say(R, "B"), ...commands(400, 600, output), say(R, "C"), done(R, "C")]);
  const { pages, statements } = reader(h);
  openPage(pages, s.id); // projected, so only reads are recorded next
  statements.length = 0;
  const first = openPage(pages, s.id);
  const [turn] = first.turns;
  expect(turn!.items!.map((item) => item.type)).toEqual([
    "userMessage",
    "agentMessage",
    "agentMessage",
    "agentMessage",
  ]);
  expect(turn!.steps!.groups.map(({ itemId, count }) => [itemId, count])).toEqual([
    ["c0", 400],
    ["c400", 600],
  ]);
  // One page of a few KiB, and no body beyond the four messages it shows.
  expect(first.backwardsCursor).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(4 * 1024);
  expect(statements.filter(({ sql }) => sql.includes(" json FROM items")).length).toBe(4);
});

test("groups follow the text around them, whether the turn is running, stopped or read again", () => {
  const h = home();
  const s = session(h, "between");
  s.write([started(R), user(R, "ask"), say(R, "A"), ...commands(0, 2), say(R, "B"), call(R, "c2")]);
  const live = openPage(reader(h).pages, s.id).turns[0]!;
  expect(live.steps!.groups).toMatchObject([
    { itemId: "c0", count: 2 },
    { itemId: "c2", count: 1, open: ["c2"] },
  ]);
  s.write([result(R, "c2", "done"), call(R, "c3"), result(R, "c3", "done"), say(R, "C")]);
  s.write([{ type: "turn_complete", reason: "aborted_streaming", runId: R }]);
  const { pages } = reader(h);
  const [turn] = openPage(pages, s.id).turns;
  expect(turn!.steps!.groups.map(({ itemId, count, open }) => [itemId, count, open])).toEqual([
    ["c0", 2, undefined],
    ["c2", 2, undefined],
  ]);
  expect(turnsPage(pages, { sessionId: s.id }).data).toEqual([turn!]);
  expect(plain(turn!)).toEqual(expectedTurns(reference(h, s.id), "summary")[0]!);
});

test("what the user adds during a turn stays in the summary and parts the steps around it", () => {
  const h = home();
  const s = session(h, "steer");
  s.write([
    started(R),
    user(R, "ask"),
    ...commands(0, 1),
    { type: "steer_injected", text: "also this", id: "steer-1", runId: R },
    ...commands(1, 1),
    say(R, "end"),
    done(R, "end"),
  ]);
  const [turn] = openPage(reader(h).pages, s.id).turns;
  const users = turn!.items!.filter((item) => item.type === "userMessage");
  expect(users.map((item) => [item.text.text, !!item.steer])).toEqual([
    ["ask", false],
    ["also this", true],
  ]);
  expect(turn!.steps!.groups.map((group) => group.itemId)).toEqual(["c0", "c1"]);
});

test("a finished turn names the browser that still waits for somebody, until it is given back", () => {
  const h = home();
  const s = session(h, "handoff");
  const takeover = { id: "hand", reason: "login", state: "waiting" };
  s.write([
    started(R),
    user(R, "ask"),
    ...commands(0, 1),
    {
      type: "tool_result",
      runId: R,
      result: {
        id: "browser",
        toolName: "browser_act",
        uiVisibility: "milestones",
        browser: { operation: "request_takeover", milestone: true, takeover },
      },
    },
    done(R, "waiting for you"),
  ]);
  const open = () => openPage(reader(h).pages, s.id).turns[0]!;
  expect(open().steps!.groups).toMatchObject([{ itemId: "c0", count: 2, open: ["browser"] }]);
  // Nothing an older client would refuse: the summary still holds only what it always did.
  expect(open().items!.map((item) => item.type)).toEqual(["userMessage", "agentMessage"]);
  expect(plain(open())).toEqual(expectedTurns(reference(h, s.id), "summary")[0]!);
  s.write([
    {
      type: "background_agent_completed",
      agentId: "browser-handoff-hand",
      browserWork: { kind: "handoff", id: "hand" },
      description: "",
      status: "failed",
      enqueuedAt: 1,
    },
  ]);
  expect(open().steps!.groups[0]!.open).toBeUndefined();
});
