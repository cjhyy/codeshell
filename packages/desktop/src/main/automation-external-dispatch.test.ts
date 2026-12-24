import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@cjhyy/code-shell-core";
import type { CronJob } from "@cjhyy/code-shell-core/internal";
import {
  AutomationTargetBlockedError,
  planAutomationNewSession,
  planAutomationResume,
  type ResumeSessionBinding,
} from "../shared/automation-dispatch.js";
import type { AutomationProfileView } from "../shared/automation-target.js";
import { createExternalRuntimeHostSubmission } from "./external-runtime-host-submission.js";
import type { DesktopExternalRuntimeTurnInput } from "./external-runtime-service.js";
import type { ExternalRuntimeSubmissionHooks } from "./external-runtime-main-callbacks.js";
import type { ExternalRuntimeTurnOutcome } from "./external-runtime-state.js";
import type {
  ExternalRuntimeControl,
  ExternalRuntimeControlStartRequest,
} from "./external-runtime-control.js";
import {
  AUTOMATION_READ_ONLY_TOOLS,
  ExternalRuntimeToolPresets,
} from "./external-runtime-tool-presets.js";
import { prepareExternalRuntimeApprovals } from "./external-runtime-native-approvals.js";
import type { ExternalNativeRuntimePolicy } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import {
  createExternalRuntimeToolSurface,
  externalRuntimePermissionPolicy,
} from "./external-runtime-tool-profile.js";
import {
  automationOccurrenceId,
  createAutomationResumeTurn,
  type AutomationExternalResume,
} from "./automation-resume-turn.js";
import {
  automationExternalSessionId,
  createAutomationExternalRun,
} from "./automation-external-run.js";

const PROFILES: Record<string, AutomationProfileView> = {
  reviewer: { name: "reviewer" },
  coder: { name: "coder", runtime: { id: "codex", model: "gpt-5" } },
  vague: { name: "vague", runtime: { id: "codex" } },
  eager: { name: "eager", runtime: { id: "codex", model: "gpt-5", effort: "high" } },
  claude: { name: "claude", runtime: { id: "claude-code", model: "sonnet" } },
};
const readProfile = (name: string) => PROFILES[name];
type Target = Pick<CronJob, "workspaceProfile" | "modelKey" | "permissionLevel">;

function job(extra: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-1",
    name: "nightly",
    schedule: "1h",
    prompt: "summarize the open issues",
    enabled: true,
    runCount: 3,
    createdAt: 11,
    ...extra,
  };
}

describe("planner: new-Session external targets", () => {
  test("a read-only Codex target is planned for the external entry with its digital human", () => {
    expect(
      planAutomationNewSession({ modelKey: "codex/gpt-5" }, readProfile, [], ["codex"]),
    ).toEqual({ kind: "external", modelKey: "codex/gpt-5" });
    // A digital human whose approved base is Codex with an exact model.
    expect(
      planAutomationNewSession({ workspaceProfile: "coder" }, readProfile, [], ["codex"]),
    ).toEqual({ kind: "external", modelKey: "codex/gpt-5", profileName: "coder" });
    // The Host's pre-dispatch check (no flags known) plans the same; Main re-checks with flags.
    expect(planAutomationNewSession({ modelKey: "codex/gpt-5" }, readProfile)).toMatchObject({
      kind: "external",
    });
  });

  test("each unsupported capability is refused before any send with its own reason", () => {
    const cases: Array<[Target, string, readonly string[] | undefined]> = [
      [{ modelKey: "claude-code/sonnet" }, "claude-code", ["codex"]],
      [{ workspaceProfile: "claude" }, "claude-code", ["codex"]],
      [{ modelKey: "external-runtime/acp/local/" }, "local", ["codex"]],
      [{ modelKey: "codex/gpt-5" }, "没有启用", []],
      [{ modelKey: "codex/gpt-5", permissionLevel: "workspace-write" }, "只支持只读", ["codex"]],
      [{ modelKey: "codex/gpt-5", permissionLevel: "full" }, "只支持只读", ["codex"]],
      [{ workspaceProfile: "eager" }, "推理强度", ["codex"]],
      [{ workspaceProfile: "vague" }, "没有指定可直接启动的模型", ["codex"]],
    ];
    for (const [target, mention, approved] of cases) {
      const plan = planAutomationNewSession(target, readProfile, [], approved);
      expect(plan.kind).toBe("blocked");
      expect((plan as { reason: string }).reason).toContain(mention);
    }
  });

  test("native targets and fieldless tasks keep their previous plans", () => {
    expect(planAutomationNewSession({}, readProfile, [], [])).toEqual({ kind: "legacy" });
    expect(planAutomationNewSession({ modelKey: "conn-a" }, readProfile, ["conn-a"], [])).toEqual({
      kind: "native",
      modelKey: "conn-a",
    });
  });
});

