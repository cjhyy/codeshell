import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backgroundJobRegistry,
  notificationQueue,
  type StreamEvent,
  type ToolContext,
} from "@cjhyy/code-shell-core/extension";
import { fixtureGit, fixtureRepository } from "../../../../tests/helpers/repository-programs.js";
import { ExternalAgentSessionStore } from "../cc-orchestrator/external-agent-session-store.js";
import { foregroundDriveLeases } from "./drive-agent-jobs.js";
import { makeDriveAgentTool } from "./drive-agent.js";

const roots: string[] = [];
afterEach(() => {
  foregroundDriveLeases.delete("other-writer");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function saved(rejectBeforeStart = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "drive-resume-")));
  roots.push(root);
  const repo = fixtureRepository(join(root, "project"));
  const tree = join(root, "checkout");
  const branch = "worktree/first";
  fixtureGit(repo, "worktree", "add", "-qb", branch, tree);
  const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
  await store.record({
    cli: "claude",
    sessionId: "saved",
    cwd: tree,
    workspaceRoot: repo,
    isolation: "worktree",
    worktreePath: tree,
    worktreeBranch: branch,
    worktreeBaseRef: fixtureGit(repo, "rev-parse", "HEAD"),
  });
  const started: string[] = [];
  const events: StreamEvent[] = [];
  const tool = makeDriveAgentTool(
    async ({ cwd }) => {
      if (rejectBeforeStart) throw Error("launch failed before PID");
      started.push(cwd);
      return { sessionId: "saved", finalText: "done", isError: false, exitCode: 0, lines: [] };
    },
    undefined,
    { sessionStore: store },
  );
  const resume = (args: Record<string, unknown> = {}) =>
    tool(
      {
        prompt: "continue",
        background: false,
        resumeSessionId: "saved",
        permissionMode: "acceptEdits",
        ...args,
      },
      {
        cwd: root,
        sessionId: "owner",
        toolCallId: "call",
        streamCallback: (event) => events.push(event),
      } as ToolContext,
    );
  return { root, repo, tree, branch, store, resume, started, events };
}

test.each([false, true])(
  "driver refusal before process start keeps the checkout (background=%s)",
  async (background) => {
    const { repo, tree, resume } = await saved(true);
    writeFileSync(join(tree, "notes.txt"), "unpublished");
    try {
      const result = await resume({ cleanup: "discard", background });
      if (background) {
        const [job] = backgroundJobRegistry.listForSession("owner");
        expect(job).toBeDefined();
        for (let i = 0; i < 100 && backgroundJobRegistry.get(job!.jobId)?.status === "running"; i++)
          await Bun.sleep(10);
        expect(backgroundJobRegistry.get(job!.jobId)?.status).toBe("failed");
      } else expect(result).toContain("launch failed before PID");
      expect(readFileSync(join(tree, "notes.txt"), "utf8")).toBe("unpublished");
      expect(fixtureGit(repo, "worktree", "list", "--porcelain")).not.toContain("locked");
    } finally {
      backgroundJobRegistry.dropForSession("owner");
      notificationQueue.reset("owner");
    }
  },
);

test.each(["foreground", "background", "attachment", "directory"])(
  "refusing a resume leaves the old checkout unlocked and intact (%s)",
  async (reason) => {
    const { repo, tree, resume, started } = await saved();
    writeFileSync(join(tree, "notes.txt"), "unsaved work");
    const args: Record<string, unknown> = { cleanup: "discard" };
    if (reason === "attachment") args.attachmentPaths = ["absent.png"];
    else if (reason === "directory") args.additionalReadDirs = ["absent"];
    else {
      args.background = reason === "background";
      foregroundDriveLeases.set("other-writer", {
        leaseId: "other-writer",
        cwd: tree,
        writable: true,
        effectiveWorkspaceRoot: repo,
        workspaceRoot: repo,
        label: "in progress",
      });
    }
    const output = await resume(args);
    expect(output).toMatch(/already running|not found/);
    expect(started).toEqual([]);
    expect(readFileSync(join(tree, "notes.txt"), "utf8")).toBe("unsaved work");
    expect(fixtureGit(repo, "worktree", "list", "--porcelain")).not.toContain("locked");
  },
);

test("resuming records the checked out branch in both events and the binding", async () => {
  const { tree, resume, store, events } = await saved();
  fixtureGit(tree, "branch", "-m", "worktree/renamed");
  expect(await resume()).toContain("worktree/renamed");
  expect(store.get("claude", "saved")?.worktreeBranch).toBe("worktree/renamed");
  const branches = events.flatMap((event) =>
    event.type === "background_work_started" || event.type === "background_agent_completed"
      ? [event.worktree?.branch]
      : [],
  );
  expect(branches).toEqual(["worktree/renamed", "worktree/renamed"]);
});

test("resuming a detached HEAD does not advertise its former branch", async () => {
  const { tree, resume, store } = await saved();
  fixtureGit(tree, "switch", "--detach");
  expect(await resume()).toContain("detached HEAD");
  expect(store.get("claude", "saved")?.worktreeBranch).toBeFalsy();
  fixtureGit(tree, "switch", "-c", "new-branch");
  expect(await resume()).toContain("new-branch");
});

test("cleanup detach requires the preserved branch in the same repository", async () => {
  const { root, repo, tree, branch, resume, started, store } = await saved();
  expect(await resume({ cleanup: "detach" })).toContain("preserved");
  expect(started).toEqual([tree]);
  expect(await resume({ cwd: repo })).toContain("recreate");
  const other = fixtureRepository(join(root, "other"));
  fixtureGit(other, "switch", "-c", branch);
  expect(await resume({ cwd: other })).toContain("recreate");
  const rebuilt = join(root, "rebuilt");
  fixtureGit(repo, "worktree", "add", "-q", rebuilt, branch);
  expect(await resume({ cwd: rebuilt })).not.toContain("Error:");
  expect(started).toEqual([tree, rebuilt]);
  expect(store.get("claude", "saved")).toMatchObject({
    cwd: rebuilt,
    worktreeBranch: branch,
    worktreePath: rebuilt,
  });
});

test("a checkout registered in another repository cannot resume the saved task", async () => {
  const { root, tree, branch, resume, store, started } = await saved();
  const other = fixtureRepository(join(root, "replacement"));
  const foreign = join(root, "foreign");
  fixtureGit(other, "worktree", "add", "-qb", branch, foreign);
  await store.record({ cli: "claude", sessionId: "saved", cwd: foreign, worktreePath: foreign });
  expect(await resume()).toContain("cannot resume");
  expect(started).toEqual([]);
  expect(fixtureGit(other, "worktree", "list", "--porcelain")).not.toContain("locked");
  expect(fixtureGit(tree, "branch", "--show-current")).toBe(branch);
});
