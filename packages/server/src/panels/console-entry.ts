import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Only suggest the fixed console entry from an inspected package. Never evaluate it in Main. */
export function panelConsoleEntry(installPath: string): string | undefined {
  if (!isAbsolute(installPath)) return;
  try {
    const app = join(installPath, "app");
    const tools = join(app, "tools");
    const entry = join(tools, "console.mjs");
    if (
      [installPath, app, tools].every((path) => lstatSync(path).isDirectory()) &&
      lstatSync(entry).isFile()
    )
      return entry;
  } catch {
    // Most third-party packages do not ship an interactive terminal.
  }
}
