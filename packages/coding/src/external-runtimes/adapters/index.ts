import { claudeStreamJsonAdapter } from "./claude-stream-json.js";
import { codexAppServerAdapter } from "./codex-app-server.js";
import type { ProtocolAdapter } from "./types.js";

const ADAPTERS: ReadonlyMap<string, ProtocolAdapter> = new Map(
  [codexAppServerAdapter, claudeStreamJsonAdapter].map((adapter) => [adapter.protocol, adapter]),
);

/** The adapter for a descriptor's `protocol`, when CodeShell speaks it. */
export function protocolAdapterFor(protocol: string): ProtocolAdapter | undefined {
  return ADAPTERS.get(protocol);
}

export type {
  ProtocolAdapter,
  ProtocolConnectContext,
  ProtocolPrepareContext,
  ProtocolSession,
  RuntimeConnection,
} from "./types.js";
