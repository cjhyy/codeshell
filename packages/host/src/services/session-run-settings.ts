import {
  sessionPermissionModes,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";
import {
  resolveSessionSettings,
  sessionPermission,
  type SessionSettingDefaults,
} from "./session-settings.js";

export type RunPermissionMode = (typeof sessionPermissionModes)[number];

/** What a sender put on its request. None of it is trusted. */
export type RunSettingsRequest = {
  permission?: unknown;
  model?: unknown;
  effort?: unknown;
  planMode?: unknown;
};

/**
 * Where the Session stands in the Host directory when a turn is admitted.
 * `created` is a Session this very request creates. `unregistered` is an
 * existing Session the directory has no row for, so it has no stored choices.
 */
export type RunSettingsSession =
  | { state: "created" }
  | { state: "unregistered" }
  | { state: "registered"; settings: SessionSettingChoices; directoryVersion: number };

/** The settings one turn runs with, decided by the Host before dispatch. */
export type RunAdmission = {
  permissionMode: RunPermissionMode;
  planMode: boolean;
  model?: string;
  /** False when `model` is only a default: the executor the sender addressed
   * keeps its own default then, and no stored or requested choice is lost. */
  modelExplicit: boolean;
  effort?: string;
  /** Choices a creating request made, for the directory row of the new Session. */
  initial?: SessionSettingChoices;
  /** Set when this request creates the Session, which then has no row yet. */
  creating?: true;
  /** A running external executor cannot change a stored mode in place. */
  storedPermission?: string;
  /** A prepared target must keep its identity and version until dispatch. */
  registration?: string;
  /** Changes when the choices in force or the defaults consulted change. It
   * does not move when the creating request's Session gets its row. */
  settingsRevision: string;
};

export type RunAdmissionResult =
  | { kind: "admitted"; admission: RunAdmission }
  /** A field on the request is not a value any layer may use. */
  | { kind: "invalid"; field: "permission" | "model" | "effort" }
  /** A default the turn depends on could not be read; nothing lower is used instead. */
  | { kind: "unresolved"; fields: readonly string[] };

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

function requestedChoices(
  request: RunSettingsRequest,
): SessionSettingChoices | { invalid: "permission" | "model" | "effort" } {
  const choices: SessionSettingChoices = {};
  if (request.permission != null) {
    const permission = sessionPermission(request.permission);
    if (!permission) return { invalid: "permission" };
    choices.permission = permission;
  }
  if (request.model != null) {
    const model = text(request.model, 512);
    if (!model) return { invalid: "model" };
    choices.model = model;
  }
  if (request.effort != null) {
    const effort = text(request.effort, 64);
    if (!effort) return { invalid: "effort" };
    choices.effort = effort;
  }
  return choices;
}

/**
 * Decide the permission and model of one turn.
 *
 * - A creating request supplies the new Session's initial choices.
 * - A registered Session runs with its directory row. A v3 request cannot
 *   change that: its permission, model and effort fields are ignored.
 * - A v2 request on a registered Session is still a per-call choice, as those
 *   clients keep their own selection until they move to v3. It never
 *   overrides a choice the directory holds, and it is never written back.
 * - An unregistered existing Session has no row, so the request is the only
 *   choice there is, for either version.
 *
 * `hostMode` is a trusted caller's own mode for the turn (an unattended task,
 * a delegated job). It replaces whatever the layers resolved, so a project
 * default of full access never reaches such a turn.
 *
 * Plan mode only narrows a turn, so the request's flag is always honoured.
 */
export function admitRunSettings(input: {
  session: RunSettingsSession;
  version: 2 | 3;
  requested: RunSettingsRequest;
  defaults: SessionSettingDefaults;
  hostMode?: RunPermissionMode;
}): RunAdmissionResult {
  const { session, version, defaults, hostMode } = input;
  const stored = session.state === "registered" ? session.settings : {};
  let choices: SessionSettingChoices = stored;
  let initial: SessionSettingChoices | undefined;
  if (session.state !== "registered" || version === 2) {
    const requested = requestedChoices(input.requested);
    if ("invalid" in requested) return { kind: "invalid", field: requested.invalid };
    // Effort belongs to its model: a stored effort is kept only with the stored model.
    const model = stored.model ?? requested.model;
    const effort =
      stored.model !== undefined || requested.model === undefined
        ? (stored.effort ?? requested.effort)
        : requested.effort;
    choices = {
      ...((stored.permission ?? requested.permission) !== undefined && {
        permission: stored.permission ?? requested.permission,
      }),
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort }),
    };
    if (session.state === "created" && Object.keys(requested).length) initial = requested;
  }
  const resolved = resolveSessionSettings(choices, defaults);
  // A trusted caller's own mode does not depend on any permission default.
  const blocking = resolved.unresolved.filter((field) => !(hostMode && field === "permission"));
  if (blocking.length) return { kind: "unresolved", fields: blocking };
  const permission =
    hostMode ??
    sessionPermissionModes.find((mode) => mode === resolved.effective.permission) ??
    "default";
  const { model, effort } = resolved.effective;
  return {
    kind: "admitted",
    admission: {
      permissionMode: permission,
      planMode: input.requested.planMode === true || permission === "plan",
      ...(model !== undefined && { model }),
      modelExplicit: choices.model !== undefined,
      ...(effort !== undefined && { effort }),
      ...(initial && { initial }),
      ...(session.state === "created" && { creating: true as const }),
      settingsRevision: JSON.stringify([
        resolved.defaultsRevision,
        choices.permission ?? null,
        choices.model ?? null,
        choices.effort ?? null,
        hostMode ?? null,
      ]),
    },
  };
}

/**
 * What the execution end reports about the run a request came from. It is
 * read from the running turn, never from the directory, a state snapshot or
 * anything a client says.
 */
export type RunProof = {
  sessionId: string;
  runId: string;
  generation: number;
  /** The mode the turn is really running with. */
  actual: RunPermissionMode;
  /** Narrowing ceilings in force right now, read when the request is decided. */
  ceilings: readonly RunPermissionMode[];
};

export type AutoDecisionRequest = {
  sessionId: string;
  runId: string;
  generation: number;
  kind: "approval" | "question";
  /** The tool or policy asked for a person, whatever the mode. */
  explicit: boolean;
  /** Re-delivered from a snapshot or a previous connection, not raised just now. */
  replayed: boolean;
  /** Timed out, withdrawn or already settled. */
  settled: boolean;
};

/**
 * Whether the Host may answer this request itself. Only an ordinary tool
 * approval raised just now by the proven run qualifies, and only when that
 * run really has full access with no ceiling narrowing it. Everything else
 * waits for a person or follows the existing refusal policy.
 */
export function runProofAutoApproves(
  proof: RunProof | undefined,
  request: AutoDecisionRequest,
): boolean {
  return (
    !!proof &&
    request.kind === "approval" &&
    !request.explicit &&
    !request.replayed &&
    !request.settled &&
    proof.sessionId === request.sessionId &&
    proof.runId === request.runId &&
    proof.generation === request.generation &&
    proof.actual === "bypassPermissions" &&
    proof.ceilings.every((ceiling) => ceiling === "bypassPermissions")
  );
}
