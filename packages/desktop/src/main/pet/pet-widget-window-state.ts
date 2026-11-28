import * as path from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";

export * from "./pet-widget-geometry.js";

/**
 * Legacy docked position file. Since the unified Mimi presence owner it is only
 * read once for migration into mimi-presence.json and left in place for rollback.
 */
export function petWidgetWindowStatePath(): string {
  return path.join(codeShellHome(), "desktop", "pet-widget.json");
}
