import type { TurnDiffSnapshot } from "@cjhyy/code-shell-core";

export type TurnReviewCapture = Pick<
  TurnDiffSnapshot,
  "cwd" | "capturedAt" | "captureSource" | "complete"
>;
type Source = NonNullable<TurnDiffSnapshot["captureSource"]>;
const unknown: Source = { kind: "unavailable", reason: "unverified" };

function text(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 16384 &&
    !/[\p{Cc}\p{Bidi_Control}]/u.test(value)
  );
}

function absolute(value: unknown): value is string {
  return (
    text(value) &&
    /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(value) &&
    !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(value)
  );
}

/** Parse cold and live evidence alike. Never resolve paths or accept caller-provided endpoints. */
export function readTurnSource(
  value: unknown,
  cwd: string,
  paths: readonly string[],
): Source | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object") return unknown;
  const { kind, scope, branch, worktree, repository, commit, reason } = value as Record<
    string,
    unknown
  >;
  if (kind === "unavailable") {
    if (
      reason === "not-git" ||
      reason === "changed" ||
      reason === "outside" ||
      reason === "unauthorized"
    )
      return { kind, reason };
    return unknown;
  }
  if (
    kind !== "git" ||
    scope !== "turn-files" ||
    !absolute(worktree) ||
    !absolute(repository) ||
    !(branch === null || text(branch)) ||
    !text(commit) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
  )
    return unknown;
  // Cards use slash-separated paths even for drive and UNC checkouts.
  // Keep the original spellings for display, and literal backslashes on POSIX.
  const comparable = (path: string) =>
    /^(?:[A-Za-z]:[\\/]|\\\\|\/\/)/.test(path)
      ? path.replace(/\\/g, "/").replace(/^[a-z]:/, (drive) => drive.toUpperCase())
      : path;
  const under = (parent: string, child: string) =>
    comparable(child).startsWith(comparable(parent).replace(/\/$/, "") + "/");
  if (
    !absolute(cwd) ||
    (cwd !== worktree && !under(worktree, cwd)) ||
    !paths.length ||
    paths.some((path) => !absolute(path) || !under(cwd, path))
  )
    return { kind: "unavailable", reason: "outside" };
  return { kind, scope, worktree, repository, branch, commit };
}
