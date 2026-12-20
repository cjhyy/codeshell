import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { codeShellHome } from "@cjhyy/code-shell-core";
import type { OutputHistoryRecoveryEvidence } from "@cjhyy/code-shell-core/internal";

export async function outputHistoryCacheEvidence(
  sessionId: string,
  projectId: string | null,
): Promise<OutputHistoryRecoveryEvidence[]> {
  const keys = new Set([JSON.stringify([projectId ?? "__no_repo__", sessionId])]);
  const files: OutputHistoryRecoveryEvidence[] = [];
  for (const key of keys) {
    const hash = createHash("sha256").update(key).digest("hex");
    for (const [prefix, directory] of [
      ["current", "transcript-cache"],
      ["legacy", "legacy-transcript-cache"],
    ]) {
      const path = join(codeShellHome(), "desktop", directory!, hash + ".json");
      if (existsSync(path)) files.push({ path, name: `${prefix}-${hash.slice(0, 40)}.json` });
    }
  }
  return files;
}
