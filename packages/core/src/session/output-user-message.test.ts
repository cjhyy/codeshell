import { expect, test } from "bun:test";
import { outputUserMessage } from "./output-user-message.js";

test("a Goal answer recorded during its run is marked to stay in that run", () => {
  const event = outputUserMessage(
    { role: "user", content: "同意", clientMessageId: "answer-1", source: "goal-control" },
    "session",
    "/repo",
  );
  expect(event).toMatchObject({ text: "同意", clientMessageId: "answer-1", withinRun: true });
  expect(event.injected).toBeUndefined();
});

test("ordinary input and hidden Goal reminders are not marked", () => {
  expect(
    outputUserMessage({ role: "user", content: "hello", clientMessageId: "input-1" }, "s", "/"),
  ).not.toHaveProperty("withinRun");
  expect(
    outputUserMessage(
      {
        role: "user",
        content: "<system-reminder>go on</system-reminder>",
        injected: true,
        source: "goal-control",
      },
      "s",
      "/",
    ),
  ).not.toHaveProperty("withinRun");
});
