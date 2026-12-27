import { createHash } from "node:crypto";
import type { PanelStartupSelection } from "@cjhyy/code-shell-core/internal/panel-console";

// A CLI approval copied between stores cannot become a desktop auto-launch.
export function desktopConsoleSelection(selection: PanelStartupSelection): PanelStartupSelection {
  return {
    ...selection,
    approval: createHash("sha256")
      .update(JSON.stringify(["desktop", selection.approval]))
      .digest("hex"),
  };
}
