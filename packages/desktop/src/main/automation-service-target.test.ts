import { beforeEach, describe, expect, test } from "bun:test";
import { CronScheduler } from "@cjhyy/code-shell-core/internal";
import {
  createAutomation,
  getAutomation,
  setAutomationScheduler,
  updateAutomation,
} from "./automation-service.js";
import type { AutomationAuthorityDeps } from "./automation-authority.js";

let scheduler: CronScheduler;
const saved = new Map<string, { name: string; runtime?: { id: string; model?: string } }>([
  ["writer", { name: "writer" }],
  ["coder", { name: "coder", runtime: { id: "codex", model: "gpt-5" } }],
]);
const deps: AutomationAuthorityDeps = {
  requireRendererPath: async (cwd) => cwd,
  isNoRepoCwd: () => false,
  resolveProjectRootById: (projectId, rootId) => ({
    projectId,
    rootId: rootId ?? "root",
    cwd: "/w",
  }),
  resolveExactRoot: (cwd) => (cwd === "/w" ? { projectId: "p1", rootId: "root", cwd } : undefined),
  resolveSessionAuthority: async () => undefined,
  readProfile: (name) => saved.get(name),
  targetCatalog: () => catalog,
  resumeTarget: () => ({ kind: "bound" }),
};
let catalog = { modelKeys: ["conn-a"] as string[], externalRuntimes: ["codex"] as string[] };
const base = { name: "daily", schedule: "1h", prompt: "check", cwd: "/w" };

beforeEach(() => {
  catalog = { modelKeys: ["conn-a"], externalRuntimes: ["codex"] };
  scheduler = new CronScheduler();
  setAutomationScheduler(scheduler);
});

describe("automation target through the Host service", () => {
  test("the four combinations save and read back in the DTO", async () => {
    const rows = await Promise.all([
      createAutomation({ ...base }, deps),
      createAutomation({ ...base, modelKey: "conn-a" }, deps),
      createAutomation({ ...base, workspaceProfile: "writer" }, deps),
      createAutomation({ ...base, workspaceProfile: "coder", modelKey: "codex/gpt-5" }, deps),
    ]);
    expect(rows.map((row) => [row.workspaceProfile, row.modelKey])).toEqual([
      [null, null],
      [null, "conn-a"],
      ["writer", null],
      ["coder", "codex/gpt-5"],
    ]);
    expect(getAutomation(rows[3]!.id)).toMatchObject({
      workspaceProfile: "coder",
      modelKey: "codex/gpt-5",
      lastExecution: null,
    });
  });

  test("a missing digital human or a base without persona channel is refused and nothing is created", async () => {
    await expect(createAutomation({ ...base, workspaceProfile: "ghost" }, deps)).rejects.toThrow(
      "不存在或已删除",
    );
    await expect(
      createAutomation(
        { ...base, workspaceProfile: "writer", modelKey: "external-runtime/acp/local-agent/" },
        deps,
      ),
    ).rejects.toThrow("没有承载数字人人设的通道");
    expect(scheduler.list()).toHaveLength(0);
  });

  test("update keeps omitted fields, clears null ones, and an invalid target leaves the old definition", async () => {
    const job = await createAutomation(
      { ...base, workspaceProfile: "writer", modelKey: "conn-a" },
      deps,
    );
    await updateAutomation(job.id, { schedule: "2h" }, deps);
    expect(getAutomation(job.id)).toMatchObject({
      schedule: "2h",
      workspaceProfile: "writer",
      modelKey: "conn-a",
    });
    await updateAutomation(job.id, { modelKey: null }, deps);
    expect(getAutomation(job.id)).toMatchObject({ workspaceProfile: "writer", modelKey: null });
    await expect(updateAutomation(job.id, { workspaceProfile: "ghost" }, deps)).rejects.toThrow(
      "不存在",
    );
    await expect(
      updateAutomation(job.id, { modelKey: "external-runtime/acp/local-agent/" }, deps),
    ).rejects.toThrow("人设的通道");
    expect(getAutomation(job.id)).toMatchObject({ workspaceProfile: "writer", modelKey: null });
    await updateAutomation(job.id, { workspaceProfile: null }, deps);
    expect(getAutomation(job.id)).toMatchObject({ workspaceProfile: null, modelKey: null });
  });

  test("a schedule edit of a task whose digital human was deleted does not fail on the untouched target", async () => {
    const job = await createAutomation({ ...base, workspaceProfile: "writer" }, deps);
    saved.delete("writer");
    try {
      // Re-validated with the saved value: the stale binding is reported, not silently dropped.
      await expect(updateAutomation(job.id, { schedule: "3h" }, deps)).rejects.toThrow("不存在");
      await updateAutomation(job.id, { schedule: "3h", workspaceProfile: null }, deps);
      expect(getAutomation(job.id)).toMatchObject({ schedule: "3h", workspaceProfile: null });
    } finally {
      saved.set("writer", { name: "writer" });
    }
  });

  test("a Host that cannot read digital humans refuses a named target instead of trusting it", async () => {
    const { readProfile: _readProfile, ...withoutProfiles } = deps;
    await expect(
      createAutomation({ ...base, workspaceProfile: "writer" }, withoutProfiles),
    ).rejects.toThrow("cannot verify");
    expect((await createAutomation({ ...base }, withoutProfiles)).workspaceProfile).toBeNull();
  });
});

