import { describe, expect, test } from "bun:test";
import type { PermissionMode } from "@cjhyy/code-shell-core";
import type { RunAdmission } from "@cjhyy/code-shell-host/session-v2";
import { prepareExternalRuntimeApprovals } from "./external-runtime-native-approvals.js";
import { externalRuntimePermissionPolicy } from "./external-runtime-tool-profile.js";
import { startExternalRendererSession } from "./external-runtime-renderer-start.js";
import type { ExternalNativeRuntimePolicy } from "../shared/external-runtime-native-policy.js";
import type { ExternalRuntimeControl } from "./external-runtime-control.js";
import type { AdmitRun } from "./run-admission-client.js";

/** The approval backend one runtime start gets, with a person who answers "yes". */
async function backendFor(permissionMode: PermissionMode | undefined, planMode = false) {
  const shown: string[] = [];
  const { fullAccess } = externalRuntimePermissionPolicy({ permissionMode, planMode });
  const { toolApprovalBackend } = await prepareExternalRuntimeApprovals({
    request: { sessionId: "s-1", permissionMode, planMode },
    fullAccess,
    restricted: false,
    requestApproval: async (_sessionId, approval) => {
      shown.push(approval.toolName);
      return { approved: true } as never;
    },
    policy: { offer: async () => undefined } as unknown as ExternalNativeRuntimePolicy,
    featureFlags: () => ({}),
  });
  return { backend: toolApprovalBackend, shown };
}
const write = { toolName: "Write", args: { file_path: "a.txt" } };

describe("B-19: an external run's requests are decided by what it really runs with", () => {
  // Nothing here reads a Session setting or anything a window shows: the
  // interface saying "full access" cannot reach this decision at all.
  for (const actual of ["default", "acceptEdits", undefined] as const)
    test(`a run that is really ${actual ?? "unset"} asks a person every time`, async () => {
      const { backend, shown } = await backendFor(actual);
      await backend!.requestApproval(write);
      await backend!.requestApproval(write);
      expect(shown).toEqual(["Write", "Write"]);
    });

  test("a plan-mode run asks a person and a dontAsk run cannot be answered by anyone", async () => {
    const plan = await backendFor("default", true);
    await plan.backend!.requestApproval(write);
    expect(plan.shown).toEqual(["Write"]);
    expect((await backendFor("dontAsk")).backend).toBeUndefined();
  });

  test("a run that really has full access is answered once, with no window involved", async () => {
    const { backend, shown } = await backendFor("bypassPermissions");
    expect(await backend!.requestApproval(write)).toEqual({ approved: true });
    expect(shown).toEqual([]);
  });

  test("two identical requests are settled one by one", async () => {
    const { backend } = await backendFor("bypassPermissions");
    const answers = await Promise.all([
      backend!.requestApproval(write),
      backend!.requestApproval(write),
    ]);
    expect(answers).toEqual([{ approved: true }, { approved: true }]);
    expect(answers[0]).not.toBe(answers[1]);
  });

  test("questions, forced reviews and withdrawn requests are never answered for the person", async () => {
    const { backend, shown } = await backendFor("bypassPermissions");
    await backend!.requestApproval({ toolName: "__ask_user__", args: { question: "Which?" } });
    await backend!.requestApproval(write, { requireExplicitApproval: true } as never);
    const withdrawn = new AbortController();
    withdrawn.abort();
    await backend!.requestApproval(write, { signal: withdrawn.signal });
    // Each one went to the person's channel, which applies its own withdrawal and timeout rules.
    expect(shown).toEqual(["__ask_user__", "Write", "Write"]);
  });

  test("with nobody to ask, a full-access run still refuses a forced review", async () => {
    const { toolApprovalBackend } = await prepareExternalRuntimeApprovals({
      request: { sessionId: "s-1", permissionMode: "bypassPermissions", planMode: false },
      fullAccess: true,
      restricted: false,
      policy: { offer: async () => undefined } as unknown as ExternalNativeRuntimePolicy,
      featureFlags: () => ({}),
    });
    expect(await toolApprovalBackend!.requestApproval(write)).toEqual({ approved: true });
    expect(
      await toolApprovalBackend!.requestApproval(write, { requireExplicitApproval: true } as never),
    ).toMatchObject({ approved: false });
  });
});

