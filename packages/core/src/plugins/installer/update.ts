import { withLocalPluginMutation } from "./mutation-lock.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { detectPluginFormat } from "./detectFormat.js";
import { pluginInstallDir } from "./paths.js";
import { installPluginFromPath } from "./install.js";
import { installPluginFromSource } from "./installFromSource.js";
import { parseSource } from "./parseSource.js";
import {
  pluginInstallKey,
  mutateInstalledPlugins,
  removeInstallEntries,
} from "../installedPlugins.js";
import {
  pluginHookDiagnostics,
  pluginHookInstallRecord,
  type PluginHookDiagnostics,
} from "../pluginHookIntegrity.js";
import { pluginMcpInstallRecord } from "../pluginMcpIntegrity.js";
import { pluginContentInstallRecord, type InstallRecordOptions } from "../pluginTreeDigest.js";
import { pluginNativeInstallRecord } from "../native/approval.js";
import { readPluginMcp } from "./loadPluginMcp.js";
import { CodexPluginManifest, CSMeta, PluginInstallError } from "./types.js";

export interface UpdateResult extends PluginHookDiagnostics {
  updated: boolean;
  reason: string;
}

export interface UpdatePluginOptions {
  beforeCommit?: () => void;
  allowUnsafeTransport?: boolean;
}

/**
 * Reinstall a plugin atomically: a failed update leaves the OLD plugin intact.
 *
 * The installers (installPluginFromPath / installPluginFromSource) build into a
 * temp dir then rename into pluginInstallDir(name), and THROW if the final dir
 * already exists. So we must free the final dir *before* installing — we do that
 * by renaming the live dir to a sibling backup. On success we drop the backup;
 * on failure we delete any partial install and rename the backup back.
 *
 * Async fs only — this runs in the Electron main process, so we never block the
 * event loop with sync fs. A random sibling name keeps concurrent attempts
 * from deleting or restoring each other's backup.
 */
export async function reinstallAtomic(
  name: string,
  source: string,
  doInstall: () => Promise<unknown>,
  beforeCommit?: () => void,
  options: InstallRecordOptions = {},
): Promise<void> {
  const dir = pluginInstallDir(name);
  const backup = `${dir}.bak-${process.pid}-${randomUUID()}`;

  // Capture the existing install_plugins.json entries so a failed reinstall can
  // restore them (uninstall-then-install used to drop them on failure; here the
  // old plugin survives, so its registration must survive too). A registry that
  // cannot be read stops the update here, before the plugin is moved.
  const key = pluginInstallKey(name, "local");
  const savedEntries = mutateInstalledPlugins((data) => ({ result: data.plugins[key] }));

  beforeCommit?.();
  await rename(dir, backup);
  // The installer re-adds the entry on success; remove the stale one first so a
  // successful reinstall doesn't accumulate a duplicate.
  removeInstallEntries(key);

  try {
    await doInstall();
    if (savedEntries) {
      mutateInstalledPlugins((data) => {
        const installed = data.plugins[key] ?? [];
        let changed = false;
        for (const entry of installed) {
          const next = pluginHookInstallRecord(entry.installPath, savedEntries, options);
          const nextContent = pluginContentInstallRecord(entry.installPath, savedEntries, options);
          const nextNative = pluginNativeInstallRecord(
            nextContent.contentDigest,
            savedEntries,
            options,
          );
          const nextMcp = pluginMcpInstallRecord(
            entry.installPath,
            Object.keys(readPluginMcp(entry.installPath, name)).length > 0,
            savedEntries,
            options,
          );
          if (
            entry.hookDigest !== next.hookDigest ||
            entry.approvedHookDigest !== next.approvedHookDigest ||
            JSON.stringify(entry.approvedHookSnapshot) !==
              JSON.stringify(next.approvedHookSnapshot) ||
            entry.mcpDigest !== nextMcp.mcpDigest ||
            entry.approvedMcpDigest !== nextMcp.approvedMcpDigest ||
            entry.contentDigest !== nextContent.contentDigest ||
            entry.approvedContentDigest !== nextContent.approvedContentDigest ||
            entry.approvedNativeDigest !== nextNative.approvedNativeDigest ||
            !isDeepStrictEqual(entry.approvedNativeSurface, nextNative.approvedNativeSurface)
          ) {
            entry.hookDigest = next.hookDigest;
            if (next.approvedHookDigest) entry.approvedHookDigest = next.approvedHookDigest;
            else delete entry.approvedHookDigest;
            if (next.approvedHookSnapshot) entry.approvedHookSnapshot = next.approvedHookSnapshot;
            else delete entry.approvedHookSnapshot;
            entry.mcpDigest = nextMcp.mcpDigest;
            if (nextMcp.approvedMcpDigest) entry.approvedMcpDigest = nextMcp.approvedMcpDigest;
            else delete entry.approvedMcpDigest;
            if (nextContent.contentDigest) entry.contentDigest = nextContent.contentDigest;
            else delete entry.contentDigest;
            if (nextContent.approvedContentDigest) {
              entry.approvedContentDigest = nextContent.approvedContentDigest;
            } else delete entry.approvedContentDigest;
            if (nextNative.approvedNativeDigest) {
              entry.approvedNativeDigest = nextNative.approvedNativeDigest;
            } else delete entry.approvedNativeDigest;
            if (nextNative.approvedNativeSurface) {
              entry.approvedNativeSurface = nextNative.approvedNativeSurface;
            } else delete entry.approvedNativeSurface;
            changed = true;
          }
        }
        return changed ? { value: data } : {};
      });
    }
  } catch (err) {
    // Roll back: drop any partial install, restore the old dir + its entries.
    await rm(dir, { recursive: true, force: true });
    await rename(backup, dir);
    if (savedEntries) {
      // Restore under the registry lock so a concurrent install of a different
      // plugin cannot be lost while this plugin rolls back.
      mutateInstalledPlugins((data) => {
        data.plugins[key] = savedEntries;
        return { value: data };
      });
    }
    throw new PluginInstallError(
      `update failed; the old version of '${name}' was kept: ` +
        `${err instanceof Error ? err.message : String(err)}. Source: ${source}.`,
    );
  }

  // Success — drop the backup (best-effort; a leftover backup is harmless but
  // we clean it up so it never shows up in the plugins root).
  await rm(backup, { recursive: true, force: true });
}

