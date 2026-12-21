import type { SessionItemOf } from "../../protocol/session-v3-items.js";
import { boundedText } from "./apply.js";
import { captureSource, executionPath, displayName } from "./capture-source.js";
import { updateChanges } from "./changes.js";
import type { FoldContext } from "./context.js";
import type { FoldEvent } from "./events.js";
import { sessionItemLimits as limits } from "./limits.js";
import { utf8Length } from "./utf8.js";

type Capture = Extract<FoldEvent, { type: "turn_diff" }>;
const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** The owning transcript message is independent of the publishing run.
 * A child journal's message id is not an address in the parent journal. */
export function turnDiff(c: FoldContext, event: Capture) {
  if (
    event.agentId !== undefined ||
    typeof event.turnId !== "string" ||
    !Object.hasOwn(c.state.turns, event.turnId)
  )
    return;
  const owner = c.state.turns[event.turnId]!;
  const capturedAt = event.capturedAt === undefined ? c.at : event.capturedAt;
  const prior = owner.diffFiles?.capturedAt;
  // A millisecond can contain several writes. In a tie keep journal order.
  // Untimed snapshots can replace only other untimed snapshots.
  if (
    (capturedAt !== undefined && !natural(capturedAt)) ||
    (prior !== undefined && (capturedAt === undefined || capturedAt < prior))
  )
    return;
  if (!displayName(event.cwd) || !Array.isArray(event.files) || !Array.isArray(event.omissions))
    return;
  const { cwd } = event;
  const complete = event.complete === true && !event.omissions.length;
  const files: NonNullable<SessionItemOf<"fileChange">["files"]> = [];
  const seen = new Set<string>();
  let budget: number = limits.itemDiffBudget,
    added = 0,
    removed = 0;
  // The journal selector is an exact path, so ambiguous keys cannot be
  // displayed. Scan even past the cap to catch a duplicate of a retained key.
  const candidates = new Map<string, Capture["files"][number] | undefined>();
  for (const file of event.files) {
    if (!file || !displayName(file.path)) continue;
    if (candidates.has(file.path)) candidates.set(file.path, undefined);
    else if (candidates.size < limits.filesPerChange) candidates.set(file.path, file);
  }
  for (const file of candidates.values()) {
    if (
      !file ||
      !natural(file.added) ||
      !natural(file.removed) ||
      !natural(added + file.added) ||
      !natural(removed + file.removed) ||
      typeof file.diff !== "string" ||
      !(file.status === "added" || file.status === "modified" || file.status === "deleted")
    )
      continue;
    const diff = boundedText(file.diff),
      size = utf8Length(diff.text);
    files.push({
      path: file.path,
      status: file.status,
      added: file.added,
      removed: file.removed,
      ...(size <= budget ? { diff } : { diffDeferred: true as const }),
    });
    if (size <= budget) budget -= size;
    seen.add(file.path);
    added += file.added;
    removed += file.removed;
  }
  const omissions = event.omissions
    .slice(0, limits.filesPerChange + 1)
    .flatMap((o) =>
      o && displayName(o.path) && displayName(o.reason) ? [{ path: o.path, reason: o.reason }] : [],
    );
  // Only an execution root and absolute identities establish tracking scope.
  // A relative patch has no evidence about where a tool actually wrote.
  const trackedPaths = Array.isArray(event.trackedPaths)
    ? event.trackedPaths.slice(0, limits.filesPerChange).filter(executionPath)
    : [];
  const toolCallIds = Array.isArray(event.toolCallIds)
    ? event.toolCallIds
        .slice(0, limits.turnToolCalls)
        .filter((id) => displayName(id) && id.length <= 512)
    : [];
  const damaged =
    files.length !== event.files.length ||
    omissions.length !== event.omissions.length ||
    (executionPath(cwd) &&
      (trackedPaths.length !== (event.trackedPaths?.length ?? 0) ||
        toolCallIds.length !== (event.toolCallIds?.length ?? 0)));
  const source = captureSource(event.captureSource, cwd, [
    ...trackedPaths,
    ...seen,
    ...omissions.map((o) => o.path).filter((p) => p !== cwd),
  ]);
  const verified =
    damaged && source?.kind === "git"
      ? { kind: "unavailable" as const, reason: "unverified" as const }
      : source;
  c.add(
    owner.turnId,
    undefined,
    owner.turnId + ":fileChange:turn",
    "completed",
    {
      type: "fileChange",
      scope: "turn",
      cwd,
      files,
      complete: complete && !damaged,
      ...(capturedAt !== undefined ? { capturedAt } : {}),
      ...(verified ? { captureSource: verified } : {}),
      ...(executionPath(cwd) && trackedPaths.length ? { trackedPaths } : {}),
      ...(executionPath(cwd) && toolCallIds.length ? { toolCallIds } : {}),
      ...(files.length < event.files.length ? { filesTruncated: true as const } : {}),
      ...(omissions.length ? { omissions } : {}),
      ...(event.omissions.length ? { omitted: event.omissions.length } : {}),
    },
    false,
  );
  owner.diffFiles = {
    cwd,
    paths: [...seen],
    added,
    removed,
    ...(capturedAt !== undefined ? { capturedAt } : {}),
  };
  updateChanges(c, owner);
}
