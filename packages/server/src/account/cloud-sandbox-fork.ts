export interface CloudSandboxFork {
  ref: string;
  commit: string;
  sourceRange: {
    sessionId: string;
    fromEventId: string;
    toEventId: string;
  };
  sourceEventCount: number;
}

const atom = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
/** A fork pushes this branch to the shared remote, so a default branch name is never one. */
const defaultBranchRefs = new Set(["refs/heads/main", "refs/heads/master"]);
export function validCloudForkRef(ref: unknown): ref is string {
  return (
    typeof ref === "string" &&
    /^refs\/heads\/[A-Za-z0-9._/-]{1,180}$/.test(ref) &&
    !defaultBranchRefs.has(ref) &&
    !ref.includes("..") &&
    ref
      .split("/")
      .every(
        (part) =>
          part.length > 0 &&
          !part.startsWith(".") &&
          !part.endsWith(".lock") &&
          !part.endsWith("."),
      )
  );
}

export function validCloudForkRepository(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 129 &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) &&
    !value.includes("..") &&
    !value.endsWith(".git")
  );
}

export function parseCloudSandboxFork(value: unknown): CloudSandboxFork {
  const fork = value as Partial<CloudSandboxFork> | null | undefined;
  const range = fork?.sourceRange;
  if (
    !fork ||
    Object.keys(fork).length !== 4 ||
    !validCloudForkRef(fork.ref) ||
    typeof fork.commit !== "string" ||
    !/^[a-f0-9]{40}$/.test(fork.commit) ||
    !range ||
    Object.keys(range).length !== 3 ||
    ![range.sessionId, range.fromEventId, range.toEventId].every(
      (id) => typeof id === "string" && atom.test(id),
    ) ||
    typeof fork.sourceEventCount !== "number" ||
    !Number.isSafeInteger(fork.sourceEventCount) ||
    fork.sourceEventCount < 1
  )
    throw new Error("Invalid sandbox fork source");
  return {
    ref: fork.ref,
    commit: fork.commit,
    sourceEventCount: fork.sourceEventCount,
    sourceRange: {
      sessionId: range.sessionId,
      fromEventId: range.fromEventId,
      toEventId: range.toEventId,
    },
  };
}
