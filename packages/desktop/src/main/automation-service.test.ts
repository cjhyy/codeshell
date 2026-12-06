import { describe, test, expect, beforeEach } from "bun:test";
import { CronScheduler } from "@cjhyy/code-shell-core/internal";
import { runNativePluginAutomation } from "./native-plugin-automations.js";
import {
  reloadAutomations,
  setAutomationScheduler,
  listAutomations,
  getAutomation,
  createAutomation as createAuthorizedAutomation,
  updateAutomation as updateAuthorizedAutomation,
  listAutomationsForResumeSession,
  deleteAutomation,
  pauseAutomation,
  resumeAutomation,
} from "./automation-service.js";

let sched: CronScheduler;

const authorityDeps = {
  requireRendererPath: async (cwd: string) => cwd,
  isNoRepoCwd: (cwd: string) => cwd === "/no-repo",
  resolveProjectRootById: (projectId: string, rootId?: string) => ({
    projectId,
    rootId: rootId ?? "root-primary",
    cwd: rootId === "root-2" || rootId === "root-secondary" ? "/secondary" : "/primary",
  }),
  resolveExactRoot: (cwd: string) =>
    cwd === "/primary" ? { projectId: "project-1", rootId: "root-primary", cwd } : undefined,
  resolveSessionAuthority: async (sessionId: string) =>
    sessionId === "session-job-hunt"
      ? {
          sessionId,
          cwd: "/primary",
          projectId: "project-1",
          rootId: "root-primary",
        }
      : sessionId === "session-secondary"
        ? {
            sessionId,
            cwd: "/secondary",
            projectId: "project-2",
            rootId: "root-secondary",
          }
        : sessionId === "session-no-repo"
          ? { sessionId, cwd: "/no-repo" }
          : undefined,
};

const createAutomation = (input: Parameters<typeof createAuthorizedAutomation>[0]) =>
  createAuthorizedAutomation(input, authorityDeps);
const updateAutomation = (id: string, patch: Parameters<typeof updateAuthorizedAutomation>[1]) =>
  updateAuthorizedAutomation(id, patch, authorityDeps);

beforeEach(() => {
  sched = new CronScheduler();
  setAutomationScheduler(sched);
});

