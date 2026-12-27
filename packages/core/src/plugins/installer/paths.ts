import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pluginInstallKey, readInstalledPlugins } from "../installedPlugins.js";
import { PluginInstallError } from "./types.js";

function userHome(): string {
  return process.env.HOME ?? homedir();
}

/** In the plugins root: `<name>/<id>` for each version that replaced the one in `<name>`. */
export const PLUGIN_VERSIONS_DIR = ".versions";

/** A plugin name must be a single safe path segment — no separators, no traversal. */
export function assertSafePluginName(name: string): void {
  if (!name || name === "." || name === ".." || name === PLUGIN_VERSIONS_DIR) {
    throw new PluginInstallError(`invalid plugin name: ${JSON.stringify(name)}`);
  }
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
    throw new PluginInstallError(
      `plugin name must be a single path segment: ${JSON.stringify(name)}`,
    );
  }
}

export function pluginsRoot(): string {
  return join(userHome(), ".code-shell", "plugins");
}

export function pluginInstallDir(name: string): string {
  assertSafePluginName(name);
  return join(pluginsRoot(), name);
}

/** Where a version goes that is installed without a marketplace, if `<name>` is taken too. */
export function localPluginDirs(name: string): [string, string] {
  return [pluginInstallDir(name), join(pluginsRoot(), PLUGIN_VERSIONS_DIR, name, randomUUID())];
}

/** Where a plugin that was installed without a marketplace is now, or null. */
export function currentPluginDir(name: string): string | null {
  const entries = readInstalledPlugins().plugins[pluginInstallKey(name, "local")] ?? [];
  const dirs = [...entries.map((entry) => entry.installPath), pluginInstallDir(name)];
  return dirs.find((dir) => existsSync(dir)) ?? null;
}
