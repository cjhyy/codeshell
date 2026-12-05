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

export function createWorkbenchRooms(host?: DesktopHostClient) {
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
        .writeWorkbench("rooms/subscribeTranscript", {
          ...view.input,
          recoverySource: links.get(roomId),
        })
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

  const unavailable = () =>
    Promise.reject(new Error("Room operation was not sent: workbench Host is unavailable."));
  function read<K extends keyof WorkbenchRoomReads>(
    method: K,
    params: WorkbenchRoomReads[K]["params"],
  ) {
    return host ? host.readBusiness(method, params) : unavailable();
  }
  function write<K extends keyof WorkbenchRoomEdits>(
    method: K,
    params: WorkbenchRoomEdits[K]["input"],
  ) {
    return host ? host.writeWorkbench(method, params) : unavailable();
  }
  const history = (roomId: string, sinceSeq?: number) =>
    read("rooms/messages", { roomId, sinceSeq });
  const send = (roomId: string, text: string) => write("rooms/send", { roomId, text });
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
      list: () => read("rooms/list", {}),
      create: (input: WorkbenchRoomEdits["rooms/create"]["input"]) => write("rooms/create", input),
      close: (roomId: string) => write("rooms/close", { roomId }),
      open: (roomId: string) => write("rooms/open", { roomId }),
      send,
      history,
    } satisfies Pick<
      CodeshellApi["rooms"],
      "list" | "create" | "open" | "close" | "send" | "history"
    >,
    ccRoom: {
      closeSession: (roomId: string) => write("rooms/end", { roomId }),
      settingsState: (roomId: string) => read("rooms/settings", { roomId }),
      send,
      respondApproval: (roomId: string, requestId: string, decision: unknown) =>
        write("rooms/respond", { roomId, requestId, decision }),
      openSession: (
        ...[sessionId, cwd, mode, kind, settings]: Parameters<CodeshellApi["ccRoom"]["openSession"]>
      ) => write("rooms/openSession", { sessionId, cwd, mode, kind, settings }),
      async openLinkedSession(sessionId, cwd, kind, source) {
        const result = await write("rooms/openLinkedSession", { sessionId, cwd, kind, source });
        if (source) links.set(result.roomId, source);
        return result;
      },
      async subscribeTranscript(roomId, cwd, sessionId, kind, limit) {
        const input = { roomId, cwd, sessionId, kind, limit };
        const view: Observation = { input, confirmed: false };
        observations.set(roomId, view);
        try {
          const result = await write("rooms/subscribeTranscript", input);
          view.confirmed = result.active;
          return result;
        } finally {
          if (!view.confirmed && observations.get(roomId) === view) observations.delete(roomId);
        }
      },
      unsubscribeTranscript(roomId) {
        observations.delete(roomId);
        return write("rooms/unsubscribeTranscript", { roomId });
      },
      takeOverLinkedSession: (
        ...[roomId, sessionId, cwd, kind]: Parameters<
          CodeshellApi["ccRoom"]["takeOverLinkedSession"]
        >
      ) => write("rooms/takeOverLinkedSession", { roomId, sessionId, cwd, kind }),
      roomHistory: history,
      roomHistoryPage: (
        roomId: string,
        request: WorkbenchRoomReads["rooms/historyPage"]["params"]["request"],
      ) => read("rooms/historyPage", { roomId, request }),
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
