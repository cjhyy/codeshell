import type { RuntimeProtocol } from "@cjhyy/code-shell-capability-coding/external-runtimes";

export const RUNTIME_SETTINGS_IPC = "settings:externalRuntimes";
export const RUNTIME_SETTINGS_CHANGED = "externalRuntime:catalogChanged";

export type RuntimeSettingsRequest =
  | { action: "list" | "refresh" }
  | { action: "approve" | "test" | "revoke"; token: string };

export type RuntimeAvailability =
  | "flag-off"
  | "acp-isolation"
  | "acp-version-probe"
  | "acp-launch-unsupported"
  | "credentials"
  | "executable-missing"
  | "version-unchecked"
  | "version-unknown"
  | "version-too-old"
  | "eligible";

export type RuntimeSettingsRow =
  | {
      source: string;
      state: "invalid";
      reason:
        | "id-conflict"
        | "malformed-json"
        | "unsupported-protocol"
        | "invalid-file"
        | "invalid-directory";
    }
  | {
      source: string;
      id: string;
      label: string;
      digest: string;
      protocol: RuntimeProtocol;
      command: string;
      argumentCount: number;
      minimumVersion?: string;
      version?: string;
      modelSource: "none" | "static" | "runtime";
      options: readonly string[];
      capabilities: readonly string[];
      state: "pending" | "changed" | "approved";
      approval: boolean;
      availability: RuntimeAvailability;
      token: string;
      check?: "preflight" | "discovery" | "failed";
      /** ACP only: state of the Host process boundary. */
      isolation?:
        | "absent"
        | "unsupported-platform"
        | "sandbox-unavailable"
        | "self-check-failed"
        | "unverified"
        | "verified";
      /** ACP only, when the description asks for it: the separately approved question grant. */
      structuredQuestions?: "approval-required" | "granted";
    };

export interface RuntimeSettingsSnapshot {
  rows: RuntimeSettingsRow[];
}

export interface RuntimeSettingsApi {
  list(): Promise<RuntimeSettingsSnapshot>;
  refresh(): Promise<RuntimeSettingsSnapshot>;
  approve(token: string): Promise<RuntimeSettingsSnapshot>;
  test(token: string): Promise<RuntimeSettingsSnapshot>;
  revoke(token: string): Promise<RuntimeSettingsSnapshot>;
}

export function parseRuntimeSettingsRequest(value: unknown): RuntimeSettingsRequest {
  function invalid(): never {
    throw new Error("Invalid external runtime settings request");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  const { action, token } = value as Record<string, unknown>;
  const count = Object.keys(value).length;
  if (action === "list" || action === "refresh") {
    if (count === 1) return { action };
  } else if (action === "approve" || action === "test" || action === "revoke") {
    if (count === 2 && typeof token === "string" && /^[a-f0-9]{64}$/.test(token))
      return { action, token };
  }
  return invalid();
}
