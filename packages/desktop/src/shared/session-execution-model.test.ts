import { describe, expect, test } from "bun:test";
import {
  boundProfileEffort,
  effectiveProfileRuntime,
  ExecutionSelectionError,
  executionRuntimeId,
  profileRuntimeModelKey,
  resolveExecutionSelection,
  switchProfileRuntimeBase,
} from "./session-execution-model";

const AVAILABLE = ["claude-sonnet", "codex/gpt-5", "codex/gpt-5-mini", "claude-code/opus"];

describe("session execution model resolution", () => {
  test("explicit Session model → profile preference → default", () => {
    const runtime = { id: "codex", model: "gpt-5", effort: "high" as const };
    expect(
      resolveExecutionSelection({
        explicit: "claude-sonnet",
        profileRuntime: runtime,
        fallback: "x",
        availableKeys: AVAILABLE,
      }),
    ).toEqual({ modelKey: "claude-sonnet", source: "session" });
    expect(
      resolveExecutionSelection({
        profileRuntime: runtime,
        fallback: "claude-sonnet",
        availableKeys: AVAILABLE,
      }),
    ).toEqual({ modelKey: "codex/gpt-5", effort: "high", source: "profile" });
    expect(
      resolveExecutionSelection({ fallback: "claude-sonnet", availableKeys: AVAILABLE }),
    ).toEqual({
      modelKey: "claude-sonnet",
      source: "default",
    });
  });

  test("an unavailable preference is a specific error, never the default", () => {
    let error: unknown;
    try {
      resolveExecutionSelection({
        profileRuntime: { id: "gemini", model: "pro" },
        fallback: "claude-sonnet",
        availableKeys: AVAILABLE,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ExecutionSelectionError);
    expect((error as ExecutionSelectionError).code).toBe("PROFILE_RUNTIME_UNAVAILABLE");
    expect((error as Error).message).toContain("gemini / pro");
  });

  test("an omitted model resolves only when the runtime offers exactly one", () => {
    expect(profileRuntimeModelKey({ id: "claude-code" }, AVAILABLE)).toBe("claude-code/opus");
    expect(() => profileRuntimeModelKey({ id: "codex" }, AVAILABLE)).toThrow(/多个模型/);
    expect(profileRuntimeModelKey({ id: "native", model: "claude-sonnet" }, AVAILABLE)).toBe(
      "claude-sonnet",
    );
    expect(executionRuntimeId("openrouter/auto")).toBe("native");
  });

  test("none carries no preference; inherit follows the project default; named follows itself", () => {
    const profiles = [
      { name: "writer", active: true, runtime: { id: "codex", model: "gpt-5" } },
      { name: "reviewer", runtime: { id: "claude-code" } },
    ];
    expect(effectiveProfileRuntime({ kind: "none" }, profiles)).toBeUndefined();
    expect(effectiveProfileRuntime(undefined, profiles)).toEqual({ id: "codex", model: "gpt-5" });
    expect(effectiveProfileRuntime({ kind: "inherit" }, profiles)).toEqual({
      id: "codex",
      model: "gpt-5",
    });
    expect(effectiveProfileRuntime({ kind: "profile", name: "reviewer" }, profiles)).toEqual({
      id: "claude-code",
    });
  });

  test("nothing to run on is reported, not invented", () => {
    expect(() => resolveExecutionSelection({ availableKeys: [] })).toThrow(ExecutionSelectionError);
  });

  test("an explicit base switch clears an incompatible model and effort", () => {
    const current = { id: "codex", model: "gpt-5", effort: "high" as const };
    expect(switchProfileRuntimeBase(current, "codex")).toBe(current);
    expect(switchProfileRuntimeBase(current, "claude-code")).toEqual({ id: "claude-code" });
    expect(switchProfileRuntimeBase(current, undefined)).toBeUndefined();
  });
});

describe("boundProfileEffort", () => {
  const profiles = [
    {
      name: "writer",
      active: true,
      runtime: { id: "codex", model: "gpt-5", effort: "high" as const },
    },
  ];
  const keys = ["codex/gpt-5", "conn-a"];
  test("a profile-sourced bound model carries the profile effort on every run", () => {
    expect(
      boundProfileEffort({
        modelKey: "codex/gpt-5",
        modelSource: "profile",
        choice: { kind: "inherit" },
        profiles,
        availableKeys: keys,
      }),
    ).toBe("high");
  });
  test("an explicit Session model, a different model, or none never inherits it", () => {
    const base = { choice: { kind: "inherit" } as const, profiles, availableKeys: keys };
    expect(
      boundProfileEffort({ ...base, modelKey: "codex/gpt-5", modelSource: "session" }),
    ).toBeUndefined();
    expect(
      boundProfileEffort({ ...base, modelKey: "conn-a", modelSource: "profile" }),
    ).toBeUndefined();
    expect(
      boundProfileEffort({
        ...base,
        choice: { kind: "none" },
        modelKey: "codex/gpt-5",
        modelSource: "profile",
      }),
    ).toBeUndefined();
    expect(
      boundProfileEffort({ ...base, modelKey: "codex/gpt-5", modelSource: undefined }),
    ).toBeUndefined();
  });
});
