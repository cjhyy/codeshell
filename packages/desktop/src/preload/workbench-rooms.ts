import type { CodeshellApi } from "./types.js";
import type { DesktopHostClient } from "./desktop-host-client.js";
import type {
  RoomTranscriptSource,
  RoomTranscriptSubscribe,
  WorkbenchRoomEdits,
  WorkbenchRoomReads,
} from "../shared/workbench-rooms.js";

type Observation = { input: RoomTranscriptSubscribe; confirmed: boolean };

export function createWorkbenchRooms(host?: DesktopHostClient) {
  const links = new Map<string, RoomTranscriptSource>();
  const observations = new Map<string, Observation>();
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
        })
        .catch(() => {
          // The view reads the room Session from the Host; a lost follow only stops new records.
          if (generation !== current || observations.get(roomId) !== view) return;
          forgetTranscript(roomId);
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
    rooms: {
      list: () => read("rooms/list", {}),
      create: (input: WorkbenchRoomEdits["rooms/create"]["input"]) => write("rooms/create", input),
      close: (roomId: string) => write("rooms/close", { roomId }),
      open: (roomId: string) => write("rooms/open", { roomId }),
      send,
    } satisfies Pick<CodeshellApi["rooms"], "list" | "create" | "open" | "close" | "send">,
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
      | "takeOverLinkedSession"
    >,
  };
}
