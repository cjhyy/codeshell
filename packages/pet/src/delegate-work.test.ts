import { describe, expect, test } from "bun:test";
import type { ToolContext } from "@cjhyy/code-shell-core/extension";
import {
  delegateWorkAvailability,
  delegateWorkTool,
  delegateWorkToolDef,
} from "./delegate-work.js";
import type { PetWorkDelegation } from "./delegation.js";
import { PET_BEHAVIOR_PROFILE } from "./profile.js";
import { gatewayReplyTool } from "./host-actions.js";

const WORKSPACES = [
  { id: "workspace-a", name: "Alpha", description: "/work/alpha" },
  { id: "workspace-b", name: "Beta", description: "/work/beta" },
];
const REUSABLE_SESSIONS = [
  {
    id: "session-alpha-login",
    workspaceId: "workspace-a",
    name: "Login work",
    description: "completed",
  },
];
const CONTINUATION = {
  prior_thread: "Login work",
  reason: "Continue the login fix using the existing implementation and its failing regression.",
};
const CONTINUATION_EVIDENCE = {
  priorThread: CONTINUATION.prior_thread,
  reason: CONTINUATION.reason,
};
function context() {
  const recorded: PetWorkDelegation[] = [];
  const ctx = {
    runScopedServices: {
      petWorkspaces: WORKSPACES,
      petReusableSessions: REUSABLE_SESSIONS,
      requestPetWorkDelegation: (request: PetWorkDelegation) => {
        if (recorded.length > 0) return { ok: false, error: "only one delegation is allowed" };
        recorded.push(request);
        return { ok: true };
      },
    },
  } as unknown as ToolContext;
  return { ctx, recorded };
}

