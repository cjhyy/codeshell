import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { assertSafePluginName, currentPluginDir, localPluginDirs, pluginsRoot } from "./paths.js";
import { type CSMeta, PluginInstallError } from "./types.js";
import { pluginInstallKey } from "../installedPlugins.js";
import { projectPluginSource } from "./projectPluginSource.js";
import { alreadyInstalled, publishPlugin } from "./publish.js";
import { writeStagedFile } from "./stagedTree.js";

export interface InstallPluginFromPathOptions {
  beforeCommit?: () => void;
  /** Trusted source identity to persist instead of the temporary projection input path. */
  source?: string;
  /** Trusted distribution version to persist instead of the plugin manifest version. */
  version?: string;
  /** Commit of a git source, to compare with the remote later. */
  commit?: string;
  /** Update an installed plugin of this name instead of refusing. */
  replace?: boolean;
  /** Carry its approvals over: only for files from the user's own directory. */
  keepApprovals?: boolean;
}

/**
 * Install a local plugin directory into ~/.code-shell/plugins: `<name>/`, or
 * a directory of its own when it replaces an installed version. Builds into a
 * temp sibling dir first, so a conversion failure leaves nothing behind.
 * `installedAt` is passed in (caller stamps the timestamp) to keep this
 * function pure of the unavailable Date.now().
 */
export async function installPluginFromPath(
  sourceDir: string,
  name: string,
  installedAt: string,
  options: InstallPluginFromPathOptions = {},
): Promise<string> {
  assertSafePluginName(name);
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new PluginInstallError(`source is not a directory: ${sourceDir}`);
  }
  if (!options.replace && currentPluginDir(name)) throw alreadyInstalled(name);
  await mkdir(pluginsRoot(), { recursive: true });
  const tmpDir = join(pluginsRoot(), `.tmp-${name}-${process.pid}-${randomUUID()}`);
  await mkdir(tmpDir);

  try {
    const projected = await projectPluginSource(sourceDir, tmpDir, name);
    const meta: CSMeta = {
      name,
      format: projected.format,
      version: options.version ?? projected.version,
      source: options.source ?? sourceDir,
      installedAt,
      commit: options.commit,
    };
    await writeStagedFile(tmpDir, ".cs-meta.json", JSON.stringify(meta, null, 2));
    // Registered so existing loaders (scanInstalledPlugins / loadPluginHooks)
    // discover this local install. Marketplace tag "local" distinguishes it
    // from cache/marketplace installs.
    const entry = publishPlugin(tmpDir, {
      key: pluginInstallKey(name, "local"),
      name,
      dirs: localPluginDirs(name),
      replace: options.replace,
      record: {
        version: meta.version ?? "local",
        installedAt,
        lastUpdated: installedAt,
      },
      keepApprovals: options.keepApprovals,
      beforeCommit: options.beforeCommit,
    });
    return entry.installPath;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}