describe("planner: resume of a Session that runs on an external runtime", () => {
  const codexSession: ResumeSessionBinding = {
    profileName: "reviewer",
    externalModelKey: "codex/gpt-5",
    modelMatches: () => false,
  };

  test("a task without target fields keeps the old resume untouched", () => {
    expect(planAutomationResume({}, codexSession, readProfile)).toEqual({ kind: "legacy" });
  });

  test("a matching target goes to the external entry; nothing is switched to native", () => {
    expect(
      planAutomationResume({ workspaceProfile: "reviewer" }, codexSession, readProfile),
    ).toEqual({ kind: "external", modelKey: "codex/gpt-5" });
    expect(planAutomationResume({ modelKey: "codex/gpt-5" }, codexSession, readProfile)).toEqual({
      kind: "external",
      modelKey: "codex/gpt-5",
    });
  });

  test("mismatch, a base that cannot be held read-only, or a write tier refuses this run", () => {
    const cases: Array<[Target, ResumeSessionBinding, string]> = [
      [{ modelKey: "codex/o4" }, codexSession, "codex/gpt-5"],
      [{ modelKey: "conn-a" }, codexSession, "codex/gpt-5"],
      [{ workspaceProfile: "coder" }, codexSession, "coder"],
      [
        { workspaceProfile: "reviewer" },
        { ...codexSession, externalModelKey: "claude-code/sonnet" },
        "claude-code",
      ],
      [{ workspaceProfile: "reviewer", permissionLevel: "full" }, codexSession, "只支持只读"],
      // A native Session never gets an external key's turn.
      [
        { modelKey: "codex/gpt-5" },
        { profileName: "reviewer", modelMatches: () => true },
        "CodeShell",
      ],
    ];
    for (const [target, session, mention] of cases) {
      const plan = planAutomationResume(target, session, readProfile);
      expect(plan.kind).toBe("blocked");
      expect((plan as { reason: string }).reason).toContain(mention);
    }
  });
});

