/**
 * D15 step 1: pin which job-hunt-hq tools an external runtime can actually reach
 * today, per historical manifest tool list. Driven from panel-app-main.test.ts
 * (the isolated Electron-mock process) so this file adds no module mock.
 *
 * Real pieces: Core's external SessionToolHost with FIRST_PHASE_EXPOSURE and the
 * builtin Panel tool, and Desktop's PanelAppBridge `panel-apps:invoke-agent-tool`
 * handler with a controlled guest. Replaced: the worker → Main → renderer
 * transport. `invokeThroughRenderer` maps a bridge result the way the renderer's
 * `resolveAgentPanelHostRequest` does; its renderer-side registry filter is not
 * exercised here.
 *
 * Tool names and readOnly flags come from the coordinator's comparison of the
 * companion repository's panel.json history (see
 * docs/todo/post-014-combined-03.md). Every inputSchema below is SYNTHETIC;
 * only the required fields of save_workflow_progress (status, current_step) and
 * update_application_progress (job_id, status) follow that comparison.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolRegistry } from "@cjhyy/code-shell-core";
import {
  BUILTIN_AGENT_PRESETS,
  FIRST_PHASE_EXPOSURE,
  createSessionToolHost,
} from "@cjhyy/code-shell-core/extension";
import { panelAppElectronMock } from "./panel-app-electron-mock.js";
import {
  ALL_NAMES,
  APP_ID,
  BUCKET,
  DESCRIPTOR_ID,
  VERSIONS,
  open,
  validArguments,
} from "./job-hunt-hq-manifest-history.js";

type Guest = {
  id: number;
  sent: Array<{ channel: string; payload: Record<string, unknown> }>;
};

export interface AgentToolScopeFixture {
  PanelAppBridge(): typeof import("../src/main/panel-app-bridge.js").PanelAppBridge;
  fakeGuest(
    id: number,
    onSend?: (channel: string, payload: Record<string, unknown>) => void,
  ): Guest & Record<string, unknown>;
  bindBridgeGuest(guestId: number, overrides?: Record<string, unknown>): Promise<unknown>;
}

function resource(version: string) {
  return {
    descriptor: {
      id: DESCRIPTOR_ID,
      appId: APP_ID,
      title: "Job hunt (synthetic)",
      version,
      icon: "panel" as const,
      singleton: true,
      permissions: [],
      agent: {
        tools: VERSIONS[version]!.map((entry) => ({
          ...entry,
          description: `synthetic ${entry.name}`,
        })),
        skills: [],
      },
      hostId: `host-${version}`,
      revision: `revision-${version}`,
    },
    root: "/plugin",
    entry: "panels/index.html",
  };
}

export function registerAgentToolScopeScenarios(fixture: AgentToolScopeFixture): void {
  let projectRoot = "";
  let approve = true;
  let bound = true;
  let nextGuestId = 400;
  let guest: Guest | null = null;
  /** Calls the external host admitted and handed to the Desktop bridge. */
  const bridgeCalls: string[] = [];
  let bridge: InstanceType<ReturnType<AgentToolScopeFixture["PanelAppBridge"]>>;

  function arrange() {
    projectRoot = mkdtempSync(join(tmpdir(), "codeshell-d15-scope-"));
    approve = true;
    bound = true;
    bridgeCalls.length = 0;
    const Bridge = fixture.PanelAppBridge();
    bridge = new Bridge({
      isTrustedHost: (sender) => sender === panelAppElectronMock.trustedSender,
      isWorkspaceTrusted: () => false,
      isPanelAppBound: (_projectPath, appId) => bound && appId === APP_ID,
      getAgentBridge: () => null,
      limits: { callTimeoutMs: 1_000 },
    });
    bridge.registerIpc();
  }

  /** Simulate a package selection change: old guests close, the new package loads. */
  async function load(version: string) {
    bridge.revokeAppId(APP_ID);
    const id = nextGuestId++;
    const created = fixture.fakeGuest(id, (channel, payload) => {
      if (channel !== "panel-app:agent-tool-request") return;
      queueMicrotask(() =>
        panelAppElectronMock.ipcListeners.get("panel-app:agent-tool-response")?.(
          { sender: created },
          { requestId: payload.requestId, ok: true, result: { version } },
        ),
      );
    });
    bridge.registerGuest(
      created as never,
      panelAppElectronMock.ownerWindow as never,
      resource(version) as never,
      "/repo",
    );
    await fixture.bindBridgeGuest(id, { appDescriptorId: DESCRIPTOR_ID });
    guest = created;
  }

  async function invokeThroughRenderer(
    panelId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) {
    bridgeCalls.push(toolName);
    try {
      const result = await panelAppElectronMock.ipcHandlers.get("panel-apps:invoke-agent-tool")!(
        { sender: panelAppElectronMock.trustedSender },
        { appDescriptorId: panelId, bucket: BUCKET, toolName, arguments: args },
      );
      return { ok: true as const, panelId, toolName, result };
    } catch (error) {
      return { ok: false as const, panelId, detail: (error as Error).message };
    }
  }

  function externalHost() {
    return createSessionToolHost({
      businessSessionId: "session-1",
      cwd: projectRoot,
      registry: new ToolRegistry({ builtinTools: ["Panel"] }),
      permissionMode: "default",
      presetRules: BUILTIN_AGENT_PRESETS.general.defaultPermissionRules,
      projectTrusted: false,
      planMode: false,
      exposure: FIRST_PHASE_EXPOSURE,
      visibility: { cwd: projectRoot, hasGoal: false, host: "desktop", isSubAgent: false },
      approvalBackend: { requestApproval: async () => ({ approved: approve }) },
      contextOverrides: {
        panels: {
          list: async () => ({ items: [] }),
          open: async (panelId: string) => ({ ok: true, panelId }),
          tools: async () => ({ items: [] }),
          invoke: invokeThroughRenderer,
        },
      } as never,
    });
  }

  let callId = 0;
  async function call(
    host: ReturnType<typeof externalHost>,
    toolName: string,
    args: Record<string, unknown>,
    panelId = DESCRIPTOR_ID,
  ) {
    return host.execute({
      id: `d15-${callId++}`,
      name: "Panel",
      input: { action: "invoke", panel_id: panelId, tool_name: toolName, arguments: args },
    });
  }

  /** Every historical name, each with arguments valid for the loaded version. */
  async function reached(version: string) {
    const host = externalHost();
    const declared = new Map(VERSIONS[version]!.map((entry) => [entry.name, entry.inputSchema]));
    const before = guest!.sent.length;
    const bridgeBefore = bridgeCalls.length;
    for (const name of ALL_NAMES) {
      await call(host, name, validArguments(declared.get(name) ?? open));
    }
    return {
      bridge: bridgeCalls.slice(bridgeBefore).sort(),
      guest: guest!.sent
        .slice(before)
        .filter((message) => message.channel === "panel-app:agent-tool-request")
        .map((message) => message.payload.toolName as string)
        .sort(),
    };
  }

  function cleanup() {
    bridge?.revokeAppId(APP_ID);
    if (projectRoot) rmSync(projectRoot, { recursive: true, force: true });
    projectRoot = "";
  }

  const NINE = [
    "get_job_search_context",
    "save_candidate_context",
    "save_interview_debrief",
    "save_interview_question_set",
    "save_job_opportunities",
    "save_job_research",
    "save_preparation_plan",
    "save_resume_draft",
    "save_workflow_progress",
  ];
  const EIGHT = NINE.filter((name) => name !== "save_workflow_progress");

  test("D15: external reach per job-hunt-hq version is 9/9/8/8, and a downgrade restores the ninth", async () => {
    arrange();
    try {
      expect(ALL_NAMES).toHaveLength(18);
      const observed: Record<string, { bridge: string[]; guest: string[] }> = {};
      for (const version of ["0.9.0", "1.25.0", "4.2.1", "5.1.0", "0.9.0"]) {
        await load(version);
        observed[`${version}${observed[version] ? " (downgrade)" : ""}`] = await reached(version);
      }
      // The external host admits the same nine names for every version; the
      // bridge then drops whatever the loaded manifest does not declare.
      expect(observed).toEqual({
        "0.9.0": { bridge: NINE, guest: NINE },
        "1.25.0": { bridge: NINE, guest: NINE },
        "4.2.1": { bridge: NINE, guest: EIGHT },
        "5.1.0": { bridge: NINE, guest: EIGHT },
        "0.9.0 (downgrade)": { bridge: NINE, guest: NINE },
      });
    } finally {
      cleanup();
    }
  });

  test("D15: a removed name never reaches a similarly named successor", async () => {
    arrange();
    try {
      await load("5.1.0");
      const host = externalHost();
      const before = guest!.sent.length;
      const errors: Record<string, string> = {};
      for (const name of [
        "save_workflow_progress",
        "update_workflow_progress",
        "save_workflow_progres",
        "save_application_progress",
      ]) {
        // Arguments that are valid for update_application_progress.
        const result = await call(host, name, { job_id: "job-1", status: "applied" });
        errors[name] = String(result.isError && result.error);
      }
      // Declared and reviewed-looking, but not on the reviewed list.
      await call(host, "update_application_progress", { job_id: "job-1", status: "applied" });
      // A look-alike panel id that declares the same reviewed tool.
      await call(host, "get_job_search_context", { entries: ["x"] }, "panel-app:job-hunt-hq-pro");
      expect(guest!.sent.slice(before)).toEqual([]);
      // Only the reviewed-but-undeclared name gets past the host, and the bridge
      // refuses it instead of mapping it onto a successor.
      expect(bridgeCalls).toEqual(["save_workflow_progress"]);
      expect(errors.save_workflow_progress).toContain("is not declared");
    } finally {
      cleanup();
    }
  });

  test("D15: no guest request without approval or after the project binding is removed", async () => {
    arrange();
    try {
      await load("5.1.0");
      const host = externalHost();
      const before = guest!.sent.length;
      approve = false;
      const denied = await call(host, "get_job_search_context", { entries: ["x"] });
      expect(String(denied.error)).toContain("Permission denied");
      expect(bridgeCalls).toEqual([]);
      approve = true;
      bound = false;
      const unbound = await call(host, "get_job_search_context", { entries: ["x"] });
      expect(JSON.stringify(unbound)).toContain("no longer bound");
      expect(guest!.sent.slice(before)).toEqual([]);
      bound = true;
      expect((await reached("5.1.0")).guest).toEqual(EIGHT);
    } finally {
      cleanup();
    }
  });

  test("D15: an approved declaration is re-checked where the guest request is sent", async () => {
    arrange();
    try {
      await load("1.25.0");
      const current = VERSIONS["1.25.0"]!.find((entry) => entry.name === "save_candidate_context")!;
      const approved = { ...current, description: "synthetic save_candidate_context" };
      const before = guest!.sent.length;
      const attempt = async (approvedDeclaration?: unknown) => {
        try {
          await panelAppElectronMock.ipcHandlers.get("panel-apps:invoke-agent-tool")!(
            { sender: panelAppElectronMock.trustedSender },
            {
              appDescriptorId: DESCRIPTOR_ID,
              bucket: BUCKET,
              toolName: "save_candidate_context",
              arguments: { note: "synthetic" },
              ...(approvedDeclaration === undefined ? {} : { approvedDeclaration }),
            },
          );
          return "delivered";
        } catch (error) {
          return (error as Error).message;
        }
      };
      const outcomes = {
        same: await attempt(structuredClone(approved)),
        readOnly: await attempt({ ...approved, readOnly: !approved.readOnly }),
        // Still accepts the arguments; only the declaration differs.
        inputSchema: await attempt({
          ...approved,
          inputSchema: { ...approved.inputSchema, properties: { note: { type: "number" } } },
        }),
        description: await attempt({ ...approved, description: "other" }),
        malformed: await attempt("save_candidate_context"),
        absent: await attempt(),
      };
      const refused = "Panel App tool 'save_candidate_context' changed after it was approved";
      expect(outcomes.same).toBe("delivered");
      expect(outcomes.absent).toBe("delivered");
      for (const key of ["readOnly", "inputSchema", "description", "malformed"] as const)
        expect(outcomes[key]).toContain(refused);
      expect(
        guest!.sent
          .slice(before)
          .filter((message) => message.channel === "panel-app:agent-tool-request")
          .map((message) => message.payload.arguments),
      ).toEqual([{ note: "synthetic" }, { note: "synthetic" }]);
    } finally {
      cleanup();
    }
  });

  test("D15: arguments are re-validated against the currently loaded declaration", async () => {
    arrange();
    try {
      const host = externalHost();
      const attempt = async () => {
        const before = guest!.sent.length;
        const oldShape = await call(host, "save_candidate_context", { note: "synthetic" });
        const newShape = await call(host, "save_candidate_context", { entries: ["synthetic"] });
        return {
          delivered: guest!.sent.slice(before).map((message) => message.payload.arguments),
          oldShape: JSON.stringify(oldShape),
          newShape: JSON.stringify(newShape),
        };
      };
      await load("1.25.0");
      const before = await attempt();
      expect(before.delivered).toEqual([{ note: "synthetic" }]);
      expect(before.newShape).toContain("Invalid Panel App tool input");

      await load("5.1.0");
      const after = await attempt();
      expect(after.delivered).toEqual([{ entries: ["synthetic"] }]);
      expect(after.oldShape).toContain("Invalid Panel App tool input");

      await load("1.25.0");
      expect((await attempt()).delivered).toEqual([{ note: "synthetic" }]);
    } finally {
      cleanup();
    }
  });
}
