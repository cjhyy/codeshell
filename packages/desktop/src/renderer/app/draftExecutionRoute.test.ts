import { describe, expect, test } from "bun:test";
import { draftExecutionRoute } from "./draftExecutionRoute";

const profiles = [{ name: "writer", active: true, runtime: { id: "codex", model: "gpt-5" } }];
const availableKeys = ["claude-sonnet", "codex/gpt-5"];
const base = { bucket: "p::s", availableKeys, profiles };

describe("draftExecutionRoute", () => {
  test("a system-filled override ranks below the profile preference", () => {
    expect(
      draftExecutionRoute({
        ...base,
        override: "claude-sonnet",
        fallback: "claude-sonnet",
        choice: undefined,
        explicit: () => false,
      }),
    ).toEqual({ key: "codex/gpt-5", source: "profile" });
  });

  test("a user-picked Session model wins over the profile", () => {
    expect(
      draftExecutionRoute({
        ...base,
        override: "claude-sonnet",
        fallback: "claude-sonnet",
        choice: undefined,
        explicit: () => true,
      }),
    ).toEqual({ key: "claude-sonnet", source: "session" });
  });

  test("none ignores the project default's preference", () => {
    expect(
      draftExecutionRoute({
        ...base,
        override: undefined,
        fallback: "claude-sonnet",
        choice: { kind: "none" },
        explicit: () => false,
      }),
    ).toEqual({ key: "claude-sonnet", source: "default" });
  });

  test("an unavailable preference asks the user to reselect with the specific reason", () => {
    const route = draftExecutionRoute({
      ...base,
      availableKeys: ["claude-sonnet"],
      override: undefined,
      fallback: "claude-sonnet",
      choice: { kind: "profile", name: "writer" },
      explicit: () => false,
    });
    expect(route).toMatchObject({
      reason: "reselect",
      message: expect.stringContaining("codex / gpt-5"),
    });
  });
});
