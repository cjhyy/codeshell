import { describe, expect, test } from "bun:test";
import { AutomationTargetError, validateAutomationTarget } from "./automation-target";

const profiles = new Map([
  ["writer", { name: "writer" }],
  // Only an approved runtime is ever passed in; an imported hint never is.
  ["imported", { name: "imported" }],
]);
const read = (name: string) => profiles.get(name);

describe("validateAutomationTarget", () => {
  test("no target, model only, profile only and both are accepted when consistent", () => {
    expect(validateAutomationTarget({}, read)).toBeUndefined();
    expect(validateAutomationTarget({ modelKey: "conn-a" }, read)).toBeUndefined();
    expect(validateAutomationTarget({ workspaceProfile: "writer" }, read)).toEqual({
      name: "writer",
    });
    expect(
      validateAutomationTarget({ workspaceProfile: "writer", modelKey: "codex/gpt-5" }, read),
    ).toEqual({
      name: "writer",
    });
  });

  test("a missing profile, a malformed key and a persona-less base are refused with a code", () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as AutomationTargetError).code;
      }
    };
    expect(code(() => validateAutomationTarget({ workspaceProfile: "ghost" }, read))).toBe(
      "AUTOMATION_PROFILE_MISSING",
    );
    expect(code(() => validateAutomationTarget({ modelKey: "a\nb" }, read))).toBe(
      "AUTOMATION_MODEL_INVALID",
    );
    expect(
      code(() =>
        validateAutomationTarget(
          { workspaceProfile: "writer", modelKey: "external-runtime/acp/local-agent/" },
          read,
        ),
      ),
    ).toBe("AUTOMATION_PERSONA_UNREACHABLE");
    // Without a digital human any base may run the task.
    expect(
      validateAutomationTarget({ modelKey: "external-runtime/acp/local-agent/" }, read),
    ).toBeUndefined();
  });
});
