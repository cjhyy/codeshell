import { SettingsManager } from "@cjhyy/code-shell-core";
import {
  admitRunSettings,
  settingDefaultsLayer,
  type SessionSettingDefaults,
  type SessionV2Directory,
} from "@cjhyy/code-shell-host/session-v2";

type Raw = Record<string, unknown>;

function layer(read: () => Raw) {
  let raw: Raw;
  try {
    raw = read();
  } catch {
    // An unreadable file is not an empty one; nothing lower takes its place.
    return null;
  }
  const permissions = raw.permissions as { defaultMode?: unknown } | undefined;
  const defaults = raw.defaults as { text?: unknown } | undefined;
  return settingDefaultsLayer({
    permission: raw.permissionMode ?? permissions?.defaultMode,
    model: defaults?.text,
  });
}

/** The user and workspace settings files this Hub's turns follow. */
export function hubSettingDefaults(workspaceCwd: string): SessionSettingDefaults {
  const manager = new SettingsManager(workspaceCwd, "full");
  return {
    user: layer(() => manager.getRawForScope("user", undefined, { strict: true })),
    project: layer(() => manager.getRawForScope("project", workspaceCwd, { strict: true })),
  };
}

/**
 * Decide what one Hub turn runs with. A browser sends no permission or model:
 * the Session's own directory row decides, then the workspace and user
 * defaults. Only an explicit choice is put on the run. Without one the worker
 * keeps following its own configuration, as it did before.
 */
export function hubRunSettings(
  record: (sessionId: string) => ReturnType<SessionV2Directory["sessionRecord"]>,
  fresh: (sessionId: string) => boolean,
  defaults: () => SessionSettingDefaults,
) {
  return (
    sessionId: string,
    version: 2 | 3,
  ): { params: Record<string, unknown> } | { rejection: string } => {
    const row = record(sessionId);
    if (row?.meta.archivedAt !== undefined) return { rejection: "会话已归档，请恢复后再发送。" };
    const result = admitRunSettings({
      session: row
        ? { state: "registered", settings: row.settings, directoryVersion: row.directoryVersion }
        : { state: fresh(sessionId) ? "created" : "unregistered" },
      version,
      requested: {},
      defaults: defaults(),
    });
    if (result.kind !== "admitted")
      return { rejection: "会话默认设置读取失败，未按其他默认值执行，请检查服务器配置。" };
    const { admission } = result;
    return {
      params: {
        ...(row?.settings.permission !== undefined && {
          permissionMode: admission.permissionMode,
          planMode: admission.planMode,
        }),
        ...(admission.modelExplicit && { model: admission.model }),
        ...(admission.effort !== undefined && { effort: admission.effort }),
      },
    };
  };
}
