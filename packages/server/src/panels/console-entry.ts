import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

function consolePaths(installPath: string) {
  const app = join(installPath, "app");
  const tools = join(app, "tools");
  return { directories: [installPath, app, tools], entry: join(tools, "console.mjs") };
}

/** Catalog scans can cover many packages. Keep disk probes off the Desktop main thread. */
export async function hasPanelConsole(installPath: string): Promise<boolean> {
  if (!isAbsolute(installPath)) return false;
  const { directories, entry } = consolePaths(installPath);
  try {
    for (const path of directories) if (!(await lstat(path)).isDirectory()) return false;
    return (await lstat(entry)).isFile();
  } catch {
    return false;
  }
}

/** Only suggest the fixed console entry from an inspected package. Never evaluate it in Main. */
export function panelConsoleEntry(installPath: string): string | undefined {
  if (!isAbsolute(installPath)) return;
  try {
    const { directories, entry } = consolePaths(installPath);
    if (directories.every((path) => lstatSync(path).isDirectory()) && lstatSync(entry).isFile())
      return entry;
  } catch {
    // Most third-party packages do not ship an interactive terminal.
  }
}
