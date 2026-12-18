import { desktopHostRoutes, type DesktopHostClient } from "./desktop-host-client";
import type { IpcRenderer, IpcRendererEvent } from "electron";
import type {
  OutputHistoryRecoveryAcceptance,
  OutputHistoryRecoveryPlan,
  OutputHistoryRecoveryResult,
} from "@cjhyy/code-shell-core";

export interface SessionOutputRecoveryApi {
  onSessionOutputHistoryReset?(listener: (sessionId: string) => void): () => void;
  getSessionOutputRecoveryStatus?(
    sessionId: string,
  ): Promise<{ projectId: string | null; incomplete: boolean; historicalGap: boolean }>;
  getSessionOutputRecoveryPlan?(sessionId: string): Promise<OutputHistoryRecoveryPlan>;
  applySessionOutputRecovery?(
    sessionId: string,
    acceptance: OutputHistoryRecoveryAcceptance,
  ): Promise<OutputHistoryRecoveryResult>;
}

/** `sessionId` reads one Session's catalog row (e.g. its model) under the same visibility rules. */
export interface DiskSessionListOptions {
  limit?: number;
  cursor?: string;
  parentSessionId?: string;
  sessionId?: string;
}

/** Original session history stays behind the same validated Main IPC routes. */
export function createSessionTranscriptApi(
  ipc: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
  host?: DesktopHostClient,
) {
  const recoveryPlan = (input: string | { sessionId: string; read: "status" }) =>
    ipc.invoke("sessions:outputRecoveryPlan", input);
  const readIpc = (opts: DiskSessionListOptions = {}) => ipc.invoke("sessions:listDisk", opts);
  return {
    onSessionOutputHistoryReset(listener: (sessionId: string) => void) {
      const handler = (_event: IpcRendererEvent, payload: { sessionId?: unknown }) => {
        if (typeof payload?.sessionId === "string") listener(payload.sessionId);
      };
      ipc.on("sessions:outputHistoryReset", handler);
      return () => ipc.removeListener("sessions:outputHistoryReset", handler);
    },
    getSessionOutputRecoveryStatus: (sessionId: string) =>
      recoveryPlan({ sessionId, read: "status" }),
    getSessionOutputRecoveryPlan: (sessionId: string) => recoveryPlan(sessionId),
    applySessionOutputRecovery: (sessionId: string, acceptance: OutputHistoryRecoveryAcceptance) =>
      ipc.invoke("sessions:outputRecoveryApply", sessionId, acceptance),
    getSessionTranscript: (sessionId: string) => ipc.invoke("sessions:transcript", sessionId),
    getSessionOutputJournal: (
      sessionId: string,
      options?: import("@cjhyy/code-shell-core/internal").OutputJournalOptions,
    ) => ipc.invoke("sessions:outputJournal", sessionId, options),
    getSessionTranscriptPage: (sessionId: string, options?: { maxBytes?: number }) =>
      ipc.invoke("sessions:transcriptPage", sessionId, options),
    listDiskSessions:
      host && desktopHostRoutes.diskSessions === "host"
        ? (opts: DiskSessionListOptions = {}) => host.listDiskSessions(opts, readIpc)
        : readIpc,
    /** Long-disconnect fallback after the live snapshot has evicted older events. */
    getSessionRawEvents: (sessionId: string, sinceId?: string) =>
      ipc.invoke("sessions:rawEvents", sessionId, sinceId),
  };
}
