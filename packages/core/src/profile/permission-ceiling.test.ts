import { describe, expect, test } from "bun:test";
import { permissionModes } from "../permission-mode.js";
import {
  assertProfilePermissionCeiling,
  ProfilePermissionCeilingError,
} from "./permission-ceiling.js";
import { WorkspaceProfileSchema } from "./types.js";

describe("profile permission ceiling", () => {
  test("no ceiling refuses nothing", () => {
    for (const mode of permissionModes)
      expect(() => assertProfilePermissionCeiling(mode, undefined)).not.toThrow();
  });

  test("a ceiling admits itself and provably narrower modes only", () => {
    expect(() => assertProfilePermissionCeiling("plan", "default")).not.toThrow();
    expect(() => assertProfilePermissionCeiling("dontAsk", "default")).not.toThrow();
    expect(() => assertProfilePermissionCeiling("default", "auto")).not.toThrow();
    // Wider modes are refused explicitly, never rewritten.
    expect(() => assertProfilePermissionCeiling("bypassPermissions", "default")).toThrow(
      ProfilePermissionCeilingError,
    );
    expect(() => assertProfilePermissionCeiling("auto", "default")).toThrow(/at most "default"/);
    // Incomparable under the classifier: acceptEdits asks for every shell call
    // while default allows safe reads, so neither contains the other.
    expect(() => assertProfilePermissionCeiling("default", "acceptEdits")).toThrow();
    expect(() => assertProfilePermissionCeiling("acceptEdits", "default")).toThrow();
    expect(() => assertProfilePermissionCeiling("plan", "dontAsk")).toThrow();
  });

  test("every mode is within itself and within bypassPermissions", () => {
    for (const mode of permissionModes) {
      expect(() => assertProfilePermissionCeiling(mode, mode)).not.toThrow();
      expect(() => assertProfilePermissionCeiling(mode, "bypassPermissions")).not.toThrow();
    }
  });
});

describe("profile runtime preference schema", () => {
  const minimal = { name: "writer", label: "Writer", basePreset: "general" };
  test("runtime, runtimeHint and permissionCeiling are optional and validated", () => {
    expect(WorkspaceProfileSchema.parse(minimal).runtime).toBeUndefined();
    const parsed = WorkspaceProfileSchema.parse({
      ...minimal,
      runtime: { id: "codex", model: "gpt-5", effort: "high" },
      runtimeHint: { id: "claude-code" },
      permissionCeiling: "default",
    });
    expect(parsed.runtime).toEqual({ id: "codex", model: "gpt-5", effort: "high" });
    expect(parsed.runtimeHint).toEqual({ id: "claude-code" });
    expect(parsed.permissionCeiling).toBe("default");
    for (const bad of [
      { runtime: { id: "Codex!" } },
      { runtime: { id: "codex", effort: "max" } },
      { runtime: { id: "codex", approved: true } },
      { permissionCeiling: "everything" },
    ]) {
      expect(() => WorkspaceProfileSchema.parse({ ...minimal, ...bad })).toThrow();
    }
  });
});
