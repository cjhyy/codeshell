import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execGit } from "./worktree/git-exec.js";

const unknown = { kind: "unavailable", reason: "unverified" } as const;
const outside = { kind: "unavailable", reason: "outside" } as const;

/** Only query the authorized cwd. A nested checkout cannot borrow the outer repository's HEAD. */
export async function readTurnDiffSource(
  cwd: string,
  paths: readonly string[],
  signal: AbortSignal,
) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR)
    return unknown;
  const root = await realpath(cwd);
  const directories = new Set<string>();
  for (const path of paths) {
    const local = relative(root, path);
    if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local))
      return outside;
    let parent = root;
    for (const part of local.split(sep).slice(0, -1)) {
      if (part.toLowerCase() === ".git") return outside;
      parent = join(parent, part);
      if (directories.has(parent)) continue;
      directories.add(parent);
      signal.throwIfAborted();
      const entry = await lstat(parent).catch(missing);
      if (!entry) break;
      if (!entry.isDirectory() || (await lstat(join(parent, ".git")).catch(missing)))
        return outside;
    }
  }
  try {
    const output = await execGit(
      root,
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
        "--absolute-git-dir",
        "HEAD^{commit}",
        "--symbolic-full-name",
        "HEAD",
      ],
      1500,
      signal,
    );
    const fields = output.replace(/\n$/, "").split("\n");
    // Git for Windows prints slash-separated absolute paths. Compare the
    // three paths in native form without changing the Git ref or POSIX names.
    const [worktree, common, admin, commit, ref] = fields.map((field, index) =>
      index < 3 && sep === "\\" ? field.replaceAll("/", sep) : field,
    );
    if (
      fields.length !== 5 ||
      !worktree ||
      !common ||
      !admin ||
      !commit ||
      !ref ||
      !isAbsolute(worktree) ||
      !isAbsolute(common) ||
      basename(common) !== ".git" ||
      (root !== worktree && !root.startsWith(worktree + sep)) ||
      (admin !== common && dirname(admin) !== join(common, "worktrees")) ||
      (await realpath(common)) !== common ||
      (await realpath(admin)) !== admin ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit) ||
      (ref !== "HEAD" && !ref.startsWith("refs/heads/"))
    )
      return unknown;
    // rev-parse also succeeds in a copy of a linked checkout. Git's own
    // back-reference must name the directory whose files we captured.
    const marker = join(worktree, ".git");
    if (admin === common) {
      if (common !== marker) return unknown;
    } else {
      const link = join(admin, "gitdir");
      const stat = await lstat(link);
      if (!stat.isFile() || stat.size > 16384) return unknown;
      const value = await readFile(link, { encoding: "utf8", signal });
      if (resolve(admin, value.replace(/\r?\n$/, "")) !== marker) return unknown;
    }
    return {
      kind: "git",
      scope: "turn-files",
      worktree,
      repository: dirname(common),
      branch: ref === "HEAD" ? null : ref.slice("refs/heads/".length),
      commit,
    } as const;
  } catch (error) {
    if (/not a git repository/i.test((error as { stderr?: string }).stderr ?? ""))
      return { kind: "unavailable", reason: "not-git" } as const;
    return unknown;
  }
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}