describe("DelegateWork", () => {
  test("reports a successful Host revision of queued work without a new launch", async () => {
    const { ctx, recorded } = context();
    const calls: unknown[] = [];
    Object.assign(ctx, { sessionId: "manager", toolCallId: "revision" });
    Object.assign(ctx.runScopedServices as object, {
      immediateDelegationToken: "current-token",
      immediateDelegationRequest: async (session: string, request: unknown) => {
        calls.push([session, request]);
        return { status: "revised", detail: "The queued input was revised before execution." };
      },
    });
    const result = await delegateWorkTool(
      {
        operation: "correct",
        work_selector: "host-selector",
        workspace_id: "workspace-a",
        objective: "Updated input",
      },
      ctx,
    );
    expect(result).toStartWith("{");
    expect(JSON.parse(result)).toMatchObject({ status: "revised" });
    expect(calls).toEqual([
      [
        "manager",
        {
          token: "current-token",
          callId: "revision",
          control: {
            action: "correct",
            selector: "host-selector",
            workspaceId: "workspace-a",
            text: "Updated input",
          },
        },
      ],
    ]);
    expect(recorded).toEqual([]);
  });

  test("a supplied duration estimate survives delegation and malformed estimates never launch", async () => {
    for (const [minutes, accepted] of [
      [12, true],
      [0, false],
      [1.5, false],
      ["12", false],
      [43201, false],
    ] as const) {
      const { ctx, recorded } = context();
      await delegateWorkTool(
        { workspace_id: "workspace-a", objective: "check the plan", estimated_minutes: minutes },
        ctx,
      );
      expect(recorded).toEqual(
        accepted
          ? [{ workspaceId: "workspace-a", objective: "check the plan", estimatedMinutes: 12 }]
          : [],
      );
    }
  });

  test("keeps a static definition and records an exact structured selection", async () => {
    const { ctx, recorded } = context();
    const definition = delegateWorkToolDef;
    const properties = definition.inputSchema.properties as Record<
      string,
      { enum?: string[]; description?: string }
    >;

    // Workspaces and reusable Sessions come from the trusted runtime context,
    // never from the frozen tool table.
    expect(properties).not.toHaveProperty("replace_pending_index");
    expect(properties).not.toHaveProperty("cancel_pending_index");
    expect(properties.workspace_id?.enum).toBeUndefined();
    expect(properties.workspace_id?.description).toContain("workspaces list");
    expect(properties.session_id?.enum).toBeUndefined();
    expect(properties.session_id?.description).toContain("reusableSessions list");
    expect(definition.description).toContain("reusableSessions list");
    expect(definition.description).toContain(
      "A shared Workspace, URL, filename, entity, or broad topic alone does not prove continuity",
    );
    expect(
      (definition.inputSchema.properties as Record<string, { description?: string }>).session_id
        ?.description,
    ).toContain("The host never infers an omitted id");
    expect(
      (definition.inputSchema.properties as Record<string, { description?: string }>).objective
        ?.description,
    ).toContain("do not invent new restrictions");
    expect(
      (definition.inputSchema.properties as Record<string, { description?: string }>).objective
        ?.description,
    ).toContain("allowing a matching saved login through normal credential gates");
    expect(
      (definition.inputSchema.properties as Record<string, { enum?: string[] }>).executor?.enum,
    ).toEqual(["codeshell"]);
    expect(
      await delegateWorkTool(
        { workspace_id: "workspace-b", objective: "  fix the login flow  " },
        ctx,
      ),
    ).toContain("Beta");
    expect(recorded).toEqual([{ workspaceId: "workspace-b", objective: "fix the login flow" }]);
  });

  test("defaults to CodeShell and rejects unsupported Codex without substitution", async () => {
    const defaultRun = context();
    expect(
      await delegateWorkTool(
        { workspace_id: "workspace-a", objective: "normal work" },
        defaultRun.ctx,
      ),
    ).not.toContain("external Codex");
    expect(defaultRun.recorded).toEqual([{ workspaceId: "workspace-a", objective: "normal work" }]);

    const explicitCodeShellRun = context();
    await delegateWorkTool(
      { workspace_id: "workspace-a", objective: "normal work", executor: "codeshell" },
      explicitCodeShellRun.ctx,
    );
    expect(explicitCodeShellRun.recorded).toEqual([
      { workspaceId: "workspace-a", objective: "normal work" },
    ]);

    const codexRun = context();
    expect(
      await delegateWorkTool(
        { workspace_id: "workspace-b", objective: "run in Codex", executor: "codex" },
        codexRun.ctx,
      ),
    ).toContain("not supported yet");
    expect(codexRun.recorded).toEqual([]);

    const invalidRun = context();
    expect(
      await delegateWorkTool(
        { workspace_id: "workspace-a", objective: "unsafe", executor: "claude" },
        invalidRun.ctx,
      ),
    ).toContain('unknown executor "claude"');
    expect(invalidRun.recorded).toEqual([]);
  });

  test("rejects invented Workspace ids and a second delegation", async () => {
    const { ctx, recorded } = context();

    expect(
      await delegateWorkTool({ workspace_id: "invented", objective: "do work" }, ctx),
    ).toContain("unknown workspace_id");
    expect(recorded).toEqual([]);

    await delegateWorkTool({ workspace_id: "workspace-a", objective: "first" }, ctx);
    expect(
      await delegateWorkTool({ workspace_id: "workspace-b", objective: "second" }, ctx),
    ).toContain("only one delegation is allowed");
  });

  test("accepts only a reusable Session from the selected Workspace", async () => {
    const { ctx, recorded } = context();

    expect(
      await delegateWorkTool(
        {
          workspace_id: "workspace-a",
          session_id: "session-alpha-login",
          objective: "continue the login fix",
          session_continuation: CONTINUATION,
        },
        ctx,
      ),
    ).toContain('"mode":"reuse"');
    expect(recorded).toEqual([
      {
        workspaceId: "workspace-a",
        objective: "continue the login fix",
        reusableSessionId: "session-alpha-login",
        continuationEvidence: CONTINUATION_EVIDENCE,
      },
    ]);

    const second = context();
    expect(
      await delegateWorkTool(
        { workspace_id: "workspace-b", session_id: "session-alpha-login", objective: "wrong" },
        second.ctx,
      ),
      // The refusal now names the owning Workspace and both corrections, so a
      // rejected pair cannot be re-sent unchanged (delegate-work.mismatch).
    ).toContain("belongs to Workspace");
    expect(second.recorded).toEqual([]);
  });

  test.each([
    ["plan", expect.stringContaining("only proposes a plan")],
    ["default", expect.stringContaining("waits for the user")],
    ["acceptEdits", undefined],
    [undefined, undefined],
  ])(
    "says what a continued Session set to %s allows, before and after launch",
    async (own, note) => {
      for (const immediate of [false, true]) {
        const { ctx } = context();
        Object.assign(ctx, { sessionId: "manager", toolCallId: "call" });
        Object.assign(ctx.runScopedServices as object, {
          petReusableSessions: [{ ...REUSABLE_SESSIONS[0], ...(own && { permission: own }) }],
          ...(immediate && {
            immediateDelegationToken: "current-token",
            immediateDelegationRequest: async () => ({
              taskId: "task",
              sessionId: "work",
              clientMessageId: "message",
              attempt: 1,
              status: "accepted",
              selector: "selector",
              allowedActions: [],
            }),
          }),
        });
        const { session } = JSON.parse(
          await delegateWorkTool(
            {
              workspace_id: "workspace-a",
              session_id: "session-alpha-login",
              objective: "continue the login fix",
              session_continuation: CONTINUATION,
            },
            ctx,
          ),
        );
        expect(session.mode).toBe("reuse");
        expect([session.permission, session.permissionNote]).toEqual([own, note]);
      }
    },
  );

  test.each([null, 42, false, "", " ", " session-alpha-login", "session-alpha-login "])(
    "does not turn a malformed continuation selector (%j) into new work",
    async (sessionId) => {
      const { ctx, recorded } = context();
      expect(
        await delegateWorkTool(
          {
            workspace_id: "workspace-a",
            session_id: sessionId,
            objective: "continue the login fix",
          },
          ctx,
        ),
      ).toStartWith("Error:");
      expect(recorded).toEqual([]);

      await delegateWorkTool(
        {
          workspace_id: "workspace-a",
          session_id: "session-alpha-login",
          objective: "continue the login fix",
          __signal: new AbortController().signal,
          session_continuation: CONTINUATION,
        },
        ctx,
      );
      expect(recorded).toEqual([
        {
          workspaceId: "workspace-a",
          reusableSessionId: "session-alpha-login",
          objective: "continue the login fix",
          continuationEvidence: CONTINUATION_EVIDENCE,
        },
      ]);
    },
  );

  test.each([
    undefined,
    { prior_thread: "Feishu document review", reason: "Continue the previous review." },
    { prior_thread: "Login work", reason: " " },
    { prior_thread: "Login work", reason: "Resume", bypass: true },
    "continue",
  ])("rejects explicit continuation with missing or ungrounded evidence %j", async (evidence) => {
    const { ctx, recorded } = context();
    const result = await delegateWorkTool(
      {
        workspace_id: "workspace-a",
        session_id: "session-alpha-login",
        objective: "Check the Feishu document",
        ...(evidence === undefined ? {} : { session_continuation: evidence }),
      },
      ctx,
    );
    expect(result).toStartWith("Error:");
    expect(result).toContain("no replacement Session was created");
    expect(recorded).toEqual([]);
    // Correcting the route to intentionally request new work still works.
    await delegateWorkTool({ workspace_id: "workspace-a", objective: "New work" }, ctx);
    expect(recorded).toEqual([{ workspaceId: "workspace-a", objective: "New work" }]);
  });

  test("rejects undeclared routing controls instead of silently discarding them", async () => {
    const { ctx, recorded } = context();
    expect(
      await delegateWorkTool(
        {
          workspace_id: "workspace-a",
          objective: "continue",
          session_selector: "session-alpha-login",
        },
        ctx,
      ),
    ).toStartWith("Error:");
    expect(
      await delegateWorkTool({ workspace_id: " workspace-a", objective: "continue" }, ctx),
    ).toStartWith("Error:");
    expect(recorded).toEqual([]);
  });

  test("fails closed for malformed run-scoped services instead of throwing", async () => {
    const ctx = {
      runScopedServices: {
        petWorkspaces: "not-an-array",
        petReusableSessions: [],
        requestPetWorkDelegation: () => ({ ok: true }),
      },
    } as unknown as ToolContext;

    await expect(
      delegateWorkTool({ workspace_id: "workspace-a", objective: "do work" }, ctx),
    ).resolves.toContain("available only in a Mimi manager turn");
  });

  test("names the exact Workspace ids when workspace_id is unknown", async () => {
    const { ctx, recorded } = context();
    const result = await delegateWorkTool(
      { workspace_id: "workspace-z", objective: "do work" },
      ctx,
    );
    expect(result).toContain('unknown workspace_id "workspace-z"');
    expect(result).toContain('"workspace-a", "workspace-b"');
    expect(recorded).toEqual([]);
    expect(delegateWorkToolDef.inputSchema.additionalProperties).toBe(false);
  });
});

