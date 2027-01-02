import { describe, expect, test } from "bun:test";
import { MessageChannel } from "node:worker_threads";
import {
  bindCronToEngine,
  CronScheduler,
  type CronJob,
  type CronJobLifecycleEvent,
  type CronRunResult,
} from "@cjhyy/code-shell-core/internal";
import { makeCronRunnerWithResume } from "./automation-host.js";
import {
  createAutomationResumeTurn,
  type AutomationHostInputs,
  type AutomationResumeBridge,
} from "./automation-resume-turn.js";
import type { HostSessionInput } from "./desktop-host/bound-session-inputs.js";
import { automationResumeTarget, type ResumeTargetDeps } from "./automation-resume-target.js";
import { applyAutomationTarget, type AutomationTargetEngine } from "./automation-target-run.js";
import {
  AUTOMATION_TARGET_BLOCKED,
  AutomationTargetBlockedError,
} from "../shared/automation-dispatch.js";
import type { AutomationProfileView } from "../shared/automation-target.js";
import { HostScheduler } from "../host/automation/host-scheduler.js";
import { CronPeer, nodeCronPort } from "../host/automation/peer.js";

const PROFILES: Record<string, AutomationProfileView> = {
  reviewer: { name: "reviewer" },
  tuned: { name: "tuned", runtime: { id: "native", model: "conn-b", effort: "high" } },
  outside: { name: "outside", runtime: { id: "claude-code" } },
};
const readProfile = (name: string) => PROFILES[name];
const KEYS = ["conn-a", "conn-b"];

type Target = { workspaceProfile?: string; modelKey?: string };
const COMBINATIONS: Array<[string, Target]> = [
  ["none", {}],
  ["model only", { modelKey: "conn-a" }],
  ["profile only", { workspaceProfile: "reviewer" }],
  ["both", { workspaceProfile: "reviewer", modelKey: "conn-a" }],
];

function fakeEngine(failSwitch?: string) {
  const switches: Array<{ key: string; opts: unknown }> = [];
  const engine: AutomationTargetEngine = {
    getModelPool: () => ({ list: () => KEYS.map((key) => ({ key })) }),
    switchModel: (key, opts) => {
      if (failSwitch) throw new Error(failSwitch);
      switches.push({ key, opts });
    },
  };
  return { engine, switches };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("new-session task: target applied to its own Engine before the run", () => {
  test("the four combinations deliver exactly the task's model and digital human", () => {
    const seen = COMBINATIONS.map(([label, target]) => {
      const { engine, switches } = fakeEngine();
      return { label, applied: applyAutomationTarget(target, engine, readProfile), switches };
    });
    expect(seen).toEqual([
      { label: "none", applied: { runOptions: {} }, switches: [] },
      {
        label: "model only",
        applied: { selection: { model: "conn-a" }, runOptions: {} },
        switches: [{ key: "conn-a", opts: { persist: false } }],
      },
      {
        label: "profile only",
        applied: { runOptions: { profileChoice: { kind: "profile", name: "reviewer" } } },
        switches: [],
      },
      {
        label: "both",
        applied: {
          selection: { model: "conn-a" },
          runOptions: { profileChoice: { kind: "profile", name: "reviewer" } },
        },
        switches: [{ key: "conn-a", opts: { persist: false } }],
      },
    ]);
  });

  test("the digital human's own model and effort arrive; an explicit other model drops its effort", () => {
    const own = fakeEngine();
    expect(
      applyAutomationTarget({ workspaceProfile: "tuned" }, own.engine, readProfile).selection,
    ).toEqual({ model: "conn-b", effort: "high" });
    expect(own.switches).toEqual([{ key: "conn-b", opts: { persist: false, effort: "high" } }]);
    const other = fakeEngine();
    applyAutomationTarget(
      { workspaceProfile: "tuned", modelKey: "conn-a" },
      other.engine,
      readProfile,
    );
    expect(other.switches).toEqual([{ key: "conn-a", opts: { persist: false } }]);
  });

  test("unusable targets refuse this run with a reason and never switch to anything", () => {
    const cases: Array<[Target, string, string?]> = [
      [{ workspaceProfile: "deleted" }, "deleted"],
      [{ modelKey: "claude-code/sonnet" }, "claude-code"],
      [{ workspaceProfile: "outside" }, "claude-code"],
      [{ modelKey: "conn-gone" }, "conn-gone"],
      [{ workspaceProfile: "tuned" }, "effort high unsupported", "effort high unsupported"],
    ];
    for (const [target, mention, failSwitch] of cases) {
      const { engine, switches } = fakeEngine(failSwitch);
      let refusal: unknown;
      try {
        applyAutomationTarget(target, engine, readProfile);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(AutomationTargetBlockedError);
      expect((refusal as AutomationTargetBlockedError).code).toBe(AUTOMATION_TARGET_BLOCKED);
      expect((refusal as Error).message).toContain(mention);
      expect(switches).toEqual([]);
    }
  });
});

describe("Host scheduler: pre-dispatch refusal before any worker starts", () => {
  async function dispatch(job: Partial<CronJob>) {
    const storageChannel = new MessageChannel();
    const nativeChannel = new MessageChannel();
    const runs: CronJob[] = [];
    const nativeCalls: string[] = [];
    const scheduler = new HostScheduler(
      storageChannel.port1,
      {
        run: async (admitted) => {
          runs.push(admitted);
          return { text: "ran", reason: "done" };
        },
      },
      [],
      undefined,
      readProfile,
    );
    const storage = new CronPeer(nodeCronPort(storageChannel.port2), async () => undefined);
    const native = new CronPeer(nodeCronPort(nativeChannel.port2), async (method) => {
      nativeCalls.push(method);
      return undefined;
    });
    scheduler.bind(nodeCronPort(nativeChannel.port1), "");
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      const reply = await storage
        .call<CronRunResult>("execute", {
          id: "job-1",
          name: "job",
          enabled: true,
          schedule: "1h",
          prompt: "p",
          runCount: 0,
          createdAt: 1,
          ...job,
        })
        .then(
          (result): { result?: CronRunResult; error?: Error } => ({ result }),
          (error: Error): { result?: CronRunResult; error?: Error } => ({ error }),
        );
      return { ...reply, runs, nativeCalls };
    } finally {
      await scheduler.close();
      storage.close();
      native.close();
    }
  }

  test("valid combinations reach the worker once with their fields intact", async () => {
    for (const [, target] of COMBINATIONS) {
      const { result, runs } = await dispatch(target);
      expect(result).toEqual({ text: "ran", reason: "done" });
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ id: "job-1", ...target });
    }
  });

  test("a deleted digital human or an external base that cannot be held read-only is refused with zero dispatches", async () => {
    for (const [target, mention] of [
      [{ workspaceProfile: "deleted" }, "deleted"],
      [{ modelKey: "claude-code/sonnet" }, "claude-code"],
      [{ modelKey: "codex/gpt", permissionLevel: "workspace-write" as const }, "只支持只读"],
    ] as const) {
      const { result, error, runs, nativeCalls } = await dispatch(target);
      // A refusal of this run only: no permanent `stop` result reaches the store.
      expect(result).toBeUndefined();
      expect(error?.message).toContain(mention);
      expect(runs).toHaveLength(0);
      expect(nativeCalls).not.toContain("execute");
    }
  });
});