describe("target availability is checked before anything is written", () => {
  test("an unusable model, a disallowed or unconstrainable base, or a write tier writes nothing", async () => {
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ modelKey: "conn-gone" }, "conn-gone"],
      [{ modelKey: "claude-code/sonnet" }, "claude-code"],
      [{ modelKey: "codex/gpt-5", permissionLevel: "workspace-write" }, "只支持只读"],
      [{ workspaceProfile: "coder", permissionLevel: "full" }, "只支持只读"],
    ];
    for (const [target, mention] of refused)
      await expect(createAutomation({ ...base, ...target }, deps)).rejects.toThrow(mention);
    catalog = { modelKeys: ["conn-a"], externalRuntimes: [] };
    await expect(createAutomation({ ...base, modelKey: "codex/gpt-5" }, deps)).rejects.toThrow(
      "没有启用",
    );
    expect(scheduler.list()).toHaveLength(0);
  });

  test("a resumed target is checked against the Session binding, a mismatch writes nothing", async () => {
    const seen: string[] = [];
    const resumeDeps: typeof deps = {
      ...deps,
      resolveSessionAuthority: async (sessionId) => ({
        sessionId,
        cwd: "/w",
        projectId: "p1",
        rootId: "root",
      }),
      resumeTarget: (job) => {
        seen.push(`${job.resumeSessionId}:${job.workspaceProfile}`);
        return {
          kind: "blocked",
          code: "AUTOMATION_RESUME_CONFLICT",
          reason: "续接的对话绑定的是别的数字人。",
        };
      },
    };
    await expect(
      createAutomation(
        { ...base, resumeSessionId: "s-bound", workspaceProfile: "writer" },
        resumeDeps,
      ),
    ).rejects.toThrow("别的数字人");
    expect(seen).toEqual(["s-bound:writer"]);
    expect(scheduler.list()).toHaveLength(0);
  });

  test("fieldless tasks and schedule-only edits are not checked against the directory", async () => {
    const { targetCatalog: _catalog, resumeTarget: _resume, ...noCatalog } = deps;
    expect((await createAutomation({ ...base }, noCatalog)).modelKey).toBeNull();
    const job = await createAutomation({ ...base, modelKey: "conn-a" }, deps);
    // The connection disappears; editing only the time must not be refused for it.
    catalog = { modelKeys: [], externalRuntimes: [] };
    expect((await updateAutomation(job.id, { schedule: "4h" }, deps))?.schedule).toBe("4h");
    // Changing the target or tier is checked against the current directory.
    await expect(updateAutomation(job.id, { permissionLevel: "full" }, deps)).rejects.toThrow(
      "conn-a",
    );
    expect(getAutomation(job.id)).toMatchObject({ modelKey: "conn-a", permissionLevel: null });
  });

  test("a Host that cannot read the directory refuses a named target instead of trusting it", async () => {
    const { targetCatalog: _catalog, ...noCatalog } = deps;
    await expect(createAutomation({ ...base, modelKey: "conn-a" }, noCatalog)).rejects.toThrow(
      "cannot verify task models",
    );
  });
});