describe("delegateWorkAvailability", () => {
  test("visible on every Pet turn, whether or not this turn lists Workspaces", () => {
    expect(
      delegateWorkAvailability({
        cwd: "/x",
        hasGoal: false,
        behaviorProfile: "pet",
        profileMeta: { petWorkspaces: [{ id: "workspace-a", name: "Alpha" }] },
      } as never),
    ).toBe(true);
    expect(
      delegateWorkAvailability({
        cwd: "/x",
        hasGoal: false,
        behaviorProfile: "pet",
        profileMeta: { petWorkspaces: [] },
      } as never),
    ).toBe(true);
    expect(
      delegateWorkAvailability({
        cwd: "/x",
        hasGoal: false,
        behaviorProfile: "quickChatRestricted",
        profileMeta: { petWorkspaces: [{ id: "workspace-a", name: "Alpha" }] },
      } as never),
    ).toBe(false);
  });
});

describe("DelegateWork reply", () => {
  function gatewayContext(maxTextLength = 200) {
    const base = context();
    const hostActions: Array<{ kind: string; payload: unknown }> = [];
    const yields: string[] = [];
    const ctx = {
      runScopedServices: {
        ...(base.ctx.runScopedServices as object),
        petGatewayReply: {
          button: "link",
          attachments: [],
          maxTextLength,
          maxAttachments: 0,
          maxAttachmentBytes: 0,
        },
        requestPetHostAction: (request: { kind: string; payload: unknown }) => {
          hostActions.push(request);
          return { ok: true };
        },
      },
      runYield: { request: (reason: string) => yields.push(reason) },
    } as unknown as ToolContext;
    return { ctx, recorded: base.recorded, hostActions, yields };
  }

  test("records the acknowledgement as this turn's Gateway reply and ends the turn", async () => {
    const { ctx, recorded, hostActions, yields } = gatewayContext();
    const result = JSON.parse(
      await delegateWorkTool(
        {
          workspace_id: "workspace-a",
          objective: "Fix the login bug",
          reply: "  好，已交给会话去修，修好告诉你。 ",
        },
        ctx,
      ),
    );
    expect(result).toMatchObject({ status: "accepted", reply: "accepted_not_sent" });
    expect(recorded).toHaveLength(1);
    expect(hostActions).toEqual([
      { kind: "gatewayReply", payload: { text: "好，已交给会话去修，修好告诉你。" } },
    ]);
    expect(yields).toEqual(["reply_committed"]);
  });

  test("rejects an over-limit reply before recording the delegation", async () => {
    const { ctx, recorded, hostActions } = gatewayContext(5);
    const result = await delegateWorkTool(
      { workspace_id: "workspace-a", objective: "Fix the login bug", reply: "这句话超过了五个字" },
      ctx,
    );
    expect(result).toStartWith("Error: reply exceeds");
    expect(recorded).toHaveLength(0);
    expect(hostActions).toHaveLength(0);
  });

  test("ignores the reply on a desktop turn without a Gateway route", async () => {
    const { ctx, recorded } = context();
    const result = JSON.parse(
      await delegateWorkTool(
        { workspace_id: "workspace-a", objective: "Fix the login bug", reply: "好的" },
        ctx,
      ),
    );
    expect(result).toMatchObject({ status: "accepted", reply: "ignored" });
    expect(recorded).toHaveLength(1);
  });

  test("does not record a reply written against a session choice the host overrode", async () => {
    const { ctx, hostActions, yields } = gatewayContext();
    const services = ctx.runScopedServices as Record<string, unknown>;
    services.requestPetWorkDelegation = () => ({
      ok: true,
      sessionDecision: { mode: "new", reason: "host forced a new Session" },
    });
    const result = JSON.parse(
      await delegateWorkTool(
        {
          workspace_id: "workspace-a",
          objective: "Continue the login fix",
          session_id: "session-alpha-login",
          session_continuation: CONTINUATION,
          reply: "继续在原会话里修。",
        },
        ctx,
      ),
    );
    expect(result).toMatchObject({ reply: "not_recorded" });
    expect(hostActions).toHaveLength(0);
    expect(yields).toHaveLength(0);
  });
});

