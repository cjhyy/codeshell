import { describe, expect, test } from "bun:test";
import type { PetWorkItem } from "../petWorkMap";
import { focusOpenTarget, focusSessionStates } from "./focusSessions";

function item(
  id: string,
  state: PetWorkItem["state"],
  extra: Partial<PetWorkItem> = {},
): PetWorkItem {
  return {
    id: `running:${id}`,
    group: "running",
    state,
    title: id,
    lastActivityAt: 1,
    navigation: { agentSessionId: id },
    ...extra,
  };
}

describe("focus sessions", () => {
  test("a record opens its session unless it is gone or has no folder", () => {
    expect(focusOpenTarget({ session: "codeshell:s1", source: "codeshell" })).toEqual({
      agentSessionId: "s1",
    });
    expect(
      focusOpenTarget({ session: "codeshell:s1", source: "codeshell", gone: true }),
    ).toBeNull();
    expect(focusOpenTarget({ session: "claude:c-1", source: "claude", cwd: "/work/app" })).toEqual({
      agentSessionId: "c-1",
      external: { cli: "claude", cwd: "/work/app", sessionId: "c-1" },
    });
    expect(focusOpenTarget({ session: "codex:t-1", source: "codex" })).toBeNull();
  });

  test("each session keeps its most urgent live state; settled ones say nothing", () => {
    const states = focusSessionStates([
      item("a", "running"),
      item("a", "needs-action", {
        id: "pending:a:r1",
        navigation: { agentSessionId: "a", requestId: "r1" },
      }),
      item("b", "completed"),
      item("t-1", "queued", { external: { cli: "codex", cwd: "/x" } }),
    ]);
    expect([...states]).toEqual([
      ["codeshell:a", "needs-action"],
      ["codex:t-1", "queued"],
    ]);
  });
});
