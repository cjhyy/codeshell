import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeTitleText,
  codexTitleText,
  externalSessionPage,
  parseClaudeAgents,
  parseMimiRecentSessionsParams,
  readMimiRecentSessions,
  type MimiRecentScopes,
} from "./mimi-recent-sessions";
import {
  buildMimiRecentSummaryInput,
  createMimiRecentSummary,
  parseMimiRecentSummaryParams,
} from "./mimi-recent-summary";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const everywhere = { includeUnregistered: true, projectRoots: [] };

function lines(...records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

function write(file: string, content: string, mtime: number): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  utimesSync(file, mtime / 1000, mtime / 1000);
}

function claudeSession(home: string, id: string, entrypoint: string, mtime: number): void {
  write(
    join(home, "projects", "-work-app", `${id}.jsonl`),
    lines(
      {
        type: "user",
        cwd: "/work/app",
        sessionId: id,
        entrypoint,
        message: { role: "user", content: `Fix the login bug (${id})` },
      },
      {
        type: "assistant",
        cwd: "/work/app",
        sessionId: id,
        entrypoint,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Patched; run the tests?" }],
        },
      },
      {
        type: "assistant",
        cwd: "/work/app",
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "sub-agent chatter" }] },
      },
    ),
    mtime,
  );
}

