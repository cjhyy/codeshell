import { hostRuntimePath } from "../runtime-path.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { sessionsRoot } from "@cjhyy/code-shell-core";
import type { ClaimedMobileUpload } from "@cjhyy/code-shell-server/mobile-remote";
import type { ActivityHistoryWorker } from "../../main/activity-history-worker-client.js";
import { RoomObservers } from "../../main/desktop-host/room-observers.js";
import type { AuthenticatedRoomPhoneEvent } from "./phone-contracts.js";
import type { ExternalRuntimeModelEntry } from "../../shared/external-runtime-models.js";
import type { ReadCcRoom } from "../../shared/cc-room-reads.js";
import type { DesktopHostIdentity } from "../../shared/desktop-host-protocol.js";
import type { RoomHistoryRequest } from "@cjhyy/code-shell-host/external-rooms";
import type { PrivateHostPeer } from "../native-peer.js";
import { roomPhoneActions } from "./phone.js";
import { createOwnedRooms } from "./runtime.js";
import { RoomSessionJournal } from "./room-journal.js";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import { desktopCodexThreadWriter } from "../composition/codex-thread-writer.js";
import { workbenchRoomActions, type WorkbenchRoomCall } from "./workbench.js";

export interface RoomHostSources {
  beforeTurn?(sessionId: string): Promise<void>;
  creation?: Pick<import("../../main/desktop-host/session-creation.js").SessionCreation, "room" | "failed">;
  titles?: Pick<import("../../main/desktop-host/session-title.js").SessionTitles, "roomAccepted">;
  createAgent?: Parameters<typeof createOwnedRooms>[0]["createAgent"];
  codexRoomLaunch?: Parameters<typeof createOwnedRooms>[0]["codexRoomLaunch"];
  claudeRoomLaunch?: Parameters<typeof createOwnedRooms>[0]["claudeRoomLaunch"];
  launchRoomProcess?: Parameters<typeof createOwnedRooms>[0]["launchRoomProcess"];
  history: Pick<ActivityHistoryWorker, "roomHistory">;
  read: (signal: AbortSignal) => ReadCcRoom;
  models(): Promise<ExternalRuntimeModelEntry[]>;
  /** Live publication of a room Session's journaled output. */
  output?(sessionId: string, event: StreamEvent): void;
}
export function hostedRooms(peer: () => PrivateHostPeer, data: string, sources: RoomHostSources) {
  const running = new AsyncLocalStorage<{
    signal: AbortSignal;
    creation?: Promise<unknown>;
    workbench?: { caller: DesktopHostIdentity; action: WorkbenchRoomCall };
  }>();
  const life = new AbortController();
  const observations = new RoomObservers();
  const documents = new WeakSet<AbortSignal>();
  const currentSignal = () => running.getStore()?.signal ?? life.signal;
  // One writer per room Session: its driver and its transcript follower share it.
  const journals = new Map<string, RoomSessionJournal>();
  const roomJournal = (roomId: string) => {
    let journal = journals.get(roomId);
    if (!journal)
      journals.set(
        roomId,
        (journal = new RoomSessionJournal({
          root: sessionsRoot(),
          sessionId: "room-" + roomId,
          publish: (event) => sources.output?.("room-" + roomId, event),
          failed: (error) => console.warn("[Rooms] Session output unavailable", error),
        })),
      );
    return journal;
  };
  const owned = createOwnedRooms({
    directory: join(data, "mobile-remote"),
    sessions: sessionsRoot(),
    createAgent: sources.createAgent,
    beforeTurn: sources.beforeTurn && (async (room) => {
      await running.getStore()?.creation;
      currentSignal().throwIfAborted();
      await sources.beforeTurn!("room-" + room.id);
      currentSignal().throwIfAborted();
    }),
    onRoomCreated(room) {
      const scope = running.getStore();
      if (!sources.creation || !scope) return;
      const pending = sources.creation.room(room);
      void pending.catch(sources.creation.failed);
      scope.creation = pending;
    },
    onTurnAccepted(...args) {
      try {
        return sources.titles?.roomAccepted(...args);
      } catch (error) {
        console.warn("[Rooms] Title source unavailable", error);
        return undefined;
      }
    },
    codexRoomLaunch: sources.codexRoomLaunch,
    claudeRoomLaunch: sources.claudeRoomLaunch,
    ...(sources.output && { journal: roomJournal }),
    codexThreadWriter: desktopCodexThreadWriter,
    launchRoomProcess: sources.launchRoomProcess,
    externalRuntimeModels: sources.models,
    confirm(approval, _requester, signal) {
      const view = running.getStore()?.workbench;
      if (view?.action.op !== "openSession")
        throw Error("Room confirmation no longer belongs to a window");
      return peer().call(
        "rooms/confirmWorkbench",
        { caller: view.caller, action: view.action, approval },
        AbortSignal.any([signal, currentSignal()]),
      );
    },
    emit(event) {
      if (event.type === "room.closed") {
        observations.ended(event.roomId);
        desktop.forgetRoom(event.roomId);
      }
      if (event.type === "room.message") phone.observed(event.roomId, event.msg);
      peer().notify("rooms/event", event);
    },
  });
  const command = <T>(scope: NonNullable<ReturnType<typeof running.getStore>>, run: () => T) =>
    running.run(scope, async () => {
      try {
        return await run();
      } finally {
        await scope.creation;
      }
    });
  const history = {
    getMessages: (roomId: string, sinceSeq = 0) =>
      sources.history.roomHistory("rooms/messages", {
        rootIdentity: owned.manager.rootIdentity,
        roomId,
        sinceSeq,
      }),
    getHistoryPage: (roomId: string, request: RoomHistoryRequest = {}) =>
      sources.history.roomHistory("rooms/historyPage", {
        rootIdentity: owned.manager.rootIdentity,
        roomId,
        request,
      }),
  };
  const desktop = workbenchRoomActions(owned, () => {
    const view = running.getStore()?.workbench;
    if (view?.action.op !== "linked" && view?.action.op !== "subscribe")
      throw Error("No transcript observation request");
    return peer().call("rooms/backgroundWorkbench", { caller: view.caller }, currentSignal());
  });
  const upload = (action: string, device: string, id: string, claimId?: string) =>
    peer().call<void>("rooms/upload", { action, device, id, claimId });
  const phone = roomPhoneActions(owned, {
    authorize: (device, viewer) => peer().call("rooms/authorize", { device, viewer }, life.signal),
    send: (scope, id, event) => peer().notify("rooms/reply", { scope, id, event }),
    uploads: {
      claim: (device, id) =>
        peer().call<ClaimedMobileUpload>("rooms/upload", { action: "claim", device, id }),
      release: (device, id, claim) => upload("release", device, id, claim),
      retain: (device, id) => upload("retain", device, id),
      discard: (device, id) => upload("discard", device, id),
    },
    settle: async (device, claims, action) => {
      await Promise.all(claims.map((c) => upload(action, device, c.uploadId, c.claimId)));
    },
    projects: (device) => peer().call("rooms/projects", { device }, currentSignal()),
    history,
    read: (method, input) => sources.read(currentSignal())(method, input),
  });
  try {
    owned.manager.pruneStaleRooms(14 * 24 * 60 * 60 * 1000);
  } catch {
    /* A locked room is retained. */
  }
  return {
    history,
    directoryState(id: string) {
      const room = owned.manager.getRoom(id);
      if (!room) return;
      return {
        link: owned.manager.isThreadOccupied(id) ? "occupied" as const :
          room.linkedSessionMode === "observe-only" ? "observing" as const : "controlled" as const,
        running: !!owned.manager.roomBusyReason(id),
      };
    },
    async workbench(
      action: WorkbenchRoomCall,
      document: import("./workbench.js").RoomDocument & { identity: DesktopHostIdentity },
      signal: AbortSignal,
    ) {
      await hostRuntimePath.ready;
      const active = AbortSignal.any([signal, life.signal]);
      active.throwIfAborted();
      document.assertCurrent();
      if (!documents.has(signal)) {
        const { key } = document;
        documents.add(signal);
        signal.addEventListener("abort", () => {
          observations.remove(key);
          desktop.release(key);
        }, { once: true, signal: life.signal });
      }
      const invoke = async (scope: AbortSignal) => {
        const assertCurrent = () => {
          scope.throwIfAborted();
          document.assertCurrent();
        };
        assertCurrent();
        const workbench = { caller: document.identity, action };
        const value = await command({ signal: scope, workbench }, () =>
          desktop.run(action, { ...document, assertCurrent }),
        );
        assertCurrent();
        return value;
      };
      if (action.op === "subscribe")
        return observations.subscribe(document.key, action.roomId, (_resume, pending) =>
          invoke(AbortSignal.any([active, pending])),
        );
      if (action.op === "unsubscribe") observations.remove(document.key, action.roomId);
      return invoke(active);
    },
    async run(method: string, raw: unknown, signal: AbortSignal) {
      await hostRuntimePath.ready;
      const active = AbortSignal.any([signal, life.signal]);
      active.throwIfAborted();
      if (method === "rooms/phone")
        return command({ signal: active }, () =>
          phone.handle(raw as AuthenticatedRoomPhoneEvent, active),
        );
      if (method === "rooms/attachment")
        return owned.manager.readHistoryAttachment(
          raw as import("@cjhyy/code-shell-core/session-v2").MobileRoomAttachmentParams, active,
        );
      if (method === "rooms/catalog") return owned.manager.listRooms().map(owned.publicRoom);
      if (method === "rooms/root") return owned.manager.rootIdentity;
      throw Error("Unknown room action");
    },
    notice(method: string, key: unknown) {
      if (
        method === "rooms/onlineDevices" &&
        Array.isArray(key) &&
        key.every((v) => typeof v === "string")
      )
        phone.presence(key);
      if (typeof key !== "string") return;
      if (method === "rooms/left") phone.left(key);
      if (method === "rooms/cancel") phone.cancel(key);
    },
    close() {
      life.abort();
      phone.close();
      owned.transcripts.closeAll();
      owned.manager.closeAll();
    },
  };
}
