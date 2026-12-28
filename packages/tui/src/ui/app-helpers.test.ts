import { expect, test } from "bun:test";
import { friendlyError } from "./app-helpers.js";

test("a reply that ran out of time is not blamed on the network or the context", () => {
  expect(
    friendlyError(
      "The reply ran past its time limit.\n→ Ask it to continue from where it stopped, or ask for a shorter reply.",
    ),
  ).toBe("这次回复太长,没能在时限内写完 — 可以让它接着写,或要求写短一些");
});
