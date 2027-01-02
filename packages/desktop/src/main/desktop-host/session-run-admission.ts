import { readSettingsJson } from "../settings-file.js";
import { join } from "node:path";
import { unassignedSessionProject } from "@cjhyy/code-shell-core/session-v2";
import {
  admitRunSettings,
  sessionSettingDefaults,
  settingDefaultsLayer,
  type DirectoryCommand,
  type DirectoryAnswer,
  type RunAdmission,
  type RunPermissionMode,
  type RunSettingsRequest,
  type SettingDefaultsLayer,
  type SessionV2Directory,
} from "@cjhyy/code-shell-host/session-v2";
import { defaultSessionModelKeyFromSettings } from "@cjhyy/code-shell-core/browser/session";
import { requestedRunSettings, type PreparedAgentRunMetadata } from "../agent-run-metadata.js";

/** One turn's request for settings, from any sender. */
export type RunAdmissionRequest = {
  sessionId: string;
  /** The session protocol negotiated by the sender. */
  version: 3;
  requested: RunSettingsRequest;
  /**
   * Set only by the path that creates the Session with this request, with the
   * main root that path already authorized. An existing Session's root always
   * comes from its own authority.
   */
  created?: { mainRoot: string };
  /** A trusted Host caller's own mode for this turn. Never from a client. */
  hostMode?: RunPermissionMode;
  /**
   * The turn continues a Session: `hostMode` is held to the Session's own. For
   * the automatic turn after a run, with that run's mode, and for Mimi's work.
   */
  continues?: true;
  /** Only the private phone dispatcher supplies its reserved first-input token. */
  draftToken?: string;
  /**
   * A turn on a runtime that is already configured: only identity, archive and
   * mount are judged, and no default is read, because nothing here is applied.
   */
  identityOnly?: true;
};
export type AdmittedRun = { admission: RunAdmission };

type SessionRecord = NonNullable<ReturnType<SessionV2Directory["sessionRecord"]>>;
type Authority = {
  mainRoot: string;
  stamp?: string;
  projectId?: string | null;
  rootId?: string | null;
  assertCurrent(): void;
};

export class RunAdmissionError extends Error {
  readonly code = -32009;
}

export type RunAdmissionDeps = {
  hostId(): Promise<string>;
  registeredProject(sessionId: string): Promise<string | null>;
  record(
    key: { hostId: string; sessionId: string },
    rootIds: readonly string[],
    mainRoot: string,
  ): Promise<SessionRecord | null | undefined>;
  /**
   * Identity and mount checks of an existing Session. Throws when refused.
   * `outside` is a Session the directory never holds (a quick chat, a child,
   * Mimi's own): it keeps no settings and follows the user's defaults.
   */
  authority(sessionId: string): Promise<Authority | "outside">;
  /** The main chat's own request, for a quick chat somebody has open. */
  quickChat?(sessionId: string): Promise<RunAdmissionRequest | undefined>;
  /** Whether a Session with this id already exists on disk. */
  exists(sessionId: string): boolean;
  trusted(mainRoot: string): boolean;
  /** The Host's own root for Sessions without a project. */
  noRepo(mainRoot: string): boolean;
  userHome(): string;
  readFile?: (path: string) => string;
};

/**
 * One settings file as a defaults layer. A missing file is an empty layer. A
 * file that cannot be read or parsed is unreadable, and is left untouched.
 */
