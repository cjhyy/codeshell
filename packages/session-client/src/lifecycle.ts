import { check } from "./protocol.js";

type Draft = { hostId: string; projectId: string; sessionId: string };
type Fork = { sourceSessionId: string; targetSessionId?: string; mode: "selection" | "summary" | "full" };

function ordinary(id: string) {
  check(typeof id === "string" && /^(?!.*\.\.)[A-Za-z0-9_.-]{1,128}$/.test(id) &&
    id !== "." && !id.startsWith("qchat-"), "Invalid Session lifecycle target");
}

/** Ports retain their authorization and wire formats. A lost reply never
 * causes the SDK to issue another lifecycle mutation. */
export class SessionLifecycle {
  private readonly pending = new Set<string>();

  private async change<T>(sessionId: string, send: () => Promise<T>) {
    ordinary(sessionId);
    check(!this.pending.has(sessionId), "Session lifecycle change in progress");
    this.pending.add(sessionId);
    try {
      return await send();
    } finally {
      this.pending.delete(sessionId);
    }
  }

  create<T extends Draft>(address: Draft, send: (address: Draft) => Promise<T>) {
    const { hostId, projectId, sessionId } = address;
    return this.change(sessionId, async () => {
      const reply = await send({ hostId, projectId, sessionId });
      check(reply.hostId === hostId && reply.projectId === projectId && reply.sessionId === sessionId,
        "Session draft scope changed");
      return reply;
    });
  }

  archive<T>(sessionId: string, archived: boolean, send: (id: string, archived: boolean) => Promise<T>) {
    return this.change(sessionId, () => {
      check(typeof archived === "boolean", "Invalid archive state");
      return send(sessionId, archived);
    });
  }

  delete<T>(sessionId: string, send: (id: string) => Promise<T>) {
    return this.change(sessionId, () => send(sessionId));
  }

  fork<T extends { sessionId: string; mode: Fork["mode"] }>(input: Fork, send: () => Promise<T>) {
    const { sourceSessionId, targetSessionId, mode } = input;
    return this.change(sourceSessionId, async () => {
      if (targetSessionId !== undefined) {
        ordinary(targetSessionId);
        check(targetSessionId !== sourceSessionId, "Invalid Session fork target");
      }
      const reply = await send();
      ordinary(reply.sessionId);
      check(reply.mode === mode && reply.sessionId !== sourceSessionId &&
        (targetSessionId === undefined || reply.sessionId === targetSessionId), "Session fork changed");
      return reply;
    });
  }
}
