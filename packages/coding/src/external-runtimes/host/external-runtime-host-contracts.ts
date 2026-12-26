/** What the loading Host supplies. Structural, so coding depends on neither Host, Server nor Pet. */
import type {
  BuiltinTool,
  BuiltinToolExposure,
  RegisteredTool,
  RunBehaviorProfile,
  PermissionMode,
} from "@cjhyy/code-shell-core/extension";
import type {
  GoalConfig,
  SessionState,
  SessionSettingChoices,
  ToolRegistry,
} from "@cjhyy/code-shell-core/extension/host";
import type { AcpHostExecution } from "../index.js";

/** Host-decided settings of one turn. */
export interface ExternalRunAdmission {
  permissionMode: PermissionMode;
  planMode: boolean;
  model?: string;
  modelExplicit: boolean;
  modelCleared?: true;
  initial?: SessionSettingChoices;
  storedPermission?: string;
}

/** Ask the Host for a turn's settings, with the check to repeat right before dispatch. */
export type AdmitExternalRun = (request: {
  sessionId: string;
  version: 3;
  requested: { model?: unknown; planMode?: unknown };
  created?: { mainRoot: string };
  hostMode?: PermissionMode;
  /** Hold `hostMode` to the Session's own permission. */
  continues?: true;
  identityOnly?: true;
}) => Promise<{ admission: ExternalRunAdmission; assertCurrent(): Promise<void> }>;

/** What the Host judges before it answers an approval without asking a person. */
export interface ExternalRunProof {
  sessionId: string;
  runId: string;
  generation: number;
  actual: PermissionMode;
  ceilings: readonly PermissionMode[];
}
export type ExternalRunAutoApproves = (
  proof: ExternalRunProof,
  request: {
    sessionId: string;
    runId: string;
    generation: number;
    kind: "approval" | "question";
    explicit: boolean;
    replayed: boolean;
    settled: boolean;
  },
) => boolean;

type ExternalProvider = Exclude<
  NonNullable<SessionState["sessionV2Creation"]>["runtime"],
  "native"
>;

/** Registers a new Session in the Host's directory. */
export interface ExternalSessionCreation {
  external(event: {
    draftToken?: string;
    sessionId: string;
    proofId: string;
    createdAt: number;
    runtime: ExternalProvider;
    occurrence?: string;
    settings?: SessionSettingChoices;
  }): Promise<unknown>;
  failed(error: unknown): void;
  /** The directory refused this identity for good; anything else may be retried. */
  isConflict(error: unknown): boolean;
  externalDraft?(sessionId: string, inputId: string, token: string): Promise<unknown>;
  confirmRuntime?(event: {
    sessionId: string;
    runtime: ExternalProvider;
    createdAt: number;
  }): Promise<unknown>;
}

export interface ExternalSessionTitles {
  generate(input: {
    sessionId: string;
    runId: string;
    displayText: string;
    answer: string;
    signal?: AbortSignal;
    assertCurrent(): void;
    publish?(title: string): void;
  }): Promise<unknown>;
}

/** Runs one delegation while the manager's own turn is still open; arguments pass through. */
export type ExternalImmediateDelegation = (sessionId: string, args: never) => Promise<unknown>;

/** Handlers of the assistant that owns notices and reports. Each is optional during startup. */
export interface ExternalRuntimeMimiHost {
  readNotice?: (
    sessionId: string,
    action: string,
    args: Record<string, unknown>,
  ) => Promise<unknown>;
  upsertRule?: (sessionId: string, args: Record<string, unknown>) => Promise<unknown>;
  report?(event: unknown): void;
}

export interface ExternalMimiToolBinding {
  /** The Host-bound business Session; never taken from the tool call. */
  sessionId: string;
  host: ExternalRuntimeMimiHost;
  /** This Session's persisted Goal (`ExternalRuntimeGoals.read`). */
  readGoal(): GoalConfig | undefined;
  /** Throws once this runtime has been replaced or stopped. */
  assertActive(): void;
}

/** Mimi's tools and manager profile. A Host without Mimi supplies nothing. */
export interface ExternalRuntimeMimi {
  /** Tools an ordinary work Session uses to reach Mimi. */
  work: {
    catalog: readonly { definition: RegisteredTool; exposure: BuiltinToolExposure }[];
    /** Registers what the handlers support and returns the registered names. */
    register(
      registry: Pick<ToolRegistry, "registerTool" | "unregisterTool">,
      binding: ExternalMimiToolBinding,
    ): string[];
    instructions(names: readonly string[]): string | undefined;
  };
  /** Mimi's own chat manager running on an external runtime. */
  manager: {
    profile: RunBehaviorProfile;
    catalog: readonly BuiltinTool[];
    replyToolName: string;
  };
}

/** Metadata of a staged input attachment. */
export interface InputAttachmentMeta {
  id: string;
  sessionId: string;
  kind: string;
  origin: string;
  path: string;
  absPath: string;
  relPath?: string;
  mime?: string;
  size: number;
  sha256: string;
  originalName?: string;
  createdAt: number;
  sourcePath?: string;
  width?: number;
  height?: number;
  vision?: { include: boolean; mediaPath?: string; detail?: "low" | "standard" | "high" };
  directory?: { treePath?: string; truncated?: boolean; entryCount?: number };
}

/** One canonical transcript line. */
export interface RawTranscriptEvent {
  id: string;
  type: string;
  timestamp: number;
  turnNumber: number;
  data: Record<string, unknown>;
}

export type AcpIsolationState =
  | "unsupported-platform"
  | "sandbox-unavailable"
  | "self-check-failed"
  | "unverified"
  | "verified";

export interface AcpIsolationBlock {
  readonly code:
    | "EXTERNAL_RUNTIME_ACP_ISOLATION_UNAVAILABLE"
    | "EXTERNAL_RUNTIME_ACP_LAUNCH_UNSUPPORTED";
  readonly message: string;
}

/** Host extension of the ACP process contract. Descriptions cannot reach it. */
export interface HostAcpExecution extends AcpHostExecution {
  readonly probeVersion: NonNullable<AcpHostExecution["probeVersion"]>;
  state(): AcpIsolationState;
  /** A closed boundary blocks probing and launch for every ACP description. */
  unavailable(): AcpIsolationBlock | undefined;
  /** Static, side-effect-free launch-type check of the resolved executable. */
  assertLaunchable(command: string): void;
  /** Run (once) the fixed Host self-check. Never runs a described program. */
  verify(): Promise<void>;
}

/** Whether a described runtime can start now, and why not. */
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

export interface WorkspaceVersionChoice {
  token: string;
  label: string;
  minimumVersion: string;
}

export type WorkspaceVersionCheck =
  | { status: "eligible" | "version-too-old"; version: string }
  | { status: "version-unknown" | "failed" };
