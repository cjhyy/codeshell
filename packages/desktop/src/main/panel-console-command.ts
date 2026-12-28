import { quotePanelConsolePath } from "@cjhyy/code-shell-core/internal/panel-console";
import { panelConsoleEntry } from "@cjhyy/code-shell-server/panels";

export function panelConsoleCommand(
  installPath: string,
  projectPath: string,
  platform = process.platform,
) {
  const entry = panelConsoleEntry(installPath);
  const tool = entry && quotePanelConsolePath(entry, platform);
  const project = quotePanelConsolePath(projectPath, platform);
  if (!tool || !project) throw new Error("PANEL_CONSOLE_UNAVAILABLE");
  return {
    command: "node -- " + tool + " --project " + project,
    shell: platform === "win32" ? ("powershell" as const) : ("posix" as const),
  };
}
