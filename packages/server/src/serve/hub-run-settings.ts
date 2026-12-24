import { randomUUID } from "node:crypto";
import type { HubApproval } from "../hub/approval-lease.js";
import type { WorkerBridgeCore } from "../worker-bridge-core.js";
import { SettingsManager } from "@cjhyy/code-shell-core";
import { isPermissionMode } from "@cjhyy/code-shell-core/session-v2";
import {
  admitRunSettings,
  settingDefaultsLayer,
  type RunAdmission,
  type RunPermissionMode,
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
  return (sessionId: string, version: 3, hostMode?: RunPermissionMode, continues?: true) => {
    const row = record(sessionId);
    if (row?.meta.archivedAt !== undefined) return { rejection: "会话已归档，请恢复后再发送。" };
    const result = admitRunSettings({
      session: row
        ? {
            state: "registered",
            settings: row.settings,
            writtenSettings: row.writtenSettings,
            directoryVersion: row.directoryVersion,
          }
        : { state: fresh(sessionId) ? "created" : "unregistered" },
      version,
      hostMode,
      continues,
      requested: {},
      defaults: defaults(),
    });
    if (result.kind !== "admitted")
      return { rejection: "会话默认设置读取失败，未按其他默认值执行，请检查服务器配置。" };
    const { admission } = result;
    if (
      admission.modelExplicit &&
      ["codex/", "claude-code/", "external-runtime/"].some((prefix) =>
        admission.model?.startsWith(prefix),
      )
    )
      return { rejection: "此模型需要外部运行时，Hub 无法执行。" };
    return {
      admission,
      revision: JSON.stringify([
        row?.projectId,
        row?.createdAt,
        row?.revision,
        admission.creating,
        admission.settingsRevision,
      ]),
      params: {
        ...((hostMode || row?.settings.permission !== undefined) && {
          permissionMode: admission.permissionMode,
          planMode: admission.planMode,
        }),
        ...(admission.modelExplicit && { model: admission.model }),
        ...(admission.effort !== undefined && { effort: admission.effort }),
      },
    };
  };
}

export type HubHostRun = (
  sessionId: string,
  mode: RunPermissionMode,
  continues?: true,
) => {
  admission: RunAdmission;
  assertCurrent(): void;
};

/** Only the worker's internal wakeup request goes here. A refusal leaves its claim intact. */
export function answerHubBackground(
  bridge: Pick<WorkerBridgeCore, "request">,
  approval: HubApproval,
  args: unknown,
  hostRun?: HubHostRun,
) {
  const mode = (args as { permissionMode?: unknown })?.permissionMode;
  let answer: unknown;
  try {
    if (!hostRun || !isPermissionMode(mode)) throw Error("Invalid wakeup");
    const prepared = hostRun(approval.sessionId, mode, true);
    prepared.assertCurrent();
    const { permissionMode, modelExplicit, model, effort } = prepared.admission;
    answer = { ok: true, permissionMode, ...(modelExplicit && { model, effort }) };
  } catch {
    answer = { ok: false };
  }
  const { sessionId, requestId, connectionId, generation } = approval;
  void bridge
    .request(
      "agent/approve",
      {
        sessionId,
        requestId,
        connectionId,
        generation,
        decision: { approved: true, answer: JSON.stringify(answer) },
      },
      {
        id: "background-" + randomUUID(),
        consume: true,
        settleOnExit: true,
        failFast: true,
        timeoutMs: 5000,
        meta: { origin: "host", producer: "hub-background" },
      },
    )
    .catch(() => {});
}
