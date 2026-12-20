import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  backgroundJobRegistry,
  notificationQueue,
  type StreamEvent,
} from "@cjhyy/code-shell-core/extension";
import { ExternalAgentSessionStore } from "../cc-orchestrator/external-agent-session-store.js";
import { driveAgentJobsTool, makeDriveAgentTool } from "./drive-agent.js";

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
const roots: string[] = [];
const sessions: string[] = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf8" }).trim();
}

function scratch(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

function repo(prefix: string): { root: string; repo: string } {
  const root = scratch(prefix);
  const dir = join(root, "repo");
  mkdirSync(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "tracked.txt"), "tracked\n");
  git(dir, ["add", "tracked.txt"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return { root, repo: dir };
}

function context(sessionId: string, cwd: string, events: StreamEvent[], extra = {}) {
  sessions.push(sessionId);
  return {
    cwd,
    sessionId,
    toolCallId: `call-${sessionId}`,
    originClientMessageId: `client-${sessionId}`,
    streamCallback: (event: StreamEvent) => events.push(event),
    ...extra,
  } as any;
}

const done = (sessionId: string) => ({
  sessionId,
  finalText: "fixture result",
  isError: false,
  exitCode: 0,
  lines: [],
});

async function terminal(jobId: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const status = backgroundJobRegistry.get(jobId)?.status;
    if (status && status !== "running" && status !== "cancelling") return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${jobId}`);
}

const ofType = <T extends StreamEvent["type"]>(events: StreamEvent[], type: T) =>
  events.filter((event): event is Extract<StreamEvent, { type: T }> => event.type === type);

afterEach(() => {
  for (const sessionId of sessions.splice(0)) {
    backgroundJobRegistry.dropForSession(sessionId);
    notificationQueue.reset(sessionId);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DriveAgent journals its work by id", () => {
  test("a foreground run reports one start/completion pair and never queues a wake", async () => {
    const cwd = scratch("drive-events-fg-");
    const store = new ExternalAgentSessionStore(join(cwd, "sessions.json"));
    const events: StreamEvent[] = [];
    const tool = makeDriveAgentTool(
      async (options) => {
        options.onSessionId?.("ext-fg");
        return done("ext-fg");
      },
      "codex",
      { sessionStore: store },
    );
    const output = await tool(
      { prompt: "fixture", title: "Fixture task", background: false },
      context("S-WORK-FG", cwd, events),
    );
    expect(output).toContain("fixture result");
    const [started] = ofType(events, "background_work_started");
    expect(started).toMatchObject({
      toolCallId: "call-S-WORK-FG",
      workKind: "cc",
      background: false,
      cli: "codex",
      cwd,
      isolation: "none",
      originClientMessageId: "client-S-WORK-FG",
    });
    expect(ofType(events, "background_work_updated")).toEqual([
      expect.objectContaining({ workId: started!.workId, externalSessionId: "ext-fg" }),
    ]);
    expect(ofType(events, "background_agent_completed")).toEqual([
      expect.objectContaining({
        agentId: started!.workId,
        status: "completed",
        foreground: true,
        workKind: "cc",
        ccSessionId: "ext-fg",
        originClientMessageId: "client-S-WORK-FG",
      }),
    ]);
    expect(notificationQueue.getSnapshot("S-WORK-FG")).toEqual([]);
  });

  test("a background run in a worktree reports path, branch and what happened to it", async () => {
    const { root, repo: dir } = repo("drive-events-wt-");
    const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
    const events: StreamEvent[] = [];
    const tool = makeDriveAgentTool(async () => done("ext-wt"), "claude", { sessionStore: store });
    await tool(
      { prompt: "fixture", cwd: dir, isolation: "worktree", cleanup: "keep" },
      context("S-WORK-WT", dir, events),
    );
    const job = backgroundJobRegistry.listForSession("S-WORK-WT")[0]!;
    await terminal(job.jobId);
    const [started] = ofType(events, "background_work_started");
    expect(started).toMatchObject({
      workId: job.jobId,
      background: true,
      isolation: "worktree",
      worktree: { path: job.worktreePath, branch: job.worktreeBranch },
    });
    expect(started!.worktree?.disposition).toBeUndefined();
    const [item] = notificationQueue.drainAll("S-WORK-WT");
    expect(item).toMatchObject({
      payload: {
        workId: job.jobId,
        originClientMessageId: "client-S-WORK-WT",
        worktree: { path: job.worktreePath, branch: job.worktreeBranch, disposition: "kept" },
      },
    });
    // A completion is not a journal event of the tool: it comes back through the queue.
    expect(ofType(events, "background_agent_completed")).toEqual([]);
    await driveAgentJobsTool({ action: "cleanup", jobId: job.jobId, cleanup: "discard" });
  });

  test("a foreground run handed off to the background keeps one id", async () => {
    const cwd = scratch("drive-events-handoff-");
    const store = new ExternalAgentSessionStore(join(cwd, "sessions.json"));
    const events: StreamEvent[] = [];
    let finish!: () => void;
    const tool = makeDriveAgentTool(
      (options) => {
        options.onSessionId?.("ext-handoff");
        return new Promise((resolve) => {
          finish = () => resolve(done("ext-handoff"));
        });
      },
      "claude",
      { sessionStore: store, foregroundHandoffMs: 5 },
    );
    const output = await tool(
      { prompt: "fixture", background: false },
      context("S-WORK-HANDOFF", cwd, events),
    );
    const job = backgroundJobRegistry.listRunningForSession("S-WORK-HANDOFF")[0]!;
    expect(output).toContain(job.jobId);
    expect(
      ofType(events, "background_work_started").map(({ workId, background }) => ({
        workId,
        background,
      })),
    ).toEqual([
      { workId: job.jobId, background: false },
      { workId: job.jobId, background: true },
    ]);
    finish();
    await terminal(job.jobId);
    const drained = notificationQueue.drainAll("S-WORK-HANDOFF");
    expect(drained).toHaveLength(1);
    expect(drained[0]).toMatchObject({ payload: { workId: job.jobId, status: "completed" } });
    expect(ofType(events, "background_agent_completed")).toEqual([]);
  });

  test("observe-only keeps its single explicit receipt and adds the worktree to it", async () => {
    const { root, repo: dir } = repo("drive-events-observe-");
    const store = new ExternalAgentSessionStore(join(root, "sessions.json"));
    const events: StreamEvent[] = [];
    const tool = makeDriveAgentTool(async () => done("ext-observe"), "codex", {
      sessionStore: store,
    });
    const output = await tool(
      {
        prompt: "fixture",
        cwd: dir,
        isolation: "worktree",
        cleanup: "discard",
        background_behavior: "observe_only",
      },
      context("S-WORK-OBSERVE", dir, events, {
        runYield: {
          request: () => {
            throw new Error("observation must not request a model follow-up");
          },
          peek: () => false,
          consume: () => false,
        },
      }),
    );
    const reference = /^work_ref: (\S+)$/m.exec(output)?.[1];
    expect(reference).toBeDefined();
    const job = backgroundJobRegistry.listForSession("S-WORK-OBSERVE")[0]!;
    await terminal(job.jobId);
    expect(notificationQueue.getSnapshot("S-WORK-OBSERVE")).toHaveLength(1);
    expect(notificationQueue.observedResult("S-WORK-OBSERVE", reference!)).toMatchObject({
      payload: {
        workId: job.jobId,
        worktree: { path: job.worktreePath, branch: job.worktreeBranch, disposition: "discarded" },
      },
    });
    expect(notificationQueue.drainAll("S-WORK-OBSERVE")).toEqual([]);
    expect(ofType(events, "background_work_started")).toHaveLength(1);
    expect(ofType(events, "background_agent_completed")).toEqual([]);
  });

  test("without a launching tool call nothing is journaled", async () => {
    const cwd = scratch("drive-events-nocall-");
    const store = new ExternalAgentSessionStore(join(cwd, "sessions.json"));
    const events: StreamEvent[] = [];
    const tool = makeDriveAgentTool(async () => done("ext-none"), "claude", {
      sessionStore: store,
    });
    await tool(
      { prompt: "fixture", background: false },
      context("S-WORK-NOCALL", cwd, events, { toolCallId: undefined }),
    );
    expect(events).toEqual([]);
  });
});
