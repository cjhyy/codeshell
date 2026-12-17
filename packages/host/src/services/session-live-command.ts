import { sessionItemLimits as limits, type FoldState } from "@cjhyy/code-shell-core/session-v2";

/** Private adapter input for producers that actually stream command output.
 * The native Bash result is a complete item and never enters this path. */
export interface CommandChunk {
  turnId: string;
  itemId: string;
  producer: string;
  offset: number;
  delta: string;
  agentId?: string;
}
type Tail = Omit<CommandChunk, "delta"> & {
  text: string;
  bytes: number;
  next: number;
  high: string;
  suppressed: boolean;
};

function visible(state: FoldState | undefined, chunk: CommandChunk | Tail) {
  const { turnId, itemId, agentId } = chunk;
  const agent = agentId && state?.agents[agentId];
  const turn = state?.turns[turnId];
  const scope = agentId
    ? agent && agent.turnId === turnId && !agent.done && !agent.suppressed && agent.scope
    : turn && !turn.closed && turn.scope;
  return (
    !!scope &&
    Object.values(scope.tools).some(
      (tool) =>
        tool.itemId === itemId &&
        tool.type === "commandExecution" &&
        !tool.hidden &&
        !tool.withheld &&
        !tool.suppressed &&
        !tool.settled,
    )
  );
}
export class CommandTails {
  private pending = new Map<string, Tail>();
  private bytes = 0;
  push({ delta, ...chunk }: CommandChunk) {
    if (!delta) return;
    const { turnId, itemId, producer, agentId, offset } = chunk;
    const key = JSON.stringify([turnId, itemId, producer, agentId]);
    let tail = this.pending.get(key);
    if (!tail) {
      if (this.pending.size >= limits.pendingRequests || offset !== 0)
        throw Error("Command stream gap");
      tail = { ...chunk, text: "", bytes: 0, next: 0, high: "", suppressed: false };
      this.pending.set(key, tail);
    }
    if (offset !== tail.next) throw Error("Command stream gap");
    tail.next += delta.length;
    const text = tail.high + delta;
    const end = text.charCodeAt(text.length - 1);
    tail.high = end >= 0xd800 && end <= 0xdbff ? text.slice(-1) : "";
    const content = text.slice(0, text.length - tail.high.length);
    const size = Buffer.byteLength(content);
    const room = limits.liveOutputBytes - tail.bytes;
    tail.bytes += size;
    if (size > room) tail.suppressed = true;
    if (room <= 0) return;
    let prefix = content;
    if (size > room) {
      let used = 0,
        units = 0;
      for (const c of content) {
        used += Buffer.byteLength(c);
        if (used > room) break;
        units += c.length;
      }
      prefix = content.slice(0, units);
    }
    this.bytes += Buffer.byteLength(prefix);
    if (this.bytes > limits.pageBytes) throw Error("Command buffer full");
    tail.text += prefix;
  }
  drain(state: FoldState | undefined, send: (tail: Tail) => void) {
    for (const [key, tail] of this.pending) {
      if (!visible(state, tail)) {
        this.pending.delete(key);
        continue;
      }
      if (tail.text || tail.suppressed) send(tail);
      tail.offset = tail.next - tail.high.length;
      tail.text = "";
      tail.suppressed = false;
    }
    this.bytes = 0;
  }
}
