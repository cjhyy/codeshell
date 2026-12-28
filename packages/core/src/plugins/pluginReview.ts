import { createHash } from "node:crypto";
import type { PluginInstallEntry } from "./types.js";

/** Bind a visible declaration to one installation, including replacements under the same name. */
export function pluginReviewDigest(
  key: string,
  entry: PluginInstallEntry,
  declaration: string,
  metadata?: unknown,
): string {
  return createHash("sha256")
    .update(JSON.stringify([key, entry.installPath, entry.contentDigest, declaration, metadata]))
    .digest("hex");
}

export function checkPluginReview(expected: string, actual: string): void {
  if (expected !== actual)
    throw new Error(
      "插件声明已更改，请重新查看后批准。Plugin changed. Review it again before approving.",
    );
}
