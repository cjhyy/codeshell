import { describe, expect, test } from "bun:test";
import {
  APPROVAL_LOG_LIMITS,
  approvalLogEntry,
  approvalLogSink,
  approvalLogSubject,
  clipText,
  deliveredDecision,
  recordAfterDelivery,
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

describe("secrets in what is logged", () => {
  const MASK = "[REDACTED]";
  // Built at run time, so no complete credential-shaped literal sits in the source.
  const fake = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

  test("each of the review's commands is masked in its summary", () => {
    for (const [command, secret] of [
      [`curl -H "Authorization: Bearer abcdefghijklmnop1234" https://api.test/v1`, "abcdefgh"],
      ["export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuv", "sk-proj"],
      [`git clone https://x-access-token:${fake}@github.com/acme/repo.git`, "A1b2C3"],
      ["psql postgres://app:hunter2hunter2@db.example.test/prod", "hunter2"],
      [`mysql -u root -pS3cretPassw0rd -e "select 1"`, "S3cret"],
      ["https://example.test/callback?code=abc123&access_token=zzzzzzzzzzzz", "zzzz"],
    ] as const) {
      const { summary } = approvalLogSubject({ toolName: "Bash", args: { command } });
      expect(summary).toContain(MASK);
      expect(summary).not.toContain(secret);
    }
    // The description a summary falls back to is masked as well.
    expect(approvalLogSubject({ toolName: "T", description: `use ${fake}` }).summary).toBe(
      `use ${MASK}`,
    );
  });

  test("masks before clipping, so no start of a token is left at the cut", () => {
    const command = `${"x".repeat(490)} ${fake}`;
    const { summary } = approvalLogSubject({ toolName: "Bash", args: { command } });
    expect(summary).toHaveLength(APPROVAL_LOG_LIMITS.summary);
    expect(summary).not.toContain("ghp_");
    expect(summary.endsWith("…")).toBe(true);
  });

  const summaryOf = (command: string) =>
    approvalLogSubject({ toolName: "Bash", args: { command } }).summary;

  test("a long text is masked only at its start, so the Host is not held up", () => {
    const started = performance.now();
    for (const command of [
      "a.".repeat(80_000),
      "token".repeat(32_000),
      `"${"value".repeat(32_000)}`,
    ])
      summaryOf(command);
    // Rules without bounds took seconds on each of these 160 KB texts.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("nothing past a long text's first 16 KiB is shown", () => {
    const key = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "Ab0+/".repeat(4_000),
      "-----END RSA PRIVATE KEY-----",
    ];
    // Read whole, the key would be masked and the line after it shown.
    const summary = summaryOf(
      `cat > id_rsa <<'EOF'\n${key.join("\n")}\nEOF\necho written-after-it`,
    );
    expect(summary).not.toContain("written-after-it");
    expect(summary.endsWith("…")).toBe(true);
  });

  test("no part of a secret the 16 KiB cut splits is shown", () => {
    // A secret value masked to a few characters lets the summary reach the cut,
    // which falls `into` characters into what follows it.
    const leadUpTo = (into: number) => {
      const open = '{"password": "';
      const close = '"} then ';
      return open + "p".repeat(16 * 1024 - into - open.length - close.length) + close;
    };
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "c2lnbmF0dXJlLXRlc3Q"].join(".");
    // Cut 12 characters in, a token is too short for its rule to know it.
    expect(summaryOf(`${leadUpTo(12)}${jwt} tail`)).not.toContain("eyJ");
    // Cut before its "@", a URL's password no longer looks like one.
    const url = "postgres://app:hunter2!correct-horse";
    expect(summaryOf(`${leadUpTo(url.length)}${url}@db.example.test/prod`)).not.toContain(
      "hunter2",
    );
    // A token longer than the stretch dropped before the cut goes whole.
    const long = `eyJ${"A".repeat(8_000)}.eyJzdWIi.c2ln`;
    expect(summaryOf(`${leadUpTo(4_096)}${long} tail`)).toBe(`{"password": "${MASK}"} then…`);
  });

  test("a person's reason and answer are masked, then clipped", () => {
    const at = 5;
    const via = { kind: "desktop" } as const;
    const refused = approvalLogEntry({
      at,
      via,
      decision: { approved: false, reason: `${"r".repeat(490)} token=${fake}` },
    })!;
    expect(refused.reason).toHaveLength(APPROVAL_LOG_LIMITS.reason);
    expect(refused.reason).not.toContain("ghp_");
    const question = { toolName: "__ask_user__", summary: "Which key?" };
    expect(
      approvalLogEntry({
        at,
        via,
        subject: question,
        decision: { approved: true, answer: "Bearer abcdefghijklmnop1234" },
      })!.answer,
    ).toBe(`Bearer ${MASK}`);
    // Core's bare-string answer to an asynchronous question.
    expect(approvalLogEntry({ at, via, decision: "password: hunter2hunter2" })!.answer).toBe(
      `password: ${MASK}`,
    );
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
  });

  test("a model question the person declined is skipped, by its tool and not its wording", () => {
    const question = { toolName: "__ask_user__", summary: "Which branch?" };
    for (const decision of [
      { approved: false },
      { approved: false, reason: "later" },
      { approved: "true", answer: "main" },
    ])
      expect(approvalLogEntry({ ...base, subject: question, decision })).toEqual({
        ...base,
        result: "skipped",
        toolName: "__ask_user__",
        summary: "Which branch?",
        ...(decision.reason ? { reason: "later" } : {}),
      });
    // Any other tool's refusal stays a denial, whatever it says.
    expect(
      approvalLogEntry({ ...base, subject: bash, decision: { approved: false, reason: "skip" } }),
    ).toMatchObject({ result: "denied", reason: "skip" });
  });

  test("the host's own wording for the model is delivered but never kept as the person's reason", () => {
    const explained = { approved: false, explanation: "User declined via IM" };
    expect(deliveredDecision(explained)).toEqual({
      approved: false,
      reason: "User declined via IM",
    });
    expect(approvalLogEntry({ ...base, subject: bash, decision: explained })).toEqual({
      ...base,
      result: "denied",
      ...bash,
    });
    // The person's own reason wins and is the one kept.
    const said = { approved: false, reason: "Not on main", explanation: "User declined via IM" };
    expect(deliveredDecision(said)).toEqual({ approved: false, reason: "Not on main" });
    expect(approvalLogEntry({ ...base, subject: bash, decision: said })).toMatchObject({
      reason: "Not on main",
    });
    expect(deliveredDecision({ approved: true, answer: "main" })).toEqual({
      approved: true,
      answer: "main",
    });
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

  test("names the request it answers, whole or not at all", () => {
    const decision = { approved: true };
    expect(approvalLogEntry({ ...base, requestId: "r1", decision })).toMatchObject({
      sessionId: "s1",
      requestId: "r1",
    });
    const longest = "r".repeat(APPROVAL_LOG_LIMITS.requestId);
    expect(approvalLogEntry({ ...base, requestId: longest, decision })!.requestId).toBe(longest);
    for (const requestId of [`${longest}r`, ""])
      expect(approvalLogEntry({ ...base, requestId, decision })).not.toHaveProperty("requestId");
  });

  test("bounds every value it keeps", () => {
    const entry = approvalLogEntry({
      at: 5,
      via: { kind: "phone", device: "d".repeat(300) },
      sessionId: "s".repeat(300),
      requestId: "r".repeat(300),
      cwd: "/".repeat(2000),
      subject: bash,
      decision: { approved: false, reason: "r".repeat(900) },
    })!;
    expect(entry.via).toEqual({ kind: "phone", device: expect.any(String) });
    expect((entry.via as { device: string }).device).toHaveLength(APPROVAL_LOG_LIMITS.device);
    expect(entry.reason).toHaveLength(APPROVAL_LOG_LIMITS.reason);
    // Identifiers and paths are never shortened into something else.
    expect(entry).not.toHaveProperty("sessionId");
    expect(entry).not.toHaveProperty("requestId");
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

  test("recordAfterDelivery builds and records only after the current task", async () => {
    const steps: string[] = [];
    recordAfterDelivery(
      (value: string) => steps.push(`record ${value}`),
      () => {
        steps.push("build");
        return "it";
      },
      () => steps.push("failed"),
    );
    steps.push("delivered");
    await Promise.resolve();
    expect(steps).toEqual(["delivered"]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(steps).toEqual(["delivered", "build", "record it"]);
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

describe("approvalLogSink", () => {
  test("hands each record to the Host as one append, and reports failures as told", async () => {
    const calls: unknown[] = [];
    const failures: unknown[] = [];
    const sink = approvalLogSink(
      async (method, input) => void calls.push([method, input]),
      (error) => failures.push(error),
    );
    const entry = {
      at: 1,
      result: "approved" as const,
      via: { kind: "desktop" as const },
      toolName: "Bash",
      summary: "ls",
    };
    await sink.append(entry);
    sink.failed("offline");
    expect(calls).toEqual([["approvalLog/append", { records: [entry] }]]);
    expect(failures).toEqual(["offline"]);
  });
});
