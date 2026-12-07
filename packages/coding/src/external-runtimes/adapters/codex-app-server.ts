import { CodexRuntime } from "../codex/runtime.js";
import type { ProtocolAdapter } from "./types.js";

/** Codex's JSON-RPC app-server: one resident process, threads and turns over stdio. */
export const codexAppServerAdapter: ProtocolAdapter = {
  protocol: "codex-app-server",
  prepare({ descriptor, options, host }) {
    return {
      bridgeHost: host,
      async connect({ bridge, hostMcpServers, disconnected, own, log }) {
        const create =
          options.providerFactories?.codex ?? ((opts, hooks) => new CodexRuntime(opts, hooks));
        const approvalBackend = options.approvalBackend;
        const codex = await create(
          {
            cwd: options.cwd,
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
            client: {
              command: descriptor.launch.command,
              args: descriptor.launch.args,
              ...options.codexClient,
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
        await codex.start();
        return codex;
      },
    };
  },
};
