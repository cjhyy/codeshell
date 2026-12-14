import type { MobileClientEvent, MobileTurnQueueState } from "@cjhyy/code-shell-core";

type RoomQueueAction =
  | { type: "queue.resume" }
  | { type: "queue.cancel" | "queue.retry"; entryId: string };
type QueueStamp = Pick<MobileTurnQueueState, "epoch" | "revision">;
type Invocation = QueueStamp & { roomId: string; action: RoomQueueAction; sent: boolean };
let invocation: Invocation | undefined;

/**
 * The legacy callback resolves the current target at call time. Scope this
 * synchronous call to the room snapshot that actually supplied the button.
 */
export function invokeRoomQueueControl(
  state: MobileTurnQueueState,
  action: RoomQueueAction,
  invoke: () => void,
): boolean {
  if (state.target.kind !== "room") return false;
  const parent = invocation;
  const current = {
    roomId: state.target.roomId,
    epoch: state.epoch,
    revision: state.revision,
    action,
    sent: false,
  };
  invocation = current;
  try {
    invoke();
    return current.sent;
  } finally {
    invocation = parent;
  }
}

/** Queue state observed on this authenticated socket, before React processes it. */
export class RoomQueueControlFence {
  private readonly rooms = new Map<string, QueueStamp & { retiredEpochs: string[] }>();
  private syncedRoomId: string | undefined;

  reset(): void {
    this.rooms.clear();
    this.syncedRoomId = undefined;
  }

  observe({ target, epoch, revision }: MobileTurnQueueState): boolean {
    if (target?.kind !== "room") return true;
    if (!Number.isSafeInteger(revision) || typeof epoch !== "string") return false;
    const previous = this.rooms.get(target.roomId);
    if (previous?.epoch === epoch && previous.revision > revision) return false;
    const retiredEpochs = previous?.retiredEpochs ?? [];
    if (retiredEpochs.includes(epoch)) return false;
    if (previous && previous.epoch !== epoch) retiredEpochs.push(previous.epoch);
    this.rooms.delete(target.roomId);
    this.rooms.set(target.roomId, { epoch, revision, retiredEpochs: retiredEpochs.slice(-16) });
    if (this.rooms.size > 128) {
      const oldest = this.rooms.keys();
      const roomId = oldest.next().value!;
      this.rooms.delete(roomId === this.syncedRoomId ? oldest.next().value! : roomId);
    }
    return true;
  }

  send(event: MobileClientEvent, send: () => boolean): boolean {
    const scope = invocation;
    if (!scope) {
      const sent = send();
      if (sent) {
        // Room selection and reconnect request a snapshot for the visible room.
        if (event.type === "queue.sync" && event.target.kind === "room")
          this.syncedRoomId = event.target.roomId;
        else if (event.type === "ccRoom.unsubscribeTranscript" && event.roomId === this.syncedRoomId)
          this.syncedRoomId = undefined;
      }
      return sent;
    }
    const current = this.rooms.get(scope.roomId);
    if (
      scope.sent ||
      event.type !== scope.action.type ||
      event.target.kind !== "room" ||
      event.target.roomId !== scope.roomId ||
      ("entryId" in scope.action &&
        (!("entryId" in event) || event.entryId !== scope.action.entryId)) ||
      current?.epoch !== scope.epoch ||
      current.revision !== scope.revision
    ) {
      // The caller reports the stale room control locally. Keep the shared
      // callback from showing an unrelated socket-offline notice.
      return true;
    }
    scope.sent = send();
    return scope.sent;
  }
}
