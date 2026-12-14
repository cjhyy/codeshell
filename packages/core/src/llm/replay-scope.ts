import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

// The owner comes from the active Engine session, never from copied history.
// Standalone facades get an identity tied to the Transcript instance.
const owners = new WeakMap<object, string>();
const scope = new AsyncLocalStorage<string>();

export function replayOwner(transcript: object, sessionId?: string): string {
  if (sessionId) return "session:" + sessionId;
  let id = owners.get(transcript);
  if (!id) {
    id = "transcript:" + randomUUID();
    owners.set(transcript, id);
  }
  return id;
}

export function withReplayOwner<T>(owner: string, fn: () => T): T {
  return scope.run(owner, fn);
}

/** Direct SDK histories are caller-managed and cannot be mixed with Engine sessions. */
export function replayScope(): string {
  return scope.getStore() ?? "standalone-sdk";
}
