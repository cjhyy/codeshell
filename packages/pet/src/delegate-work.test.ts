import { describe, expect, test } from "bun:test";
import type { ToolContext } from "@cjhyy/code-shell-core/extension";
import {
  delegateWorkAvailability,
  delegateWorkTool,
  delegateWorkToolDef,
} from "./delegate-work.js";
import type { PetWorkDelegation } from "./delegation.js";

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
  test("keeps a static definition and records an exact structured selection", async () => {
    const { ctx, recorded } = context();
    const definition = delegateWorkToolDef;
    const properties = definition.inputSchema.properties as Record<
      string,
      { enum?: string[]; description?: string }
    >;

    // Workspaces and reusable Sessions come from the trusted runtime context,
    // never from the frozen tool table.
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
