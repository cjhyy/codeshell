import { afterEach, expect, test } from "bun:test";
import type { SessionTurn } from "@cjhyy/code-shell-core/session-v2";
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
const spoken = (turn: SessionTurn) =>
  turn.items!.flatMap((item) => ("text" in item ? [item.text.text] : []));
const steps = [
  started(R),
  user(R, "ask"),
  say(R, "A"),
  call(R, "X"),
  result(R, "X", "x"),
  say(R, "B"),
  call(R, "Y"),
  result(R, "Y", "y"),
];

test("text between two commands stays while the turn runs, once it ends and after a restart", () => {
  const h = home();
  const s = session(h, "between");
  s.write(steps);
  const live = reader(h).pages;
  expect(spoken(openPage(live, s.id).turns[0]!)).toEqual(["ask", "A", "B"]);
  s.write([say(R, "C"), done(R, "C")]);
  // The next poll, a reopened page, and a Host that starts again on the same index.
  for (const pages of [live, live, reader(h).pages]) {
    const [turn] = openPage(pages, s.id).turns;
    expect(turn!.itemsView).toBe("summary");
    expect(spoken(turn!)).toEqual(["ask", "A", "B", "C"]);
    expect(turnsPage(pages, { sessionId: s.id }).data).toEqual([turn!]);
  }
});

test("a turn stopped halfway keeps what it had said", () => {
  const h = home();
  const s = session(h, "stopped");
  s.write([...steps, { type: "turn_complete", reason: "aborted_streaming", runId: R }]);
  const [turn] = openPage(reader(h).pages, s.id).turns;
  expect(turn!.finalAgentItemId).toBeUndefined();
  expect(spoken(turn!)).toEqual(["ask", "A", "B"]);
});

test("a very long turn opens within the first screen's budget and says how much is missing", () => {
  const h = home();
  const s = session(h, "long");
  // Control characters take six bytes each, so the core budget alone would not be enough.
  const long = "\u0001".repeat(3000);
  const talk = Array.from({ length: 300 }, (_, n) => [
    say(R, n + ":" + long),
    call(R, "c" + n),
    result(R, "c" + n, "ok"),
  ]).flat();
  s.write([started(run(1)), user(run(1), "before"), done(run(1))]);
  s.write([started(R), user(R, "ask"), ...talk, say(R, "end"), done(R, "end")]);
  const { pages } = reader(h);
  const first = openPage(pages, s.id);
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(100 * 1024);
  const [turn] = first.turns;
  expect(turn!.itemsView).toBe("summary");
  expect(plain(turn!)).toEqual(expectedTurns(reference(h, s.id), "summary")[0]!);
  const texts = spoken(turn!);
  expect(texts[0]).toBe("ask");
  expect(texts.at(-1)).toBe("end");
  expect(texts.at(-2)).toStartWith("299:");
  expect(turn!.stats.byType.agentMessage).toBe(301);
  expect(texts.length - 1).toBeLessThan(301);
});

test("older replies give way before the first turn of a full page loses its text", () => {
  const h = home();
  const s = session(h, "squeeze");
  // The error leaves less room than the replies may use.
  s.write([
    ...steps,
    { type: "error", runId: R, error: "\u0001".repeat(15_800) },
    ...Array.from({ length: 12 }, (_, n) => [
      say(R, n + "y".repeat(2000)),
      call(R, "c" + n),
      result(R, "c" + n, "ok"),
    ]).flat(),
    say(R, "end"),
  ]);
  const { pages } = reader(h);
  const [turn] = openPage(pages, s.id).turns;
  expect(turn!.itemsView).toBe("summary");
  const texts = spoken(turn!);
  expect(texts.at(-1)).toBe("end");
  const whole = turnsPage(pages, { sessionId: s.id }).data[0]!;
  expect(spoken(whole).length).toBeGreaterThan(texts.length);
});

test("a long steered turn keeps every user message while its oldest replies give way", () => {
  const h = home();
  const s = session(h, "steered-long");
  const talk = Array.from({ length: 60 }, (_, n) => [
    say(R, n + ":" + "y".repeat(1500)),
    call(R, "c" + n),
    result(R, "c" + n, "ok"),
  ]).flat();
  const steer = (n: number) => ({
    type: "steer_injected",
    runId: R,
    text: "follow-up " + n,
    clientMessageId: "steer-" + n,
  });
  s.write([
    started(R),
    user(R, "ask"),
    ...talk.slice(0, 30),
    steer(1),
    ...talk.slice(30),
    steer(2),
    say(R, "end"),
    done(R, "end"),
  ]);
  const { pages } = reader(h);
  const [turn] = openPage(pages, s.id).turns;
  expect(turn!.itemsView).toBe("summary");
  expect(plain(turn!)).toEqual(expectedTurns(reference(h, s.id), "summary")[0]!);
  const texts = spoken(turn!);
  expect(texts.slice(0, 2)).toEqual(["ask", "follow-up 1"]);
  expect(texts.slice(-3)).toEqual(["59:" + "y".repeat(1500), "follow-up 2", "end"]);
  expect(texts.length).toBeLessThan(3 + 61);
});
