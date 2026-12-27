import { SETTINGS_CONFLICT } from "../../shared/settings-edits.js";
import { mimiModelPatchError, panelBindingPatchError } from "../../main/renderer-settings-edits.js";
import { randomUUID } from "node:crypto";
import type { StateStorage } from "@cjhyy/code-shell-core/internal/storage";
import { HostRevokedError, type HostRequestContext } from "../../main/desktop-host/authority.js";
import { businessArguments } from "../../main/desktop-host/business-read.js";
import { parseConfigurationTarget } from "../../main/desktop-host/scoped-configuration-reads.js";
import {
  InvalidParams,
  WorkerCommandError,
  type DesktopHostMethod,
} from "../../main/desktop-host/server.js";
import { hostSessionVisible, type ListSessions } from "../../shared/disk-session-query.js";
import type { SettingsChange } from "../../shared/settings-change.js";
import { commitSettingsPatch, type SettingsPatch } from "./settings.js";

function parsePatch(params: unknown): SettingsPatch {
  const args = businessArguments(params, ["scope", "patch", "target"]);
  if (!args.patch || typeof args.patch !== "object" || Array.isArray(args.patch))
    throw new InvalidParams("Expected a settings patch");
  const patch = args.patch as Record<string, unknown>;
  const editError = panelBindingPatchError(patch) ?? mimiModelPatchError(patch);
  if (editError) throw new InvalidParams(editError);
  if (args.scope === "user" && !Object.hasOwn(args, "target")) return { scope: "user", patch };
  if (args.scope === "project")
    return { scope: "project", target: parseConfigurationTarget(args.target), patch };
  throw new InvalidParams("Invalid settings scope or target");
}

function sessionOf(input: SettingsPatch) {
  return input.scope === "project" && "sessionId" in input.target
    ? input.target.sessionId
    : undefined;
}

export function workbenchSettings(
  storage: Promise<StateStorage>,
  list: ListSessions,
  reserve: (context: HostRequestContext) => { permit: Int32Array; release(): void },
  notify: (requestId: string, effects: SettingsChange) => void,
) {
  const pending = new Map<string, (ok: boolean) => void>();
  let closed = false;
  const method: DesktopHostMethod = {
    historyRead: "operation",
    optionalSessionId: (params) => sessionOf(parsePatch(params)),
    async run(context, params) {
      if (closed) throw new HostRevokedError();
      const input = parsePatch(params);
      const id = sessionOf(input);
      if (context.historical && id && !(await hostSessionVisible(list, id)))
        throw new HostRevokedError();
      context.assertCurrent();
      const lease = reserve(context);
      try {
        const effects = await commitSettingsPatch(
          storage,
          input,
          lease.permit,
          context.assertCurrent,
        ).catch((error: unknown) => {
          if (error instanceof Error && error.message.includes(SETTINGS_CONFLICT))
            throw new WorkerCommandError({code:-32009,message:SETTINGS_CONFLICT});
          throw error;
        });
        // Even if the document left after storage claimed the permit, notify
        // native consumers about the committed change. Only Main can acknowledge it.
        const requestId = "workbench-settings:" + randomUUID();
        await new Promise<void>((resolve, reject) => {
          const finish = (ok: boolean) => {
            clearTimeout(timer);
            pending.delete(requestId);
            if (ok) resolve();
            else
              reject(
                new WorkerCommandError({
                  code: -32603,
                  message:
                    "Settings saved, but native refresh was not confirmed. Read settings again.",
                }),
              );
          };
          const timer = setTimeout(() => finish(false), 30_000).unref();
          pending.set(requestId, finish);
          try {
            notify(requestId, effects);
          } catch {
            finish(false);
          }
          if (closed) finish(false);
        });
        return null;
      } finally {
        lease.release();
      }
    },
  };
  return {
    method,
    receive(frame: unknown): boolean {
      if (
        !frame ||
        typeof frame !== "object" ||
        !("type" in frame) ||
        frame.type !== "settings-refreshed"
      )
        return false;
      if ("requestId" in frame && typeof frame.requestId === "string") {
        pending.get(frame.requestId)?.("ok" in frame && frame.ok === true);
      }
      return true;
    },
    close() {
      closed = true;
      for (const finish of pending.values()) finish(false);
    },
  };
}
