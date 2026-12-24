import { expect, test } from "bun:test";
import { projectMimiTaskEvent } from "./mimi-task-event.js";

const reference = (displayResult: string) =>
  projectMimiTaskEvent({
    type: "tool_result",
    result: { toolName: "GenerateImage", displayResult },
  })?.artifacts?.[0]?.reference;

test("finds the image path a tool reports", () => {
  expect(reference("Image saved to /tmp/a b/cat.v2.png")).toBe("/tmp/a b/cat.v2.png");
  expect(reference("Saved to   /tmp/cat.JPEG (1 MB)")).toBe("/tmp/cat.JPEG");
  expect(reference("log saved to out.txt\r\nimage saved to\n/tmp/cat.webp\nok")).toBe(
    "/tmp/cat.webp",
  );
  expect(reference("saved to disk, saved to \n/tmp/cat.gif")).toBe("/tmp/cat.gif");
  expect(reference("saved to /tmp/cat.pngx")).toBeUndefined();
  expect(reference("unsaved to /tmp/cat.png")).toBeUndefined();
});

test("stays fast on output that repeats the marker or its spaces", () => {
  const started = performance.now();
  expect(reference("saved to a ".repeat(100_000))).toBeUndefined();
  expect(reference("saved to a\n".repeat(100_000))).toBeUndefined();
  expect(reference(`saved to${" ".repeat(1_000_000)}`)).toBeUndefined();
  expect(performance.now() - started).toBeLessThan(2_000);
});
