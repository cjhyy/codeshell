import { existsSync } from "node:fs";
import { join } from "node:path";
import type { SessionState } from "@cjhyy/code-shell-core";
import { isQuickChatSessionId, outputCoverageIncarnation } from "@cjhyy/code-shell-core/internal";
import {
  continuationPermission,
  isPermissionMode,
  type SessionSettingChoices,
} from "@cjhyy/code-shell-core/session-v2";
import { recoveredEpoch } from "./session-directory-recovery.js";
import type { RegisteredSource } from "./session-directory-writes.js";
import { readSessionListStateSync } from "./session-files.js";

/** Why a Session on disk cannot be registered. */
export type SessionRefusal =
  /** Its state.json cannot be read, or is not a complete record. */
  | "unreadable"
  /** Its files are not the ones it was created with, as after copying them back. */
  | "moved"
  /** Its creation proof does not match its files. */
  | "unproven"
  /** It has no creation proof. Only the migration script imports such Sessions. */
  | "legacy";
export type SessionFiles = { state: SessionState; incarnation: string };

/**
 * What a Session's own files say it is. Children, assistants, process-local
 * Sessions and folders without a record are never listed, so they carry no refusal.
 */
export function inspectSession(
  root: string,
  sessionId: string,
  project: (state: SessionState) => string | undefined,
): SessionFiles | { refusal?: SessionRefusal; displaced?: SessionState } {
  let state: SessionState;
  try {
    state = JSON.parse(readSessionListStateSync(root, sessionId, 1024 * 1024));
  } catch (error) {
    const absent =
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      !existsSync(join(root, sessionId, "transcript.jsonl"));
    return absent ? {} : { refusal: "unreadable" };
  }
  if (
    state?.parentSessionId ||
    (state?.kind ?? "work") !== "work" ||
    // A Quick Chat is the one ephemeral Session the directory holds.
    (state?.ephemeral && !isQuickChatSessionId(sessionId))
  )
    return {};
  if (
    state?.sessionId !== sessionId ||
    typeof state.cwd !== "string" ||
    state.kind !== "work" ||
    state.parentSessionId !== null ||
    (state.project && typeof state.project.mainRootId !== "string") ||
    !project(state) ||
    !Number.isSafeInteger(state.startedAt) ||
    !Number.isSafeInteger(state.stateRevision) ||
    state.stateRevision! < 0
  )
    return { refusal: recorded(state) ? "unreadable" : "legacy" };
  try {
    const incarnation = outputCoverageIncarnation(
      root,
      sessionId,
      state.startedAt,
      state.outputJournalBinding ?? null,
    );
    return { state, incarnation };
  } catch {
    return { refusal: recorded(state) ? "moved" : "legacy", displaced: state };
  }
}

const recorded = (state: SessionState | null) =>
  state?.sessionV2Creation !== undefined || state?.sessionV2CreatedAt !== undefined;

/**
 * Checks the record its creator left in state.json against the files that are
 * there now. It proves the same Session, and says where it came from.
 */
export function creationEvidence(
  root: string,
  { state, incarnation }: SessionFiles,
): { source?: RegisteredSource; proofId?: string } | SessionRefusal {
  const { sessionV2Creation: proof, provider, origin } = state;
  if (!recorded(state)) return "legacy";
  const dated = state.sessionV2CreatedAt === state.startedAt;
  const runtime =
    provider === "codex" || provider === "claude-code" || provider === "acp" ? provider : "native";
  // Phones and the Hub leave only the date. Their worker names every Session "desktop".
  if (!proof) {
    if (!dated) return "unproven";
    return origin === "desktop" ? { source: { origin: "desktop", runtime } } : {};
  }
  if (!proof.id || (proof.runtime === "native" && !dated)) return "unproven";
  let identity = incarnation;
  for (let current = state; identity !== proof.coverage; ) {
    // An accepted history checkpoint gave the same Session a new identity.
    const epoch = recoveredEpoch(root, state.sessionId, current, identity);
    // Without an output journal the proof is all that names the original files.
    if (!epoch) return state.outputJournalBinding ? "unproven" : "moved";
    identity = epoch.before;
    current = epoch.previous;
  }
  return { proofId: proof.id, source: { origin: proof.origin, runtime } };
}

/** A failed external start can leave an unconfirmed creation on disk. Only a
 * retry of that same start may use it. A room is never confirmed: it is complete
 * once it is on disk. */
export function unconfirmedStart(state: SessionState): boolean {
  const { sessionV2Creation: proof, runId, turnCount } = state;
  if (!proof || proof.ready || runId || turnCount) return false;
  return proof.runtime !== "native" && proof.origin !== "cli-room";
}

/**
 * A permission chosen for a Session is stored in the ledger only. Without it the
 * next turn follows the defaults, which may allow everything. So a Session whose
 * last run did not have full access asks, or keeps a mode that never asks for
 * more. A missing or stale record cannot establish what an earlier run was
 * allowed to do. A CLI room does not have a user-controlled permission.
 */
export function lastRestriction(state: SessionState): SessionSettingChoices {
  const last = state.runPermissionProfile;
  const mode = last?.runId === state.runId ? last?.permissionMode : undefined;
  if (!isPermissionMode(mode)) {
    if ((!state.runId && !state.turnCount) || state.sessionV2Creation?.origin === "cli-room")
      return {};
    return { permission: "default" };
  }
  if (mode === "bypassPermissions") return {};
  return { permission: continuationPermission(mode, "default") };
}
