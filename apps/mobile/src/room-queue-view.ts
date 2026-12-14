import type { MobileTurnQueueState } from "@cjhyy/code-shell-core";
import type { PhoneApp } from "./demo-app";

type QueueRoomApp = Pick<
  PhoneApp,
  | "turnQueue"
  | "activeRoom"
  | "activeRoomId"
  | "status"
  | "accountAccessRequired"
  | "loading"
  | "ccRoomCreating"
  | "ccModeRequest"
>;

export function roomQueueView(app: QueueRoomApp, roomId: string) {
  const state = app.turnQueue;
  const room = app.activeRoom;
  if (
    state?.target.kind !== "room" ||
    state.target.roomId !== roomId ||
    app.activeRoomId !== roomId ||
    room?.id !== roomId
  )
    return undefined;

  const entries = state.entries.filter((entry) => entry.ownDevice);
  const canControl =
    app.status === "online" &&
    !app.accountAccessRequired &&
    !app.loading.roomHistory &&
    !app.ccRoomCreating &&
    !app.ccModeRequest &&
    !room.observing;
  const canResume =
    (state.paused === "stopped" || state.paused === "failed") &&
    entries.some((entry) => ["queued", "waiting", "failed"].includes(entry.status)) &&
    !state.entries.some((entry) => entry.status === "uncertain" || entry.status === "dispatching");

  return { state, room, entries, canControl, canResume };
}

export function roomQueueStamp(state: MobileTurnQueueState): string {
  return JSON.stringify([state.target, state.epoch, state.revision]);
}

/** A handler belongs only to the page render which mounted this frame. */
export class RoomQueueFrame {
  private visible = false;

  constructor(private readonly writable: boolean) {}

  mount(): () => void {
    this.visible = true;
    return () => {
      this.visible = false;
    };
  }

  canRun(): boolean {
    return this.visible && this.writable;
  }
}
