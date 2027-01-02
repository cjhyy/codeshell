import { expect, test } from "bun:test";
import { TurnLoop } from "./turn-loop.js";

test("a repeated extension request answers with the limits it already set", () => {
  const loop = new TurnLoop({} as never, { maxTurns: 10, maxToolCallsPerTurn: 1 });
  const turns = (operationId?: string) =>
    loop.extend({ addTurns: 5, ...(operationId && { operationId }) }).maxTurns;
  expect([turns("one"), turns("one"), turns("two")]).toEqual([15, 15, 20]);
  // A client that names no request keeps the old meaning: every call counts.
  expect([turns(), turns()]).toEqual([25, 30]);
});