describe("the read-only preset: actual tool surface and permission policy", () => {
  const presets = new ExternalRuntimeToolPresets();
  const profile = presets.profile("s-1", { preset: "automation-read-only" })!;

  test("only Host read tools; not a Pet or Mimi profile", () => {
    expect(profile.catalog.map((tool) => tool.definition.name).sort()).toEqual(
      [...AUTOMATION_READ_ONLY_TOOLS].sort(),
    );
    expect(profile.readOnly).toBe(true);
    expect(profile.mimiHost).toBeUndefined();
    expect(profile.sessionKind).toBeUndefined();
    expect(profile.visibility()).toEqual({});
  });

  test("the surface exposes exactly those tools: no Agent, Bash, Write or question tool", () => {
    const surface = createExternalRuntimeToolSurface({
      toolProfile: profile,
      hostToolsEnabled: true,
      planMode: true,
      sessionId: "s-1",
      createMainToolDispatch: (() => {
        throw new Error("a preset never delegates Main tools");
      }) as never,
      mainToolBindings: {} as never,
      captureMainToolAuthority: () => () => true,
      mimiHost: () => {
        throw new Error("a preset without mimiHost never asks for one");
      },
      readGoal: () => undefined,
      assertActive: () => {},
    });
    expect([...surface.exposure.toolNames].sort()).toEqual([...AUTOMATION_READ_ONLY_TOOLS].sort());
    for (const name of ["Agent", "Bash", "Write", "Edit", "AskUserQuestion", "TaskCreate"])
      expect(surface.registry.getTool(name)).toBeUndefined();
    expect(surface.mimiTools).toEqual([]);
    expect(surface.goalToolsAvailable).toBe(false);
  });

  test("the start policy is a read-only sandbox that never asks for approval", () => {
    expect(
      externalRuntimePermissionPolicy({
        planMode: true,
        permissionMode: "dontAsk",
        toolProfile: profile,
      }),
    ).toEqual({
      fullAccess: false,
      hostPermissionMode: "default",
      sandbox: "read-only",
      approvalPolicy: "never",
    });
  });

  test("native approvals: nothing can prompt, and the runtime is told it is restricted", async () => {
    const offers: unknown[] = [];
    const asked: string[] = [];
    const { toolApprovalBackend } = await prepareExternalRuntimeApprovals({
      request: { sessionId: "s-1", permissionMode: "dontAsk", planMode: true },
      fullAccess: false,
      restricted: true,
      // Even when the Host could ask a person, an unattended turn never does.
      requestApproval: async (sessionId) => {
        asked.push(sessionId);
        return { approved: true } as never;
      },
      policy: {
        offer: async (request: unknown) => {
          offers.push(request);
          return undefined;
        },
      } as unknown as ExternalNativeRuntimePolicy,
      featureFlags: () => ({}),
    });
    expect(toolApprovalBackend).toBeUndefined();
    expect(offers).toEqual([
      {
        sessionId: "s-1",
        restricted: true,
        planMode: true,
        permissionMode: "dontAsk",
        canPrompt: false,
      },
    ]);
    expect(asked).toEqual([]);
  });

  test("a preset without Host tools is refused, never run with the runtime's own tools", () => {
    expect(() =>
      createExternalRuntimeToolSurface({
        toolProfile: profile,
        hostToolsEnabled: false,
        planMode: true,
        sessionId: "s-1",
        createMainToolDispatch: (() => undefined) as never,
        mainToolBindings: {} as never,
        captureMainToolAuthority: () => () => true,
        mimiHost: () => undefined,
        readGoal: () => undefined,
        assertActive: () => {},
      }),
    ).toThrow("external_host_tools");
  });
});

// ── The formal start entry with a synthetic in-memory control (no process) ──

let storage: string;
beforeEach(() => {
  storage = mkdtempSync(join(tmpdir(), "codeshell-automation-external-"));
});
afterEach(() => {
  rmSync(storage, { recursive: true, force: true });
});

function control(options: { prior?: ExternalRuntimeTurnOutcome } = {}) {
  const sessions = new SessionManager(storage);
  const starts: ExternalRuntimeControlStartRequest[] = [];
  const sends: Array<{
    input: DesktopExternalRuntimeTurnInput;
    hooks?: ExternalRuntimeSubmissionHooks;
  }> = [];
  const interrupts: string[] = [];
  const completion = Promise.withResolvers<ExternalRuntimeTurnOutcome>();
  const sent = Promise.withResolvers<void>();
  const fake = {
    epoch: 1,
    lookupSubmission: async () => options.prior,
    prepareSubmission: async (request: ExternalRuntimeControlStartRequest) => {
      starts.push(request);
      await request.authorize?.();
      return { started: {} };
    },
    send: (
      _sessionId: string,
      input: DesktopExternalRuntimeTurnInput,
      _owner?: number,
      _goal?: unknown,
      hooks?: ExternalRuntimeSubmissionHooks,
    ) => {
      sends.push({ input, hooks });
      sent.resolve();
      return completion.promise;
    },
    stop: async () => undefined,
    interrupt: async (sessionId: string) => {
      interrupts.push(sessionId);
    },
  };
  const submit = createExternalRuntimeHostSubmission({
    sessions,
    control: () => fake as unknown as ExternalRuntimeControl,
    mirror: { hasSession: () => false, isSessionRunning: () => false },
    ownerWindow: () => undefined,
    initialContext: async () => undefined,
    resolveStartWorkspace: async (_sessionId, requestedCwd) => ({
      cwd: String(requestedCwd),
      mainRoot: String(requestedCwd),
      assertStartAuthority: () => {},
    }),
  });
  return { submit, sessions, starts, sends, interrupts, completion, sent: sent.promise };
}

