import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SessionManager } from "@cjhyy/code-shell-core";
import { canonicalPath } from "@cjhyy/code-shell-core/internal";
import {
  cloudSandboxForkRequest,
  validCloudForkRef,
  type CloudSandboxForkRequest,
  type CloudSandboxForkDraft,
} from "@cjhyy/code-shell-server/account";
import { hostRuntimePath } from "../host/runtime-path.js";
import { getGitRepositoryRoot } from "./git-services.js";
import {
  getSessionWorkspaceAuthorityForUi,
  requireUsableSessionRootAuthority,
} from "./session-workspace-service.js";

const execute = promisify(execFile);

export function sandboxOriginRepository(value: string): string {
  const matched =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/i.exec(
      value,
    );
  if (!matched || matched[1]!.includes("..") || matched[2]!.includes(".."))
    throw new Error("The Session's origin must be a single GitHub repository");
  return matched[1]! + "/" + matched[2]!.replace(/\.git$/i, "");
}

async function git(root: string, args: string[], signal?: AbortSignal) {
  const { stdout } = await execute("git", args, {
    cwd: root,
    signal,
    timeout: 120_000,
    maxBuffer: 256 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
}

/**
 * The fork pushes the Session's branch to the shared remote, so it must never
 * be the branch everyone else builds on.
 */
export async function refuseDefaultBranchFork(
  root: string,
  ref: string,
  signal?: AbortSignal,
): Promise<void> {
  const remoteHead = await git(
    root,
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    signal,
  ).catch(() => "");
  const defaults = new Set(["refs/heads/main", "refs/heads/master"]);
  if (remoteHead.startsWith("refs/remotes/origin/"))
    defaults.add("refs/heads/" + remoteHead.slice("refs/remotes/origin/".length));
  if (defaults.has(ref))
    throw new Error(
      "The cloud fork pushes the current branch; switch the Session off the default branch first",
    );
}

/** Push the approved object ID to the approved ref; the repository's push hooks still run. */
export async function pushSandboxFork(
  root: string,
  remote: string,
  commit: string,
  ref: string,
  signal?: AbortSignal,
): Promise<void> {
  await refuseDefaultBranchFork(root, ref, signal);
  await git(
    root,
    ["push", "--porcelain", "--no-follow-tags", "--", remote, commit + ":" + ref],
    signal,
  );
}

async function snapshot(sessionId: string, signal?: AbortSignal) {
  await hostRuntimePath.ready;
  signal?.throwIfAborted();
  const authority = await getSessionWorkspaceAuthorityForUi(sessionId);
  requireUsableSessionRootAuthority(authority);
  const root = await getGitRepositoryRoot(authority.workspace.root);
  if (!root || canonicalPath(root) !== canonicalPath(authority.workspace.root))
    throw new Error("The Session must be mounted at the repository root");
  const [ref, commit, remote] = await Promise.all([
    git(root, ["symbolic-ref", "--quiet", "HEAD"], signal),
    git(root, ["rev-parse", "--verify", "HEAD^{commit}"], signal),
    git(root, ["remote", "get-url", "--push", "--all", "origin"], signal),
  ]);
  await refuseDefaultBranchFork(root, ref, signal);
  if (!validCloudForkRef(ref) || !/^[a-f0-9]{40}$/.test(commit))
    throw new Error("The Session must have a current Git branch and commit");
  const repository = sandboxOriginRepository(remote);
  const range = new SessionManager().wholeSourceRange(sessionId);
  return {
    root,
    remote,
    repository,
    ref,
    commit,
    sourceEventCount: range.sourceEventCount,
    sourceRange: { sessionId, fromEventId: range.fromEventId, toEventId: range.toEventId },
  };
}

export async function prepareSandboxSessionFork(
  draft: CloudSandboxForkDraft,
  current: () => void,
  confirm: (details: string, push: { branch: string; repository: string }) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<CloudSandboxForkRequest> {
  const before = await snapshot(draft.sessionId, signal);
  const { root, remote, repository, ...fork } = before;
  const identity = {
    accountOrigin: draft.accountOrigin,
    accountId: draft.accountId,
    cloudOrigin: draft.cloudOrigin,
  };
  const request = cloudSandboxForkRequest({
    ...identity,
    action: "forkTask",
    taskId: draft.taskId,
    prompt: draft.prompt,
    context: draft.context,
    repository,
    fork,
  });
  current();
  const approved = await confirm(
    [
      draft.cloudOrigin,
      `${repository} · ${fork.ref} · ${fork.commit.slice(0, 12)}`,
      "",
      draft.prompt,
      "",
      draft.context,
    ].join("\n"),
    { branch: fork.ref.slice("refs/heads/".length), repository },
  );
  if (!approved) throw new Error("Sandbox fork cancelled");
  current();
  const after = await snapshot(draft.sessionId, signal);
  current();
  if (JSON.stringify(after) !== JSON.stringify(before))
    throw new Error("The Session or branch changed during confirmation. Review the fork again.");
  await pushSandboxFork(root, remote, fork.commit, fork.ref, signal);
  current();
  return request;
}
