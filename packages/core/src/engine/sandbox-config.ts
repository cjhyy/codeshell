/**
 * resolveSandboxConfig — pick the sandbox config for a run, reading the
 * 设置页's settings.sandbox so a project-scoped sandbox setting actually takes
 * effect. Priority: explicit config.sandbox → settings.sandbox.mode → per-run
 * default (headless=auto, REPL/desktop=off).
 *
 * Background: the engine previously only honored config.sandbox, which the
 * desktop host never passes — so a user enabling sandbox in 设置页 had no
 * effect. This bridges settings → run config.
 * See memory project_10_review_bug_list #9.
 */
import {
  defaultSandboxConfig,
  enforceSandboxProfile,
  type SandboxConfig,
  type SandboxMode,
} from "../tool-system/sandbox/index.js";

/** The shape of settings.sandbox (all fields optional). */
export interface SettingsSandbox {
  mode?: SandboxMode;
  network?: "allow" | "deny";
  writableRoots?: string[];
  deniedReads?: string[];
  profile?: SandboxConfig["profile"];
}

/**
 * Three-layer resolve. Priority:
 *   1. config.sandbox — explicit host-passed.
 *   2. project settings.sandbox (has mode) — overrides global.
 *   3. global settings.sandbox (has mode) — what a project "follows".
 *   4. per-run default: headless → auto, desktop/REPL → off.
 *
 * A layer without `mode` is "unset / 跟随上一层" — pass unmerged per-scope
 * values so a project that wrote nothing genuinely follows global (a merged
 * value would make every project look like it set global's mode).
 */
export function resolveSandboxConfig(
  configSandbox: SandboxConfig | undefined,
  projectSandbox: SettingsSandbox | undefined,
  globalSandbox: SettingsSandbox | undefined,
  headless: boolean,
  turn?: { mode?: SandboxMode; managedOfflineShell?: boolean },
) {
  const layer = projectSandbox?.mode ? projectSandbox : globalSandbox?.mode ? globalSandbox : undefined;
  const defaults = defaultSandboxConfig(layer?.mode ?? (headless ? "auto" : "off"));
  const selected =
    configSandbox ??
    (layer?.mode
      ? {
          mode: layer.mode,
          network: layer.network ?? defaults.network,
          writableRoots: layer.writableRoots ?? defaults.writableRoots,
          deniedReads: layer.deniedReads ?? defaults.deniedReads,
        }
      : defaults);
  const requestedMode = turn?.mode ?? selected.mode;
  const profile = turn?.managedOfflineShell
    ? "offline-shell"
    : configSandbox?.profile ?? globalSandbox?.profile ?? projectSandbox?.profile;
  const requested = requestedMode === selected.mode ? selected : { ...selected, mode: requestedMode };
  const config: SandboxConfig =
    layer && layer.mode !== "off" ? { ...requested, requestedByUser: true } : requested;
  return {
    config: profile ? enforceSandboxProfile({ ...config, profile }) : config,
    requestedMode,
    requestedNetwork: requested.network,
    managedOfflineShell: turn?.managedOfflineShell === true,
  };
}
