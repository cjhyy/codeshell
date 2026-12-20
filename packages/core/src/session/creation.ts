import { lstatSync, realpathSync } from "node:fs";
import type {
  SessionState,
  SessionKind,
  SubAgentContinuation,
  SessionOrigin,
  SessionProjectBinding,
} from "../types.js";
import {
  isProcessLocalSessionState,
  isQuickChatSessionId,
  normalizedSessionKind,
} from "./session-state-shape.js";
import { outputCoverageIncarnation } from "./output-coverage-state.js";

export type SessionCreationProof = {
  id: string;
  origin: "desktop" | "automation" | "cli-room";
  runtime: "native" | "codex" | "claude-code" | "acp";
  occurrence?: string;
  ready?: true;
  coverage: string;
  mount: string;
};

/** A pathname alone does not identify the mount admitted at creation. */
export function creationMount(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("Invalid Session main root");
  return JSON.stringify([
    realpathSync(path),
    String(stat.dev),
    String(stat.ino),
    String(stat.birthtimeNs),
  ]);
}

/** Minted only by the caller that won SessionManager.create, before first output. */
export function captureSessionCreation(
  root: string,
  state: SessionState,
  event: Omit<SessionCreationProof, "coverage" | "mount">,
): SessionCreationProof {
  return {
    ...event,
    mount: creationMount(state.cwd),
    coverage: outputCoverageIncarnation(root, state.sessionId, state.startedAt, null),
  };
}

export interface SessionCreation {
  project?: SessionProjectBinding;
  proof?: Omit<SessionCreationProof, "coverage" | "mount">;
  capture?: boolean;
}

export function initialSessionState(
  sessionId: string,
  cwd: string,
  model: string,
  provider: string,
  parentSessionId: string | null | undefined,
  origin: SessionOrigin | undefined,
  kind: SessionKind,
  ephemeral: boolean,
  continuation: SubAgentContinuation | undefined,
): SessionState {
  const worktree = continuation?.worktree;
  return {
    sessionId,
    kind: normalizedSessionKind(kind),
    stateRevision: 0,
    cwd: worktree?.repositoryRoot ?? cwd,
    workspace: worktree
      ? {
          root: worktree.root,
          kind: "worktree",
          worktree: {
            path: worktree.root,
            branch: worktree.branch,
            baseRef: worktree.baseRef,
            createdBy: "codeshell",
          },
        }
      : { root: cwd, kind: "main" },
    startedAt: Date.now(),
    model,
    provider,
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    cacheUsageVersion: 1,
    cumulativePromptTokens: 0,
    cumulativeCacheReadTokens: 0,
    cumulativeCacheCreationTokens: 0,
    turnCount: 0,
    invokedSkills: [],
    status: "active",
    // Always write the key: a sub-agent gets its parent sid; a top-level
    // session gets explicit null. This lets the desktop disk-rebuild tell a
    // new top-level session (key present, null) apart from a legacy session
    // (key absent) and from a sub-agent (key present, non-empty string).
    parentSessionId: parentSessionId ?? null,
    ...(continuation ? { subAgentContinuation: continuation } : {}),
    ...(ephemeral || isQuickChatSessionId(sessionId) ? { ephemeral: true } : {}),
    ...(origin ? { origin } : {}),
  };
}

/** A Quick Chat is ephemeral but persisted, so it is registered like any first run (hidden). */
export function bindSessionCreation(root: string, state: SessionState, creation: SessionCreation) {
  if (creation.project) state.project = { ...creation.project };
  if (state.parentSessionId !== null || state.kind !== "work" || isProcessLocalSessionState(state))
    return;
  if (creation.capture) state.sessionV2CreatedAt = state.startedAt;
  if (creation.proof) state.sessionV2Creation = captureSessionCreation(root, state, creation.proof);
}