describe("external start takes permission and model from the Host", () => {
  const admission = (over: Partial<RunAdmission>): RunAdmission => ({
    permissionMode: "default",
    planMode: false,
    modelExplicit: true,
    model: "codex/gpt-6",
    settingsRevision: "r",
    ...over,
  });
  async function start(payload: Record<string, unknown>, decided: RunAdmission | Error) {
    const ensured: Array<Record<string, unknown>> = [];
    const asked: unknown[] = [];
    let checks = 0;
    const admitRun: AdmitRun = async (request) => {
      asked.push(request);
      if (decided instanceof Error) throw decided;
      return { admission: decided, assertCurrent: async () => void checks++ };
    };
    const control = {
      async ensure(request: Record<string, unknown> & { authorize(): Promise<void> }) {
        await request.authorize();
        ensured.push(request);
        return { kind: request.kind, tools: [] };
      },
    } as unknown as ExternalRuntimeControl;
    const result = startExternalRendererSession(
      control,
      { sessionId: "s-1", cwd: "/repo", ...payload },
      1,
      () => {},
      (async () => ({})) as never,
      (async () => ({ cwd: "/repo/wt", mainRoot: "/repo", assertStartAuthority() {} })) as never,
      admitRun,
    );
    return { result, ensured, asked, checks: () => checks };
  }

  test("the window's permission and model are only a request", async () => {
    const run = await start(
      { modelKey: "claude-code/sonnet", permissionMode: "bypassPermissions", planMode: false },
      admission({ permissionMode: "acceptEdits", planMode: true }),
    );
    await run.result;
    expect(run.asked).toEqual([
      {
        sessionId: "s-1",
        version: 2,
        requested: {
          permission: "bypassPermissions",
          model: "claude-code/sonnet",
          planMode: false,
        },
        created: { mainRoot: "/repo" },
      },
    ]);
    // The Session's own model picks the executor: Codex, not the Claude Code the window named.
    expect(run.ensured[0]).toMatchObject({
      kind: "codex",
      modelKey: "codex/gpt-6",
      model: "gpt-6",
      permissionMode: "acceptEdits",
      planMode: true,
    });
    // Checked again inside the start authority, right before the runtime starts.
    expect(run.checks()).toBe(1);
  });

  test("a trusted creation carries exactly the admitted choices, including effort", async () => {
    const initial = { permission: "default", model: "codex/gpt-6", effort: "medium" };
    const run = await start(
      { modelKey: initial.model, planMode: true, effort: "medium" },
      admission({ creating: true, initial }),
    );
    await run.result;
    expect(run.asked[0]).toMatchObject({ requested: { effort: "medium" } });
    expect(run.ensured[0]?.creation).toEqual({ origin: "desktop", settings: initial });
  });

  test("a plan or auto decision starts the runtime no wider than default", async () => {
    for (const permissionMode of ["plan", "auto"] as const) {
      const run = await start(
        { modelKey: "codex/gpt-6", permissionMode: "bypassPermissions" },
        admission({ permissionMode, planMode: permissionMode === "plan" }),
      );
      await run.result;
      expect(run.ensured[0]).toMatchObject({
        permissionMode: "default",
        planMode: permissionMode === "plan",
      });
    }
  });

  test("a Session whose model is native, or that the Host refuses, starts nothing", async () => {
    const native = await start(
      { modelKey: "codex/gpt-6" },
      admission({ model: "native-connection" }),
    );
    await expect(native.result).rejects.toThrow();
    expect(native.ensured).toEqual([]);
    const refused = await start({ modelKey: "codex/gpt-6" }, new Error("会话已归档"));
    await expect(refused.result).rejects.toThrow("会话已归档");
    expect(refused.ensured).toEqual([]);
  });
});
