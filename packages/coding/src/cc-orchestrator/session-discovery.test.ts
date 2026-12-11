import { describe, it, expect } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { readRecentHistory } from "./session-history.js";
import {
  encodeCwd,
  discoverSessions,
  countSessions,
  claudeProjectDirEnabled,
  selectRecentStats,
  discoverRecentClaudeSessions,
  DISCOVERED_TITLE_MAX,
  externalSessionCwdEnabled,
  externalSessionProjectRootFor,
  lastMessageAt,
} from "./session-discovery.js";

function writeClaudeSession(
  claudeHome: string,
  cwd: string,
  sessionId: string,
  lines: unknown[],
): string {
  const dir = join(claudeHome, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

describe("encodeCwd", () => {
  it("replaces each non-alphanumeric char with a dash (incl. leading slash)", () => {
    expect(encodeCwd("/Users/admin/proj")).toBe("-Users-admin-proj");
  });
  it("turns CJK chars into one dash each", () => {
    expect(encodeCwd("/Users/admin/Documents/个人学习/代码学习/codeshell")).toBe(
      "-Users-admin-Documents-----------codeshell",
    );
  });
});

describe("external session project scope", () => {
  const scope = {
    includeUnregistered: false,
    projectRoots: [
      { cwd: "/work/repo/", enabled: false },
      { cwd: "/work/repo/packages/app/", enabled: true },
    ],
  };

  it("normalizes trailing slashes and uses the longest ancestor", () => {
    expect(
      externalSessionProjectRootFor("/work/repo/packages/app/src", scope.projectRoots),
    ).toEqual({ cwd: "/work/repo/packages/app", enabled: true });
    expect(externalSessionCwdEnabled("/work/repo/packages/app/src", scope)).toBe(true);
    expect(externalSessionCwdEnabled("/work/repo/packages/other", scope)).toBe(false);
  });

  it("rejects a disabled Claude root before its project directory is probed", () => {
    expect(claudeProjectDirEnabled(encodeCwd("/work/repo/other"), scope)).toBe(false);
    expect(claudeProjectDirEnabled(encodeCwd("/work/repo/packages/app/src"), scope)).toBe(true);
  });

  it("treats lossy sibling/collision names as identity probes, not visibility decisions", () => {
    expect(
      claudeProjectDirEnabled(encodeCwd("/work/repo-other"), {
        includeUnregistered: true,
        projectRoots: [{ cwd: "/work/repo", enabled: false }],
      }),
    ).toBe(true);
    expect(encodeCwd("/foo-bar")).toBe(encodeCwd("/foo/bar"));
    expect(
      claudeProjectDirEnabled(encodeCwd("/foo-bar"), {
        includeUnregistered: false,
        projectRoots: [
          { cwd: "/foo-bar", enabled: false },
          { cwd: "/foo/bar", enabled: true },
        ],
      }),
    ).toBe(true);
  });
});

describe("discoverSessions", () => {
  it("lists sessions for a cwd from <claudeHome>/projects/<encoded>/*.jsonl", () => {
    const claudeHome = mkdtempSync(join(tmpdir(), "claude-home-"));
    const cwd = "/tmp/myproj";
    const dir = join(claudeHome, "projects", encodeCwd(cwd));
    mkdirSync(dir, { recursive: true });
    const sid = "aaaa1111-2222-3333-4444-555566667777";
    const lines = [
      JSON.stringify({ type: "mode", sessionId: sid }),
      JSON.stringify({
        type: "user",
        sessionId: sid,
        message: { role: "user", content: "<local-command-caveat>noise" },
      }),
      JSON.stringify({
        type: "user",
        sessionId: sid,
        message: { role: "user", content: "Fix the login bug" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: sid,
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
      }),
    ];
    writeFileSync(join(dir, `${sid}.jsonl`), lines.join("\n") + "\n");
    const got = discoverSessions(cwd, claudeHome);
    expect(got).toHaveLength(1);
    expect(got[0].sessionId).toBe(sid);
    expect(got[0].firstMessage).toBe("Fix the login bug");
    expect(got[0].messageCount).toBe(2);
  });

  it("excludes sessions whose recorded cwd only collides with the lossy project dir", () => {
    const claudeHome = mkdtempSync(join(tmpdir(), "claude-home-"));
    const a = "/workspace/foo-bar";
    const b = "/workspace/foo/bar";
    expect(encodeCwd(a)).toBe(encodeCwd(b));
    writeClaudeSession(claudeHome, a, "session-a", [
      { type: "user", cwd: a, message: { role: "user", content: "project A question" } },
    ]);
    writeClaudeSession(claudeHome, b, "session-b", [
      { type: "user", cwd: b, message: { role: "user", content: "project B question" } },
    ]);
    // Legacy transcripts without a recorded cwd cannot be disproven and stay.
    writeClaudeSession(claudeHome, a, "session-legacy", [
      { type: "user", message: { role: "user", content: "legacy question" } },
    ]);

    const got = discoverSessions(a, claudeHome);
    expect(got.map((s) => s.sessionId).sort()).toEqual(["session-a", "session-legacy"]);
    expect(got.every((s) => s.cwd === a)).toBe(true);
    expect(countSessions(a, claudeHome)).toBe(2);
    expect(
      discoverSessions(b, claudeHome)
        .map((s) => s.sessionId)
        .sort(),
    ).toEqual(["session-b", "session-legacy"]);
  });

  it("counts visible Claude history instead of injected user and tool-result records", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-counts-"));
    const cwd = "/tmp/counts";
    writeClaudeSession(home, cwd, "counts", [
      { type: "mode", cwd },
      { type: "user", message: { content: "<local-command-caveat>injected instructions" } },
      { type: "user", message: { content: "<command-name>/help</command-name>" } },
      { type: "user", message: { content: "Inspect the project" } },
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "pwd" } }],
        },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "call-1", content: cwd }] },
      },
      { type: "assistant", message: { content: [{ type: "text", text: "The project is ready" }] } },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "hidden" }] } },
      { type: "result", subtype: "success" },
    ]);

    const session = discoverSessions(cwd, home)[0];
    expect(session.firstMessage).toBe("Inspect the project");
    // One user bubble, one visible assistant tool card, one assistant reply.
    expect(session.messageCount).toBe(3);
    expect(readRecentHistory(cwd, "counts", 100, home).totalCount).toBe(3);
  });

  it("does not publish a partial count while a Claude record is still being written", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-counts-"));
    const cwd = "/tmp/counts";
    const file = writeClaudeSession(home, cwd, "partial", [
      { type: "user", cwd, message: { content: "Keep the title" } },
    ]);
    appendFileSync(file, '{"type":"assistant","message":');
    const session = discoverSessions(cwd, home)[0];
    expect(session.firstMessage).toBe("Keep the title");
    expect(session.messageCount).toBeUndefined();
  });

  it("returns [] when the project dir is absent", () => {
    const claudeHome = mkdtempSync(join(tmpdir(), "claude-home-"));
    expect(discoverSessions("/tmp/nope", claudeHome)).toEqual([]);
  });
});

