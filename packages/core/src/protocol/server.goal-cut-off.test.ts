import { afterEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineResult } from "../engine/engine.js";
import { driveGoalLifecycle } from "../goal/lifecycle.js";
import { SessionManager } from "../session/session-manager.js";
import { createFakeEngine } from "../testing/create-fake-engine.js";
import { ChatSessionManager } from "./chat-session-manager.js";
import { AgentServer } from "./server.js";
import { Methods } from "./types.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const goal = { objective: "render", goalId: "g", revision: 1 };
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/** A worker over a session whose goal was driven, or parked, by `owner`. */
function fixture(options: { parked: boolean; owner: "dead" | "live" | "older" }) {
  const root = mkdtempSync(join(tmpdir(), "goal-cut-off-"));
  const project = mkdtempSync(join(tmpdir(), "goal-cut-off-project-"));
  const sessions = new SessionManager(root);
  const { state } = sessions.create(project, "model", "provider", "s");
  sessions.saveActiveGoal(state, goal);
  sessions.recordGoalProgress(state, "g", {}, driveGoalLifecycle);
  if (options.parked) sessions.markGoalWaiting(state, goal, "background");
  const file = join(root, "s", "state.json");
  if (options.owner !== "live") {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (options.owner === "older") delete raw.goalLifecycle.driver;
    else raw.goalLifecycle.driver.pid = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(file, JSON.stringify(raw));
  }
  const runs: string[] = [];
  const manager = new ChatSessionManager({
    runtime: {} as never,
    sessionStorageDir: root,
    engineFactory: () =>
      createFakeEngine({
        resolveSessionRunWorkspace: undefined,
        sessionExistsOnDisk: (id: string) => sessions.exists(id),
        getSessionManager: () => sessions,
        restoreSessionModel: () => {},
        getGoal: (id: string) => sessions.readActiveGoal(id),
        isHeadless: () => false,
        async run(task: string): Promise<EngineResult> {
          runs.push(task);
          return {
            text: "",
            reason: "completed",
            sessionId: "s",
            turnCount: 1,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          };
        },
      }),
  });
  const sent: any[] = [];
  let deliver: (message: unknown) => void = () => {};
  const server = new AgentServer({
    transport: {
      send: (message: unknown) => sent.push(message),
      onMessage: (callback: (message: unknown) => void) => {
        deliver = callback;
      },
      close: () => {},
    } as any,
    chatManager: manager,
    sessionDiskRoot: root,
    claimGoalControl: async () => true,
    readActiveGoalFromDisk: (id) => sessions.readActiveGoal(id),
    updateActiveGoalOnDisk: (id, patch) => sessions.updateActiveGoal(id, patch)?.goal,
  });
  cleanups.push(() => {
    server.disconnect();
    rmSync(root, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  let next = 0;
  const request = async (method: string, params: object) => {
    const id = `request-${++next}`;
    deliver({ jsonrpc: "2.0", id, method, params: { sessionId: "s", ...params } });
    await settle();
    return sent.find((message) => message.id === id);
  };
  const proceed = (revision = 1) =>
    request(Methods.GoalUpdate, {
      paused: false,
      interrupted: true,
      expectedGoalId: "g",
      expectedRevision: revision,
    });
  return {
    runs,
    proceed,
    request,
    lifecycle: () => sessions.readSessionState("s")!.goalLifecycle!,
  };
}

for (const parked of [true, false])
  it(`continues a goal its process died under exactly once (parked: ${parked})`, async () => {
    const f = fixture({ parked, owner: "dead" });
    // Two windows, or a window and its reload, ask at once.
    const replies = await Promise.all([f.proceed(), f.proceed()]);
    expect(replies.map((reply) => reply.result.updated).sort()).toEqual([false, true]);
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0]).toContain("不会再返回结果");
    expect(f.lifecycle()).toMatchObject({ phase: "active", revision: 2 });
  });

it("continues it when the desktop Host admits the control, as every goal update of the app is", async () => {
  const f = fixture({ parked: true, owner: "dead" });
  const params = {
    sessionId: "s",
    paused: false,
    interrupted: true,
    expectedGoalId: "g",
    expectedRevision: 1,
  };
  const reply = await f.request("agent/admittedGoalControl", {
    ...params,
    goalControlMethod: Methods.GoalUpdate,
    goalControlAdmission: {
      token: randomUUID(),
      expiresAtMs: Date.now() + 10_000,
      intent: createHash("sha256").update(JSON.stringify(params)).digest("hex"),
    },
  });
  expect(reply.result).toMatchObject({ updated: true });
  expect(f.runs).toHaveLength(1);
});

it("leaves a goal alone while its process lives, or when no record proves that it died", async () => {
  for (const owner of ["live", "older"] as const)
    for (const parked of [true, false]) {
      const f = fixture({ parked, owner });
      expect((await f.proceed()).result).toEqual({ ok: true, updated: false });
      expect(f.runs).toEqual([]);
      expect(f.lifecycle().revision).toBe(1);
    }
});

it("a user's Stop, or a pause, of a parked goal survives the restart", async () => {
  const stopped = fixture({ parked: true, owner: "dead" });
  await stopped.request(Methods.Cancel, {});
  expect(stopped.lifecycle()).toMatchObject({ phase: "waiting", waitKind: "background" });
  expect(stopped.lifecycle().driver).toBeUndefined();
  expect((await stopped.proceed()).result).toEqual({ ok: true, updated: false });
  expect(stopped.runs).toEqual([]);

  const paused = fixture({ parked: true, owner: "dead" });
  await paused.request(Methods.GoalUpdate, {
    paused: true,
    expectedGoalId: "g",
    expectedRevision: 1,
  });
  expect((await paused.proceed(2)).result).toEqual({ ok: true, updated: false });
  expect(paused.runs).toEqual([]);
});
