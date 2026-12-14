import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionsTool, SESSIONS_TOOL_NAME, sessionsToolDef } from "./sessions-tool.js";
import { sessionSelectorId } from "./disclosure/selector.js";
import { delegateWorkTool } from "./delegate-work.js";
import type { PetWorkDelegation } from "./delegation.js";

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pet-sessions-tool-"));
  const dir = join(root, "work-1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "state.json"),
    JSON.stringify({ summary: "fix payment bug", cwd: "/repo/a" }),
  );
  writeFileSync(
    join(dir, "transcript.jsonl"),
    [
      JSON.stringify({
        id: "e0",
        type: "message",
        timestamp: 1,
        turnNumber: 0,
        data: { role: "user", content: "fix payment bug" },
      }),
      JSON.stringify({
        id: "e1",
        type: "tool_use",
        timestamp: 2,
        turnNumber: 0,
        data: {
          toolName: "TodoWrite",
          args: {
            todos: [{ content: "patch checkout", status: "pending", activeForm: "patching" }],
          },
        },
      }),
      JSON.stringify({
        id: "e2",
        type: "message",
        timestamp: 3,
        turnNumber: 0,
        data: { role: "assistant", content: "Patched the payment flow in checkout.ts." },
      }),
    ].join("\n"),
  );
  return root;
}

const ctxFor = (root: string) => ({ runScopedServices: { petSessionsRootDir: root } }) as never;

describe("sessionsToolDef", () => {
  test("exposes list/describe/search enum and name Sessions", () => {
    expect(sessionsToolDef.name).toBe("Sessions");
    expect(SESSIONS_TOOL_NAME).toBe("Sessions");
    const schema = sessionsToolDef.inputSchema as {
      properties: { action: { enum: string[] } };
    };
    expect(schema.properties.action.enum).toEqual(["list", "describe", "search"]);
  });
});

