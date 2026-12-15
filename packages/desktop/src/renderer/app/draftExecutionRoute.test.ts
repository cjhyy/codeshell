import { describe, expect, test } from "bun:test";
import { boundExecutionRoute, draftExecutionRoute } from "./draftExecutionRoute";
import { profileRoutingForBucket } from "./useSessionWorkspaceProfiles";

const profiles = [{ name: "writer", active: true, runtime: { id: "codex", model: "gpt-5" } }];
const availableKeys = ["claude-sonnet", "codex/gpt-5"];
const base = {
  bucket: "p::s",
  availableKeys,
  profiles: { status: "ready" as const, profiles },
};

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

  describe("profile list not proven yet", () => {
    const messages = { loading: "fixture loading", failed: "fixture failed" };
    const dependent = [
      ["named", { kind: "profile", name: "writer" }],
      ["inherit", { kind: "inherit" }],
      ["unset", undefined],
    ] as const;

    for (const [label, choice] of dependent) {
      test(`${label}: loading waits instead of routing to the project default`, () => {
        expect(
          draftExecutionRoute({
            ...base,
            profiles: { status: "loading" },
            override: undefined,
            fallback: "claude-sonnet",
            choice,
            explicit: () => false,
            messages,
          }),
        ).toEqual({ reason: "loading", message: "fixture loading" });
      });

      test(`${label}: a failed list asks for a recoverable choice, never the default`, () => {
        expect(
          draftExecutionRoute({
            ...base,
            profiles: { status: "failed", message: "bridge down" },
            override: "claude-sonnet",
            fallback: "claude-sonnet",
            choice,
            explicit: () => false,
            messages,
          }),
        ).toEqual({ reason: "reselect", message: "fixture failed" });
      });

      test(`${label}: a loaded list without a preference routes to the default`, () => {
        expect(
          draftExecutionRoute({
            ...base,
            profiles: { status: "ready", profiles: [{ name: "writer", active: true }] },
            override: undefined,
            fallback: "claude-sonnet",
            choice,
            explicit: () => false,
            messages,
          }),
        ).toEqual({ key: "claude-sonnet", source: "default" });
      });
    }

    for (const status of ["loading", "failed"] as const) {
      test(`${status}: a user-picked model and an explicit "none" still route at once`, () => {
        const profilesState =
          status === "loading" ? { status } : { status, message: "bridge down" };
        expect(
          draftExecutionRoute({
            ...base,
            profiles: profilesState,
            override: "claude-sonnet",
            fallback: "claude-sonnet",
            choice: { kind: "profile", name: "writer" },
            explicit: () => true,
            messages,
          }),
        ).toEqual({ key: "claude-sonnet", source: "session" });
        expect(
          draftExecutionRoute({
            ...base,
            profiles: profilesState,
            override: undefined,
            fallback: "claude-sonnet",
            choice: { kind: "none" },
            explicit: () => false,
            messages,
          }),
        ).toEqual({ key: "claude-sonnet", source: "default" });
      });
    }

    test("no local configuration (cloud / unavailable directory) does not wait", () => {
      expect(
        draftExecutionRoute({
          ...base,
          profiles: { status: "unavailable" },
          override: undefined,
          fallback: "claude-sonnet",
          choice: { kind: "inherit" },
          explicit: () => false,
          messages,
        }),
      ).toEqual({ key: "claude-sonnet", source: "default" });
    });
  });

  test("a loaded list only applies to the visible conversation's bucket", () => {
    const ready = { status: "ready" as const, profiles: [] };
    expect(profileRoutingForBucket(ready, "a::_none_", "a::_none_")).toBe(ready);
    expect(profileRoutingForBucket(ready, "a::_none_", "b::_none_")).toEqual({
      status: "loading",
    });
    // A view-specific "unavailable" (cloud, missing directory) proves nothing
    // about another bucket; a host that cannot list profiles at all does.
    expect(profileRoutingForBucket({ status: "unavailable" }, "a::s", "b::s")).toEqual({
      status: "loading",
    });
    const noBridge = { status: "unavailable" as const, everywhere: true as const };
    expect(profileRoutingForBucket(noBridge, "a::s", "b::s")).toBe(noBridge);
  });
});

