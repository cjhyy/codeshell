import { expect, test } from "bun:test";
import type { SessionItem, SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { stepCounts, stepLine, turnParts, unplacedSteps, type TurnPart } from "./turn-parts.js";

const at = (ordinal: number) => ({
  turnId: "t",
  ordinal,
  ordinalInFrame: 0,
  updatedOrdinal: ordinal,
  source: { channel: "native" as const },
  status: "completed" as const,
});
const say = (ordinal: number, text: string): SessionItem => ({
  ...at(ordinal),
  itemId: "m" + ordinal,
  type: "agentMessage",
  text: { text },
});
const step = (ordinal: number, extra: object = {}) =>
  ({
    ...at(ordinal),
    itemId: "s" + ordinal,
    type: "commandExecution",
    ...extra,
  }) as SessionItem;
const turn = (extra: Partial<SessionTurn> = {}): SessionTurn => ({
  turnId: "t",
  ordinal: 0,
  updatedOrdinal: 0,
  status: "completed",
  stats: { operations: 0, subAgents: 0, byType: {}, backgroundRunning: 0 },
  ...extra,
});
const group = (ordinal: number, count: number, extra: object = {}) => ({
  itemId: "s" + ordinal,
  ordinal,
  ordinalInFrame: 0,
  count,
  byType: { commandExecution: count },
  ...extra,
});
const shape = (parts: TurnPart[]) =>
  parts.map((part) => (part.kind === "steps" ? `${part.id}×${part.count}` : part.id));

test("text stays in place and the steps between two texts form a group", () => {
  const items = [
    say(1, "A"),
    step(2),
    step(3),
    say(4, "B"),
    step(5, { type: "fileRead" }),
    step(6),
    say(7, "C"),
  ];
  const parts = turnParts(turn({ itemsView: "full" }), items);
  expect(shape(parts)).toEqual(["m1", "s2×2", "m4", "s5×2", "m7"]);
  expect(stepCounts(parts[3] as never)).toEqual([
    ["command", 1],
    ["read", 1],
  ]);
});

test("reasoning and granted approvals join a group without counting as steps", () => {
  const parts = turnParts(turn(), [
    step(1, { type: "reasoning", text: { text: "think" } }),
    step(2),
    step(3, { type: "approval", decision: "approved", action: { text: "" } }),
    step(4, { status: "failed" }),
    step(5, { type: "approval", decision: "denied", action: { text: "" } }),
    step(6, { type: "notice", level: "info", text: { text: "note" } }),
  ]);
  // A refusal is something the user should still find; a lone notice is no process.
  expect(shape(parts)).toEqual(["s1×2", "s5", "s6"]);
  expect(parts[0]).toMatchObject({ failed: 1, running: false, partial: false });
});

test("a summary places the groups it was told of and keeps their ids once they are read", () => {
  const summary = turn({
    itemsView: "summary",
    steps: { through: 9, groups: [group(2, 400), group(5, 3, { open: ["s8"] })] },
  });
  const texts = [say(1, "A"), say(4, "B"), say(9, "C")];
  expect(shape(turnParts(summary, texts))).toEqual(["m1", "s2×400", "m4", "s5×3", "m9"]);
  // Steps that run on after the index was read join their group; the running one settles.
  const later = [...texts.slice(0, 2), step(8, { status: "failed" }), step(10)];
  const grown = turnParts(summary, later).at(-1)!;
  expect(grown).toMatchObject({ id: "s5", count: 4, failed: 1, running: false, partial: true });
  // Read in full, the same groups with the same ids.
  const read = [step(5), step(6), step(8)];
  const opened = turnParts(summary, [...texts.slice(0, 2), ...read, texts[2]!]);
  expect(shape(opened)).toEqual(["m1", "s2×400", "m4", "s5×3", "m9"]);
  expect(opened[3]).toMatchObject({ partial: false });
});

test("an older Host's summary admits that it cannot place the steps", () => {
  const stats = {
    operations: 3,
    subAgents: 0,
    byType: { commandExecution: 3 },
    backgroundRunning: 0,
  };
  const old = turn({ itemsView: "summary", stats });
  const parts = turnParts(old, [say(1, "A"), say(4, "B")]);
  expect(shape(parts)).toEqual(["m1", "m4"]);
  expect(unplacedSteps(old, parts)).toBe(true);
  expect(unplacedSteps({ ...old, itemsView: "full" }, parts)).toBe(false);
});

test("the to-do list reads below the last steps, wherever it was written", () => {
  const list = step(2, { type: "todoList", tasks: [] });
  const parts = turnParts(turn(), [step(1), list, step(3), say(4, "A"), step(5), say(6, "B")]);
  expect(shape(parts)).toEqual(["s1×2", "m4", "s5×1", "s2", "m6"]);
});

test("a displayed dispatch splits an indexed group without also counting it as hidden work", () => {
  const summary = turn({
    itemsView: "summary",
    steps: { through: 8, groups: [group(2, 3), group(6, 1)] },
    stats: { operations: 4, subAgents: 0, backgroundRunning: 0, byType: { commandExecution: 4 } },
  });
  const items = [say(1, "A"), step(2), step(3), step(4), say(5, "B"), step(6), say(7, "C")];
  const lifted = (item: SessionItem) =>
    item.ordinal === 3 || item.ordinal === 6 ? ("entry" as const) : undefined;
  expect(shape(turnParts(summary, items, lifted))).toEqual([
    "m1",
    "s2×1",
    "s3",
    "s4×1",
    "m5",
    "s6",
    "m7",
  ]);
  expect(shape(turnParts(summary, items))).toEqual(["m1", "s2×3", "m5", "s6×1", "m7"]);
  const partial = turnParts(
    summary,
    items.filter((i) => i.ordinal !== 2),
    lifted,
  );
  expect(shape(partial)).toEqual(["m1", "s2×1", "s3", "s4×1", "m5", "s6", "m7"]);
  expect(partial[1]).toMatchObject({ partial: true, byType: { commandExecution: 1 } });
  const older = { ...summary, steps: undefined };
  expect(unplacedSteps(older, turnParts(older, items, lifted))).toBe(false);
  expect(
    unplacedSteps(
      older,
      turnParts(
        older,
        items.filter((i) => i.ordinal !== 4),
        lifted,
      ),
    ),
  ).toBe(true);
});

test("a browser handoff keeps its own place and its state when a turn is folded", () => {
  const takeover = { id: "hand", reason: "login", state: "waiting" };
  const hand = step(3, {
    type: "toolCall",
    browser: { operation: "request_takeover", milestone: true, takeover },
  });
  const indexed = turn({ itemsView: "summary", steps: { through: 5, groups: [group(2, 3)] } });
  const parts = turnParts(indexed, [hand]);
  expect(parts.find((part) => part.kind === "item")).toMatchObject({ item: hand });
  expect(unplacedSteps({ ...indexed, stats: { ...indexed.stats, operations: 3 } }, parts)).toBe(
    false,
  );
  expect(stepLine(hand)).toBe(hand);
});