describe("selectRecentStats (shared window+limit)", () => {
  const stats = [{ mtimeMs: 100 }, { mtimeMs: 500 }, { mtimeMs: 300 }, { mtimeMs: 50 }];
  it("sorts newest first", () => {
    expect(selectRecentStats(stats).map((s) => s.mtimeMs)).toEqual([500, 300, 100, 50]);
  });
  it("caps to limit after sorting", () => {
    expect(selectRecentStats(stats, { limit: 2 }).map((s) => s.mtimeMs)).toEqual([500, 300]);
  });
  it("filters by recency window relative to now", () => {
    // now=600, window=400 → cutoff 200 → keep 500,300 (not 100,50)
    expect(selectRecentStats(stats, { sinceMs: 400, now: 600 }).map((s) => s.mtimeMs)).toEqual([
      500, 300,
    ]);
  });
  it("applies window AND limit (the default intersection)", () => {
    expect(
      selectRecentStats(stats, { sinceMs: 600, now: 600, limit: 1 }).map((s) => s.mtimeMs),
    ).toEqual([500]);
  });
});

describe("discoverSessions bounding", () => {
  function seed(n: number): { cwd: string; home: string } {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const cwd = "/tmp/bounded";
    const dir = join(home, "projects", encodeCwd(cwd));
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < n; i++) {
      const sid = `s${String(i).padStart(4, "0")}-0000-0000-0000-000000000000`;
      const f = join(dir, `${sid}.jsonl`);
      writeFileSync(
        f,
        JSON.stringify({ type: "user", message: { role: "user", content: `msg ${i}` } }) + "\n",
      );
      // mtime spread: older index = older time.
      const t = new Date((i + 1) * 1000);
      utimesSync(f, t, t);
    }
    return { cwd, home };
  }

  it("caps the returned list to `limit`, newest first", () => {
    const { cwd, home } = seed(30);
    const got = discoverSessions(cwd, home, { limit: 20 });
    expect(got).toHaveLength(20);
    // newest (highest index) first
    expect(got[0].sessionId.startsWith("s0029")).toBe(true);
  });

  it("countSessions reports the full total regardless of limit", () => {
    const { cwd, home } = seed(30);
    expect(countSessions(cwd, home)).toBe(30);
    expect(discoverSessions(cwd, home, { limit: 5 })).toHaveLength(5);
  });

  it("no opts = unbounded (back-compat)", () => {
    const { cwd, home } = seed(25);
    expect(discoverSessions(cwd, home)).toHaveLength(25);
  });
});