export function settingsFileLayer(
  path: string,
  read: (path: string) => string | undefined = readSettingsJson,
): SettingDefaultsLayer {
  let raw: string | undefined;
  try {
    raw = read(path);
    if (raw === undefined) return {};
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : null;
  }
  let settings: unknown;
  try {
    settings = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
  const record = settings as Record<string, unknown>;
  const permissions = record.permissions;
  const permission =
    record.permissionMode ??
    (permissions && typeof permissions === "object"
      ? (permissions as Record<string, unknown>).defaultMode
      : undefined);
  return settingDefaultsLayer({
    // Goal mode was once stored as one of these. It asks, which is what the composer shows.
    permission: permission === "goal" || permission === "auto" ? "default" : permission,
    model: defaultSessionModelKeyFromSettings(record) ?? undefined,
  });
}

export function projectSettingsLayer(root: string, read?: (path: string) => string) {
  return settingsFileLayer(
    join(root, ".code-shell", "settings.json"),
    read ?? ((file) => readSettingsJson(file, true)),
  );
}

/**
 * The Host's decision of what a turn runs with. Every sender calls `admit`
 * when it prepares a turn and `assertCurrent` right before it dispatches, so
 * a setting, archive or mount change in between stops the stale target.
 */
export function sessionRunAdmissions(deps: RunAdmissionDeps) {
  function defaultLayers(identityOnly = false) {
    return {
      user: () =>
        identityOnly
          ? {}
          : settingsFileLayer(join(deps.userHome(), "settings.json"), deps.readFile),
      // An untrusted project's file supplies no defaults at all.
      project: (mainRoot: string) =>
        deps.trusted(mainRoot) && !identityOnly
          ? projectSettingsLayer(mainRoot, deps.readFile)
          : {},
    };
  }

  async function resolve(asked: RunAdmissionRequest, creating = false) {
    // A quick chat runs with its main chat's settings, also when no client sent the turn.
    const request = { ...asked, ...(await deps.quickChat?.(asked.sessionId)) };
    const { sessionId, version, requested, created, hostMode, continues } = request;
    const read = defaultLayers(request.identityOnly);
    const projectId = await deps.registeredProject(sessionId);
    // The Session a creating request made exists by the time it is dispatched.
    if (
      projectId === null &&
      created &&
      (creating || request.draftToken || !deps.exists(sessionId))
    ) {
      return {
        result: admitRunSettings({
          session: { state: "created" },
          version,
          requested,
          defaults: sessionSettingDefaults(
            {
              // Only whether there is a project layer matters for defaults.
              projectId: deps.noRepo(created.mainRoot) ? unassignedSessionProject : "project",
              mainRoot: created.mainRoot,
            },
            read,
          ),
          hostMode,
          continues,
        }),
        authority: undefined,
      };
    }
    let authority: Authority | "outside";
    try {
      authority = await deps.authority(sessionId);
    } catch {
      // A registered Session runs with its directory row, so its identity and
      // mount must hold. One without a row has no stored settings to protect:
      // its sender's own workspace checks stay the authority, as before.
      if (projectId !== null)
        throw new RunAdmissionError("会话不可用或已归档，请重新打开后再发送。");
      authority = "outside";
    }
    if (
      projectId !== null &&
      (authority === "outside" ||
        (authority.projectId !== undefined &&
          (authority.projectId ?? unassignedSessionProject) !== projectId))
    )
      throw new RunAdmissionError("会话已离开原项目，请重新打开后再发送。");
    if (authority === "outside")
      return {
        result: admitRunSettings({
          session: { state: "unregistered" },
          version,
          requested,
          defaults: { user: read.user() },
          hostMode,
          continues,
        }),
        authority: undefined,
      };
    const { mainRoot } = authority;
    const defaults = sessionSettingDefaults(
      { projectId: authority.projectId ?? unassignedSessionProject, mainRoot },
      read,
    );
    if (projectId === null)
      return {
        result: admitRunSettings({
          session: { state: "unregistered" },
          version,
          requested,
          defaults,
          hostMode,
          continues,
        }),
        authority,
      };
    const record = await deps.record(
      { hostId: await deps.hostId(), sessionId },
      [authority.rootId ?? unassignedSessionProject],
      mainRoot,
    );
    if (!record || record.projectId !== projectId || record.meta.archivedAt !== undefined)
      throw new RunAdmissionError("会话不可用或已归档，请重新打开后再发送。");
    return {
      permissionTarget: sessionId === asked.sessionId && record.source.origin !== "cli-room" &&
        "runtime" in record.source && record.source.runtime === "native"
        ? { projectId, rootId: authority.rootId ?? unassignedSessionProject, mainRoot, revision: record.revision }
        : undefined,
      registration: JSON.stringify([
        projectId,
        authority.rootId,
        mainRoot,
        authority.stamp,
        record.createdAt,
        // Not the project's version: other Sessions move that one.
        record.revision,
      ]),
      storedPermission:
        record.settings.permission ??
        (record.writtenSettings?.includes("permission") ? "default" : undefined),
      result: admitRunSettings({
        session: {
          state: "registered",
          settings: record.settings,
          writtenSettings: record.writtenSettings,
          directoryVersion: record.directoryVersion,
        },
        version,
        requested,
        defaults,
        hostMode,
        continues,
      }),
      authority,
    };
  }

  async function admitted(request: RunAdmissionRequest, creating = false) {
    const { result, authority, registration, storedPermission, permissionTarget } =
      await resolve(request, creating);
    if (result.kind === "invalid")
      throw new RunAdmissionError(`会话设置无效（${result.field}），请重新选择后再发送。`);
    if (result.kind === "unresolved")
      throw new RunAdmissionError(
        `默认设置暂时读不到（${result.fields.join("、")}），未按其他默认值执行，请检查设置文件。`,
      );
    // Identity, archive and mount are judged again after the directory read.
    authority?.assertCurrent();
    const admission = registration
      ? {
          ...result.admission,
          registration,
          storedPermission:
            request.identityOnly && storedPermission
              ? result.admission.permissionMode
              : storedPermission,
        }
      : result.admission;
    return { admission, permissionTarget };
  }

  return {
    /** For the Host's disclosed list only. A later launch is admitted afresh. */
    async permissions(
      ids: string[],
      directory: { request(command: DirectoryCommand): Promise<DirectoryAnswer | null | undefined> },
    ): Promise<ReadonlyMap<string, RunPermissionMode>> {
      const modes = new Map<string, RunPermissionMode>();
      if (!ids.length) return modes;
      const answer = await directory.request({ kind: "rows", projects: [], ids });
      if (answer?.kind !== "rows") return modes;
      const layers = defaultLayers();
      const defaults = new Map<string, ReturnType<typeof sessionSettingDefaults>>();
      for (const { candidate, settings, meta } of answer.rows) {
        if (meta?.archivedAt !== undefined || !ids.includes(candidate.sessionId)) continue;
        const key = JSON.stringify([candidate.projectId, candidate.mainRoot]);
        const current = defaults.get(key) ?? sessionSettingDefaults(candidate, layers);
        defaults.set(key, current);
        const result = admitRunSettings({
          session: { state: "registered", settings, directoryVersion: answer.sequence },
          version: 3,
          requested: {},
          defaults: current,
        });
        if (result.kind === "admitted") modes.set(candidate.sessionId, result.admission.permissionMode);
      }
      return modes;
    },
    async admit(request: RunAdmissionRequest): Promise<AdmittedRun> {
      const { admission } = await admitted(request);
      return { admission };
    },
    async permissionTarget(sessionId: string, prepared: RunAdmission) {
      const { admission, permissionTarget } = await admitted({ sessionId, version: 3, requested: {} });
      if (!permissionTarget || !prepared.registration ||
          prepared.registration !== admission.registration ||
          prepared.settingsRevision !== admission.settingsRevision ||
          prepared.permissionMode !== admission.permissionMode)
        throw new RunAdmissionError("会话设置已改变，请重新确认。");
      return permissionTarget;
    },
    /** Dispatch-time check: the same request must still resolve to the same turn. */
    async assertCurrent(request: RunAdmissionRequest, prepared: RunAdmission): Promise<void> {
      let now: RunAdmission;
      try {
        ({ admission: now } = await admitted(request, prepared.creating === true));
      } catch (error) {
        if (error instanceof RunAdmissionError) throw error;
        throw new RunAdmissionError("会话不可用或已归档，请重新打开后再发送。");
      }
      if (
        now.settingsRevision !== prepared.settingsRevision ||
        (!prepared.creating && prepared.registration !== now.registration)
      )
        throw new RunAdmissionError("会话设置已改变，请重新发送。");
    },
  };
}
export type SessionRunAdmissions = ReturnType<typeof sessionRunAdmissions>;

/** Admit one prepared workbench run and return the check to repeat at dispatch. */
export async function admitWorkbenchRun(
  service: SessionRunAdmissions | undefined,
  prepared: PreparedAgentRunMetadata,
  version: 3 = 3,
) {
  const { sessionId, tentative } = prepared;
  const params = prepared.parsed.params;
  if (!service || !sessionId || !params || typeof params !== "object") return undefined;
  const request: RunAdmissionRequest = {
    sessionId,
    version,
    requested: requestedRunSettings(params as Record<string, unknown>),
    // Only a run Main admitted as not yet confirmed can be creating its Session.
    ...(tentative && { created: { mainRoot: tentative.cwd } }),
  };
  const { admission } = await service.admit(request);
  return { admission, assertCurrent: () => service.assertCurrent(request, admission) };
}
