import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { encodeCwd } from "@cjhyy/code-shell-capability-coding/orchestration";
import { RoomManager } from "@cjhyy/code-shell-server/mobile-remote";
import {
  locateLinkedSessionDirectory,
  readLinkedSessionMode,
  resolveLinkedSessionFromDisk,
} from "./linked-session-resolver.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "linked-session-resolver-"));
  roots.push(root);
  return root;
}

function writeClaudeSession(
  claudeHome: string,
  cwd: string,
  fileSessionId: string,
  identitySessionId = fileSessionId,
): void {
  const dir = join(claudeHome, "projects", encodeCwd(resolve(cwd)));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${fileSessionId}.jsonl`),
    `${JSON.stringify({
      type: "user",
      cwd,
      sessionId: identitySessionId,
      message: { role: "user", content: "private transcript content" },
    })}\n`,
  );
}

function writeCodexSession(codexHome: string, cwd: string, sessionId: string): void {
  const dir = join(codexHome, "sessions", "2026", "07", "22");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `rollout-2026-07-22T00-00-00-${sessionId}.jsonl`),
    `${JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd } })}\n`,
  );
}

describe("resolveLinkedSessionFromDisk", () => {
  test("maps claude-code to Claude storage and returns a canonical exact tuple", () => {
    const root = fixtureRoot();
    const claudeHome = join(root, "claude");
    const codexHome = join(root, "codex");
    writeClaudeSession(claudeHome, "/tmp/project", "claude-1");

    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "claude-1", cwd: "/tmp/project/", kind: "claude-code" },
        { claudeHome, codexHome },
      ),
    ).toEqual({
      externalSessionId: "claude-1",
      cwd: "/tmp/project",
      kind: "claude-code",
    });
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "claude-1", cwd: "/tmp/project", kind: "codex" },
        { claudeHome, codexHome },
      ),
    ).toBeNull();
  });

  test("rejects missing and mismatched Claude identities, including encodeCwd collisions", () => {
    const root = fixtureRoot();
    const claudeHome = join(root, "claude");
    writeClaudeSession(claudeHome, "/foo-bar", "claude-collision");
    writeClaudeSession(claudeHome, "/tmp/project", "claude-file", "claude-other");

    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "claude-collision", cwd: "/foo/bar", kind: "claude-code" },
        { claudeHome },
      ),
    ).toBeNull();
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "claude-file", cwd: "/tmp/project", kind: "claude-code" },
        { claudeHome },
      ),
    ).toBeNull();
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "missing", cwd: "/tmp/project", kind: "claude-code" },
        { claudeHome },
      ),
    ).toBeNull();
  });

  test("finds the Claude identity after cwd-less metadata and large hook records", () => {
    const root = fixtureRoot();
    const claudeHome = join(root, "claude");
    const cwd = "/tmp/项目/codeshell";
    const dir = join(claudeHome, "projects", encodeCwd(cwd));
    mkdirSync(dir, { recursive: true });
    const lines = (sessionId: string, identitySessionId: string, hookBytes: number) =>
      [
        { type: "last-prompt", leafUuid: "leaf", sessionId },
        { type: "mode", mode: "normal", sessionId },
        { type: "permission-mode", permissionMode: "default", sessionId },
        { type: "file-history-snapshot", messageId: "m1", snapshot: { messageId: "m1" } },
        {
          attachment: { type: "hook_success", hookName: "SessionStart:startup" },
          content: "x".repeat(hookBytes),
          sessionId,
        },
        {
          type: "user",
          cwd,
          sessionId: identitySessionId,
          message: { role: "user", content: "hi" },
        },
      ]
        .map((record) => JSON.stringify(record))
        .join("\n");
    writeFileSync(
      join(dir, "claude-hooked.jsonl"),
      `${lines("claude-hooked", "claude-hooked", 8 * 1024)}\n`,
    );
    writeFileSync(
      join(dir, "claude-forked.jsonl"),
      `${lines("claude-forked", "claude-other", 16)}\n`,
    );
    writeFileSync(
      join(dir, "claude-huge.jsonl"),
      `${lines("claude-huge", "claude-huge", 300 * 1024)}\n`,
    );

    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "claude-hooked", cwd, kind: "claude-code" },
        { claudeHome },
      ),
    ).toEqual({ externalSessionId: "claude-hooked", cwd, kind: "claude-code" });
    // The first cwd-bearing record is authoritative; later records cannot rescue it.
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "claude-forked", cwd, kind: "claude-code" },
        { claudeHome },
      ),
    ).toBeNull();
    // An identity beyond the read bound fails closed.
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "claude-huge", cwd, kind: "claude-code" },
        { claudeHome },
      ),
    ).toBeNull();
  });

  describe("a Claude Code session moved into a worktree", () => {
    const main = "/tmp/项目/codeshell";
    const worktree = "/tmp/项目/codeshell/.worktrees/feature";

    /** Started in `main`, moved by EnterWorktree, filed under the worktree. */
    function writeMovedSession(claudeHome: string, sessionId: string, laterCwd = worktree): void {
      const dir = join(claudeHome, "projects", encodeCwd(worktree));
      mkdirSync(dir, { recursive: true });
      const records = [
        {
          type: "user",
          cwd: main,
          sessionId,
          permissionMode: "default",
          message: { role: "user", content: "a" },
        },
        { type: "assistant", cwd: main, sessionId, message: { role: "assistant", content: "b" } },
        {
          type: "user",
          cwd: laterCwd,
          sessionId,
          permissionMode: "acceptEdits",
          message: { role: "user", content: "c" },
        },
        {
          type: "assistant",
          cwd: `${laterCwd}/packages/desktop`,
          sessionId,
          message: { role: "assistant", content: "d" },
        },
      ];
      writeFileSync(
        join(dir, `${sessionId}.jsonl`),
        `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
      );
    }

    test("resolves under the worktree it is filed under, not the directory it started in", () => {
      const claudeHome = join(fixtureRoot(), "claude");
      writeMovedSession(claudeHome, "moved");
      expect(
        resolveLinkedSessionFromDisk(
          { externalSessionId: "moved", cwd: worktree, kind: "claude-code" },
          { claudeHome },
        ),
      ).toEqual({ externalSessionId: "moved", cwd: worktree, kind: "claude-code" });
      // The exact-tuple resolver still refuses the stale directory.
      expect(
        resolveLinkedSessionFromDisk(
          { externalSessionId: "moved", cwd: main, kind: "claude-code" },
          { claudeHome },
        ),
      ).toBeNull();
    });

    test("locates the worktree from either directory, and reads its mode there", () => {
      const claudeHome = join(fixtureRoot(), "claude");
      writeMovedSession(claudeHome, "moved");
      for (const cwd of [main, worktree]) {
        expect(
          locateLinkedSessionDirectory(
            { externalSessionId: "moved", cwd, kind: "claude-code" },
            { claudeHome },
          ),
        ).toBe(worktree);
        expect(
          readLinkedSessionMode(
            { externalSessionId: "moved", cwd, kind: "claude-code" },
            { claudeHome },
          ),
        ).toBe("acceptEdits");
      }
    });

    test("fails closed when no record names the folder's directory or the id is ambiguous", () => {
      const claudeHome = join(fixtureRoot(), "claude");
      // Filed under the worktree folder, but every record names other directories.
      writeMovedSession(claudeHome, "unproven", "/tmp/elsewhere");
      expect(
        locateLinkedSessionDirectory(
          { externalSessionId: "unproven", cwd: main, kind: "claude-code" },
          { claudeHome },
        ),
      ).toBeNull();
      // The same id filed in two folders other than the requested one.
      writeClaudeSession(claudeHome, "/tmp/a", "twice");
      writeClaudeSession(claudeHome, "/tmp/b", "twice");
      expect(
        locateLinkedSessionDirectory(
          { externalSessionId: "twice", cwd: "/tmp/c", kind: "claude-code" },
          { claudeHome },
        ),
      ).toBeNull();
      // A session that never moved is located where it was asked for.
      expect(
        locateLinkedSessionDirectory(
          { externalSessionId: "twice", cwd: "/tmp/a", kind: "claude-code" },
          { claudeHome },
        ),
      ).toBe("/tmp/a");
    });
  });

  test("maps codex to rollout metadata and rejects cwd or kind mismatches", () => {
    const root = fixtureRoot();
    const claudeHome = join(root, "claude");
    const codexHome = join(root, "codex");
    writeCodexSession(codexHome, "/tmp/codex-project/", "thread-1");

    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "thread-1", cwd: "/tmp/codex-project", kind: "codex" },
        { claudeHome, codexHome },
      ),
    ).toEqual({ externalSessionId: "thread-1", cwd: "/tmp/codex-project", kind: "codex" });
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "thread-1", cwd: "/tmp/other", kind: "codex" },
        { codexHome },
      ),
    ).toBeNull();
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "thread-1", cwd: "/tmp/codex-project", kind: "claude-code" },
        { claudeHome, codexHome },
      ),
    ).toBeNull();
  });

  test("rejects unsafe ids and non-absolute cwd before probing storage", () => {
    const root = fixtureRoot();
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "../escape", cwd: "/tmp/project", kind: "claude-code" },
        { claudeHome: root },
      ),
    ).toBeNull();
    expect(
      resolveLinkedSessionFromDisk(
        { externalSessionId: "safe", cwd: "relative/project", kind: "codex" },
        { codexHome: root },
      ),
    ).toBeNull();
  });

  test("production resolver binds observe-only and only explicit takeover spawns", async () => {
    const root = fixtureRoot();
    const claudeHome = join(root, "claude");
    const roomsRoot = join(root, "rooms");
    writeClaudeSession(claudeHome, "/tmp/project", "claude-live");
    let starts = 0;
    const manager = new RoomManager({
      rootDir: roomsRoot,
      resolveLinkedSession: (target) =>
        resolveLinkedSessionFromDisk(target, { claudeHome, codexHome: join(root, "codex") }),
      createAgent: () => ({
        start: () => {
          starts += 1;
        },
        send: () => true,
        isRunning: () => starts > 0,
        stop: () => {},
      }),
      onMessage: () => {},
    });

    const linked = manager.openLinkedSession("claude-live", "/tmp/project/", "claude-code");
    expect(linked).toMatchObject({ status: "observing", cwd: "/tmp/project" });
    expect(starts).toBe(0);
    expect(manager.open(linked.roomId)).toEqual({ status: "observing" });
    expect(starts).toBe(0);

    await expect(
      manager.takeOverLinkedSession(linked.roomId, "claude-live", "/tmp/project", "claude-code"),
    ).resolves.toMatchObject({ status: "running", cwd: "/tmp/project", mode: "default" });
    expect(starts).toBe(1);

    manager.close(linked.roomId);
    const observedAgain = manager.openLinkedSession("claude-live", "/tmp/project", "claude-code");
    expect(observedAgain.status).toBe("observing");
    expect(manager.getRoom(linked.roomId)?.linkedSessionMode).toBeUndefined();
    expect(manager.open(linked.roomId)).toEqual({ status: "running" });
    expect(starts).toBe(2);
  });

  test("takeover drops an inherited bypass mode to the safe default", async () => {
    const root = fixtureRoot();
    const claudeHome = join(root, "claude");
    writeClaudeSession(claudeHome, "/tmp/risky-project", "claude-risky");
    let starts = 0;
    const manager = new RoomManager({
      rootDir: join(root, "rooms"),
      resolveLinkedSession: (target) =>
        resolveLinkedSessionFromDisk(target, { claudeHome, codexHome: join(root, "codex") }),
      createAgent: () => ({
        start: () => {
          starts += 1;
        },
        send: () => true,
        isRunning: () => starts > 0,
        stop: () => {},
      }),
      onMessage: () => {},
    });
    const room = manager.createRoom({
      cwd: "/tmp/risky-project",
      kind: "claude-code",
      permissionMode: "bypassPermissions",
      claudeSessionId: "claude-risky",
    });

    expect(
      manager.openLinkedSession("claude-risky", "/tmp/risky-project", "claude-code"),
    ).toMatchObject({ status: "observing", mode: "bypassPermissions" });
    expect(manager.getRoom(room.id)?.linkedSessionMode).toBeUndefined();
    await expect(
      manager.takeOverLinkedSession(room.id, "claude-risky", "/tmp/risky-project", "claude-code"),
    ).resolves.toMatchObject({ status: "running", mode: "default" });
    expect(manager.getRoom(room.id)?.permissionMode).toBe("default");
    expect(starts).toBe(1);
  });
});

