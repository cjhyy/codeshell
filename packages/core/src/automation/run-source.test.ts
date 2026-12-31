import { expect, it } from "bun:test";
import { AUTOMATION_PROMPT_NOTE } from "./run-source.js";

it("requires memory bookkeeping before a complete final assistant result", () => {
  expect(AUTOMATION_PROMPT_NOTE).toContain("first call UpdateAutomationMemory exactly once");
  expect(AUTOMATION_PROMPT_NOTE).toContain(
    "complete requested output as the final assistant message",
  );
  expect(AUTOMATION_PROMPT_NOTE).toContain(
    "Do not replace the requested output with a completion acknowledgement",
  );
});
