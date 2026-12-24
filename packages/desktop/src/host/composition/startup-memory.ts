import { lstatSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  SessionManager,
  SettingsManager,
  SettingsSchema,
  Transcript,
  resolveLLMConfigForTag,
  sessionsRoot,
  type SessionState,
} from "@cjhyy/code-shell-core";
import {
  isEphemeralSessionState,
  listSessionEntries,
  MEMORY_CLOSURE_IDLE_MS,
  planMemoryClosure,
} from "@cjhyy/code-shell-core/internal";
import { runDetachedMemoryClosure } from "@cjhyy/code-shell-capability-coding/external-runtimes/host";
import { getPersistedTrustSync } from "../../main/trust-store.js";
import { dlog } from "../../main/desktop-logger.js";

const week = 7 * 24 * 60 * 60 * 1000;
function eligible(state: Readonly<SessionState>): boolean {
  return (
    (!state.kind || state.kind === "work") &&
    !state.parentSessionId &&
    !isEphemeralSessionState(state) &&
    state.status !== "paused" &&
    !(state.status === "active" && state.runId) &&
    (state.origin === undefined || state.origin === "desktop" || state.origin === "tui") &&
    !state.outputRecoveryIncomplete &&
    isAbsolute(state.cwd)
  );
}

function transcriptStamp(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected a regular session transcript");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
}

/** Called only on the dedicated Host worker. A busy or failed session leaves the next startup a retry. */
export async function recoverStartupMemory(
  signal: AbortSignal,
  options: { storage?: string; now?: number; execute?: typeof runDetachedMemoryClosure } = {},
): Promise<number> {
  signal.throwIfAborted();
  const storage = options.storage ?? sessionsRoot();
  const now = options.now ?? Date.now();
  const sessions = new SessionManager(storage);
  const candidates = listSessionEntries(storage, Infinity, {
    includePreview: false,
    rootsOnly: true,
    since: now - week,
    filter: (entry) => entry.lastActiveAt <= now - MEMORY_CLOSURE_IDLE_MS && eligible(entry),
  });
  let attempted = 0;
  for (const entry of candidates) {
    if (attempted >= 5) break;
    signal.throwIfAborted();
    const { sessionId } = entry;
    try {
      const directory = join(storage, sessionId);
      const path = join(directory, "transcript.jsonl");
      if (!lstatSync(directory).isDirectory() || !lstatSync(join(directory, "state.json")).isFile())
        continue;
      const state = sessions.readSessionState(sessionId);
      if (!state || !eligible(state)) continue;
      const activity = Math.max(lstatSync(path).mtimeMs, state.runActivityAt ?? 0);
      if (activity > now - MEMORY_CLOSURE_IDLE_MS || activity < now - week) continue;
      const cwd = state.workspace?.root ?? state.cwd;
      if (!isAbsolute(cwd)) continue;
      const projectIdentity = () => {
        const stat = statSync(cwd, { bigint: true });
        if (!stat.isDirectory()) throw new Error("Missing session workspace");
        return [stat.dev, stat.ino].join("/");
      };
      const project = projectIdentity();
      const stamp = transcriptStamp(path);
      const snapshot = Transcript.readEvents(path);
      if (
        snapshot.malformedLineCount ||
        snapshot.events.some(
          (event) =>
            !Number.isFinite(event?.timestamp) || event.timestamp > now - MEMORY_CLOSURE_IDLE_MS,
        ) ||
        !planMemoryClosure(snapshot.events, state.memoryCursor).run
      )
        continue;
      const trust = getPersistedTrustSync(cwd);
      const settings = () => {
        const manager = new SettingsManager(cwd, "full", trust === "trusted");
        if (trust === "trusted") return manager.load(undefined, { persistMigrations: false });
        const user = SettingsSchema.parse(manager.getForScope("user"));
        if (
          (["project", "local"] as const).some(
            (scope) => manager.getForScope(scope).memories?.autoExtract === false,
          )
        )
          user.memories = { ...user.memories, autoExtract: false };
        return user;
      };
      const config = settings();
      if (config.memories?.autoExtract === false) continue;
      const external = state.provider === "codex" || state.provider === "claude-code";
      // A legacy native session may predate modelConnectionId; only a matching default is its original model.
      let nativeConnection = state.modelConnectionId;
      if (!external && !nativeConnection && config.defaults?.text) {
        const fallback = resolveLLMConfigForTag(config, "text", config.defaults.text);
        if (fallback?.model === state.model && fallback.provider === state.provider)
          nativeConnection = config.defaults.text;
      }
      const assertCurrent = () => {
        signal.throwIfAborted();
        const current = sessions.readSessionState(sessionId);
        if (
          !current ||
          !eligible(current) ||
          current.sessionId !== sessionId ||
          current.cwd !== state.cwd ||
          current.startedAt !== state.startedAt ||
          (state.costState !== undefined &&
            current.costState?.accountingSessionId !== state.costState.accountingSessionId) ||
          current.status !== state.status ||
          (current.runActivityAt ?? current.startedAt) !==
            (state.runActivityAt ?? state.startedAt) ||
          current.workspaceProfile !== state.workspaceProfile ||
          JSON.stringify(current.workspace) !== JSON.stringify(state.workspace) ||
          JSON.stringify(current.project) !== JSON.stringify(state.project) ||
          projectIdentity() !== project ||
          current.provider !== state.provider ||
          current.model !== state.model ||
          current.modelConnectionId !== state.modelConnectionId ||
          current.runId !== state.runId ||
          current.memoryCursor?.eventId !== state.memoryCursor?.eventId ||
          current.memoryCursor?.at !== state.memoryCursor?.at ||
          transcriptStamp(path) !== stamp ||
          getPersistedTrustSync(cwd) !== trust
        )
          throw new Error("Session changed during startup memory recovery");
      };
      assertCurrent();
      await (options.execute ?? runDetachedMemoryClosure)(
        {
          sessionId,
          cwd,
          events: snapshot.events,
          runId: `memory-startup-${randomUUID()}`,
          ...(external ? {} : { provider: "native" as const, nativeConnection }),
          assertCurrent,
        },
        AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
        {
          storageDir: storage,
          recoverLegacyOwner: true,
          readSettings: settings,
          onAttempt: () => {
            attempted++;
          },
        },
      );
    } catch (error) {
      signal.throwIfAborted();
      dlog("desktop-host", "memory.startup_session_skipped", {
        sessionId,
        error: error instanceof Error ? error.name : "Error",
      });
    }
  }
  return attempted;
}
