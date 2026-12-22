import type { ExternalRuntimeKind } from "@cjhyy/code-shell-capability-coding/external-runtimes";
import type { PermissionMode } from "@cjhyy/code-shell-core";
import type { SessionSettingChoices } from "@cjhyy/code-shell-core/session-v2";
import type { ExternalRuntimeToolPreset } from "./external-runtime-tool-presets.js";

export interface ExternalRuntimeStartRequest {
  kind: ExternalRuntimeKind;
  /** Selected by Main on the private control path, never copied from a renderer payload. */
  creation?:
    | { origin: "desktop"; draftToken?: string; sessionBrief?: string; settings: SessionSettingChoices }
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
  profileChoice?: import("@cjhyy/code-shell-core").SessionState["profileChoice"];
  /** The renderer that owns this session's host-loopback surface. */
  ownerWebContentsId?: number;
  /**
   * Caller authority, checked through `mainCallbacks.authorizeStart` only until startup
   * completes; never a turn lease.
   */
  startAuthority?: string;
}
