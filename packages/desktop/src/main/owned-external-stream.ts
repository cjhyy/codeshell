import type { SessionSnapshotStore, SnapshotEntry } from "./SessionSnapshotStore.js";

export interface OwnedExternalStreamEntry extends SnapshotEntry {
  sessionId: string;
  epoch: string;
  /** The Desktop window showing the Session, if any. */
  ownerWebContentsId?: number;
}

/** Committed external-runtime events, with or without an owner window (AgentBridge). */
export interface ExternalSessionStreamListener {
  event(sessionId: string, event: unknown, queuedAtTerminal?: number): void;
  /** The Session's runtime was released: a run it left open will never close. */
  released(sessionId: string): void;
}

interface OwnedExternalStreamPublication extends SnapshotEntry {
  sessionId: string;
  epoch: string;
  ownerWebContentsId?: number;
}

interface StreamWindow {
  isDestroyed(): boolean;
  webContents: { id: number; send(channel: string, payload: unknown): void };
}

/** Append once to Main recovery state, then aim live output at its exact owner. */
export function publishOwnedExternalStream(
  snapshots: SessionSnapshotStore,
  windows: Iterable<StreamWindow>,
  ownerId: number | undefined,
  sessionId: string,
  event: unknown,
): OwnedExternalStreamPublication | undefined {
  let entry: SnapshotEntry;
  try {
    entry = snapshots.append(sessionId, event);
  } catch {
    return undefined;
  } // Never let Host proof I/O escape into Engine.onStream.
  const owner = [...windows].find(
    (window) => !window.isDestroyed() && window.webContents.id === ownerId,
  );
  try {
    owner?.webContents.send("agent:streamEvent", {
      sessionId,
      event,
      seq: entry.seq,
      epoch: snapshots.epoch,
    });
  } catch {
    /* Committed output remains recoverable if its owner remounts. */
  }
  return {
    ...entry,
    sessionId,
    epoch: snapshots.epoch,
    ...(owner && ownerId !== undefined ? { ownerWebContentsId: ownerId } : {}),
  };
}