describe("sessionsTool", () => {
  test("describe keeps a new Session's user request before an assistant result exists", async () => {
    const root = makeRoot();
    writeFileSync(
      join(root, "work-1", "transcript.jsonl"),
      JSON.stringify({
        type: "message",
        data: { role: "user", content: "New source verification request" },
      }) + "\n",
    );
    const result = JSON.parse(
      await sessionsTool({ action: "describe", session_id: "work-1" }, ctxFor(root)),
    );
    expect(result.latestRequest.text).toBe("New source verification request");
    expect(result.latestResult).toBeNull();
  });

  test("list returns L1 rows with selector and untrusted note", async () => {
    const root = makeRoot();
    const result = await sessionsTool({ action: "list" }, ctxFor(root));
    const parsed = JSON.parse(result) as {
      untrusted: string;
      sessions: Array<{ sessionId: string; selector: string }>;
    };
    expect(parsed.untrusted).toContain("data");
    expect(parsed.sessions.length).toBe(1);
    expect(parsed.sessions[0]!.sessionId).toBe("work-1");
    expect(parsed.sessions[0]!.selector).toBe(sessionSelectorId("work-1"));
  });

  test("describe accepts the selector that list returned", async () => {
    const root = makeRoot();
    const listed = JSON.parse(await sessionsTool({ action: "list" }, ctxFor(root))) as {
      sessions: Array<{ selector: string }>;
    };
    const selector = listed.sessions[0]!.selector;
    const result = await sessionsTool({ action: "describe", session_id: selector }, ctxFor(root));
    const parsed = JSON.parse(result) as {
      sessionId: string;
      selector: string;
      latestResult: { text: string };
    };
    expect(parsed.sessionId).toBe("work-1");
    expect(parsed.selector).toBe(selector);
    expect(parsed.latestResult.text).toContain("Patched the payment flow");
  });

  test("describe rejects a selector that matches no ordinary Work Session", async () => {
    const root = makeRoot();
    const result = await sessionsTool(
      { action: "describe", session_id: sessionSelectorId("not-a-session") },
      ctxFor(root),
    );
    expect(result).toContain("is not an available ordinary Work Session");
  });

  test("describe returns latestResult, open work steps, and selector", async () => {
    const root = makeRoot();
    const result = await sessionsTool({ action: "describe", session_id: "work-1" }, ctxFor(root));
    const parsed = JSON.parse(result) as {
      selector: string;
      latestResult: { text: string };
      openSteps: Array<{ subject: string }>;
    };
    expect(parsed.latestResult.text).toContain("Patched the payment flow");
    expect(parsed.openSteps[0]!.subject).toBe("patch checkout");
    expect(parsed.selector).toBe(sessionSelectorId("work-1"));
  });

  test("a closure turn can read work without being told to use an unavailable continuation id", async () => {
    const root = makeRoot();
    const ctx = {
      runScopedServices: {
        petSessionsRootDir: root,
        petWorkspaces: [{ id: "workspace-a", name: "Alpha" }],
        petReusableSessions: [],
        requestPetWorkDelegation: () => ({ ok: true }),
      },
    } as never;
    const described = JSON.parse(
      await sessionsTool({ action: "describe", session_id: "work-1" }, ctx),
    );
    expect(described.latestResult.text).toContain("Patched the payment flow");
    expect(described.canContinue).toBe(false);
    expect(described.continuation).toBeNull();
    expect(described.next).toContain("not eligible for DelegateWork in this turn");
    expect(described.next).not.toContain("call DelegateWork with session_id=");
    const listed = JSON.parse(await sessionsTool({ action: "list" }, ctx));
    const searched = JSON.parse(await sessionsTool({ action: "search", query: "checkout" }, ctx));
    expect(listed.sessions[0].canContinue).toBe(false);
    expect(searched.matches[0].canContinue).toBe(false);
  });

  test("advertised continuation fields are accepted by DelegateWork for the same existing Session", async () => {
    const root = makeRoot();
    const recorded: PetWorkDelegation[] = [];
    const ctx = {
      runScopedServices: {
        petSessionsRootDir: root,
        petWorkspaces: [{ id: "workspace-a", name: "Alpha" }],
        petReusableSessions: [
          {
            id: sessionSelectorId("work-1"),
            workspaceId: "workspace-a",
            name: "Payment checkout regression",
          },
        ],
        requestPetWorkDelegation: (request: PetWorkDelegation) => {
          recorded.push(request);
          return { ok: true };
        },
      },
    } as never;
    const described = JSON.parse(
      await sessionsTool({ action: "describe", session_id: "work-1" }, ctx),
    );
    expect(described.canContinue).toBe(true);
    expect(described.continuation).toEqual({
      session_id: sessionSelectorId("work-1"),
      workspace_id: "workspace-a",
      prior_thread: "Payment checkout regression",
    });
    const result = JSON.parse(
      await delegateWorkTool(
        {
          session_id: described.continuation.session_id,
          workspace_id: described.continuation.workspace_id,
          objective: "Verify the payment patch against the remaining checkout regression",
          session_continuation: {
            prior_thread: described.continuation.prior_thread,
            reason: "Continue the existing checkout patch using its failing payment test.",
          },
        },
        ctx,
      ),
    );
    expect(result.session.mode).toBe("reuse");
    expect(recorded[0]?.reusableSessionId).toBe(sessionSelectorId("work-1"));
    const listed = JSON.parse(await sessionsTool({ action: "list" }, ctx));
    expect(listed.sessions[0].canContinue).toBe(true);
  });

  test("search finds sessionId by query", async () => {
    const root = makeRoot();
    const result = await sessionsTool({ action: "search", query: "checkout" }, ctxFor(root));
    const parsed = JSON.parse(result) as { matches: Array<{ sessionId: string }> };
    expect(parsed.matches.some((match) => match.sessionId === "work-1")).toBe(true);
  });

  test("describe without session_id errors", async () => {
    const root = makeRoot();
    const result = await sessionsTool({ action: "describe" }, ctxFor(root));
    expect(result.startsWith("Error:")).toBe(true);
  });

  test("unknown extra arg on list errors", async () => {
    const root = makeRoot();
    const result = await sessionsTool({ action: "list", query: "nope" }, ctxFor(root));
    expect(result.startsWith("Error:")).toBe(true);
  });

  test("describe on nonexistent id errors", async () => {
    const root = makeRoot();
    const result = await sessionsTool(
      { action: "describe", session_id: "does-not-exist" },
      ctxFor(root),
    );
    expect(result.startsWith("Error:")).toBe(true);
  });

  test("describe rejects a path-traversal session_id", async () => {
    const root = makeRoot();
    const result = await sessionsTool(
      { action: "describe", session_id: "../work-1" },
      ctxFor(root),
    );
    expect(result.startsWith("Error:")).toBe(true);
  });

  test("describe cannot bypass list policy to read Mimi's own session", async () => {
    const root = makeRoot();
    const petDir = join(root, "pet-private");
    mkdirSync(petDir, { recursive: true });
    writeFileSync(join(petDir, "state.json"), JSON.stringify({ kind: "pet", cwd: "/repo/a" }));
    writeFileSync(
      join(petDir, "transcript.jsonl"),
      JSON.stringify({
        type: "message",
        data: { role: "assistant", content: "private manager history" },
      }),
    );

    const result = await sessionsTool(
      { action: "describe", session_id: "pet-private" },
      ctxFor(root),
    );
    expect(result).toContain("not an available ordinary Work Session");
    expect(result).not.toContain("private manager history");
  });

  test("errors when no host-provided sessions root is injected", async () => {
    const result = await sessionsTool({ action: "list" }, { runScopedServices: {} } as never);
    expect(result).toBe(
      "Error: Sessions is available only in a Mimi turn with a host-provided sessions root.",
    );
  });
});

