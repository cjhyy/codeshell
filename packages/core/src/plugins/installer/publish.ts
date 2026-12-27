/** The last step of every install and update: a finished package becomes the installed version. */

import { existsSync, mkdirSync, renameSync, utimesSync } from "node:fs";
import { dirname } from "node:path";
import { pluginNativeInstallRecord } from "../native/approval.js";
import {
  installedPluginsPath,
  readRegisteredPluginPaths,
  replaceInstallEntries,
} from "../installedPlugins.js";
import { pluginHookInstallRecord } from "../pluginHookIntegrity.js";
import { pluginMcpInstallRecord } from "../pluginMcpIntegrity.js";
import {
  pluginContentInstallRecord,
  pluginTreeDigest,
  type InstallRecordOptions,
} from "../pluginTreeDigest.js";
import type { PluginInstallEntry } from "../types.js";
import { readPluginMcp } from "./loadPluginMcp.js";
import { PluginInstallError } from "./types.js";

export interface PluginPublication extends InstallRecordOptions {
  key: string;
  name: string;
  /** Where the version goes; the second one when the first is taken. */
  dirs: [string, string];
  /** Take the place of an installed version instead of refusing. */
  replace?: boolean;
  record: Pick<PluginInstallEntry, "version" | "installedAt" | "lastUpdated" | "gitCommitSha">;
  /** Runs when nothing slow is left to do, right before the change. */
  beforeCommit?: () => void;
}

/**
 * Move a staged package to a directory of its own and register it.
 *
 * The registry write is the only moment anything changes. Until then the
 * registry names the version this one replaces, whose directory stays as it
 * is, so stopping anywhere in between leaves that version installed.
 */
export function publishPlugin(
  stagingDir: string,
  { key, name, dirs, replace, record, beforeCommit, ...options }: PluginPublication,
): PluginInstallEntry {
  // Reads the whole package, so not while other installs wait for the registry.
  const tree = pluginTreeDigest(stagingDir);
  let published: string | undefined;
  beforeCommit?.();
  try {
    return replaceInstallEntries(key, (previous) => {
      const used = previous.map((entry) => entry.installPath);
      if (!replace && [dirs[0], ...used].some((dir) => existsSync(dir))) {
        throw alreadyInstalled(name);
      }
      const installPath = existsSync(dirs[0]) || used.includes(dirs[0]) ? dirs[1] : dirs[0];
      const content = pluginContentInstallRecord(tree, previous, options);
      const hasMcpServers = Object.keys(readPluginMcp(stagingDir, name)).length > 0;
      const entry: PluginInstallEntry = {
        scope: "user",
        installPath,
        ...record,
        ...content,
        ...pluginNativeInstallRecord(content.contentDigest, previous, options),
        ...pluginHookInstallRecord(stagingDir, previous, options),
        ...pluginMcpInstallRecord(stagingDir, hasMcpServers, previous, options),
      };
      for (const dir of used) markUnused(dir);
      mkdirSync(dirname(installPath), { recursive: true });
      renameSync(stagingDir, installPath);
      published = installPath;
      return entry;
    });
  } catch (error) {
    // Releasing the lock can fail too, and by then the directory is in use.
    if (published && !mayBeRegistered(key, published)) renameSync(published, stagingDir);
    throw error;
  }
}

/** Note when a version was replaced, for removeOldPluginVersions to go by. */
function markUnused(dir: string): void {
  const now = new Date();
  try {
    utimesSync(dir, now, now);
  } catch {
    // It is gone already.
  }
}

function mayBeRegistered(key: string, installPath: string): boolean {
  if (!existsSync(installedPluginsPath())) return false;
  const registered = readRegisteredPluginPaths();
  return !registered || (registered.get(key) ?? []).includes(installPath);
}

export function alreadyInstalled(name: string): PluginInstallError {
  return new PluginInstallError(
    `plugin '${name}' already installed; uninstall first or rename the source`,
  );
}
