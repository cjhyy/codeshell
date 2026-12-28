import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTestHome } from "../../../tests/helpers/test-home.js";
import { PermissionController } from "../src/engine/permission-controller.js";
import { buildRunPermissionPipeline } from "../src/engine/run-tooling.js";
import type { EngineConfig } from "../src/engine/types.js";
import { HookRegistry } from "../src/hooks/registry.js";
import { BUILTIN_AGENT_PRESETS } from "../src/preset/index.js";
import { ApprovalRouter } from "../src/tool-system/permission.js";
import { ToolRegistry } from "../src/tool-system/registry.js";
import { createFakeToolContext } from "../src/tool-system/testing/tool-registry-harness.js";
import type { ApprovalRequest, ApprovalResult, PermissionMode } from "../src/types.js";

export type SettingsLayer = "managed" | "user" | "project" | "local";

export interface SettingsRunOptions {
  mode?: PermissionMode;
  /** The project is not trusted yet. */
  untrusted?: boolean;
  /** Nobody can answer a prompt. */
  unattended?: boolean;
}

/**
 * One session on settings files that are really on disk. Its rules, prompts and
 * tool executor are the ones an Engine run is made of. `startRun` begins the
 * session's next run, which reads the settings again.
 */
export function settingsSession(options: SettingsRunOptions = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "settings-session-")));
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const restoreHome = setTestHome(home);
  const files: Record<SettingsLayer, string> = {
    managed: join(home, ".code-shell", "settings.managed.json"),
    user: join(home, ".code-shell", "settings.json"),
    project: join(cwd, ".code-shell", "settings.json"),
    local: join(cwd, ".code-shell", "settings.local.json"),
  };

  const asked: ApprovalRequest[] = [];
  let answer: ApprovalResult = { approved: false };
  const router = new ApprovalRouter();
  if (!options.unattended)
    router.addConnection(
      "client",
      {
        requestApproval: async (request) => {
          asked.push(request);
          return answer;
        },
      },
      { claimUnownedSessions: true },
    );

  const mode = options.mode ?? "default";
  let config = {
    cwd,
    permissionMode: mode,
    settingsScope: "full",
    projectTrusted: !options.untrusted,
  } as EngineConfig;
  const permissionController = new PermissionController({
    config: () => config,
    updateConfig: (next) => {
      config = next;
    },
    presetRules: () => [...BUILTIN_AGENT_PRESETS.general.defaultPermissionRules],
    runInProgress: () => false,
  });

  return {
    cwd,
    home,
    files,
    asked,
    permissionController,
    answerWith(next: ApprovalResult): void {
      answer = next;
    },
    /** A string is written as it is. */
    write(layer: SettingsLayer, content: Record<string, unknown> | string): void {
      mkdirSync(dirname(files[layer]), { recursive: true });
      writeFileSync(
        files[layer],
        typeof content === "string" ? content : JSON.stringify(content, null, 2),
      );
    },
    startRun() {
      const toolRegistry = new ToolRegistry();
      const toolCtx = createFakeToolContext(toolRegistry, { cwd, sessionId: "session" });
      const { toolExecutor } = buildRunPermissionPipeline({
        permissionController,
        mode,
        cwd,
        approvalRouter: router,
        sessionId: "session",
        toolRegistry,
        hooks: new HookRegistry(),
        toolCtx,
        signal: undefined,
        readOnlySession: false,
        headless: false,
        getLatestTodos: () => [],
        onApprovalPhase: () => {},
      });
      return (toolName: string, args: Record<string, unknown>) =>
        toolExecutor.executeSingle({ id: randomUUID(), toolName, args });
    },
    dispose(): void {
      restoreHome();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
