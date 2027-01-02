import { expect, test } from "bun:test";
import { inputNotSent } from "./index.js";
import { stopOutcome } from "./stop.js";

test("only the Host's proof makes a failed submit safe to hand back", () => {
  const error = (fields: object) => Object.assign(Error("failed"), fields);
  expect(inputNotSent(error({ delivery: "not_sent" }))).toBe(true);
  expect(inputNotSent(error({ code: -32000, delivery: "not_sent" }))).toBe(true);
  expect(inputNotSent(error({ code: -32601 }))).toBe(true);
  // A Host that failed, an unreadable reply and a lost connection prove nothing.
  for (const unknown of [error({ code: -32000 }), error({ code: -32603 }), error({}), undefined])
    expect(inputNotSent(unknown)).toBe(false);
});

test("a stop counts only once the Host confirms it", () => {
  const completed = (value: unknown) => stopOutcome({ kind: "completed", value });
  expect(completed({ ok: true, stopped: true })).toBe("stopped");
  for (const value of [{ ok: true }, { ok: true, stopped: false }, null, undefined])
    expect(completed(value)).toBe("unconfirmed");
  expect(stopOutcome({ kind: "unsupported" })).toBe("unconfirmed");
});
