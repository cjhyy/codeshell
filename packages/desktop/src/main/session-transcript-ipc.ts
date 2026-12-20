import type { IpcMain } from "electron";
import { listDiskSessions } from "@cjhyy/code-shell-server/storage";
import { assertDesktopSessionId, rendererDiskSessionQuery } from "../shared/disk-session-query.js";
import { getSessionTranscript } from "./transcript-reader.js";

/** Session history reads stay together, with injected storage readers for IPC validation tests. */
export function registerSessionTranscriptIpc(
  ipcMain: Pick<IpcMain, "handle">,
  readers: {
    listDiskSessions?: typeof listDiskSessions;
  } = {},
): void {
  ipcMain.handle("sessions:listDisk", async (_e, opts: unknown) =>
    (readers.listDiskSessions ?? listDiskSessions)(rendererDiskSessionQuery(opts)),
  );
  ipcMain.handle("sessions:transcript", async (_event, sessionId: string) => {
    assertDesktopSessionId(sessionId);
    return getSessionTranscript(sessionId);
  });
}
