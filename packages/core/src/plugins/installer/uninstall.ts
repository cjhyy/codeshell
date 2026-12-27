import { withLocalPluginMutation } from "./mutation-lock.js";
import { existsSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { detachPluginDirectory, removeDetachedPluginDirectories } from "./removeDirectory.js";
import { currentPluginDir, PLUGIN_VERSIONS_DIR, pluginInstallDir, pluginsRoot } from "./paths.js";
import {
  pluginInstallKey,
  readInstalledPlugins,
  removeInstallEntries,
} from "../installedPlugins.js";
import { PluginInstallError } from "./types.js";
import { pruneDisabledSettingsForPlugin } from "./pruneDisabled.js";
import { removeNativeRuntimeFiles } from "../native/snapshot.js";

/** Unregister a locally-installed plugin and remove every version of it. */
function uninstallLocal(
  name: string,
  removeDirectory: (dir: string) => void,
  beforeCommit?: () => void,
): void {
  const home = pluginInstallDir(name);
  const key = pluginInstallKey(name, "local");
  const entries = readInstalledPlugins().plugins[key];
  // The plugins root has directories that are not plugins, such as the marketplaces.
  const ownsHome =
    entries?.some(({ installPath }) => installPath === home) ||
    existsSync(join(home, ".cs-meta.json"));
  if (!entries && !ownsHome) throw new PluginInstallError(`no plugin named '${name}'`);
  beforeCommit?.();
  removeInstallEntries(key);
  const versions = join(pluginsRoot(), PLUGIN_VERSIONS_DIR, name);
  for (const dir of ownsHome ? [home, versions] : [versions]) {
    if (existsSync(dir)) removeDirectory(dir);
  }
  removeNativeRuntimeFiles(name, key);
  // Clear orphaned disable flags (disabledSkills "name:skill" /
  // disabledPlugins "name") so a removed plugin leaves no dangling entries.
  pruneDisabledSettingsForPlugin(name);
}

/** Synchronous SDK compatibility entry. UI hosts should use the async entry. */
export function uninstallPluginByName(name: string): void {
  uninstallLocal(name, (dir) => rmSync(dir, { recursive: true, force: true }));
}

/** Detach the installed name before yielding so a reinstall cannot be deleted. */
export async function uninstallPluginByNameAsync(
  name: string,
  beforeCommit?: () => void,
): Promise<void> {
  const original = installedIdentity(name);
  const cleanup: string[] = [];
  try {
    await withLocalPluginMutation(name, async () => {
      if (installedIdentity(name) !== original)
        throw new PluginInstallError(`plugin '${name}' changed while waiting for removal`);
      uninstallLocal(name, (dir) => cleanup.push(detachPluginDirectory(dir)), beforeCommit);
    });
  } finally {
    await removeDetachedPluginDirectories(cleanup);
  }
}

function installedIdentity(name: string): string | undefined {
  const dir = currentPluginDir(name);
  const stats = dir && lstatSync(dir, { bigint: true });
  return stats ? `${dir}\0${stats.dev}\0${stats.ino}` : undefined;
}
