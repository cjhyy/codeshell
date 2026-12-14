import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { SessionManager, SessionProjectBinding, SessionState } from "@cjhyy/code-shell-core";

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
  provider: string,
  sessionKind: string,
  projectBinding: SessionProjectBinding | undefined,
) {
  const exists = manager.exists(sessionId);
  const bundle = exists
    ? manager.resume(sessionId)
    : manager.create(cwd, model, provider, sessionId, null, "desktop", sessionKind);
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
  return bundle;
}
