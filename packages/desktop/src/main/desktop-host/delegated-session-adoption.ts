import { readdir } from "node:fs/promises";
import type { SessionManager } from "@cjhyy/code-shell-core";
import type { SessionV2Registration } from "@cjhyy/code-shell-host/session-v2";
import { isPersistedExternalRuntime } from "../../shared/external-runtime-models.js";

/**
 * Builds before 0.14.0-rc.7 started Mimi's native Work Sessions without
 * registering them, so no list showed them and nothing could open them. Host
 * start registers those Sessions once. A Session that carries a creation proof
 * belongs to its creator, one without an output journal has no history to
 * open, and the directory itself refuses any Session that changed meanwhile.
 */
export async function adoptDelegatedSessions(deps: {
  root: string;
  sessions: Pick<SessionManager, "readSessionState">;
  registered(sessionId: string): Promise<boolean>;
  /** The Session's current project, or undefined when it has no mounted root. */
  project(cwd: string): string | undefined;
  register(input: SessionV2Registration): Promise<boolean | null>;
  adopted(sessionId: string, projectId: string): void;
}): Promise<void> {
  const ids = await readdir(deps.root).catch(() => [] as string[]);
  for (const sessionId of ids.filter((id) => id.startsWith("pet-work-"))) {
    const state = deps.sessions.readSessionState(sessionId);
    if (
      !state ||
      state.origin !== "desktop" ||
      state.kind !== "work" ||
      state.parentSessionId ||
      state.ephemeral ||
      state.archivedAt !== undefined ||
      state.sessionV2Creation ||
      state.outputRecoveryIncomplete ||
      !state.outputJournalIdentity ||
      isPersistedExternalRuntime(state) ||
      (await deps.registered(sessionId))
    )
      continue;
    const projectId = deps.project(state.cwd);
    if (!projectId) continue;
    const source = { origin: "desktop", runtime: "native" } as const;
    if (await deps.register({ sessionId, projectId, createdAt: state.startedAt, source }))
      deps.adopted(sessionId, projectId);
  }
}
