import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

// This data-only package hint grants nothing. Desktop still needs a matching
// user preference, an installed singleton, project trust and the current binding.
export async function supportsPanelPreload(installPath: string) {
  try {
    const file = join(installPath, "app", "panel-startup.json");
    const info = await lstat(file);
    if (!info.isFile() || info.size > 256) return false;
    const value = JSON.parse(await readFile(file, "utf8"));
    return (
      value?.schemaVersion === 1 && value.preload === "local" && Object.keys(value).length === 2
    );
  } catch {
    return false;
  }
}

const preloadReads = new Set([
  "context.get",
  "workspace.info",
  "workspace.list",
  "workspace.readText",
  "storage.get",
  "storage.getSnapshot",
  "tasks.get",
  "tasks.list",
  "tasks.find",
  "media.document.get",
  "media.document.versions",
  "media.assets.list",
  "media.assets.get",
  "resources.list",
  "resources.get",
  "process.find",
]);

export function panelPreloadRead(method: string) {
  return preloadReads.has(method);
}

// Keep one receipt per project/app. Updating a package must not silently
// extend the user's opt-in to new code. No project paths or data in receipts.
export async function panelPreloadPreference(
  userData: string,
  projectPath: string,
  appId: string,
  digest: string,
  enabled?: boolean,
  authorize: () => void = () => {},
) {
  if (!digest || (enabled !== undefined && typeof enabled !== "boolean"))
    throw new Error("PANEL_PRELOAD_INVALID");
  const directory = join(userData, "panel-preloads");
  const key = createHash("sha256")
    .update(JSON.stringify([projectPath, appId]))
    .digest("hex");
  const file = join(directory, key + ".json");
  if (enabled === undefined) {
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > 256) return false;
      const value = JSON.parse(await readFile(file, "utf8"));
      return value?.version === 1 && value.packageDigest === digest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError)
        return false;
      throw error;
    }
  }
  if (!enabled) {
    authorize();
    await rm(file, { force: true });
    return false;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = join(directory, randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify({ version: 1, packageDigest: digest }), {
      mode: 0o600,
      flag: "wx",
    });
    authorize();
    await rename(temp, file);
    return true;
  } finally {
    await rm(temp, { force: true });
  }
}