describe("draftExecutionRoute effort", () => {
  const withEffort = [
    {
      name: "writer",
      active: true,
      runtime: { id: "codex", model: "gpt-5", effort: "high" as const },
    },
  ];
  test("a profile-sourced route carries the profile effort to the run", () => {
    expect(
      draftExecutionRoute({
        ...base,
        profiles: { status: "ready", profiles: withEffort },
        override: undefined,
        fallback: "claude-sonnet",
        choice: undefined,
        explicit: () => false,
      }),
    ).toEqual({ key: "codex/gpt-5", source: "profile", effort: "high" });
  });
  test("an explicit Session model wins and carries no profile effort", () => {
    expect(
      draftExecutionRoute({
        ...base,
        profiles: { status: "ready", profiles: withEffort },
        override: "claude-sonnet",
        fallback: "claude-sonnet",
        choice: undefined,
        explicit: () => true,
      }),
    ).toEqual({ key: "claude-sonnet", source: "session" });
  });
});

describe("boundExecutionRoute", () => {
  const confirmation = {};
  const effortProfiles = [
    { name: "writer", active: true, runtime: { id: "codex", model: "gpt-5", effort: "high" } },
  ];
  const bound = { key: "codex/gpt-5", confirmation };
  const input = {
    bucket: "p::s",
    bound,
    override: "codex/gpt-5",
    modelSource: "profile" as const,
    choice: undefined,
    profiles: { status: "ready" as const, profiles: effortProfiles },
    availableKeys,
    explicit: () => false,
    messages: { loading: "loading text", failed: "failed text" },
  };

  test("a ready list adds the profile effort to the same bound model", () => {
    expect(boundExecutionRoute(input)).toEqual({ ...bound, effort: "high" });
  });

  test("loading waits and failed asks, both holding the settled model", () => {
    expect(boundExecutionRoute({ ...input, profiles: { status: "loading" } })).toEqual({
      reason: "loading",
      message: "loading text",
      held: bound,
    });
    expect(
      boundExecutionRoute({ ...input, profiles: { status: "failed", message: "boom" } }),
    ).toEqual({ reason: "reselect", message: "failed text", held: bound });
  });

  test("another bucket's list is not proof: it waits", () => {
    const route = boundExecutionRoute({
      ...input,
      profiles: profileRoutingForBucket(input.profiles, "p::other", "p::s"),
    });
    expect(route).toMatchObject({ reason: "loading", held: bound });
  });

  test("paths that never depend on the list keep the bound route unchanged", () => {
    const loading = { status: "loading" as const };
    for (const variant of [
      { modelSource: "session" as const },
      { modelSource: undefined },
      { choice: { kind: "none" as const } },
      { explicit: () => true },
      { bound: { reason: "loading" as const } },
      { bound: { key: null } },
    ]) {
      const value = { ...input, profiles: loading, ...variant };
      expect(boundExecutionRoute(value)).toBe(value.bound);
    }
    expect(
      boundExecutionRoute({ ...input, profiles: { status: "unavailable", everywhere: true } }),
    ).toBe(bound);
  });

  test("a ready list without an effort, or whose model moved, adds none", () => {
    expect(
      boundExecutionRoute({
        ...input,
        profiles: {
          status: "ready",
          profiles: [{ ...effortProfiles[0]!, runtime: { id: "codex", model: "gpt-5" } }],
        },
      }),
    ).toBe(bound);
    expect(
      boundExecutionRoute({ ...input, bound: { key: "claude-sonnet", confirmation } }),
    ).toEqual({
      key: "claude-sonnet",
      confirmation,
    });
  });
});
