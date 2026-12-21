import { SessionManager } from "@cjhyy/code-shell-core";
import { readOutputJournal } from "@cjhyy/code-shell-core/internal";
import { RoomSessionJournal } from "./room-journal.js";

/** A real writer per fixture room, read back through its persisted frames. */
export function roomLogs(root: string) {
  const logs = new Map<string, RoomSessionJournal>();
  function journal(id: string) {
    if (!logs.has(id)) {
      const sessionId = "room-" + id;
      new SessionManager(root).create(root, "/synthetic/project", "fixture", sessionId);
      logs.set(
        id,
        new RoomSessionJournal({
          root,
          sessionId,
          publish() {},
          failed: (error) => {
            throw error;
          },
        }),
      );
    }
    return logs.get(id)!;
  }
  function read(id: string) {
    logs.get(id)?.flush();
    if (!logs.has(id)) return [];
    return readOutputJournal(root, "room-" + id).frames.flatMap((frame) =>
      frame.event ? [frame.event] : [],
    );
  }
  return { journal, read };
}
