import {
  isPanelAppBound,
  resolvePanelAppBindingPolicy,
  SettingsManager,
} from "@cjhyy/code-shell-core";
import { PanelAuthorityUnreadableError } from "./bridge-contract.js";

type Settings = Record<string, unknown>;

/** A settings file that is there but cannot be read neither binds a panel nor turns it off. */
export function readPanelBindingSettings(scope: "user" | "project", workspace: string): Settings {
  try {
    return new SettingsManager(workspace, "full").getRawForScope(scope, workspace, {
      strict: true,
    });
  } catch {
    throw new PanelAuthorityUnreadableError(
      scope === "project"
        ? "这个项目的设置文件读不出来，无法确认面板是否已绑定。请先修好 .code-shell/settings.json，再重试。"
        : "用户设置文件读不出来，无法确认面板是否已停用。请先修好它，再重试。",
    );
  }
}

/** Whether one of the two files keeps the panel out by itself, even if the other cannot be read. */
export function panelTurnedOff(workspace: string, appId: string): boolean {
  const read = (scope: "user" | "project", otherwise: Settings): Settings => {
    try {
      return readPanelBindingSettings(scope, workspace);
    } catch {
      return otherwise;
    }
  };
  const user = read("user", {});
  const project = read("project", { panelAppBindings: [appId] });
  return !isPanelAppBound(appId, resolvePanelAppBindingPolicy(user, project, true));
}

/** The storage failed. A package that is missing or not valid is an answer; this is none. */
export function panelReadFailed(error: unknown): boolean {
  const { errno, code } = (error ?? {}) as NodeJS.ErrnoException;
  if (code === "PANEL_REGISTRY_UNREADABLE") return true;
  return typeof errno === "number" && code !== "ENOENT" && code !== "ENOTDIR";
}
