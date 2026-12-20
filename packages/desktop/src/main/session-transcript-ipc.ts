import type { IpcMain } from "electron";
import { listDiskSessions } from "@cjhyy/code-shell-server/storage";
import { assertDesktopSessionId, rendererDiskSessionQuery } from "../shared/disk-session-query.js";
import { getSessionEvents } from "./rawTranscript.js";
import { getSessionTranscript } from "./transcript-reader.js";

/** Session history reads stay together, with injected storage readers for IPC validation tests. */
export function registerSessionTranscriptIpc(
  ipcMain: Pick<IpcMain, "handle">,
  readers: {
    listDiskSessions?: typeof listDiskSessions;
    getSessionEvents?: typeof getSessionEvents;
  } = {},
): void {
  ipcMain.handle("sessions:listDisk", async (_e, opts: unknown) =>
    (readers.listDiskSessions ?? listDiskSessions)(rendererDiskSessionQuery(opts)),
  );
  ipcMain.handle("sessions:rawEvents", async (_e, sessionId: string, sinceId?: string) => {
    assertDesktopSessionId(sessionId);
    if (
      sinceId !== undefined &&
      (typeof sinceId !== "string" || sinceId.length > 512 || sinceId.includes("\0"))
    ) {
      throw new Error("invalid transcript cursor");
    }
    return (readers.getSessionEvents ?? getSessionEvents)(
      sessionId,
      typeof sinceId === "string" ? sinceId : undefined,
    );
  });
  ipcMain.handle("sessions:transcript", async (_event, sessionId: string) => {
    assertDesktopSessionId(sessionId);
    return getSessionTranscript(sessionId);
  });
}
