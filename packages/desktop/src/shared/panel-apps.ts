import type { NativePluginPanelInvocation } from "@cjhyy/code-shell-core";

export const PANEL_APP_API_VERSION = 14 as const;

export const PANEL_APP_PERMISSION_NAMES = [
  "context.session",
  "context.workspace",
  "storage",
  "external.open",
  "agent.submitPrompt",
  "agent.task",
  "workspace.info",
  "workspace.read",
  "workspace.write",
  "notifications.send",
  "audio.transcribe",
  "credentials.cookies",
  "automations.manage",
  "process",
  "background.services",
  "resources",
  "resources.directRead",
  "credentials.connections",
  "media",
  "media.capture",
] as const;

export type PanelAppPermission = (typeof PANEL_APP_PERMISSION_NAMES)[number];

/** The Session a Panel's own AI task (`agent.task`) runs in. No list shows it. */
export function isPanelTaskSessionId(sessionId: string | undefined): boolean {
  return !!sessionId?.startsWith("panel-task-");
}

/** Desktop settings can inspect or change startup policy, never service config or data. */
export type PanelServiceMode = "off" | "on-demand" | "always";
export interface PanelStartupTarget {
  projectPath: string;
  appId: string;
  revision: string;
}
export interface PanelConsolePreference {
  revision: string;
  /** A picker never grants permission to run a package. */
  menu?: true;
  /** Only a deliberate, revision-checked return to chat is possible. */
  needsReset?: boolean;
  selection: { appId: string; version: string; current: boolean } | null;
}
export interface PanelConsolePreferenceChange {
  expectedRevision: string;
  selection: { appId: string; packageDigest: string } | "menu" | null;
}
export interface PanelServiceTarget extends PanelStartupTarget {
  name: string;
}
export interface PanelServiceStatus {
  desired: PanelServiceMode;
  desiredRevision: number;
  phase:
    | "stopped"
    | "starting"
    | "running"
    | "draining"
    | "backoff"
    | "failed"
    | "paused"
    | "revoked"
    | "stop-unconfirmed"
    | "needs-consent";
  lastError: string | null;
}
export interface PanelServiceChange {
  desired: PanelServiceMode;
  expectedRevision: number;
}

/**
 * Mirrors core's PANEL_APP_ICONS. The renderer is isolated from core runtime
 * imports, so parity is checked in a Desktop main-process test.
 */
export const PANEL_APP_ICON_NAMES = [
  "panel",
  "activity",
  "bar-chart-3",
  "chart",
  "file-text",
  "globe",
  "image",
  "layout-dashboard",
  "line-chart",
  "palette",
  "pie-chart",
  "table",
  "terminal",
] as const;

export type PanelAppIconName = (typeof PANEL_APP_ICON_NAMES)[number];

export interface PanelAppDescriptor {
  /** Dock registry key, namespaced by the host as `panel-app:<appId>`. */
  id: string;
  /** Stable app identity from `.codeshell-panel/panel.json`. */
  appId: string;
  title: string;
  version: string;
  /** A project-specific variant; undefined is the legacy single-version catalog. */
  projectPaths?: string[];
  packageDigest?: string;
  packagePinned?: boolean;
  /** A standalone terminal entry is present in the verified project package. */
  hasConsole?: boolean;
  supportsPreload?: boolean;
  description?: string;
  icon: PanelAppIconName;
  singleton: boolean;
  permissions: PanelAppPermission[];
  nativeEntries?: Record<string, { entry: string; sha256: string }>;
  backgroundServices?: Record<
    string,
    {
      entry: string;
      channels: Record<string, { maxBytes: number }>;
      maxLifetimeMs: number;
      idleGraceMs: number;
    }
  >;
  agent?: {
    tools: PanelAppAgentToolDescriptor[];
    skills: string[];
  };
  /** Opaque asset authority. Never an install path. */
  hostId: string;
  /** Changes whenever installed app bytes change and forces a fresh guest. */
  revision: string;
}

export interface PanelAppAgentToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

export interface PanelAppAgentToolInvocation {
  appDescriptorId: string;
  bucket: string;
  toolName: string;
  arguments: Record<string, unknown>;
  nativePlugin?: NativePluginPanelInvocation;
  /**
   * The declaration the user approved for this one call. When present, Main
   * runs the tool only if the loaded panel still declares exactly this.
   */
  approvedDeclaration?: unknown;
}

