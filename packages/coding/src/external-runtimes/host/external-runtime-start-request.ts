import type { ExternalRuntimeKind } from "../index.js";
import type { PermissionMode } from "@cjhyy/code-shell-core/extension";
import type { SessionSettingChoices } from "@cjhyy/code-shell-core/extension/host";
import type { ExternalRuntimeToolPreset } from "./external-runtime-tool-presets.js";

/** External runtimes run plan as a flag and have no auto mode. */
export function externalPermissionMode(mode: unknown) {
  return mode === "default" ||
    mode === "acceptEdits" ||
    mode === "bypassPermissions" ||
    mode === "dontAsk"
    ? mode
    : "default";
}

export interface ExternalRuntimeStartRequest {
  kind: ExternalRuntimeKind;
  /** Selected by Main on the private control path, never copied from a renderer payload. */
  creation?:
    | {
        origin: "desktop";
        draftToken?: string;
        sessionBrief?: string;
        settings: SessionSettingChoices;
      }
    | { origin: "automation"; occurrence: string; settings?: SessionSettingChoices };
  /** Private Host selection. Public Desktop, mobile and room requests select built-ins. */
  runtimeId?: string;
  sessionId: string;
  cwd: string;
  /** Canonical Session/project root, supplied only by Main's workspace authority. */
  mainRoot?: string;
  model?: string;
  modelKey?: string;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  hasGoal?: boolean;
  initialContext?: string;
  developerInstructions?: string;
  /** Main-owned capability restriction; never supplied by renderer/provider input. */
  toolProfile?: ExternalRuntimeToolPreset;
  /** Legacy named pin; `profileChoice` wins. Omitting both keeps the persisted choice. */
  workspaceProfile?: string;
  profileChoice?: import("@cjhyy/code-shell-core/extension/host").SessionState["profileChoice"];
  /** The renderer that owns this session's host-loopback surface. */
  ownerWebContentsId?: number;
  /**
   * Caller authority, checked through `mainCallbacks.authorizeStart` only until startup
   * completes; never a turn lease.
   */
  startAuthority?: string;
}