/**
 * Reinstall a plugin from its recorded source.
 *
 * - Local source: reinstall when the source version changed, or when `force`.
 *   CC plugins have no version → only `force` updates them.
 * - Remote (git) source: re-clone and reinstall every time — git sources carry
 *   no local version file to compare, so update is always a fresh pull
 *   (equivalent to `--force`; cheap and reliable). See spec §9.
 */
export async function updatePluginByName(
  name: string,
  installedAt: string,
  force: boolean,
  options: UpdatePluginOptions = {},
): Promise<UpdateResult> {
  return withLocalPluginMutation(name, async () => {
    const dir = pluginInstallDir(name);
    const metaPath = join(dir, ".cs-meta.json");
    if (!existsSync(metaPath)) throw new PluginInstallError(`no plugin named '${name}'`);
    const meta = CSMeta.parse(JSON.parse(readFileSync(metaPath, "utf-8")));

    const parsed = parseSource(meta.source, {
      allowUnsafeTransport: options.allowUnsafeTransport === true,
    });

    if (parsed.kind === "npm") {
      throw new PluginInstallError(
        "npm plugin auto-update is not available in Phase A; install an explicit npm:<package>@<version> source instead",
      );
    }

    if (parsed.kind === "remote") {
      // No local version to diff against — always re-clone and reinstall.
      await reinstallAtomic(
        name,
        meta.source,
        () => installPluginFromSource(parsed, name, installedAt),
        options.beforeCommit,
      );
      return {
        updated: true,
        reason: "reinstalled from git source",
        ...pluginHookDiagnostics(dir),
      };
    }

    if (!existsSync(meta.source)) {
      throw new PluginInstallError(`source no longer exists: ${meta.source}`);
    }

    if (!force) {
      if (detectPluginFormat(meta.source) === "codex") {
        const manifest = CodexPluginManifest.parse(
          JSON.parse(readFileSync(join(meta.source, ".codex-plugin", "plugin.json"), "utf-8")),
        );
        if (manifest.version === meta.version) {
          return { updated: false, reason: "already up to date" };
        }
      } else {
        return { updated: false, reason: "CC plugin needs --force to reinstall" };
      }
    }

    // The bytes come from the user's own directory, not a download.
    await reinstallAtomic(
      name,
      meta.source,
      () => installPluginFromPath(meta.source, name, installedAt),
      options.beforeCommit,
      { keepApprovals: true },
    );
    return { updated: true, reason: "reinstalled", ...pluginHookDiagnostics(dir) };
  });
}
