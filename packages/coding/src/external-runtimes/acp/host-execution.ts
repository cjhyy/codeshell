import type { AcpStdioTransport } from "./stdio.js";

export interface AcpHostInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly signal: AbortSignal;
}

/**
 * What a confined ACP process can reach besides its own stdio pipes. Only the
 * Host execution boundary states this; an agent's protocol capability report
 * never widens it. `"stdio-only"`: no channel back to the Host's loopback
 * tool bridge, so that bridge is never offered to the agent.
 */
export type AcpProcessConnectivity = "stdio-only";

/**
 * Trusted Host composition contract. Both operations must use a confined
 * process with no native tool authority, access limited to the authorized
 * workspace and approved resources, and teardown of the whole process tree.
 * A plain stdio spawn or a protocol capability report cannot fulfill this.
 */
export interface AcpHostExecution {
  open(invocation: AcpHostInvocation): AcpStdioTransport | Promise<AcpStdioTransport>;
  /** Run the bounded version preflight under the same confinement. */
  probeVersion?(invocation: AcpHostInvocation): Promise<string | undefined>;
  /** Declared by the boundary itself; omitted when the process may reach the Host bridge. */
  readonly connectivity?: AcpProcessConnectivity;
}

/** The Host binds this grant to the approved invocation and canonical cwd. */
export interface AcpProcessAdmission {
  readonly cwd: string;
  /** Copied from the admitting execution boundary for this launch. */
  readonly connectivity?: AcpProcessConnectivity;
  open(): Promise<AcpStdioTransport>;
}

export function acpIsolationUnavailable() {
  return Object.assign(
    new Error(
      "ACP requires a Host process boundary that disables native tools and confines workspace access",
    ),
    { code: "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE" as const },
  );
}
