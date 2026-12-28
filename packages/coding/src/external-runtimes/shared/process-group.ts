import type { ChildProcess } from "node:child_process";
import { killProcessGroup } from "@cjhyy/code-shell-core/extension";

/** Spawn a CLI with this so {@link stopProcessGroup} reaches whatever it starts. */
export const OWN_PROCESS_GROUP = {
  // Windows has no process groups; its process tree is stopped instead.
  detached: process.platform !== "win32",
} as const;

/** The spawned process can be a wrapper script: signalling only it leaves the real CLI working. */
export async function stopProcessGroup(child: ChildProcess, graceMs: number): Promise<void> {
  if (!child.pid) return;
  await killProcessGroup(child.pid, { graceMs });
  // A Host launcher may have ignored the spawn option.
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
}