function persistExternalSession(sessions: SessionManager, sessionId: string) {
  sessions.create("/authorized/project", "codex/gpt-5", "codex", sessionId);
}

describe("formal external entry: start arguments, completion, cancellation and replay", () => {
  test("a resumed turn starts held to read-only and settles only with the turn's own result", async () => {
    const c = control();
    persistExternalSession(c.sessions, "s-ext");
    const accepted: string[] = [];
    let settled = false;
    const running = c.submit
      .runAutomation({
        sessionId: "s-ext",
        text: "summarize",
        clientMessageId: "automation:job-1:11:3",
        modelKey: "codex/gpt-5",
        onAccepted: () => accepted.push("accepted"),
      })
      .then((result) => {
        settled = true;
        return result;
      });
    await c.sent;
    expect(c.starts).toHaveLength(1);
    expect(c.starts[0]).toMatchObject({
      sessionId: "s-ext",
      kind: "codex",
      modelKey: "codex/gpt-5",
      planMode: true,
      permissionMode: "dontAsk",
      toolProfile: { preset: "automation-read-only" },
    });
    expect(c.starts[0]).not.toHaveProperty("ownerWebContentsId");
    expect(c.starts[0]).not.toHaveProperty("profileChoice");
    expect(c.sends[0]!.input).toMatchObject({
      text: "summarize",
      displayText: "summarize",
      clientMessageId: "automation:job-1:11:3",
      modelTraceSource: "automation-external",
    });
    await c.sends[0]!.hooks!.beforeInput();
    c.sends[0]!.hooks!.accepted();
    await Promise.resolve();
    // Accepted is not finished: the scheduler's run covers the whole turn.
    expect(accepted).toEqual(["accepted"]);
    expect(settled).toBe(false);
    c.completion.resolve({ ok: true, reason: "completed", streamed: true, text: "3 open issues" });
    expect(await running).toEqual({ ok: true, message: "3 open issues" });
  });

  test("cancelling the scheduled run interrupts the admitted turn", async () => {
    const c = control();
    persistExternalSession(c.sessions, "s-ext");
    const abort = new AbortController();
    const running = c.submit.runAutomation({
      sessionId: "s-ext",
      text: "summarize",
      clientMessageId: "automation:job-1:11:4",
      modelKey: "codex/gpt-5",
      signal: abort.signal,
    });
    await c.sent;
    abort.abort();
    await Promise.resolve();
    expect(c.interrupts).toEqual(["s-ext"]);
    c.completion.resolve({ ok: false, reason: "aborted_streaming", streamed: true });
    expect((await running).ok).toBe(false);
  });

  test("a replayed occurrence returns its recorded receipt and sends nothing", async () => {
    const receipt = { operationId: "automation:job-1:11:3", phase: "delivered" };
    const c = control({
      prior: { ok: true, reason: "completed", streamed: true, receipt } as never,
    });
    persistExternalSession(c.sessions, "s-ext");
    const result = await c.submit.runAutomation({
      sessionId: "s-ext",
      text: "summarize",
      clientMessageId: "automation:job-1:11:3",
      modelKey: "codex/gpt-5",
    });
    expect(result as unknown).toEqual({ ok: true, receipt });
    expect(c.starts).toEqual([]);
    expect(c.sends).toEqual([]);
  });

  test("a new Session starts in the authorized project with the task's digital human", async () => {
    const c = control();
    const running = c.submit.runAutomation({
      sessionId: "automation-new",
      text: "summarize",
      clientMessageId: "automation:job-1:11:3",
      modelKey: "codex/gpt-5",
      newSession: { cwd: "/authorized/project", profileName: "coder" },
    });
    await c.sent;
    expect(c.starts[0]).toMatchObject({
      sessionId: "automation-new",
      cwd: "/authorized/project",
      mainRoot: "/authorized/project",
      profileChoice: { kind: "profile", name: "coder" },
      toolProfile: { preset: "automation-read-only" },
      planMode: true,
      permissionMode: "dontAsk",
    });
    c.completion.resolve({ ok: true, reason: "completed", streamed: true });
    expect((await running).ok).toBe(true);
  });

  test("a missing Session is not created by a resumed task", async () => {
    const c = control();
    const result = await c.submit.runAutomation({
      sessionId: "s-gone",
      text: "summarize",
      clientMessageId: "automation:job-1:11:3",
      modelKey: "codex/gpt-5",
    });
    expect(result.ok).toBe(false);
    expect(c.starts).toEqual([]);
  });

  test("other callers keep acceptance-time settlement and no preset", async () => {
    const c = control();
    persistExternalSession(c.sessions, "s-ext");
    const running = c.submit.run({
      sessionId: "s-ext",
      task: "hello",
      clientMessageId: "im-work:1",
      requireExisting: true,
    });
    await c.sent;
    expect(c.starts[0]).not.toHaveProperty("toolProfile");
    expect(c.sends[0]!.input.modelTraceSource).toBe("im-work-external");
    await c.sends[0]!.hooks!.beforeInput();
    c.sends[0]!.hooks!.accepted();
    expect(await running).toEqual({ ok: true });
    c.completion.resolve({ ok: true, reason: "completed", streamed: true });
  });
});

