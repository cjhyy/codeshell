import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import {
  MIMI_COMPANION_MAX_SIZE,
  MIMI_COMPANION_MIN_SIZE,
  type MimiCompanionSettings,
} from "../../shared/mimi-companion.js";
import type {
  ComputerUseInputStatus,
  ComputerUsePermissionKind,
  ComputerUsePermissionStatus,
  ComputerUsePreferences,
  ComputerUseSettingsStatus,
} from "../../shared/computer-use.js";
import { isProtectedAppId } from "../../shared/protected-apps.js";
import { parsePreferencesPatch } from "./computer-use-preferences.js";

export function computerUseConsent(flags: Readonly<Record<string, unknown>>) {
  return {
    enabled: flags.computer_use_cua_global === true,
    needsUpgradeConsent:
      flags.computer_use_cua === true && !Object.hasOwn(flags, "computer_use_cua_global"),
  };
}

export interface ComputerUseSettingsDependencies {
  ipcMain: Pick<IpcMain, "handle">;
  isMainWindow(sender: WebContents): boolean;
  readConsent(): ReturnType<typeof computerUseConsent>;
  saveEnabled(enabled: boolean): void;
  isActive(): boolean;
  driverAvailable(): boolean;
  packaged: boolean;
  permissions: {
    status(): Promise<ComputerUsePermissionStatus>;
    request(kind: ComputerUsePermissionKind): Promise<ComputerUsePermissionStatus>;
    openSettings(kind: ComputerUsePermissionKind): Promise<void>;
  };
  /** Ends computer use for this run of the app; input stops at once. */
  stop(): Promise<void>;
  restart(): void;
  log?(event: string, data?: Record<string, unknown>): void;
  /**
   * Legacy companion settings. In Desktop this is an adapter onto the single
   * Mimi presence owner, so it can never show a second Mimi.
   */
  companion?: {
    status(): MimiCompanionSettings;
    update(value: { enabled?: boolean; size?: number }): Promise<void>;
    preview(): Promise<void>;
  };
  /** Highlights, animation intensity, pause-for-the-user (design §9). */
  preferences?: {
    get(): ComputerUsePreferences;
    update(patch: Partial<ComputerUsePreferences>): ComputerUsePreferences;
  };
  /** Execution gate. Stop/resume never depend on the character window. */
  input?: {
    status(): ComputerUseInputStatus;
    stop(): void;
    resume(): void;
  };
}

