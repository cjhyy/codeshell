import { resolveGit } from "@cjhyy/code-shell-core/internal/programs";
import { execFile } from "node:child_process";

export interface OneShotRepositoryLease {
  url: string;
  base: string;
  authorization: string;
}

export function parseOneShotRepositoryLease(value: unknown): OneShotRepositoryLease {
  const input = value as Partial<OneShotRepositoryLease> | undefined;
  if (
    !input ||
    typeof input.url !== "string" ||
    input.url.length > 2048 ||
    typeof input.base !== "string" ||
    !/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,180}$/.test(input.base) ||
    input.base.includes("..") ||
    input.base.includes("//") ||
    typeof input.authorization !== "string" ||
    input.authorization.length > 4096 ||
    !/^(Bearer|Basic) [A-Za-z0-9+/=._~-]+$/.test(input.authorization)
  )
    throw new Error("Invalid task repository lease");
  const url = new URL(input.url);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname === "/"
  )
    throw new Error("Invalid task repository endpoint");
  return { url: url.href, base: input.base, authorization: input.authorization };
}

export async function prepareOneShotRepository(
  lease: OneShotRepositoryLease,
  id: string,
  source?: { ref: string; commit: string },
) {
  if (source && lease.base !== source.ref)
    throw new Error("Task lease does not cover the fork branch");
  const branch = "codeshell/tasks/" + id;
  const git = (args: string[], network = false) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        resolveGit(),
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "http.followRedirects=false",
          "-c",
          "credential.helper=",
          "--git-dir=/data/task-git",
          "--work-tree=/workspace",
          ...args,
        ],
        {
          cwd: "/workspace",
          timeout: 90_000,
          maxBuffer: 128 * 1024,
          env: {
            PATH: process.env.PATH,
            HOME: "/data/git-home",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "CodeShell",
            GIT_AUTHOR_EMAIL: "tasks@codeshell.invalid",
            GIT_COMMITTER_NAME: "CodeShell",
            GIT_COMMITTER_EMAIL: "tasks@codeshell.invalid",
            ...(network
              ? {
                  GIT_CONFIG_COUNT: "1",
                  GIT_CONFIG_KEY_0: "http.extraHeader",
                  GIT_CONFIG_VALUE_0: "Authorization: " + lease.authorization,
                }
              : {}),
          },
        },
        (error, stdout) => {
          if (error) reject(new Error("Task Git operation failed"));
          else resolve(stdout);
        },
      );
    });
  await git(["init"]);
  await git(
    ["fetch", "--no-tags", "--no-recurse-submodules", "--depth=1", lease.url, lease.base],
    true,
  );
  if (source && (await git(["rev-parse", "FETCH_HEAD"])).trim() !== source.commit)
    throw new Error("The remote branch moved after the fork was prepared");
  await git(["checkout", "--no-recurse-submodules", "-B", branch, "FETCH_HEAD"]);
  return async () => {
    await git(["add", "-A", "--", "."]);
    if (!(await git(["diff", "--cached", "--name-only", "--"])).trim()) return undefined;
    await git(["commit", "--no-verify", "-m", "Complete CodeShell sandbox task"]);
    const commit = (await git(["rev-parse", "HEAD"])).trim();
    await git(["push", "--no-verify", lease.url, "HEAD:refs/heads/" + branch], true);
    return { commit, branch };
  };
}
