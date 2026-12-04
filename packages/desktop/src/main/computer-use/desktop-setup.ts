import { installPanelPointerPresentation } from "../browser-driver/panel-pointer.js";
import { installBrowserInputControl } from "../browser-driver/input-control.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  ApplicationGrants,
  isControlHostApplication,
  type ApplicationIdentity,
} from "./app-grants.js";
import { globalShortcut, powerMonitor, type App } from "electron";
import { showSystemNotification } from "../system-notification.js";
import { join } from "node:path";
import { SettingsManager } from "@cjhyy/code-shell-core/extension";
import { readUserFeatureFlags } from "../capability-modules-env.js";
import { resolveComputerUseBundle, type CuaDriverHostOptions } from "./cua-driver-host.js";
import {
  createComputerUsePermissionsController,
  resolveComputerUsePermissionsHelper,
  type ComputerUsePermissionsOptions,
} from "./permissions.js";
import {
  computerUseConsent,
  registerComputerUseSettingsIpc,
  type ComputerUseSettingsDependencies,
} from "./settings-ipc.js";
import {
  getCuaDriverHost,
  initCuaComputerUse,
  resetCuaComputerUse,
  setComputerUseControl,
} from "./service.js";
import { loadAppProfiles } from "./app-profiles.js";
import {
  createMimiCompanionHost,
  type MimiCompanionHost,
  type MimiCompanionPresenceHooks,
} from "./mimi-companion-host.js";
import {
  createComputerUseControl,
  createDesktopInputControl,
  type DesktopInputControl,
  stopShortcutBinding,
  type ComputerUseControl,
} from "./computer-use-control.js";
import { createStopShortcutLock, stopShortcutLockFile } from "./stop-shortcut-lock.js";
import {
  COMPUTER_USE_PREFERENCES_FILE,
  createComputerUsePreferences,
  type ComputerUsePreferencesStore,
} from "./computer-use-preferences.js";
import { codeShellHome } from "@cjhyy/code-shell-core";
import type { MimiCompanionRect } from "../../shared/mimi-companion.js";

let companion: MimiCompanionHost | undefined;
let control: ComputerUseControl | undefined;
let input: DesktopInputControl | undefined;
let movingUnavailableReason: string | undefined = "电脑操作尚未初始化";
let preferences: ComputerUsePreferencesStore | undefined;
let disposePanelPointer: (() => void) | undefined;
let unsubscribePreferences: (() => void) | undefined;

/** The moving Mimi surface, when this platform and its execution gate allow one. */
export function getMimiCompanion(): MimiCompanionHost | undefined {
  return companion;
}

/** Why the moving Mimi surface is missing, shown next to the disabled option. */
export function mimiMovingUnavailableReason(): string | undefined {
  return companion ? undefined : movingUnavailableReason;
}

/** Execution gate controls for Mimi surfaces other than the moving character. */
export function getComputerUseInputControl() {
  return inputControl(input);
}

/** Close the character first, then the execution gate and its socket. */
export async function closeComputerUse(): Promise<void> {
  const previousCompanion = companion;
  const previousControl = control;
  const previousInput = input;
  input = undefined;
  installBrowserInputControl(undefined);
  disposePanelPointer?.();
  disposePanelPointer = undefined;
  companion = undefined;
  control = undefined;
  movingUnavailableReason = "电脑操作已关闭";
  setComputerUseControl(undefined);
  await previousCompanion?.close();
  if (previousControl) await previousControl.close();
  else await previousInput?.close();
}

function inputControl(current: DesktopInputControl | undefined) {
  return current
    ? {
        status: () => current.inputStatus(),
        stop: () => current.stopInput("settings"),
        resume: () => current.resumeInput("settings"),
      }
    : undefined;
}

