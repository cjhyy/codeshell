// End-to-end Host boundary for opening an external CLI session from a phone or
// Desktop: real project-path authorization (roots, subdirectories, linked
// worktrees, realpath) and the CLI's real on-disk session identity, in front of
// the Host mode authority and a real RoomManager.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCwd } from "@cjhyy/code-shell-capability-coding/orchestration";
import { RoomManager, type RoomMeta } from "@cjhyy/code-shell-server/mobile-remote";
import { desktopRoomModeHostBoundary } from "./room-mode-host-boundary.js";
import {
  RoomModeAuthority,
  type RoomModeApproval,
  type RoomModeRequester,
} from "./room-mode-authority.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeClaudeSession(claudeHome: string, cwd: string, sessionId: string): void {
  const dir = join(claudeHome, "projects", encodeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${sessionId}.jsonl`),
    `${JSON.stringify({ type: "user", cwd, sessionId, message: { role: "user", content: "x" } })}\n`,
  );
}

/** A linked git worktree outside the repository, listed back by its admin dir. */
function linkWorktree(repository: string, worktree: string, name: string): void {
  const adminDir = join(repository, ".git", "worktrees", name);
  mkdirSync(adminDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(adminDir, "commondir"), "../..\n");
  writeFileSync(join(adminDir, "gitdir"), `${join(worktree, ".git")}\n`);
  writeFileSync(join(worktree, ".git"), `gitdir: ${adminDir}\n`);
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "room-mode-boundary-")));
  roots.push(root);
  const project = join(root, "project");
  mkdirSync(join(project, ".git"), { recursive: true });
  const subdir = join(project, "packages", "app");
  mkdirSync(subdir, { recursive: true });
  const worktree = join(root, "worktrees", "feature");
  linkWorktree(project, worktree, "feature");
  const outside = join(root, "outside");
  mkdirSync(outside);
  // A directory inside the project that really points outside it.
  const escape = join(project, "escape");
  symlinkSync(outside, escape, "dir");
  const claudeHome = join(root, "claude");
  for (const [cwd, id] of [
    [project, "s-root"],
    [subdir, "s-sub"],
    [worktree, "s-worktree"],
    [outside, "s-outside"],
    [escape, "s-escape"],
  ] as const)
    writeClaudeSession(claudeHome, cwd, id);

  const starts: Array<{ mode: string; cwd: string; session?: string }> = [];
  const approvals: RoomModeApproval[] = [];
  const manager: RoomManager = new RoomManager({
    rootDir: join(root, "rooms"),
    authorizeStart: (meta) => authority.authorizeStart(meta),
    createAgent: (meta: RoomMeta) => {
      let running = false;
      return {
        start: () => {
          running = true;
          starts.push({ mode: meta.permissionMode, cwd: meta.cwd, session: meta.claudeSessionId });
        },
        send: () => running,
        isRunning: () => running,
        stop: () => {
          running = false;
        },
      };
    },
    onMessage: () => undefined,
  });
  const authority: RoomModeAuthority = new RoomModeAuthority({
    roomManager: manager,
    ...desktopRoomModeHostBoundary({
      paths: { registeredPaths: [project], noRepoPath: join(root, "no-repo") },
      sessions: { claudeHome, codexHome: join(root, "codex") },
    }),
    trustedClaudeWorkspaces: async () => [],
    requestApproval: async (approval) => {
      approvals.push(approval);
      return { approved: true };
    },
  });
  const requester: RoomModeRequester = {
    key: "mobile:tab-1",
    channel: "mobile",
    assertCurrent: () => undefined,
  };
  const open = (
    sessionId: string,
    cwd: string,
    mode: "default" | "bypassPermissions" = "default",
  ) => authority.openSession({ sessionId, cwd, kind: "claude-code", mode, requester });
  return {
    project,
    subdir,
    worktree,
    outside,
    escape,
    claudeHome,
    starts,
    approvals,
    manager,
    open,
  };
}

describe("Desktop room-mode Host boundary", () => {
  test("sessions in a project subdirectory or a registered linked worktree still open from a phone", async () => {
    const f = fixture();
    await expect(f.open("s-root", f.project)).resolves.toMatchObject({ status: "running" });
    await expect(f.open("s-sub", f.subdir)).resolves.toMatchObject({ status: "running" });
    const worktree = await f.open("s-worktree", f.worktree, "bypassPermissions");
    expect(worktree).toMatchObject({ status: "running", mode: "bypassPermissions" });
    // The card and the process name the real worktree session.
    expect(f.approvals).toHaveLength(1);
    expect(f.approvals[0]).toMatchObject({ sessionId: "s-worktree", cwd: f.worktree });
    expect(f.starts).toEqual([
      { mode: "default", cwd: f.project, session: "s-root" },
      { mode: "default", cwd: f.subdir, session: "s-sub" },
      { mode: "bypassPermissions", cwd: f.worktree, session: "s-worktree" },
    ]);
  });

  test("an unregistered directory or a symlink escaping the project is refused before any card", async () => {
    const f = fixture();
    // Each has a genuine transcript; directory authorization still fails closed.
    for (const [id, cwd] of [
      ["s-outside", f.outside],
      ["s-escape", f.escape],
    ] as const) {
      await expect(f.open(id, cwd, "bypassPermissions")).rejects.toThrow(/not registered/);
    }
    expect(f.approvals).toEqual([]);
    expect(f.starts).toEqual([]);
    expect(f.manager.listRooms()).toEqual([]);
  });

  test("a session is opened in the directory the CLI records it in, which is what gets authorized", async () => {
    const f = fixture();
    // s-sub is filed under the subdirectory; a client that names the project
    // root gets the subdirectory, and the card names it too.
    const sub = await f.open("s-sub", f.project, "bypassPermissions");
    expect(sub).toMatchObject({ status: "running", mode: "bypassPermissions" });
    expect(f.approvals).toHaveLength(1);
    expect(f.approvals[0]).toMatchObject({ sessionId: "s-sub", cwd: f.subdir });
    expect(f.starts).toEqual([{ mode: "bypassPermissions", cwd: f.subdir, session: "s-sub" }]);
  });

  test("a registered cwd never launders a session recorded in an unregistered directory", async () => {
    const f = fixture();
    for (const id of ["s-outside", "s-escape"])
      await expect(f.open(id, f.project, "bypassPermissions")).rejects.toThrow(/not registered/);
    await expect(f.open("s-forged", f.project, "bypassPermissions")).rejects.toThrow(
      "CLI 会话记录",
    );
    expect(f.approvals).toEqual([]);
    expect(f.starts).toEqual([]);
    expect(f.manager.listRooms()).toEqual([]);
  });

  test("a session moved into a linked worktree mid-way opens in the worktree from its old directory", async () => {
    const f = fixture();
    // Claude re-files a session moved by EnterWorktree under the worktree's
    // folder; its first records still name the project it started in.
    const dir = join(f.claudeHome, "projects", encodeCwd(f.worktree));
    mkdirSync(dir, { recursive: true });
    const record = (cwd: string) =>
      JSON.stringify({
        type: "user",
        cwd,
        sessionId: "s-moved",
        message: { role: "user", content: "x" },
      });
    writeFileSync(join(dir, "s-moved.jsonl"), `${record(f.project)}\n${record(f.worktree)}\n`);

    await expect(f.open("s-moved", f.project)).resolves.toMatchObject({ status: "running" });
    expect(f.starts).toEqual([{ mode: "default", cwd: f.worktree, session: "s-moved" }]);
  });
});
