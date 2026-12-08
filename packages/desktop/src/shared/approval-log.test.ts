import { describe, expect, test } from "bun:test";
import { APPROVAL_LOG_LIMITS, approvalLogSubject, clipText } from "./approval-log.js";

describe("clipText", () => {
  test("keeps text that fits and marks text it shortens", () => {
    expect(clipText("short", 10)).toBe("short");
    expect(clipText("abcdefghij", 10)).toBe("abcdefghij");
    expect(clipText("abcdefghijk", 10)).toBe("abcdefghi…");
  });

  test("never splits a surrogate pair at any cut", () => {
    const text = "a" + "😀".repeat(40);
    for (let max = 2; max < text.length; max++) {
      const clipped = clipText(text, max);
      expect(clipped.length).toBeLessThanOrEqual(max);
      // encodeURIComponent throws on a lone surrogate.
      expect(() => encodeURIComponent(clipped)).not.toThrow();
    }
  });
});

describe("approvalLogSubject", () => {
  test("summarises by the first present argument, then the description, then the tool", () => {
    const args = {
      query: "q",
      pattern: "p",
      url: "https://example.test",
      path: "/p",
      file_path: "/f",
      command: "ls",
    };
    const order = ["command", "file_path", "path", "url", "pattern", "query"] as const;
    for (const [index, key] of order.entries()) {
      const remaining = Object.fromEntries(order.slice(index).map((name) => [name, args[name]]));
      expect(approvalLogSubject({ toolName: "T", args: remaining, description: "d" })).toEqual({
        toolName: "T",
        summary: args[key],
      });
    }
    expect(approvalLogSubject({ toolName: "T", args: { command: "" }, description: "d" })).toEqual({
      toolName: "T",
      summary: "d",
    });
    expect(approvalLogSubject({ toolName: "T", args: { command: 3 } })).toEqual({
      toolName: "T",
      summary: "T",
    });
  });

  test("records nothing it was not given", () => {
    expect(approvalLogSubject(undefined)).toEqual({ toolName: "", summary: "" });
    expect(approvalLogSubject({ args: ["ls"] })).toEqual({ toolName: "", summary: "" });
  });

  test("clips long values", () => {
    const subject = approvalLogSubject({
      toolName: "x".repeat(300),
      args: { command: "y".repeat(900) },
    });
    expect(subject.toolName).toHaveLength(APPROVAL_LOG_LIMITS.toolName);
    expect(subject.summary).toHaveLength(APPROVAL_LOG_LIMITS.summary);
    expect(subject.summary.endsWith("…")).toBe(true);
  });
});
