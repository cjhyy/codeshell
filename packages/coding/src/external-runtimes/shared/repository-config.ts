import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  projectTrustDecision,
  readUserProjectRecords,
  repositoryCheckout,
} from "@cjhyy/code-shell-core/extension";

/** A launch in a subdirectory or linked checkout still belongs to its project. */
export interface RepositoryLaunch {
  cwd: string;
  projectTrusted?: boolean;
  /** Primary folder first. */
  projectFolders?: readonly string[];
}

function canonical(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

function* ancestors(dir: string, root?: string): Generator<string> {
  for (;;) {
    yield dir;
    if (dir === root || dirname(dir) === dir) return;
    dir = dirname(dir);
  }
}

function codexKey(path: string): string {
  return process.platform === "win32" ? path.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : path;
}

function field(value: unknown, key: string): unknown {
  if (value && typeof value === "object" && Object.hasOwn(value, key))
    return (value as Record<string, unknown>)[key];
}

function providerTrust(
  engine: "claude" | "codex",
  cwd: string,
  checkout: ReturnType<typeof repositoryCheckout>,
  env: NodeJS.ProcessEnv,
): boolean {
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  try {
    if (engine === "claude") {
      const records = readUserProjectRecords(join(env.CLAUDE_CONFIG_DIR || home, ".claude.json"));
      return field(field(records, checkout?.repository ?? cwd), "hasTrustDialogAccepted") === true;
    }
    const records = readUserProjectRecords(join(env.CODEX_HOME || join(home, ".codex"), "config.toml"));
    for (const path of [cwd, checkout?.root, checkout?.repository]) {
      if (!path) continue;
      const entry = field(records, codexKey(path)) ?? field(records, path);
      if (entry !== undefined) return field(entry, "trust_level") === "trusted";
    }
  } catch {
    // A missing or damaged user file gives no affirmative decision.
  }
  return false;
}

function useProjectConfig(
  engine: "claude" | "codex",
  launch: RepositoryLaunch,
  env: NodeJS.ProcessEnv,
): boolean {
  const initial = projectTrustDecision(launch.cwd);
  if (initial === undefined) return launch.projectTrusted !== false;
  if (initial !== "undecided") return initial === "trusted";
  const cwd = canonical(launch.cwd);
  const checkout = repositoryCheckout(cwd);
  for (const dir of ancestors(cwd, checkout?.root)) {
    if (dir === launch.cwd) continue;
    const decision = projectTrustDecision(dir);
    if (decision !== "undecided") return decision === "trusted";
  }
  const roots = launch.projectFolders;
  if (roots?.length && roots.some((path) => {
    const root = canonical(path);
    const parent = repositoryCheckout(root);
    if (checkout) return checkout.repository === parent?.repository;
    const rel = relative(root, cwd);
    return !parent && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
  })) {
    const decision = projectTrustDecision(roots[0]!);
    if (decision !== "undecided") return decision === "trusted";
  }
  return providerTrust(engine, cwd, checkout, env);
}

export function claudeRepositoryArgs(launch: RepositoryLaunch, env = process.env): string[] {
  return useProjectConfig("claude", launch, env) ? [] : ["--setting-sources", "user"];
}

export function codexRepositoryArgs(launch: RepositoryLaunch, env = process.env): string[] {
  if (useProjectConfig("codex", launch, env)) return [];
  // Codex merges project records by directory. Override every layer for this
  // process only. Unrelated projects and the user's config file stay untouched.
  const paths = new Set([...ancestors(canonical(launch.cwd))].map(codexKey));
  const entries = [...paths].map((path) => `${JSON.stringify(path)}={trust_level="untrusted"}`);
  return ["-c", `projects={${entries.join(",")}}`];
}