function codexSession(
  home: string,
  id: string,
  originator: string,
  mtime: number,
  finished: boolean | "aborted",
): void {
  write(
    join(home, "sessions", "2026", "12", "02", `rollout-2026-12-02T10-00-00-${id}.jsonl`),
    lines(
      { type: "session_meta", payload: { id, cwd: "/work/app", originator, source: "vscode" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `Refresh the model list (${id})` }],
        },
      },
      { type: "event_msg", payload: { type: "task_started" } },
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Updated the catalog." }],
        },
      },
      ...(finished === "aborted"
        ? [{ type: "event_msg", payload: { type: "turn_aborted", reason: "interrupted" } }]
        : finished
          ? [{ type: "event_msg", payload: { type: "task_complete" } }]
          : []),
    ),
    mtime,
  );
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mimi-recent-"));
  const claudeHome = join(root, "claude");
  const codexHome = join(root, "codex");
  return {
    root,
    claudeHome,
    codexHome,
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe("readMimiRecentSessions", () => {
  test("lists interactive sessions with live state and drops CodeShell's own runs", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "11111111-1111-4111-8111-111111111111", "cli", NOW - 60_000);
      claudeSession(f.claudeHome, "22222222-2222-4222-8222-222222222222", "sdk-cli", NOW - 30_000);
      codexSession(
        f.codexHome,
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "Codex Desktop",
        NOW - 120_000,
        false,
      );
      codexSession(
        f.codexHome,
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        "codeshell",
        NOW - 10_000,
        true,
      );
      codexSession(
        f.codexHome,
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "codex_exec",
        NOW - 10_000,
        true,
      );
      write(
        join(f.codexHome, "session_index.jsonl"),
        lines(
          { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", thread_name: "Old name", updated_at: "x" },
          {
            id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            thread_name: "Model catalog",
            updated_at: "y",
          },
        ),
        NOW,
      );
      let agentCalls = 0;
      const snapshot = await readMimiRecentSessions({
        sinceDays: 1,
        scopes: { claude: everywhere, codex: everywhere },
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => {
          agentCalls += 1;
          return JSON.stringify([
            {
              kind: "interactive",
              pid: 1,
              sessionId: "11111111-1111-4111-8111-111111111111",
              status: "waiting",
              waitingFor: "permission prompt",
            },
          ]);
        },
      });
      expect(agentCalls).toBe(1);
      expect(snapshot.sources).toEqual({ claude: { enabled: true }, codex: { enabled: true } });
      expect(snapshot.sessions).toEqual([
        {
          source: "claude",
          sessionId: "11111111-1111-4111-8111-111111111111",
          cwd: "/work/app",
          title: "Fix the login bug (11111111-1111-4111-8111-111111111111)",
          lastActiveAt: NOW - 60_000,
          status: "waiting",
          waitingFor: "permission prompt",
          latest: { role: "assistant", text: "Patched; run the tests?" },
        },
        {
          source: "codex",
          sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          cwd: "/work/app",
          title: "Model catalog",
          lastActiveAt: NOW - 120_000,
          status: "running",
          latest: { role: "assistant", text: "Updated the catalog." },
        },
      ]);
    } finally {
      f.done();
    }
  });

  test("a disabled source is never read, and old or quiet sessions report no live state", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "33333333-3333-4333-8333-333333333333", "cli", NOW - 60_000);
      codexSession(
        f.codexHome,
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "Codex Desktop",
        NOW - 3 * 60 * 60_000,
        false,
      );
      codexSession(
        f.codexHome,
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        "Codex Desktop",
        NOW - 3 * 86_400_000,
        true,
      );
      const scopes: MimiRecentScopes = { claude: null, codex: everywhere };
      const snapshot = await readMimiRecentSessions({
        sinceDays: 1,
        scopes,
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => {
          throw new Error("a disabled source must not run its CLI");
        },
      });
      expect(snapshot.sources.claude).toEqual({ enabled: false });
      // The open turn has been quiet for hours: no "running" claim.
      expect(snapshot.sessions.map((row) => [row.sessionId, row.status])).toEqual([
        ["dddddddd-dddd-4ddd-8ddd-dddddddddddd", undefined],
      ]);
      const week = await readMimiRecentSessions({
        sinceDays: 7,
        scopes,
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
      });
      expect(week.sessions.map((row) => row.sessionId)).toEqual([
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      ]);
    } finally {
      f.done();
    }
  });

  test("CodeShell's own runs never crowd out the user's sessions", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "55555555-5555-4555-8555-555555555555", "cli", NOW - 50 * 60_000);
      for (let i = 0; i < 35; i += 1)
        claudeSession(
          f.claudeHome,
          `66666666-6666-4666-8666-${String(i).padStart(12, "0")}`,
          "sdk-cli",
          NOW - i * 60_000,
        );
      for (let i = 0; i < 35; i += 1)
        codexSession(
          f.codexHome,
          `77777777-7777-4777-8777-${String(i).padStart(12, "0")}`,
          "codex_exec",
          NOW - i * 60_000,
          true,
        );
      codexSession(
        f.codexHome,
        "88888888-8888-4888-8888-888888888888",
        "Codex Desktop",
        NOW - 50 * 60_000,
        true,
      );
      const snapshot = await readMimiRecentSessions({
        sinceDays: 1,
        scopes: { claude: everywhere, codex: everywhere },
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => "[]",
      });
      expect(snapshot.sessions.map((row) => row.sessionId)).toEqual([
        "55555555-5555-4555-8555-555555555555",
        "88888888-8888-4888-8888-888888888888",
      ]);
    } finally {
      f.done();
    }
  });

  test("an interrupted Codex turn is not reported as running", async () => {
    const f = fixture();
    try {
      codexSession(
        f.codexHome,
        "99999999-9999-4999-8999-999999999999",
        "Codex Desktop",
        NOW - 60_000,
        "aborted",
      );
      const snapshot = await readMimiRecentSessions({
        sinceDays: 1,
        scopes: { claude: null, codex: everywhere },
        now: NOW,
        codexHome: f.codexHome,
      });
      expect(snapshot.sessions.map((row) => [row.sessionId, row.status])).toEqual([
        ["99999999-9999-4999-8999-999999999999", undefined],
      ]);
    } finally {
      f.done();
    }
  });

  test("the shortest range is a rolling 24 hours, so late-night work stays visible", async () => {
    const f = fixture();
    try {
      const earlyMorning = new Date(2026, 11, 2, 1, 0).getTime();
      const lateNight = new Date(2026, 11, 1, 23, 30).getTime();
      const dayBefore = new Date(2026, 11, 0, 23, 30).getTime();
      codexSession(
        f.codexHome,
        "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa",
        "Codex Desktop",
        lateNight,
        true,
      );
      codexSession(
        f.codexHome,
        "bbbbbbbb-1111-4bbb-8bbb-bbbbbbbbbbbb",
        "Codex Desktop",
        dayBefore,
        true,
      );
      const read = (sinceDays: 1 | 3) =>
        readMimiRecentSessions({
          sinceDays,
          scopes: { claude: null, codex: everywhere },
          now: earlyMorning,
          codexHome: f.codexHome,
        });
      expect((await read(1)).sessions.map((row) => row.sessionId)).toEqual([
        "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa",
      ]);
      expect((await read(3)).sessions.map((row) => row.sessionId)).toEqual([
        "aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa",
        "bbbbbbbb-1111-4bbb-8bbb-bbbbbbbbbbbb",
      ]);
    } finally {
      f.done();
    }
  });

  test("a failing CLI status read keeps the listing", async () => {
    const f = fixture();
    try {
      claudeSession(f.claudeHome, "44444444-4444-4444-8444-444444444444", "cli", NOW - 60_000);
      const snapshot = await readMimiRecentSessions({
        sinceDays: 1,
        scopes: { claude: everywhere, codex: null },
        now: NOW,
        claudeHome: f.claudeHome,
        codexHome: f.codexHome,
        claudeAgents: async () => {
          throw new Error("claude not installed");
        },
      });
      expect(snapshot.sessions).toHaveLength(1);
      expect(snapshot.sessions[0]!.status).toBeUndefined();
      expect(snapshot.sources.claude).toEqual({ enabled: true });
    } finally {
      f.done();
    }
  });
});