describe("Host scheduler: an external target goes to Main's formal external entry", () => {
  test("a read-only Codex target reaches Main's execute and never a worker Engine", async () => {
    const storageChannel = new MessageChannel();
    const nativeChannel = new MessageChannel();
    const runs: CronJob[] = [];
    const nativeJobs: CronJob[] = [];
    const scheduler = new HostScheduler(
      storageChannel.port1,
      {
        run: async (admitted) => {
          runs.push(admitted);
          return { text: "ran", reason: "done" };
        },
      },
      [],
      undefined,
      readProfile,
    );
    const storage = new CronPeer(nodeCronPort(storageChannel.port2), async () => undefined);
    const native = new CronPeer(nodeCronPort(nativeChannel.port2), async (method, input) => {
      if (method === "execute") nativeJobs.push(input as CronJob);
      return { text: "external done", reason: "completed" };
    });
    scheduler.bind(nodeCronPort(nativeChannel.port1), "");
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      const result = await storage.call<CronRunResult>("execute", {
        id: "job-x",
        name: "job",
        enabled: true,
        schedule: "1h",
        prompt: "p",
        runCount: 0,
        createdAt: 1,
        modelKey: "codex/gpt",
      });
      expect(result).toEqual({ text: "external done", reason: "completed" });
      expect(runs).toHaveLength(0);
      expect(nativeJobs).toHaveLength(1);
      expect(nativeJobs[0]).toMatchObject({ id: "job-x", modelKey: "codex/gpt" });
    } finally {
      await scheduler.close();
      storage.close();
      native.close();
    }
  });
});

function resumeSetup(
  target: Target & { permissionLevel?: CronJob["permissionLevel"] },
  state: Record<string, unknown> | undefined,
  options: { withTargetCheck?: boolean } = {},
) {
  const calls: HostSessionInput[] = [];
  const bridge: AutomationResumeBridge = {
    requestWorker: async () => {
      throw Error("only a stop goes to the worker directly");
    },
  };
  const host: AutomationHostInputs = {
    async run(input) {
      calls.push(input);
      return { status: "ended", text: "resumed", reason: "completed" };
    },
    withdraw: async () => false,
    archived: async () => false,
  };
  const deps: ResumeTargetDeps = {
    readState: (id) => (id === "s-bound" ? state : undefined),
    describeModel: (key) =>
      key === "conn-a" ? { model: "model-a", provider: "openai" } : undefined,
    readProfile,
  };
  const scheduler = new CronScheduler();
  const events: CronJobLifecycleEvent[] = [];
  scheduler.setJobEventListener((event) => events.push(event));
  bindCronToEngine(
    scheduler,
    makeCronRunnerWithResume(
      async () => {
        throw new Error("a resume job must not run headless");
      },
      createAutomationResumeTurn({
        bridge: () => bridge,
        host,
        notifyMissingTarget: async () => {},
        ...(options.withTargetCheck === false
          ? {}
          : { resumeTarget: (job: CronJob) => automationResumeTarget(job, deps) }),
      }),
      async () => ({ ok: true, authority: { cwd: "/fixture", projectId: "p", rootId: "r" } }),
    ),
  );
  const job = scheduler.create("续接任务", "1h", "check the build", {
    cwd: "/fixture",
    projectId: "p",
    rootId: "r",
    resumeSessionId: "s-bound",
    ...target,
  });
  return { scheduler, events, job, calls };
}

