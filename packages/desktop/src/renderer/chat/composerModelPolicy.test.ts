import { expect, test } from "bun:test";
import { composerModelPolicy } from "./composerModelPolicy";

const base = { goalActive: true, permissionMode: "bypass" as const };

test("a Codex model the catalog is still re-reading never reports that it lacks Goal", () => {
  expect(
    composerModelPolicy({ ...base, activeModelKey: "codex/gpt-6.3-astra", activeModel: undefined }),
  ).toEqual({ supportsGoal: true });
  expect(
    composerModelPolicy({ ...base, activeModelKey: "claude-code/opus", activeModel: undefined }),
  ).toEqual({ supportsGoal: true });
});

test("Host-reported capabilities decide when the row is known", () => {
  expect(
    composerModelPolicy({
      ...base,
      activeModelKey: "codex/gpt-6.3-astra",
      activeModel: { supportsGoal: false },
    }),
  ).toEqual({ supportsGoal: false, error: "noGoal" });
  expect(
    composerModelPolicy({
      ...base,
      goalActive: false,
      activeModelKey: "codex/gpt-6.3-astra",
      activeModel: { permissionModes: ["plan", "default"] },
    }),
  ).toEqual({
    supportsGoal: true,
    permissionModes: ["plan", "default"],
    error: "permissionMismatch",
  });
});

test("an unknown user-described runtime stays conservative until the Host reports it", () => {
  expect(
    composerModelPolicy({
      ...base,
      activeModelKey: "external-runtime/acp/local/pick",
      activeModel: undefined,
    }),
  ).toEqual({ supportsGoal: false, permissionModes: ["default"], error: "noGoal" });
});
