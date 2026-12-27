import { isAbsolute } from "node:path";
import { panelConsoleEntry } from "@cjhyy/code-shell-server/panels";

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