/** Desktop-only setup authority. Never exposed to agent tools or Panel guests. */
export function registerComputerUseSettingsIpc(deps: ComputerUseSettingsDependencies): void {
  let changed = false;
  /** The user's last choice was to turn it off. */
  let off = false;
  let mutationPending = false;
  const owner = (event: IpcMainInvokeEvent) => {
    if (
      event.sender.isDestroyed() ||
      event.senderFrame !== event.sender.mainFrame ||
      !deps.isMainWindow(event.sender)
    ) {
      throw new Error("电脑操作授权只能由桌面主窗口管理。");
    }
  };
  const kind = (value: unknown): ComputerUsePermissionKind => {
    if (value !== "accessibility" && value !== "screenRecording") {
      throw new Error("未知的电脑操作权限。");
    }
    return value;
  };
  const status = async (
    current?: ComputerUsePermissionStatus,
  ): Promise<ComputerUseSettingsStatus> => {
    const permissions = current ?? (await deps.permissions.status());
    const consent = deps.readConsent();
    return {
      ...consent,
      ...(off && consent.enabled ? { offNotSaved: true } : {}),
      active: deps.isActive(),
      driverAvailable: deps.driverAvailable(),
      packaged: deps.packaged,
      restartRequired: changed || permissions.restartRequired,
      permissions,
      ...(deps.companion ? { companion: deps.companion.status() } : {}),
      ...(deps.input ? { input: deps.input.status() } : {}),
      ...(deps.preferences ? { preferences: deps.preferences.get() } : {}),
    };
  };
  const mutate = async <T>(work: () => Promise<T>): Promise<T> => {
    if (mutationPending) throw new Error("正在处理电脑操作设置，请稍候。");
    mutationPending = true;
    try {
      return await work();
    } finally {
      mutationPending = false;
    }
  };

  /** Outside `mutate`, like a stop: it waits for no other operation. What runs
   * ends before this is saved, and stays ended when it cannot be saved. */
  const turnOff = async () => {
    off = true;
    const stopped = deps.stop();
    const consent = deps.readConsent();
    if (consent.enabled) changed = true;
    try {
      if (consent.enabled || consent.needsUpgradeConsent) deps.saveEnabled(false);
    } catch (error) {
      if (!consent.enabled) throw error;
      // The returned status tells the user.
      deps.log?.("computer_use_off_not_saved", { error: String(error) });
    }
    await stopped;
    return status();
  };

  deps.ipcMain.handle("computerUse:status", (event) => {
    owner(event);
    return status();
  });
  deps.ipcMain.handle("computerUse:setEnabled", (event, enabled: unknown) => {
    owner(event);
    if (typeof enabled !== "boolean") throw new Error("电脑操作开关必须为布尔值。");
    if (!enabled) return turnOff();
    return mutate(async () => {
      off = false;
      const permissions = await deps.permissions.status();
      if (!permissions.supported) throw new Error("电脑操作目前仅支持 macOS。");
      if (!deps.driverAvailable()) throw new Error("未找到电脑操作驱动。");
      // Re-check the owner after the asynchronous read, before persisting.
      owner(event);
      // Unless the user turned it off during that read.
      if (!off && !deps.readConsent().enabled) {
        deps.saveEnabled(true);
        changed = true;
      }
      return status(permissions);
    });
  });
  deps.ipcMain.handle("computerUse:requestPermission", (event, value: unknown) => {
    owner(event);
    const permission = kind(value);
    return mutate(async () => {
      if (!deps.readConsent().enabled) throw new Error("请先启用电脑操作。");
      return status(await deps.permissions.request(permission));
    });
  });
  deps.ipcMain.handle("computerUse:openSettings", (event, value: unknown) => {
    owner(event);
    return deps.permissions.openSettings(kind(value));
  });
  deps.ipcMain.handle("computerUse:restart", (event) => {
    owner(event);
    if (mutationPending) throw new Error("请等待当前授权请求完成后再重启。");
    deps.restart();
  });
  deps.ipcMain.handle("computerUse:setCompanion", (event, raw: unknown) => {
    owner(event);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("无效的角色设置。");
    const input = raw as Record<string, unknown>;
    // The same channel carries the work-state preferences (no new IPC route).
    const preferencePatch =
      Object.keys(input).length > 0 &&
      Object.keys(input).every((key) =>
        ["highlights", "motion", "yieldToUser", "motionProfile"].includes(key),
      )
        ? parsePreferencesPatch(input)
        : undefined;
    if (preferencePatch) {
      if (!deps.preferences) throw new Error("当前平台不支持这些设置。");
      deps.preferences.update(preferencePatch);
      return status();
    }
    if (
      Object.keys(input).some((key) => key !== "enabled" && key !== "size") ||
      (input.enabled !== undefined && typeof input.enabled !== "boolean") ||
      (input.size !== undefined &&
        (typeof input.size !== "number" ||
          !Number.isFinite(input.size) ||
          input.size < MIMI_COMPANION_MIN_SIZE ||
          input.size > MIMI_COMPANION_MAX_SIZE))
    ) {
      throw new Error("无效的角色设置。");
    }
    return mutate(async () => {
      if (!deps.companion) throw new Error("当前平台不支持桌面角色。");
      await deps.companion.update(input as { enabled?: boolean; size?: number });
      return status();
    });
  });
  // The one place a protected application is opened for good. Its value never
  // travels with the other preferences, so no other caller can change it.
  deps.ipcMain.handle("computerUse:setProtectedApp", (event, raw: unknown) => {
    owner(event);
    const { app, allowed } = (raw ?? {}) as { app?: unknown; allowed?: unknown };
    if (!isProtectedAppId(app) || typeof allowed !== "boolean")
      throw new Error("无效的受保护应用设置。");
    if (!deps.preferences) throw new Error("当前平台不支持这些设置。");
    const others = deps.preferences.get().allowedProtectedApps.filter((id) => id !== app);
    deps.preferences.update({ allowedProtectedApps: allowed ? [...others, app] : others });
    return status();
  });
  // Stop is deliberately outside `mutate`: it must work while anything else is pending.
  deps.ipcMain.handle("computerUse:input", async (event, action: unknown) => {
    owner(event);
    if (action !== "stop" && action !== "resume" && action !== "forceStop")
      throw new Error("未知的电脑操作控制。");
    if (action === "forceStop") {
      // Last resort: also ends the shared driver, which affects every task.
      deps.input?.stop();
      await deps.stop();
      changed = true;
      return status();
    }
    if (!deps.input) throw new Error("当前没有可控制的电脑操作。");
    if (action === "stop") deps.input.stop();
    else deps.input.resume();
    return status();
  });
  deps.ipcMain.handle("computerUse:previewCompanion", (event) => {
    owner(event);
    return mutate(async () => {
      if (!deps.companion) throw new Error("当前平台不支持桌面角色。");
      await deps.companion.preview();
      return status();
    });
  });
}
