import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PermissionController } from "../src/engine/permission-controller.js";
import { describeSandbox } from "../src/engine/publish-run-permission-profile.js";
import { RunEnvironmentResolver } from "../src/engine/run-environment.js";
import type { SettingsSandbox } from "../src/engine/sandbox-config.js";
import type { EngineConfig } from "../src/engine/types.js";
import { HookRegistry } from "../src/hooks/registry.js";
import type { ToolContext } from "../src/tool-system/context.js";
import { ToolExecutor } from "../src/tool-system/executor.js";
import { type ApprovalBackend, PermissionClassifier } from "../src/tool-system/permission.js";
import { ToolRegistry } from "../src/tool-system/registry.js";
import {
  defaultSandboxConfig,
  detectSandboxCapabilities,
  type SandboxMode,
} from "../src/tool-system/sandbox/index.js";
import { createFakeToolContext } from "../src/tool-system/testing/tool-registry-harness.js";
import type { ApprovalRequest, PermissionMode, RegisteredTool } from "../src/types.js";
import { legacySingleRootWorkspace } from "../src/workspace/workspace-context.js";

export interface ToolRunOptions {
  cwd: string;
  permissionMode: PermissionMode;
  /** The user's sandbox settings. */
  sandbox?: SettingsSandbox;
  /** What the host asks for by itself, as it does for a scheduled run. */
  hostSandbox?: SandboxMode;
  /** The host's approval backend. Without one nobody can answer. */
  approvalBackend?: ApprovalBackend;
  signal?: AbortSignal;
  /** Tools besides the built-in ones. */
  tools?: { definition: RegisteredTool; execute: () => Promise<string> }[];
  context?: Partial<ToolContext>;
}

/** Runs tools through the rules, approvals, sandbox and executor of a real run. */
export async function startToolRun(options: ToolRunOptions) {
  const { cwd, permissionMode } = options;
  const config = {
    permissionMode,
    approvalBackend: options.approvalBackend,
    settingsScope: "isolated",
    ...(options.hostSandbox && { sandbox: defaultSandboxConfig(options.hostSandbox) }),
  } as unknown as EngineConfig;
  const environment = new RunEnvironmentResolver({
    config: () => config,
    settings: () => ({
      get: () => ({}),
      getForScope: (scope) => (scope === "user" ? { sandbox: options.sandbox } : {}),
    }),
    credentialAccess: { envExposures: () => ({}) },
  });
  const workspace = legacySingleRootWorkspace(cwd);
  const { sandbox } = await environment.resolve({ cwd, workspaceContext: workspace });
  const controller = new PermissionController({
    config: () => config,
    updateConfig: () => {},
    presetRules: () => [],
    runInProgress: () => true,
  });
  const { rules, backend } = controller.build(permissionMode, cwd);
  const registry = new ToolRegistry();
  for (const { definition, execute } of options.tools ?? [])
    registry.registerTool(definition, execute);
  const executor = new ToolExecutor(
    registry,
    new PermissionClassifier(rules, permissionMode, backend),
    new HookRegistry(),
  );
  executor.setSignal(options.signal);
  executor.setContext(
    createFakeToolContext(registry, {
      cwd,
      overrides: {
        permissionMode,
        sandbox,
        workspace,
        runSandboxProfile: describeSandbox(
          environment.resolveSandboxPolicy({ cwd, workspaceContext: workspace }),
          sandbox.name,
        ),
        ...options.context,
      },
    }),
  );
  return {
    sandbox,
    call: (toolName: string, args: Record<string, unknown>) =>
      executor.executeSingle({ id: randomUUID(), toolName, args }),
  };
}

/** The OS sandbox that works here. bubblewrap may be there where the kernel blocks it. */
export function workingSandbox(): "seatbelt" | "bwrap" | undefined {
  const works = (file: string, ...args: string[]) => spawnSync(file, args).status === 0;
  const { seatbelt, bwrap } = detectSandboxCapabilities();
  if (
    seatbelt &&
    works("/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true")
  )
    return "seatbelt";
  return bwrap && works("bwrap", "--ro-bind", "/", "/", "true") ? "bwrap" : undefined;
}

/** An approval backend that notes what it is asked and gives the same answer each time. */
export function answering(approved: boolean) {
  const asked: ApprovalRequest[] = [];
  const backend: ApprovalBackend = {
    async requestApproval(request) {
      asked.push(request);
      return { approved };
    },
  };
  return { asked, backend };
}

/** Git as the user runs it: outside the sandbox and without their own settings. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}