describe("recent session inputs", () => {
  test("Codex goal threads are titled by their goal; injected context never shows", () => {
    const goal =
      '<codex_internal_context source="user_goal">\nUser set the goal: "Ship the relay"\nUser set goal status: "active".\n</codex_internal_context>';
    expect(codexTitleText(goal)).toBe("Ship the relay");
    expect(
      codexTitleText('<codex_internal_context source="other">x</codex_internal_context> Fix it'),
    ).toBe("Fix it");
    expect(codexTitleText("Plain prompt")).toBe("Plain prompt");
    // Discovery cuts titles at 200 characters, which can drop the closing tag or quote.
    expect(codexTitleText('<codex_internal_context source="other">long context cut')).toBe("");
    expect(
      codexTitleText(
        '<codex_internal_context source="user_goal">\nUser set the goal: "Ship the re',
      ),
    ).toBe("Ship the re");
    expect(claudeTitleText('<pasted_content id="1">notes</pasted_content> review')).toBe(
      "notes review",
    );
  });

  test("claude agents states map only from known structured values", () => {
    const states = parseClaudeAgents(
      JSON.stringify([
        { kind: "interactive", sessionId: "a", status: "busy" },
        { kind: "interactive", sessionId: "b", status: "idle" },
        { kind: "background", sessionId: "c", state: "blocked" },
        { kind: "background", sessionId: "d", state: "done" },
        { kind: "interactive", sessionId: "e", status: "something-new" },
        { kind: "interactive", status: "busy" },
      ]),
    );
    expect([...states]).toEqual([
      ["a", { status: "running" }],
      ["b", { status: "idle" }],
      ["c", { status: "waiting" }],
    ]);
    expect(parseClaudeAgents("not json").size).toBe(0);
  });

  test("range requests accept only the offered windows", () => {
    expect(parseMimiRecentSessionsParams({ sinceDays: 3 })).toEqual({ sinceDays: 3 });
    for (const bad of [undefined, {}, { sinceDays: 2 }, { sinceDays: 1, extra: true }, []])
      expect(() => parseMimiRecentSessionsParams(bad)).toThrow();
  });
});

