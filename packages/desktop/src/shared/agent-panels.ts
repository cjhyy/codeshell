import type { NativePluginPanelInvocation } from "@cjhyy/code-shell-core";

export type AgentPanelSource = "builtin" | "builtin-panel-app" | "panel-app";

export interface AgentPanelDescriptorWire {
  id: string;
  title: string;
  source: AgentPanelSource;
}

export interface AgentPanelToolDescriptorWire {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface AgentPanelHostRequest {
  requestId: string;
  routing: "owner" | "broadcast";
  sessionId: string;
  bucket: string;
  action: "list" | "open" | "tools" | "invoke";
  panelId?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  nativePlugin?: NativePluginPanelInvocation;
}

export type AgentPanelHostResult =
  | { ok: true; panels: AgentPanelDescriptorWire[] }
  | { ok: true; panelId: string }
  | { ok: true; panelId: string; tools: AgentPanelToolDescriptorWire[] }
  | { ok: true; panelId: string; toolName: string; result: unknown }
  | { ok: false; panelId?: string; detail: string };

export interface AgentPanelHostResponse {
  requestId: string;
  result: AgentPanelHostResult;
}
export function isNativePluginPanelInvocation(value: unknown): value is NativePluginPanelInvocation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { installKey, digest, declarationDigest, expiresAtMs } = value as Record<string, unknown>;
  const isDigest = (input: unknown): boolean =>
    typeof input === "string" && /^[a-f0-9]{64}$/.test(input);
  return (
    typeof installKey === "string" &&
    installKey.length > 0 &&
    installKey.length <= 512 &&
    isDigest(digest) &&
    isDigest(declarationDigest) &&
    typeof expiresAtMs === "number" &&
    Number.isSafeInteger(expiresAtMs)
  );
}
