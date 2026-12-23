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
  return {
    state,
    room,
    entries,
    canControl,
    canResume: canResumeQueue(state, entries),
    unproven: state.entries.some((entry) => entry.status === "uncertain"),
  };
}

type QueueSessionApp = Pick<
  PhoneApp,
  "turnQueue" | "moveQueuedTurn" | "activeSessionId" | "status" | "accountAccessRequired" | "loading"
> & { workSessionRead?: { selection?: NonNullable<PhoneApp["workSessionRead"]>["selection"] } };

/**
 * Queued inputs whose copy in the transcript is the one to show. The Host marks
 * an item unconfirmed while it is being submitted; it leaves the queue here once
 * its message is being sent or is part of a turn. An unproven one stays in the
 * queue, which has its controls.
 */
function shownInTranscript(app: QueueSessionApp, sessionId: string): ReadonlySet<string> {
  const selection = app.workSessionRead?.selection;
  if (selection?.sessionId !== sessionId || !selection.session) return new Set();
  const { optimistic, visibleItems } = selection.session;
  return new Set([
    ...optimistic.flatMap((input) =>
      input.status === "sending" || input.status === "accepted" ? [input.clientMessageId] : [],
    ),
    ...visibleItems.flatMap((item) =>
      item.type === "userMessage" && item.clientMessageId ? [item.clientMessageId] : [],
    ),
  ]);
}

/** The visible Session's queue, listing every input this device has waiting on it. */
export function sessionQueueView(app: QueueSessionApp, sessionId: string) {
  const state = app.turnQueue;
  if (
    state?.target.kind !== "session" ||
    state.target.sessionId !== sessionId ||
    app.activeSessionId !== sessionId
  )
    return undefined;

  const shown = shownInTranscript(app, sessionId);
  const leaving = (entry: (typeof state.entries)[number]) =>
    entry.status === "uncertain" && shown.has(entry.clientMessageId);
  const entries = state.entries.filter(
    (entry) => (app.moveQueuedTurn || entry.ownDevice) && !leaving(entry),
  );
  const canControl =
    app.status === "online" && !app.accountAccessRequired && !app.loading.sessionHistory;
  return {
    state,
    entries,
    canControl,
    canResume: canResumeQueue(state, entries),
    unproven: state.entries.some((entry) => entry.status === "uncertain" && !leaving(entry)),
  };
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