describe("DelegateWork pending delegations", () => {
  // Real Pet run services: the pending list, host-action dedupe and result
  // reporting are the production implementation, only the run boundary is fake.
  function turn(options: { maxPendingDelegations?: number; gateway?: boolean } = {}) {
    const reported: Record<string, unknown> = {};
    const services = PET_BEHAVIOR_PROFILE.createRunServices!({
      profileParams: {
        workspaces: WORKSPACES,
        reusableSessions: REUSABLE_SESSIONS,
        ...(options.gateway === false
          ? {}
          : {
              hostActions: ["gatewayReply"],
              gatewayReply: {
                button: "link",
                attachments: [],
                maxTextLength: 2000,
                maxAttachments: 1,
                maxAttachmentBytes: 1,
              },
            }),
        ...(options.maxPendingDelegations !== undefined
          ? { maxPendingDelegations: options.maxPendingDelegations }
          : {}),
      },
      reportResult: (key, value) => {
        reported[key] = value;
      },
    } as never);
    const pendingYields = new Set<string>();
    const ctx = {
      runScopedServices: services,
      modelStep: 1,
      runYield: {
        request: (reason: string) => pendingYields.add(reason),
        peek: (reason: string) => pendingYields.has(reason),
        consume: (reason: string) => pendingYields.delete(reason),
      },
    } as unknown as ToolContext;
    const call = async (args: Record<string, unknown>) => {
      const text = await delegateWorkTool(args, ctx);
      return text.startsWith("Error:") ? { error: text } : JSON.parse(text);
    };
    const drafts = () =>
      ((reported.hostActions as Array<{ kind: string; payload: { text: string } }>) ?? [])
        .filter((action) => action.kind === "gatewayReply")
        .map((action) => action.payload.text);
    const nextStep = () => {
      (ctx as { modelStep: number }).modelStep += 1;
    };
    const gatewayReply = (text: string) => gatewayReplyTool({ text }, ctx);
    return { call, reported, drafts, pendingYields, nextStep, gatewayReply };
  }

  test("keeps deferred work without exposing mutation handles", async () => {
    const { call, reported } = turn();
    const first = await call({ workspace_id: "workspace-a", objective: "Download the video" });
    expect(first).toMatchObject({ status: "accepted" });
    expect(first).not.toHaveProperty("index");
    expect(first).not.toHaveProperty("pendingDelegations");
    expect(reported.workDelegations).toHaveLength(1);
  });

  test("retired index parameters cannot change deferred work or add a replacement", async () => {
    const { call, reported } = turn();
    await call({ workspace_id: "workspace-a", objective: "Download the video" });
    const original = reported.workDelegations;
    expect(
      (
        await call({
          replace_pending_index: 1,
          workspace_id: "workspace-a",
          objective: "Replacement",
        })
      ).error,
    ).toContain("Error:");
    expect((await call({ cancel_pending_index: 1, workspace_id: "workspace-a" })).error).toContain(
      "Error:",
    );
    expect(reported.workDelegations).toBe(original);
  });

  test("adds independent work without any follow-up message and reports the list", async () => {
    const { call, reported } = turn();
    const first = await call({ workspace_id: "workspace-a", objective: "Download the video" });
    const second = await call({ workspace_id: "workspace-b", objective: "Update the README" });
    expect(first).toMatchObject({ status: "accepted", launchStatus: "pending" });
    expect(second).toMatchObject({ status: "accepted", launchStatus: "pending" });
    expect(reported.workDelegations).toEqual([
      { workspaceId: "workspace-a", objective: "Download the video" },
      { workspaceId: "workspace-b", objective: "Update the README" },
    ]);
    expect(reported.workDelegation).toBeUndefined();
  });

  test("a deferred turn cannot control prior work without a Host route", async () => {
    const { call, reported } = turn();
    await call({ workspace_id: "workspace-a", objective: "Download the video" });
    const before = reported.workDelegations;
    for (const operation of ["correct", "cancel"]) {
      const denied = await call({
        operation,
        work_selector: "old-selector",
        workspace_id: "workspace-a",
        objective: "Change",
      });
      expect(denied.error).toContain("cannot change deferred work");
      expect(denied.error).toContain("do not add a replacement");
    }
    expect(reported.workDelegations).toBe(before);
    const added = await call({ workspace_id: "workspace-b", objective: "Fix the typo" });
    expect(added).toMatchObject({ status: "accepted" });
    expect(reported.workDelegations).toEqual([
      { workspaceId: "workspace-a", objective: "Download the video" },
      { workspaceId: "workspace-b", objective: "Fix the typo" },
    ]);
    expect(reported.workDelegation).toBeUndefined();
  });

  test("rejects malformed, mixed and cross-target changes without touching the list", async () => {
    const { call, reported } = turn();
    await call({ workspace_id: "workspace-a", objective: "Download the video" });
    const before = reported.workDelegations;
    for (const args of [
      { replace_pending_index: 0, workspace_id: "workspace-a", objective: "x" },
      { replace_pending_index: "1", workspace_id: "workspace-a", objective: "x" },
      { replace_pending_index: 1, cancel_pending_index: 1 },
      { cancel_pending_index: 1, objective: "drop it" },
      { cancel_pending_index: 1, workspace_id: "workspace-b", objective: "wrong workspace" },
      { cancel_pending_index: 1, workspace_id: "workspace-a", session_id: "x", objective: "extra" },
      { replace_pending_index: 1, workspace_id: "workspace-b", objective: "Move it" },
      { replace_pending_index: 9, workspace_id: "workspace-a", objective: "Missing" },
    ]) {
      expect((await call(args)).error).toStartWith("Error:");
    }
    expect(reported.workDelegations).toBe(before);
  });

  test("blocks exact duplicates and a second pending entry for one Session", async () => {
    const { call } = turn();
    await call({ workspace_id: "workspace-a", objective: "Download the video" });
    const duplicate = await call({ workspace_id: "workspace-a", objective: "Download the video" });
    expect(duplicate.error).toContain("already recorded for this turn");
    const continuation = {
      workspace_id: "workspace-a",
      session_id: "session-alpha-login",
      session_continuation: CONTINUATION,
    };
    await call({ ...continuation, objective: "Continue the login fix" });
    const second = await call({ ...continuation, objective: "Also add a test" });
    expect(second.error).toContain("do not add a replacement");
  });

  test("honours the host cap without changing the recorded work", async () => {
    const { call } = turn({ maxPendingDelegations: 1 });
    await call({ workspace_id: "workspace-a", objective: "Download the video" });
    expect((await call({ workspace_id: "workspace-b", objective: "Other" })).error).toContain(
      "only one Work Session",
    );
    expect(
      (
        await call({
          replace_pending_index: 1,
          workspace_id: "workspace-a",
          objective: "Download it",
        })
      ).error,
    ).toStartWith("Error:");
    expect(
      (await call({ cancel_pending_index: 1, workspace_id: "workspace-a", objective: "dropped" }))
        .error,
    ).toStartWith("Error:");
    expect((await call({ workspace_id: "workspace-b", objective: "Other" })).error).toContain(
      "only one Work Session",
    );
  });

  test("calls after a committed reply keep it only when they carry their own reply", async () => {
    const { call, drafts, pendingYields } = turn();
    await call({
      workspace_id: "workspace-a",
      objective: "Download the video",
      reply: "下载交给会话了。",
    });
    expect(pendingYields.has("reply_committed")).toBe(true);
    const second = await call({
      workspace_id: "workspace-b",
      objective: "Update the README",
      reply: "下载和 README 都交给会话了。",
    });
    expect(second).toMatchObject({ reply: "accepted_not_sent" });
    expect(second.earlierReply).toBeUndefined();
    expect(drafts()).toEqual(["下载和 README 都交给会话了。"]);
    expect(pendingYields.has("reply_committed")).toBe(true);

    const third = await call({ workspace_id: "workspace-b", objective: "Write release notes" });
    expect(third).toMatchObject({ status: "accepted", earlierReply: "withdrawn" });
    expect(drafts()).toEqual([]);
    expect(pendingYields.has("reply_committed")).toBe(false);
  });

  test("a failed call after a committed reply withdraws it and keeps the turn open", async () => {
    const { call, drafts, pendingYields, reported } = turn();
    await call({
      workspace_id: "workspace-a",
      objective: "Download the video",
      reply: "两件都安排了。",
    });
    const failed = await call({ workspace_id: "workspace-x", objective: "Unknown workspace" });
    expect(failed.error).toContain("unknown workspace_id");
    expect(failed.error).toContain("was withdrawn");
    expect(drafts()).toEqual([]);
    expect(pendingYields.has("reply_committed")).toBe(false);
    expect(reported.workDelegations).toHaveLength(1);
  });

  test("a reply written in the same response as a failed call is refused until the next step", async () => {
    const { call, drafts, pendingYields, nextStep, gatewayReply } = turn();
    await call({ workspace_id: "workspace-a", objective: "Download the video" });
    const failed = await call({
      replace_pending_index: 1,
      workspace_id: "workspace-a",
      objective: "Download and convert",
      reply: "",
    });
    expect(failed.error).toStartWith("Error:");
    const later = await call({
      workspace_id: "workspace-b",
      objective: "Update the README",
      reply: "下载已改成转 mp3，README 也安排了。",
    });
    expect(later).toMatchObject({ status: "accepted", reply: "not_recorded" });
    expect(await gatewayReply("都安排了。")).toContain("was not recorded");
    expect(drafts()).toEqual([]);
    expect(pendingYields.size).toBe(0);
    nextStep();
    expect(await gatewayReply("README 安排了；下载的修改没成功，我再试一次。")).toContain(
      "ACCEPTED",
    );
    expect(drafts()).toHaveLength(1);
  });

  test("tells the model on an IM route when a change carried no reply", async () => {
    const im = turn();
    expect(
      (await im.call({ workspace_id: "workspace-a", objective: "Download the video" })).replyNote,
    ).toContain("recorded no Gateway reply");
    const desktop = turn({ gateway: false });
    expect(
      await desktop.call({ workspace_id: "workspace-a", objective: "Download the video" }),
    ).not.toHaveProperty("replyNote");
  });

  test("a failure without a committed reply leaves drafts and yields alone", async () => {
    const { call, pendingYields } = turn();
    const failed = await call({ workspace_id: "workspace-x", objective: "Unknown workspace" });
    expect(failed.error).not.toContain("withdrawn");
    expect(pendingYields.size).toBe(0);
  });
});

