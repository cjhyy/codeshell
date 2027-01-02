import { describe, expect, test } from "bun:test";
import {
  bindCronToEngine,
  CronScheduler,
  type CronJobLifecycleEvent,
} from "@cjhyy/code-shell-core/internal";
import { ErrorCodes } from "@cjhyy/code-shell-core";
import { makeCronRunnerWithResume } from "./automation-host.js";
import { automationLifecycleNotification } from "./automation-notification.js";
import { AUTOMATION_ARCHIVED_SESSION_REASON } from "./automation-authority.js";
import type { HostInputOutcome, HostSessionInput } from "./desktop-host/bound-session-inputs.js";
import {
  createAutomationResumeTurn,
  type AutomationHostInputs,
  type AutomationResumeBridge,
} from "./automation-resume-turn.js";

type Outcome = HostInputOutcome;
type Call = { method: string; params: Record<string, unknown> };

/** The Host's queue, and the worker that a stop of the started turn goes to. */
function fakeHost(
  answer: (input: HostSessionInput) => Promise<Outcome>,
  options: { waiting?: boolean; archived?: boolean; cancel?: () => void } = {},
) {
  const sent: HostSessionInput[] = [];
  const calls: Call[] = [];
  const bridge: AutomationResumeBridge = {
    requestWorker: async (method, params) => {
      calls.push({ method, params });
      options.cancel?.();
      return { ok: true, result: { cancelled: true } };
    },
  };
  const host: AutomationHostInputs = {
    run(input) {
      sent.push(input);
      return answer(input);
    },
    async withdraw() {
      if (options.waiting) options.cancel?.();
      return options.waiting === true;
    },
    archived: async () => options.archived === true,
  };
  return { bridge, host, sent, calls };
}

