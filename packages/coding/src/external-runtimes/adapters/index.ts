import type { ExternalRuntimeDescriptor } from "../registry/descriptor.js";
import { claudeStreamJsonAdapter } from "./claude-stream-json.js";
import { codexAppServerAdapter } from "./codex-app-server.js";
import { acpAdapter } from "./acp.js";
import type { ProtocolAdapter } from "./types.js";

const ADAPTERS: ReadonlyMap<string, ProtocolAdapter> = new Map(
  [codexAppServerAdapter, claudeStreamJsonAdapter, acpAdapter].map((adapter) => [
    adapter.protocol,
    Object.freeze(adapter),
  ]),
);

/** The adapter for a descriptor's `protocol`, when CodeShell speaks it. */
export function protocolAdapterFor(protocol: string): ProtocolAdapter | undefined {
  return ADAPTERS.get(protocol);
}

export function runtimeModelDiscovery(descriptor: ExternalRuntimeDescriptor) {
  return descriptor.modelSource === "runtime"
    ? protocolAdapterFor(descriptor.protocol)?.modelDiscovery
    : undefined;
}

export function runtimeUsageAccounting(descriptor: ExternalRuntimeDescriptor) {
  return protocolAdapterFor(descriptor.protocol)?.usageAccounting;
}

export function runtimeUsesLoginPathRefresh(descriptor: ExternalRuntimeDescriptor): boolean {
  return protocolAdapterFor(descriptor.protocol)?.refreshSearchPath === true;
}

export function runtimeStartsProcessPerTurn(descriptor: ExternalRuntimeDescriptor): boolean {
  return protocolAdapterFor(descriptor.protocol)?.processPerTurn === true;
}

export type {
  ProtocolAdapter,
  ProtocolConnectContext,
  ProtocolPrepareContext,
  ProtocolSession,
  RuntimeConnection,
} from "./types.js";