describe("recent summary", () => {
  const row = { source: "claude" as const, title: "Fix login", project: "app", lastActiveAt: NOW };

  test("validates and bounds the rows the workbench sends", () => {
    expect(parseMimiRecentSummaryParams({ generate: false })).toEqual({ generate: false });
    const parsed = parseMimiRecentSummaryParams({
      generate: true,
      rows: [{ ...row, latest: "x".repeat(2_000), ignored: "dropped" }],
    });
    expect(parsed.generate && parsed.rows[0]!.latest!.length).toBe(400);
    expect(parsed.generate && "ignored" in parsed.rows[0]!).toBe(false);
    const mixed = parseMimiRecentSummaryParams({
      generate: true,
      rows: [row, { ...row, title: "", project: "app" }, { ...row, source: "other" }],
    });
    expect(mixed.generate && mixed.rows.map((value) => value.title)).toEqual(["Fix login", "app"]);
    for (const bad of [
      { generate: true, rows: [] },
      { generate: true, rows: Array.from({ length: 41 }, () => row) },
      { generate: true, rows: [{ ...row, source: "other" }] },
      { generate: true, rows: [{ source: "claude", title: " ", lastActiveAt: NOW }] },
      { generate: "yes" },
    ])
      expect(() => parseMimiRecentSummaryParams(bad)).toThrow();
  });

  test("formats one line per session for the model", () => {
    expect(
      buildMimiRecentSummaryInput([{ ...row, status: "等你批准", latest: "要跑测试吗？" }]),
    ).toContain("- [Claude Code] Fix login｜项目：app｜状态：等你批准｜最后活跃：");
  });

  test("calls the model only when asked, once per click, and keeps the last result", async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const summary = createMimiRecentSummary({
      cwd: () => "/tmp",
      now: () => NOW,
      complete: async (systemPrompt, content) => {
        calls += 1;
        expect(systemPrompt).toContain("不要补充或猜测");
        expect(content).toContain("Fix login");
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return "  app：登录修复在等你批准  ";
      },
    });
    expect(await summary.read({ generate: false })).toBeNull();
    const first = summary.read({ generate: true, rows: [row] });
    const second = summary.read({ generate: true, rows: [row] });
    await Promise.resolve();
    release?.();
    const [a, b] = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(a).toEqual({ text: "app：登录修复在等你批准", generatedAt: NOW, rowCount: 1 });
    expect(b).toBe(a);
    expect(await summary.read({ generate: false })).toEqual(a);
  });

  test("an empty model reply is an error and keeps the previous result", async () => {
    let reply = "first";
    const summary = createMimiRecentSummary({
      cwd: () => "/tmp",
      now: () => NOW,
      complete: async () => reply,
    });
    await summary.read({ generate: true, rows: [row] });
    reply = "   ";
    await expect(summary.read({ generate: true, rows: [row] })).rejects.toThrow();
    expect((await summary.read({ generate: false }))?.text).toBe("first");
  });
});

test("the mobile drawer pages older CLI sessions across identical activity times", () => {
  const f = fixture();
  const scopes = { codex: everywhere, claude: null };
  try {
    for (let i = 0; i < 43; i++) {
      const id = "aaaaaaaa-aaaa-4aaa-8aaa-" + String(i).padStart(12, "0");
      codexSession(f.codexHome, id, i === 0 ? "codeshell" : "Codex Desktop", NOW, false);
    }
    const first = externalSessionPage({ source: "codex" }, scopes, f);
    expect(first.sessions).toHaveLength(40);
    const last = externalSessionPage(first.next!, scopes, f);
    expect(last.sessions).toHaveLength(2);
    expect(last.next).toBeNull();
    expect(new Set([...first.sessions, ...last.sessions].map((s) => s.sessionId)).size).toBe(42);
    expect(externalSessionPage({ source: "claude" }, scopes, f)).toEqual({
      enabled: false,
      sessions: [],
      next: null,
    });
  } finally {
    f.done();
  }
});
