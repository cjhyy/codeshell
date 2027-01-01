import { resolve } from "node:path";
import { discoverCodexModels } from "../codex/model-discovery.js";
import { CodexRuntime } from "../codex/runtime.js";
import type { ProtocolAdapter } from "./types.js";

/** Codex's JSON-RPC app-server: one resident process, threads and turns over stdio. */
export const codexAppServerAdapter: ProtocolAdapter = {
  protocol: "codex-app-server",
  usageAccounting: "cumulative",
  capabilities: Object.freeze({
    toolResultImages: true,
    steer: typeof CodexRuntime.prototype.steer === "function",
  }),
  refreshSearchPath: true,
  modelDiscovery: {
    discover: ({ args, ...options }) =>
      discoverCodexModels({ ...options, args: args && [...args] }),
    configuration: (cwd, env) => resolve(cwd, env.CODEX_HOME || ".codex", "config.toml"),
  },
  prepare({ descriptor, options, host }) {
    return {
      bridgeHost: host,
      async connect({ bridge, hostMcpServers, disconnected, own, log }) {
        const create =
          options.providerFactories?.codex ??
          ((opts, hooks, gone) => new CodexRuntime(opts, hooks, gone));
        const approvalBackend = options.approvalBackend;
        const codex = await create(
          {
            cwd: options.cwd,
            projectTrusted: options.projectTrusted,
            projectFolders: options.mainRoot ? [options.mainRoot] : undefined,
            businessSessionId: options.businessSessionId,
            bridge,
            ...(options.model ? { model: options.model } : {}),
            ...(options.resumeRuntimeSessionId
              ? { resumeRuntimeSessionId: options.resumeRuntimeSessionId }
              : {}),
            ...(options.initialContext ? { initialContext: options.initialContext } : {}),
            ...(options.developerInstructions
              ? { developerInstructions: options.developerInstructions }
              : {}),
            ...(options.sandbox ? { sandbox: options.sandbox } : {}),
            ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
            ...(options.disableNativeTools ? { disableNativeTools: true } : {}),
            ...(hostMcpServers.length ? { hostMcpServers } : {}),
            models: descriptor.models,
            threadWriter: options.codexThreadWriter?.(),
            client: {
              command: descriptor.launch.command,
              args: descriptor.launch.args,
              ...options.providerLaunch,
              ...options.codexClient,
              ...(options.admission
                ? {
                    command: options.admission.command,
                    env: options.admission.environment,
                  }
                : {}),
            },
            log,
          },
          {
            // No approval backend means no hook: the runtime then declines.
            ...(approvalBackend
              ? {
                  onHostMcpApproval: async (request) =>
                    (
                      await approvalBackend.requestApproval({
                        sessionId: options.businessSessionId,
                        toolName: `mcp__${request.serverName}__${request.toolName ?? "tool"}`,
                        args: request.args ?? {},
                        description:
                          request.message ??
                          `${descriptor.displayName} wants to use ${request.toolName ?? "a tool"} on ${request.serverName}.`,
                        riskLevel: "high",
                      })
                    ).approved === true,
                }
              : {}),
            ...options.hooks,
          },
          disconnected,
        );
        // Owned before the handshake can fail, so teardown also closes an
        // app-server that launched but could not initialize a thread.
        own(codex);
        options.admission?.assertCurrent();
        await codex.start(options.admission?.assertLaunchCurrent);
        if (options.admission) {
          const sandbox = codex.threadSandbox;
          const type =
            sandbox && typeof sandbox === "object" && "type" in sandbox ? sandbox.type : sandbox;
          if (type !== "readOnly" && type !== "read-only")
            throw new Error("Runtime did not confirm the requested read-only sandbox");
        }
        return codex;
      },
    };
  },
};
