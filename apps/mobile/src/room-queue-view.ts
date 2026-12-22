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
    !app.loading.roomOpening &&
    !app.ccRoomCreating &&
    !app.ccModeRequest &&
    !room.observing;
  return { state, room, entries, canControl, canResume: canResumeQueue(state, entries) };
}

type QueueSessionApp = Pick<
  PhoneApp,
  "turnQueue" | "moveQueuedTurn" | "activeSessionId" | "status" | "accountAccessRequired" | "loading"
>;

/** The visible Session's queue, listing every input this device has waiting on it. */
export function sessionQueueView(app: QueueSessionApp, sessionId: string) {
  const state = app.turnQueue;
  if (
    state?.target.kind !== "session" ||
    state.target.sessionId !== sessionId ||
    app.activeSessionId !== sessionId
  )
    return undefined;

  const entries = app.moveQueuedTurn ? state.entries : state.entries.filter((entry) => entry.ownDevice);
  const canControl =
    app.status === "online" && !app.accountAccessRequired && !app.loading.sessionHistory;
  return { state, entries, canControl, canResume: canResumeQueue(state, entries) };
}

/** The Host resumes a stopped or failed queue only while nothing may still be running. */
function canResumeQueue(
  state: MobileTurnQueueState,
  entries: readonly MobileTurnQueueState["entries"][number][],
): boolean {
  return (
    (state.paused === "stopped" || state.paused === "failed") &&
    entries.some((entry) => ["queued", "waiting", "failed"].includes(entry.status)) &&
    !state.entries.some((entry) => entry.status === "uncertain" || entry.status === "dispatching")
  );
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
