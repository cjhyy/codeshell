import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gitClone, gitRevParseHead } from "../gitOps.js";
import { installPluginFromPath, type InstallPluginFromPathOptions } from "./install.js";
import { PluginInstallError } from "./types.js";
import type { ParsedSource } from "./parseSource.js";
import { resolveContainedPluginSubpath } from "./sourcePath.js";

/**
 * Remote install orchestrator: a thin bridge over the existing pieces. Clone
 * the git source to a private temp dir and hand the (sub)directory to the local
 * installer (which does CC/Codex detect + convert + register), with the original
 * git string as the source to record, so `plugin list`/`update` see the git
 * source instead of the throwaway clone.
 *
 * Guarantees: on any failure nothing is left behind — the temp clone is always
 * removed, and `installPluginFromPath` itself leaves no half-built install dir.
 */
export async function installPluginFromSource(
  parsed: ParsedSource,
  name: string,
  installedAt: string,
  options: Pick<InstallPluginFromPathOptions, "beforeCommit" | "replace"> = {},
): Promise<string> {
  if (parsed.kind !== "remote") {
    throw new PluginInstallError("installPluginFromSource expects a remote source");
  }

  const tmp = mkdtempSync(join(tmpdir(), "cs-tmp-clone-"));
  try {
    const clone = await gitClone(parsed.url, tmp, { ref: parsed.ref, full: true });
    if (!clone.ok) {
      throw new PluginInstallError(`clone failed: ${clone.error}`);
    }

    const realSrc = parsed.subdir
      ? (() => {
          const resolved = resolveContainedPluginSubpath(tmp, parsed.subdir, "subdir");
          if (!resolved.ok) throw new PluginInstallError(resolved.error);
          return resolved.path;
        })()
      : tmp;
    if (!existsSync(realSrc) || !statSync(realSrc).isDirectory()) {
      throw new PluginInstallError(`subdir not found in repo: ${parsed.subdir}`);
    }

    // Record the cloned repo's HEAD sha so `checkPluginUpdate` can compare it
    // against `git ls-remote` later. A failed rev-parse only means "can't check
    // updates", never an install failure — so omit commit and carry on.
    const head = await gitRevParseHead(tmp);
    return await installPluginFromPath(realSrc, name, installedAt, {
      ...options,
      source: parsed.raw,
      ...(head.ok ? { commit: head.stdout } : {}),
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
