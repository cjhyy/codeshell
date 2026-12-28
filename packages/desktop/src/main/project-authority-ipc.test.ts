import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktree, lockWorktree } from "@cjhyy/code-shell-capability-coding/git";
import { SessionManager } from "@cjhyy/code-shell-core";
import {
  registerProjectAuthorityIpc,
  type ProjectAuthorityIpcDependencies,
} from "./project-authority-ipc.js";
import {
  __setSessionWorkspaceServiceSessionManagerForTests,
  switchSessionWorkspaceForUi,
} from "./session-workspace-service.js";

const expectedChannels = [
  "projectRegistry:list",
  "projectRegistry:sessionMainRoots",
  "projectRegistry:createFromPicker",
  "projectRegistry:addRootFromPicker",
  "projectRegistry:removeRoot",
  "projectRegistry:migrateSessionMainRoot",
  "projectRegistry:setPrimary",
  "projectRegistry:revealRoot",
  "projectRegistry:openRoot",
  "projectRegistry:rename",
  "projectRegistry:setPinned",
  "projectRegistry:remove",
  "projectRegistry:resolveForCwd",
  "projectRegistry:resolveForCwdBatch",
  "projectRegistry:beginLegacyMigration",
  "projectRegistry:authorizeLegacyMigration",
  "projectRegistry:completeLegacyMigration",
  "workspace:current",
  "workspace:authority",
  "workspace:switch",
  "workspace:release",
  "workspace:releaseMany",
  "workspace:cleanup",
] as const;

function harness() {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  let mobileBroadcasts = 0;
  const project = { id: "project-1", name: "Renamed" };
  const projectStore = {
    rename: async () => project,
    list: async () => [project],
  };
  const dependencies = {
    ipcMain: {
      handle(channel: string, handler: (...args: any[]) => unknown) {
        if (handlers.has(channel)) throw new Error(`duplicate handler: ${channel}`);
        handlers.set(channel, handler);
      },
    },
    getAllWindows: () => [
      {
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
        },
      },
      {
        isDestroyed: () => true,
        webContents: { send: () => sent.push({ channel: "destroyed", payload: null }) },
      },
    ],
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    applyGitPathFromSettings: async () => undefined,
    projectStore,
    getBridge: () => undefined,
    getTrust: async () => "trusted" as const,
    assertSessionId(value: unknown): asserts value is string {
      if (typeof value !== "string" || !value) throw new Error("invalid session id");
    },
    trackGitRoot: () => undefined,
    broadcastMobileProjects: async () => {
      mobileBroadcasts += 1;
    },
    revealInFinder: async () => undefined,
    openPath: async () => "opened",
  } as unknown as ProjectAuthorityIpcDependencies;
  return { dependencies, handlers, sent, project, mobileBroadcasts: () => mobileBroadcasts };
}

describe("project authority IPC registration", () => {
  test("registers the complete project registry and Session workspace handler lifecycle", () => {
    const { dependencies, handlers } = harness();
    registerProjectAuthorityIpc(dependencies);
    expect([...handlers.keys()]).toEqual(expectedChannels);
  });

  test("registry mutations broadcast the refreshed snapshot to live windows and mobile", async () => {
    const { dependencies, handlers, sent, project, mobileBroadcasts } = harness();
    registerProjectAuthorityIpc(dependencies);

    const result = await handlers.get("projectRegistry:rename")!({}, "project-1", "Renamed");

    expect(result).toBe(project);
    expect(sent).toEqual([{ channel: "projectRegistry:changed", payload: [project] }]);
    expect(mobileBroadcasts()).toBe(1);
  });

  test("a refused worktree deletion still tells the windows the Session moved to main", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cs-authority-ipc-")));
    const repo = join(root, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
    git("init", "-q");
    git(
      ...["-c", "user.name=t", "-c", "user.email=t@t.t"],
      ...["commit", "-q", "--allow-empty", "-m", "init"],
    );
    const manager = new SessionManager(join(root, "sessions"));
    __setSessionWorkspaceServiceSessionManagerForTests(manager);
    try {
      manager.create(repo, "m", "p", "locked-cleanup");
      const wt = await createWorktree(repo, "locked", "locked-cleanup");
      await switchSessionWorkspaceForUi("locked-cleanup", repo, wt.worktreePath);
      lockWorktree(wt.worktreePath, "busy");
      const { dependencies, handlers, sent } = harness();
      registerProjectAuthorityIpc(dependencies);

      await expect(
        handlers.get("workspace:cleanup")!(
          { sender: { id: 1 } },
          ...["locked-cleanup", repo, wt.worktreePath, "discard"],
        ),
      ).rejects.toThrow(/locked/);

      expect(manager.getSessionWorkspace("locked-cleanup")?.root).toBe(repo);
      expect(sent).toEqual([
        {
          channel: "workspace:changed",
          payload: { sessionId: "locked-cleanup", workspace: { root: repo, kind: "main" } },
        },
      ]);
    } finally {
      __setSessionWorkspaceServiceSessionManagerForTests(undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
