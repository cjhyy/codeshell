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

export function panelConsoleCommand(
  installPath: string,
  projectPath: string,
  platform = process.platform,
) {
  const entry = panelConsoleEntry(installPath);
  // Reject controls, line breaks, bidi overrides and PowerShell's alternate quotation marks.
  if (
    !entry ||
    !isAbsolute(projectPath) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(entry + projectPath) ||
    (platform === "win32" && /[\u2018-\u201f]/u.test(entry + projectPath))
  ) {
    throw new Error("PANEL_CONSOLE_UNAVAILABLE");
  }
  const quote = (path: string) =>
    "'" + path.replaceAll("'", platform === "win32" ? "''" : "'\\''") + "'";
  return {
    command: "node -- " + quote(entry) + " --project " + quote(projectPath),
    shell: platform === "win32" ? ("powershell" as const) : ("posix" as const),
  };
}
