import { describe, expect, test } from "bun:test";
import {
  APPROVAL_LOG_LIMITS,
  approvalLogEntry,
  approvalLogSubject,
  clipText,
  recordQuietly,
} from "./approval-log.js";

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

describe("approvalLogEntry", () => {
  const base = { at: 5, via: { kind: "desktop" as const }, sessionId: "s1" };
  const bash = { toolName: "Bash", summary: "rm -rf build" };

  test("a refusal is denied, with the person's reason", () => {
    expect(
      approvalLogEntry({ ...base, subject: bash, decision: { approved: false, reason: "no" } }),
    ).toEqual({
      ...base,
      result: "denied",
      toolName: "Bash",
      summary: "rm -rf build",
      reason: "no",
    });
    expect(approvalLogEntry({ ...base, subject: bash, decision: { approved: false } })).toEqual({
      ...base,
      result: "denied",
      toolName: "Bash",
      summary: "rm -rf build",
    });
    // Only an explicit approval is one.
    for (const decision of [{}, { approved: "true" }, { approved: 1, always: true }])
      expect(approvalLogEntry({ ...base, subject: bash, decision })).toMatchObject({
        result: "denied",
      });
  });

  test("an approved model question is answered, with the answer", () => {
    const question = { toolName: "__ask_user__", summary: "Which branch?" };
    expect(
      approvalLogEntry({
        ...base,
        subject: question,
        decision: { approved: true, answer: "main" },
      }),
    ).toMatchObject({ result: "answered", answer: "main" });
    expect(
      approvalLogEntry({ ...base, subject: question, decision: { approved: true } }),
    ).toMatchObject({ result: "answered" });
    // A tool that is not a question but carries an answer is answered too.
    expect(
      approvalLogEntry({ ...base, subject: bash, decision: { approved: true, answer: "ok" } }),
    ).toMatchObject({ result: "answered", answer: "ok" });
    // A skipped question is a refusal.
    expect(
      approvalLogEntry({ ...base, subject: question, decision: { approved: false } }),
    ).toMatchObject({ result: "denied" });
  });

  test("an approval records only a range that is actually remembered", () => {
    const approve = (decision: Record<string, unknown>) =>
      approvalLogEntry({ ...base, subject: bash, decision: { approved: true, ...decision } });
    expect(approve({})).toEqual({ ...base, result: "approved", ...bash });
    expect(approve({ always: true, scope: "session" })).toMatchObject({ scope: "session" });
    expect(approve({ always: true, scope: "project", pathScope: "dir" })).toMatchObject({
      scope: "project",
      pathScope: "dir",
    });
    expect(approve({ scope: "session" })).not.toHaveProperty("scope");
    expect(approve({ always: true, scope: "once" })).not.toHaveProperty("scope");
    expect(approve({ pathScope: "dir" })).not.toHaveProperty("pathScope");
    expect(approve({ reason: "why" })).not.toHaveProperty("reason");
  });

  test("a decision the person did not make is not an entry", () => {
    for (const failure of ["timed_out", "cancelled", "session_closed", "owner_lost", "unavailable"])
      expect(
        approvalLogEntry({ ...base, subject: bash, decision: { approved: false, failure } }),
      ).toBeUndefined();
    expect(
      approvalLogEntry({
        ...base,
        subject: bash,
        decision: { approved: false, failure: "denied" },
      }),
    ).toMatchObject({ result: "denied" });
  });

  test("invents nothing it was not told", () => {
    expect(
      approvalLogEntry({ at: 5, via: { kind: "phone" }, decision: { approved: true } }),
    ).toEqual({
      at: 5,
      via: { kind: "phone" },
      result: "approved",
      toolName: "",
      summary: "",
    });
  });

  test("bounds every value it keeps", () => {
    const entry = approvalLogEntry({
      at: 5,
      via: { kind: "phone", device: "d".repeat(300) },
      sessionId: "s".repeat(300),
      cwd: "/".repeat(2000),
      subject: bash,
      decision: { approved: false, reason: "r".repeat(900) },
    })!;
    expect(entry.via).toEqual({ kind: "phone", device: expect.any(String) });
    expect((entry.via as { device: string }).device).toHaveLength(APPROVAL_LOG_LIMITS.device);
    expect(entry.reason).toHaveLength(APPROVAL_LOG_LIMITS.reason);
    // Identifiers and paths are never shortened into something else.
    expect(entry).not.toHaveProperty("sessionId");
    expect(entry).not.toHaveProperty("cwd");
    expect(
      approvalLogEntry({ ...base, via: { kind: "im", channel: "c".repeat(65) }, decision: {} })!
        .via,
    ).toEqual({ kind: "im" });
    expect(
      approvalLogEntry({ ...base, via: { kind: "im", channel: "wechat" }, decision: {} })!.via,
    ).toEqual({ kind: "im", channel: "wechat" });
  });
});

describe("recordQuietly", () => {
  test("a failing recorder never reaches the caller and is reported", async () => {
    const failures: unknown[] = [];
    const failed = (error: unknown) => failures.push(String(error));
    expect(() =>
      recordQuietly(
        () => {
          throw new Error("sync");
        },
        () => 1,
        failed,
      ),
    ).not.toThrow();
    recordQuietly(
      () => Promise.reject(new Error("async")),
      () => 1,
      failed,
    );
    recordQuietly(
      () => 1,
      () => {
        throw new Error("build");
      },
      failed,
    );
    recordQuietly(
      () => Promise.reject(new Error("quiet")),
      () => 1,
      () => {
        throw new Error("logger");
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(failures).toEqual(["Error: sync", "Error: build", "Error: async"]);
  });

  test("hands over what was built and skips nothing to record", () => {
    const seen: unknown[] = [];
    recordQuietly(
      (value: number) => seen.push(value),
      () => 2,
      () => {},
    );
    recordQuietly(
      (value: number) => seen.push(value),
      () => undefined,
      () => {},
    );
    recordQuietly(
      undefined,
      () => 3,
      () => {},
    );
    expect(seen).toEqual([2]);
  });
});
