import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionState, SessionStatus } from "@cjhyy/code-shell-core";
import { inspectPersistedMobileInput } from "../../main/mobile-remote/native-submissions.js";
import { assertDesktopSessionId } from "../../main/session-validation.js";
import type { ShellBusinessOperations } from "../../shared/shell-business-contracts.js";

type Proof = ShellBusinessOperations["transcripts/mobileInput"];
const completedStatuses = new Set<SessionStatus>([
  "completed",
  "hook_stopped",
  "stop_hook_prevented",
  "prompt_too_long",
  "model_error",
  "unverified_write",
  "batch_incomplete",
  "aborted_streaming",
  "aborted_tools",
  "max_turns",
  "goal_budget_exhausted",
  "image_error",
]);

/** Run in the storage worker. An incomplete replay or a moving file cannot prove absence. */
export function readMobileInputEvidence(root: string, input: Proof["input"]): Proof["result"] {
  assertDesktopSessionId(input.sessionId);
  if (
    !input.clientMessageId ||
    input.clientMessageId.length > 200 ||
    !Number.isFinite(input.sentAt) ||
    !/^[a-f0-9]{64}$/.test(input.contentStamp)
  )
    return "unknown";
  const directory = join(root, input.sessionId);
  const file = join(directory, "state.json");
  let fd: number | undefined;
  try {
    const parent = lstatSync(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink()) return "unknown";
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 8n * 1024n * 1024n)
      return "unknown";
    const state = JSON.parse(readFileSync(fd, "utf8")) as SessionState;
    if (
      state.sessionId !== input.sessionId ||
      state.ephemeral ||
      state.parentSessionId ||
      state.kind === "pet" ||
      state.outputRecoveryIncomplete ||
      state.outputCoverage?.unpaired ||
      typeof state.runActivityAt !== "number" ||
      !Number.isFinite(state.runActivityAt) ||
      state.runActivityAt < input.sentAt ||
      !state.runId ||
      !completedStatuses.has(state.status)
    )
      return "unknown";
    const { found, runRecorded } = inspectPersistedMobileInput(
      root,
      input.sessionId,
      input.clientMessageId,
      { ...input, runId: state.runId },
    );
    const after = lstatSync(file, { bigint: true });
    const currentParent = lstatSync(directory);
    if (
      parent.dev !== currentParent.dev ||
      parent.ino !== currentParent.ino ||
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs
    )
      return "unknown";
    if (found) return "delivered";
    return runRecorded &&
      state.clientMessageId !== input.clientMessageId &&
      Number.isFinite(state.startedAt) &&
      state.startedAt <= input.sentAt
      ? "absent"
      : "unknown";
  } catch {
    return "unknown";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
