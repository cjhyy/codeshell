/** What hosts do with the plugin directories when they start, before they load any plugin. */

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../../logging/logger.js";
import {
  pluginInstallKey,
  readInstalledPlugins,
  readRegisteredPluginPaths,
} from "../installedPlugins.js";
import { pluginTreeDigest } from "../pluginTreeDigest.js";
import { localPluginDirs, pluginInstallDir, pluginsRoot } from "./paths.js";
import { publishPlugin } from "./publish.js";
import { detachPluginDirectory } from "./removeDirectory.js";
import { CSMeta } from "./types.js";

/**
 * Earlier releases gave a new version the directory of the one it replaced, and
 * renamed that one for the time being. An update that was cut short there left
 * the plugin without files, or with files it was not registered with. Put the
 * old files back or, when the new ones are in place, register those.
 */
export function recoverInterruptedUpdates(): void {
  const root = pluginsRoot();
  for (const backup of setAside(root, /^(.+)\.bak-(\d+)-[0-9a-f-]{36}$/)) {
    attempt(backup, () => recoverLocalInstall(backup));
  }
  const cache = join(root, "cache");
  for (const marketplace of directoriesIn(cache)) {
    for (const plugin of directoriesIn(join(cache, marketplace))) {
      const versions = join(cache, marketplace, plugin);
      for (const backup of setAside(versions, /^(.+)\.previous-(\d+)-(\d+)$/)) {
        attempt(backup, () =>
          recoverCachedInstall(pluginInstallKey(plugin, marketplace), plugin, backup),
        );
      }
    }
  }
}

function recoverLocalInstall({ dir, original }: SetAside): void {
  const home = pluginInstallDir(original);
  const key = pluginInstallKey(original, "local");
  const registered = readRegisteredPluginPaths();
  // This does not say that the plugin is not installed. Another start can tell.
  if (!registered) return;
  const paths = registered.get(key) ?? [];
  if (paths.some((path) => existsSync(path))) {
    // Only deleting it was missing. Kept, it would undo a removal of the plugin.
    detachPluginDirectory(dir);
    return;
  }
  if (paths.length > 0) {
    if (paths.includes(home)) renameSync(dir, home);
    return;
  }
  // The registration was dropped first, and the approvals with it.
  const meta = CSMeta.parse(JSON.parse(readFileSync(join(dir, ".cs-meta.json"), "utf-8")));
  if (meta.name !== original) return;
  publishPlugin(dir, {
    key,
    name: original,
    dirs: localPluginDirs(original),
    replace: true,
    record: {
      version: meta.version ?? "local",
      installedAt: meta.installedAt,
      lastUpdated: meta.installedAt,
    },
  });
}

function recoverCachedInstall(key: string, name: string, { dir, original, at }: SetAside): void {
  const home = join(dirname(dir), original);
  const entries = readInstalledPlugins().plugins[key] ?? [];
  const entry = entries.find(({ installPath }) => installPath === home);
  if (!entry) return;
  if (!existsSync(home)) {
    renameSync(dir, home);
    return;
  }
  const { version, installedAt, lastUpdated, gitCommitSha, contentDigest } = entry;
  if (Date.parse(lastUpdated) > at) return;
  const tree = pluginTreeDigest(home);
  if (tree.ok && tree.digest === contentDigest) return;
  // The new files are there, but registered and approved are the old ones.
  publishPlugin(home, {
    key,
    name,
    dirs: [home, `${home}-${randomUUID()}`],
    replace: true,
    record: { version, installedAt, lastUpdated: new Date().toISOString(), gitCommitSha },
  });
}

/** A directory that an update renamed, and has not put back or deleted. */
interface SetAside {
  dir: string;
  /** What it was called before. */
  original: string;
  at: number;
}

function setAside(parent: string, pattern: RegExp): SetAside[] {
  return directoriesIn(parent)
    .flatMap((name) => {
      const [, original, pid, at] = pattern.exec(name) ?? [];
      if (!original || isRunning(Number(pid))) return [];
      const dir = join(parent, name);
      // Another host that is starting may have put it back by now.
      const stats = lstatSync(dir, { throwIfNoEntry: false });
      return stats ? [{ dir, original, at: at ? Number(at) : stats.ctimeMs }] : [];
    })
    .sort((a, b) => b.at - a.at);
}

/** Whether another process has this id. When in doubt it has, and may still be updating. */
function isRunning(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function directoriesIn(parent: string): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** One plugin that cannot be put right must not keep the host from starting. */
function attempt({ dir }: SetAside, recover: () => void): void {
  try {
    recover();
  } catch (error) {
    logger.warn("plugins.recover_failed", { dir, error: String(error) });
  }
}