describe("discoverRecentClaudeSessions", () => {
  it("walks all project dirs, reads real cwd from the first line, newest first", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    writeClaudeSession(home, "/Users/me/proj-a", "sess-a", [
      { type: "user", cwd: "/Users/me/proj-a", message: { role: "user", content: "fix bug" } },
    ]);
    const fileB = writeClaudeSession(home, "/Users/me/proj-b", "sess-b", [
      { type: "user", cwd: "/Users/me/proj-b", message: { role: "user", content: "write docs" } },
    ]);
    const now = Date.now();
    utimesSync(fileB, new Date(now), new Date(now));

    const sessions = discoverRecentClaudeSessions({}, home);
    const b = sessions.find((s) => s.sessionId === "sess-b");
    expect(b?.cwd).toBe("/Users/me/proj-b");
    expect(b?.file.endsWith("sess-b.jsonl")).toBe(true);
    expect(b?.firstMessage).toBe("write docs");
    expect(sessions.map((s) => s.sessionId)).toContain("sess-a");
  });

  it("lists a session moved into a worktree under the worktree, where it is filed", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const main = "/Users/me/项目/repo";
    const worktree = "/Users/me/项目/repo/.worktrees/feature";
    // Claude re-files a session moved by EnterWorktree under the worktree's
    // folder; its first records still name the directory it started in.
    writeClaudeSession(home, worktree, "moved", [
      { type: "user", cwd: main, sessionId: "moved", message: { role: "user", content: "start" } },
      { type: "user", cwd: worktree, sessionId: "moved", message: { role: "user", content: "go" } },
      {
        type: "user",
        cwd: `${worktree}/pkg`,
        sessionId: "moved",
        message: { role: "user", content: "x" },
      },
    ]);
    // A session that only cd'd elsewhere stays filed under where it started.
    writeClaudeSession(home, main, "stayed", [
      { type: "user", cwd: main, sessionId: "stayed", message: { role: "user", content: "a" } },
      {
        type: "user",
        cwd: "/tmp/other",
        sessionId: "stayed",
        message: { role: "user", content: "b" },
      },
    ]);

    const sessions = discoverRecentClaudeSessions({}, home);
    expect(sessions.find((s) => s.sessionId === "moved")).toMatchObject({
      cwd: worktree,
      firstMessage: "start",
    });
    expect(sessions.find((s) => s.sessionId === "stayed")?.cwd).toBe(main);
  });

  it("scopes a session moved into a sibling worktree by the project it started in", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const main = "/Users/me/repo";
    const sibling = "/Users/me/repo-worktrees/feature";
    writeClaudeSession(home, sibling, "moved", [
      { type: "user", cwd: main, sessionId: "moved", message: { role: "user", content: "a" } },
      { type: "user", cwd: sibling, sessionId: "moved", message: { role: "user", content: "b" } },
    ]);
    const enabled = { includeUnregistered: false, projectRoots: [{ cwd: main, enabled: true }] };
    const disabled = { includeUnregistered: true, projectRoots: [{ cwd: main, enabled: false }] };
    expect(discoverRecentClaudeSessions({}, home, enabled).map((s) => s.cwd)).toEqual([sibling]);
    expect(discoverRecentClaudeSessions({}, home, disabled)).toEqual([]);
  });

  it("reads the first real user message from a later line (first line is meta)", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    // Realistic transcript: first line is a non-user meta record carrying cwd;
    // the real user message is several lines later (after mode/caveat noise).
    writeClaudeSession(home, "/Users/me/proj-d", "sess-d", [
      { type: "mode", cwd: "/Users/me/proj-d", sessionId: "sess-d" },
      {
        type: "user",
        cwd: "/Users/me/proj-d",
        message: { role: "user", content: "<local-command-caveat>noise" },
      },
      {
        type: "user",
        cwd: "/Users/me/proj-d",
        message: { role: "user", content: "refactor the parser" },
      },
      {
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
      },
    ]);

    const sessions = discoverRecentClaudeSessions({}, home);
    const d = sessions.find((s) => s.sessionId === "sess-d");
    expect(d?.cwd).toBe("/Users/me/proj-d");
    expect(d?.firstMessage).toBe("refactor the parser");
  });

  it("reports the entrypoint and filters before the limit and the title read", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const mine = writeClaudeSession(home, "/Users/me/proj-e", "sess-cli", [
      { type: "mode", mode: "normal" },
      { type: "user", cwd: "/Users/me/proj-e", entrypoint: "cli", message: { content: "typed" } },
    ]);
    const auto = writeClaudeSession(home, "/Users/me/proj-e", "sess-sdk", [
      {
        type: "user",
        cwd: "/Users/me/proj-e",
        entrypoint: "sdk-cli",
        message: { content: "auto" },
      },
    ]);
    const now = Date.now();
    utimesSync(mine, new Date(now - 1_000), new Date(now - 1_000));
    utimesSync(auto, new Date(now), new Date(now));
    const titleReads: string[] = [];
    const sessions = discoverRecentClaudeSessions(
      { limit: 1, include: (session) => !session.entrypoint?.startsWith("sdk-") },
      home,
      undefined,
      { onContentRead: (file) => titleReads.push(file) },
    );
    expect(sessions.map((s) => [s.sessionId, s.entrypoint])).toEqual([["sess-cli", "cli"]]);
    expect(titleReads.some((file) => file.endsWith("sess-sdk.jsonl"))).toBe(false);
  });

  it("gives the filter each file's modification time, so a skipped session takes no place", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const user = (content: string) => ({
      type: "user",
      cwd: "/Users/me/proj-t",
      entrypoint: "cli",
      message: { content },
    });
    const quiet = writeClaudeSession(home, "/Users/me/proj-t", "sess-quiet", [user("untouched")]);
    const changed = writeClaudeSession(home, "/Users/me/proj-t", "sess-changed", [
      user("x".repeat(DISCOVERED_TITLE_MAX + 50)),
    ]);
    const now = Date.now();
    utimesSync(quiet, new Date(now - 1_000), new Date(now - 1_000));
    utimesSync(changed, new Date(now - 60_000), new Date(now - 60_000));
    const told: Record<string, number | undefined> = {};
    const sessions = discoverRecentClaudeSessions(
      {
        limit: 1,
        include: (session) => {
          told[session.sessionId] = session.mtimeMs;
          return session.mtimeMs! < now - 30_000;
        },
      },
      home,
    );
    expect(told).toEqual({
      "sess-quiet": statSync(quiet).mtimeMs,
      "sess-changed": statSync(changed).mtimeMs,
    });
    expect(sessions.map((s) => s.sessionId)).toEqual(["sess-changed"]);
    // Titles are cut at the published bound, which readers use to tell a cut title.
    expect(sessions[0]!.firstMessage).toBe("x".repeat(DISCOVERED_TITLE_MAX));
  });

  it("reads cwd past leading metadata records such as the mode line", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    writeClaudeSession(home, "/Users/me/proj-m", "sess-mode", [
      { type: "mode", mode: "normal", sessionId: "sess-mode" },
      { type: "user", cwd: "/Users/me/proj-m", message: { role: "user", content: "after mode" } },
    ]);
    writeClaudeSession(home, "/Users/me/proj-x", "sess-content-first", [
      { type: "mode", mode: "normal" },
      { type: "user", message: { role: "user", content: "no identity" }, cwd: "/Users/me/proj-x" },
    ]);

    const sessions = discoverRecentClaudeSessions({}, home);
    const found = sessions.find((s) => s.sessionId === "sess-mode");
    expect(found?.cwd).toBe("/Users/me/proj-m");
    expect(found?.firstMessage).toBe("after mode");
    // cwd after message content stays fail-closed, even behind a metadata line.
    expect(sessions.some((s) => s.sessionId === "sess-content-first")).toBe(false);
  });

  it("titles a session by its first typed prompt, not CLI echoes or compaction notes", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    writeClaudeSession(home, "/Users/me/proj-t", "sess-title", [
      {
        type: "user",
        cwd: "/Users/me/proj-t",
        message: { content: "<local-command-stdout>Set model</local-command-stdout>" },
      },
      {
        type: "user",
        cwd: "/Users/me/proj-t",
        isCompactSummary: true,
        message: { content: "This session is being continued" },
      },
      { type: "user", cwd: "/Users/me/proj-t", message: { content: "fix the relay" } },
    ]);
    const found = discoverRecentClaudeSessions({}, home).find((s) => s.sessionId === "sess-title");
    expect(found?.firstMessage).toBe("fix the relay");
  });

  it("honors sinceMs and skips files whose first line lacks cwd", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const old = writeClaudeSession(home, "/Users/me/proj-a", "sess-old", [
      { type: "user", cwd: "/Users/me/proj-a", message: { role: "user", content: "old" } },
    ]);
    writeClaudeSession(home, "/Users/me/proj-c", "sess-nocwd", [
      { type: "summary", summary: "no cwd here" },
    ]);
    const past = Date.now() - 48 * 60 * 60_000;
    utimesSync(old, new Date(past), new Date(past));

    const sessions = discoverRecentClaudeSessions({ sinceMs: 24 * 60 * 60_000 }, home);
    expect(sessions.some((s) => s.sessionId === "sess-old")).toBe(false);
    expect(sessions.some((s) => s.sessionId === "sess-nocwd")).toBe(false);
  });

  it("applies project scope before the result limit and excludes disabled roots", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const enabled = "/Users/me/proj-a";
    const disabled = "/Users/me/proj-b";
    writeClaudeSession(home, enabled, "sess-enabled", [
      { type: "user", cwd: `${enabled}/packages/app`, message: { content: "keep" } },
    ]);
    const disabledFile = writeClaudeSession(home, disabled, "sess-disabled", [
      { type: "user", cwd: disabled, message: { content: "drop" } },
    ]);
    const now = Date.now();
    utimesSync(disabledFile, new Date(now + 1_000), new Date(now + 1_000));

    const sessions = discoverRecentClaudeSessions({ limit: 1 }, home, {
      includeUnregistered: false,
      projectRoots: [
        { cwd: `${enabled}/`, enabled: true },
        { cwd: `${disabled}/`, enabled: false },
      ],
    });
    expect(sessions.map((session) => session.sessionId)).toEqual(["sess-enabled"]);
  });

  it("keeps an enabled sibling of a disabled prefix and never content-reads the disabled root", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const disabledFile = writeClaudeSession(home, "/work/repo", "sess-disabled", [
      { type: "user", cwd: "/work/repo", message: { content: "private" } },
    ]);
    const siblingFile = writeClaudeSession(home, "/work/repo-other", "sess-sibling", [
      { type: "user", cwd: "/work/repo-other", message: { content: "visible" } },
    ]);
    const contentReads: string[] = [];

    const sessions = discoverRecentClaudeSessions(
      {},
      home,
      {
        includeUnregistered: true,
        projectRoots: [{ cwd: "/work/repo", enabled: false }],
      },
      { onContentRead: (file) => contentReads.push(file) },
    );
    expect(sessions.map((session) => session.sessionId)).toEqual(["sess-sibling"]);
    expect(contentReads).toEqual([siblingFile]);
    expect(contentReads).not.toContain(disabledFile);
  });

  it("reuses a found title on rescans instead of re-reading the session prefix", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const file = writeClaudeSession(home, "/work/titled", "sess-titled", [
      { type: "user", cwd: "/work/titled", message: { content: "first prompt" } },
    ]);
    const contentReads: string[] = [];
    const scan = () =>
      discoverRecentClaudeSessions({}, home, undefined, {
        onContentRead: (path) => contentReads.push(path),
      });
    expect(scan()[0]?.firstMessage).toBe("first prompt");
    expect(scan()[0]?.firstMessage).toBe("first prompt");
    expect(contentReads).toEqual([file]);
  });

  it("uses real cwd identity for exact encodeCwd collisions before reading content", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const disabledFile = writeClaudeSession(home, "/foo-bar", "sess-disabled", [
      { type: "user", cwd: "/foo-bar", message: { content: "private" } },
    ]);
    const enabledFile = writeClaudeSession(home, "/foo/bar", "sess-enabled", [
      { type: "user", cwd: "/foo/bar", message: { content: "visible" } },
    ]);
    const contentReads: string[] = [];

    const sessions = discoverRecentClaudeSessions(
      {},
      home,
      {
        includeUnregistered: false,
        projectRoots: [
          { cwd: "/foo-bar", enabled: false },
          { cwd: "/foo/bar", enabled: true },
        ],
      },
      { onContentRead: (file) => contentReads.push(file) },
    );
    expect(sessions.map((session) => session.sessionId)).toEqual(["sess-enabled"]);
    expect(contentReads).toEqual([enabledFile]);
    expect(contentReads).not.toContain(disabledFile);
  });
});

