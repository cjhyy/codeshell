import { withLocalPluginMutation } from "./mutation-lock.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { detectPluginFormat } from "./detectFormat.js";
import { installPluginFromPath } from "./install.js";
import { installPluginFromSource } from "./installFromSource.js";
import { readPluginMeta } from "./list.js";
import { parseSource } from "./parseSource.js";
import { pluginHookDiagnostics, type PluginHookDiagnostics } from "../pluginHookIntegrity.js";
import { CodexPluginManifest, PluginInstallError } from "./types.js";

export interface UpdateResult extends PluginHookDiagnostics {
  updated: boolean;
  reason: string;
}

export interface UpdatePluginOptions {
  beforeCommit?: () => void;
  allowUnsafeTransport?: boolean;
}

/** Install over a plugin. One that fails leaves the installed version alone; say so. */
export async function replaceInstalledPlugin(
  name: string,
  source: string,
  install: () => Promise<string>,
): Promise<string> {
  try {
    return await install();
  } catch (err) {
    throw new PluginInstallError(
      `update failed; the old version of '${name}' was kept: ` +
        `${err instanceof Error ? err.message : String(err)}. Source: ${source}.`,
    );
  }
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
    const meta = readPluginMeta(name);
    const { beforeCommit } = options;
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
      const dir = await replaceInstalledPlugin(name, meta.source, () =>
        installPluginFromSource(parsed, name, installedAt, { replace: true, beforeCommit }),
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

    const dir = await replaceInstalledPlugin(name, meta.source, () =>
      installPluginFromPath(meta.source, name, installedAt, {
        replace: true,
        // The bytes come from the user's own directory, not a download.
        keepApprovals: true,
        beforeCommit,
      }),
    );
    return { updated: true, reason: "reinstalled", ...pluginHookDiagnostics(dir) };
  });
}
