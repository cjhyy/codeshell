import { createHash } from "node:crypto";
import { SessionManager } from "@cjhyy/code-shell-core";
import type { CloudSandboxFork } from "../account/cloud-sandbox-fork.js";

export function seedSandboxForkSession(
  sessionDir: string,
  workspace: string,
  id: string,
  model: string,
  summary: string,
  fork: CloudSandboxFork,
): void {
  const { transcript } = new SessionManager(sessionDir).create(workspace, model, "openai", id);
  transcript.appendSummary(summary, {
    trigger: "context_transfer",
    sourceRange: fork.sourceRange,
    sourceEventCount: fork.sourceEventCount,
    estimatedTokens: Math.ceil(summary.length / 4),
    summaryVersion: 1,
    summaryHash: createHash("sha256").update(summary).digest("hex"),
  });
}