const BOUND_STATE = {
  cwd: "/fixture",
  model: "model-a",
  provider: "openai",
  profileChoice: { kind: "profile", name: "reviewer" },
};

describe("resume task: target checked against the Session before admission", () => {
  test("all four schedules are unattended Host input and bound targets resume read-only", async () => {
    const seen: Array<{ label: string; input?: HostSessionInput; events: string[] }> = [];
    for (const [label, target] of COMBINATIONS) {
      const { scheduler, events, job, calls } = resumeSetup(target, BOUND_STATE);
      expect(scheduler.runNow(job.id)).toBe(true);
      await tick();
      expect(calls).toHaveLength(1);
      seen.push({ label, input: calls[0], events: events.map((event) => event.type) });
      scheduler.stopAll();
    }
    for (const entry of seen) expect(entry.events).toEqual(["job_start", "job_end"]);
    // The queue keeps an automation's shells in the foreground by its source.
    expect(seen[0]!.input).toHaveProperty("source", "automation");
    expect(seen[0]!.input).not.toHaveProperty("permissionCeiling");
    for (const entry of seen.slice(1))
      expect(entry.input).toMatchObject({
        source: "automation",
        sessionId: "s-bound",
        permissionCeiling: "plan",
      });
  });

  test("a different digital human or model on the Session refuses this run with a rebind-or-new prompt, zero turns, task kept", async () => {
    const conflicts: Array<[Target, Record<string, unknown> | undefined]> = [
      [{ workspaceProfile: "reviewer" }, { ...BOUND_STATE, profileChoice: { kind: "none" } }],
      [{ modelKey: "conn-a" }, { ...BOUND_STATE, model: "model-z" }],
      [{ modelKey: "conn-a" }, { ...BOUND_STATE, modelConnectionId: "conn-b" }],
      [{ workspaceProfile: "reviewer" }, undefined],
    ];
    for (const [target, state] of conflicts) {
      const { scheduler, events, job, calls } = resumeSetup(target, state);
      scheduler.runNow(job.id);
      await tick();
      expect(calls).toEqual([]);
      expect(events.map((event) => event.type)).toEqual(["job_start", "job_error"]);
      const refused = events[1] as { error?: string };
      expect(refused.error).toContain("改绑");
      // Not a permanent termination: the definition, its Session and its schedule stay.
      const kept = scheduler.get(job.id);
      expect(kept?.enabled).toBe(true);
      expect(kept?.disabledReason).toBeUndefined();
      expect(kept?.resumeSessionId).toBe("s-bound");
      // The next trigger decides again and is refused again, still without a turn.
      expect(scheduler.runNow(job.id)).toBe(true);
      await tick();
      expect(calls).toEqual([]);
      expect(events.map((event) => event.type)).toEqual([
        "job_start",
        "job_error",
        "job_start",
        "job_error",
      ]);
      scheduler.stopAll();
    }
  });

  test("a task that cannot be held to its tier, or a Host that cannot check, is refused before dispatch", async () => {
    for (const [target, withTargetCheck] of [
      [{ workspaceProfile: "reviewer", permissionLevel: "workspace-write" }, true],
      [{ workspaceProfile: "reviewer" }, false],
    ] as const) {
      const { scheduler, events, job, calls } = resumeSetup(target, BOUND_STATE, {
        withTargetCheck,
      });
      scheduler.runNow(job.id);
      await tick();
      expect(calls).toEqual([]);
      expect(events.map((event) => event.type)).toEqual(["job_start", "job_error"]);
      expect(scheduler.get(job.id)?.enabled).toBe(true);
      scheduler.stopAll();
    }
  });

  test("full permission keeps the Session's own decisions; a recorded connection must match exactly", async () => {
    const { scheduler, job, calls } = resumeSetup(
      { modelKey: "conn-b", permissionLevel: "full" },
      { ...BOUND_STATE, modelConnectionId: "conn-b" },
    );
    scheduler.runNow(job.id);
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("permissionCeiling");
    scheduler.stopAll();
  });

  test("a legacy resume without the new fields needs no target check at all", async () => {
    const { scheduler, events, job, calls } = resumeSetup({}, undefined, {
      withTargetCheck: false,
    });
    scheduler.runNow(job.id);
    await tick();
    expect(calls).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_end"]);
    scheduler.stopAll();
  });
});