describe("scheduled paths into the external entry", () => {
  function port(outcome: Awaited<ReturnType<AutomationExternalResume["runAutomation"]>>) {
    const calls: Parameters<AutomationExternalResume["runAutomation"]>[0][] = [];
    const external: AutomationExternalResume = {
      runAutomation: async (input) => {
        calls.push(input);
        input.onAccepted?.();
        return outcome;
      },
    };
    return { external, calls };
  }

  test("resume: one occurrence id per trigger, no worker turn, result mapped", async () => {
    const { external, calls } = port({ ok: true, message: "done" });
    const workerCalls: string[] = [];
    const turn = createAutomationResumeTurn({
      bridge: () => ({
        requestWorker: async (method) => {
          workerCalls.push(method);
          return { ok: true, result: {} };
        },
      }),
      notifyMissingTarget: async () => {},
      resumeTarget: () => ({ kind: "external", modelKey: "codex/gpt-5" }),
      external,
    });
    const scheduled = job({ resumeSessionId: "s-ext", workspaceProfile: "reviewer" });
    expect(await turn("s-ext", scheduled.prompt, undefined, scheduled)).toEqual({
      text: "done",
      reason: "completed",
    });
    expect(workerCalls).toEqual([]);
    expect(calls[0]).toMatchObject({
      sessionId: "s-ext",
      modelKey: "codex/gpt-5",
      clientMessageId: "automation:job-1:11:3",
    });
    expect(calls[0]).not.toHaveProperty("newSession");
    expect(automationOccurrenceId({ ...scheduled, runCount: 4 })).not.toBe(
      calls[0]!.clientMessageId,
    );
  });

  test("resume: an uncertain outcome fails the run and says it is not resent", async () => {
    const { external } = port({
      ok: false,
      message: "原消息已接纳，执行结果尚未确认。",
      uncertain: true,
    });
    const turn = createAutomationResumeTurn({
      bridge: () => ({ requestWorker: async () => ({ ok: true, result: {} }) }),
      notifyMissingTarget: async () => {},
      resumeTarget: () => ({ kind: "external", modelKey: "codex/gpt-5" }),
      external,
    });
    const scheduled = job({ resumeSessionId: "s-ext", modelKey: "codex/gpt-5" });
    await expect(turn("s-ext", "p", undefined, scheduled)).rejects.toThrow("不会自动重发");
  });

  test("resume: a Host without the external entry refuses this run, never a native turn", async () => {
    const workerCalls: string[] = [];
    const turn = createAutomationResumeTurn({
      bridge: () => ({
        requestWorker: async (method) => {
          workerCalls.push(method);
          return { ok: true, result: {} };
        },
      }),
      notifyMissingTarget: async () => {},
      resumeTarget: () => ({ kind: "external", modelKey: "codex/gpt-5" }),
    });
    const scheduled = job({ resumeSessionId: "s-ext", modelKey: "codex/gpt-5" });
    await expect(turn("s-ext", "p", undefined, scheduled)).rejects.toBeInstanceOf(
      AutomationTargetBlockedError,
    );
    expect(workerCalls).toEqual([]);
  });

  function newRun(
    external: AutomationExternalResume | undefined,
    options: { approved?: string[]; workspace?: { cwd: string } | null } = {},
  ) {
    const announced: unknown[] = [];
    const run = createAutomationExternalRun({
      external: () => external,
      readProfile,
      approvedRuntimes: () => options.approved ?? ["codex"],
      resolveWorkspace: async () =>
        options.workspace === undefined ? { cwd: "/authorized/project" } : options.workspace,
      announce: (meta) => announced.push(meta),
    });
    return { run, announced };
  }

  test("new Session: a stable per-occurrence Session, announced on acceptance with its task", async () => {
    const { external, calls } = port({ ok: true, message: "done" });
    const { run, announced } = newRun(external);
    const scheduled = job({ workspaceProfile: "coder" });
    expect(await run(scheduled)).toEqual({ text: "done", reason: "completed" });
    const occurrence = automationOccurrenceId(scheduled);
    expect(calls[0]).toMatchObject({
      sessionId: automationExternalSessionId(occurrence),
      clientMessageId: occurrence,
      modelKey: "codex/gpt-5",
      newSession: { cwd: "/authorized/project", profileName: "coder" },
    });
    expect(announced).toEqual([
      expect.objectContaining({
        sessionId: automationExternalSessionId(occurrence),
        cronJobId: "job-1",
        cwd: "/authorized/project",
        clientMessageId: occurrence,
      }),
    ]);
    // The same occurrence replays into the same Session; the next trigger gets a new one.
    await run(scheduled);
    expect(calls[1]!.sessionId).toBe(calls[0]!.sessionId);
    await run({ ...scheduled, runCount: 4 });
    expect(calls[2]!.sessionId).not.toBe(calls[0]!.sessionId);
  });

  test("new Session: re-checked before the start; a disabled runtime or lost project starts nothing", async () => {
    const { external, calls } = port({ ok: true });
    await expect(
      newRun(external, { approved: [] }).run(job({ modelKey: "codex/gpt-5" })),
    ).rejects.toThrow("没有启用");
    expect(
      await newRun(external, { workspace: null }).run(job({ modelKey: "codex/gpt-5" })),
    ).toEqual({
      text: "",
      reason: "workspace-unresolved",
      stop: { reason: "workspace-unresolved" },
    });
    await expect(newRun(undefined).run(job({ modelKey: "codex/gpt-5" }))).rejects.toBeInstanceOf(
      AutomationTargetBlockedError,
    );
    expect(calls).toEqual([]);
  });
});
