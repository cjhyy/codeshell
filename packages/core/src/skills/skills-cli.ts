/**
 * The one way CodeShell runs the `skills` CLI.
 *
 * npx takes programs, packages and npm settings from the directory it starts
 * in and from every directory above it before it asks the registry. So it
 * starts in an empty directory with a fixed version, and only the CLI itself
 * moves to the project it works on.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeSpawn, type SafeSpawnResult } from "../runtime/safe-spawn.js";
import { buildSandboxEnv, mergeShellEnv } from "../runtime/spawn-common.js";
import { resolveExecutable } from "../utils/exec.js";

/** The reviewed release. `launcher` relies on where this version keeps its entry. */
export const SKILLS_CLI = "skills@1.12.2";

/** The CLI has no option for the project, only the directory it runs in. */
function launcher(project: string, args: readonly string[]): string {
  return `import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
// npx puts the package it fetched first on the PATH.
const cli = join(process.env.PATH.split(delimiter)[0], "..", "skills", "bin", "cli.mjs");
process.chdir(${JSON.stringify(project)});
process.argv = [process.argv[0], cli, ...${JSON.stringify(args)}];
await import(pathToFileURL(cli).href);
`;
}

/** Run the CLI with `args` for `project`, in the environment command tools get. */
export async function runSkillsCli(
  args: readonly string[],
  options: {
    project: string;
    shellEnv?: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
  },
): Promise<SafeSpawnResult> {
  const { project, shellEnv, ...limits } = options;
  const directory = mkdtempSync(join(tmpdir(), "codeshell-skills-"));
  try {
    writeFileSync(join(directory, "package.json"), "{}");
    writeFileSync(join(directory, "run.mjs"), launcher(project, args));
    const env = mergeShellEnv(buildSandboxEnv(), shellEnv);
    return await safeSpawn(
      resolveExecutable("npx", env),
      ["--yes", `--package=${SKILLS_CLI}`, "--", "node", "run.mjs"],
      { ...limits, cwd: directory, env, processGroup: true },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
