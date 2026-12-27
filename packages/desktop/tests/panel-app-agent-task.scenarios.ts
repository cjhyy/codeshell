/**
 * A Panel's own AI tasks, from the guest's `agent.task.*` calls to the request
 * the worker gets. Driven from panel-app-main.test.ts (the isolated
 * Electron-mock process) so this file adds no module mock.
 *
 * Real pieces: PanelAppBridge, the shared task service, and the Host's own
 * decision over real settings files. Replaced: the worker, which only records.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionRunAdmissions } from "../src/main/desktop-host/session-run-admission.js";
import type { AdmitRun } from "../src/main/run-admission-client.js";
import { panelAppElectronMock } from "./panel-app-electron-mock.js";

type Guest = {
  id: number;
  sent: Array<{ channel: string; payload: Record<string, unknown> }>;
};

export interface AgentTaskFixture {
  PanelAppBridge(): typeof import("../src/main/panel-app-bridge.js").PanelAppBridge;
  fakeGuest(id: number): Guest & Record<string, unknown>;
  bridgeResource(permissions: string[]): unknown;
  bindBridgeGuest(guestId: number, overrides?: Record<string, unknown>): Promise<unknown>;
  panelGuestHandler(): (event: unknown, method: string, params?: unknown) => Promise<any>;
}

export function registerAgentTaskScenarios(fixture: AgentTaskFixture): void {
  let nextGuestId = 500;

  /** One bound Panel in a trusted project, with these settings files. */
  async function withPanel(
    options: {
      permissions?: string[];
      projectSettings?: string;
      userSettings?: string;
      /** Holds the Host's answer back. */
      held?: Promise<void>;
    },
    use: (panel: {
      project: string;
      calls: Array<[string, ...unknown[]]>;
      call(method: string, params?: unknown): Promise<any>;
      bind(overrides: Record<string, unknown>): Promise<unknown>;
      ended(): Promise<Record<string, any>>;
    }) => Promise<void>,
  ) {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "panel-agent-task-")));
    try {
      for (const [directory, settings] of [
        [".code-shell", options.projectSettings],
        ["home", options.userSettings],
      ] as const) {
        mkdirSync(join(project, directory));
        if (settings !== undefined)
          writeFileSync(join(project, directory, "settings.json"), settings);
      }
      const host = sessionRunAdmissions({
        hostId: async () => "host",
        registeredProject: async () => null,
        record: async () => null,
        authority: async () => "outside",
        exists: () => false,
        trusted: (root) => root === project,
        noRepo: () => false,
        userHome: () => join(project, "home"),
      });
      const admitRun: AdmitRun = async (request) => {
        await options.held;
        const { admission } = await host.admit(request);
        return { admission, assertCurrent: () => host.assertCurrent(request, admission) };
      };
      const calls: Array<[string, ...unknown[]]> = [];
      const record =
        (name: string) =>
        (...args: unknown[]) =>
          void calls.push([name, ...args]);
      let known = false;
      const worker = {
        reserveHostSession: (...args: unknown[]) => {
          known = true;
          calls.push(["reserve", ...args]);
        },
        hasKnownSession: () => known,
        rebindHostSessionBucket: record("bucket"),
        claimSessionPanelOwner: record("claim"),
        subscribeOutbound: () => () => {},
        workerGeneration: () => 1,
        closeSession: async () => {},
        forgetSession: async () => {},
        requestWorker: async (method: string, params: unknown) => {
          calls.push([method, params]);
          return { ok: true, result: { text: "done", reason: "completed" } };
        },
      };
      const Bridge = fixture.PanelAppBridge();
      const bridge = new Bridge({
        isTrustedHost: () => true,
        isWorkspaceTrusted: () => true,
        isPanelAppBound: () => true,
        admitRun,
        getAgentBridge: () => worker as never,
      });
      bridge.registerIpc();
      const guest = fixture.fakeGuest(nextGuestId++);
      bridge.registerGuest(
        guest as never,
        panelAppElectronMock.ownerWindow as never,
        fixture.bridgeResource(options.permissions ?? ["agent.task"]) as never,
        project,
      );
      const bind = (overrides: Record<string, unknown>) =>
        fixture.bindBridgeGuest(guest.id, { projectPath: project, cwd: project, ...overrides });
      await bind({});
      await use({
        project,
        calls,
        bind,
        call: (method, params) => fixture.panelGuestHandler()({ sender: guest }, method, params),
        async ended() {
          for (;;) {
            const last = guest.sent
              .filter(({ payload }) => payload.event === "agent.task.changed")
              .at(-1)?.payload.payload as Record<string, any> | undefined;
            if (last && ["completed", "failed", "cancelled"].includes(last.status)) return last;
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
        },
      });
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }

  const runs = (calls: Array<[string, ...unknown[]]>) =>
    calls.flatMap(([method, params]) =>
      method === "agent/run" ? [params as Record<string, any>] : [],
    );

  test.each([
    [undefined, "default", false],
    ["default", "default", false],
    ["acceptEdits", "default", false],
    ["bypassPermissions", "default", false],
    ["plan", "plan", true],
    ["dontAsk", "dontAsk", false],
  ])(
    "agent.task runs in a project whose default is %s with %s",
    async (defaultMode, permissionMode, planMode) => {
      const projectSettings = JSON.stringify({ permissions: { defaultMode } });
      await withPanel({ projectSettings }, async ({ call, calls, ended }) => {
        await call("agent.task.start", { prompt: "go", label: "Go", model: "chosen" });
        expect(await ended()).toMatchObject({ status: "completed", result: { text: "done" } });
        expect(runs(calls)).toMatchObject([{ permissionMode, planMode, model: "chosen" }]);
      });
    },
  );

  test("agent.task says why when the Host refuses the run, and starts nothing", async () => {
    await withPanel({ userSettings: "{" }, async ({ call, calls, ended }) => {
      await call("agent.task.start", { prompt: "go", label: "Go" });
      expect(await ended()).toMatchObject({
        status: "failed",
        error: expect.stringContaining("默认设置暂时读不到"),
      });
      expect(calls).toEqual([]);
    });
  });

  test("agent.task cancelled while the Host decides starts nothing", async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await withPanel({ held }, async ({ call, calls, ended }) => {
      const task = await call("agent.task.start", { prompt: "go", label: "Go" });
      expect(await call("agent.task.cancel", { id: task.id })).toMatchObject({
        status: "cancelling",
      });
      answer();
      expect((await ended()).status).toBe("cancelled");
      expect(calls).toEqual([]);
    });
  });

  test("agent.task belongs to the chat its Panel moved to while the Host decided", async () => {
    let answer!: () => void;
    const held = new Promise<void>((resolve) => (answer = resolve));
    await withPanel({ held }, async ({ project, bind, call, calls, ended }) => {
      await call("agent.task.start", { prompt: "go", label: "Go" });
      await bind({ bucket: "repo::session-2", sessionId: "session-2" });
      expect(calls.map(([method]) => method)).not.toContain("reserve");
      expect(runs(calls)).toEqual([]);
      answer();
      expect((await ended()).status).toBe("completed");
      const id = expect.stringMatching(/^panel-task-/);
      expect(calls.slice(-4)).toEqual([
        ["reserve", id, project, "panel-agent-task", project, "panel-app:demo"],
        ["bucket", id, "repo::session-2"],
        ["claim", id, panelAppElectronMock.ownerWindow.webContents.id],
        ["agent/run", expect.objectContaining({ bucket: "repo::session-2" })],
      ]);
    });
  });

  test("agent.task gets no tool beyond what its Panel was approved for", async () => {
    const start = (toolNames: string[]) => ({ prompt: "go", label: "Go", toolNames });
    const refused: Array<[string[], string[]]> = [
      [["agent.task"], ["Agent", "CronCreate", "mcp__mail__send", "Bash", "KillShell", "Write"]],
      [
        ["agent.task", "context.workspace", "process"],
        ["Agent", "Edit"],
      ],
      [
        ["agent.task", "context.workspace", "workspace.write"],
        ["Agent", "Bash"],
      ],
    ];
    for (const [permissions, tools] of refused)
      await withPanel({ permissions }, async ({ call, calls }) => {
        for (const tool of tools)
          await expect(call("agent.task.start", start(["Read", tool]))).rejects.toThrow(tool);
        expect(calls).toEqual([]);
      });
    const granted: Array<[string[], string[]]> = [
      [["agent.task"], ["Panel", "Read", "Glob", "Grep", "WebSearch", "WebFetch"]],
      [
        ["agent.task", "context.workspace", "process", "workspace.write"],
        ["Bash", "BashOutput", "ListShells", "KillShell", "Write", "Edit", "MultiEdit"],
      ],
    ];
    for (const [permissions, tools] of granted)
      await withPanel({ permissions }, async ({ call, calls, ended }) => {
        await call("agent.task.start", start(tools));
        expect((await ended()).status).toBe("completed");
        expect(runs(calls)).toMatchObject([{ toolAllowlist: tools }]);
      });
  });
}
