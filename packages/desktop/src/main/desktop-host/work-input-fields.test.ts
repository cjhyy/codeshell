import { describe, expect, test } from "bun:test";
import { isOrdinaryWorkInput } from "./work-input-fields";

describe("ordinary work-session input fields", () => {
  test("native input may carry the three-state profile choice and an explicit effort", () => {
    expect(
      isOrdinaryWorkInput("native", {
        task: "hi",
        model: "gpt-5",
        effort: "high",
        profileChoice: { kind: "none" },
        workspaceProfile: "writer",
      }),
    ).toBe(true);
  });

  test("unknown fields and native-only fields on external input stay refused", () => {
    expect(isOrdinaryWorkInput("native", { task: "hi", goal: "x" })).toBe(false);
    expect(isOrdinaryWorkInput("external", { text: "hi", effort: "high" })).toBe(false);
    expect(isOrdinaryWorkInput("external", { text: "hi", attachments: [] })).toBe(true);
  });
});
