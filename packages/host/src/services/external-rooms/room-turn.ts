import type { RoomAgentEvent } from "./room-agent-event.js";
import type { RoomAttachment } from "./room-manager.js";

export type RoomTurnDelivery = "accepted" | "rejected" | "unknown";

export interface RoomTurnInput {
  readonly text: string;
  readonly clientMessageId: string;
  readonly attachments: readonly RoomAttachment[];
}

export interface RoomTurnAuthority {
  authorize?: () => Promise<void>;
  assertCurrent?: () => void;
}

/** One attempt, from its start checks through its order-preserving event sink. */
export interface RoomTurnContext {
  readonly signal: AbortSignal;
  authorize(): Promise<void>;
  /** Call immediately before submitting input to the provider. */
  handoff(threadId?: string): void;
  /**
   * Record the native thread the provider confirmed for a room that had none,
   * after `handoff`. Before the turn is reported accepted it is held and saved
   * together with the accepted input; it is discarded when the delivery is
   * rejected or unknown. Afterwards it is saved only while the same agent and
   * room generation still own the room. A different thread than the room's is
   * refused with `RoomStateChangedError`.
   */
  confirmThread(threadId: string): void;
  /** Full final provider prose only, before room-event rendering and clipping. */
  titleAnswer?(answer: string): void;
  trace?(
    event: Extract<
      import("@cjhyy/code-shell-core").StreamEvent,
      { type: "text_delta" | "tool_use_start" | "tool_result" }
    >,
  ): void;
  emit(event: RoomAgentEvent): void;
}

export class RoomTurnEvents {
  private static readonly maxBytes = 256 * 1024;
  private static readonly maxEvents = 128;
  private readonly events: RoomAgentEvent[] = [];
  private bytes = 0;
  private overflow = false;
  private ended = false;
  private sink?: (event: RoomAgentEvent) => void;

  emit(event: RoomAgentEvent): void {
    if (this.ended) return;
    if (event.type === "exit") return; // Connection lifecycle is owned by the agent.
    if (event.type === "turn_end") this.ended = true;
    if (this.sink) {
      this.sink(event);
      return;
    }
    if (event.type === "turn_end") {
      this.events.push(event);
      return;
    }
    if (this.overflow) return;
    this.bytes += Buffer.byteLength(JSON.stringify(event));
    if (this.bytes > RoomTurnEvents.maxBytes || this.events.length >= RoomTurnEvents.maxEvents) {
      this.overflow = true;
      return;
    }
    this.events.push(event);
  }

  accept(sink: (event: RoomAgentEvent) => void): void {
    this.sink = sink;
    for (const event of this.events.splice(0)) {
      if (event.type === "turn_end") this.reportOverflow(sink);
      sink(event);
    }
    this.reportOverflow(sink);
  }

  abandon(): void {
    this.ended = true;
    this.events.length = 0;
  }

  private reportOverflow(sink: (event: RoomAgentEvent) => void): void {
    if (!this.overflow) return;
    this.overflow = false;
    sink({ type: "error", error: "外部运行时接纳前的输出超出暂存上限，部分输出未记录。" });
  }
}
