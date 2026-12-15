import { realpathSync } from "node:fs";
import { acpIsolationUnavailable } from "../acp/host-execution.js";
import { connectAcpSession } from "../acp/session.js";
import type { ProtocolAdapter } from "./types.js";

/** One stdio adapter for every admitted ACP v1 description. */
export const acpAdapter: ProtocolAdapter = {
  protocol: "acp",
  capabilities: Object.freeze({}),
  usageAccounting: "turn",
  validateStart(options) {
    const grant = options.admission?.acpProcess;
    if (!grant) throw acpIsolationUnavailable();
    if (!options.projectTrusted) throw new Error("ACP requires an authorized Host workspace");
    if (realpathSync(options.cwd) !== grant.cwd)
      throw new Error("ACP launch workspace does not match the Host grant");
    if (
      options.model !== undefined ||
      options.initialContext ||
      options.developerInstructions ||
      options.planMode
    )
      throw new Error("ACP cannot honor the requested model, instructions, or plan mode");
  },
  prepare({ descriptor, options, host }) {
    const admission = options.admission!;
    const ask = options.hooks?.onStructuredQuestion;
    return {
      bridgeHost: host,
      async connect({ bridge, exposedToolNames, disconnected, own }) {
        admission.assertCurrent();
        const grant = admission.acpProcess!;
        const transport = await grant.open();
        return connectAcpSession(transport, {
          cwd: grant.cwd,
          agentName: descriptor.displayName,
          businessSessionId: options.businessSessionId,
          resumeRuntimeSessionId: options.resumeRuntimeSessionId,
          approvalBackend: options.acpApprovalBackend,
          questionBackend:
            admission.acpStructuredQuestions === true && typeof ask === "function"
              ? {
                  ask,
                  requireRecordedOutput: options.hooks?.requireStructuredQuestionRecording,
                  isAuthorized: () => {
                    try {
                      admission.assertCurrent();
                      return (
                        !admission.signal?.aborted &&
                        options.getRuntimeToolAuthorization?.() === true
                      );
                    } catch {
                      return false;
                    }
                  },
                }
              : undefined,
          // The Host boundary, not the agent's MCP capability claim, decides
          // whether the loopback bridge is reachable from this process.
          hostBridge:
            grant.connectivity === "stdio-only"
              ? undefined
              : {
                  bridge,
                  exposedToolNames,
                  isAuthorized: options.getRuntimeToolAuthorization,
                },
          signal: admission.signal,
          disconnected,
          own: (connection) => {
            own(connection);
            admission.assertCurrent();
          },
        });
      },
    };
  },
};