test("native list and search return a reusable source-qualified reference and keep the selector", async () => {
  const root = makeRoot();
  const ctx = ctxFor(root);
  const listed = JSON.parse(await sessionsTool({ action: "list" }, ctx)).sessions;
  const found = JSON.parse(
    await sessionsTool({ action: "search", query: "checkout" }, ctx),
  ).matches;
  for (const row of [...listed, ...found]) {
    expect(row).toMatchObject({
      id: "cs:work-1",
      sessionId: "work-1",
      source: "codeshell",
      selector: sessionSelectorId("work-1"),
    });
    const payload = JSON.parse(await sessionsTool({ action: "describe", session_id: row.id }, ctx));
    expect(payload).toMatchObject({
      id: row.id,
      initialRequest: { text: "fix payment bug" },
      latestRequest: { text: "fix payment bug" },
      latestResult: { text: "Patched the payment flow in checkout.ts." },
    });
  }
});

test("qualified references for legacy maximum-length CodeShell IDs fit the reviewed schema", async () => {
  const root = makeRoot();
  const longId = "x".repeat(128);
  renameSync(join(root, "work-1"), join(root, longId));
  const ctx = ctxFor(root);
  const { sessions } = JSON.parse(await sessionsTool({ action: "list" }, ctx));
  expect(sessions[0].sessionId).toBe(longId);
  expect(sessions[0].id.length).toBeLessThanOrEqual(128);
  const described = JSON.parse(
    await sessionsTool({ action: "describe", session_id: sessions[0].id }, ctx),
  );
  expect(described).toMatchObject({ sessionId: longId, id: sessions[0].id, source: "codeshell" });
});

test("Sessions keeps only unfinished steps and applies the limit after filtering", async () => {
  const root = makeRoot();
  const transcript = join(root, "work-1", "transcript.jsonl");
  const original = (await Bun.file(transcript).text()).split("\n").map((line) => JSON.parse(line));
  const step = (content: string, status: "pending" | "in_progress" | "completed") => ({
    content,
    status,
    activeForm: `正在${content}`,
  });
  const completed = Array.from({ length: 30 }, (_, index) =>
    step(`已完成${index} ${"🧪".repeat(130)}`, "completed"),
  );
  const cases = [
    {
      steps: [...completed, step("唯一未完成", "pending")],
      ids: ["31"],
      statuses: ["pending"],
      truncated: false,
    },
    {
      steps: [step("第一项", "in_progress"), completed[0]!, step("第三项", "pending")],
      ids: ["1", "3"],
      statuses: ["in_progress", "pending"],
      truncated: false,
    },
    { steps: completed, ids: [], statuses: [], truncated: false },
    { steps: undefined, ids: [], statuses: [], truncated: false },
    {
      steps: Array.from({ length: 31 }, () => step("待检查", "pending")),
      ids: Array.from({ length: 30 }, (_, i) => String(i + 1)),
      statuses: Array(30).fill("pending"),
      truncated: true,
    },
    {
      steps: [step(`中文${"🧪".repeat(129)}`, "pending")],
      ids: ["1"],
      statuses: ["pending"],
      truncated: true,
    },
  ];
  const { createCodeShellSessionDirectory } = await import("./index.disclosure.js");
  const loaded = {
    runScopedServices: {
      petSessionsDirectory: createCodeShellSessionDirectory(root, {
        visible: async () => new Set(["work-1"]),
      }),
    },
  } as never;

  for (const sample of cases) {
    const events = sample.steps
      ? [
          original[0],
          { ...original[1], data: { toolName: "TodoWrite", args: { todos: sample.steps } } },
          original[2],
        ]
      : [original[0], original[2]];
    writeFileSync(transcript, events.map((event) => JSON.stringify(event)).join("\n"));
    for (const ctx of [ctxFor(root), loaded]) {
      const reply = JSON.parse(
        await sessionsTool({ action: "describe", session_id: "cs:work-1" }, ctx),
      );
      expect(reply.openStepsObserved).toBe(sample.steps !== undefined);
      expect(reply.openSteps.map(({ id }: { id: string }) => id)).toEqual(sample.ids);
      expect(reply.openSteps.map(({ status }: { status: string }) => status)).toEqual(
        sample.statuses,
      );
      expect(reply.truncated).toBe(sample.truncated);
      for (const { subject, activeForm } of reply.openSteps) {
        expect(subject.length).toBeLessThanOrEqual(256);
        expect(activeForm.length).toBeLessThanOrEqual(256);
        expect(activeForm.startsWith("正在")).toBe(true);
        expect(subject).not.toMatch(/[\uD800-\uDFFF]/u);
        expect(activeForm).not.toMatch(/[\uD800-\uDFFF]/u);
      }
    }
  }
});