it.skipIf(process.platform === "win32")(
  "skips FIFO sessions and a regular file replaced after the identity read",
  () => {
    const home = mkdtempSync(join(tmpdir(), "claude-special-file-"));
    const cwd = join(home, "project");
    const file = writeClaudeSession(home, cwd, "session", [
      { type: "user", cwd, message: { content: "regular session" } },
    ]);
    const fifo = join(home, "projects", encodeCwd(cwd), "pipe.jsonl");
    const makeFifo = (path: string) =>
      expect(spawnSync("mkfifo", [path], { timeout: 1000 }).status).toBe(0);
    try {
      makeFifo(fifo);
      expect(discoverSessions(cwd, home).map((s) => s.sessionId)).toEqual(["session"]);
      expect(countSessions(cwd, home)).toBe(1);
      let swapped = false;
      expect(
        discoverRecentClaudeSessions({}, home, undefined, {
          onContentRead: (path) => {
            expect(path).toBe(file);
            unlinkSync(path);
            makeFifo(path);
            swapped = true;
          },
        }),
      ).toEqual([]);
      expect(swapped).toBe(true);
      expect(countSessions(cwd, home)).toBe(0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
);

describe("last message time (not the file mtime)", () => {
  const LAST = "2026-12-10T08:36:22.015Z";
  /** What an idle Claude Code process leaves: old messages, then rewritten bookkeeping. */
  const transcript = (cwd: string) => [
    {
      type: "user",
      cwd,
      timestamp: "2026-12-10T08:30:00.000Z",
      message: { role: "user", content: "hi" },
    },
    { type: "assistant", cwd, timestamp: LAST, message: { role: "assistant", content: "done" } },
    { type: "system", subtype: "local_command", timestamp: "2026-12-11T01:00:00.000Z" },
    { type: "atis-latch", atis: "" },
    { type: "cost-state", totalCostUSD: 0 },
  ];

  it("reads the newest user/assistant timestamp and skips bookkeeping and bad lines", () => {
    const lines = transcript("/w").map((line) => JSON.stringify(line));
    expect(lastMessageAt([...lines, "{not json"])).toBe(Date.parse(LAST));
    expect(lastMessageAt([JSON.stringify({ type: "cost-state" })])).toBeUndefined();
  });

  it("both listings report it beside the mtime they still order by", () => {
    const home = mkdtempSync(join(tmpdir(), "claude-home-"));
    const file = writeClaudeSession(
      home,
      "/Users/me/idle",
      "sess-idle",
      transcript("/Users/me/idle"),
    );
    const touched = new Date("2026-12-11T02:07:46.000Z");
    utimesSync(file, touched, touched);

    const [listed] = discoverSessions("/Users/me/idle", home);
    expect(listed).toMatchObject({
      lastModified: touched.getTime(),
      lastMessageAt: Date.parse(LAST),
    });
    const recent = discoverRecentClaudeSessions({}, home).find((s) => s.sessionId === "sess-idle");
    expect(recent).toMatchObject({
      lastModified: touched.getTime(),
      lastMessageAt: Date.parse(LAST),
    });

    // A new message is seen on the next scan (the tail cache follows the file).
    appendFileSync(
      file,
      JSON.stringify({
        type: "user",
        timestamp: "2026-12-11T03:00:00.000Z",
        message: { role: "user", content: "again" },
      }) + "\n",
    );
    const later = new Date("2026-12-11T03:00:01.000Z");
    utimesSync(file, later, later);
    expect(
      discoverRecentClaudeSessions({}, home).find((s) => s.sessionId === "sess-idle")
        ?.lastMessageAt,
    ).toBe(Date.parse("2026-12-11T03:00:00.000Z"));
    rmSync(home, { recursive: true, force: true });
  });
});
