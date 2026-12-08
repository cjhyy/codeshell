import { describe, expect, test } from "bun:test";
import { projectDiskSessionState } from "./disk-session-list.js";

const state = (extra: Record<string, unknown> = {}) => ({
  origin: "subagent",
  parentSessionId: "parent",
  title: "# Handoff Packet ## Task long prompt",
  ...extra,
});

describe("sub-agent dispatch description", () => {
  test("is carried out of subAgentContinuation for sub-agents", () => {
    const meta = projectDiskSessionState(
      "child",
      1,
      state({ subAgentContinuation: { description: "Review the cut", name: "reviewer" } }),
    );
    expect(meta?.subagentDescription).toBe("Review the cut");
    expect(meta?.title).toBe("# Handoff Packet ## Task long prompt");
  });
  test("is absent when missing, empty or not a string, and for ordinary sessions", () => {
    for (const continuation of [
      undefined,
      {},
      { description: "" },
      { description: " \n\t " },
      { description: 3 },
      "x",
    ]) {
      const meta = projectDiskSessionState(
        "child",
        1,
        state({ subAgentContinuation: continuation }),
      );
      expect(meta).not.toBeNull();
      expect(Object.hasOwn(meta!, "subagentDescription")).toBe(false);
    }
    const plain = projectDiskSessionState("chat", 1, {
      origin: "desktop",
      parentSessionId: null,
      title: "Chat",
    });
    expect(Object.hasOwn(plain!, "subagentDescription")).toBe(false);
  });
  test("is trimmed before use", () => {
    const meta = projectDiskSessionState(
      "child",
      1,
      state({ subAgentContinuation: { description: "  Review the cut \n" } }),
    );
    expect(meta?.subagentDescription).toBe("Review the cut");
  });
  test("is truncated to 200 characters without splitting a surrogate pair", () => {
    const description = "a".repeat(199) + "😀tail";
    const meta = projectDiskSessionState(
      "child",
      1,
      state({ subAgentContinuation: { description } }),
    );
    expect(meta?.subagentDescription).toBe("a".repeat(199) + "😀");
  });
});