describe("automation-service", () => {
  test("native plugin automation derives its workspace and rechecks authority before writing", async () => {
    try {
      await createAutomation({
        name: "Different project",
        schedule: "1h",
        prompt: "Other private prompt",
        authoritySessionId: "session-secondary",
      });
      const input = {
        name: "Plugin task",
        schedule: "1h",
        prompt: "Review the fixtures",
        continueInSession: true,
      };
      const job = await runNativePluginAutomation(
        "session-job-hunt",
        { method: "create", input },
        () => {},
        authorityDeps,
      );
      expect(job).toMatchObject({ name: input.name, schedule: "1h" });
      expect(job).not.toHaveProperty("prompt");
      expect(listAutomations().find((item) => item.name === input.name)).toMatchObject({
        projectId: "project-1",
        rootId: "root-primary",
        resumeSessionId: "session-job-hunt",
        permissionLevel: "read-only",
      });
      expect(
        await runNativePluginAutomation(
          "session-job-hunt",
          { method: "list" },
          () => {},
          authorityDeps,
        ),
      ).toEqual([job]);
      let authorized = true;
      await expect(
        runNativePluginAutomation(
          "session-job-hunt",
          { method: "create", input },
          () => {
            if (!authorized) throw new Error("PERMISSION_DENIED");
          },
          {
            ...authorityDeps,
            resolveSessionAuthority: async (id) => {
              const session = await authorityDeps.resolveSessionAuthority(id);
              authorized = false;
              return session;
            },
          },
        ),
      ).rejects.toThrow("PERMISSION_DENIED");
      expect(listAutomations()).toHaveLength(2);
    } finally {
      sched.stopAll();
    }
  });

  test("native standalone jobs in a no-repo Session stay discoverable and a repeated receipt creates once", async () => {
    try {
      const active = "session-no-repo";
      const input = { name: "Workspace-free fixture", schedule: "1h", prompt: "Inspect fixtures" };
      const create = () =>
        runNativePluginAutomation(
          active,
          { method: "create", input },
          () => {},
          authorityDeps,
          "same-fixture-receipt",
        );
      const first = await create();
      expect(await create()).toEqual(first);
      expect(
        await runNativePluginAutomation(active, { method: "list" }, () => {}, authorityDeps),
      ).toEqual([first]);
      expect(
        await runNativePluginAutomation(
          "session-job-hunt",
          { method: "list" },
          () => {},
          authorityDeps,
        ),
      ).toEqual([]);
      expect(listAutomations()).toHaveLength(1);
    } finally {
      sched.stopAll();
    }
  });

  test("listAutomations returns [] when no scheduler is set", () => {
    setAutomationScheduler(null);
    expect(listAutomations()).toEqual([]);
  });

  test("create then list returns a serializable summary", async () => {
    const created = await createAutomation({
      name: "nightly",
      schedule: "0 9 * * 1-5",
      prompt: "review",
      cwd: "/secondary",
      projectId: "project-1",
      rootId: "root-2",
      timezone: "Asia/Shanghai",
      permissionLevel: "read-only",
    });
    expect(created.name).toBe("nightly");
    expect(created.cwd).toBe("/secondary");
    expect(created.projectId).toBe("project-1");
    expect(created.rootId).toBe("root-2");
    expect(created.permissionLevel).toBe("read-only");
    expect(created.templateSource).toBeNull();
    expect(typeof created.nextRun).toBe("number");

    const list = listAutomations();
    expect(list).toHaveLength(1);
    // Summary is a plain object (no class instance crosses IPC).
    expect(Object.getPrototypeOf(list[0])).toBe(Object.prototype);
    sched.stopAll();
  });

  test("pause/resume flips enabled in the summary", async () => {
    const job = await createAutomation({ name: "x", schedule: "1h", prompt: "p" });
    expect(pauseAutomation(job.id)).toBe(true);
    expect(getAutomation(job.id)?.enabled).toBe(false);
    expect(resumeAutomation(job.id)).toBe(true);
    expect(getAutomation(job.id)?.enabled).toBe(true);
    sched.stopAll();
  });

  test("an auto-disabled job keeps its reason in the summary until it is resumed", async () => {
    const job = await createAutomation({ name: "x", schedule: "1h", prompt: "p" });
    expect(getAutomation(job.id)?.disabledReason).toBeNull();
    sched.disableWithReason(job.id, "续接的对话已被删除,已停止该定时任务");
    expect(getAutomation(job.id)).toMatchObject({
      enabled: false,
      disabledReason: "续接的对话已被删除,已停止该定时任务",
    });
    expect(resumeAutomation(job.id)).toBe(true);
    expect(getAutomation(job.id)?.disabledReason).toBeNull();
    sched.stopAll();
  });

  test("update changes prompt + schedule and returns the new summary", async () => {
    const job = await createAutomation({ name: "j", schedule: "1h", prompt: "old" });
    const updated = await updateAutomation(job.id, {
      prompt: "new",
      schedule: "0 9 * * 1-5",
      timezone: "UTC",
    });
    expect(updated?.prompt).toBe("new");
    expect(updated?.schedule).toBe("0 9 * * 1-5");
    expect(updated?.timezone).toBe("UTC");
    expect(getAutomation(job.id)?.prompt).toBe("new");
    sched.stopAll();
  });

  test("update can atomically rebind or clear stable workspace ids", async () => {
    const job = await createAutomation({
      name: "j",
      schedule: "1h",
      prompt: "old",
      cwd: "/primary",
      projectId: "project-1",
      rootId: "root-1",
    });
    expect(
      await updateAutomation(job.id, {
        cwd: "/secondary",
        projectId: "project-1",
        rootId: "root-2",
      }),
    ).toMatchObject({ cwd: "/secondary", projectId: "project-1", rootId: "root-2" });
    expect(
      await updateAutomation(job.id, { cwd: "", projectId: null, rootId: null }),
    ).toMatchObject({
      cwd: "",
      projectId: null,
      rootId: null,
    });
    sched.stopAll();
  });

  test("update rejects an invalid schedule (throws, job unchanged)", async () => {
    const job = await createAutomation({ name: "j", schedule: "1h", prompt: "p" });
    await expect(updateAutomation(job.id, { schedule: "99 9 * * *" })).rejects.toThrow();
    expect(getAutomation(job.id)?.schedule).toBe("1h");
    sched.stopAll();
  });

  test("update returns null for unknown id", async () => {
    expect(await updateAutomation("nope", { prompt: "x" })).toBeNull();
  });

  test("delete removes the job", async () => {
    const job = await createAutomation({ name: "x", schedule: "1h", prompt: "p" });
    expect(deleteAutomation(job.id)).toBe(true);
    expect(getAutomation(job.id)).toBeNull();
  });

  test("create throws on an invalid cron expression", async () => {
    await expect(
      createAutomation({ name: "bad", schedule: "99 9 * * *", prompt: "p" }),
    ).rejects.toThrow();
  });

  test("summary carries the optional task binding", async () => {
    const standalone = await createAutomation({ name: "n", schedule: "5m", prompt: "p" });
    const bound = await createAutomation({
      name: "bound",
      schedule: "1h",
      prompt: "p",
      resumeSessionId: "session-job-hunt",
    });
    expect(standalone.resumeSessionId).toBeNull();
    expect(bound.resumeSessionId).toBe("session-job-hunt");
    expect(bound).toMatchObject({
      projectId: "project-1",
      rootId: "root-primary",
      cwd: "/primary",
    });
    sched.stopAll();
  });

  test("resume create/update/list stay scoped to durable Session stable ids", async () => {
    await expect(
      createAutomation({
        name: "forged",
        schedule: "1h",
        prompt: "p",
        resumeSessionId: "session-job-hunt",
        projectId: "project-1",
        rootId: "root-secondary",
      }),
    ).rejects.toThrow(/Session.*root/i);
    expect(listAutomations()).toEqual([]);

    const job = await createAutomation({
      name: "bound",
      schedule: "1h",
      prompt: "p",
      resumeSessionId: "session-job-hunt",
    });
    await expect(
      updateAutomation(job.id, {
        projectId: "project-1",
        rootId: "root-secondary",
      }),
    ).rejects.toThrow(/Session.*root/i);
    expect(getAutomation(job.id)).toMatchObject({
      projectId: "project-1",
      rootId: "root-primary",
    });
    await expect(
      listAutomationsForResumeSession("session-job-hunt", authorityDeps),
    ).resolves.toEqual([expect.objectContaining({ id: job.id })]);
    sched.stopAll();
  });

  test("updates bind, rebind, and unbind while persisting the target workspace", async () => {
    const job = await createAutomation({ name: "bind", schedule: "1h", prompt: "p" });
    expect(await updateAutomation(job.id, { resumeSessionId: "session-job-hunt" })).toMatchObject({
      resumeSessionId: "session-job-hunt",
      projectId: "project-1",
      rootId: "root-primary",
      cwd: "/primary",
    });
    expect(await updateAutomation(job.id, { resumeSessionId: "session-secondary" })).toMatchObject({
      resumeSessionId: "session-secondary",
      projectId: "project-2",
      rootId: "root-secondary",
      cwd: "/secondary",
    });
    expect(await updateAutomation(job.id, { resumeSessionId: null })).toMatchObject({
      resumeSessionId: null,
      projectId: "project-2",
      rootId: "root-secondary",
      cwd: "/secondary",
    });
    expect(sched.get(job.id)?.resumeSessionId).toBeUndefined();
    expect(await updateAutomation(job.id, { resumeSessionId: "session-no-repo" })).toMatchObject({
      resumeSessionId: "session-no-repo",
      projectId: null,
      rootId: null,
      cwd: "",
    });
    sched.stopAll();
  });

  test("invalid Session bindings fail without changing the job", async () => {
    const job = await createAutomation({ name: "bind", schedule: "1h", prompt: "p" });
    await expect(updateAutomation(job.id, { resumeSessionId: "missing" })).rejects.toThrow(
      /missing/,
    );
    await expect(updateAutomation(job.id, { resumeSessionId: "" })).rejects.toThrow(/sessionId/);
    expect(getAutomation(job.id)).toEqual(job);
    sched.stopAll();
  });

  test("Session-scoped updates cannot rebind, unbind, or edit another Session's automation", async () => {
    const job = await createAutomation({
      name: "bound",
      schedule: "1h",
      prompt: "p",
      resumeSessionId: "session-job-hunt",
    });
    const scope = { resumeSessionId: "session-job-hunt" };
    for (const resumeSessionId of ["session-secondary", null]) {
      await expect(
        updateAuthorizedAutomation(job.id, { resumeSessionId }, authorityDeps, scope),
      ).rejects.toThrow(/cannot change.*binding/);
    }
    await expect(
      updateAuthorizedAutomation(job.id, { prompt: "forged" }, authorityDeps, {
        resumeSessionId: "session-secondary",
      }),
    ).rejects.toThrow(/not bound/);
    expect(getAutomation(job.id)).toEqual(job);
    expect(
      await updateAuthorizedAutomation(
        job.id,
        { prompt: "updated", resumeSessionId: "session-job-hunt" },
        authorityDeps,
        scope,
      ),
    ).toMatchObject({ prompt: "updated", resumeSessionId: "session-job-hunt" });
    sched.stopAll();
  });

  test("malformed Session ids reject before authority reads across create and update callers", async () => {
    const job = await createAutomation({ name: "valid", schedule: "1h", prompt: "p" });
    let authorityReads = 0;
    const guardedDeps = {
      ...authorityDeps,
      resolveSessionAuthority: async (sessionId: string) => {
        authorityReads++;
        return authorityDeps.resolveSessionAuthority(sessionId);
      },
      requireRendererPath: async (cwd: string) => {
        authorityReads++;
        return cwd;
      },
    };
    for (const resumeSessionId of ["", 42, false, {}, "../task", "task/name", "a".repeat(129)]) {
      await expect(
        createAuthorizedAutomation(
          {
            name: "invalid",
            schedule: "1h",
            prompt: "p",
            resumeSessionId,
          } as any,
          guardedDeps,
        ),
      ).rejects.toThrow(/invalid desktop sessionId/);
      await expect(
        updateAuthorizedAutomation(
          job.id,
          {
            resumeSessionId,
            prompt: "must not change",
          } as any,
          guardedDeps,
        ),
      ).rejects.toThrow(/invalid desktop sessionId/);
    }
    await expect(
      createAuthorizedAutomation(
        {
          name: "invalid",
          schedule: "1h",
          prompt: "p",
          resumeSessionId: null,
        } as any,
        guardedDeps,
      ),
    ).rejects.toThrow(/invalid desktop sessionId/);
    expect(authorityReads).toBe(0);
    expect(listAutomations()).toEqual([job]);
    sched.stopAll();
  });

  for (const concurrentPatch of [
    { resumeSessionId: "session-secondary" },
    { cwd: "/secondary", projectId: "project-2", rootId: "root-secondary" },
  ]) {
    test(`a ${"resumeSessionId" in concurrentPatch ? "Session" : "workspace"} binding changed during authority lookup rejects the stale update`, async () => {
      const job = await createAutomation({
        name: "bound",
        schedule: "1h",
        prompt: "p",
        resumeSessionId: "session-job-hunt",
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const update = updateAuthorizedAutomation(
        job.id,
        { prompt: "stale" },
        {
          ...authorityDeps,
          resolveSessionAuthority: async (sessionId) => {
            await gate;
            return authorityDeps.resolveSessionAuthority(sessionId);
          },
        },
        { resumeSessionId: "session-job-hunt" },
      );
      sched.update(job.id, concurrentPatch);
      release();
      await expect(update).rejects.toThrow(/binding changed/);
      expect(getAutomation(job.id)?.prompt).toBe("p");
      sched.stopAll();
    });
  }
});

test("reloadAutomations calls scheduler.loadJobs", () => {
  let loaded = 0;
  setAutomationScheduler({
    loadJobs: () => {
      loaded++;
    },
  } as unknown as import("@cjhyy/code-shell-core").CronScheduler);
  reloadAutomations();
  expect(loaded).toBe(1);
  setAutomationScheduler(null);
});

test("authorized unique creation preserves one task and rejects a different session or definition", async () => {
  sched.setExecutionEnabled(false);
  const input = {
    name: "Unique",
    schedule: "1h",
    prompt: "p",
    resumeSessionId: "session-job-hunt",
    creationKey: "panel:test",
  };
  const [one, two] = await Promise.all([createAutomation(input), createAutomation(input)]);
  expect(one.id).toBe(two.id);
  expect(listAutomations()).toHaveLength(1);
  expect(sched.get(one.id)?.creationKey).toBe(input.creationKey);
  await expect(createAutomation({ ...input, prompt: "changed" })).rejects.toThrow(
    /different definition/,
  );
  await expect(
    createAutomation({ ...input, resumeSessionId: "session-secondary" }),
  ).rejects.toThrow(/different definition/);
  expect(listAutomations()).toHaveLength(1);
});

test("Mimi's schedule-rule jobs (and the retired follow-up store's) are not automations", () => {
  sched.setExecutionEnabled(false);
  const runAt = Date.now() + 60 * 60_000;
  sched.create("交材料", "once", "Mimi scheduled rule", {
    once: true,
    runAt,
    creationKey: `mimi-follow-up:rule:rule-00000000-0000-4000-8000-0000000000aa:1:${runAt}`,
  });
  sched.create("旧的跟进", "once", "Registered follow-up wake", {
    once: true,
    runAt,
    creationKey: "mimi-follow-up:registered-followup-000000000000000000000001:1",
  });
  const visible = sched.create("daily", "1h", "p");
  expect(listAutomations().map((job) => job.id)).toEqual([visible.id]);
});
