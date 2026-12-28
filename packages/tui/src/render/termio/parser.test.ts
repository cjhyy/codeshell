import { expect, test } from "bun:test";
import { Parser } from "./parser.js";

test("large text tokens do not depend on the engine argument limit", () => {
  const actions = new Parser().feed("\u0007".repeat(250_000));
  expect(actions.length).toBe(250_000);
  expect(actions.at(-1)?.type).toBe("bell");
});
