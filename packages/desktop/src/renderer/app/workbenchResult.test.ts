import { expect, test } from "bun:test";
import { reportRunResult } from "./workbenchResult";

const report = (result: unknown, continueGoal = false) => {
  const toasts: unknown[] = [];
  reportRunResult(
    result,
    continueGoal,
    (key) => key,
    (toast) => void toasts.push(toast),
  );
  return toasts;
};

test.each(["external_runtime_error", "image_error", "model_error", "prompt_too_long"])(
  "a run that ended before any turn says why (%s)",
  (reason) => {
    expect(report({ reason, text: "ERROR: codex is not signed in" })).toEqual([
      { message: "codex is not signed in", variant: "error" },
    ]);
    expect(report({ reason })).toEqual([{ message: "misc.app.requestRejected", variant: "error" }]);
    expect(() => report({ reason, text: "no engine" }, true)).toThrow("no engine");
  },
);

test("an ordinary end and an error the transcript already shows add no toast", () => {
  expect(report({ reason: "completed", text: "done" })).toEqual([]);
  expect(report({ reason: "model_error", text: "shown", streamed: true })).toEqual([]);
  expect(report(undefined)).toEqual([]);
});
