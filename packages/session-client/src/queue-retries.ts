import type { SessionInput } from "@cjhyy/code-shell-core/session-v2";
import type { QueueAction, QueueSnapshot } from "./queue.js";
import { check } from "./protocol.js";

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v,
  );
}

type Retry = {
  sessionId: string;
  generation: string;
  version: number;
  id: string;
  text: string;
  payload?: string;
  token?: string;
  used?: boolean;
};

const slot = (hostId: string, sessionId: string, inputId: string) =>
  JSON.stringify([hostId, sessionId, inputId]);

/** Per authenticated connection. Both the SDK and the desktop delivery
 * transport witness the Host replies independently. A restored input key,
 * queue snapshot or missing receipt alone never grants a second post. */
export class QueueRetries {
  private pending = new Map<string, Retry>();

  clear(sessionId?: string) {
    for (const [key, retry] of this.pending)
      if (!sessionId || retry.sessionId === sessionId) this.pending.delete(key);
  }

  /** `resent`: this enqueue is a person sending again an input the Host has no
   * receipt for. Any other enqueue is a first send and grants nothing. */
  observe(action: QueueAction, result: QueueSnapshot, resent = false) {
    const { hostId, sessionId, generation, version, token } = result;
    // Another authorized view can cancel an unclaimed retry. Don't keep
    // its text or permit beyond the lifetime of the corresponding item.
    for (const [key, retry] of this.pending) {
      if (sessionId !== retry.sessionId) continue;
      const item = result.items.find(i => i.mine && i.id === retry.id);
      if (generation !== retry.generation || (version > retry.version &&
          (!item || item.status === "rejected" || item.removable ||
           (retry.token && item.status !== "unconfirmed")))) this.pending.delete(key);
    }
    if (action.kind === "resolve" || action.kind === "cancel") {
      for (const [key, retry] of this.pending)
        if (sessionId === retry.sessionId && generation === retry.generation && retry.id === action.id &&
            (action.kind === "cancel" || retry.token === action.token)) this.pending.delete(key);
      return;
    }
    if (action.kind !== "retry" && action.kind !== "claim" && action.kind !== "enqueue") return;
    const sent = action.kind === "enqueue" ? action.item : undefined;
    if (sent && !resent) return;
    const id = action.kind === "enqueue" ? action.item.id : action.id;
    const item = result.items.find(i => i.mine && i.id === id);
    if (!item || generation !== action.generation) return;
    const key = slot(hostId, sessionId, item.inputId);
    const payload = item.payload && canonical(item.payload);
    if (action.kind !== "claim") {
      // A rejected input gets a new id, and therefore never matches here.
      // A resend counts only if the Host queued exactly what was sent again.
      if (item.status === "queued" && (!sent || (sent.inputId === item.inputId &&
          sent.text === item.text && canonical(sent.payload) === canonical(item.payload))))
        this.pending.set(key, { sessionId, generation, version, id: item.id, text: item.text, payload });
      return;
    }
    const retry = this.pending.get(key);
    if (retry && !retry.token && retry.generation === generation && retry.id === item.id &&
        retry.text === item.text && retry.payload === payload && token && item.status === "unconfirmed" &&
        action.mode === "send" && !action.relay?.length) {
      retry.token = token;
      retry.version = version;
    }
  }

  // Consume before awaiting the receipt. The returned guard must still
  // hold at dispatch, including after a concurrent resolve or disconnect.
  take(request: SessionInput) {
    const key = slot(request.hostId, request.sessionId, request.inputId);
    const retry = this.pending.get(key);
    if (!retry?.token || retry.used) return;
    if (request.channel === "mobile") {
      check(request.inputId === request.operationId && retry.payload === canonical(request.input),
        "Input identity conflict");
    } else if (request.channel === "work") {
      check(retry.text === (request.input.task ?? request.input.text), "Input identity conflict");
    } else return;
    retry.used = true;
    return () => this.pending.get(key) === retry;
  }
}
