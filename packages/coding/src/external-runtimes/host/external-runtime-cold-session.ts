import { lstatSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, type StreamEvent } from "@cjhyy/code-shell-core/extension";
import {
  OUTPUT_SESSION_REPLACED,
  SessionOutputPublisher,
  sessionsRoot,
} from "@cjhyy/code-shell-core/extension/host";

/**
 * One long-lived producer for cold Session output. A fresh publisher per
 * event re-admitted the journal (full owner and prefix proof) every time.
 */
export class ColdSessionOutput {
  private publisher?: SessionOutputPublisher;

  publish(sessionId: string, event: StreamEvent): StreamEvent {
    const publisher = (this.publisher ??= new SessionOutputPublisher(() => sessionsRoot(), "host"));
    try {
      return publisher.project(sessionId, event) as StreamEvent;
    } catch (error) {
      // Cold output has no run to fence: a recreated Session id is a new
      // Session, exactly as a fresh per-event publisher used to treat it.
      if ((error as { code?: unknown }).code !== OUTPUT_SESSION_REPLACED) throw error;
      publisher.forget(sessionId);
      return publisher.project(sessionId, event) as StreamEvent;
    }
  }
}

/** Identity of a Session directory a recovered runtime may continue; throws once it changed. */
export function externalRecoverySessionIdentity(sessionId: string): string {
  const state = new SessionManager().readSessionState(sessionId);
  const directory = lstatSync(join(sessionsRoot(), sessionId));
  if (!state || directory.isSymbolicLink() || !directory.isDirectory())
    throw new Error("Session changed");
  return JSON.stringify([directory.dev, directory.ino, state.startedAt, state.cwd, state.project]);
}