describe("readLinkedSessionMode", () => {
  function writeLines(file: string, records: unknown[]): void {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  }

  test("reads the mode Claude Code stamped on the session's last user message", () => {
    const root = fixtureRoot();
    const claudeHome = join(root, "claude");
    const file = join(claudeHome, "projects", encodeCwd("/tmp/project"), "claude-1.jsonl");
    const target = {
      externalSessionId: "claude-1",
      cwd: "/tmp/project",
      kind: "claude-code",
    } as const;
    const read = () => readLinkedSessionMode(target, { claudeHome });

    writeLines(file, [
      { type: "user", cwd: "/tmp/project", sessionId: "claude-1", permissionMode: "default" },
      {
        type: "user",
        cwd: "/tmp/project",
        sessionId: "claude-1",
        permissionMode: "bypassPermissions",
      },
      // Bookkeeping lines the CLI appends after the conversation carry no mode.
      { type: "cost-state", sessionId: "claude-1", totalCostUSD: 0 },
    ]);
    expect(read()).toBe("bypassPermissions");

    writeLines(file, [{ type: "user", sessionId: "claude-1", permissionMode: "acceptEdits" }]);
    expect(read()).toBe("acceptEdits");
    // Modes a room does not run read as default.
    writeLines(file, [{ type: "user", sessionId: "claude-1", permissionMode: "plan" }]);
    expect(read()).toBe("default");
    // Only `/clear` so far: nothing recorded.
    writeLines(file, [
      { type: "system", sessionId: "claude-1", content: "<local-command-stdout>" },
    ]);
    expect(read()).toBeUndefined();
    expect(
      readLinkedSessionMode({ ...target, externalSessionId: "missing" }, { claudeHome }),
    ).toBeUndefined();
  });

  test("maps the sandbox of Codex's last turn back to a room mode", () => {
    const root = fixtureRoot();
    const codexHome = join(root, "codex");
    const id = "019a0000-0000-7000-8000-000000000001";
    const file = join(
      codexHome,
      "sessions",
      "2026",
      "07",
      "22",
      `rollout-2026-07-22T00-00-00-${id}.jsonl`,
    );
    const target = { externalSessionId: id, cwd: "/tmp/project", kind: "codex" } as const;
    const turn = (sandbox: string) => ({
      type: "turn_context",
      payload: { approval_policy: "never", sandbox_policy: { type: sandbox } },
    });
    const meta = { type: "session_meta", payload: { id, cwd: "/tmp/project" } };

    for (const [sandbox, mode] of [
      ["danger-full-access", "bypassPermissions"],
      ["workspace-write", "acceptEdits"],
      ["read-only", "default"],
    ] as const) {
      writeLines(file, [meta, turn("read-only"), turn(sandbox)]);
      expect(readLinkedSessionMode(target, { codexHome })).toBe(mode);
    }
    writeLines(file, [meta]);
    expect(readLinkedSessionMode(target, { codexHome })).toBeUndefined();
  });
});
