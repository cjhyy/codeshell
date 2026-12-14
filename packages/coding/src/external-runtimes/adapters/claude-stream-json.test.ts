import { describe, expect, test } from "bun:test";
import type { SessionToolHost } from "@cjhyy/code-shell-core/extension";
import { claudeStreamJsonAdapter } from "./claude-stream-json.js";
import { builtinExternalRuntimes } from "../registry/registry.js";
import { CLAUDE_PERMISSION_PROMPT_TOOL } from "../claude-code/permissions.js";
import type { ClaudeRuntimeOptions } from "../claude-code/runtime.js";
import type { ExternalRuntimeSessionOptions } from "../session-factory.js";
import { startExternalRuntimeSession } from "../session-factory.js";
import type { McpBridgeHandle } from "../shared/mcp-bridge.js";

// Everything here is in memory: the provider factory captures the runtime
// options, so no bridge, port or CLI process is created.
const descriptor = builtinExternalRuntimes.get("claude-code")!;
const host = {
  businessSessionId: "room-1",
  listTools: () => [],
  execute: async () => ({ result: "" }),
} as unknown as SessionToolHost;
const bridge = { token: "t", tokenEnvVar: "X" } as unknown as McpBridgeHandle;

async function connect(options: Partial<ExternalRuntimeSessionOptions>) {
  let captured: ClaudeRuntimeOptions | undefined;
  const session = claudeStreamJsonAdapter.prepare({
    descriptor,
    host,
    options: {
      kind: "claude-code",
      cwd: "/synthetic/project",
      businessSessionId: "room-1",
      permissionMode: "default",
      presetRules: [],
      projectTrusted: false,
      planMode: false,
      registry: undefined as never,
      visibility: undefined as never,
      hooks: { onClaudePermissionPrompt: async () => ({ approved: false }) },
      providerFactories: {
        codex: async () => {
          throw new Error("unused");
        },
        claude: async (runtimeOptions) => {
          captured = runtimeOptions;
          return {} as never;
        },
      },
      ...options,
    } as ExternalRuntimeSessionOptions,
  });
  await session.connect({
    bridge,
    exposedToolNames: [],
    hostMcpServers: [],
    disconnected: () => {},
    own: () => {},
    log: () => {},
  });
  return { captured: captured!, session };
}

describe("claude-stream-json adapter launch seams", () => {
  test("a Host process launcher reaches the per-turn runtime unchanged", async () => {
    const launcher = (() => {
      throw new Error("not called here");
    }) as NonNullable<ExternalRuntimeSessionOptions["claudeSpawn"]>;
    const { captured } = await connect({ claudeSpawn: launcher });
    expect(captured.spawnProcess).toBe(launcher);
    const { captured: plain } = await connect({});
    expect(plain.spawnProcess).toBeUndefined();
  });

  test("bypass asks nothing by default, but a room may still route interactive asks", async () => {
    const bypass = await connect({ claudePermissionMode: "bypassPermissions" });
    expect(bypass.captured.permissionMode).toBe("bypassPermissions");
    expect(bypass.captured.permissionPromptTool).toBeUndefined();

    const room = await connect({
      claudePermissionMode: "bypassPermissions",
      claudePermissionPromptAlways: true,
    });
    expect(room.captured.permissionMode).toBe("bypassPermissions");
    expect(room.captured.permissionPromptTool).toBe(CLAUDE_PERMISSION_PROMPT_TOOL);

    // Plan and dontAsk stay without a prompt even when a room asks for one.
    for (const mode of ["plan", "dontAsk"] as const) {
      const quiet = await connect({
        claudePermissionMode: mode,
        claudePermissionPromptAlways: true,
      });
      expect(quiet.captured.permissionPromptTool).toBeUndefined();
    }
    // Without a decider there is nobody to ask; the flag cannot add a prompt.
    const unanswered = await connect({
      claudePermissionMode: "bypassPermissions",
      claudePermissionPromptAlways: true,
      hooks: {},
    });
    expect(unanswered.captured.permissionPromptTool).toBeUndefined();
  });

  test("an admitted local runtime cannot receive a Host launcher or prompt override", async () => {
    const admitted = {
      ...descriptor,
      id: "local-claude",
      permissions: "reviewed-bridge" as const,
      nativeTools: "disabled" as const,
      capabilities: {},
    };
    // If the guard were missing, the first registry read (before any bridge or
    // port exists) throws instead, so this case can never open a loopback bridge.
    const registry = new Proxy(
      {},
      {
        get() {
          throw new Error("registry read before the launch-authority check");
        },
      },
    ) as never;
    for (const extra of [
      { claudeSpawn: (() => undefined) as never },
      { claudePermissionPromptAlways: true as const },
    ]) {
      await expect(
        startExternalRuntimeSession({
          admission: {
            descriptor: admitted,
            revision: "r1",
            command: "claude",
            environment: {},
            assertCurrent() {},
          },
          kind: "claude-code",
          cwd: "/synthetic/project",
          businessSessionId: "room-1",
          permissionMode: "default",
          presetRules: [],
          projectTrusted: false,
          planMode: false,
          registry,
          visibility: undefined as never,
          ...extra,
        }),
      ).rejects.toThrow("cannot honor this launch authority");
    }
  });
});
