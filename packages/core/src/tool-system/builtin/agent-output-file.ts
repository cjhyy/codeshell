/**
 * Background-agent output files. When an async (run_in_background) agent
 * finishes, we mirror its final text to `<agentId>.txt` so it can be read from
 * outside the process — the notificationQueue re-injection remains the PRIMARY
 * path that feeds the result to the parent agent; this file is just an
 * external-readable copy.
 *
 * Every process keeps its files in a directory of its own, so the one that
 * exits first does not remove what the others wrote.
 *
 * All writes are best-effort: a failure here must never break the agent
 * completion path, so callers fire-and-forget and we swallow errors (logging
 * via the provided logger when present).
 */

import { join } from "node:path";
import { mkdir, writeFile, rm, readdir, stat } from "node:fs/promises";
import { codeShellHome } from "../../utils/paths.js";
import { processMarkStatus } from "../../utils/process-identity.js";

function outputRoot(): string {
  return join(codeShellHome(), "agent-output");
}

/** Directory holding this process's per-agent output files. */
export function agentOutputDir(): string {
  return join(outputRoot(), String(process.pid));
}

/** Absolute path of a given agent's output file. */
export function agentOutputPath(agentId: string): string {
  // agentId is internally generated (`agent-<n>` / uuid-ish) — no separators —
  // but guard anyway so a hostile id can't escape the directory.
  const safe = agentId.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(agentOutputDir(), `${safe}.txt`);
}

interface WriteOpts {
  status: "completed" | "failed";
  /** Final text (completed) or error message (failed). */
  body: string;
  description?: string;
  name?: string;
  /** Optional logger.warn for swallowed errors. */
  onError?: (msg: string, meta: Record<string, unknown>) => void;
}

/**
 * Write (overwrite) an agent's output file. Best-effort: resolves even on
 * failure. The body is prefixed with a small header so a human tailing the
 * file sees what it is.
 */
export async function writeAgentOutputFile(agentId: string, opts: WriteOpts): Promise<void> {
  try {
    await mkdir(agentOutputDir(), { recursive: true });
    const header =
      `# agent ${agentId}` +
      (opts.name ? ` (${opts.name})` : "") +
      `\n# status: ${opts.status}` +
      (opts.description ? `\n# task: ${opts.description}` : "") +
      `\n\n`;
    await writeFile(agentOutputPath(agentId), header + (opts.body ?? ""), "utf8");
  } catch (e) {
    opts.onError?.("agent_output_file_write_failed", {
      agentId,
      error: String(e instanceof Error ? e.message : e),
    });
  }
}

/** Delete a single agent's output file (best-effort). */
export async function removeAgentOutputFile(agentId: string): Promise<void> {
  try {
    await rm(agentOutputPath(agentId), { force: true });
  } catch {
    // best-effort
  }
}

/**
 * Remove this process's output files, and those of processes that died without
 * removing theirs. Called on app exit / full registry reset so the directory
 * doesn't accumulate stale files across runs.
 */
export async function clearAgentOutputFiles(): Promise<void> {
  try {
    await rm(agentOutputDir(), { recursive: true, force: true });
    for (const pid of await readdir(outputRoot())) {
      const directory = join(outputRoot(), pid);
      const at = (await stat(directory)).mtimeMs;
      if (processMarkStatus({ pid: Number(pid), at }) === "dead")
        await rm(directory, { recursive: true, force: true });
    }
  } catch {
    // dir may not exist yet — fine
  }
}
