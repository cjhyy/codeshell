import type { TurnDiffSource } from "../turn-diff-types.js";

export function displayName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    !/[\p{Cs}]/u.test(value) &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
  );
}
export function executionPath(value: unknown): value is string {
  return (
    displayName(value) &&
    /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value) &&
    !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(value)
  );
}

// Compare only identities already attested by the capture. Never resolve
// against the machine reading the journal, or interpret POSIX backslashes.
function comparable(path: string) {
  return /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/.test(path)
    ? path.replaceAll("\\", "/").replace(/^[a-z]:/, (drive) => drive.toUpperCase())
    : path;
}
function under(parent: string, child: string) {
  return comparable(child).startsWith(comparable(parent).replace(/\/$/, "") + "/");
}

export function captureSource(
  value: unknown,
  cwd: string,
  paths: readonly string[],
): TurnDiffSource | undefined {
  if (value === undefined) return;
  const unknown = { kind: "unavailable", reason: "unverified" } as const;
  if (!value || typeof value !== "object") return unknown;
  const { kind, scope, worktree, repository, branch, commit, reason } = value as Record<
    string,
    unknown
  >;
  if (
    kind === "unavailable" &&
    (reason === "unverified" ||
      reason === "not-git" ||
      reason === "outside" ||
      reason === "unauthorized" ||
      reason === "changed")
  )
    return { kind, reason };
  if (
    kind !== "git" ||
    scope !== "turn-files" ||
    !executionPath(worktree) ||
    !executionPath(repository) ||
    !(branch === null || displayName(branch)) ||
    typeof commit !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
  )
    return unknown;
  if (
    !executionPath(cwd) ||
    (comparable(cwd) !== comparable(worktree) && !under(worktree, cwd)) ||
    !paths.length ||
    paths.some((path) => !executionPath(path) || !under(cwd, path))
  )
    return { kind: "unavailable", reason: "outside" };
  return { kind, scope, worktree, repository, branch, commit };
}
