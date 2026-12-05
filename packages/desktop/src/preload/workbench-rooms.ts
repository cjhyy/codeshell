import type { IpcRenderer } from "electron";
import type { CodeshellApi } from "./types.js";
import type { DesktopHostClient } from "./desktop-host-client.js";
import type {
  RoomTranscriptSource,
  RoomTranscriptSubscribe,
  WorkbenchRoomEdits,
  WorkbenchRoomReads,
} from "../shared/workbench-rooms.js";

type TranscriptRecovery = Parameters<CodeshellApi["ccRoom"]["onTranscriptRecovery"]>[0];
type Observation = { input: RoomTranscriptSubscribe; confirmed: boolean };

export function createWorkbenchRooms(ipc: Pick<IpcRenderer, "invoke">, host?: DesktopHostClient) {
  const links = new Map<string, RoomTranscriptSource>();
  const observations = new Map<string, Observation>();
  const recoveryListeners = new Set<TranscriptRecovery>();
  const resumedListeners = new Set<(roomId: string) => void>();
  let generation = 0;
  let documentGeneration: number | undefined;
  function forgetTranscript(roomId: string) {
    links.delete(roomId);
    observations.delete(roomId);
  }

  host?.subscribe((status) => {
    const current = ++generation;
    if (status !== "ready") return;
    for (const [roomId, view] of observations) {
      if (!view.confirmed) continue;
      void host
        .writeWorkbench(
          "rooms/subscribeTranscript",
          { ...view.input, recoverySource: links.get(roomId) },
          async () => {
            throw Error("Transcript observation requires the current Host");
          },
        )
        .then((snapshot) => {
          if (!snapshot.active) throw Error("Transcript subscription is inactive");
          if (generation !== current || observations.get(roomId) !== view) return;
          for (const notify of resumedListeners) {
            try {
              notify(roomId);
            } catch {
              /* One view may have unmounted while another is still following. */
            }
          }
        })
        .catch((error) => {
          if (generation !== current || observations.get(roomId) !== view) return;
          forgetTranscript(roomId);
          const message = error instanceof Error ? error.message : String(error);
          for (const notify of recoveryListeners) notify({ roomId, message });
        });
    }
  });

  function read<K extends keyof WorkbenchRoomReads>(
    method: K,
    params: WorkbenchRoomReads[K]["params"],
    legacy: () => Promise<WorkbenchRoomReads[K]["result"]>,
  ) {
    return host ? host.readBusiness(method, params, legacy) : legacy();
  }
  function write<K extends keyof WorkbenchRoomEdits>(
    method: K,
    params: WorkbenchRoomEdits[K]["input"],
    legacy: () => Promise<WorkbenchRoomEdits[K]["result"]>,
  ) {
    return host ? host.writeWorkbench(method, params, legacy) : legacy();
  }
  const legacyHistory = (roomId: string, request: unknown) =>
    ipc.invoke("ccRoom:roomHistory", roomId, request);
  return {
    forgetTranscript,
    setDocumentGeneration(next: number) {
      if (documentGeneration !== undefined && documentGeneration !== next) {
        observations.clear();
        links.clear();
      }
      documentGeneration = next;
    },
    onTranscriptRecovery(cb: TranscriptRecovery) {
      recoveryListeners.add(cb);
      return () => {
        recoveryListeners.delete(cb);
      };
    },
    onTranscriptResumed(cb: (roomId: string) => void) {
      resumedListeners.add(cb);
      return () => {
        resumedListeners.delete(cb);
      };
    },
    rooms: {
      list: () => read("rooms/list", {}, () => ipc.invoke("rooms:list")),
      create: (input: WorkbenchRoomEdits["rooms/create"]["input"]) =>
        write("rooms/create", input, () => ipc.invoke("rooms:create", input)),
      close: (roomId: string) =>
        write("rooms/close", { roomId }, () => ipc.invoke("rooms:close", roomId)),
      open: (roomId: string) =>
        write("rooms/open", { roomId }, () => ipc.invoke("rooms:open", roomId)),
      send: (roomId: string, text: string) =>
        write("rooms/send", { roomId, text }, () => ipc.invoke("rooms:send", roomId, text)),
      history: (roomId: string, sinceSeq?: number) =>
        read("rooms/messages", { roomId, sinceSeq }, () =>
          ipc.invoke("rooms:history", roomId, sinceSeq),
        ),
    } satisfies Pick<
      CodeshellApi["rooms"],
      "list" | "create" | "open" | "close" | "send" | "history"
    >,
    ccRoom: {
      closeSession: (roomId: string) =>
        write("rooms/end", { roomId }, () => ipc.invoke("ccRoom:closeSession", roomId)),
      settingsState: (roomId: string) =>
        read("rooms/settings", { roomId }, () => ipc.invoke("ccRoom:settingsState", roomId)),
      send: (roomId: string, text: string) =>
        write("rooms/send", { roomId, text }, () => ipc.invoke("ccRoom:send", roomId, text)),
      respondApproval: (roomId: string, requestId: string, decision: unknown) =>
        write("rooms/respond", { roomId, requestId, decision }, () =>
          ipc.invoke("ccRoom:respondApproval", roomId, requestId, decision),
        ),
      openSession: (
        ...[sessionId, cwd, mode, kind, settings]: Parameters<CodeshellApi["ccRoom"]["openSession"]>
      ) =>
        write("rooms/openSession", { sessionId, cwd, mode, kind, settings }, () =>
          ipc.invoke("ccRoom:openSession", sessionId, cwd, mode, kind, settings),
        ),
      async openLinkedSession(sessionId, cwd, kind, source) {
        const result = await write(
          "rooms/openLinkedSession",
          { sessionId, cwd, kind, source },
          () => ipc.invoke("ccRoom:openLinkedSession", sessionId, cwd, kind, source),
        );
        if (source) links.set(result.roomId, source);
        return result;
      },
      async subscribeTranscript(roomId, cwd, sessionId, kind, limit) {
        const input = { roomId, cwd, sessionId, kind, limit };
        const view: Observation = { input, confirmed: false };
        observations.set(roomId, view);
        try {
          let legacy = false;
          const result = await write("rooms/subscribeTranscript", input, () => {
            legacy = true;
            return ipc.invoke("ccRoom:subscribeTranscript", roomId, cwd, sessionId, kind, limit);
          });
          view.confirmed = !legacy && result.active;
          return result;
        } finally {
          if (!view.confirmed && observations.get(roomId) === view) observations.delete(roomId);
        }
      },
      unsubscribeTranscript(roomId) {
        observations.delete(roomId);
        return write("rooms/unsubscribeTranscript", { roomId }, () =>
          ipc.invoke("ccRoom:unsubscribeTranscript", roomId),
        );
      },
      takeOverLinkedSession: (
        ...[roomId, sessionId, cwd, kind]: Parameters<
          CodeshellApi["ccRoom"]["takeOverLinkedSession"]
        >
      ) =>
        write("rooms/takeOverLinkedSession", { roomId, sessionId, cwd, kind }, () =>
          ipc.invoke("ccRoom:takeOverLinkedSession", roomId, sessionId, cwd, kind),
        ),
      roomHistory: (roomId: string, sinceSeq?: number) =>
        read("rooms/messages", { roomId, sinceSeq }, () => legacyHistory(roomId, sinceSeq)),
      roomHistoryPage: (
        roomId: string,
        request: WorkbenchRoomReads["rooms/historyPage"]["params"]["request"],
      ) => read("rooms/historyPage", { roomId, request }, () => legacyHistory(roomId, request)),
    } satisfies Pick<
      CodeshellApi["ccRoom"],
      | "settingsState"
      | "closeSession"
      | "openSession"
      | "openLinkedSession"
      | "subscribeTranscript"
      | "unsubscribeTranscript"
      | "send"
      | "respondApproval"
      | "roomHistory"
      | "roomHistoryPage"
      | "takeOverLinkedSession"
    >,
  };
}
