import { expect, test } from "bun:test";
import { composerModelPolicy } from "./composerModelPolicy";

const base = { goalActive: true, permissionMode: "bypass" as const };
const caps = {
  permissionModes: ["default", "bypassPermissions"] as Array<"default" | "bypassPermissions">,
  goal: true, answerRunningGoal: false, append: false, effort: false,
  quickChat: false, handoff: true, compact: false,
};

test("unresolved authority cannot grant Goal or a permission", () => {
  for (const capabilities of [null, undefined])
    expect(composerModelPolicy({ ...base, capabilities })).toEqual({
      supportsGoal: false, permissionModes: [], error: "pending",
    });
});

test("only explicit runtime capabilities authorize Goal and permission changes", () => {
  expect(composerModelPolicy({ ...base, capabilities: caps })).toEqual({
    supportsGoal: true, permissionModes: ["default", "bypass"], error: undefined,
  });
  expect(composerModelPolicy({ ...base, capabilities: { ...caps, goal: false } }).error)
    .toBe("noGoal");
  expect(composerModelPolicy({ ...base, capabilities: { ...caps, permissionModes: ["plan"] } }).error)
    .toBe("permissionMismatch");
});