function setup({ bridge, host }: Pick<ReturnType<typeof fakeHost>, "bridge" | "host">) {
  const scheduler = new CronScheduler();
  const events: CronJobLifecycleEvent[] = [];
  scheduler.setJobEventListener((event) => events.push(event));
  const missing: unknown[] = [];
  bindCronToEngine(
    scheduler,
    makeCronRunnerWithResume(
      async () => {
        throw new Error("a resume job must not run headless");
      },
      createAutomationResumeTurn({
        bridge: () => bridge,
        host,
        notifyMissingTarget: async (job) => {
          missing.push(job);
        },
      }),
      async () => ({ ok: true, authority: { cwd: "/fixture", projectId: "p", rootId: "r" } }),
    ),
  );
  const job = scheduler.create("续接任务", "1h", "check the build", {
    cwd: "/fixture",
    projectId: "p",
    rootId: "r",
    resumeSessionId: "s-bound",
  });
  return { scheduler, events, job, missing };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function once(
  outcome: Outcome,
  options?: Parameters<typeof fakeHost>[1],
): Promise<ReturnType<typeof setup> & { sent: HostSessionInput[] }> {
  const fake = fakeHost(async () => outcome, options);
  const made = setup(fake);
  expect(made.scheduler.runNow(made.job.id)).toBe(true);
  await tick();
  made.scheduler.stopAll();
  return { ...made, sent: fake.sent };
}

describe("automation resume turn", () => {
  test.each<[string, Outcome, string]>([
    ["a worker rejection", { status: "failed", message: "no model" }, "no model"],
    ["an outcome nobody can confirm", { status: "unconfirmed" }, "不会自动重发"],
  ])("%s is reported as a failure, not a completion", async (_name, outcome, reason) => {
    const { events, sent } = await once(outcome);
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_error"]);
    const notification = automationLifecycleNotification(events[1]!);
    expect(notification?.type).toBe("automation.failed");
    expect(notification?.text).toContain(reason);
    expect(sent).toHaveLength(1);
  });

  test("a long accepted turn keeps the job running so it cannot be queued again", async () => {
    const gate = Promise.withResolvers<Outcome>();
    const fake = fakeHost(() => gate.promise);
    const { scheduler, events, job } = setup(fake);
    expect(scheduler.runNow(job.id)).toBe(true);
    await tick();
    expect(fake.sent).toEqual([
      {
        source: "automation",
        sessionId: "s-bound",
        text: "check the build",
        clientMessageId: expect.stringContaining(`automation:${job.id}:`),
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events.map((event) => event.type)).toEqual(["job_start"]);
    scheduler.runNow(job.id);
    await tick();
    expect(fake.sent).toHaveLength(1);
    expect(job.runCount).toBe(1);
    gate.resolve({ status: "ended", text: "done", reason: "completed" });
    await tick();
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_end"]);
    scheduler.stopAll();
  });

  test("a held queue leaves the job on and says why this run did not happen", async () => {
    const { events, scheduler, job } = await once({ status: "skipped", message: "队列已暂停" });
    expect(events.at(-1)).toMatchObject({ type: "job_stopped", reason: "队列已暂停" });
    expect(scheduler.get(job.id)?.enabled).toBe(true);
  });

  test.each<[string, Outcome]>([
    ["before it was sent", { status: "unavailable" }],
    ["by the worker", { status: "failed", code: ErrorCodes.SessionNotFound, message: "gone" }],
  ])("a deleted conversation, found %s, stops the job", async (_name, outcome) => {
    const { scheduler, events, job, missing } = await once(outcome);
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_stopped"]);
    expect(missing).toHaveLength(1);
    expect(scheduler.get(job.id)?.enabled).toBe(false);
  });

  test.each<[string, Outcome]>([
    ["before it was sent", { status: "unavailable" }],
    ["by the worker", { status: "failed", code: ErrorCodes.SessionArchived, message: "archived" }],
  ])("an archived conversation, found %s, stops the job", async (_name, outcome) => {
    const { scheduler, events, job, missing } = await once(outcome, { archived: true });
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_stopped"]);
    expect(scheduler.get(job.id)).toMatchObject({
      enabled: false,
      disabledReason: AUTOMATION_ARCHIVED_SESSION_REASON,
      resumeSessionId: "s-bound",
    });
    expect(missing).toEqual([]);
  });

  test.each([true, false])("aborting the scheduler run (still waiting: %p)", async (waiting) => {
    const gate = Promise.withResolvers<Outcome>();
    const fake = fakeHost(() => gate.promise, {
      waiting,
      cancel: () =>
        gate.resolve(
          waiting ? { status: "withdrawn" } : { status: "ended", reason: "aborted_streaming" },
        ),
    });
    const { scheduler, events, job } = setup(fake);
    scheduler.runNow(job.id);
    await tick();
    expect(await scheduler.abort(job.id)).toBe(true);
    // Only a turn that started is stopped, and only that one.
    expect(fake.calls).toEqual(
      waiting
        ? []
        : [
            {
              method: "agent/cancel",
              params: {
                sessionId: "s-bound",
                expectedClientMessageId: fake.sent[0]!.clientMessageId,
                withdrawInput: true,
              },
            },
          ],
    );
    expect(events.map((event) => event.type)).toEqual(["job_start", "job_cancelled"]);
    scheduler.stopAll();
  });
});

test("a scheduled continuation carries its occurrence, its ceiling and its pinned model", async () => {
  const fake = fakeHost(async () => ({ status: "ended", reason: "completed" }));
  const resume = createAutomationResumeTurn({
    bridge: () => fake.bridge,
    host: fake.host,
    notifyMissingTarget: async () => {},
    resumeTarget: () => ({ kind: "bound", permissionCeiling: "plan" }),
  });
  const job = { id: "j", createdAt: 12, runCount: 3, modelKey: "work" };
  await resume("s", "continue", undefined, job as never);
  expect(fake.sent).toEqual([
    {
      source: "automation",
      sessionId: "s",
      text: "continue",
      clientMessageId: "automation:j:12:3",
      permissionCeiling: "plan",
      modelPin: "work",
    },
  ]);
});
