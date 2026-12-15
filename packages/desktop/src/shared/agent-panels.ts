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
  /** Set only by Main for an invoke whose approval named this declaration. */
  approvedDeclaration?: AgentPanelToolDescriptorWire;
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
  const { installKey, digest, declaration, expiresAtMs } = value as Record<string, unknown>;
  if (!declaration || typeof declaration !== "object" || Array.isArray(declaration)) return false;
  const tool = declaration as Record<string, unknown>;
  return (
    typeof installKey === "string" &&
    installKey.length > 0 &&
    installKey.length <= 512 &&
    typeof digest === "string" &&
    /^[a-f0-9]{64}$/.test(digest) &&
    typeof tool.name === "string" &&
    typeof tool.description === "string" &&
    typeof tool.readOnly === "boolean" &&
    !!tool.inputSchema &&
    typeof tool.inputSchema === "object" &&
    !Array.isArray(tool.inputSchema) &&
    typeof expiresAtMs === "number" &&
    Number.isSafeInteger(expiresAtMs)
  );
}
