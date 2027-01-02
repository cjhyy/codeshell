import { isExternalRuntimeModelKey } from "@cjhyy/code-shell-core/browser/session";
import { randomUUID } from "node:crypto";
import type { WorkerBridgeCore } from "../worker-bridge-core.js";
import { SettingsManager } from "@cjhyy/code-shell-core";
import {
  isPermissionMode,
  newSessionPermission,
  WORK_ORDER_ACTION,
} from "@cjhyy/code-shell-core/session-v2";
import { classifyHostRequest } from "@cjhyy/code-shell-host";
import {
  admitRunSettings,
  isHostQuickChatId,
  resolveSessionSettings,
  settingDefaultsLayer,
  type RunAdmission,
  type RunPermissionMode,
  type SessionSettingDefaults,
  type SessionV2Directory,
  type SettingDefaultsLayer,
  type TeamWorkOrders,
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
    // Deleting the last model connection leaves an empty default, which is none.
    model: defaults?.text || undefined,
  });
}

/** The higher file wins value by value. If either cannot be read, neither stands in for it. */
const over = (higher: SettingDefaultsLayer, lower: SettingDefaultsLayer) =>
  higher && lower && { ...lower, ...higher };

/**
 * The defaults this Hub's turns follow: its settings files, in the order its
 * worker reads them, then the permission of a Hub where none names one.
 */
export function hubSettingDefaults(workspaceCwd: string): SessionSettingDefaults {
  const manager = new SettingsManager(workspaceCwd, "full");
  const file = (scope: "managed" | "user" | "project" | "local") =>
    layer(() => manager.getRawForScope(scope, workspaceCwd, { strict: true }));
  return {
    user: over(over(file("user"), file("managed")), { permission: newSessionPermission }),
    project: over(file("local"), file("project")),
  };
}

/**
 * What the configuration adds to a plain `agent/run`, which has no stored
 * Session settings: the values the request does not name. A permission nobody
 * can read counts as asking.
 */
export function configuredRunParams(
  workspaceCwd: string,
  params: Raw = {},
  wants: { model: boolean; permission: boolean },
): Raw {
  const configured: Raw = {};
  if (wants.model && params.model === undefined) {
    // Reloading the shared model pool alone does not change an existing
    // session's selected model; this normal run parameter switches it at
    // the turn boundary and also refreshes edited connection credentials.
    const model = new SettingsManager(workspaceCwd, "full").get().defaults.text;
    if (model) configured.model = model;
  }
  if (wants.permission && params.permissionMode === undefined) {
    const { effective } = resolveSessionSettings({}, hubSettingDefaults(workspaceCwd));
    const permission = effective.permission ?? "default";
    configured.permissionMode = permission;
    configured.planMode = params.planMode === true || permission === "plan";
  }
  return configured;
}

/**
 * Decide what one Hub turn runs with. A browser sends no permission or model:
 * the Session's own directory row decides, then the workspace and user
 * defaults. Every run names its permission, so none follows what another one
 * in its Session ran with. A model is named only if one was chosen; the worker
 * follows its own configuration for the default model.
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
      (isExternalRuntimeModelKey(admission.model) ||
        admission.model?.startsWith("external-runtime/"))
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
        permissionMode: admission.permissionMode,
        planMode: admission.planMode,
        ...(admission.modelExplicit && { model: admission.model }),
        ...(admission.effort !== undefined && { effort: admission.effort }),
      },
    };
  };
}

export type HubHostRun = (
  sessionId: string,
  mode?: RunPermissionMode,
  continues?: true,
) => {
  admission: RunAdmission;
  assertCurrent(): void;
};

/**
 * Answer the worker when it asks what a turn that no client sent runs with, or
 * whether a team lead may dispatch.
 * False for any other message. A refused turn does not run, and its Session is
 * told why; the results it was to deliver stay for the next one.
 */
export function answerHubBackground(
  bridge: Pick<WorkerBridgeCore, "request">,
  message: unknown,
  hostRun: HubHostRun,
  teams?: Pick<TeamWorkOrders, "decide" | "wake">,
): boolean {
  const approval = classifyHostRequest(message, "")?.approval;
  const { toolName, args } = approval?.request ?? {};
  if (
    !approval ||
    toolName !== "__host_action__" ||
    (args?.action !== "session.backgroundRun" && (!teams || args?.action !== WORK_ORDER_ACTION)) ||
    // Its settings are its main chat's, which this request does not name.
    isHostQuickChatId(approval.sessionId)
  )
    return false;
  const { sessionId, requestId, connectionId, generation } = approval;
  const reply = (answer: object) =>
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
  if (args.action === WORK_ORDER_ACTION) {
    void teams!.decide(sessionId, args.args).then(reply);
    return true;
  }
  const { permissionMode: mode, received } = (args.args ?? {}) as Raw;
  try {
    if (mode !== undefined && !isPermissionMode(mode)) throw Error("Invalid permission");
    const prepared = hostRun(sessionId, mode, true);
    prepared.assertCurrent();
    const { permissionMode, model, effort } = prepared.admission;
    const answer = { ok: true, permissionMode, model, effort };
    // A lead also learns what its team's record says about the results it is about to read.
    if (received && teams)
      void teams.wake(sessionId, { received }).then((team) => reply({ ...answer, ...team }));
    else reply(answer);
  } catch (error) {
    reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
  return true;
}