/** Compose the opt-in daemon and its desktop-only setup authority after app readiness. */
export async function initializeDesktopComputerUse(options: {
  pendingApproval(): Promise<boolean>;
  app: Pick<App, "isPackaged" | "getAppPath" | "getPath" | "relaunch" | "quit">;
  ipcMain: ComputerUseSettingsDependencies["ipcMain"];
  isMainWindow: ComputerUseSettingsDependencies["isMainWindow"];
  openExternal: ComputerUsePermissionsOptions["openExternal"];
  cwd(): string;
  platform: NodeJS.Platform;
  resourcesPath: string;
  env: NodeJS.ProcessEnv;
  log: NonNullable<CuaDriverHostOptions["log"]>;
  openCompanionChat(
    request?: { prompt: string; send?: boolean },
    near?: MimiCompanionRect,
  ): Promise<void>;
  /** The moving character's badge: open the work list beside her. */
  openCompanionActivity?(near?: MimiCompanionRect): Promise<void>;
  onCompanionMoved?(near: MimiCompanionRect): void;
  /** Mimi chat surfaces (main-window Mimi page, docked inline chat). */
  isCompanionChatSurface?: ComputerUseSettingsDependencies["isMainWindow"];
  isCompanionBubble?: ComputerUseSettingsDependencies["isMainWindow"];
  /** Hooks into the single Mimi presence owner (Desktop main). */
  companionPresence?: MimiCompanionPresenceHooks;
  /** Legacy computerUse:setCompanion/previewCompanion, routed through that owner. */
  companionSettings?: ComputerUseSettingsDependencies["companion"];
}): Promise<void> {
  const appProfilesDir = options.app.isPackaged
    ? join(options.resourcesPath, "packages", "desktop", "resources", "computer-use", "apps")
    : join(options.app.getAppPath(), "resources", "computer-use", "apps");
  input = createDesktopInputControl({
    log: options.log,
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
    shortcut: stopShortcutBinding({
      native: {
        register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
        unregister: (accelerator) => globalShortcut.unregister(accelerator),
      },
      env: options.env,
      isPackaged: options.app.isPackaged,
      // macOS accepts the same accelerator from every process; one instance claims it.
      lock: (namespace) => createStopShortcutLock({ file: stopShortcutLockFile(namespace) }),
    }),
    notifyStopped: () => {
      showSystemNotification({
        title: "已停止电脑操作",
        body: "AI 不会再发送键盘或鼠标输入。在 Mimi 菜单或设置里点“继续”才会恢复。",
      });
    },
  });
  installBrowserInputControl(input);
  disposePanelPointer = installPanelPointerPresentation(input.bus);
  if (options.platform === "darwin") {
    const helper = resolveComputerUseBundle({
      env: options.env,
      isPackaged: options.app.isPackaged,
      resourcesPath: options.resourcesPath,
      appPath: options.app.getAppPath(),
    })?.helperPath;
    const grants = new ApplicationGrants(
      async (target) => {
        if (!helper) throw new Error("Computer Use identity helper unavailable");
        const { stdout } = await promisify(execFile)(
          helper,
          ["app-identity", target.kind, target.value],
          {
            timeout: 3000,
            maxBuffer: 16384,
            encoding: "utf8",
          },
        );
        const identity: ApplicationIdentity = JSON.parse(stdout);
        if (
          typeof identity.bundle !== "string" ||
          !identity.bundle ||
          (target.kind === "bundle" && target.value !== identity.bundle) ||
          (target.kind === "pid" && identity.launch <= 0) ||
          typeof identity.requirement !== "string" ||
          !identity.requirement ||
          !identity.path?.startsWith("/") ||
          !Number.isFinite(identity.launch)
        )
          throw new Error("Unknown application identity");
        return identity;
      },
      async (app) => isControlHostApplication(app.bundle) && (await options.pendingApproval()),
    );
    control = await createComputerUseControl(
      {
        grants,
        appPath: options.app.getAppPath(),
        appProfilesDir,
        executablePath: process.execPath,
        log: options.log,
      },
      input,
    ).catch((error) => {
      // Without the gate there is no proxy, and the driver is not offered at all.
      options.log("computer_use_control_failed", { error: String(error) });
      return undefined;
    });
    setComputerUseControl(control);
  }
  movingUnavailableReason =
    options.platform !== "darwin"
      ? "移动模式目前仅支持 macOS"
      : "电脑操作执行闸门未能启动，移动模式不可用";
  if (control) {
    const executionControl = control;
    companion = await createMimiCompanionHost({
      appPath: options.app.getAppPath(),
      devUrl: options.env.VITE_DEV_URL,
      isMainWindow: options.isMainWindow,
      isChatSurface: options.isCompanionChatSurface,
      isBubbleSurface: options.isCompanionBubble,
      presence: options.companionPresence,
      log: options.log,
      openChat: options.openCompanionChat,
      openActivity: options.openCompanionActivity,
      onMoved: options.onCompanionMoved,
      bus: executionControl.bus,
      gate: executionControl.gate,
      appProfiles: loadAppProfiles(appProfilesDir, (file, error) =>
        options.log("computer_use_app_profile_skipped", { file, error }),
      ),
    }).catch((error) => {
      options.log("mimi_companion_setup_failed", { error: String(error) });
      movingUnavailableReason = "移动角色初始化失败，移动模式不可用";
      return undefined;
    });
  }
  preferences ??= createComputerUsePreferences(
    join(codeShellHome(), "desktop", COMPUTER_USE_PREFERENCES_FILE),
  );
  const applyPreferences = () => {
    const current = preferences!.get();
    input?.gate.setYieldToUser(current.yieldToUser);
    companion?.setPreferences({
      highlights: current.highlights,
      motion: current.motion,
      ...(current.motionProfile ? { motionProfile: current.motionProfile } : {}),
    });
  };
  applyPreferences();
  unsubscribePreferences?.();
  unsubscribePreferences = preferences.subscribe(applyPreferences);
  const decision = initCuaComputerUse({
    flags: readUserFeatureFlags(options.cwd()),
    platform: options.platform,
    isPackaged: options.app.isPackaged,
    resourcesPath: options.resourcesPath,
    appPath: options.app.getAppPath(),
    env: options.env,
    log: options.log,
    mcpProxy: control?.mcpProxy,
    requireProxy: options.platform === "darwin",
  });
  options.log("cua_driver_decision", decision.enabled ? { enabled: true } : decision);
  if (decision.enabled) {
    await decision.host.start().catch((error) => {
      options.log("cua_driver_start_failed", { error: String(error) });
    });
  }
  const permissions = createComputerUsePermissionsController({
    platform: options.platform,
    openExternal: options.openExternal,
    parentEnv: options.env,
    helperPath: resolveComputerUsePermissionsHelper({
      isPackaged: options.app.isPackaged,
      resourcesPath: options.resourcesPath,
      appPath: options.app.getAppPath(),
    }),
  });
  registerComputerUseSettingsIpc({
    ipcMain: options.ipcMain,
    isMainWindow: options.isMainWindow,
    readConsent: () => computerUseConsent(readUserFeatureFlags(options.cwd())),
    saveEnabled: (enabled) => {
      const cwd = options.cwd();
      new SettingsManager(cwd, "full").mutateSettingsForScope("user", cwd, (current) => {
        const flags = current.featureFlags;
        const next: Record<string, unknown> = {
          ...(flags && typeof flags === "object" && !Array.isArray(flags) ? flags : {}),
        };
        delete next.computer_use_cua;
        current.featureFlags = { ...next, computer_use_cua_global: enabled };
      });
    },
    isActive: () => getCuaDriverHost()?.status().state === "running",
    driverAvailable: () =>
      !!resolveComputerUseBundle({
        appPath: options.app.getAppPath(),
        isPackaged: options.app.isPackaged,
        resourcesPath: options.resourcesPath,
      }),
    packaged: options.app.isPackaged,
    permissions,
    companion: options.companionSettings,
    input: inputControl(input),
    preferences,
    stop: resetCuaComputerUse,
    restart: () => {
      options.app.relaunch();
      options.app.quit();
    },
  });
}
