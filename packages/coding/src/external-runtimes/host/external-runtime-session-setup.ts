import { randomUUID } from "node:crypto";
import type { ExternalRuntimeKind } from "../index.js";
import type { ExternalRuntimeStartRequest } from "./external-runtime-start-request.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { SessionManager } from "@cjhyy/code-shell-core/extension";
import type { SessionProjectBinding, SessionState } from "@cjhyy/code-shell-core/extension/host";

export function persistExternalRuntimeModel(
  manager: SessionManager,
  sessionId: string,
  state: SessionState,
  model: string,
  provider: string,
): void {
  if (state.model !== model || state.provider !== provider) {
    manager.updateSessionState(sessionId, {
      model,
      provider,
      tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
  }
  // The Engine must not reopen the external Session with its former native connection.
  if (state.modelConnectionId !== undefined) {
    manager.updateSessionState(sessionId, { modelConnectionId: undefined });
  }
}

function canonicalCwd(path: string): string {
  try {
    return resolve(realpathSync(path));
  } catch {
    return resolve(path);
  }
}

export function openExternalRuntimeSession(
  manager: SessionManager,
  sessionId: string,
  cwd: string,
  model: string,
  provider: ExternalRuntimeKind,
  sessionKind: string,
  projectBinding: SessionProjectBinding | undefined,
  intent?: ExternalRuntimeStartRequest["creation"],
) {
  const exists = manager.exists(sessionId);
  const occurrence = intent?.origin === "automation" ? intent.occurrence : undefined;
  const bundle = exists
    ? manager.resume(sessionId)
    : manager.create(
        cwd,
        model,
        provider,
        sessionId,
        null,
        intent?.origin ?? "desktop",
        sessionKind,
        false,
        undefined,
        {
          project: projectBinding,
          proof: intent && {
            id: randomUUID(),
            runtime: provider,
            origin: intent.origin,
            occurrence,
          },
        },
      );
  if (!exists && intent?.origin === "desktop" && intent.sessionBrief) {
    manager.updateSessionState(sessionId, { sessionBrief: intent.sessionBrief });
  }
  // The provider can still reject setup after Desktop reserves session storage.
  if (!exists && provider === "acp") manager.updateSessionState(sessionId, { status: "paused" });
  if (canonicalCwd(bundle.state.cwd) !== canonicalCwd(cwd)) {
    throw new Error(`external runtime session project mismatch: ${sessionId}`);
  }
  const persistedProject = bundle.state.project;
  if (persistedProject && !projectBinding) {
    throw new Error(`external runtime session project authority is unavailable: ${sessionId}`);
  }
  if (
    persistedProject &&
    projectBinding &&
    (persistedProject.projectId !== projectBinding.projectId ||
      persistedProject.mainRootId !== projectBinding.mainRootId)
  ) {
    throw new Error(`external runtime session project binding mismatch: ${sessionId}`);
  }
  // External runtimes bypass agent/run, so Desktop must persist the same
  // stable project identity that the native Engine writes on cold start.
  // The resolver is main-owned and exact-root-only; this also safely upgrades
  // older cwd-only external sessions without trusting model/renderer input.
  if (!persistedProject && projectBinding) {
    // The main root already matched above. This is an identity upgrade, not
    // a root migration: preserve any worktree the Session has selected.
    manager.updateSessionState(sessionId, { project: { ...projectBinding } });
  }
  const { state } = bundle;
  const proof = state.sessionV2Creation;
  // Only an unconsumed creation by this same authority can survive a failed start.
  const pending =
    intent &&
    proof &&
    !proof.ready &&
    !state.runId &&
    !state.turnCount &&
    proof.origin === intent.origin &&
    proof.occurrence === occurrence &&
    proof.runtime === provider &&
    state.model === model &&
    state.provider === provider;
  if (intent?.origin === "desktop" && intent.draftToken && !pending)
    throw new Error("External draft has no matching creation proof");
  const creation = pending
    ? {
        sessionId,
        createdAt: state.startedAt,
        proofId: proof.id,
        runtime: provider,
        occurrence,
        settings: intent.settings,
        ...(intent.origin === "desktop" && intent.draftToken && { draftToken: intent.draftToken }),
      }
    : undefined;
  return {
    ...bundle,
    creation,
    created:
      (!exists || !!pending) &&
      state.kind === "work" &&
      !state.ephemeral &&
      state.parentSessionId === null,
  };
}