test("DelegateWork accepts only the workspace's disclosed runtime or saved profile", async () => {
  for (const [args, target] of [
    [{ executor: "codex" }, { kind: "runtime", id: "codex" }],
    [{ executor: "claude-code" }, { kind: "runtime", id: "claude-code" }],
    [{ executor: "lab-three" }, { kind: "runtime", id: "lab-three" }],
    [{ profile: "editor" }, { kind: "profile", name: "editor" }],
    [{ executor: "disabled" }, null],
    [{ profile: "editor", executor: "codeshell" }, null],
    [{ profile: "../editor" }, null],
    [{ executor: "codex", capabilities: {} }, null],
  ] as const) {
    const { ctx, recorded } = context();
    Object.assign(ctx.runScopedServices!, {
      petWorkspaces: [
        {
          ...WORKSPACES[0],
          executionTargets: [
            ...["codex", "claude-code", "lab-three"].map((id) => ({ kind: "runtime", id })),
            { kind: "runtime", id: "disabled", unavailable: "unsupported" },
            { kind: "profile", name: "editor" },
          ],
        },
      ],
    });
    const reply = await delegateWorkTool(
      { workspace_id: "workspace-a", objective: "work", ...args },
      ctx,
    );
    if (target) {
      expect(recorded).toEqual([
        { workspaceId: "workspace-a", objective: "work", executionTarget: target },
      ]);
      expect(JSON.parse(reply)).toMatchObject({ launchStatus: "pending", executionTarget: target });
    } else {
      expect(reply).toStartWith("Error:");
      expect(recorded).toEqual([]);
    }
  }
});
