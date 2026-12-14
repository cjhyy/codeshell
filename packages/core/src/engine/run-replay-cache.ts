import type { SessionBundle } from "../session/session-manager.js";
import type { Message } from "../types.js";

function replayHead(session: SessionBundle): string | undefined {
  return session.transcript.findLastEvent((event) => event.type !== "run_result")?.id;
}

/** A compacted projection belongs to the run and transcript prefix that produced it. */
export class RunReplayCache extends Map<string, Message[]> {
  private readonly owners = new WeakMap<Message[], { runId?: string; head?: string }>();

  remember(session: SessionBundle, messages: Message[]): void {
    this.owners.set(messages, { runId: session.state.runId, head: replayHead(session) });
    this.set(session.state.sessionId, messages);
  }

  read(session: SessionBundle): Message[] | undefined {
    const id = session.state.sessionId;
    const messages = this.get(id);
    const owner = messages && this.owners.get(messages);
    if (owner && owner.runId === session.state.runId && owner.head === replayHead(session)) {
      return messages;
    }
    this.delete(id);
  }
}