/** Conditional project-binding state; revision is distinct from the guest package revision. */
export interface PanelAppBindingState {
  unavailable?: boolean;
  appId: string;
  revision: string;
  bound: boolean;
  globalDisabled: boolean;
  version: string;
  packageDigest?: string;
}

/** Extensions-page view of an independently installed Desktop Panel App. */
export interface PanelAppExtensionSummary extends PanelAppDescriptor {
  kind: "panel-app";
  bindingRevision?: string;
  /**
   * Effective state for the queried project. Identical to `projectBound`
   * unless a legacy user-level `disabledPanelApps` entry still vetoes the app;
   * that denylist no longer has a UI and survives only for hand-edited
   * settings and pre-existing files.
   */
  enabled: boolean;
  /** Explicitly available to the currently selected project. */
  projectBound: boolean;
  /** Legacy migration state, when present in old project settings. */
  projectOverride?: "on" | "off";
  updateSource: {
    kind: "dir" | "zip" | "git";
    label: string;
    available: boolean;
  };
}

export interface PreparedPanelApp {
  id: string;
  src: string;
  partition: string;
  revision: string;
}

/** Select an already-bound Panel tab; authority is derived in Main. */
export interface PanelAppWindowTarget {
  appDescriptorId: string;
  tabId: string;
  bucket: string;
}

export interface PanelAppBindInput {
  /** A standby guest has read-only access until the user opens it. */
  preloading?: boolean;
  guestId: number;
  appDescriptorId: string;
  tabId: string;
  bucket: string;
  sessionId?: string | null;
  projectPath: string;
  cwd?: string | null;
  visible: boolean;
  busy?: boolean;
  /** Host-private execution routing. Never exposed through context.get(). */
  modelKey?: string | null;
  /** Core permission spelling; plan mode is carried separately. */
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions" | "dontAsk";
  planMode?: boolean;
  hasGoal?: boolean;
  theme: "light" | "dark" | "system";
  locale: string;
}

export interface PanelAppHostContext {
  appId: string;
  visible: boolean;
  theme: "light" | "dark" | "system";
  locale: string;
  sessionId?: string;
  busy?: boolean;
  cwd?: string;
  trusted?: boolean;
  /** Host-resolved context identity; it never grants permissions. */
  projectScope?: {
    version: 1;
    environmentId: string;
    projectId: string;
    rootId: string;
  };
  apiVersion: typeof PANEL_APP_API_VERSION;
  host?: "desktop" | "hub";
  availableMethods?: string[];
  capabilities?: Record<string, unknown>;
  limitations?: string[];
}

export interface PanelAppCookieCredential {
  id: string;
  label: string;
  /** Whether the Host can still decrypt and parse the saved Cookie jar. */
  health?: "ready" | "corrupted";
  domain?: string;
  platform?: string;
  appUrl?: string;
  /** Settings → Cookie「AI 可自动取用」: use this login without a per-use prompt. */
  autoUseByAI?: boolean;
  autoInjectByAI?: boolean;
  cookieExpiry?: {
    nextExpiryAt?: string;
    persistentCount: number;
    sessionCount: number;
    expiredCount: number;
  };
}

/** Work that holds a reviewed Panel package change, as the Host can name it. */
export interface PanelAppChangeBlocker {
  kind:
    | "panel-call"
    | "agent-tool"
    | "process"
    | "agent-task"
    | "tool-job"
    | "automation"
    | "service";
  count: number;
  /** Trusted Host description, such as a native tool entry name. */
  label?: string;
  /** Present when an open Panel instance owns the work. */
  tabId?: string;
  bucket?: string;
  sessionId?: string;
}

export interface PanelAppUpdateInput {
  cwd: string;
  id: string;
  reviewToken: string;
  /** Close this app's instances in the affected projects and stop their work first. */
  force?: boolean;
}
export type PanelAppMutationFailure = {
  ok: false;
  error: string;
  blockers?: PanelAppChangeBlocker[];
};
export type PanelAppBindingResult =
  | { ok: true; bindings: PanelAppBindingState[] }
  | PanelAppMutationFailure;
export type PanelAppUninstallResult = { ok: true } | PanelAppMutationFailure;

export type PanelAppUpdateResult =
  | { ok: true; id: string }
  | {
      ok: false;
      previewChanged?: true;
      error: string;
      /** What still holds the change; offer to close it and retry with `force`. */
      blockers?: PanelAppChangeBlocker[];
    };
