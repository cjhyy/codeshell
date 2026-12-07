import type { SessionToolHost, StreamEvent } from "@cjhyy/code-shell-core/extension";
import type { ExternalRuntimeDescriptor } from "../registry/descriptor.js";
import type { ExternalRuntimeSessionOptions } from "../session-factory.js";
import type { ExternalHostMcpServer } from "../shared/host-mcp-servers.js";
import type { BridgeToolHost, McpBridgeHandle } from "../shared/mcp-bridge.js";
import type { ExternalRuntimeTurnInput } from "../turn-input.js";

/**
 * A started runtime, as the session factory drives it. Optional members are the
 * capabilities a protocol may lack; callers test for the member, never for the
 * runtime's name.
 */
export interface RuntimeConnection {
  /** Runtime-side id (thread, session). Resume and routing only. */
  readonly runtimeSessionId: string | undefined;
  readonly resolvedModel?: string;
  send(
    input: ExternalRuntimeTurnInput,
    onEvent?: (event: StreamEvent) => void,
  ): Promise<{ done: Promise<void>; accepted?: true }>;
  /** Add input to the running turn. */
  steer?(text: string): Promise<void>;
  interrupt(): Promise<void>;
  /** End a process that finished its reply and only lingers for its own background work. */
  releaseIdle?(sticky?: boolean): Promise<boolean>;
  close(): Promise<void>;
}

export interface ProtocolPrepareContext {
  descriptor: ExternalRuntimeDescriptor;
  options: ExternalRuntimeSessionOptions;
  /** The authorization boundary for every tool call the runtime makes. */
  host: SessionToolHost;
}

export interface ProtocolConnectContext {
  bridge: McpBridgeHandle;
  /** Tools the host exposes, after the allowlist and visibility guards. */
  exposedToolNames: readonly string[];
  /** Host-owned stdio servers this session may be offered; empty when restricted. */
  hostMcpServers: readonly ExternalHostMcpServer[];
  /** The provider went away on its own. */
  disconnected: () => void;
  /**
   * Hand the connection to the factory as soon as it holds a process, before a
   * handshake that can fail, so the factory's teardown also closes that process.
   */
  own(connection: RuntimeConnection): void;
  log: (event: string, data: Record<string, unknown>) => void;
}

export interface ProtocolSession {
  /** What the bridge serves: the host, or the host as this protocol wraps it. */
  readonly bridgeHost: BridgeToolHost;
  connect(context: ProtocolConnectContext): Promise<RuntimeConnection>;
  /** Release what `prepare` allocated. Runs after the host is disposed. */
  dispose?(): void;
}

/**
 * One wire protocol. Everything a descriptor cannot express lives here: how the
 * process is told about the bridge, how its events become `StreamEvent`s, how
 * its approvals reach the host and when a turn has ended.
 */
export interface ProtocolAdapter {
  readonly protocol: string;
  /** Runs once the host exists and before it is registered on the bridge. */
  prepare(context: ProtocolPrepareContext): ProtocolSession;
}
